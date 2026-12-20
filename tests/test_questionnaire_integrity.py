"""问卷版本、批次、事务、历史答卷和权限边界的隔离回归。"""
import csv
import hashlib
import io
import json
from concurrent.futures import ThreadPoolExecutor

import pytest
from sqlalchemy import create_engine, inspect, text

from backend.agents.performance_agent import PerformanceAgent
from backend.models.user_models import QuestionnaireAnswer, WorkflowSession
from backend.routes import _shared_state
from tests.test_engineering_regressions import isolated  # noqa: F401


ROOT = "/api/agent/workflow"
PUBLIC = ROOT + "/owned/questionnaire"
SUBMIT = ROOT + "/questionnaire/submit"
ANSWERS = PUBLIC + "/answers"
PUBLISH = ROOT + "/questionnaire"
ADD = PUBLISH + "/add-open-question"
LIST = PUBLISH + "/list"


def seed(isolated, sid="owned", names=("服务满意度",)):
    _shared_state._QUESTIONNAIRE_CACHE.pop(sid, None)
    tree = {"level1_indicators": [{"id": str(i), "name": name} for i, name in enumerate(names)]}
    PerformanceAgent.update_state_backup(sid, {"indicator_system": tree, "project_name": "合成项目"})


def publish(isolated, **changes):
    result = isolated.client.post(PUBLISH, json={"session_id": "owned", **changes},
                                  headers=isolated.headers[1])
    assert result.status_code == 200, result.text
    return result.json()["data"]


def ballot(data, batch="sample-id", index=0):
    return {"session_id": "owned", "questionnaire_version": data["questionnaire_version"],
            "submission_id": batch, "answers": [
                {"question_id": q["question_id"], "selected_level_index": index,
                 "question_type": "open_ended", "question_text": "伪造题干"}
                for q in data["questionnaire"]
            ]}


def test_unpublished_probe_is_opt_in_owner_scoped_and_read_only(isolated):
    api, h = isolated.client, isolated.headers
    seed(isolated)
    probe = PUBLIC + "?allow_unpublished=true"
    before = PerformanceAgent.load_state_backup("owned")
    old = api.get(PUBLIC, headers=h[1])
    assert old.status_code == 404 and old.json()["detail"] == "问卷不存在或尚未生成"
    for uid in (1, 3):
        response = api.get(probe, headers=h[uid])
        assert response.status_code == 200 and response.json()["success"]
        assert response.json()["data"] == {"published": False}
        assert response.headers["cache-control"] == "private, no-store"
    assert PerformanceAgent.load_state_backup("owned") == before
    assert "owned" not in _shared_state._QUESTIONNAIRE_CACHE
    for headers in ({}, h[2]):
        response = api.get(probe, headers=headers)
        assert response.status_code == 404
        assert response.json()["detail"] == "暂时无法读取此问卷，请核对项目和指标"
    assert api.get(probe + "&questionnaire_version=unknown", headers=h[1]).status_code == 404
    assert api.get(probe, headers={"Authorization": "Bearer invalid"}).status_code == 401
    first = publish(isolated)
    for headers in ({}, h[1], h[2]):
        assert api.get(probe, headers=headers).json()["data"] == first
    assert api.get(probe + "&questionnaire_version=unknown", headers=h[1]).status_code == 404


def test_unpublished_probe_rejects_missing_project_and_absent_indicators(isolated):
    api, h = isolated.client, isolated.headers
    seed(isolated, names=())
    for sid in ("missing", "owned"):
        response = api.get(f"{ROOT}/{sid}/questionnaire?allow_unpublished=true", headers=h[1])
        assert response.status_code == 404
        assert response.json()["detail"] == "暂时无法读取此问卷，请核对项目和指标"


