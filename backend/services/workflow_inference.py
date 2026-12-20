"""Model calls made by a user outside a running workflow graph."""
from fastapi import HTTPException
from loguru import logger

from backend.config import settings
from backend.services import token_service
from backend.utils import llm_helper


def invoke_for_workflow(session_id, values, step, prompt, *, config=None,
                        temperature=None, openai_factory=None) -> str:
    """Use the project's model and charge its owner once. Run in a worker thread."""
    from backend.agents.base_agent import build_configured_llm
    from backend.agents.performance_agent import PerformanceAgent

    config = config or {}
    snapshot = values.get("system_config") or {}
    name = (config.get("model_name") or values.get("model_name")
            or snapshot.get("default_model") or settings.DEFAULT_MODEL)
    credentials = llm_helper.get_model_credentials(name)
    if temperature is None:
        temperature = config.get("temperature", 0.7) if step == 7 else 0.3
    options = {"openai_factory": openai_factory} if openai_factory else {}
    try:
        model = build_configured_llm(
            name, credentials, temperature, settings.TOP_P, settings.MAX_TOKENS, 90, **options,
        )
        response = model.invoke(prompt)
    except Exception as exc:
        logger.warning("工作流辅助生成失败，步骤 {} ({})", step, type(exc).__name__)
        raise HTTPException(status_code=502, detail="模型服务请求失败，请稍后重试") from exc
    token_service.record_workflow_usage(session_id, name, step, response)
    text = PerformanceAgent._chunk_text(response)
    if not text.strip():
        raise HTTPException(status_code=502, detail="模型未返回有效内容")
    return text
