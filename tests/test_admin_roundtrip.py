"""通过实际路由回读管理端写入。只在临时 SQLite 中构造账号和业务记录。"""
from datetime import timedelta
from secrets import token_urlsafe

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event
from sqlalchemy.dialects.mysql import MEDIUMTEXT
from sqlalchemy.ext.compiler import compiles
from sqlalchemy.orm import sessionmaker

from backend import database
from backend.middleware import auth_middleware as auth
from backend.models.user_models import OperationLog, User, UserRole, WorkflowSession
from backend.routes import _shared_state, admin_routes, auth_routes, client_routes
from backend.utils.time_utils import utcnow


@compiles(MEDIUMTEXT, "sqlite")
def _mediumtext(element, compiler, **kwargs):
    return "TEXT"


@pytest.fixture
def call(tmp_path, monkeypatch):
    engine = create_engine(f"sqlite:///{(tmp_path / 'admin.db').as_posix()}")

    @event.listens_for(engine, "connect")
    def _foreign_keys(connection, _):
        connection.execute("PRAGMA foreign_keys=ON")

    database.Base.metadata.create_all(engine)
    monkeypatch.setattr(database, "SessionLocal", sessionmaker(bind=engine))
    monkeypatch.setattr(auth, "SECRET_KEY", token_urlsafe(32))
    monkeypatch.setattr(_shared_state, "_WORKFLOW_PROGRESS", {})
    app = FastAPI()
    for module in (auth_routes, admin_routes, client_routes):
        app.include_router(module.router)
    with database.SessionLocal.begin() as db:
        for uid in (1, 2, 3):
            db.add(User(id=uid, username=f"actor_{uid}", password_hash="unused",
                        role=UserRole.ADMIN if uid == 1 else UserRole.USER))

    def request(method, path, body=None, *, uid=1, status=200):
        token = auth.create_access_token({"user_id": uid})
        result = client.request(method, path, headers={"Authorization": f"Bearer {token}"}, json=body)
        assert result.status_code == status, (method, path, result.text)
        if status == 200:
            assert result.json()["success"] is True
            return result.json().get("data")

    try:
        with TestClient(app) as client:
            yield request
    finally:
        engine.dispose()


def test_existing_admin_and_legacy_user_lifecycle(call):
    init = "/api/auth/init-admin"
    create = "/api/auth/admin/create-user"
    payload = {"username": "service_user", "password": "Aa2!" + token_urlsafe(12)}
    call("GET", init, uid=2, status=403)
    assert call("GET", init) == call("GET", init) == {"username": "actor_1"}
    call("POST", create, payload, uid=2, status=403)
    user = call("POST", create, payload)
    path = f"/api/admin/users/{user['user_id']}"
    call("GET", path, uid=2, status=403)
    detail = call("GET", path)
    assert detail["must_change_password"] and detail["is_active"]
    assert detail["username"] == "service_user" and detail["role"] == "user"
    assert "password_hash" not in detail and detail["project_count"] == 0
    call("PUT", path, {"username": "renamed_user"})
    assert call("GET", path)["username"] == "renamed_user"
    call("DELETE", path, uid=2, status=403)
    assert call("GET", path)["is_active"]
    call("DELETE", path)
    assert call("GET", path)["is_active"] is False  # 兼容接口禁用账号并保留历史
    call("DELETE", "/api/admin/users/1", status=400)
    assert [row["id"] for row in call("GET", "/api/auth/users") if row["role"] == "admin"] == [1]


def test_model_delete_preserves_other_config(call):
    models = "/api/admin/models"
    config = {"platform": "compatible", "api_base_url": "http://localhost:1/v1", "is_enabled": False}
    first = call("POST", models, {**config, "model_name": "first"})
    other = call("POST", models, {**config, "model_name": "second"})
    path = f"{models}/{first['id']}"
    call("DELETE", path, uid=2, status=403)
    assert {m["id"] for m in call("GET", models)} == {first["id"], other["id"]}
    call("DELETE", path)
    assert [m["id"] for m in call("GET", models)] == [other["id"]]
    call("DELETE", path, status=404)


def test_granular_prompt_read_tracks_the_saved_version(call):
    prompts = "/api/admin/prompts"
    body = {"step_number": 7, "step_name": "逐项核对", "prompt_content": "先定位项目材料。",
            "indicator_level": 3, "parent_indicator": "资金使用"}
    path = f"{prompts}/{call('POST', prompts + '/granular', body)['id']}"
    call("GET", path, uid=2, status=403)
    detail = call("GET", path)
    assert body.items() <= detail.items()
    assert detail["scope"] == "indicator" and detail["version"] == 1
    update = {"prompt_content": "按证据逐项复核。", "expected_version": 1}
    call("PUT", path, update)
    call("PUT", path, {**update, "prompt_content": "过期草稿"}, status=409)
    detail = call("GET", path)
    assert detail["version"] == 2 and detail["prompt_content"] == update["prompt_content"]