def test_batch_retries_and_per_user_state_are_scoped_to_version(isolated):
    api, h = isolated.client, isolated.headers
    seed(isolated)
    first = publish(isolated)
    payload = ballot(first)
    saved = api.post(SUBMIT, headers=h[1], json=payload)
    assert saved.status_code == 200, saved.text
    duplicate = api.post(SUBMIT, headers=h[1], json=payload)
    assert duplicate.status_code == 200
    with isolated.db() as db:
        assert db.query(QuestionnaireAnswer).count() == 1
    assert not saved.json()["data"]["reused"] and duplicate.json()["data"]["reused"]
    assert api.post(SUBMIT, headers=h[1], json=ballot(first, index=3)).status_code == 409
    assert api.post(SUBMIT, headers=h[1], json=ballot(first, "changed-id", 1)).status_code == 409
    # 同一账号换批次不能重复计票。不同受访人可以提交相同答案。
    assert api.post(SUBMIT, headers=h[1], json=ballot(first, "other")).json()["data"]["reused"]
    assert api.post(SUBMIT, headers=h[2], json=ballot(first, "outside")).json()["data"]["saved"] == 1
    assert api.get(PUBLIC).json()["data"]["my_answers"] == []
    own = api.get(PUBLIC, headers=h[1]).json()["data"]
    assert own["is_submitted"] and len(own["my_answers"]) == 1
    assert own["my_answers"][0]["selected_level_index"] == 0
    assert own["my_answers"][0]["question_text"] == first["questionnaire"][0]["question_text"]
    assert publish(isolated)["my_answers"] == own["my_answers"]
    entry = api.get(LIST, headers=h[1]).json()["data"][0]
    assert entry["submission_count"] == 2 and entry["is_submitted"]
    assert not api.get(LIST, headers=h[3]).json()["data"][0]["is_submitted"]
    assert api.get(LIST, headers=h[2]).json()["data"] == []
    seed(isolated, names=("服务体验",))
    second = publish(isolated)
    assert not api.get(PUBLIC, headers=h[1]).json()["data"]["is_submitted"]
    assert api.post(SUBMIT, headers=h[1], json=ballot(second, "sample-id", 4)).status_code == 200
    assert api.get(LIST, headers=h[1]).json()["data"][0]["submission_count"] == 1


def test_two_anonymous_respondents_and_concurrent_retry_do_not_miscount(isolated):
    seed(isolated)
    first = publish(isolated)
    payload = ballot(first)
    with ThreadPoolExecutor(max_workers=3) as pool:
        results = list(pool.map(lambda _: isolated.client.post(SUBMIT, json=payload), range(3)))
    assert all(r.status_code == 200 for r in results)
    with isolated.db() as db:
        assert db.query(QuestionnaireAnswer).count() == 1
    assert sum(not r.json()["data"]["reused"] for r in results) == 1
    assert isolated.client.post(SUBMIT, json=ballot(first, "another")).status_code == 200
    with isolated.db() as db:
        assert db.query(QuestionnaireAnswer).count() == 2


def test_parallel_publish_with_legacy_indicator_ids_and_recovered_checkpoint(isolated):
    api, h = isolated.client, isolated.headers
    system = {"level1_indicators": [{"name": "效益", "children": [{"name": "服务满意度"}]}]}
    PerformanceAgent.update_state_backup("owned", {"indicator_system": system})
    with ThreadPoolExecutor(max_workers=3) as pool:
        versions = list(pool.map(lambda _: publish(isolated)["questionnaire_version"], range(3)))
    assert len(set(versions)) == 1
    assert not api.get(LIST, headers=h[1]).json()["data"][0]["indicator_changed"]
    system["level1_indicators"][0]["children"][0]["score"] = 9
    PerformanceAgent.update_state_backup("owned", {"indicator_system": system})
    assert publish(isolated)["questionnaire_version"] == versions[0]

    class ClosedCheckpoint:
        def get_state(self, config):
            raise RuntimeError("checkpoint not available")

    _shared_state.active_workflows["owned"] = ClosedCheckpoint()
    try:
        rows = api.get(LIST, headers=h[1]).json()["data"]
        assert len(rows) == 1 and rows[0]["questionnaire_version"] == versions[0]
    finally:
        _shared_state.active_workflows.pop("owned", None)


def test_original_publication_signature_and_unversioned_archive_survive_upgrade(isolated):
    seed(isolated)
    old = {"questions": [{"question_id": "old-id", "question_text": "原题"}]}
    system = PerformanceAgent.load_state_backup("owned")["indicator_system"]
    signature = hashlib.sha256(json.dumps([system, None, 30], ensure_ascii=False, sort_keys=True).encode()).hexdigest()
    PerformanceAgent.update_state_backup("owned", {"questionnaire": {**old, "indicator_version": signature}})
    version = isolated.client.get(PUBLIC).json()["data"]["questionnaire_version"]
    assert publish(isolated)["questionnaire_version"] == version
    seed(isolated, names=("服务质量",))
    assert publish(isolated)["questionnaire_version"] != version
    archive = isolated.client.get(PUBLIC, params={"questionnaire_version": version})
    assert archive.json()["data"]["questionnaire"] == old["questions"]


def test_failed_batch_delete_restores_first_snapshot_and_keeps_both_results(isolated, monkeypatch):
    api, h = isolated.client, isolated.headers
    with isolated.db.begin() as db:
        db.add(WorkflowSession(session_id="other-project", user_id=1, project_name="项目", status="paused"))
    versions = {}
    for sid in ("owned", "other-project"):
        seed(isolated, sid)
        data = publish(isolated, session_id=sid)
        versions[sid] = data["questionnaire_version"]
        assert api.post(SUBMIT, json={**ballot(data), "session_id": sid}).status_code == 200
    update = PerformanceAgent.update_state_backup

    def fail_second(sid, patch):
        if sid == "owned":
            raise OSError("internal simulated failure")
        return update(sid, patch)

    monkeypatch.setattr(PerformanceAgent, "update_state_backup", staticmethod(fail_second))
    response = api.post(PUBLISH + "/batch-delete", headers=h[1], json={"session_ids": list(versions)})
    assert response.status_code == 500 and "internal" not in response.text
    for sid, version in versions.items():
        assert PerformanceAgent.load_state_backup(sid)["questionnaire"]["version"] == version
        assert _shared_state._QUESTIONNAIRE_CACHE[sid]["version"] == version
    with isolated.db() as db:
        assert db.query(QuestionnaireAnswer).count() == 2


