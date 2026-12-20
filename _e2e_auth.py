"""端到端测试只使用明确指定的回环测试服务及账号，绝不写入开发数据库或缓存密码。"""
import os
from urllib.parse import urlsplit


def e2e_base_url() -> str:
    target = os.environ.get("AI_GRADE_E2E_BASE_URL", "").strip().rstrip("/")
    url = urlsplit(target)
    if (url.scheme != "http" or url.hostname != "127.0.0.1" or not url.port
            or url.username or url.password or url.path or url.query or url.fragment):
        raise RuntimeError("建议运行 python tests/run_isolated_smoke.py。单独回放请明确指定本机隔离服务 AI_GRADE_E2E_BASE_URL。")
    if not os.environ.get("AI_GRADE_E2E_USER") or not os.environ.get("AI_GRADE_E2E_PASSWORD"):
        raise RuntimeError("缺少测试专用凭据 AI_GRADE_E2E_USER 和 AI_GRADE_E2E_PASSWORD。")
    return target


def ensure_e2e_admin(base_url: str | None = None) -> tuple[str, str]:
    """由调用脚本通过正常登录验证凭据，不新建、重置或提权现有用户。"""
    target = e2e_base_url()
    if base_url is not None and target != base_url.rstrip("/"):
        raise RuntimeError("请求地址与隔离测试地址不一致")
    return os.environ["AI_GRADE_E2E_USER"], os.environ["AI_GRADE_E2E_PASSWORD"]
