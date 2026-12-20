"""账号和保留策略的行为测试。数据库强制检查外键，所有文件只放在临时目录。"""
import hashlib
import io
import os
from datetime import datetime
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image
from sqlalchemy import create_engine, event
from sqlalchemy.dialects.mysql import MEDIUMTEXT
from sqlalchemy.ext.compiler import compiles
from sqlalchemy.orm import sessionmaker

from backend import database
from backend.agents import performance_agent
from backend.middleware import auth_middleware as auth
from backend.models.memory_models import ShortTermMemory, UserSession
from backend.models.user_models import (
    AiChatTurn, AiConversation, AiMessage, Notification, OperationLog, Project, ProjectFile,
    QuestionnaireAnswer, Report, TokenUsage, User, UserRole, WorkflowSession,
)
from backend.routes import _shared_state, admin_routes, auth_routes, client_routes
from backend.services import auth_service, cleanup_service
from backend.services.cleanup_service import CleanupService


@compiles(MEDIUMTEXT, "sqlite")
def medium_text(element, compiler, **kwargs):
    return "TEXT"


OLD = datetime(2000, 1, 1)
INITIAL = "Initial#123"
CHANGED = "Different#567"


def artifact(path, *, old=False):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"test")
    if old:
        os.utime(path, (OLD.timestamp(), OLD.timestamp()))
    return path


@pytest.fixture
def api(tmp_path, monkeypatch):
    from backend.services import indicator_templates

    monkeypatch.setattr(indicator_templates, "TEMPLATES_DIR", tmp_path / "templates")
    engine = create_engine(f"sqlite:///{(tmp_path / 'accounts.db').as_posix()}")

    @event.listens_for(engine, "connect")
    def enable_foreign_keys(connection, _):
        connection.execute("PRAGMA foreign_keys=ON")

    database.Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine)
    monkeypatch.setattr(database, "SessionLocal", factory)
    monkeypatch.setattr(auth, "SECRET_KEY", "test-signing-only")
    monkeypatch.setattr(cleanup_service, "__file__", str(tmp_path / "backend/services/cleanup_service.py"))
    monkeypatch.setattr(performance_agent, "STATE_BACKUP_DIR", tmp_path / "state_backups")
    monkeypatch.setattr(client_routes, "AVATARS_DIR", tmp_path / "frontend/avatars")
    client_routes.AVATARS_DIR.mkdir(parents=True)
    for name in ("active_workflows", "active_workflow_configs", "_WORKFLOW_PROGRESS", "_QUESTIONNAIRE_CACHE"):
        monkeypatch.setattr(_shared_state, name, {})
    app = FastAPI()
    for module in (auth_routes, client_routes, admin_routes):
        app.include_router(module.router)
    # 模拟升级前真实存储格式，不借助当前的写入函数生成旧口令。
    legacy = "old:" + hashlib.sha256(("old" + INITIAL).encode()).hexdigest()
    with factory.begin() as db:
        for uid in (1, 2, 20):
            db.add(User(id=uid, username=f"person{uid}", password_hash=legacy,
                        role=UserRole.ADMIN if uid == 1 else UserRole.USER))
    headers = {uid: {"Authorization": "Bearer " + auth.create_access_token({"user_id": uid})}
               for uid in (1, 2, 20)}
    with TestClient(app, raise_server_exceptions=False) as client:
        yield SimpleNamespace(root=tmp_path, db=factory, client=client, headers=headers)
    engine.dispose()


