"""问卷路由。发布版保存在工作流快照，答卷与批次一起落库。"""
from __future__ import annotations

import re
import threading
import uuid
from contextlib import ExitStack
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from loguru import logger
from pydantic import BaseModel, Field, StrictInt
from sqlalchemy.orm import Session

from backend.agents import performance_agent
from backend.agents.performance_agent import PerformanceAgent
from backend.agents.tools.questionnaire_gen import QuestionnaireGenerator, indicator_leaves
from backend.database import get_db
from backend.middleware.auth_middleware import get_current_user
from backend.models.user_models import User, UserRole, WorkflowSession
from backend.routes import _shared_state
from backend.routes._shared_state import _validate_session_id
from backend.routes._workflow_deps import (
    AgentResponse, _get_workflow_values, _owned_workflows, _require_body_workflow,
    _require_path_workflow, _require_workflow, _state_edit,
)
from backend.services import questionnaires as surveys
from backend.utils.time_utils import utc_iso, utcnow

router = APIRouter()
_batch_lock = threading.Lock()


class QuestionnaireRequest(BaseModel):
    session_id: str
    max_questions: int = Field(default=30, ge=1, le=100)
    custom_indicator_ids: list[str] | None = None
    questionnaire_version: str | None = None


class QuestionnaireAnswerItem(BaseModel):
    question_id: str = Field(min_length=1, max_length=100)
    # 保留旧客户端传入的描述，服务端始终从发布版重建。
    question_text: str | None = None
    question_type: str = "likert"
    related_indicator_id: str | None = None
    related_indicator_name: str | None = None
    selected_level_index: StrictInt | None = None
    selected_option_indices: list[StrictInt] | None = Field(None, max_length=100)
    text_answer: str | None = Field(None, max_length=5000)


class SubmitQuestionnaireRequest(BaseModel):
    session_id: str
    answers: list[QuestionnaireAnswerItem] = Field(max_length=200)
    questionnaire_version: str | None = Field(None, max_length=64)
    submission_id: str | None = Field(None, pattern=r"^[A-Za-z0-9_-]{1,64}$")


class AddOpenQuestionRequest(BaseModel):
    session_id: str
    question_text: str = Field(min_length=1, max_length=1000)
    related_indicator_id: str | None = None
    related_indicator_name: str | None = None
    question_type: Literal["open_ended", "single_choice", "multiple_choice"] = "open_ended"
    options: list[str] = Field(default_factory=list, max_length=100)
    required: bool = False
    questionnaire_version: str | None = None


class BatchDeleteQRequest(BaseModel):
    session_ids: list[str]


async def _respondent(request: Request, db: Session = Depends(get_db),
                      credentials: HTTPAuthorizationCredentials | None = Depends(HTTPBearer(auto_error=False))):
    """保留公开答题能力。带登录信息时校验身份，不能静默退化为匿名提交。"""
    if credentials is None:
        if request.headers.get("Authorization"):
            raise HTTPException(status_code=401, detail="登录状态无效，请重新登录")
        return None
    return await get_current_user(request, credentials, db)


def _snapshot(sid: str) -> dict:
    _validate_session_id(sid)
    try:
        return PerformanceAgent.load_state_backup(sid)
    except RuntimeError as exc:
        raise HTTPException(status_code=500, detail="问卷备份无法读取，请联系发布者") from exc


def _publications(sid: str, backup: dict) -> list[dict]:
    # 显式删除的磁盘标记优先于仍在内存的旧副本。
    latest = backup.get("questionnaire", _shared_state._QUESTIONNAIRE_CACHE.get(sid)) or {}
    if latest.get("deleted") or not latest.get("questions"):
        return []
    ordered = [latest, *reversed(backup.get("questionnaire_history") or [])]
    return [surveys.versioned(q) for q in ordered if q.get("questions") and not q.get("deleted")]


def _select(published: list[dict], version: str | None = None) -> dict:
    for item in published:
        if version is None or version == item["version"]:
            return item
    if published:
        raise HTTPException(status_code=404, detail="未找到所选问卷版本")
    raise HTTPException(status_code=404, detail="问卷不存在或尚未生成")


