"""Real HTTP/SSE boundaries with isolated database, graph and controllable provider."""
import asyncio
import json
from threading import Event
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from backend.agents import performance_agent
from backend.models.user_models import User, WorkflowSession
from backend.routes import _shared_state, agent_routes as routes, report_routes
from backend.services import progress_bus
from tests.test_engineering_regressions import isolated  # noqa: F401

API = "/api/agent/workflow"


def events(raw):
    return [json.loads(line[6:]) for line in raw.splitlines() if line.startswith("data: ")]


def fake_workflow(monkeypatch, invoke):
    closed = Event()
    fake = SimpleNamespace(app=SimpleNamespace(invoke=invoke), close=closed.set,
                           get_state=lambda cfg: SimpleNamespace(values={}, tasks=[]))

    def create(sid, params):
        _shared_state.active_workflows[sid] = fake
        return fake, sid

    monkeypatch.setattr(routes, "_get_or_create_workflow", create)
    return closed


def test_stream_resumes_a_persisted_terminal_once_and_checks_owner(isolated):
    progress_bus.clear("owned")
    client, headers = isolated.client, isolated.headers
    assert client.get(API + "/owned/stream", headers=headers[2]).status_code == 404
    result = client.get(API + "/owned/stream", headers={**headers[1], "Last-Event-ID": "88"})
    frames = events(result.text)
    assert [p["event"] for p in frames].count("complete") == 1
    assert frames[-1]["final_report_preview"] == "existing report"
    assert frames[-1]["seq"] > 88
    assert not progress_bus.has_consumer("owned")


@pytest.mark.parametrize("admin", [False, True])
def test_stop_protects_terminal_record_while_old_provider_is_returning(isolated, monkeypatch, admin):
    entered, release = Event(), Event()
    sid = "admin-stop" if admin else "user-stop"

    def invoke(state, config):
        entered.set()
        assert release.wait(10)
        return {"completed_steps": list(range(1, 15)), "final_report": "迟到内容"}

    closed = fake_workflow(monkeypatch, invoke)

    async def drive():
        with isolated.db() as db:
            response = await routes.start_workflow_stream(
                routes.WorkflowRequest(project_name="终止核验", session_id=sid), db.get(User, 1), db)
        try:
            assert await asyncio.to_thread(entered.wait, 5)
            url = f"/api/admin/workflows/{sid}/fail" if admin else f"{API}/{sid}/stop"
            assert isolated.client.post(url, headers=isolated.headers[2]).status_code in (403, 404)
            result = isolated.client.post(url, headers=isolated.headers[3 if admin else 1])
            assert result.status_code == 200 and result.json()["success"]
            assert not closed.is_set(), "模型调用进行中，不能从另一个线程关闭其实例"
            assert sid in _shared_state._WORKFLOW_PROGRESS
        finally:
            release.set()
            frames = events("".join([s async for s in response.body_iterator]))
        assert frames[-1]["event"] == "error"
        assert all(p["event"] != "complete" for p in frames)

    asyncio.run(drive())
    assert closed.is_set() and sid not in _shared_state._WORKFLOW_PROGRESS
    assert sid not in _shared_state.active_workflows
    with isolated.db() as db:
        row = db.query(WorkflowSession).filter_by(session_id=sid).one()
        assert row.status == ("failed" if admin else "cancelled")
        assert not row.final_report and row.completed_at


@pytest.mark.parametrize("result,expected", [
    ({"completed_steps": [1], "errors": ["未完成"]}, "failed"),
    ({"completed_steps": [1, 2, 3], "__interrupt__": [SimpleNamespace(value={"step_number": 3})]}, "paused"),
])
def test_sync_start_respects_interrupt_and_failure(isolated, monkeypatch, result, expected):
    sid = "sync-" + expected
    fake_workflow(monkeypatch, lambda state, config: result)
    response = isolated.client.post(API + "/start", headers=isolated.headers[1],
                                    json={"project_name": "同步执行", "session_id": sid})
    if expected == "failed":
        assert response.status_code >= 400 or response.json()["success"] is False
    else:
        assert response.json()["data"]["status"] == "paused"
        assert response.json()["data"]["approval_step"] == 3
    with isolated.db() as db:
        assert db.query(WorkflowSession).filter_by(session_id=sid).one().status == expected


