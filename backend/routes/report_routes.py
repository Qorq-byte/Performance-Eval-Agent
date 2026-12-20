"""报告域的路由（从 `agent_routes.py` 拆出，批次 35）。

拆分原则：**只搬代码，不改逻辑**。路径、方法、依赖、响应模型一字不动，
由 `tests/_route_snapshot.py` 前后比对来证明（148 条零差异）。

这个域是「报告成稿」的完整闭环：读报告 → 改报告 → 排章节 → 组装 → 格式校验，
外加步骤 12 的模块生成/增删改（模块是报告的组成部分，跟报告一起走）。

跨域共享的东西：依赖与状态读写从 `_workflow_deps` 拿，可变状态从 `_shared_state`
拿（按模块访问）。本模块**不 import `agent_routes`** —— 批次 34 之前那条
「export_routes → agent_routes」的反向依赖，这一批改成指向这里。
"""
from __future__ import annotations

import hashlib
import json
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, HTTPException
from starlette.concurrency import run_in_threadpool
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from langchain_openai import ChatOpenAI
from loguru import logger

from backend.agents.performance_agent import PerformanceAgent
from backend.services.workflow_inference import invoke_for_workflow
from backend.database import get_db
from backend.models.user_models import WorkflowSession
from backend.routes import _shared_state
from backend.routes._workflow_deps import (
    STEP_CONTENT_FIELDS, _get_workflow_values, _persist_state,
    _require_body_workflow, _require_path_workflow, _state_edit,
)
from backend.services import citation_policy, report_sections

router = APIRouter()


# ═══════════════════════════════════════════════════════
#  工作流 - 报告查询 & 编辑存储
# ═══════════════════════════════════════════════════════

def _report_review_steps(session_id):
    try:
        return _get_workflow_values(session_id).get("review_steps", [])
    except HTTPException as exc:
        if exc.status_code != 404:
            raise
        return []


def _revision(content: str) -> str:
    return hashlib.sha256(content.encode("utf-8")).hexdigest()


def _check_revision(content: str, expected: str | None) -> None:
    if expected is not None and _revision(content) != expected:
        raise HTTPException(status_code=409, detail="报告已在其他窗口更新，请保留本地改稿，重新加载后核对")


def _read_report(session_id: str, db: Session) -> tuple[str, str]:
    project_name = "绩效评价报告"
    record = db.query(WorkflowSession).filter(WorkflowSession.session_id == session_id).first()
    if record and record.final_report is not None:
        return record.final_report, record.project_name or project_name

    workflow = _shared_state.active_workflows.get(session_id)
    if workflow:
        config = {"configurable": {"thread_id": session_id}}
        snapshot = workflow.get_state(config)
        if snapshot and snapshot.values:
            values = snapshot.values
            content = values.get("final_report") or _assemble_report_from_steps(values)
            if content:
                return content, values.get("project_name") or project_name

    backup = PerformanceAgent.load_state_backup(session_id)
    if backup:
        project_name = backup.get("project_name") or project_name
        for key in ("final_report", "report_content", "report"):
            if isinstance(backup.get(key), str):
                return backup[key], project_name
        steps = backup.get("step_results", {})
        step14 = steps.get("14", {})
        content = (step14.get("content") if isinstance(step14, dict) else "")
        content = content or _assemble_report_from_backup_steps(backup)
        if content:
            return content, project_name

    raise HTTPException(status_code=404, detail="报告不存在，请先完成工作流")


@router.get("/workflow/{session_id}/report", dependencies=[Depends(_require_path_workflow)])
async def get_report_content(session_id: str, db: Session = Depends(get_db)):
    content, project_name = _read_report(session_id, db)
    review = _report_review_steps(session_id)
    return {
        "success": True,
        "data": {
            "session_id": session_id, "project_name": project_name,
            "content": content, "word_count": len(content), "review_steps": review,
            "revision": _revision(content),
        },
    }


