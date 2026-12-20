"""单一工作流事件序列。首次连接、断线补发和后台收尾共享同一批帧。"""
from __future__ import annotations

import asyncio
import json
import time
from collections import defaultdict
from threading import RLock

from backend.agents.prompts.default_prompts import STEP_META
from backend.services import progress_bus as bus
from backend.utils.time_utils import utc_iso, utcnow

TERMINAL = {"completed", "failed", "cancelled", "paused", "awaiting_approval"}
HEADERS = {"Cache-Control": "no-cache, no-transform", "Connection": "keep-alive", "X-Accel-Buffering": "no"}


def make_event(event_type: str, data: dict, seq: int = 0) -> str:
    payload = {"event": event_type, **data, "timestamp": utc_iso(utcnow()), "seq": seq or 0}
    body = f"data: {json.dumps(payload, ensure_ascii=False)}\n\n"
    return f"id: {seq}\n{body}" if seq else body


def new_progress(step=0, *, streaming=False) -> dict:
    from threading import Event

    alive = Event()
    alive.set()
    return {"status": "retrying" if step else "running", "last_step": step, "current_step": step,
            "step_results": {}, "started_steps": [], "streaming": streaming,
            "alive": alive, "cancel": Event(), "pause": Event(), "publish_lock": RLock()}


def _name(step: int) -> str:
    return STEP_META.get(step, {}).get("name", f"步骤{step}")


def _emit(sid: str, kind: str, **data) -> str:
    seq = bus.next_seq(sid)
    frame = make_event(kind, {"session_id": sid, **data}, seq)
    bus.record_frame(sid, seq, frame)
    return frame


def _terminal(sid: str, p: dict) -> str:
    status = p["status"]
    if status == "completed":
        return _emit(sid, "complete", completed_steps=sorted(p.get("completed_steps") or
                     [int(k) for k in p.get("step_results", {})]), has_error=p.get("has_error", False),
                     final_report_preview=(p.get("final_report") or "")[:2000],
                     tokens_used=p.get("tokens_used", 0), estimated=p.get("estimated", True))
    if status in {"paused", "awaiting_approval"}:
        if p.get("pause_kind") == "user":
            return _emit(sid, "paused", status="paused", current_step=p.get("current_step"),
                         resumable=p.get("resumable", True))
        step = p.get("approval_step") or p.get("current_step") or 0
        return _emit(sid, "waiting_approval", approval_step=step, step_name=_name(step),
                     resumable=p.get("resumable", True),
                     content_preview=p.get("step_results", {}).get(str(step), {}).get("content", "")[:500])
    step = p.get("current_step") or -1
    return _emit(sid, "error", status=status, step_number=step, step_name=_name(step),
                 message=p.get("error_message") or ("工作流已停止" if status == "cancelled" else "工作流执行失败"))


def publish(sid: str, progress: dict) -> None:
    """同一轮只生成一次帧。先开始，再增量，最后完成，所有订阅者按序号各自读取。"""
    with progress.setdefault("publish_lock", RLock()):
        if progress.get("terminal_sent"):
            return
        started = progress.setdefault("emitted_starts", set())
        completed = progress.setdefault("emitted_steps", set())
        deltas = defaultdict(list)
        for step, text in bus.drain_deltas(sid):
            if step not in completed:
                deltas[step].append(text)
        results = progress.get("step_results", {}).copy()
        steps = set(progress.get("started_steps") or []) | set(deltas) | {int(k) for k in results}
        for step in sorted(steps - completed):
            if step not in started:
                started.add(step)
                _emit(sid, "step_start", step_number=step, step_name=_name(step), status="running")
            if deltas.get(step):
                delta = "".join(deltas[step])
                draft = progress.get("live_step") or {}
                prefix = draft.get("content", "") if draft.get("step_number") == step else ""
                progress["live_step"] = {"step_number": step, "content": (prefix + delta)[-bus.MAX_DELTA_CHARS:]}
                _emit(sid, "token_delta", step_number=step, delta=delta)
            row = results.get(str(step)) or results.get(step)
            if not row:
                continue
            completed.add(step)
            progress["live_step"] = None
            content = row.get("content") or ""
            _emit(sid, "step_complete", step_number=step, step_name=_name(step),
                  content_preview=content[:300], content=content, evidence=row.get("evidence", []),
                  version=row.get("version", 1))
            progress["estimate"] = progress.get("estimate", 0) + max(len(content) // 3, 1)
            _emit(sid, "token_update", step_number=step, tokens_used=progress["estimate"], estimated=True)
            if step == 6:
                _emit(sid, "questionnaire_ready", message="评价指标体系表已生成，可以创建调查问卷了")
        if progress.get("status") in TERMINAL:
            _terminal(sid, progress)
            progress["terminal_sent"] = True


def restore(sid: str, snapshot: dict, cursor: int) -> None:
    """重启或重放窗口过期后，用已授权的状态补齐已完成正文及终态。"""
    bus.advance_cursor(sid, cursor)
    for row in snapshot.get("step_summaries") or []:
        if row.get("content"):
            _emit(sid, "step_complete", **row, resumed=True)
    if snapshot.get("status") in TERMINAL:
        _terminal(sid, snapshot)
    else:
        _emit(sid, "error", status="interrupted", step_number=snapshot.get("current_step"),
              message="服务已重启，已恢复历史步骤，当前执行无法从内存继续")
    bus.retire(sid)


def snapshot(sid: str, progress: dict, cursor: int) -> int:
    """游标超出窗口时补发已完成正文和当前草稿。已同步的订阅者按步版本去重。"""
    with progress["publish_lock"]:
        before = bus.advance_cursor(sid, cursor)
        for number, row in progress.get("step_results", {}).copy().items():
            _emit(sid, "step_complete", step_number=int(number), step_name=_name(int(number)),
                  content=row.get("content", ""), version=row.get("version", 1),
                  evidence=row.get("evidence", []), resumed=True)
        draft = progress.get("live_step")
        if draft:
            _emit(sid, "step_start", step_number=draft["step_number"], step_name=_name(draft["step_number"]))
            _emit(sid, "token_delta", step_number=draft["step_number"], delta=draft["content"], replace=True)
        if progress.get("terminal_sent"):
            _terminal(sid, progress)
        return before


async def listen(sid: str, progress: dict | None, *, cursor: int = 0,
                 poll: float = 0.1, heartbeat: float = 15):
    """只观察自己的执行轮次，关闭页面不会取消后台任务。"""
    try:
        yield ": connected\n\n"
        last = time.monotonic()
        while True:
            if progress:
                publish(sid, progress)
            frames = bus.frames_since(sid, cursor)
            for seq, frame in frames:
                if seq > cursor:
                    cursor = seq
                    last = time.monotonic()
                    yield frame
            if not progress or progress.get("terminal_sent"):
                # 发布线程可能在复制帧与读取终态之间完成，最后再排空一次。
                for _, frame in bus.frames_since(sid, cursor):
                    yield frame
                return
            if time.monotonic() - last >= heartbeat:
                last = time.monotonic()
                yield f": ping {int(time.time() * 1000)}\n\n"
            await asyncio.sleep(poll)
    finally:
        bus.detach_consumer(sid)