def test_resubmission_with_explicit_history_is_not_mixed_into_current_answers(isolated):
    api, h = isolated.client, isolated.headers
    seed(isolated)
    first = publish(isolated)
    seed(isolated, names=("服务便利性",))
    second = publish(isolated)
    old_version = first["questionnaire_version"]
    assert old_version != second["questionnaire_version"]
    old = ballot(first)
    new = ballot(second, "second", 4)
    assert api.post(SUBMIT, json=old).status_code == 200
    assert api.post(SUBMIT, json=new).status_code == 200
    # 历史存在时，未指定版本不能跨两版拼出一份答卷。
    mixed = {"session_id": "owned", "answers": old["answers"] + new["answers"]}
    assert api.post(SUBMIT, json=mixed).status_code == 422
    assert api.post(SUBMIT, json={**new, "questionnaire_version": old_version}).status_code == 422
    assert api.get(PUBLIC, params={"questionnaire_version": "unknown"}).status_code == 404
    assert api.get(PUBLIC, params={"questionnaire_version": old_version}).json()["data"]["questionnaire"] == first["questionnaire"]
    current = api.get(ANSWERS, headers=h[1]).json()
    previous = api.get(ANSWERS, params={"questionnaire_version": old_version}, headers=h[1]).json()
    assert current["total"] == previous["total"] == 1
    assert current["summary"]["questions"][0]["average"] == 5
    assert previous["summary"]["questions"][0]["average"] == 1
    assert {v["questionnaire_version"] for v in current["versions"]} == {old_version, second["questionnaire_version"]}
    assert api.get(ANSWERS, headers=h[2]).status_code == 404
    assert api.get(ANSWERS + "/export", headers=h[2]).status_code == 404
    result = api.get(ANSWERS + "/export", params={"questionnaire_version": old_version}, headers=h[1])
    assert result.status_code == 200 and "attachment" in result.headers["content-disposition"]
    rows = list(csv.reader(io.StringIO(result.content.decode("utf-8-sig"))))
    assert len(rows) == 2 and old_version in rows[1] and "非常不满意" in rows[1]
    assert "服务便利性" not in result.text


def test_required_and_declared_types_validate_before_writing_and_zero_is_valid(isolated):
    api, h = isolated.client, isolated.headers
    seed(isolated, names=("服务便利性", "获得感"))
    first = publish(isolated)
    payload = ballot(first)
    assert api.post(SUBMIT, json={**payload, "answers": payload["answers"][:1]}).status_code == 422
    for bad in (True, -1, 5, 1.5, "2"):
        assert api.post(SUBMIT, json=ballot(first, index=bad)).status_code == 422
    with isolated.db() as db:
        assert db.query(QuestionnaireAnswer).count() == 0
    version = first["questionnaire_version"]
    for kind, title in (("single_choice", "服务场所"), ("multiple_choice", "服务渠道"),
                        ("open_ended", "具体建议")):
        body = {"session_id": "owned", "question_text": title, "question_type": kind,
                "options": ["线上", "线下"] if kind != "open_ended" else [],
                "required": True, "questionnaire_version": version}
        resp = api.post(ADD, headers=h[1], json=body)
        assert resp.status_code == 200, resp.text
        version2 = resp.json()["data"]["questionnaire_version"]
        assert version2 != version
        assert api.post(ADD, headers=h[1], json={**body, "question_text": "另一题"}).status_code == 409
        version = version2
    data = api.get(PUBLIC).json()["data"]
    assert data["questionnaire_version"] == version
    assert len(data["questionnaire"]) == 5
    answers = ballot(data)["answers"]
    answers[3] = {"question_id": answers[3]["question_id"], "selected_option_indices": [1, 0]}
    answers[4] = {"question_id": answers[4]["question_id"], "text_answer": '=1+1, "意見"\n续行'}
    for bad in ([0, 0], [0, 2], [], [-1], [True]):
        bad_rows = [*answers[:3], {**answers[3], "selected_option_indices": bad}, answers[4]]
        assert api.post(SUBMIT, json={**ballot(data), "answers": bad_rows}).status_code == 422
    assert api.post(SUBMIT, json={**ballot(data), "answers": answers}).status_code == 200
    result = api.get(ANSWERS, headers=h[1]).json()
    assert result["summary"]["submission_count"] == 1
    assert result["summary"]["answer_count"] == 5
    assert result["summary"]["questions"][2]["options"][0]["count"] == 1
    assert result["summary"]["questions"][3]["options"][1]["count"] == 1
    assert result["data"][3]["selected_option_indices"] == [0, 1]
    csv_rows = list(csv.reader(io.StringIO(api.get(ANSWERS + "/export", headers=h[1]).content.decode("utf-8-sig"))))
    assert "'=1+1, \"意見\"\n续行" in csv_rows[-1]