def test_delta_is_ordered_and_disconnect_recovers_terminal(isolated, monkeypatch):
    sid = "delta-order"

    def invoke(state, config):
        p = progress_bus.get_progress(sid)
        p["started_steps"].append(1)
        progress_bus.push_delta(sid, 1, "甲")
        progress_bus.push_delta(sid, 1, "乙")
        p["step_results"]["1"] = {"content": "甲乙"}
        return {"completed_steps": list(range(1, 15)), "final_report": "流关闭后仍完成"}

    fake_workflow(monkeypatch, invoke)
    response = isolated.client.post(API + "/start-stream", headers=isolated.headers[1],
                                    json={"project_name": "时序", "session_id": sid})
    frames = events(response.text)
    kinds = [p["event"] for p in frames]
    assert kinds[0] == "step_start"
    assert kinds.index("token_delta") < kinds.index("step_complete") < kinds.index("complete")
    assert "".join(p["delta"] for p in frames if p["event"] == "token_delta") == "甲乙"
    replay = isolated.client.get(f"{API}/{sid}/stream", headers={
        **isolated.headers[1], "Last-Event-ID": str(frames[-2]["seq"])})
    assert [p["event"] for p in events(replay.text)] == ["complete"]
    assert not progress_bus.has_consumer(sid)


def test_database_commit_failure_keeps_backup_and_report(isolated, monkeypatch):
    before = {"step_results": {"14": {"content": "existing report"}}, "final_report": "existing report"}
    performance_agent.PerformanceAgent.update_state_backup("owned", before)
    # 按落盘后还原的快照比较，旧记录会补齐 raw_outputs.default。
    before = performance_agent.PerformanceAgent.load_state_backup("owned")
    file = performance_agent.STATE_BACKUP_DIR / "owned.json"
    original_bytes = file.read_bytes()
    with isolated.db() as db:
        def fail():
            raise RuntimeError("injected transaction failure")
        monkeypatch.setattr(db, "commit", fail)
        with pytest.raises(HTTPException) as err:
            report_routes._save_report("owned", "不应保存", db)
        assert err.value.status_code == 500
    assert file.read_bytes() == original_bytes
    assert performance_agent.PerformanceAgent.load_state_backup("owned") == before
    with isolated.db() as db:
        assert db.query(WorkflowSession).filter_by(session_id="owned").one().final_report == "existing report"


def test_invalid_backup_is_preserved(isolated):
    root = performance_agent.STATE_BACKUP_DIR
    root.mkdir(exist_ok=True, parents=True)
    path = root / "owned.json"
    path.write_text("{incomplete", encoding="utf-8")
    result = isolated.client.post(API + "/save-report", headers=isolated.headers[1],
                                  json={"session_id": "owned", "content": "覆盖"})
    assert result.status_code == 500
    assert path.read_text(encoding="utf-8") == "{incomplete"


def test_module_revision_and_report_order_are_applied(isolated):
    client, h = isolated.client, isolated.headers[1]
    performance_agent.PerformanceAgent.update_state_backup("owned", {
        "basic_info": "项目情况", "work_introduction": "评价流程", "final_report": "existing report"})
    revision = client.get(API + "/owned/modules", headers=h).json()["data"]["revision"]
    req = {"session_id": "owned", "module_key": "special", "module_name": "专项复核",
           "content": "已比对验收记录", "revision": revision}
    assert client.post(API + "/add-custom-module", json=req, headers=h).json()["data"]["review_steps"] == [14]
    assert client.post(API + "/update-module-content", json=req, headers=h).status_code == 409
    modules = client.get(API + "/owned/modules", headers=h).json()["data"]
    assert modules["modules"][0]["name"] == "专项复核"
    custom = [{"key": "step12_basic_info", "name": "二、概况"}, {"key": "step13_work_intro"}]
    assert client.post(API + "/report-order", json={"session_id": "owned", "sections": custom},
                       headers=h).json()["success"]
    report = client.post(API + "/assemble-report", json={"session_id": "owned"}, headers=h).json()["data"]
    assert "## 一、概况" in report["report"] and report["report"].index("专项复核") < report["report"].index("评价流程")
    assert not report["draft"] and report["section_count"] == 2
    assert client.post(API + "/export", headers=h, json={"session_id": "owned", "revision": "stale",
                                                        "force": True}).status_code == 409

