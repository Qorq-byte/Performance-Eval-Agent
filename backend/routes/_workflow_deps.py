"""工作流域的共享依赖：路由级依赖 + 状态读写（批次 34 从 `agent_routes.py` 抽出）。

为什么要有这个文件：批次 33 拆出问卷域之后，新模块还得从 `agent_routes`
按名字导入 AgentResponse、_get_workflow_values、_require_* 等六个符号。
拆到第三个域时 `agent_routes` 就会变成"所有域的公共依赖库" —— 越拆越乱。
所以先把这些**端点无关**的东西提到这里：

    请求/响应模型   AgentResponse
    路由级依赖      _require_workflow / _require_path_workflow / _require_body_workflow
    所有权过滤      _owned_workflows
    状态读写        _get_workflow_values / _persist_state

写入以会话为单位串行化。步骤修改和评分操作复用相同的复核链。

本模块**不 import 任何路由模块**（有用例守着）：
`agent_routes` / `export_routes` / `questionnaire_routes` 都从这里拿，谁也不用 import 谁。
"""
from __future__ import annotations

from contextlib import contextmanager
from datetime import datetime, timezone
from threading import RLock
from typing import Any, Callable, Optional

from fastapi import Depends, HTTPException, Request
from pydantic import BaseModel
from sqlalchemy.orm import Session

from backend.agents.performance_agent import PerformanceAgent
from backend.database import get_db
from backend.middleware.auth_middleware import get_current_user
from backend.models.user_models import User, UserRole, WorkflowSession
from backend.routes import _shared_state
from backend.routes._shared_state import _validate_session_id


#: 每一步的正文落在 state 的哪个字段里。
#: 步骤编辑（`_apply_step_edit`）与报告组装（`assemble-report`）都要用 ——
#: 两处各写一份的话，新增一步就会出现"改得了、拼不进去"。
STEP_CONTENT_FIELDS = {
    1: "cost_list", 2: "effective_data", 5: "scoring_standards", 6: "evaluation_table",
    7: "indicator_analysis", 8: "experience_summary", 9: "problems_analysis", 10: "suggestions",
    11: "comprehensive_evaluation", 12: "basic_info", 13: "work_introduction",
}


#: 改某一步之后，哪些已完成步骤需要重新复核。
#: 步骤编辑（`_apply_step_edit`）与评分保存（`save-indicator-scores`）共用一份 ——
#: 两处各写一份的话，改完指标后"哪些步骤该复核"会给出不同答案。
STEP_DEPENDENTS = {
    1: range(2, 15), 2: range(3, 15), 3: range(4, 15), 4: range(5, 15),
    5: range(6, 15), 6: (7, 8, 9, 10, 11, 14), 7: (8, 9, 10, 11, 14),
    # 第 11 步直接引用第 8 步经验总结，第 14 步同时使用这两章。
    8: (11, 14), 9: (10, 11, 14), 10: (11, 14), 11: (14,), 12: (14,), 13: (14,),
}


_edit_locks = tuple(RLock() for _ in range(64))


@contextmanager
def _state_edit(session_id: str):
    """保护本进程的读取、版本校验与发布。锁内不得 await 或调用模型。"""
    with _edit_locks[hash(session_id) % len(_edit_locks)]:
        yield


def _revised_steps(values: dict, step: int, content: str, source: str) -> dict:
    """结构化工具与人工修改都保留可预览、可回滚的原正文。"""
    results = dict(values["step_results"])
    previous = results[step]
    version = previous.get("version", 1)
    prior_revision = {"version": version, "content": previous.get("content", ""),
                      "edited_by": previous.get("edited_by", "workflow"),
                      "updated_at": str(previous.get("updated_at") or previous.get("created_at") or "")}
    results[step] = {**previous, "content": content, "version": version + 1, "edited_by": source,
                     "updated_at": datetime.now(timezone.utc).isoformat(),
                     "revisions": [*previous.get("revisions", []), prior_revision]}
    return results


def _review_after(values, step):
    completed = {int(key) for key in values.get("step_results", {})}
    completed.update(int(key) for key in values.get("completed_steps") or [])
    if values.get("final_report"):
        completed.add(14)
    return sorted(({int(key) for key in values.get("review_steps") or []} - {step})
                  | (completed & set(STEP_DEPENDENTS.get(step, ()))))


