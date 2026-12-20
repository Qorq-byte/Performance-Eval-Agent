"""在临时 SQLite、真实鉴权和隔离的工作流快照上走完整 HTTP 路径。"""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from threading import Event
from types import SimpleNamespace

import pytest

from backend.agents import base_agent
from backend.agents.performance_agent import PerformanceAgent
from backend.config import settings
from backend.models.memory_models import LongTermMemory, ShortTermMemory, UserSession
from backend.models.user_models import ModelConfig, TokenUsage, User
from backend.routes import agent_routes
from backend.services import token_service
from tests.test_engineering_regressions import isolated  # noqa: F401


class OfflineModel:
    """只替换供应商构造器，保留真实的模型选择、上下文组装与记账。"""

    def __init__(self):
        self.calls = []
        self.reply = "合成答复"
        self.usage = {"input_tokens": 8, "output_tokens": 3, "total_tokens": 11}
        self.failure = None
        self.on_call = None

    def build(self, **params):
        if params["model"] == "unavailable":
            raise RuntimeError("sensitive-provider-detail")

        def invoke(messages, **kwargs):
            self.calls.append((params["model"], messages))
            if self.on_call:
                self.on_call()
            if self.failure:
                raise self.failure
            return SimpleNamespace(content=self.reply, usage_metadata=self.usage)

        return SimpleNamespace(invoke=invoke)


@pytest.fixture
def api(isolated, monkeypatch):
    llm = OfflineModel()
    build = base_agent.build_configured_llm

    def offline(*args, **kwargs):
        kwargs["openai_factory"] = llm.build
        return build(*args, **kwargs)

    with isolated.db.begin() as db:
        db.add_all(ModelConfig(
            platform="compatible", model_name=name, api_key="synthetic-key", api_base_url="http://127.0.0.1:1/v1",
        ) for name in ["deepseek-chat", "gpt-4o", "unavailable"])
    monkeypatch.setattr(base_agent, "build_configured_llm", offline)
    monkeypatch.setattr(agent_routes, "active_agents", {})
    monkeypatch.setattr(settings, "LANGCHAIN_TRACING_V2", False)
    monkeypatch.setattr(settings, "LANGCHAIN_API_KEY", "")
    for provider in ("OPENAI", "DEEPSEEK", "ANTHROPIC", "DASHSCOPE"):
        monkeypatch.setattr(settings, provider + "_API_KEY", "")
    isolated.llm = llm
    yield isolated
    for agent in agent_routes.active_agents.values():
        agent.close()


def request(api, method, path, body=None, *, uid=1, status=200):
    response = api.client.request(method, "/api/agent" + path, json=body, headers=api.headers[uid])
    assert response.status_code == status, response.text
    if status != 200:
        assert "sensitive-provider-detail" not in response.text
        return
    data = response.json()
    assert data["success"] is True, data
    return data["data"]


def start(api):
    return request(api, "POST", "/chat", {"message": "第一问", "model": "deepseek-chat"})


def change_model(api, name, **changes):
    with api.db.begin() as db:
        assert db.query(ModelConfig).filter_by(model_name=name).update(changes) == 1