def _questionnaire_response(sid: str, publication: dict, my_answers: list | None = None):
    return AgentResponse(success=True, data={
        "session_id": sid, "questionnaire": publication["questions"],
        "display_markdown": publication.get("display_md", ""),
        "total_questions": len(publication["questions"]), "questionnaire_version": publication["version"],
        "is_submitted": bool(my_answers), "my_answers": my_answers or [],
    })


@router.get("/workflow/{session_id}/questionnaire", response_model=AgentResponse)
def get_public_questionnaire(session_id: str, response: Response, questionnaire_version: str | None = None,
                             db: Session = Depends(get_db), user: User | None = Depends(_respondent),
                             allow_unpublished: bool = False):
    response.headers["Cache-Control"] = "private, no-store"
    with _state_edit(session_id):
        backup = _snapshot(session_id)
        published = _publications(session_id, backup)
        if allow_unpublished and questionnaire_version is None and not published:
            # 只有有权生成的项目管理者才应知道指标是否就绪。匿名访问仍限于已发布问卷。
            missing = HTTPException(status_code=404, detail="暂时无法读取此问卷，请核对项目和指标")
            if user is None:
                raise missing
            try:
                _require_workflow(session_id, user, db)
            except HTTPException as exc:
                if exc.status_code != 404:
                    raise
                raise missing from exc
            row = _list_row(session_id, None, None, backup)
            if not row or not row["needs_generation"]:
                raise missing
            return AgentResponse(success=True, data={"published": False})
        publication = _select(published, questionnaire_version)
        mine = surveys.personal_answers(db, session_id, publication["version"], user.id if user else None)
    return _questionnaire_response(session_id, publication, mine)


def _lock_workflow(db: Session, sid: str) -> None:
    _validate_session_id(sid)
    db.query(WorkflowSession.id).filter_by(session_id=sid).with_for_update().first()


@router.post("/workflow/questionnaire/submit")
def submit_questionnaire_answers(req: SubmitQuestionnaireRequest, db: Session = Depends(get_db),
                                 user: User | None = Depends(_respondent)):
    sid = req.session_id
    with _state_edit(sid):
        _lock_workflow(db, sid)
        publication = _select(_publications(sid, _snapshot(sid)), req.questionnaire_version)
        try:
            rows = surveys.canonical_answers(publication["questions"], [a.model_dump() for a in req.answers])
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        try:
            data = surveys.submit(db, sid, publication["version"], req.submission_id, user.id if user else None, rows)
        except surveys.SubmissionConflict as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except Exception as exc:
            logger.error("提交答卷失败 ({})", type(exc).__name__)
            raise HTTPException(status_code=500, detail="答卷保存失败，请保留当前内容重试") from exc
    return {"success": True, "data": data, "message": "此答卷已保存" if data["reused"] else "答卷已保存"}


def _results(db: Session, sid: str, version: str | None) -> dict:
    with _state_edit(sid):
        try:
            return surveys.results(db, sid, _publications(sid, _snapshot(sid)), version)
        except LookupError as exc:
            raise HTTPException(status_code=404, detail="未找到所选问卷版本") from exc


@router.get("/workflow/{session_id}/questionnaire/answers", dependencies=[Depends(_require_path_workflow)])
def get_questionnaire_answers(session_id: str, response: Response, questionnaire_version: str | None = None,
                              db: Session = Depends(get_db)):
    """默认仅取当前发布版，legacy 单独查阅升级前未分版的答卷行。"""
    response.headers["Cache-Control"] = "private, no-store"
    return _results(db, session_id, questionnaire_version)


@router.get("/workflow/{session_id}/questionnaire/answers/export", dependencies=[Depends(_require_path_workflow)])
def export_answers(session_id: str, questionnaire_version: str | None = None, db: Session = Depends(get_db)):
    result = _results(db, session_id, questionnaire_version)
    return Response(content=surveys.export_csv(result), media_type="text/csv", headers={
        "Content-Disposition": f'attachment; filename="questionnaire-{session_id}.csv"',
        "Cache-Control": "private, no-store",
    })