def seed_project(db, uid, sid, status="completed"):
    db.add(Project(id=uid, user_id=uid, project_name="同名项目", created_at=OLD))
    db.flush()
    db.add_all([
        WorkflowSession(session_id=sid, user_id=uid, status=status, project_name="同名项目",
                        created_at=OLD, completed_at=OLD, updated_at=OLD),
        Report(user_id=uid, project_id=uid, step_number=1, step_name="步骤", created_at=OLD),
        ProjectFile(user_id=uid, project_id=uid, file_path=f"uploads/u{uid}_old.txt",
                    file_type="txt", original_name="old.txt", created_at=OLD),
        TokenUsage(user_id=uid, project_id=uid, session_id=sid, model_name="fake", created_at=OLD),
        Notification(user_id=uid, title="通知", content="测试", created_at=OLD),
        OperationLog(user_id=uid, username=f"person{uid}", action="check", created_at=OLD),
        UserSession(session_id=sid, user_id=None),
        UserSession(session_id=f"chat_{sid}", user_id=str(uid)),
        QuestionnaireAnswer(session_id=sid, question_id="1", submitted_at=OLD),
        AiConversation(id=uid, user_id=uid),
    ])
    db.flush()
    db.add(AiMessage(conversation_id=uid, role="user", content="测试"))
    db.add(AiChatTurn(id=str(uid), user_id=uid, request_id="fixture", fingerprint="fixture",
                      conversation_id=uid, source_key="fixture", model_name="fake", assistant_message_id=uid,
                      file_paths=[f"u{uid}_chat.txt"]))
    for item in (sid, f"chat_{sid}"):
        db.add(ShortTermMemory(session_id=item, role="user", content="测试"))


def test_retention_plan_preserves_unrelated_records_and_inflight_work(api):
    with api.db.begin() as db:
        seed_project(db, 2, "expired")
        seed_project(db, 20, "paused", "paused")
        db.add(WorkflowSession(session_id="busy", user_id=20, project_name="执行中",
                               status="failed", created_at=OLD, completed_at=OLD, updated_at=OLD))
    _shared_state._WORKFLOW_PROGRESS["busy"] = {"status": "retrying"}
    _shared_state._QUESTIONNAIRE_CACHE.update({"expired": {}, "paused": {}})
    state = artifact(api.root / "state_backups/expired.json")
    keep = [
        artifact(api.root / "state_backups/paused.json"),
        artifact(api.root / "uploads/u20_active.txt", old=True),
        artifact(api.root / "uploads/u2_old.txt", old=True),
        artifact(api.root / "uploads/u2_chat.txt", old=True),
        artifact(api.root / "uploads/archive/unknown.txt", old=True),
    ]
    orphan = artifact(api.root / "uploads/old.txt", old=True)
    with api.db() as db:
        preview = CleanupService.get_cleanup_preview(db)
        assert preview["expired_sessions"] == 1
        assert preview["expired_reports"] == 0
        assert preview["expired_files"] == 2
        assert state.exists() and orphan.exists()
        result = CleanupService.cleanup_expired_files(db)
        assert not result["errors"]
        assert result["deleted_files"] == preview["expired_files"]
        assert result["deleted_sessions"] == 1 and result["deleted_reports"] == 0
        assert not state.exists() and not orphan.exists()
        assert all(path.exists() for path in keep)
        assert set(_shared_state._QUESTIONNAIRE_CACHE) == {"paused"}
        assert {w.session_id for w in db.query(WorkflowSession)} == {"paused", "busy"}
        assert [w.session_id for w in db.query(QuestionnaireAnswer)] == ["paused"]
        assert {w.session_id for w in db.query(UserSession)} == {"paused", "chat_expired", "chat_paused"}
        assert [w.session_id for w in db.query(TokenUsage)] == ["paused"]
        for model in (Project, ProjectFile, Report, Notification, OperationLog):
            assert db.query(model).count() == 2
        assert CleanupService.cleanup_expired_files(db)["deleted_files"] == 0


def test_retention_rolls_back_before_any_disk_removal(api, monkeypatch):
    with api.db.begin() as db:
        seed_project(db, 2, "expired")
    old = artifact(api.root / "uploads/old.txt", old=True)
    state = artifact(api.root / "state_backups/expired.json")

    def fail_commit():
        raise RuntimeError("internal detail must stay private")

    with api.db() as db:
        monkeypatch.setattr(db, "commit", fail_commit)
        result = CleanupService.cleanup_expired_files(db)
        assert result["errors"] and "internal detail" not in str(result)
        assert result["deleted_files"] == result["deleted_sessions"] == 0
        assert old.exists() and state.exists()
        assert db.query(WorkflowSession).count() == db.query(QuestionnaireAnswer).count() == 1