class SaveReportRequest(BaseModel):
    session_id: str
    content: str
    revision: str | None = None


def _report_update(values: dict, content: str, current: str | None, source: str) -> dict:
    results = dict(values.get("step_results") or {})
    previous = results.get(14) or {}
    prior = current if current is not None else previous.get("content", values.get("final_report"))
    version = previous.get("version") or (1 if prior else 0)
    revisions = list(previous.get("revisions") or [])
    if prior and prior != content:
        revisions.append({
            "version": version, "content": prior,
            "edited_by": previous.get("edited_by") or values.get("report_source") or "workflow",
            "updated_at": str(previous.get("updated_at") or previous.get("created_at") or ""),
        })
    results[14] = {
        **previous, "step_number": 14, "content": content,
        "version": max(1, version + int(prior != content)),
        "edited_by": source, "updated_at": datetime.now(timezone.utc).isoformat(), "revisions": revisions,
    }
    updates = {"final_report": content, "report_source": source, "step_results": results,
               "format_check_result": "", "consistency": {}}
    if source == "assembled":
        updates["review_steps"] = []
    return updates


def _save_report(session_id: str, content: str, db: Session, *, revision: str | None = None,
                 source: str = "manual", extra: dict | None = None) -> None:
    if not content.strip():
        raise HTTPException(status_code=422, detail="报告正文不能为空")
    with _state_edit(session_id):
        if session_id in _shared_state._WORKFLOW_PROGRESS:
            raise HTTPException(status_code=409, detail="工作流正在执行")
        try:
            record = db.query(WorkflowSession).filter(
                WorkflowSession.session_id == session_id
            ).populate_existing().with_for_update().first()
            if record and record.status in ("created", "running"):
                raise HTTPException(status_code=409, detail="工作流正在执行")
            try:
                values = _get_workflow_values(session_id)
            except HTTPException as exc:
                if exc.status_code != 404 or not record:
                    raise
                values = {}
            current = record.final_report if record else None
            if current is None and revision is not None:
                current, _ = _read_report(session_id, db)
            _check_revision(current or "", revision)
            if source == "assembled" and values.get("report_source") == "manual" and not revision:
                raise HTTPException(status_code=409, detail="有已保存的人工稿，请重新打开并确认替换")
            if record:
                record.final_report = content
                record.updated_at = datetime.now(timezone.utc)
                db.flush()
            if not values:
                # 历史记录可能仅在数据库保留报告，保存时不虚构完成步骤。
                db.commit()
                return
            updates = _report_update(values, content, current, source)
            _persist_state(session_id, {**updates, **(extra or {})}, commit=db.commit if record else None)
        except HTTPException:
            db.rollback()
            raise
        except Exception as exc:
            db.rollback()
            logger.exception("报告保存失败")
            raise HTTPException(status_code=500, detail="报告保存失败，请保留本地改稿后重试") from exc


@router.post("/workflow/save-report", dependencies=[Depends(_require_body_workflow)])
async def save_report_content(req: SaveReportRequest, db: Session = Depends(get_db)):
    _save_report(req.session_id, req.content, db, revision=req.revision)
    return {
        "success": True, "message": "报告已保存",
        "data": {"session_id": req.session_id, "word_count": len(req.content),
                 "revision": _revision(req.content)},
    }


_chapter_from_values = report_sections.chapter_text


def _assemble_report_from_steps(values: dict) -> str:
    return report_sections.assemble(values)[0]


def _assemble_report_from_backup_steps(backup: dict) -> str:
    return report_sections.assemble(backup, snapshot=True)[0]


STEP12_MODULES = {
    "project_background": "项目背景",
    "project_content": "项目内容",
    "project_management": "项目组织管理情况",
    "project_funding": "项目资金投入情况",
    "project_targets": "项目绩效目标",
}


class ModuleRequest(BaseModel):
    session_id: str
    module_key: str = Field(min_length=1, max_length=100, pattern=r"^[\w.-]+$")
    revision: str | None = None


