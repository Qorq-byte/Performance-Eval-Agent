"""Fixed offline samples. Provider calls are recorded test doubles, never live models."""
from types import SimpleNamespace

import pytest
from pydantic import ValidationError

from backend.agents import performance_agent as pa
from backend.agents.states.performance_state import PerformanceState
from backend.routes.agent_routes import WorkflowRequest
from backend.services import progress_bus


@pytest.mark.parametrize(("profile", "expected"), [
    ("normal", (.21, .34)), ("普通", (.21, .34)), ("tight", (.3, .5)),
    ("precise", (.3, .5)), ("发散", (.9, .95)), ("creative", (.9, .95)),
])
def test_temperature_is_forwarded_once(profile, expected, monkeypatch):
    calls = []
    monkeypatch.setattr(pa, "BaseAgent", lambda **kwargs: calls.append(kwargs))
    instance = pa.PerformanceAgent(temperature=.21, top_p=.34, temperature_profile=profile)
    assert (instance.temperature, instance.top_p) == expected
    assert (calls[0]["temperature"], calls[0]["top_p"]) == expected


@pytest.mark.parametrize("extra", [
    {"temperature": -1}, {"temperature": 2.1}, {"top_p": 1.1},
    {"top_p": 0}, {"project_name": "   "}, {"temperature_profile": "typo"},
])
def test_invalid_generation_options_fail_before_claim(extra):
    with pytest.raises(ValidationError):
        WorkflowRequest.model_validate({"project_name": "示例", **extra})


def fake_agent(monkeypatch, *, compare=False):
    prompts, calls = [], []
    instance = pa.PerformanceAgent.__new__(pa.PerformanceAgent)
    instance.session_id = "audit-provider"
    instance.temperature = .21
    instance.top_p = .34
    instance.temperature_profile = pa.TemperatureProfile.NORMAL
    instance.model_name = "alpha"
    instance.use_rag = False
    instance.base_agent = SimpleNamespace(llm=object())
    monkeypatch.setattr("backend.agents.base_agent.BaseAgent", lambda **kwargs: None)

    def system(step, **kw):
        prompts.append((step, kw))
        kw.get("prompt_trace", {}).update({"version": 2, "source": "fixture"})
        return "仅采用本项目材料。"

    instance.prompt_manager = SimpleNamespace(
        get_system_prompt=system, get_human_prompt=lambda step, **kw: "验收样本")
    monkeypatch.setattr(pa, "SessionLocal", lambda: SimpleNamespace(close=lambda: None))
    monkeypatch.setattr(pa, "retrieve_step_evidence", lambda *args: [])
    monkeypatch.setattr(instance, "_record_usage", lambda *args, **kw: calls.append(kw.get("model_name")))
    state = {"session_id": instance.session_id, "raw_text": "验收资料" * 300, "project_name": "旧桥修缮",
             "project_type": "财政评价", "step_control": {"comparison_mode": "multi_compare" if compare else "single"},
             "system_config": {"enabled_models": ["alpha", "beta"]}}
    return instance, state, prompts, calls


def test_real_prompt_pipeline_sends_system_and_attributes_both_candidates(monkeypatch):
    agent, state, prompts, usage = fake_agent(monkeypatch, compare=True)
    received = []

    def llm(step, model):
        def invoke(messages, config):
            received.append((model, messages))
            return SimpleNamespace(content=model + " 核验结论", usage_metadata={
                "input_tokens": 4, "output_tokens": 6, "total_tokens": 10})
        return SimpleNamespace(invoke=invoke)

    monkeypatch.setattr(agent, "_llm_for_step", llm)
    result = agent._execute_step(state, 8)
    assert result in {"alpha 核验结论", "beta 核验结论"}
    assert [m for m, _ in received] == ["alpha", "beta"] == usage
    assert all(msg[0].type == "system" and msg[0].content == "仅采用本项目材料。" for _, msg in received)
    assert all(msg[1].type == "human" and "验收样本" in msg[1].content for _, msg in received)
    assert prompts[0][1]["project_type"] == "财政评价"
    assert state["prompt_versions"]["8"]["version"] == 2
    assert state["comparison_history"][8]["selected_best"] in {"alpha", "beta"}
    assert "prompt_versions" in PerformanceState.__annotations__


def test_permanent_provider_error_is_not_sent_again_by_outer_step(monkeypatch):
    agent, state, _, _ = fake_agent(monkeypatch)
    calls = []

    class Denied(Exception):
        status_code = 403

    def invoke(messages, config):
        calls.append(messages)
        raise Denied()

    agent.base_agent.llm = SimpleNamespace(invoke=invoke)
    with pytest.raises(Denied):
        agent._execute_step(state, 8)
    assert len(calls) == 1 and len(state["llm_attempts"]) == 1


def test_partial_stream_is_never_replayed_or_merged_into_second_call(monkeypatch):
    agent, state, _, _ = fake_agent(monkeypatch)
    sid = agent.session_id
    seen = []

    def stream(messages, config):
        seen.append("stream")
        yield SimpleNamespace(content="第一段")
        raise ConnectionError("fixture network interruption")

    def invoke(messages, config):
        seen.append("invoke")
        return SimpleNamespace(content="第二次调用")

    agent.base_agent.llm = SimpleNamespace(stream=stream, invoke=invoke)
    progress_bus.begin(sid)
    progress_bus.attach_consumer(sid)
    try:
        with pytest.raises(RuntimeError, match="中断"):
            agent._invoke_llm(["材料"], 8, state)
        assert seen == ["stream"]
        assert progress_bus.drain_deltas(sid) == [(8, "第一段")]
    finally:
        progress_bus.clear(sid)


def test_material_manual_inputs_and_bounded_summary(monkeypatch):
    agent, state, _, _ = fake_agent(monkeypatch)
    state.update({"scoring_standards": {"raw": "人工调整，验收单为必要依据"},
                  "manual_problems": [{"description": "核验滞后", "reason": "未按期验收"}],
                  "score_summary": {"complete": False, "grade": "待核实", "total_count": 10,
                                    "chart_data": {"unused": "x" * 20000}}})
    for step in (6, 7):
        assert "人工调整" in agent._build_human_vars(state, step)["scoring_standards_full"]
    assert "核验滞后" in agent._build_human_vars(state, 9)["manual_problems"]
    compact = agent._build_human_vars(state, 11)["score_summary_json"]
    assert "待核实" in compact and "chart_data" not in compact and len(compact) < 500