def test_status_models_and_private_chat_lifecycle(api):
    status = request(api, "GET", "/status")
    assert status["active_sessions"] == 0
    assert status["database"] == "sqlite" and status["langsmith"] == "disabled"
    models = request(api, "GET", "/models")["models"]
    assert any(m["model"] == "deepseek-chat" and m["provider"] for m in models)
    assert all("api_key" not in model and "base_url" not in model for model in models)

    first = start(api)
    sid = first["session_id"]
    assert sid and first["message"] == "合成答复" and first["tokens_used"] == 11
    assert api.llm.calls == [("deepseek-chat", [{"role": "user", "content": "第一问"}])]
    assert request(api, "GET", "/status")["active_sessions"] == 1
    path = f"/session/{sid}"
    next_turn = {"session_id": sid, "message": "第二问", "model": "gpt-4o"}
    request(api, "POST", "/chat", next_turn, uid=2, status=404)
    request(api, "GET", path + "/stats", uid=2, status=404)
    request(api, "DELETE", path, uid=2, status=404)
    assert len(api.llm.calls) == 1

    second = request(api, "POST", "/chat", next_turn)
    assert second["session_id"] == sid and second["model"] == "gpt-4o"
    assert api.llm.calls[-1] == ("gpt-4o", [
        {"role": "user", "content": "第一问"},
        {"role": "assistant", "content": "合成答复"},
        {"role": "user", "content": "第二问"},
    ])
    assert request(api, "GET", path + "/stats") == {
        "short_term_memories": 4, "long_term_memories": 0, "conversation_summaries": 0,
    }
    assert api.engine.pool.checkedout() == 0
    with api.db() as db:
        assert db.query(UserSession).filter_by(session_id=sid).one().user_id == "1"
        charges = db.query(TokenUsage).filter_by(session_id=sid).order_by(TokenUsage.id)
        assert [(c.model_name, c.total_tokens) for c in charges] == [("deepseek-chat", 11), ("gpt-4o", 11)]
        assert db.get(User, 1).tokens_used == 22
    assert request(api, "DELETE", path)["session_id"] == sid
    assert request(api, "GET", "/status")["active_sessions"] == 0
    request(api, "GET", path + "/stats", status=404)


def test_first_failed_turn_leaves_no_empty_session(api, monkeypatch):
    body = {"message": "首轮失败", "model": "deepseek-chat"}
    api.llm.failure = RuntimeError("sensitive-provider-detail")
    request(api, "POST", "/chat", body, status=502)
    api.llm.failure = None

    def fail(*args, **kwargs):
        raise RuntimeError("sensitive-provider-detail")

    monkeypatch.setattr(token_service, "record_token_usage", fail)
    request(api, "POST", "/chat", body, status=500)
    assert not agent_routes.active_agents
    with api.db() as db:
        assert db.query(UserSession).count() == db.query(ShortTermMemory).count() == 0
        assert db.query(TokenUsage).count() == 0


def test_cached_chat_rechecks_model_credentials_and_enabled_state(api):
    sid = start(api)["session_id"]
    agent = agent_routes.active_agents[sid]
    body = {"session_id": sid, "message": "检查更新"}
    original = agent.llm
    request(api, "POST", "/chat", body)
    assert agent.llm is original
    change_model(api, "deepseek-chat", api_key="synthetic-rotated")
    request(api, "POST", "/chat", body)
    assert agent.llm is not original

    change_model(api, "deepseek-chat", api_key="")
    request(api, "POST", "/chat", body, status=503)
    change_model(api, "deepseek-chat", api_key="synthetic-restored", is_enabled=False)
    request(api, "POST", "/chat", body, status=422)
    assert len(api.llm.calls) == 3
    change_model(api, "deepseek-chat", is_enabled=True, model_id="replacement-id")
    request(api, "POST", "/chat", {**body, "temperature": 0, "top_p": 0.2})
    assert api.llm.calls[-1][0] == "replacement-id"
    assert agent.temperature == 0 and agent.top_p == 0.2


def test_busy_session_refuses_concurrent_changes_and_releases_connections(api):
    sid = start(api)["session_id"]
    body = {"session_id": sid, "message": "处理中"}
    started, finish = Event(), Event()

    def block():
        started.set()
        assert finish.wait(10)

    api.llm.on_call = block
    with ThreadPoolExecutor(max_workers=1) as pool:
        pending = pool.submit(request, api, "POST", "/chat", body)
        try:
            assert started.wait(10)
            assert api.engine.pool.checkedout() == 0
            request(api, "POST", "/chat", body, status=409)
            request(api, "DELETE", f"/session/{sid}", status=409)
            assert len(api.llm.calls) == 2
        finally:
            finish.set()
        assert pending.result()["session_id"] == sid
    assert request(api, "GET", f"/session/{sid}/stats")["short_term_memories"] == 4