def _persist_publications(db: Session, changes: dict[str, tuple[dict, dict]], *, delete: bool = False):
    """提交成功后再更新缓存。失败时仅恢复问卷字段，保留并发产生的其他步骤。"""
    written = []
    try:
        if delete:
            surveys.delete_responses(db, list(changes))
        for sid, (_, update) in changes.items():
            db.query(WorkflowSession).filter_by(session_id=sid).update(
                {WorkflowSession.updated_at: utcnow()}, synchronize_session=False
            )
            PerformanceAgent.update_state_backup(sid, update)
            written.append(sid)
        db.commit()
    except Exception as exc:
        db.rollback()
        logger.error("问卷保存失败，正在恢复发布版 ({})", type(exc).__name__)
        for sid in reversed(written):
            before = changes[sid][0]
            current = _snapshot(sid)
            for key in ("questionnaire", "questionnaire_history"):
                if key in before:
                    current[key] = before[key]
                else:
                    current.pop(key, None)
            if current:
                PerformanceAgent.replace_state_backup(sid, current)
            else:
                PerformanceAgent.delete_state_backup(sid)
        raise HTTPException(status_code=500, detail="问卷保存失败，已保留原版") from exc
    for sid, (_, update) in changes.items():
        _shared_state._QUESTIONNAIRE_CACHE[sid] = update["questionnaire"]


def _publish(db: Session, sid: str, backup: dict, publication: dict) -> dict:
    publication = {
        **publication, "version": uuid.uuid4().hex, "updated_at": utc_iso(utcnow()),
        "display_md": QuestionnaireGenerator().format_questionnaire_for_display(publication["questions"]),
    }
    updates = {"questionnaire": publication, "questionnaire_history": list(reversed(_publications(sid, backup)))}
    _persist_publications(db, {sid: (backup, updates)})
    return publication


@router.post("/workflow/questionnaire", response_model=AgentResponse, dependencies=[Depends(_require_body_workflow)])
def generate_questionnaire(request: QuestionnaireRequest, db: Session = Depends(get_db),
                           user: User = Depends(get_current_user)):
    sid = request.session_id
    with _state_edit(sid):
        _lock_workflow(db, sid)
        values = _get_workflow_values(sid)
        indicators = values.get("indicator_system") or {}
        if not indicators.get("level1_indicators"):
            raise HTTPException(status_code=400, detail="指标体系尚未生成，请先完成步骤 3")
        backup = _snapshot(sid)
        previous = next(iter(_publications(sid, backup)), {})
        signature = surveys.publication_signature(indicators, request.custom_indicator_ids, request.max_questions)
        if previous.get("indicator_version") == signature or surveys.matches_legacy_signature(
                previous, indicators, request.custom_indicator_ids, request.max_questions):
            mine = surveys.personal_answers(db, sid, previous["version"], user.id)
            return _questionnaire_response(sid, previous, mine)
        if request.questionnaire_version and previous.get("version") != request.questionnaire_version:
            raise HTTPException(status_code=409, detail="问卷已更新，请刷新后重试")
        questions = QuestionnaireGenerator().generate_questions(
            indicators, custom_indicators=request.custom_indicator_ids, max_questions=request.max_questions,
        )
        if not questions:
            return AgentResponse(success=True, data={
                "session_id": sid, "questionnaire": [], "display_markdown": "", "total_questions": 0,
            }, message="当前指标中没有符合条件的题目，已有问卷保持不变")
        # 保留用户增补的题目。上游指标撤销或改名时解除旧关联。
        leaves = {str(node.get("id")): node.get("name") for node in indicator_leaves(indicators["level1_indicators"])}
        for item in previous.get("questions", []):
            if item.get("created_by") != "user":
                continue
            question = {**item, "index": len(questions) + 1}
            if leaves.get(str(item.get("related_indicator_id"))) != item.get("related_indicator_name"):
                question.update(related_indicator_id="", related_indicator_name="")
            questions.append(question)
        publication = _publish(db, sid, backup, {
            "project_name": values.get("project_name") or "未命名项目", "questions": questions,
            "indicator_version": signature, "indicator_signature": surveys.indicator_signature(indicators),
        })
        return _questionnaire_response(sid, publication)