class ModuleGenerateRequest(ModuleRequest):
    module_name: str | None = Field(None, max_length=100)


def _modules_revision(values: dict) -> str:
    return _revision(json.dumps(
        [values.get("basic_info_modules") or {}, values.get("module_names") or {}],
        ensure_ascii=False, sort_keys=True,
    ))


def _save_module(req: ModuleRequest, action: str, content: str = "", name: str = "",
                 generated_from: str | None = None) -> dict:
    with _state_edit(req.session_id):
        if req.session_id in _shared_state._WORKFLOW_PROGRESS:
            raise HTTPException(status_code=409, detail="工作流正在执行，请稍后修改模块")
        values = _get_workflow_values(req.session_id)
        if (generated_from or req.revision) and (generated_from or req.revision) != _modules_revision(values):
            raise HTTPException(status_code=409, detail="模块已更新，请刷新后再编辑")
        modules = dict(values.get("basic_info_modules") or {})
        names = dict(values.get("module_names") or {})
        key = req.module_key
        if action == "delete":
            if key not in modules:
                raise HTTPException(status_code=404, detail="模块不存在")
            del modules[key]
            names.pop(key, None)
        else:
            if action == "add" and key in modules:
                raise HTTPException(status_code=400, detail="该模块已存在")
            if not name.strip() or "\n" in name or "\r" in name:
                raise HTTPException(status_code=422, detail="请输入有效的模块名称")
            modules[key] = content
            names[key] = name.strip()
        updates = {"basic_info_modules": modules, "module_names": names,
                   "review_steps": _review_for_report(values)}
        _persist_state(req.session_id, updates)
        return {"revision": _modules_revision(updates), "review_steps": updates["review_steps"]}


def _invoke_report(session_id, values, step, temperature, prompt) -> str:
    return invoke_for_workflow(
        session_id, values, step, prompt, config=_shared_state.active_workflow_configs.get(session_id),
        temperature=temperature, openai_factory=ChatOpenAI,
    )


@router.post("/workflow/generate-module", dependencies=[Depends(_require_body_workflow)])
async def generate_module_content(req: ModuleGenerateRequest):
    """
    步骤12：单独生成某一个模块的内容
    支持：project_background, project_content, project_management, project_funding, project_targets
    """
    try:
        if req.module_key not in STEP12_MODULES and not req.module_name:
            raise HTTPException(status_code=400, detail=f"无效的模块: {req.module_key}，支持: {list(STEP12_MODULES.keys())}")

        module_name = req.module_name or STEP12_MODULES.get(req.module_key, req.module_key)

        values = _get_workflow_values(req.session_id)
        base_revision = _modules_revision(values)
        if req.revision and req.revision != base_revision:
            raise HTTPException(status_code=409, detail="模块已更新，请刷新后重试")
        project_name = values.get("project_name", "未命名项目")
        effective_data = values.get("effective_data", "") or values.get("raw_text", "") or ""

        module_prompts = {
            "project_background": "撰写项目背景部分，包括项目提出的背景、立项依据、项目必要性等。",
            "project_content": "撰写项目主要内容，包括建设内容/服务内容、实施周期、建设规模等。",
            "project_management": "撰写项目组织管理情况，包括组织机构设置、管理流程、制度建设等。",
            "project_funding": "撰写项目资金投入与使用情况，包括资金来源、到位情况、支出结构等。",
            "project_targets": "撰写项目绩效目标，包括原定的产出目标、效益目标、时效目标等。",
        }

        instruction = module_prompts.get(req.module_key, f"撰写「{module_name}」部分的详细内容。")

        prompt = f"""## 项目名称
{project_name}

## 项目核心资料
{effective_data[:5000]}

## 任务
{instruction}

请直接输出该模块的完整内容，要求客观、数据准确、语言规范。"""

        content = await run_in_threadpool(_invoke_report, req.session_id, values, 12, 0.7, prompt)

        if not content or not content.strip():
            raise HTTPException(status_code=502, detail="模型未返回正文，原模块未改动")
        saved = _save_module(req, "generate", content, module_name, generated_from=base_revision)
        return {
            "success": True,
            "data": {
                **saved,
                "module_key": req.module_key,
                "module_name": module_name,
                "content": content,
            }
        }
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"生成模块内容失败: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.get("/workflow/{session_id}/modules", dependencies=[Depends(_require_path_workflow)])
async def get_module_contents(session_id: str):
    """获取步骤12各模块内容"""
    try:
        values = _get_workflow_values(session_id)
        modules = values.get("basic_info_modules", {}) or {}
        return {
            "success": True,
            "data": {
                "revision": _modules_revision(values),
                "modules": [
                    {"key": k, "name": (values.get("module_names") or {}).get(k) or STEP12_MODULES.get(k, k),
                     "content": v}
                    for k, v in modules.items()
                ]
            }
        }
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"获取模块内容失败: {e}")
        raise HTTPException(status_code=500, detail=str(e))


