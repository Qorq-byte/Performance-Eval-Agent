"""本地只读启动检查。仅在显式要求时探测数据库，不建表、不创建用户、不调用模型。"""
import argparse
from importlib.util import find_spec
import sys


# 路由和 Agent 在启动时直接导入的包。模型凭据、OCR 引擎和可选向量库无需预先配置。
_REQUIRED = {
    "fastapi": "fastapi", "uvicorn": "uvicorn", "sqlalchemy": "sqlalchemy", "pymysql": "pymysql",
    "pydantic": "pydantic", "pydantic_settings": "pydantic-settings", "dotenv": "python-dotenv",
    "loguru": "loguru", "jose": "python-jose", "multipart": "python-multipart",
    "langchain_core": "langchain-core", "langgraph": "langgraph",
    "langchain_openai": "langchain-openai", "langchain_anthropic": "langchain-anthropic",
    "openai": "openai", "anthropic": "anthropic", "docx": "python-docx",
    "cryptography": "cryptography", "anyio": "anyio", "starlette": "starlette",
}


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check-db", action="store_true", help="额外执行数据库只读连接检查")
    options = parser.parse_args(argv)
    if sys.version_info < (3, 10):
        print("当前 Python 版本过低，请使用 Python 3.13 重建项目虚拟环境。")
        return 1
    missing = [name for module, name in _REQUIRED.items() if find_spec(module) is None]
    if missing:
        print("缺少启动依赖 " + "、".join(missing))
        print("请在项目虚拟环境中执行 python -m pip install -r requirements.txt")
        return 1
    try:
        from backend.config import settings
    except Exception as exc:
        # 配置校验异常可能含输入值，诊断仅报告字段名和异常类型。
        names = []
        if hasattr(exc, "errors"):
            names = [str(e["loc"][0]) for e in exc.errors() if e.get("loc")]
        print(f"配置加载失败（{type(exc).__name__}）" + "、".join(names))
        return 1
    errors = settings.startup_errors()
    for issue in settings.validate_required_settings():
        print(("[错误] " if issue in errors else "[提示] ") + issue)
    if errors:
        print("请参考 .env.example 配置项目根目录的 .env 或进程环境变量，再重试。")
        return 1
    print("本地启动依赖和配置检查通过。")
    if options.check_db:
        try:
            from backend.database import test_connection
            connected = test_connection()
        except Exception:
            connected = False
        if not connected:
            print("数据库连接检查失败，请检查地址、端口、库名和凭据。")
            return 1
        print("数据库只读连接检查通过。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
