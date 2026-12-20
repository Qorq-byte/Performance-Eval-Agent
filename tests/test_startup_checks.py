"""启动脚本和健康检查的固定样本。数据库全程使用测试替身。"""
import asyncio
import os
from pathlib import Path
import shutil
import subprocess
import venv

from fastapi.testclient import TestClient
import pytest
from sqlalchemy.engine import make_url

from backend import database, main
from backend.config import Settings


ROOT = Path(__file__).resolve().parents[1]


def _settings(**overrides):
    return Settings(**{
        "MYSQL_PASSWORD": "local-fixture", "JWT_SECRET_KEY": "fixture-token",
        "SECRET_ENCRYPTION_KEY": "local-vault", "DASHSCOPE_API_KEY": "",
        "OPENAI_API_KEY": "", "ANTHROPIC_API_KEY": "", "DEEPSEEK_API_KEY": "",
        **overrides,
    })


def test_old_placeholder_configuration_is_not_treated_as_valid():
    settings = _settings(
        MYSQL_PASSWORD="your_mysql_password_here", JWT_SECRET_KEY="your_jwt_secret_key_change_me",
        OPENAI_API_KEY="your_openai_api_key", DEEPSEEK_API_KEY="********",
        DASHSCOPE_API_KEY="   ", ANTHROPIC_API_KEY="<example>",
    )
    issues = "\n".join(settings.validate_required_settings())
    assert "MYSQL_PASSWORD" in issues and "JWT_SECRET_KEY" in issues and "LLM" in issues
    assert "your_" not in issues and not settings.JWT_SECRET_KEY


def test_anthropic_counts_and_provider_endpoints_are_configurable():
    settings = _settings(ANTHROPIC_API_KEY="fixture", ANTHROPIC_BASE_URL="https://test.invalid")
    assert not settings.validate_required_settings()
    assert settings.ANTHROPIC_BASE_URL == "https://test.invalid"
    assert settings.DASHSCOPE_BASE_URL and settings.OPENAI_BASE_URL and settings.DEEPSEEK_BASE_URL


def test_database_url_preserves_reserved_characters():
    settings = _settings(MYSQL_USER="user@localhost", MYSQL_PASSWORD="p+ a:ss/@?#")
    url = make_url(settings.DATABASE_URL)
    assert url.username == settings.MYSQL_USER and url.password == settings.MYSQL_PASSWORD


@pytest.mark.parametrize("fails", [True, False])
def test_database_probe_always_closes_without_exposing_exception(monkeypatch, fails):
    calls = []
    logged = []

    class Probe:
        def execute(self, statement):
            calls.append("execute")
            if fails:
                raise RuntimeError("private_marker")

        def close(self):
            calls.append("close")

    monkeypatch.setattr(database, "SessionLocal", Probe)
    monkeypatch.setattr(database.logger, "error", lambda *args, **kwargs: logged.extend(args))
    assert database.test_connection() is (not fails)
    assert calls == ["execute", "close"]
    assert "private_marker" not in str(logged)


def test_failed_startup_does_not_yield_live_application(monkeypatch):
    monkeypatch.setattr(main, "settings", _settings(ANTHROPIC_API_KEY="fixture"))

    def fail():
        raise RuntimeError("private_marker")

    monkeypatch.setattr(database, "init_db", fail)
    with pytest.raises(RuntimeError) as caught:
        with TestClient(main.app):
            pytest.fail("数据库初始化失败时不能对外提供健康状态")
    assert "private_marker" not in str(caught.value)


def test_missing_jwt_blocks_startup_before_database_writes(monkeypatch):
    writes = []
    monkeypatch.setattr(main, "settings", _settings(JWT_SECRET_KEY="your_jwt_secret_key_change_me"))
    monkeypatch.setattr(database, "init_db", lambda: writes.append("init"))
    monkeypatch.setattr(database, "SessionLocal", lambda: None)
    assert asyncio.run(main._on_startup()) is False
    assert writes == []


