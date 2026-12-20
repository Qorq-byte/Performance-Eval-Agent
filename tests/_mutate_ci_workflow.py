"""在一次性目录中变异 CI 配置，确保每条离线检查均会阻止错误配置。"""
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile


ROOT = Path(__file__).resolve().parents[1]
WORKFLOW = Path(".github/workflows/ci.yml")
CONTRACT = Path("tests/test_ci_workflow.py")
COMMAND = [sys.executable, "-m", "pytest", str(CONTRACT), "-q", "--no-header", "-p", "no:cacheprovider"]
MUTATIONS = [
    ("漏跑 pytest", "python -m pytest tests", "python -m compileall tests"),
    ("直接调用写操作脚本", "node --test tests/test_*.cjs", "node --test tests/test_*.cjs && python wf_e2e.py"),
    ("指定实际 MySQL 端口", 'MYSQL_PORT: "1"', 'MYSQL_PORT: "3306"'),
    ("安装完整推理依赖", "-r requirements-dev.txt", "-r requirements.txt"),
    ("跳过检索基线", "tests.rag_eval.run --check", "tests.rag_eval.run"),
    ("聊天评测缺少对照", "tests.chat_eval.run --control --check", "tests.chat_eval.run --check"),
    ("跳过真实 SDK 本机回放", "run_isolated_smoke.py --http-provider", "run_isolated_smoke.py"),
    ("忽略回放失败", "run_isolated_smoke.py --http-provider", "run_isolated_smoke.py --http-provider || true"),
]


def run(root):
    return subprocess.run(COMMAND, cwd=root, capture_output=True, text=True, encoding="utf-8", errors="replace")


def main():
    failures = []
    original = (ROOT / WORKFLOW).read_text(encoding="utf-8")
    with tempfile.TemporaryDirectory(prefix="ci-contract-") as temp:
        root = Path(temp)
        for rel in (WORKFLOW, CONTRACT):
            (root / rel).parent.mkdir(exist_ok=True, parents=True)
            shutil.copyfile(ROOT / rel, root / rel)
        baseline = run(root)
        if baseline.returncode:
            print(baseline.stdout, baseline.stderr)
            sys.exit("原始 CI 契约检查失败")
        for name, old, new in MUTATIONS:
            if original.count(old) != 1:
                failures.append(f"{name} 缺少唯一变异点")
                continue
            (root / WORKFLOW).write_text(original.replace(old, new, 1), encoding="utf-8")
            result = run(root)
            caught = result.returncode == 1 and " failed" in result.stdout
            print("抓住" if caught else "漏掉", name, flush=True)
            if not caught:
                failures.append(name)
    print("未检出的变异", failures or "无")
    return int(bool(failures))


if __name__ == "__main__":
    sys.exit(main())