def test_list_only_shows_published_or_ready_and_prefers_disk_over_an_empty_runtime_config(isolated):
    api, h = isolated.client, isolated.headers
    seed(isolated)
    data = publish(isolated)
    _shared_state._QUESTIONNAIRE_CACHE.clear()
    _shared_state.active_workflow_configs.update({"owned": {"project_name": "stale"}, "empty": {}})
    with isolated.db.begin() as db:
        for sid in ("empty", "ready"):
            db.add(WorkflowSession(session_id=sid, user_id=1, project_name="测试", status="paused"))
    PerformanceAgent.update_state_backup("empty", {"project_name": "没有指标"})
    seed(isolated, "ready")
    rows = {row["session_id"]: row for row in api.get(LIST, headers=h[1]).json()["data"]}
    assert set(rows) == {"owned", "ready"}
    assert rows["ready"]["needs_generation"] and not rows["owned"]["needs_generation"]
    assert rows["owned"]["questionnaire_version"] == data["questionnaire_version"]
    assert rows["owned"]["question_count"] == 1
    assert rows["owned"]["project_name"] == "合成项目"
    seed(isolated, names=("体验满意度",))
    changed = {r["session_id"]: r for r in api.get(LIST, headers=h[1]).json()["data"]}
    assert changed["owned"]["indicator_changed"]
    assert api.get(PUBLIC).json()["data"]["questionnaire_version"] == data["questionnaire_version"]


def test_unversioned_legacy_answers_remain_accessible_without_false_counts(isolated):
    api, h = isolated.client, isolated.headers
    seed(isolated)
    publish(isolated)
    with isolated.db.begin() as db:
        db.add(QuestionnaireAnswer(session_id="owned", question_id="old", question_text="旧题"))
    current = api.get(ANSWERS, headers=h[1]).json()
    assert current["total"] == 0 and current["legacy_answer_count"] == 1
    legacy = api.get(ANSWERS, headers=h[1], params={"questionnaire_version": "legacy"}).json()
    assert legacy["total"] == 1 and legacy["data"][0]["question_text"] == "旧题"
    assert legacy["summary"]["submission_count"] is None


def test_deletion_failure_preserves_answer_rows_and_published_copy(isolated, monkeypatch):
    api, h = isolated.client, isolated.headers
    seed(isolated)
    data = publish(isolated)
    assert api.post(SUBMIT, json=ballot(data)).status_code == 200

    def failed_commit(self):
        raise RuntimeError("internal database details")

    monkeypatch.setattr(isolated.db.class_, "commit", failed_commit)
    # TestClient 在遇到未处理异常时也会抛出，删除接口应返回可操作的错误。
    response = api.delete(PUBLISH + "/owned", headers=h[1])
    assert response.status_code == 500 and "internal database" not in response.text
    assert api.get(PUBLIC).json()["data"]["questionnaire_version"] == data["questionnaire_version"]
    with isolated.db() as db:
        assert db.query(QuestionnaireAnswer).count() == 1


def test_old_database_upgrade_is_idempotent_and_preserves_unknown_version(tmp_path):
    from backend.utils.schema_patches import apply_schema_patches
    engine = create_engine(f"sqlite:///{(tmp_path / 'old.db').as_posix()}")
    with engine.begin() as conn:
        conn.execute(text("CREATE TABLE users (id INTEGER PRIMARY KEY)"))
        conn.execute(text("CREATE TABLE questionnaire_answers (id INTEGER PRIMARY KEY, question_id VARCHAR(100))"))
        conn.execute(text("INSERT INTO questionnaire_answers VALUES (1, 'prior')"))
    first = apply_schema_patches(engine)
    assert "questionnaire_answers.questionnaire_version" in first
    assert not apply_schema_patches(engine)
    columns = {c["name"] for c in inspect(engine).get_columns("questionnaire_answers")}
    assert {"questionnaire_version", "submission_id", "selected_option_indices"} <= columns
    with engine.connect() as conn:
        row = conn.execute(text("SELECT question_id, questionnaire_version FROM questionnaire_answers")).one()
        assert tuple(row) == ("prior", None)
    engine.dispose()