def test_retention_excludes_active_or_recent_chat_sources_including_unmetered_replies(api):
    with api.db.begin() as db:
        seed_project(db, 2, "old-in-use")
        seed_project(db, 20, "expired-reservation")
        db.flush()
        db.query(AiChatTurn).filter_by(user_id=2).update({"workflow_session_id": "old-in-use"})
        db.query(AiChatTurn).filter_by(user_id=20).update({
            "workflow_session_id": "expired-reservation", "assistant_message_id": None, "created_at": OLD,
        })
    in_use = artifact(api.root / "uploads/u2_chat.txt", old=True)
    orphan = artifact(api.root / "uploads/u20_chat.txt", old=True)
    with api.db() as db:
        assert CleanupService.get_cleanup_preview(db)["expired_sessions"] == 1
        db.query(AiChatTurn).filter_by(user_id=2).update({"assistant_message_id": None})
        db.commit()
        assert CleanupService.cleanup_expired_files(db)["deleted_sessions"] == 1
        assert db.query(WorkflowSession).one().session_id == "old-in-use"
        assert in_use.exists() and not orphan.exists()


@pytest.mark.parametrize("days", [-1, 0, 366, True])
def test_bad_retention_period_never_executes(api, days):
    with api.db() as db, pytest.raises(ValueError):
        CleanupService.cleanup_expired_files(db, days)
    response = api.client.post("/api/admin/cleanup/execute", headers=api.headers[1],
                               json={"retention_days": days})
    assert response.status_code == 422


def test_mark_stalled_checks_last_update_and_live_workers(api):
    with api.db.begin() as db:
        for sid, status in (("hold", "paused"), ("busy", "running"), ("recent", "running"),
                            ("stale", "running")):
            db.add(WorkflowSession(session_id=sid, user_id=2, project_name=sid,
                                   created_at=OLD, status=status,
                                   updated_at=datetime.now() if sid == "recent" else OLD))
    _shared_state._WORKFLOW_PROGRESS["busy"] = {"status": "running"}
    with api.db() as db:
        assert CleanupService.cleanup_failed_workflows(db) == 1
        assert {w.session_id: w.status for w in db.query(WorkflowSession)} == {
            "hold": "paused", "busy": "running", "recent": "running", "stale": "failed"
        }


@pytest.mark.parametrize("admin", [False, True])
def test_delete_account_is_owner_scoped_with_real_foreign_keys(api, admin):
    with api.db.begin() as db:
        seed_project(db, 2, "owned")
        seed_project(db, 20, "other")
        db.get(User, 2).avatar_url = "/static/avatars/2_deadbeef.png"
    mine = [artifact(api.root / p) for p in (
        "uploads/u2_owner.txt", "backend/exports/2/exports/file.docx",
        "frontend/avatars/2_deadbeef.png", "state_backups/owned.json")]
    theirs = [artifact(api.root / p) for p in (
        "uploads/u20_owner.txt", "backend/exports/20/exports/file.docx",
        "frontend/avatars/20_deadbeef.png", "state_backups/other.json")]
    _shared_state._QUESTIONNAIRE_CACHE.update({"owned": {}, "other": {}})
    _shared_state.active_workflow_configs.update({"owned": {}, "other": {}})
    if admin:
        resp = api.client.post("/api/admin/users/2/deactivate", headers=api.headers[1])
    else:
        resp = api.client.delete("/api/client/account", headers=api.headers[2])
    assert resp.status_code == 200, resp.text
    assert all(not p.exists() for p in mine)
    assert all(p.exists() for p in theirs)
    assert list(_shared_state._QUESTIONNAIRE_CACHE) == ["other"]
    assert list(_shared_state.active_workflow_configs) == ["other"]
    with api.db() as db:
        assert db.get(User, 2) is None and db.get(User, 20) is not None
        for model in (Project, ProjectFile, Report, Notification, AiConversation, AiChatTurn, TokenUsage, WorkflowSession):
            assert [item.user_id for item in db.query(model)] == [20]
        assert [msg.conversation_id for msg in db.query(AiMessage)] == [20]
        assert [q.session_id for q in db.query(QuestionnaireAnswer)] == ["other"]
        for model in (UserSession, ShortTermMemory):
            assert {row.session_id for row in db.query(model)} == {"other", "chat_other"}
        log = db.query(OperationLog).filter_by(resource_type="user", resource_id="2").one()
        assert log.user_id == (1 if admin else None)