def test_chat_uses_latest_fifty_messages_in_order_even_when_timestamps_match(api):
    sid = start(api)["session_id"]
    with api.db.begin() as db:
        db.add_all(ShortTermMemory(
            session_id=sid, role="user" if n % 2 == 0 else "assistant",
            content=str(n), created_at=datetime(2090, 1, 1),
        ) for n in range(54))
        db.add(LongTermMemory(session_id=sid, memory_type="fact", content="档案来自本校"))
    request(api, "POST", "/chat", {"session_id": sid, "message": "最新问题"})
    messages = api.llm.calls[-1][1]
    assert messages[0]["role"] == "system" and "档案来自本校" in messages[0]["content"]
    assert [m["content"] for m in messages[1:]] == [str(n) for n in range(4, 54)] + ["最新问题"]
    assert api.engine.pool.checkedout() == 0


def test_chat_memory_opt_out_and_unreported_usage_do_not_fabricate_consumption(api):
    sid = start(api)["session_id"]
    body = {"session_id": sid, "message": "独立问答", "use_memory": False}
    api.llm.reply = [{"type": "text", "text": "分块"}, {"type": "text", "text": "答复"}]
    api.llm.usage = {"input_tokens": 6, "output_tokens": 3}
    data = request(api, "POST", "/chat", body)
    assert data["message"] == "分块答复" and data["tokens_used"] == 9 and not data["estimated"]
    assert api.llm.calls[-1][1] == [{"role": "user", "content": "独立问答"}]
    api.llm.usage = None
    assert request(api, "POST", "/chat", body)["estimated"]
    with api.db() as db:
        assert db.query(ShortTermMemory).count() == 2
        assert db.query(TokenUsage).count() == 2 and db.get(User, 1).tokens_used == 20


def test_chat_failed_switch_provider_and_commit_leave_a_retryable_session(api, monkeypatch):
    sid = start(api)["session_id"]
    agent = agent_routes.active_agents[sid]
    original = agent.llm
    with pytest.raises(RuntimeError):
        agent.switch_model("unavailable", 0.01, 0.1)
    assert (agent.model_name, agent.temperature, agent.top_p, agent.llm) == ("deepseek-chat", 0.7, 0.9, original)
    body = {"session_id": sid, "message": "失败后重试"}
    api.llm.failure = RuntimeError("sensitive-provider-detail")
    request(api, "POST", "/chat", body, status=502)
    api.llm.failure = None
    api.llm.reply = " "
    request(api, "POST", "/chat", body, status=502)
    api.llm.reply = "有效内容"
    original_record = token_service.record_token_usage

    def fail_after_flush(*args, **kwargs):
        original_record(*args, **kwargs)
        raise RuntimeError("sensitive-provider-detail")

    with monkeypatch.context() as patch:
        patch.setattr(token_service, "record_token_usage", fail_after_flush)
        request(api, "POST", "/chat", body, status=500)
    assert api.engine.pool.checkedout() == 0
    with api.db() as db:
        assert db.query(ShortTermMemory).count() == 2
        assert db.query(TokenUsage).count() == 1 and db.get(User, 1).tokens_used == 11
    assert request(api, "POST", "/chat", body)["message"] == "有效内容"
    assert [m["content"] for m in api.llm.calls[-1][1]] == ["第一问", "合成答复", "失败后重试"]


@pytest.fixture
def workflow(api):
    leaves = [
        {"id": "i1", "name": "按期验收", "score": 50, "scoring_standard": "逾期一周扣五分"},
        {"id": "i2", "name": "资料归档", "score": 50},
    ]
    group = {"id": "b", "name": "过程控制", "score": 100, "children": leaves}
    PerformanceAgent.update_state_backup("owned", {
        "project_name": "合成学校", "model_name": "gpt-4o", "effective_data": "验收逾期一周",
        "indicator_system": {"level1_indicators": [
            {"id": "a", "name": "项目管理", "score": 100, "children": [group]},
        ]},
        "indicator_score_map": {
            "i1": {"actual_score": 45, "source": "manual", "score_reason": "逾期一周"},
            "i2": {"actual_score": 48, "source": "manual", "score_reason": "缺一份附件"},
        },
        "score_version": 3, "indicator_analysis": "验收扣五分", "problems_analysis": "未按期归档",
        "step_results": {str(i): {"content": f"步骤{i}"} for i in (7, 8, 9, 10, 11, 12, 13, 14)},
        "logic_verification": "旧校对", "consistency": {"passed": True},
    })
    return PerformanceAgent.load_state_backup("owned")


