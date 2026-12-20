"""No Docker daemon or external connections required."""
from pathlib import Path

import pytest

from backend import wait_for_services as wait


def test_bounded_retry_and_no_driver_details(monkeypatch, capsys):
    pauses = []
    monkeypatch.setattr(wait.time, "sleep", pauses.append)
    def fail():
        raise OSError("synthetic-private-driver-detail")
    assert not wait.wait_until_ready("test", fail, attempts=3)
    assert pauses == [2, 2]
    output = capsys.readouterr().out
    assert "synthetic-private" not in output
    assert "3/3" in output
    assert wait.wait_until_ready("test", lambda: None)


@pytest.mark.parametrize("valid,redis,expected", [
    (False, "set", []), (True, "", ["mysql"]), (True, "set", ["mysql", "redis"]),
])
def test_config_precedes_network_and_redis_is_optional(monkeypatch, valid, redis, expected):
    calls = []
    monkeypatch.setenv("REDIS_URL", redis)
    monkeypatch.setattr(wait.diagnostics, "main", lambda _: 0 if valid else 1)
    monkeypatch.setattr(wait, "check_mysql", lambda: calls.append("mysql"))
    monkeypatch.setattr(wait, "check_redis", lambda: calls.append("redis"))
    assert wait.main() == (0 if valid else 1)
    assert calls == expected


def test_runtime_image_contains_only_application_and_waits_for_readiness():
    root = Path(__file__).resolve().parents[1]
    dockerfile = (root / "Dockerfile").read_text(encoding="utf8")
    assert "COPY . ." not in dockerfile and "COPY backend/" in dockerfile and "COPY frontend/" in dockerfile
    assert ":8000/ready" in dockerfile
    script = (root / "docker-entrypoint.sh").read_text(encoding="utf8")
    assert script.index("export MYSQL_HOST") < script.index("python -m backend.wait_for_services") < script.index('exec "$@"')