def test_account_delete_refuses_active_work_and_protects_admin(api):
    with api.db.begin() as db:
        seed_project(db, 2, "running", "running")
    _shared_state._WORKFLOW_PROGRESS["running"] = {"status": "running"}
    assert api.client.post("/api/admin/users/2/deactivate", headers=api.headers[1]).status_code == 409
    assert api.client.delete("/api/client/account", headers=api.headers[2]).status_code == 409
    assert api.client.delete("/api/client/account", headers=api.headers[1]).status_code == 400
    assert api.client.put("/api/admin/users/1", headers=api.headers[1],
                          json={"is_active": False}).status_code == 400
    assert api.client.post("/api/auth/users/1/toggle-status", headers=api.headers[1]).status_code == 400


@pytest.mark.parametrize("admin", [True, False])
def test_account_commit_failure_preserves_disk_cache_and_related_rows(api, monkeypatch, admin):
    with api.db.begin() as db:
        seed_project(db, 2, "owned")
    artifact_path = artifact(api.root / "uploads/u2_owner.txt")
    state = artifact(api.root / "state_backups/owned.json")
    _shared_state._QUESTIONNAIRE_CACHE["owned"] = {"questions": ["existing"]}

    def fail_commit(self):
        raise RuntimeError("database private detail")

    monkeypatch.setattr(api.db.class_, "commit", fail_commit)
    if admin:
        resp = api.client.post("/api/admin/users/2/deactivate", headers=api.headers[1])
    else:
        resp = api.client.delete("/api/client/account", headers=api.headers[2])
    assert resp.status_code == 500
    assert "database private detail" not in resp.text
    assert state.exists() and artifact_path.exists() and "owned" in _shared_state._QUESTIONNAIRE_CACHE
    with api.db() as db:
        assert db.get(User, 2) and db.query(Project).count() == 1
        assert db.query(ShortTermMemory).count() == 2


def test_refresh_accepts_json_and_legacy_query_and_rejects_ambiguous_tokens(api):
    refresh = auth.create_refresh_token({"user_id": 2})
    for request in [{"json": {"refresh_token": refresh}}, {"json": {"refresh_token_str": refresh}},
                    {"params": {"refresh_token_str": refresh}}]:
        response = api.client.post("/api/auth/refresh", **request)
        assert response.status_code == 200, response.text
        assert auth.decode_token(response.json()["data"]["access_token"])["user_id"] == 2
    for data in ({}, {"refresh_token": " "}, {"refresh_token": refresh, "refresh_token_str": "other"}):
        assert api.client.post("/api/auth/refresh", json=data).status_code == 422
    assert api.client.post("/api/auth/refresh", json={"refresh_token": refresh},
                           params={"refresh_token_str": "different"}).status_code == 422


@pytest.mark.parametrize("uid,route", [(1, "/api/admin/me/password"), (2, "/api/client/password")])
def test_password_change_rejects_reuse_and_weak_values_issues_both_credentials(api, uid, route):
    with api.db.begin() as db:
        db.get(User, uid).must_change_password = True
    for password in (INITIAL, "12345678", "abcdefghi", "x3Y7!"):
        resp = api.client.put(route, headers=api.headers[uid],
                              json={"old_password": INITIAL, "new_password": password})
        assert resp.status_code == 400
    with api.db() as db:
        assert db.get(User, uid).must_change_password
    resp = api.client.put(route, headers=api.headers[uid],
                          json={"old_password": INITIAL, "new_password": CHANGED})
    assert resp.status_code == 200
    data = resp.json()["data"]
    assert api.client.get("/api/auth/me", headers=api.headers[uid]).status_code == 401
    assert api.client.post("/api/auth/refresh", json={"refresh_token": data["refresh_token"]}).status_code == 200
    with api.db() as db:
        u = db.get(User, uid)
        assert u.token_version == 1 and not u.must_change_password
        salt, stored = u.password_hash.split(":", 1)
        assert auth_service.verify_password(CHANGED, stored, salt)
        assert stored != hashlib.sha256((salt + CHANGED).encode()).hexdigest()