def test_perspective_and_indicator_analysis_use_current_facts_and_bill_the_owner(api, workflow):
    path = "/workflow/generate-indicator-analysis"
    item = {"indicator_id": "i1", "evaluation_point": "验收", "score": 45, "reason": "晚七日"}
    body = {"session_id": "owned", "indicator_id": "i1", "level3_name": "伪造名称",
            "score_inputs": [item], "score_version": 3}
    request(api, "POST", path, body, uid=2, status=404)
    request(api, "POST", path, {**body, "score_version": 2}, status=409)
    request(api, "POST", path, {**body, "score_inputs": [{**item, "score": 51}]}, status=422)
    assert not api.llm.calls
    api.llm.reply = "按期验收得45分。"
    assert request(api, "POST", path, body) == {"analysis": api.llm.reply, "indicator_id": "i1"}
    model, prompt = api.llm.calls[-1]
    assert model == "gpt-4o" and "伪造名称" not in prompt
    assert all(t in prompt for t in ["验收逾期一周", "按期验收", "逾期一周扣五分", "晚七日", "得分=45"])

    api.llm.reply = "审计建议核查归档记录。"
    view = request(api, "POST", "/workflow/owned/perspective", {"perspective": "audit"}, uid=3)
    assert view["perspective"] == "audit" and view["analysis"] == api.llm.reply
    assert "审计" in view["perspective_name"] and view["session_id"] == "owned"
    model, prompt = api.llm.calls[-1]
    assert model == "gpt-4o" and all(t in str(prompt) for t in ["合成学校", "验收扣五分", "未按期归档", "审计"])
    assert len(api.llm.calls) == 2
    assert PerformanceAgent.load_state_backup("owned") == workflow
    with api.db() as db:
        charges = db.query(TokenUsage).filter_by(session_id="owned").order_by(TokenUsage.id)
        assert [(c.user_id, c.step_number, c.model_name, c.total_tokens) for c in charges] == [
            (1, 7, "gpt-4o", 11), (1, 9, "gpt-4o", 11),
        ]
        assert db.get(User, 1).tokens_used == 22


def test_perspective_rejects_invalid_roles_and_missing_credentials(api, workflow):
    path = "/workflow/owned/perspective"
    request(api, "POST", path, {"perspective": "audit"}, uid=2, status=404)
    request(api, "POST", path, {"perspective": "invalid"}, status=422)
    change_model(api, "gpt-4o", api_key="")
    request(api, "POST", path, {"perspective": "finance"}, status=503)
    assert not api.llm.calls
    assert PerformanceAgent.load_state_backup("owned") == workflow


def test_confirm_deductions_reloads_authoritative_amounts_and_marks_review(api, workflow):
    path = "/workflow/confirm-deductions"
    selected = {"indicator_id": "i1", "deduction": 99, "indicator_name": "外部改名"}
    manual = [{"problem": "印章缺页", "reason": "附件缺失"}]
    body = {"session_id": "owned", "selected_points": [selected], "manual_problems": manual, "score_version": 3}
    request(api, "POST", path, body, uid=2, status=404)
    request(api, "POST", path, {**body, "score_version": 2}, status=409)
    request(api, "POST", path, {**body, "selected_points": [selected, selected]}, status=422)
    assert PerformanceAgent.load_state_backup("owned") == workflow
    result = request(api, "POST", path, body)
    assert result["confirmed_count"] == result["manual_count"] == 1
    assert result["review_steps"] == [9, 10, 11, 14] and result["score_version"] == 3
    saved = PerformanceAgent.load_state_backup("owned")
    assert saved["deductions_confirmed"] and saved["indicator_score_map"] == workflow["indicator_score_map"]
    point, = saved["confirmed_deduction_points"]
    assert point["indicator_name"] == "按期验收" and point["deduction"] == 5
    assert saved["logic_verification"] == "" and saved["consistency"] == {}
    reloaded = request(api, "GET", "/workflow/owned/extract-deductions")
    assert reloaded["manual_problems"] == manual
    assert [(p["indicator_id"], p["selected"]) for p in reloaded["deduction_points"]] == [
        ("i1", True), ("i2", False),
    ]