def _list_row(sid: str, project_name: str | None, updated_at, backup: dict) -> dict | None:
    latest = backup.get("questionnaire", _shared_state._QUESTIONNAIRE_CACHE.get(sid)) or {}
    if latest.get("deleted"):
        return None
    publication = surveys.versioned(latest)
    count = len(publication.get("questions") or [])
    values = backup
    workflow = _shared_state.active_workflows.get(sid)
    if workflow:
        try:
            snapshot = workflow.get_state({"configurable": {"thread_id": sid}})
            values = getattr(snapshot, "values", None) or backup
        except Exception as exc:
            logger.warning("工作流检查点不可读，使用已保存的问卷快照 ({})", type(exc).__name__)
    indicators = values.get("indicator_system") or {}
    if not count and not indicators.get("level1_indicators"):
        return None
    signature = publication.get("indicator_signature")
    return {
        "session_id": sid, "questionnaire_version": publication.get("version"),
        "project_name": publication.get("project_name") or values.get("project_name") or project_name or "未命名项目",
        "question_count": count, "needs_generation": not count,
        "indicator_changed": bool(signature and surveys.indicator_signature(indicators) != signature),
        "updated_at": publication.get("updated_at") or utc_iso(updated_at) or "",
    }


@router.get("/workflow/questionnaire/list", response_model=AgentResponse)
def list_questionnaires(user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    """已发布的题目优先，只有具备指标的未发布项目才显示待生成。"""
    sessions = {sid: (name, updated) for sid, name, updated in _owned_workflows(db, user).with_entities(
        WorkflowSession.session_id, WorkflowSession.project_name, WorkflowSession.updated_at
    )}
    if user.role == UserRole.ADMIN:
        # 管理员可恢复旧版仅存于磁盘的项目，普通账号只读取本人数据库授权的项目。
        for sid in set(_shared_state._QUESTIONNAIRE_CACHE) | set(_shared_state.active_workflows):
            sessions.setdefault(sid, (None, None))
        for file in performance_agent.STATE_BACKUP_DIR.glob("*.json"):
            if file.is_file() and not file.is_symlink():
                sessions.setdefault(file.stem, (None, None))
    rows = []
    unreadable = 0
    for sid, (name, updated) in sessions.items():
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,100}", sid):
            continue
        try:
            with _state_edit(sid):
                backup = PerformanceAgent.load_state_backup(sid)
                row = _list_row(sid, name, updated, backup)
            if row:
                rows.append(row)
        except (OSError, RuntimeError, ValueError, TypeError, AttributeError) as exc:
            logger.warning("已跳过无法读取的问卷快照 ({})", type(exc).__name__)
            unreadable += 1
    batches, legacy = surveys.response_counts(db, [row["session_id"] for row in rows], user.id)
    for row in rows:
        sid = row["session_id"]
        count, submitted = batches.get((sid, row["questionnaire_version"]), (0, False))
        row.update(submission_count=count, is_submitted=submitted, legacy_answer_count=legacy.get(sid, 0))
    rows.sort(key=lambda row: (row["updated_at"], row["session_id"]), reverse=True)
    message = f"找到 {len(rows)} 份问卷或可生成项目"
    if unreadable:
        message += f"，{unreadable} 份快照无法读取，请联系管理员检查"
    return AgentResponse(success=True, data=rows, message=message)


def _delete_questionnaire_data(session_ids: list[str], db: Session) -> None:
    if not session_ids:
        return
    # 多个会话可能映射到同一组状态锁，批处理之间避免相反的获取顺序。
    with _batch_lock, ExitStack() as locks:
        changes = {}
        for sid in sorted(session_ids):
            locks.enter_context(_state_edit(sid))
            _lock_workflow(db, sid)
            deleted = {"questionnaire": {"questions": [], "deleted": True}, "questionnaire_history": []}
            changes[sid] = (_snapshot(sid), deleted)
        _persist_publications(db, changes, delete=True)


