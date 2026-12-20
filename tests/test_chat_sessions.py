"""离线聊天回归。真实 HTTP、事务和文件解析，仅模型输出与测试目录是隔离的。"""
import asyncio
from concurrent.futures import ThreadPoolExecutor
import json
from threading import Event
from types import SimpleNamespace as Obj

import pytest

from backend import database
from backend.agents.performance_agent import PerformanceAgent
from backend.models.user_models import AiConversation, AiMessage, TokenUsage, User, WorkflowSession
from backend.routes import _shared_state, agent_routes, client_routes
from backend.services import model_registry, token_service
from tests.test_chat_context import api  # noqa: F401

BASE = "/api/client/ai"
CHAT = BASE + "/chat"
STREAM = CHAT + "/stream"
VOICE = BASE + "/voice-chat"
CONVS = BASE + "/conversations"


class Completion:
    def __init__(self):
        self.calls = []
        self.closed = 0
        self.reply = "合成回复"
        self.failure = None
        self.on_call = lambda: None
        self.usage = Obj(prompt_tokens=7, completion_tokens=3, total_tokens=10)

    def create(self, **kwargs):
        self.calls.append(kwargs)
        self.on_call()
        if kwargs.get("stream"):
            return self.chunks()
        if self.failure:
            raise self.failure
        return Obj(choices=[Obj(message=Obj(content=self.reply))], usage=self.usage)

    def chunks(self):
        for piece in self.reply:
            yield Obj(choices=[Obj(delta=Obj(content=piece), finish_reason=None)])
        if self.failure:
            raise self.failure
        yield Obj(choices=[Obj(delta=Obj(content=None), finish_reason="stop")])
        yield Obj(choices=[], usage=self.usage)

    def close(self):
        self.closed += 1


@pytest.fixture
def env(api, tmp_path, monkeypatch):
    client, headers, factory, _ = api
    completions = Completion()
    fake = Obj(chat=Obj(completions=completions), close=completions.close)
    monkeypatch.setattr(client_routes, "_get_openai_client", lambda model=None: fake)
    monkeypatch.setattr(model_registry, "default_name", lambda db: "offline-default")
    uploads = tmp_path / "uploads"
    uploads.mkdir()
    monkeypatch.setattr(agent_routes, "UPLOAD_DIR", uploads)
    monkeypatch.setattr(_shared_state, "UPLOAD_DIR", uploads)
    return Obj(http=client, headers=headers, db=factory, llm=completions, uploads=uploads)


def send(env, message="问题", **extra):
    response = env.http.post(CHAT, json={"message": message, **extra}, headers=env.headers)
    assert response.status_code == 200, response.text
    return response.json()["data"]


def events(response):
    assert response.status_code == 200, response.text
    packets = []
    for frame in response.text.strip().split("\n\n"):
        event, data = frame.splitlines()
        packets.append((event.removeprefix("event: "), json.loads(data.removeprefix("data: "))))
    return packets


def counts(env):
    with env.db() as db:
        return tuple(db.query(model).count() for model in (AiConversation, AiMessage, TokenUsage))


