"""工作流线程、运行记录和终态。同步、流式、审批和重试复用一套收尾规则。"""
from __future__ import annotations

import asyncio
import contextvars
from datetime import datetime, timezone

from fastapi import HTTPException
from loguru import logger
from sqlalchemy import case

from backend import database
from backend.models.user_models import WorkflowSession
from backend.routes import _shared_state
from backend.routes._workflow_deps import _state_edit
from backend.services import progress_bus, workflow_events


def record_outcome(session_id: str, status: str, current_step: int,
                   final_report: str = "", token_used: int = 0) -> bool:
    """仅运行态可写入结果。已提交的终止、取消或删除永远优先。"""
    with database.SessionLocal.begin() as db:
        now = datetime.now(timezone.utc)
        updates = {
            WorkflowSession.status: status,
            WorkflowSession.current_step: current_step,
            WorkflowSession.updated_at: now,
        }
        if token_used:
            # 兼容历史的无 usage 提供方。明细统计仍只认供应商报送的用量。
            updates[WorkflowSession.token_used] = case(
                (WorkflowSession.token_used > 0, WorkflowSession.token_used), else_=token_used,
            )
        if status in {"completed", "failed"}:
            updates[WorkflowSession.completed_at] = now
        if status == "completed" and final_report:
            updates[WorkflowSession.final_report] = final_report
        return db.query(WorkflowSession).filter(
            WorkflowSession.session_id == session_id,
            WorkflowSession.status == "running",
        ).update(updates, synchronize_session=False) == 1


def _claim(session_id: str, retry: bool, legacy_gate: bool) -> bool:
    """续跑前原子占用已有会话，重复请求和被管理员终止的会话不能重入。"""
    with database.SessionLocal.begin() as db:
        statuses = ["failed"] if retry else ["paused", "awaiting_approval"]
        changed = db.query(WorkflowSession).filter(
            WorkflowSession.session_id == session_id, WorkflowSession.status.in_(statuses)
        ).update({
            WorkflowSession.status: "running",
            WorkflowSession.updated_at: datetime.now(timezone.utc),
            WorkflowSession.completed_at: None,
        }, synchronize_session=False)
        if changed:
            return True
        if legacy_gate and db.query(WorkflowSession.id).filter_by(session_id=session_id, status="completed").first():
            # 早期纯文本中断有时伴随已完成的数据库记录。只返回恢复结果，保留库内终稿。
            return False
        raise HTTPException(status_code=409, detail="任务状态已变更，请刷新后重试")


def _read_outcome(progress, result) -> str:
    progress["has_error"] = bool(result.get("errors"))
    progress["errors"] = result.get("errors") or []
    progress["warnings"] = result.get("warnings") or []
    steps = result.get("completed_steps") or []
    progress["completed_steps"] = sorted(int(i) for i in steps)
    control = result.get("step_control") or {}
    progress["current_step"] = (control.get("current_step") or progress.get("current_step")
                                or max(progress["completed_steps"], default=progress["last_step"]))
    for key, row in (result.get("step_results") or {}).items():
        if isinstance(row, dict) and row.get("content") and int(key) in steps:
            progress["step_results"].setdefault(str(key), {
                "content": row["content"], "version": row.get("version", 1),
                "evidence": (result.get("step_evidence") or {}).get(str(key), []),
            })
    interrupts = result.get("__interrupt__") or ()
    if control.get("requires_approval") or interrupts:
        value = interrupts[0].value if interrupts else None
        gate = value if isinstance(value, dict) else {}
        progress["pause_kind"] = gate.get("kind", "approval")
        if progress["pause_kind"] != "user":
            progress["approval_step"] = gate.get("step_number") or control.get("approval_step") or progress["last_step"]
        return "paused"
    if 14 in progress["completed_steps"] and (result.get("final_report") or "").strip():
        progress["final_report"] = result["final_report"]
        return "completed"
    progress["error_message"] = "工作流未完成，请查看失败步骤"
    return "failed"


def _run(session_id, workflow, initial_state, progress):
    config = {"configurable": {"thread_id": session_id}}
    status = "failed"
    try:
        progress_bus.check_cancelled(session_id)
        result = workflow.app.invoke(initial_state, config)
        progress_bus.check_cancelled(session_id)
        status = _read_outcome(progress, result)
    except progress_bus.WorkflowCancelled:
        progress["error_message"] = "工作流已终止"
    except Exception as exc:
        logger.error("工作流执行失败 ({}), session={}", type(exc).__name__, session_id)
        progress["error_message"] = "工作流执行失败，请查看失败步骤并重试"
        if getattr(exc, "public_message", None):
            progress["error_message"] = exc.public_message
    finally:
        with _state_edit(session_id):
            _finish(session_id, progress, status)


def _finish(session_id, progress, status):
    try:
        if not progress["cancel"].is_set():
            estimated = sum(max(len(step.get("content") or "") // 3, 1)
                            for step in progress["step_results"].values())
            step = progress.get("approval_step") or progress["current_step"] or progress["last_step"]
            if progress["write_outcome"] and not record_outcome(
                session_id, status, step, progress.get("final_report", ""), estimated
            ):
                progress["cancel"].set()
                progress.update(status="failed", error_message="任务已终止或移除，结果未写入")
            else:
                progress.update(status=status, tokens_used=estimated, estimated=True)
    except Exception as exc:
        logger.error("工作流结果持久化失败 ({})", type(exc).__name__)
        progress.update(status="failed", error_message="工作流结果保存失败，请检查数据库")
    finally:
        if progress["cancel"].is_set():
            progress.pop("final_report", None)
        try:
            workflow_events.publish(session_id, progress)
        finally:
            progress["alive"].clear()
            if _shared_state._WORKFLOW_PROGRESS.get(session_id) is progress:
                _shared_state._WORKFLOW_PROGRESS.pop(session_id, None)
            if progress["cancel"].is_set() or progress["status"] == "completed":
                _shared_state.release_workflow(session_id)
            progress_bus.retire(session_id)


def launch(session_id, workflow, initial_state, retry_step=None, *, streaming=False, continuation=False,
           legacy_gate=False):
    """注册和领取先于线程调度。断开 HTTP 连接不会中断已领取的执行。"""
    with _state_edit(session_id):
        if session_id in _shared_state._WORKFLOW_PROGRESS:
            raise HTTPException(status_code=409, detail="工作流正在执行")
        write_outcome = True
        if continuation or retry_step:
            write_outcome = _claim(session_id, bool(retry_step), legacy_gate)
        progress_bus.begin(session_id, continuation=bool(continuation or retry_step))
        if streaming:
            progress_bus.attach_consumer(session_id)
        # 继续、重试和非阻塞审批的订阅请求晚于后台节点启动，不能靠连接数决定是否收集首段。
        collect = streaming or bool(retry_step) or continuation and not legacy_gate
        progress = workflow_events.new_progress(retry_step or 0, streaming=collect)
        progress["write_outcome"] = write_outcome
        _shared_state._WORKFLOW_PROGRESS[session_id] = progress
        ctx = contextvars.copy_context()
        try:
            progress["done"] = asyncio.get_running_loop().run_in_executor(
                None, ctx.run, _run, session_id, workflow, initial_state, progress,
            )
        except Exception:
            if streaming:
                progress_bus.detach_consumer(session_id)
            _finish(session_id, progress, "failed")
            raise
        return progress