def test_knowledge_parent_filter_update_and_clear(call):
    base = "/api/admin/knowledge"
    item = {"name": "验收规则", "content": "验收依据" * 65, "category": "产出",
            "step_number": 7, "indicator_level": 3}
    call("POST", base, item, uid=2, status=403)
    created = call("POST", base, {**item, "parent_indicator": "  数量  "})
    path = f"{base}/{created['id']}"
    call("GET", path, uid=2, status=403)
    detail = call("GET", path)
    assert item.items() <= detail.items()
    assert detail["parent_indicator"] == "数量"
    updated = {**item, "content": "已调整验收依据"}
    call("PUT", path, updated)
    detail = call("GET", path)
    assert detail["content"] == updated["content"] and detail["parent_indicator"] == "数量"

    granular = {**updated, "parent_indicator": "质量", "is_active": False}
    call("PUT", path + "/granular", granular, uid=2, status=403)
    call("PUT", path + "/granular", granular)
    assert granular.items() <= call("GET", path).items()
    call("PUT", path + "/granular", updated)
    assert call("GET", path)["parent_indicator"] == "质量"
    assert call("GET", base + "?parent_indicator=数量")["total"] == 0
    assert call("GET", base + "?parent_indicator=质量&step_number=6")["total"] == 0
    rows = call("GET", base + "?parent_indicator=质量&step_number=7&category=产出")
    assert rows["total"] == 1 and rows["items"][0]["parent_indicator"] == "质量"
    call("PUT", path + "/granular", {**item, "parent_indicator": " "})
    assert call("GET", path)["parent_indicator"] is None
    call("PUT", path, {**item, "parent_indicator": "时效"})
    assert call("GET", path)["parent_indicator"] == "时效"
    call("PUT", path, {**item, "parent_indicator": None})
    assert call("GET", path)["parent_indicator"] is None
    call("DELETE", path, uid=2, status=403)
    call("DELETE", path)
    call("GET", path, status=404)
    assert call("GET", base)["total"] == 0


def test_knowledge_bulk_parent_validation_is_per_item(call):
    base = "/api/admin/knowledge"
    item = {"name": "验收规则", "content": "合成条目", "parent_indicator": " 成本 "}
    invalid = {**item, "name": "无效条目", "parent_indicator": "长" * 201}
    call("POST", base, invalid, status=422)
    assert call("GET", base)["total"] == 0
    response = call("POST", base + "/bulk", {"items": [item, invalid]})
    assert response["created"] == 1 and [e["row"] for e in response["failed"]] == [2]
    assert call("GET", base)["items"][0]["parent_indicator"] == "成本"


def test_notification_recipient_delete_and_admin_withdraw_are_scoped(call):
    sent, inbox = "/api/admin/notifications", "/api/client/notifications"
    message = {"title": "验收提醒", "content": "请核对材料", "user_ids": [2, 3]}
    assert call("POST", sent, message)["recipient_count"] == 2
    ids = {row["user_id"]: row["id"] for row in call("GET", sent)["notifications"]}
    assert set(ids) == {2, 3}
    call("DELETE", f"{inbox}/{ids[3]}", uid=2, status=404)
    call("DELETE", f"{sent}/{ids[3]}", uid=2, status=403)
    call("DELETE", f"{inbox}/{ids[2]}", uid=2)
    assert call("GET", inbox, uid=2) == {"unread_count": 0, "notifications": []}
    remaining = call("GET", inbox, uid=3)
    assert remaining["unread_count"] == 1 and remaining["notifications"][0]["id"] == ids[3]
    call("DELETE", f"{sent}/{ids[3]}")
    assert call("GET", sent)["total"] == 0
    assert call("GET", inbox, uid=3)["notifications"] == []


def test_module_order_batch_updates_the_same_row_and_adds_one(call):
    base = "/api/admin/module-sequences"
    item = {"step_number": 14, "module_key": "summary", "module_name": "概览", "sort_order": 1}
    ident = call("POST", base, item)["id"]
    revised = {**item, "sort_order": 2, "client_editable": False, "is_visible": False}
    first = {**item, "module_key": "background", "module_name": "基本情况"}
    batch = {"modules": [revised, first]}
    call("PUT", base + "/batch", batch, uid=2, status=403)
    call("PUT", base + "/batch", batch)
    before, after = call("GET", base + "?step_number=14")
    assert first.items() <= before.items()
    assert revised.items() <= after.items() and after["id"] == ident
    call("DELETE", f"{base}/{ident}", uid=2, status=403)
    call("DELETE", f"{base}/{ident}")
    assert [row["module_key"] for row in call("GET", base)] == ["background"]


def test_fix_failed_changes_only_stale_inactive_running_rows(call):
    old = utcnow() - timedelta(days=2)
    with database.SessionLocal.begin() as db:
        for sid in ("stalled", "active", "new", "paused"):
            db.add(WorkflowSession(
                user_id=2, session_id=sid, project_name=sid,
                status="paused" if sid == "paused" else "running",
                created_at=old, updated_at=utcnow() if sid == "new" else old,
            ))
    _shared_state._WORKFLOW_PROGRESS["active"] = {"status": "running"}
    path = "/api/admin/cleanup/fix-failed"
    call("POST", path, uid=2, status=403)
    call("POST", path + "?max_age_hours=0", status=422)
    assert call("POST", path + "?max_age_hours=12")["cleaned_count"] == 1
    assert call("POST", path)["cleaned_count"] == 0
    with database.SessionLocal() as db:
        rows = {row.session_id: row for row in db.query(WorkflowSession)}
        assert {sid: row.status for sid, row in rows.items()} == {
            "stalled": "failed", "active": "running", "paused": "paused", "new": "running"}
        assert rows["stalled"].completed_at is not None
        assert db.query(OperationLog).filter_by(user_id=1, action="cleanup_stuck_workflows").count() == 2