def test_pinned_project_prefers_current_database_report_and_isolates_changes(env):
    with env.db.begin() as db:
        db.query(WorkflowSession).filter_by(session_id="s1").update({
            WorkflowSession.final_report: "人工稿，交通支出压减 38 万元。"
        })
    PerformanceAgent.update_state_backup("s1", {
        "final_report": "旧稿，交通支出压减 53 万元。",
        "step_results": {"14": {"content": "旧稿，交通支出压减 53 万元。"}}
    })
    first = send(env, "交通支出压减多少", workflow_session_id="s1")
    system = env.llm.calls[-1]["messages"][0]["content"]
    assert "38 万元" in system and "53 万元" not in system
    assert first["workflow_session_id"] == "s1" and first["project_name"] == "某某项目"
    cid = first["conversation_id"]
    with env.db.begin() as db:
        db.add(WorkflowSession(session_id="s2", user_id=5, project_name="另一项目", status="completed",
                               final_report="交通支出压减 3 万元。"))
    second = send(env, "为什么", conversation_id=cid)
    assert second["workflow_session_id"] == "s1"
    assert [m["content"] for m in env.llm.calls[-1]["messages"][1:]] == ["交通支出压减多少", "合成回复", "为什么"]
    third = send(env, "不引用资料", conversation_id=cid, context_mode="none", file_paths=[])
    messages = env.llm.calls[-1]["messages"]
    assert third["context_mode"] == "none" and not third["references"]
    assert len(messages) == 2 and "某某项目" not in messages[0]["content"]
    fourth = send(env, "交通支出", context_mode="project", workflow_session_id="s2", conversation_id=cid)
    assert fourth["project_name"] == "另一项目"
    assert len(env.llm.calls[-1]["messages"]) == 2
    assert "3 万元" in env.llm.calls[-1]["messages"][0]["content"]
    fifth = send(env, "再说一遍", conversation_id=cid, workflow_session_id="s1")
    assert fifth["context_mode"] == "project"
    assert [m["content"] for m in env.llm.calls[-1]["messages"][1:]] == [
        "交通支出压减多少", "合成回复", "为什么", "合成回复", "再说一遍"]
    with env.db.begin() as db:
        db.query(WorkflowSession).filter_by(session_id="s1").delete()
    assert env.http.post(CHAT, headers=env.headers, json={"message": "继续", "conversation_id": cid}).status_code == 404
    assert len(env.llm.calls) == 5


def test_stream_replay_and_voice_share_one_transaction_and_usage(env):
    body = {"message": "扣分项在哪", "context_mode": "project", "workflow_session_id": "s1", "request_id": "r-01"}
    frames = events(env.http.post(STREAM, headers=env.headers, json=body))
    event, done = frames[-1]
    assert event == "done" and "".join(payload["text"] for _, payload in frames[:-1]) == done["reply"]
    assert done["request_id"] == "r-01" and not done["reused"]
    assert done["model"] == "offline-default" and done["usage"]["total_tokens"] == 10
    assert done["references"] and done["assistant_message_id"] > done["user_message_id"]
    assert send(env, **body) == {**done, "reused": True}
    replay = events(env.http.post(STREAM, headers=env.headers, json=body))
    assert replay == [("done", {**done, "reused": True})]
    conflict = env.http.post(CHAT, headers=env.headers, json={**body, "message": "改动"})
    assert conflict.status_code == 409 and len(env.llm.calls) == 1
    assert counts(env) == (1, 2, 1)
    cid = done["conversation_id"]
    form = {"text": "补充问题", "conversation_id": cid, "model": "voice", "request_id": "v-1"}
    resp = env.http.post(VOICE, headers=env.headers, data=form)
    assert resp.status_code == 200, resp.text
    assert resp.json()["data"]["workflow_session_id"] == "s1" and env.llm.closed == 2
    assert env.http.post(VOICE, headers=env.headers, data=form).json()["data"]["reused"]
    assert env.http.post(VOICE, headers=env.headers, data={**form, "conversation_id": "bad"}).status_code == 422
    assert counts(env) == (1, 4, 2)
    with env.db() as db:
        assert db.get(User, 5).tokens_used == 20
        assert db.query(WorkflowSession).filter_by(session_id="s1").one().token_used == 20
        assert [(r.model_name, r.session_id) for r in db.query(TokenUsage).order_by(TokenUsage.id)] == [
            ("offline-default", "s1"), ("voice", "s1")]
    detail = env.http.get(f"{CONVS}/{cid}", headers=env.headers).json()["data"]
    assert detail["workflow_session_id"] == "s1" and len(detail["messages"]) == 4
    assistant = detail["messages"][1]
    assert assistant["references"] == done["references"] and assistant["usage"] == done["usage"]
    assert detail["messages"][0]["workflow_session_id"] == "s1"


