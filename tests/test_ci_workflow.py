"""保护离线 CI 的编译、单测、检索基线与完整 HTTP 回放。

直接运行写操作脚本需要外部服务和指定账号，CI 只通过自动创建临时库与账户的隔离执行器调用。
"""
from pathlib import Path

# PyYAML 已写入开发依赖，缺包应当明确报错。
import yaml

WORKFLOW = Path(__file__).resolve().parents[1] / ".github" / "workflows" / "ci.yml"

REQUIRED = (
    "python -m compileall -q backend", "python -m pytest tests", "node --test",
    "python -m tests.rag_eval.run --check", "python -m tests.chat_eval.run --control --check",
    "python tests/run_isolated_smoke.py --http-provider",
)
FORBIDDEN = ("test_all_apis", "wf_e2e", "frontend_e2e_check", "wf_mutation_check", "sse_stream_probe",
             "verify_coverage_live", "chat_eval.live", "chat_eval/live", "--mysql-binary", "--save")


def _job():
    assert WORKFLOW.exists(), "CI 工作流没了"
    data = yaml.safe_load(WORKFLOW.read_text(encoding="utf-8"))
    jobs = data.get("jobs") or {}
    assert "test" in jobs, f"缺少 test job：{list(jobs)}"
    return data, jobs["test"]


def _run_commands(job):
    return [str(step.get("run", "")) for step in job.get("steps", [])]


def test_ci_runs_offline_checks_and_keeps_failures_visible():
    _, job = _job()
    steps = [step for step in job["steps"] if step.get("run")]
    for fragment in REQUIRED:
        matching = [s for s in steps if s["run"].strip().startswith(fragment)]
        assert len(matching) == 1, f"缺少或重复执行 {fragment}"
        step = matching[0]
        assert not step.get("continue-on-error") and not step.get("if")
        assert "||" not in step["run"]


def test_ci_never_runs_standalone_write_probes_or_external_models():
    _, job = _job()
    commands = " ".join(_run_commands(job))
    for fragment in FORBIDDEN:
        assert fragment not in commands, f"CI 中不应直接调用 {fragment}"


def test_ci_points_at_a_throwaway_database():
    """仅回放临时 SQLite，关闭 dotenv 和外部追踪，避免误用开发配置。"""
    _, job = _job()
    env = job.get("env") or {}

    assert env["MYSQL_HOST"] == "127.0.0.1"
    assert str(env["PYTHON_DOTENV_DISABLED"]) == "1"
    assert str(env["HF_HUB_OFFLINE"]) == "1"
    assert str(env["LANGCHAIN_TRACING_V2"]).lower() == "false"
    assert str(env.get("MYSQL_PORT")) == "1", f"MYSQL_PORT 应指向不存在的端口，实际 {env.get('MYSQL_PORT')}"


def test_ci_uses_the_pinned_dev_requirements():
    """CI 使用锁定的开发依赖。"""
    _, job = _job()
    install = [cmd for cmd in _run_commands(job) if "pip install" in cmd]

    assert install, "CI 里没有安装依赖的步骤"
    assert all("requirements-dev.txt" in cmd for cmd in install), install