def test_admin_creation_reset_toggle_and_audit(api):
    resp = api.client.post("/api/admin/users", headers=api.headers[1],
                           json={"username": "created", "password": CHANGED})
    assert resp.status_code == 200
    uid = resp.json()["data"]["user_id"]
    with api.db() as db:
        assert db.get(User, uid).must_change_password
        log = db.query(OperationLog).filter_by(action="admin_create_user").one()
        assert log.user_id == 1 and log.resource_id == str(uid)
    old_refresh = auth.create_refresh_token({"user_id": 2, "ver": 0})
    assert api.client.put("/api/admin/users/2", headers=api.headers[1],
                          json={"password": "12345678"}).status_code == 400
    assert api.client.put("/api/admin/users/2", headers=api.headers[1],
                          json={"is_active": False}).status_code == 200
    assert api.client.post("/api/auth/users/2/toggle-status", headers=api.headers[1]).status_code == 200
    assert api.client.get("/api/auth/me", headers=api.headers[2]).status_code == 401
    assert api.client.post("/api/auth/refresh", json={"refresh_token": old_refresh}).status_code == 401
    with api.db() as db:
        log = db.query(OperationLog).filter_by(action="admin_update_user").one()
        assert log.user_id == 1 and log.resource_id == "2"


def test_legacy_login_upgrades_password_storage(api):
    response = api.client.post("/api/auth/login", json={"username": "person2", "password": INITIAL})
    assert response.status_code == 200
    with api.db() as db:
        u = db.get(User, 2)
        assert not u.password_hash.startswith("old:")
        assert auth_service.verify_password(INITIAL, *reversed(u.password_hash.split(":", 1)))


def test_avatar_validates_payload_and_removes_previous_owned_file_after_success(api):
    old = artifact(client_routes.AVATARS_DIR / "2_deadbeef.png")
    with api.db.begin() as db:
        db.get(User, 2).avatar_url = "/static/avatars/2_deadbeef.png"
    resp = api.client.post("/api/client/avatar", headers=api.headers[2],
                           files={"file": ("fake.png", b"text", "image/png")})
    assert resp.status_code == 400
    assert old.exists()
    payload = io.BytesIO()
    Image.new("RGB", (1, 1)).save(payload, "PNG")
    resp = api.client.post("/api/client/avatar", headers=api.headers[2],
                           files={"file": ("real.png", payload.getvalue(), "image/png")})
    assert resp.status_code == 200
    assert not old.exists()
    assert (client_routes.AVATARS_DIR / resp.json()["data"]["avatar_url"].split("/")[-1]).exists()


def test_stale_retention_preview_is_refused_until_current_plan_confirmed(api):
    with api.db.begin() as db:
        seed_project(db, 2, "expired")
    base = "/api/admin/cleanup"
    session = api.client
    headers = api.headers[1]
    first = session.get(base + "/preview", params={"retention_days": 7}, headers=headers).json()["data"]
    assert first["expired_sessions"] == 1
    old_upload = artifact(api.root / "uploads/late.txt", old=True)
    request = {"retention_days": 7, "plan_id": first["plan_id"]}
    assert session.post(base + "/execute", headers=headers, json=request).status_code == 409
    assert old_upload.exists()
    with api.db() as db:
        assert db.query(WorkflowSession).count() == 1
    current = session.get(base + "/preview", params={"retention_days": 7}, headers=headers).json()["data"]
    assert current["plan_id"] != first["plan_id"] and current["expired_files"] == 1
    request["plan_id"] = current["plan_id"]
    assert session.post(base + "/execute", headers=headers, json={**request, "retention_days": 9}).status_code == 409
    response = session.post(base + "/execute", headers=headers, json=request)
    assert response.status_code == 200
    assert response.json()["data"]["committed"] and not old_upload.exists()
    assert response.json()["data"]["deleted_sessions"] == current["expired_sessions"]


def test_recent_edits_and_submissions_keep_completed_flows_out_of_retention(api):
    with api.db.begin() as db:
        seed_project(db, 2, "edited")
        seed_project(db, 20, "published")
        db.query(WorkflowSession).filter_by(session_id="edited").one().updated_at = datetime.now()
        db.add(QuestionnaireAnswer(session_id="published", question_id="new"))
    with api.db() as db:
        assert CleanupService.get_cleanup_preview(db, 1)["expired_sessions"] == 0
        assert CleanupService.cleanup_expired_files(db, 1)["deleted_sessions"] == 0
        assert db.query(WorkflowSession).count() == 2
        assert db.query(QuestionnaireAnswer).count() == 3