def test_new_and_existing_conversations_do_not_keep_partial_messages(env):
    env.llm.failure = RuntimeError("rate limit fixture detail")
    body = {"message": "测试", "request_id": "retry"}
    bad = env.http.post(CHAT, headers=env.headers, json=body)
    assert bad.status_code == 429 and "fixture" not in bad.text
    assert counts(env) == (0, 0, 0)
    frames = events(env.http.post(STREAM, headers=env.headers, json=body))
    assert frames[0][0] == "delta" and frames[-1][0] == "error" and frames[-1][1]["status"] == 429
    assert "fixture" not in str(frames) and counts(env) == (0, 0, 0)
    failed = env.http.post(VOICE, headers=env.headers, data={"text": "测试", "request_id": "retry"})
    assert failed.status_code == 429 and counts(env) == (0, 0, 0)
    env.llm.failure = None
    cid = send(env, **body)["conversation_id"]
    env.llm.reply = ""
    empty = env.http.post(CHAT, headers=env.headers, json={"message": "继续", "conversation_id": cid})
    assert empty.status_code >= 500 and counts(env) == (1, 2, 1)
    stream = events(env.http.post(STREAM, headers=env.headers, json={"message": "继续", "conversation_id": cid}))
    assert stream[-1][0] == "error" and counts(env) == (1, 2, 1)
    assert env.llm.closed == 6


def test_failed_usage_write_rolls_back_both_messages_and_allows_retry(env, monkeypatch):
    def fail(*args, **kwargs):
        raise RuntimeError("database internal error")

    body = {"message": "测试", "request_id": "retry-transaction"}
    with monkeypatch.context() as patch:
        patch.setattr(token_service, "record_token_usage", fail)
        result = events(env.http.post(STREAM, headers=env.headers, json=body))
        assert result[-1][0] == "error" and "database internal" not in str(result)
        assert counts(env) == (0, 0, 0)
    assert not send(env, **body)["reused"] and counts(env) == (1, 2, 1)


def test_duplicate_requests_only_call_the_provider_once_even_while_streaming(env):
    start, release = Event(), Event()

    def block():
        start.set()
        assert release.wait(timeout=15)

    env.llm.on_call = block
    body = {"message": "并发", "request_id": "same"}
    with ThreadPoolExecutor(max_workers=1) as pool:
        first = pool.submit(env.http.post, STREAM, headers=env.headers, json=body)
        try:
            assert start.wait(timeout=10)
            late = env.http.post(CHAT, headers=env.headers, json=body)
            assert late.status_code == 409
        finally:
            release.set()
        assert events(first.result())[-1][0] == "done"
    assert len(env.llm.calls) == 1 and counts(env) == (1, 2, 1)
    assert send(env, **body)["reused"]


def test_file_context_uses_only_owned_uploads_and_keeps_citations(env):
    def upload(name, body):
        response = env.http.post("/api/agent/upload", headers=env.headers,
                                 files={"file": (name, body.encode("utf-8"), "text/plain")})
        assert response.status_code == 200, response.text
        return response.json()["data"]

    info = upload("预算.txt", "无关内容\n" * 900 + "\n项目绩效目标为新增服务点 29 个。")
    name = info["saved_name"]
    first = send(env, "项目绩效目标", context_mode="files", file_paths=[info["file_path"]])
    assert first["file_paths"] == [name] and first["file_names"] == ["预算.txt"]
    assert not first["workflow_session_id"] and first["references"][0]["id"] == "F1"
    system = env.llm.calls[-1]["messages"][0]["content"]
    assert "新增服务点 29 个" in system and "某某项目" not in system and str(env.uploads) not in system
    cid = first["conversation_id"]
    second = send(env, "继续", conversation_id=cid)
    assert second["file_paths"] == [name]
    assert "项目绩效目标" in [m["content"] for m in env.llm.calls[-1]["messages"][1:]]
    mixed = send(env, "项目绩效目标", workflow_session_id="s1", file_paths=[name])
    assert mixed["context_mode"] == "project" and "某某项目" in env.llm.calls[-1]["messages"][0]["content"]
    assert any(ref["id"] == "F1" for ref in mixed["references"])
    assert len(env.llm.calls) == 3
    foreign = env.uploads / "u6_example.txt"
    foreign.write_text("他人内容", encoding="utf-8")
    empty = upload("空.txt", "  ")
    for bad in [str(foreign), foreign.name, "../" + name, str(env.uploads.parent / name),
                "u5_missing.txt", empty["saved_name"]]:
        response = env.http.post(CHAT, headers=env.headers,
                                 json={"message": "资料", "context_mode": "files", "file_paths": [bad]})
        assert response.status_code in (400, 404, 422), response.text
        assert str(env.uploads) not in response.text
    assert len(env.llm.calls) == 3
    (env.uploads / info["file_path"]).unlink()
    missing = env.http.post(CHAT, headers=env.headers, json={"message": "继续", "conversation_id": cid})
    assert missing.status_code == 404
    assert send(env, "清除", context_mode="none", conversation_id=cid)["file_paths"] == []