def test_manual_pause_restarts_next_graph_node_only(isolated, monkeypatch):
    from tests.test_engineering_regressions import _quality_system
    sid = "manual-pause"
    entered, released = Event(), Event()
    calls = []

    def fake(self, state, step):
        calls.append(step)
        if step == 1:
            entered.set()
            assert released.wait(15)
        if step == 2:
            # 恢复请求已返回，浏览器的 GET /stream 尚未到达。
            assert not progress_bus.has_consumer(sid)
            assert progress_bus.wants_deltas(sid)
            progress_bus.push_delta(sid, step, "恢复首段")
        if step == 3:
            return json.dumps(_quality_system("服务质量"), ensure_ascii=False)
        return f"合成验收正文，步骤 {step}"

    monkeypatch.setattr(performance_agent, "BaseAgent", lambda **kwargs: None)
    monkeypatch.setattr(performance_agent.PerformanceAgent, "_execute_step", fake)

    async def run():
        with isolated.db() as db:
            response = await routes.start_workflow_stream(
                routes.WorkflowRequest(project_name="手工暂停", session_id=sid, require_approval=True),
                db.get(User, 1), db)
        try:
            assert await asyncio.to_thread(entered.wait, 8)
            assert routes.pause_workflow(sid).data["status"] == "pausing"
        finally:
            released.set()
        data = events("".join([f async for f in response.body_iterator]))
        assert data[-1]["event"] == "paused"
        assert calls == [1]
        with isolated.db() as db:
            status = (await routes.get_workflow_status(sid, db)).data
            assert status["status"] == "paused" and status["resumable"] and not status["requires_approval"]
        resumed = await routes.resume_workflow(sid)
        assert resumed.data["status"] == "running"
        for _ in range(200):
            if sid not in _shared_state._WORKFLOW_PROGRESS:
                break
            await asyncio.sleep(.025)
        assert calls == [1, 2, 3]
        with isolated.db() as db:
            status = (await routes.get_workflow_status(sid, db)).data
            assert status["status"] == "awaiting_approval" and status["approval_step"] == 3
        with pytest.raises(HTTPException):
            await routes.resume_workflow(sid)
        replay = [json.loads(frame.split("data: ", 1)[1]) for _, frame in progress_bus.frames_since(sid, 0)]
        assert replay[-1]["event"] == "waiting_approval"
        assert all(frame["event"] != "paused" for frame in replay)
        assert [frame["delta"] for frame in replay if frame["event"] == "token_delta"] == ["恢复首段"]
        assert not progress_bus.wants_deltas(sid)

    asyncio.run(run())


def test_partial_reassembly_is_preview_and_cannot_bypass_review(isolated):
    client, h = isolated.client, isolated.headers[1]
    performance_agent.PerformanceAgent.update_state_backup("owned", {
        "review_steps": [9, 14], "problems_analysis": "旧结论不应出现在重组稿中",
        "step_results": {"9": {"content": "旧结论"}, "14": {"content": "existing report"}},
    })
    assembled = client.post(API + "/assemble-report", headers=h, json={"session_id": "owned"}).json()["data"]
    assert assembled["draft"] and "待复核" in assembled["report"] and "旧结论" not in assembled["report"]
    assert client.get(API + "/owned/report", headers=h).json()["data"]["content"] == "existing report"
    assert client.post(API + "/owned/steps/14/review", headers=h).status_code == 409
    assert client.post(API + "/export-step", headers=h,
                       json={"session_id": "owned", "step_number": 14, "force": True}).status_code == 409


def test_rejected_old_rollback_and_true_version_timestamp(isolated):
    client, h = isolated.client, isolated.headers[1]
    performance_agent.PerformanceAgent.update_state_backup("owned", {
        "step_results": {"9": {"content": "第一稿", "version": 1, "created_at": "2025-01-02T12:00:00Z"}}})
    url = API + "/owned/steps/9"
    assert client.put(url, headers=h, json={"version": 1, "content": "第二稿"}).status_code == 200
    rows = client.get(url + "/history", headers=h).json()["data"]
    assert rows[1]["updated_at"] == "2025-01-02T12:00:00Z"
    assert client.post(url + "/rollback", headers=h,
                       json={"to_version": 1, "version": 1}).status_code == 409
    updated = client.post(url + "/rollback", headers=h, json={"to_version": 1, "version": 2}).json()["data"]
    assert updated["version"] == 3 and updated["refined_content"] == "第一稿"

def test_status_token_sum_is_a_number_with_mysql_decimal(isolated, monkeypatch):
    """MySQL SUM(INT) returns Decimal, which an Any response would serialize as a string."""
    from decimal import Decimal
    from sqlalchemy.orm import Query
    from backend.models.user_models import TokenUsage

    original = Query.scalar

    def decimal_sum(query):
        total = original(query)
        if 'sum(token_usage.total_tokens)' in str(query).lower() and total is not None:
            return Decimal(total)
        return total

    monkeypatch.setattr(Query, "scalar", decimal_sum)
    def status():
        return isolated.client.get(API + "/owned/status", headers=isolated.headers[1]).json()["data"]

    assert status()["tokens_used"] is None
    with isolated.db.begin() as db:
        for uid, sid, amount in [(1, "owned", 45), (1, "other", 80), (2, "owned", 13)]:
            db.add(TokenUsage(user_id=uid, session_id=sid, total_tokens=amount, model_name="test"))
    assert status()["tokens_used"] == 45