# ═══════════════════════════════════════════════════════
#  步骤14 - 最终报告自定义顺序组合 & 格式校验
# ═══════════════════════════════════════════════════════

def _review_for_report(values: dict) -> list[int]:
    review = set(values.get("review_steps") or [])
    if values.get("final_report") or 14 in values.get("step_results", {}):
        review.add(14)
    return sorted(review)


class ReportOrderRequest(BaseModel):
    session_id: str
    sections: List[Dict[str, Any]]


@router.get("/workflow/{session_id}/report-order", dependencies=[Depends(_require_path_workflow)])
async def get_report_order(session_id: str):
    """获取最终报告的章节顺序"""
    try:
        values = _get_workflow_values(session_id)
        sections = report_sections.order_for(values)
        for item in sections:
            field = report_sections.CHAPTERS[item["key"]][1]
            item["has_content"] = bool(report_sections.chapter_text(values, field))
        return {"success": True, "data": sections, "is_custom": bool(values.get("report_section_order"))}
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@router.post("/workflow/report-order", dependencies=[Depends(_require_body_workflow)])
async def set_report_order(req: ReportOrderRequest):
    """设置最终报告的自定义章节顺序"""
    try:
        values = _get_workflow_values(req.session_id)
        sections = report_sections.normalize_sections(req.sections)
        if len(sections) != len(req.sections) or not any(s["enabled"] for s in sections):
            raise HTTPException(status_code=422, detail="请使用有效且不重复的章节，至少保留一个章节")
        if any("\n" in s["name"] or len(s["name"]) > 100 for s in sections):
            raise HTTPException(status_code=422, detail="章节名不能换行或超过 100 字")
        effective = report_sections.order_for({**values, "report_section_order": sections})
        if [(s["key"], s["enabled"], s["name"]) for s in sections] != [
            (s["key"], s["enabled"], s["name"]) for s in effective
        ]:
            raise HTTPException(status_code=422, detail="请保留管理员锁定的章节设置")
        _persist_state(req.session_id, {"report_section_order": effective,
                                      "review_steps": _review_for_report(values)})
        return {"success": True, "message": "报告章节顺序已更新"}
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


class AssembleReportRequest(BaseModel):
    session_id: str
    show_title: bool = True
    include_sections: Optional[List[str]] = None
    revision: str | None = None