def _reset_derived(values: dict, step: int, *, preserve_scores: bool = False) -> dict:
    """保留可审阅的旧正文，剔除失效的计算和自动检查结果。"""
    updates = {"review_steps": _review_after(values, step), "consistency": {}}
    if step == 2:
        updates["effective_data_categorized"] = {}
    if step == 3 and not preserve_scores:
        scores = values.get("indicator_score_map") or {}
        if scores:
            updates["indicator_score_history"] = [
                *(values.get("indicator_score_history") or []),
                {"indicator_system": values.get("indicator_system") or {}, "scores": scores},
            ]
        updates.update(
            indicator_score_map={}, score_disposition={}, score_table="", score_summary={},
            score_version=(values.get("score_version") or 0) + 1, score_validation={},
            evaluation_total_score=None, evaluation_grade="", step7_scores_json="",
            indicator_scores={}, indicator_standards={}, standard_purity={},
        )
    if step in (3, 4, 5):
        updates["step5_coverage"] = {}
    if step in (3, 4, 5, 6):
        updates["step6_table"] = {}
    if step in (9, 10):
        updates[f"step{step}_critique"] = {}
    return updates


class AgentResponse(BaseModel):
    """Agent响应基础模型"""
    success: bool
    data: Optional[Any] = None
    message: str = ""


def _owned_workflows(db: Session, user: User):
    query = db.query(WorkflowSession)
    if user.role != UserRole.ADMIN:
        query = query.filter(WorkflowSession.user_id == user.id)
    return query


def _require_workflow(session_id: str, user: User, db: Session) -> None:
    _validate_session_id(session_id)
    row = _owned_workflows(db, user).with_entities(WorkflowSession.session_id).filter(
        WorkflowSession.session_id == session_id
    ).first()
    if row is not None and row.session_id == session_id:
        return
    if user.role == UserRole.ADMIN and row is None and PerformanceAgent.load_state_backup(session_id):
        return
    raise HTTPException(status_code=404, detail="工作流不存在")


def _require_path_workflow(session_id: str, user: User = Depends(get_current_user),
                           db: Session = Depends(get_db)):
    _require_workflow(session_id, user, db)


async def _require_body_workflow(request: Request, user: User = Depends(get_current_user),
                                 db: Session = Depends(get_db)):
    # FastAPI validates malformed request bodies against the endpoint's model.
    try:
        body = await request.json()
    except (ValueError, UnicodeDecodeError):
        return
    session_id = body.get("session_id") if isinstance(body, dict) else None
    if isinstance(session_id, str):
        _require_workflow(session_id, user, db)


def _get_workflow_values(session_id: str) -> dict:
    """Read the checkpoint or disk projection, using legacy name-based indicator IDs."""
    workflow = _shared_state.active_workflows.get(session_id)
    snapshot = workflow.get_state({"configurable": {"thread_id": session_id}}) if workflow else None
    try:
        values = dict(getattr(snapshot, "values", {}) or PerformanceAgent.load_state_backup(session_id))
    except RuntimeError as exc:
        raise HTTPException(status_code=500, detail="工作流备份读取失败，已保留原文件") from exc
    if not values:
        raise HTTPException(status_code=404, detail="工作流状态不存在")
    if "step_results" in values:
        values["step_results"] = {int(key): value for key, value in values["step_results"].items()}

    def with_ids(items, parents=()):
        nodes = []
        for item in items:
            names = (*parents, item.get("name") or "")
            node = {**item, "id": item.get("id") or "_".join(names)}
            if item.get("children"):
                node["children"] = with_ids(item["children"], names)
            nodes.append(node)
        return nodes

    system = values.get("indicator_system")
    if system and system.get("level1_indicators"):
        values["indicator_system"] = {**system, "level1_indicators": with_ids(system["level1_indicators"])}
    return values


def _persist_state(session_id: str, updates: dict, *, commit: Callable | None = None) -> None:
    """先写可恢复的快照，检查点或数据库保存失败时恢复既有版本。"""
    with _state_edit(session_id):
        if session_id in _shared_state._WORKFLOW_PROGRESS and updates.keys() & {
            "indicator_system", "indicator_score_map", "step_results", "final_report",
        }:
            raise HTTPException(status_code=409, detail="工作流执行中，暂不能修改指标、步骤或报告")
        workflow = _shared_state.active_workflows.get(session_id)
        config = {"configurable": {"thread_id": session_id}}
        before = PerformanceAgent.load_state_backup(session_id)
        old_graph = None
        if workflow and commit:
            old_graph = getattr(workflow.get_state(config), "values", None)
        PerformanceAgent.update_state_backup(session_id, _serializable_updates(updates))
        graph_written = False
        try:
            if workflow:
                workflow.app.update_state(config, updates)
                graph_written = True
            if commit:
                commit()
        except Exception:
            if before:
                PerformanceAgent.replace_state_backup(session_id, before)
            else:
                PerformanceAgent.delete_state_backup(session_id)
            if graph_written and old_graph is not None:
                workflow.app.update_state(config, {k: old_graph.get(k) for k in updates})
            raise


def _serializable_updates(updates: dict) -> dict:
    persisted = dict(updates)
    if "step_results" in updates:
        persisted["step_results"] = {
            key: {**item, "created_at": str(item.get("created_at", "")),
                  "updated_at": str(item.get("updated_at", ""))}
            for key, item in updates["step_results"].items()
        }
    return persisted
