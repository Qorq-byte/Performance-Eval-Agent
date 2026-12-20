"""模型配置从管理员写入到调用端，离线覆盖别名、停用、凭据与阈值。"""
import json
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from backend.config import settings
from backend.models.user_models import ModelConfig
from backend.routes import client_routes
from backend.services import model_registry
from backend.utils.llm_helper import get_model_credentials
from tests.test_engineering_regressions import isolated  # noqa: F401


@pytest.fixture()
def models(isolated, monkeypatch):
    for key in ("ANTHROPIC_API_KEY", "OPENAI_API_KEY", "DEEPSEEK_API_KEY", "DASHSCOPE_API_KEY"):
        monkeypatch.setattr(settings, key, "")
    monkeypatch.setattr(settings, "DEFAULT_MODEL", "deepseek-chat")
    monkeypatch.setattr(settings, "DEEPSEEK_API_KEY", "synthetic-local-key")
    isolated.client.headers.update(isolated.headers[3])
    return isolated


MODELS = "/api/admin/models"
SETTINGS = "/api/admin/settings"
CONFIG = {"platform": "deepseek", "model_name": "评审专用", "model_id": "deepseek-chat",
          "api_key": "fixture-specific", "api_base_url": "http://127.0.0.1:18119/v1"}


def test_admin_configuration_controls_real_model_and_selection(models, monkeypatch):
    c = models.client
    uid = c.post(MODELS, json=CONFIG).json()["data"]["id"]
    assert c.post(f"{MODELS}/{uid}/default").status_code == 200
    rows = c.get(MODELS).json()["data"]
    assert len(rows) == 1 and rows[0]["is_default"] and rows[0]["configured"]
    assert CONFIG["api_key"] not in str(rows)
    data = c.get("/api/client/ai/models", headers=models.headers[1]).json()["data"]
    assert data["default_model"] == CONFIG["model_name"]
    assert "deepseek-chat" not in [m["model"] for m in data["models"]]
    creds = get_model_credentials(CONFIG["model_name"])
    assert creds["model_id"] == "deepseek-chat" and creds["api_key"] == CONFIG["api_key"]
    assert creds["base_url"] == CONFIG["api_base_url"]
    calls = []
    def fake_openai(**kw):
        calls.append(kw)
        return SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(
            create=lambda **params: calls.append(params))), close=lambda: calls.append("closed"))
    monkeypatch.setattr("openai.OpenAI", fake_openai)
    model = client_routes._get_openai_client(CONFIG["model_name"])
    model.chat.completions.create(model=CONFIG["model_name"], messages=[])
    model.close()
    assert calls[0]["base_url"] == CONFIG["api_base_url"] and calls[0]["max_retries"] == 0
    assert calls[1]["model"] == "deepseek-chat" and calls[2] == "closed"
    assert c.patch(f"{MODELS}/{uid}/toggle", json={"is_enabled": False}).status_code == 200
    for alias in ("评审专用", "deepseek-chat"):
        with pytest.raises(HTTPException):
            get_model_credentials(alias)
    assert c.post(f"{MODELS}/{uid}/default").status_code == 422
    assert c.post("/api/agent/workflow/start", json={"project_name": "禁用模型", "model_name": "评审专用"}).status_code == 422


def test_custom_url_does_not_inherit_key_or_retarget_secret(models):
    c = models.client
    uid = c.post(MODELS, json={**CONFIG, "api_key": None}).json()["data"]["id"]
    assert not c.get(MODELS).json()["data"][0]["configured"]
    assert c.post(f"{MODELS}/{uid}/test").status_code == 503
    assert c.put(f"{MODELS}/{uid}", json=CONFIG).status_code == 200
    changed = dict(CONFIG, api_key="********", api_base_url="https://example.invalid/v1")
    assert c.put(f"{MODELS}/{uid}", json=changed).status_code == 422
    assert get_model_credentials("评审专用")["base_url"] == CONFIG["api_base_url"]
    assert c.post(MODELS, json=dict(CONFIG, model_name="重复实际 ID")).status_code in (400, 409)


@pytest.mark.parametrize("overrides", [
    {"platform": "system_config"}, {"model_name": "system_config"}, {"model_name": "  "},
    {"api_base_url": "http://example.invalid/v1"}, {"api_base_url": "https://a:b@example.invalid/v1"},
    {"api_base_url": "https://example.invalid/v1?key=synthetic"}, {"api_key": "********"},
])
def test_reserved_config_or_invalid_endpoint(models, overrides):
    assert models.client.post(MODELS, json={**CONFIG, **overrides}).status_code == 422


def test_preserve_other_settings_and_reject_invalid_thresholds(models):
    c = models.client
    uri = SETTINGS + "/rating-thresholds"
    assert c.get(SETTINGS).json()["data"]["rating_thresholds"]["good"] == 80
    assert c.post(uri, json={"pass": 82}).status_code == 422
    assert c.post(uri, json={"pass_": 52}).json()["data"]["pass"] == 52
    assert c.post(uri, json={"pass": 55}).json()["data"]["pass"] == 55
    assert c.post(SETTINGS + "/ai-chat-toggle", json={"ai_chat_enabled": False}).status_code == 200
    assert c.get(MODELS).json()["data"] == []
    with models.db.begin() as db:
        config = db.query(ModelConfig).one()
        assert json.loads(config.api_base_url)["rating_thresholds"]["pass"] == 55
        config.api_base_url = "{bad"
        uid = config.id
    assert c.delete(f"{MODELS}/{uid}").status_code == 404
    assert c.put(f"{MODELS}/{uid}", json=CONFIG).status_code == 404
    assert c.patch(f"{MODELS}/{uid}/toggle", json={"is_enabled": True}).status_code == 404
    assert c.post(uri, json={"pass": 57}).status_code == 409
    with models.db() as db:
        assert db.query(ModelConfig).one().api_base_url == "{bad"