@router.post("/workflow/assemble-report", dependencies=[Depends(_require_body_workflow)])
async def assemble_final_report(req: AssembleReportRequest, db: Session = Depends(get_db)):
    """
    步骤14：按自定义顺序组装最终报告
    支持选择性地包含某些章节
    """
    with _state_edit(req.session_id):
        values = _get_workflow_values(req.session_id)
        review = sorted(set(values.get("review_steps") or []))
        full_report, count = report_sections.assemble(
            values, include=req.include_sections, show_title=req.show_title,
        )
        if not count:
            raise HTTPException(status_code=422, detail="没有可组装的章节")
        full_report, removals = citation_policy.strip_absence_ids_detailed(full_report)
        data = {"report": full_report, "section_count": count, "review_steps": review, "draft": True}
        if any(step != 14 for step in review):
            return {"success": True, "data": data}
        extra = {}
        if removals:
            extra["citation_cleanup"] = [*(values.get("citation_cleanup") or []),
                *({"step": 14, **removal, "at": datetime.now(timezone.utc).isoformat()}
                  for removal in removals)]
        _save_report(req.session_id, full_report, db, revision=req.revision, source="assembled", extra=extra)
        data.update(draft=False, review_steps=[], revision=_revision(full_report))
        return {"success": True, "data": data}


@router.post("/workflow/{session_id}/format-check", dependencies=[Depends(_require_path_workflow)])
async def check_report_format(session_id: str):
    """
    步骤14：依据396号文要求进行格式校对
    检查最终报告的格式规范性和内容完整性
    """
    try:
        values = _get_workflow_values(session_id)
        final_report = values.get("final_report", "")
        if not final_report:
            raise HTTPException(status_code=400, detail="请先组装最终报告")

        prompt = f"""你是绩效评价报告格式审查专家。请对以下报告进行格式和内容校对：

## 格式要求（参照396号文）：
1. 报告结构是否完整（包含基本情况、工作开展、指标体系、分析、经验、问题、建议、结论）
2. 各级标题编号是否规范（"一、" → "(一)" → "1." 层级）
3. 表格格式是否规范（表头、边框、数据对齐）
4. 措辞是否正式、客观
5. 数据前后是否一致

## 待校对报告：
{final_report[:8000]}

请按以下格式输出校对结果：
### 通过的检查项
（列出符合要求的项目）

### 需要修改的问题
| 序号 | 问题类型 | 位置 | 问题描述 | 修改建议 |
|------|----------|------|----------|----------|

### 总结评价
是否建议通过/需修改后提交"""
        result = await run_in_threadpool(_invoke_report, session_id, values, 14, 0.3, prompt)
        if not result.strip():
            raise HTTPException(status_code=502, detail="模型未返回可读的检查结果")
        with _state_edit(session_id):
            if _get_workflow_values(session_id).get("final_report") != final_report:
                raise HTTPException(status_code=409, detail="校对过程中报告已更新，请重新校对")
            _persist_state(session_id, {"format_check_result": result})

        return {"success": True, "data": {"check_result": result}}
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"格式校对失败: {e}")
        raise HTTPException(status_code=500, detail=str(e))


# ═══════════════════════════════════════════════════════
#  步骤12 - 动态模块添加/删除
# ═══════════════════════════════════════════════════════

class AddCustomModuleRequest(ModuleRequest):
    module_name: str = Field(min_length=1, max_length=100)
    content: str | None = None


@router.post("/workflow/add-custom-module", dependencies=[Depends(_require_body_workflow)])
async def add_custom_module(req: AddCustomModuleRequest):
    saved = _save_module(req, "add", req.content or "", req.module_name)
    return {"success": True, "data": {"key": req.module_key, "name": req.module_name, **saved},
            "message": f"模块「{req.module_name}」已添加"}


class DeleteModuleRequest(ModuleRequest):
    pass


@router.post("/workflow/delete-module", dependencies=[Depends(_require_body_workflow)])
async def delete_module(req: DeleteModuleRequest):
    return {"success": True, "data": _save_module(req, "delete"), "message": "模块已删除"}


@router.post("/workflow/update-module-content", dependencies=[Depends(_require_body_workflow)])
async def update_module_content(req: AddCustomModuleRequest):
    saved = _save_module(req, "update", req.content or "", req.module_name)
    return {"success": True, "data": saved, "message": f"模块「{req.module_name}」内容已更新"}