def test_history_renaming_isolation_and_deletion(env):
    cid = env.http.post(CONVS, headers=env.headers, json={"title": "我的会话"}).json()["data"]["id"]
    body = {"message": "第一轮", "context_mode": "none", "conversation_id": cid, "request_id": "first"}
    first = send(env, **body)
    assert first["conversation_title"] == "我的会话"
    assert env.http.put(f"{CONVS}/{cid}", headers=env.headers, json={"title": "    "}).status_code == 422
    assert env.http.put(f"{CONVS}/{cid}", headers=env.headers, json={"title": "a" * 201}).status_code == 422
    response = env.http.put(f"{CONVS}/{cid}", headers=env.headers, json={"title": "  改名  "})
    assert response.json()["data"]["title"] == "改名"
    with env.db.begin() as db:
        foreign = AiConversation(user_id=6, title="其他人")
        db.add(foreign)
        db.flush()
        other = foreign.id
    assert env.http.get(f"{CONVS}/{other}", headers=env.headers).status_code == 404
    assert env.http.put(f"{CONVS}/{other}", headers=env.headers, json={"title": "改名"}).status_code == 404
    assert env.http.delete(f"{CONVS}/{other}", headers=env.headers).status_code == 404
    assert env.http.post(CHAT, headers=env.headers, json={**body, "request_id": "x", "conversation_id": other}).status_code == 404
    assert len(env.llm.calls) == 1
    assert send(env, "第二轮", conversation_id=cid)["conversation_title"] == "改名"
    rows = env.http.get(CONVS, headers=env.headers).json()["data"]
    assert len(rows) == 1 and rows[0]["message_count"] == 4 and rows[0]["context_mode"] == "none"
    assert env.http.delete(f"{CONVS}/{cid}", headers=env.headers).status_code == 200
    assert counts(env) == (1, 0, 2)
    assert env.http.post(CHAT, headers=env.headers, json=body).status_code == 404


def test_cancelled_stream_releases_request_without_creating_a_message_or_charging(env):
    class Connected:
        async def is_disconnected(self):
            return False

    async def drop():
        with database.SessionLocal() as db:
            req = client_routes.AiChatRequest(message="停止", request_id="cancel")
            resp = await client_routes.ai_chat_stream(req=req, current_user=db.get(User, 5),
                                                      db=db, request=Connected())
            assert "event: delta" in await anext(resp.body_iterator)
            await resp.body_iterator.aclose()

    asyncio.run(drop())
    assert counts(env) == (0, 0, 0) and env.llm.closed == 1
    assert not send(env, "停止", request_id="cancel")["reused"]


def test_partial_usage_and_missing_usage_are_recorded_without_fabricating_tokens(env):
    env.llm.usage = Obj(prompt_tokens=2, completion_tokens=4)
    first = send(env, context_mode="none")
    assert first["usage"] == {"prompt_tokens": 2, "completion_tokens": 4, "total_tokens": 6}
    env.llm.usage = None
    assert send(env, context_mode="none")["usage"] is None
    assert counts(env) == (2, 4, 1)
    with env.db() as db:
        assert db.get(User, 5).tokens_used == 6


