"""离线回环服务契约。所有请求仅发送到本次测试启动的 127.0.0.1 随机端口。"""
from http.client import HTTPConnection, IncompleteRead
import json
import threading
import time

import pytest

from tests.local_provider_fixture import FixtureServer, TEST_KEY, USAGE, classify, synthetic_reply

COMPLETIONS = "/v1/chat/completions"
PAYLOAD = {"model": "deepseek-chat", "messages": [{"role": "user", "content": "synthetic-private-prompt"}]}


@pytest.fixture
def local():
    with FixtureServer(delay=0.7) as server:
        assert server.server_address == ("127.0.0.1", server.server_port)
        thread = threading.Thread(target=server.serve_forever, args=(0.02,), daemon=True)
        thread.start()

        def request(path, data=None, key=TEST_KEY):
            client = HTTPConnection(*server.server_address, timeout=5)
            headers = {"Authorization": "Bearer " + key} if key else {}
            try:
                if data is None:
                    client.request("GET", path, headers=headers)
                else:
                    client.request("POST", path, body=json.dumps(data).encode(), headers=headers)
                response = client.getresponse()
                if response.getheader("Content-Type").startswith("text/event-stream"):
                    lines = response.read().decode().splitlines()
                    assert lines[-2] == "data: [DONE]"
                    return response.status, [json.loads(line[6:]) for line in lines[:-2] if line]
                return response.status, json.loads(response.read())
            finally:
                client.close()

        try:
            yield request
        finally:
            server.shutdown()
            thread.join(2)
            assert not thread.is_alive()


def test_health_auth_and_fault_controls(local, capsys):
    assert local("/health", key=None) == (200, {"fixture": True, "status": "ready"})
    assert local("/calls", key=None)[0] == 401
    assert local(COMPLETIONS, PAYLOAD, key="bogus-private-key")[0] == 401
    assert local("/control", {}, key=None)[0] == 401
    assert local("/control", {"step": 15, "error": "malformed"})[0] == 400
    assert local("/control", {"kind": "chat", "error": "rate_limit", "count": 1})[0] == 200
    assert local(COMPLETIONS, {**PAYLOAD, "model": "synthetic-private-alias"})[0] == 429
    assert local("/calls")[1]["pending"] == {}
    started = time.monotonic()
    status, body = local(COMPLETIONS, {**PAYLOAD, "temperature": 0.6})
    assert time.monotonic() - started >= 0.68
    assert status == 200 and body["usage"] == USAGE
    assert body["choices"][0]["message"]["role"] == "assistant"
    assert body["choices"][0]["finish_reason"] == "stop"
    metadata = local("/calls")[1]
    assert len(metadata["calls"]) == 2
    assert metadata["calls"][1]["temperature"] == 0.6
    assert metadata["calls"][0]["model"] == "custom"
    out, err = capsys.readouterr()
    for secret in ("synthetic-private-prompt", "bogus-private-key", TEST_KEY, "synthetic-private-alias"):
        assert secret not in out + err + json.dumps(metadata)


def test_sse_usage_and_interruption(local):
    status, chunks = local(COMPLETIONS, {**PAYLOAD, "stream": True})
    assert status == 200 and len(chunks) > 3
    assert chunks[0]["choices"][0]["delta"]["role"] == "assistant"
    assert chunks[-2]["choices"][0]["finish_reason"] == "stop"
    assert chunks[-1]["choices"] == [] and chunks[-1]["usage"] == USAGE
    text = "".join(c["choices"][0]["delta"].get("content", "") for c in chunks[:-1])
    assert text == synthetic_reply("chat", None, "", "")
    assert local("/control", {"error": "disconnect"})[0] == 200
    with pytest.raises(IncompleteRead):
        local(COMPLETIONS, {**PAYLOAD, "stream": True})


def test_step_scoped_fault_and_reset(local):
    assert local("/control", {"step": 7, "error": "invalid", "count": 2})[0] == 200
    grade = {**PAYLOAD, "messages": [{"role": "system", "content": "绩效评价评分专家"}, *PAYLOAD["messages"]]}
    assert local(COMPLETIONS, grade)[0] == 400
    assert local("/calls")[1]["pending"]["count"] == 1
    assert local("/control", {})[1]["pending"] == {}
    assert local(COMPLETIONS, {**PAYLOAD, "messages": []})[0] == 400
    assert local(COMPLETIONS, {**PAYLOAD, "stream": "false"})[0] == 400
    assert len(local("/calls")[1]["calls"]) == 1


@pytest.mark.parametrize("step", range(1, 15))
def test_default_prompt_recognized(step):
    from backend.agents.prompts.default_prompts import PromptTemplateFactory

    system = PromptTemplateFactory.build_system_message(step).content
    assert classify(system, "") == ("workflow", step)
    assert synthetic_reply("workflow", step, system, "")


def test_custom_tree_and_real_evidence_only():
    human = synthetic_reply("workflow", 3, "", "").replace("L3_01_01_01", "CUSTOM")
    sample = human + "\n提示示例 [P0-1-2]\n"
    pending = json.JSONDecoder().raw_decode(synthetic_reply("workflow", 7, "", sample))[0]["scores"]
    assert "CUSTOM" in pending
    assert all(x["actual_score"] == "待核实" and not x["evidence_id"] for x in pending.values())
    scored = synthetic_reply("workflow", 7, "", sample + "## 可追溯证据\n[P3-5-8] 合成项目资料")
    rows = json.JSONDecoder().raw_decode(scored)[0]["scores"]
    assert len(rows) == 20 and sum(x["actual_score"] for x in rows.values()) == 99
    assert {x["evidence_id"] for x in rows.values()} == {"P3-5-8"}


def test_revision_and_assistant_roles():
    human = "依据证据及人工要求修订步骤 8（经验）\n\n【原文】\n试验正文\n\n【修订要求】\n检查"
    assert classify("", human) == ("refine", 8)
    assert synthetic_reply("refine", 8, "", human).startswith("试验正文\n\n复核补充")
    assert classify("你是 Performance Eval Agent 的 AI 助手", human) == ("chat", None)
    assert classify("", "你是绩效评价报告逻辑校对专家") == ("logic", None)
    assert classify("", "你是绩效评价报告格式审查专家") == ("format", None)


def test_fixture_only_echoes_present_sample_facts():
    human = "云海市政道路建设工程项目\n总投资5000万元，建设周期2年。"
    text = synthetic_reply("workflow", 2, "", human)
    assert "总投资5000万元" in text and "建设周期2年" in text
    assert "监理记录" not in text and "支出进度" not in text


def test_score_trace_requires_exact_source_line_and_hit():
    from tests.workflow_evaluation import _traceable

    key = "P1-2-1"
    row = {"evidence_id": key, "score_reason": "复核", "evidence_anchor": {"ok": True, "matched": [key]}}
    hit = {"source": "fe_wf_sample.txt", "kind": "project", "text": "验收资料\n监理记录"}
    lines = ["验收资料", "监理记录"]
    assert _traceable(row, {key: hit}, lines)
    assert not _traceable(row, {}, lines)
    assert not _traceable(row, {key: {**hit, "source": "other.txt"}}, lines)
    assert not _traceable(row, {key: hit}, ["验收资料", "不同内容"])
    assert not _traceable({**row, "score_reason": ""}, {key: hit}, lines)
