"""管理端、工作流、AI 助手共享的模型选项和运行时凭据。"""
from __future__ import annotations

import json
from dataclasses import dataclass, field
from urllib.parse import urlsplit

from fastapi import HTTPException

from backend.config import settings
from backend.models.user_models import ModelConfig
from backend.services.secret_box import decrypt_secret
from backend.utils.llm_helper import SUPPORTED_MODELS, get_model_provider, key_present

SYSTEM = "system_config"
ALIASES = {"dashscope": "qwen", "tongyi": "qwen", "通义千问": "qwen",
           "claude": "anthropic", "openai-compatible": "compatible"}
PARAMETERS = {
    "openai": ("OPENAI_MODELS", "OPENAI_API_KEY", "OPENAI_BASE_URL"),
    "anthropic": ("ANTHROPIC_MODELS", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL"),
    "deepseek": ("DEEPSEEK_MODELS", "DEEPSEEK_API_KEY", "DEEPSEEK_BASE_URL"),
    "qwen": ("QWEN_MODELS", "DASHSCOPE_API_KEY", "DASHSCOPE_BASE_URL"),
}


def valid_url(url: str) -> bool:
    try:
        value = urlsplit(url)
        if (not value.hostname or value.username is not None or value.password is not None
                or value.query or value.fragment or any(c.isspace() for c in url) or "\\" in url):
            return False
        if value.port is not None and not 1 <= value.port <= 65535:
            return False
        return value.scheme == "https" or (value.scheme == "http" and value.hostname in {"localhost", "127.0.0.1", "::1"})
    except ValueError:
        return False


@dataclass(frozen=True)
class Model:
    name: str
    model_id: str
    provider: str
    base_url: str
    api_key: str = field(repr=False)
    enabled: bool = True

    @property
    def configured(self) -> bool:
        return self.enabled and key_present(self.api_key) and valid_url(self.base_url)

    def public(self) -> dict:
        return {"model": self.name, "category": self.provider, "configured": self.configured,
                "provider": SUPPORTED_MODELS.get(self.provider, {}).get("provider", self.provider)}


def environment(provider: str, name: str) -> Model:
    _, secret, base = PARAMETERS[provider]
    return Model(name, name, provider, getattr(settings, base).rstrip("/"), getattr(settings, secret).strip())


def from_row(row: ModelConfig) -> Model:
    platform = row.platform.strip().lower()
    provider = ALIASES.get(platform, platform)
    identifier = row.model_id or row.model_name
    if provider not in PARAMETERS:
        provider = "compatible"
    defaults = environment(provider, identifier) if provider in PARAMETERS else None
    endpoint = (row.api_base_url or (defaults.base_url if defaults else "")).strip().rstrip("/")
    # 自定义地址只允许使用管理员专门为该地址保存的密钥。
    if row.api_key:
        key = decrypt_secret(row.api_key)
    elif defaults and endpoint == defaults.base_url:
        key = defaults.api_key
    else:
        key = ""
    return Model(row.model_name, identifier, provider, endpoint, key, bool(row.is_enabled))


def _catalog(db, rows=None) -> tuple[dict[str, Model], str]:
    items: dict[str, Model] = {}
    for provider, (setting, _, _) in PARAMETERS.items():
        names = [n.strip() for n in getattr(settings, setting).split(",") if n.strip()]
        for name in names or SUPPORTED_MODELS[provider]["models"]:
            items[name] = environment(provider, name)
    default = settings.DEFAULT_MODEL
    provider = get_model_provider(default)
    if default and default not in items and provider in PARAMETERS:
        items[default] = environment(provider, default)
    registered = []
    if rows is None:
        rows = db.query(ModelConfig).order_by(ModelConfig.sort_order, ModelConfig.id).all()
    for row in rows:
        if row.platform.casefold() == SYSTEM:
            try:
                config = json.loads(row.api_base_url or "{}")
                if isinstance(config, dict):
                    default = config.get("default_model") or default
            except ValueError:
                pass
        elif row.model_name.casefold() != SYSTEM:
            registered.append(from_row(row))
    for spec in registered:
        # 后台按展示名和实际模型 ID 覆盖环境配置，禁用不能被环境列表重新加入。
        if spec.name != spec.model_id and spec.model_id in items:
            items.pop(spec.model_id)
        items[spec.name] = spec
    return items, default


def _default(models: dict[str, Model], name: str) -> str:
    configured = [m for m in models.values() if m.configured]
    preferred = next((m for m in configured if name in {m.name, m.model_id}), None)
    return preferred.name if preferred else configured[0].name if configured else ""


def available(db) -> dict:
    catalog, default = _catalog(db)
    return {"models": [m.public() for m in catalog.values() if m.configured],
            "default_model": _default(catalog, default)}


def default_name(db, rows=None) -> str:
    return _default(*_catalog(db, rows)) or settings.DEFAULT_MODEL


def resolve(name: str | None, db=None, *, require_key: bool = True) -> Model:
    if db is None:
        from backend.database import SessionLocal
        with SessionLocal() as session:
            return resolve(name, session, require_key=require_key)
    catalog, default = _catalog(db)
    name = name or _default(catalog, default) or default
    spec = catalog.get(name)
    if not spec:
        spec = next((m for m in catalog.values() if m.model_id == name), None)
    if not spec or not spec.enabled or spec.name == SYSTEM:
        raise HTTPException(status_code=422, detail="所选模型未登记或已停用，请刷新后重新选择")
    if require_key and not spec.configured:
        raise HTTPException(status_code=503, detail="所选模型的凭据或服务地址未配置，请联系管理员")
    return spec


def save_setting(db, key: str, value) -> None:
    """系统设置共享旧 JSON 列。锁定后按键更新，损坏时保护原值。"""
    cfg = db.query(ModelConfig).filter(ModelConfig.platform == SYSTEM).with_for_update().first()
    if cfg is None:
        cfg = ModelConfig(platform=SYSTEM, model_name=SYSTEM, is_enabled=False)
        db.add(cfg)
    try:
        current = json.loads(cfg.api_base_url or "{}")
        if not isinstance(current, dict):
            raise ValueError
    except ValueError as exc:
        raise HTTPException(status_code=409, detail="系统配置无法读取，已保留原值，请先检查配置") from exc
    current[key] = value
    encoded = json.dumps(current, ensure_ascii=False, separators=(",", ":"))
    if len(encoded) > 500:
        raise HTTPException(status_code=422, detail="系统配置超过存储上限，请缩短模型标识")
    cfg.api_base_url = encoded
    db.commit()