def test_deletion_during_generation_cannot_resurrect_conversation(env):
    cid = send(env, "第一轮")["conversation_id"]

    def delete():
        assert env.http.delete(f"{CONVS}/{cid}", headers=env.headers).status_code == 200

    env.llm.on_call = delete
    resp = env.http.post(STREAM, headers=env.headers, json={"message": "第二轮", "conversation_id": cid})
    frames = events(resp)
    assert frames[-1][0] == "error" and frames[-1][1]["status"] in (404, 409)
    assert counts(env) == (0, 0, 1)


def test_unfinished_provider_stream_and_explicit_none_are_not_silently_accepted(env):
    for fields in ({"context_mode": "project"}, {"context_mode": "files"},
                   {"context_mode": "none", "workflow_session_id": "s1"},
                   {"context_mode": "none", "file_paths": ["x"]}, {"file_paths": ["x"] * 6}):
        result = env.http.post(CHAT, headers=env.headers, json={"message": "问题", **fields})
        assert result.status_code == 422
    assert not env.llm.calls
    env.llm.chunks = lambda: iter([Obj(choices=[Obj(delta=Obj(content="半截"), finish_reason=None)])])
    frames = events(env.http.post(STREAM, headers=env.headers, json={"message": "问题"}))
    assert frames[-1][0] == "error" and frames[-1][1]["status"] == 502
    assert counts(env) == (0, 0, 0)


def test_same_conversation_rejects_parallel_turn_and_accepts_retry_after_completion(env):
    cid = send(env, "起点")["conversation_id"]
    start, release = Event(), Event()

    def block():
        start.set()
        assert release.wait(timeout=15)

    env.llm.on_call = block
    body = {"message": "第一轮", "conversation_id": cid}
    with ThreadPoolExecutor(max_workers=1) as pool:
        job = pool.submit(env.http.post, STREAM, headers=env.headers, json=body)
        try:
            assert start.wait(timeout=10)
            late = env.http.post(CHAT, headers=env.headers, json={**body, "message": "第二轮"})
            assert late.status_code == 409
        finally:
            release.set()
        assert events(job.result())[-1][0] == "done"
    assert send(env, "第二轮", conversation_id=cid)["conversation_id"] == cid
    assert len(env.llm.calls) == 3 and counts(env) == (1, 6, 3)


def test_same_timestamp_messages_stay_ordered_and_implicit_history_is_bounded(env):
    from datetime import datetime

    with env.db.begin() as db:
        row = AiConversation(user_id=5, title="旧会话")
        db.add(row)
        db.flush()
        cid = row.id
        for i in range(100):
            db.add(AiMessage(conversation_id=cid, role="assistant" if i % 2 else "user", content=f"旧{i}",
                             created_at=datetime(2020, 1, 1)))
    detail = env.http.get(f"{CONVS}/{cid}", headers=env.headers).json()["data"]
    assert [m["content"] for m in detail["messages"]] == [f"旧{i}" for i in range(100)]
    assert detail["context_mode"] == "none"
    send(env, "新问题", conversation_id=cid)
    history = env.llm.calls[-1]["messages"]
    assert len(history) <= 21 and history[1]["role"] == "user"
    assert history[-2]["content"] == "旧99" and history[-1]["content"] == "新问题"
    assert "某某项目" not in history[0]["content"]
    send(env, "继续", conversation_id=cid)
    assert "旧99" in [m["content"] for m in env.llm.calls[-1]["messages"]]
    send(env, "切换项目", workflow_session_id="s1", conversation_id=cid)
    assert len(env.llm.calls[-1]["messages"]) == 2


def test_report_summary_has_current_text_even_if_query_has_no_matching_words(env):
    with env.db.begin() as db:
        db.query(WorkflowSession).filter_by(session_id="s1").update({
            WorkflowSession.final_report: "整理后，交通经费核减 38 万元。"
        })
    result = send(env, "请概括主要情况", workflow_session_id="s1")
    assert "交通经费核减 38 万元" in env.llm.calls[-1]["messages"][0]["content"]
    assert any(ref["id"] == "R0" and ref["chapter"] == "报告正文" for ref in result["references"])