def test_readiness_tracks_lifespan_and_live_database(monkeypatch):
    state = {"db": True}

    async def started():
        return True

    monkeypatch.setattr(main, "_on_startup", started)
    monkeypatch.setattr(database, "test_connection", lambda: state["db"])
    assert TestClient(main.app).get("/ready").status_code == 503
    with TestClient(main.app) as client:
        assert client.get("/health").status_code == 200
        assert client.get("/ready").status_code == 200
        state["db"] = False
        offline = client.get("/ready")
        assert offline.status_code == 503 and offline.json()["status"] == "not_ready"
        state["db"] = True
        assert client.get("/ready").status_code == 200
    assert TestClient(main.app).get("/ready").status_code == 503


def test_diagnostic_checks_are_read_only_and_return_exit_status(monkeypatch, capsys):
    from backend import diagnostics
    from backend import config

    probes = []
    monkeypatch.setattr(database, "test_connection", lambda: probes.append(True) or False)
    monkeypatch.setattr(config, "settings", _settings(ANTHROPIC_API_KEY="fixture"))
    assert diagnostics.main([]) == 0
    assert not probes
    assert diagnostics.main(["--check-db"]) != 0 and probes == [True]
    monkeypatch.setattr(config, "settings", _settings(JWT_SECRET_KEY=""))
    assert diagnostics.main([]) != 0
    output = capsys.readouterr().out
    assert "JWT_SECRET_KEY" in output and "local-fixture" not in output


@pytest.mark.parametrize(("module", "package"), [
    ("langchain_openai", "langchain-openai"), ("langchain_anthropic", "langchain-anthropic"),
    ("docx", "python-docx"), ("cryptography", "cryptography"),
])
def test_diagnostics_find_required_route_imports_before_startup(monkeypatch, capsys, module, package):
    from backend import diagnostics

    monkeypatch.setattr(diagnostics, "find_spec", lambda name: None if name == module else object())
    assert diagnostics.main([]) == 1
    assert package in capsys.readouterr().out


def test_windows_launchers_never_use_ambient_python_or_modify_configuration():
    for name, location in [("start_backend.ps1", "$PSScriptRoot"), ("start_backend.bat", "%~dp0")]:
        script = (ROOT / name).read_text(encoding="utf-8-sig")
        assert location in script and ".venv" in script and "python.exe" in script
        assert "backend.diagnostics" in script and "backend.main" in script
        assert "activate." not in script.lower() and "pause" not in script.lower()
        assert "copy .env" not in script.lower() and "copy-item .env" not in script.lower()


@pytest.mark.skipif(os.name != "nt", reason="Windows 启动命令仅在 Windows 运行")
@pytest.mark.parametrize("shell", ["bat", "ps1"])
def test_windows_launch_from_different_working_directory(tmp_path, shell):
    # 用微型替身检测脚本实际调用的解释器、启动目录及退出码，不启动服务和外部依赖。
    project = tmp_path / "启动 样本"
    package = project / "backend"
    package.mkdir(parents=True)
    (package / "__init__.py").write_text("", encoding="utf-8")
    (package / "diagnostics.py").write_text(
        "from pathlib import Path\nimport sys\n"
        "assert Path.cwd() == Path(__file__).resolve().parents[1]\n"
        "assert Path(sys.executable).parent.parent == Path.cwd() / '.venv'\n"
        "print('CHECKED')\n", encoding="utf-8",
    )
    (package / "main.py").write_text("print('APP_STARTED')\nraise SystemExit(5)\n", encoding="utf-8")
    venv.EnvBuilder(with_pip=False).create(project / ".venv")
    script = project / f"start_backend.{shell}"
    shutil.copyfile(ROOT / script.name, script)
    if shell == "ps1":
        command = ["powershell.exe", "-NoProfile", "-NonInteractive", "-File", str(script)]
        flag = "-Check"
    else:
        command = ["cmd.exe", "/d", "/c", str(script)]
        flag = "--check"
    for args, exit_code in [([flag], 0), ([], 5)]:
        run = subprocess.run(command + args, cwd=tmp_path, capture_output=True, timeout=30)
        assert run.returncode == exit_code, run.stdout + run.stderr
        assert b"CHECKED" in run.stdout
        assert (b"APP_STARTED" in run.stdout) == (not args)
    assert not (project / ".env").exists()