def test_cleanup_user_data_does_not_match_prefixes_or_other_owners(api):
    with api.db.begin() as db:
        seed_project(db, 2, "uid-2")
        seed_project(db, 20, "uid-20")
        db.add(TokenUsage(user_id=20, session_id="uid-2", model_name="test", created_at=OLD))
    files = [artifact(api.root / "uploads" / name, old=True)
             for name in ("u2_orphan.txt", "u20_keep.txt", "u2_old.txt", "unknown.txt")]
    with api.db() as db:
        stats = CleanupService.cleanup_user_data(db, 2)
        assert stats["deleted_records"] == 1 and stats["deleted_files"] == 1
        assert not files[0].exists() and all(f.exists() for f in files[1:])
        assert [w.session_id for w in db.query(WorkflowSession)] == ["uid-20"]
        assert [(u.user_id, u.session_id) for u in db.query(TokenUsage).order_by(TokenUsage.id)] == [
            (20, "uid-20"), (20, "uid-2")
        ]


def test_avatar_replace_failure_rolls_back_file_and_profile(api, monkeypatch):
    previous = artifact(client_routes.AVATARS_DIR / "2_abc.png")
    with api.db.begin() as db:
        db.get(User, 2).avatar_url = "/static/avatars/2_abc.png"
    image = io.BytesIO()
    Image.new("RGB", (2, 2)).save(image, "PNG")

    def fail_commit(self):
        raise RuntimeError("private error")

    monkeypatch.setattr(api.db.class_, "commit", fail_commit)
    response = api.client.post("/api/client/avatar", headers=api.headers[2],
                               files={"file": ("avatar.png", image.getvalue(), "image/png")})
    assert response.status_code == 500 and "private error" not in response.text
    assert list(client_routes.AVATARS_DIR.iterdir()) == [previous]
    with api.db() as db:
        assert db.get(User, 2).avatar_url == "/static/avatars/2_abc.png"


def test_account_cleanup_private_templates_and_explicit_post_commit_warning(api, monkeypatch):
    from backend.services import indicator_templates

    mine = indicator_templates.append_template({"owner_id": 2, "name": "甲"})
    other = indicator_templates.append_template({"owner_id": 20, "name": "乙"})

    def disk_error(uid):
        raise OSError("private path")

    monkeypatch.setattr(CleanupService, "purge_user_disk_artifacts", staticmethod(disk_error))
    response = api.client.post("/api/admin/users/2/deactivate", headers=api.headers[1])
    assert response.status_code == 200 and response.json()["data"]["errors"]
    assert "均已删除" not in response.text and "private path" not in response.text
    assert mine not in indicator_templates._load_templates()
    assert other in indicator_templates._load_templates()
    with api.db() as db:
        assert db.get(User, 2) is None


def test_profile_validation_registration_and_immutable_role(api):
    profile = "/api/client/profile"
    for bad in (" ", "a", "x" * 51, "two words", "person20"):
        assert api.client.put(profile, headers=api.headers[2], json={"username": bad}).status_code == 400
    data = api.client.put(profile, headers=api.headers[2],
                          json={"username": "  审核_2  ", "role": "admin"}).json()["data"]
    assert data["username"] == "审核_2" and data["role"] == "user"
    assert api.client.get("/api/auth/me", headers=api.headers[2]).json()["data"]["username"] == "审核_2"
    assert api.client.post("/api/auth/register", json={"username": "newtest", "password": "abcde12345"}).status_code == 400
    assert api.client.post("/api/auth/register", json={"username": "newtest", "password": CHANGED}).status_code == 200
    assert api.client.post("/api/auth/register", json={"username": "newtest", "password": CHANGED}).status_code == 400
    with api.db() as db:
        assert db.query(User).filter_by(username="newtest").one().must_change_password is False
        assert db.query(OperationLog).filter_by(action="update_profile").one().resource_id == "2"