@router.delete("/workflow/questionnaire/{session_id}", response_model=AgentResponse,
               dependencies=[Depends(_require_path_workflow)])
def delete_questionnaire(session_id: str, db: Session = Depends(get_db)):
    _delete_questionnaire_data([session_id], db)
    return AgentResponse(success=True, data={"session_id": session_id}, message="问卷已删除")


@router.post("/workflow/questionnaire/batch-delete", response_model=AgentResponse)
def batch_delete_questionnaires(req: BatchDeleteQRequest, user: User = Depends(get_current_user),
                                db: Session = Depends(get_db)):
    session_ids = list(dict.fromkeys(req.session_ids))
    for sid in session_ids:
        _require_workflow(sid, user, db)
    _delete_questionnaire_data(session_ids, db)
    return AgentResponse(success=True, data={"deleted": len(session_ids), "session_ids": session_ids},
                         message=f"成功删除 {len(session_ids)} 份问卷")


@router.post("/workflow/questionnaire/add-open-question", dependencies=[Depends(_require_body_workflow)])
def add_open_ended_question(req: AddOpenQuestionRequest, db: Session = Depends(get_db)):
    """保留原开放题接口，同时支持添加单选和多选题。每次修改发布新版本。"""
    sid = req.session_id
    title = req.question_text.strip()
    if not title:
        raise HTTPException(status_code=422, detail="问题不能为空")
    options = [o.strip() for o in req.options]
    if req.question_type == "open_ended":
        if options:
            raise HTTPException(status_code=422, detail="开放题不应包含选项")
    elif len(options) < 2 or len(set(options)) != len(options) or any(not o or len(o) > 200 for o in options):
        raise HTTPException(status_code=422, detail="选择题需要至少两个不同的非空选项，每项不超过 200 字")
    with _state_edit(sid):
        _lock_workflow(db, sid)
        backup = _snapshot(sid)
        versions = _publications(sid, backup)
        if not versions:
            raise HTTPException(status_code=404, detail="请先发布问卷")
        previous = versions[0]
        questions = list(previous["questions"])
        for item in questions:
            if item.get("question_text") != title:
                continue
            if (item.get("question_type") == req.question_type and item.get("options", []) == options
                    and bool(item.get("required")) == req.required
                    and (item.get("related_indicator_id") or "") == (req.related_indicator_id or "")):
                return {"success": True, "data": {"question": item, "total_questions": len(questions),
                        "questionnaire_version": previous["version"], "reused": True}, "message": "问卷已包含此题"}
            raise HTTPException(status_code=409, detail="题干已存在，请核对现有题目")
        if req.questionnaire_version and req.questionnaire_version != previous["version"]:
            raise HTTPException(status_code=409, detail="问卷已更新，请刷新后重试")
        if sum(q.get("created_by") == "user" for q in questions) >= 100:
            raise HTTPException(status_code=422, detail="自定义题目最多 100 道")
        new_question = QuestionnaireGenerator().add_open_ended_question(questions, title)
        new_question.update(question_type=req.question_type, required=req.required, options=options)
        if req.related_indicator_id:
            values = _get_workflow_values(sid)
            system = values.get("indicator_system") or {}
            leaves = {str(n.get("id")): n.get("name") for n in indicator_leaves(system.get("level1_indicators") or [])}
            if req.related_indicator_id not in leaves:
                raise HTTPException(status_code=422, detail="关联指标不存在，请刷新指标体系")
            new_question.update(related_indicator_id=req.related_indicator_id,
                                related_indicator_name=leaves[req.related_indicator_id])
        published = _publish(db, sid, backup, {**previous, "questions": questions})
        return {"success": True, "data": {"question": new_question, "total_questions": len(questions),
                "questionnaire_version": published["version"], "reused": False}, "message": "已添加题目并发布新版本"}
