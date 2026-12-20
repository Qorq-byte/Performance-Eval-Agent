"""从独立代码副本回放本机 HTTP 测试，使用临时 SQLite 或全新 MySQL 数据目录。

默认使用进程内模型替身。--http-provider 用真实模型客户端请求本机临时 OpenAI 兼容服务。
不读取开发库、.env 或 E2E 凭据文件，不安装依赖。每次在 --work-dir 或系统临时目录中创建独立目录，
保留本次合成测试产物供检查，结束时关闭临时服务。
"""
import argparse
import json
import os
import runpy
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
from contextlib import contextmanager, ExitStack
from contextvars import ContextVar
from pathlib import Path
from urllib.parse import urlsplit
from unittest.mock import patch


_current_mysql = ContextVar("smoke_disposable_mysql", default=None)


def _verify_disposable_database(root, database_url):
    """直接从 Python 导入执行器时也只接受本次新建的库。"""
    if _current_mysql.get() == (root.resolve(), database_url):
        return
    database = root / "test.sqlite"
    if (database_url != f"sqlite:///{database.as_posix()}" or database.exists() or database.is_symlink()):
        raise RuntimeError("Refusing a database outside the current disposable smoke run")


@contextmanager
def isolated_mysql(binary, root):
    """Start a new MySQL data directory on loopback without reading machine configuration."""
    import pymysql

    data = root / "mysql-data"
    if data.exists() or data.is_symlink():
        raise RuntimeError("Refusing to reuse an existing MySQL data directory")
    options = [str(binary), "--no-defaults", f"--datadir={data}", f"--tmpdir={root}",
               "--mysqlx=OFF", "--secure-file-priv=NULL"]
    with (root / "mysql-init.log").open("xb") as log:
        result = subprocess.run([*options, "--initialize-insecure"], stdout=log, stderr=subprocess.STDOUT,
                                timeout=120, check=False)
    if result.returncode:
        raise RuntimeError("MySQL initialization failed. See mysql-init.log in the test directory.")
    with socket.socket() as reserve:
        reserve.bind(("127.0.0.1", 0))
        port = reserve.getsockname()[1]

    with (root / "mysql-server.log").open("xb") as log:
        process = subprocess.Popen(
            [*options, "--bind-address=127.0.0.1", f"--port={port}", "--skip-log-bin", "--console"],
            stdout=log, stderr=subprocess.STDOUT,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        try:
            for _ in range(150):
                if process.poll() is not None:
                    raise RuntimeError("Isolated MySQL exited. See mysql-server.log in the test directory.")
                try:
                    connection = pymysql.connect(host="127.0.0.1", port=port, user="root", connect_timeout=1)
                except pymysql.MySQLError:
                    time.sleep(0.2)
                else:
                    with connection, connection.cursor() as cursor:
                        # 端口预留与启动之间有竞争窗口，先确认连接到本次创建的数据目录。
                        cursor.execute("SELECT @@datadir")
                        if Path(cursor.fetchone()[0]).resolve() != data.resolve():
                            raise RuntimeError("Refusing to use a non-disposable MySQL data directory")
                        cursor.execute("CREATE DATABASE ai_grade_test CHARACTER SET utf8mb4")
                        password = secrets.token_hex(24)
                        cursor.execute("ALTER USER CURRENT_USER() IDENTIFIED BY %s", (password,))
                    break
            else:
                raise RuntimeError("Isolated MySQL did not become ready.")
            url = f"mysql+pymysql://root:{password}@127.0.0.1:{port}/ai_grade_test"
            token = _current_mysql.set((root.resolve(), url))
            try:
                yield url
            finally:
                _current_mysql.reset(token)
        finally:
            if process.poll() is None:
                process.terminate()
                process.wait(timeout=20)


SCRIPTS = ("test_all_apis.py", "wf_e2e.py", "frontend_e2e_check.py", "wf_mutation_check.py")


def _stage(root):
    """只复制代码和静态页面，连模块初始化时创建的目录也限制在本次运行区。"""
    repo = Path(__file__).resolve().parents[1]
    stage = root / "app"
    stage.mkdir()
    for folder, subdirs, suffixes in (
        ("backend", {"agents", "models", "routes", "middleware", "services", "utils"}, {".py"}),
        ("frontend", {"admin", "client", "login", "questionnaire", "report", "shared", "workflow"},
         {".html", ".js", ".css", ".svg"}),
    ):
        source = repo / folder
        for path, dirs, files in os.walk(source):
            current = Path(path)
            dirs[:] = [d for d in dirs if not d.startswith((".", "__"))
                       and (current != source or d in subdirs)
                       and (current / d).resolve().is_relative_to(source)]
            for name in files:
                item = current / name
                if item.suffix.lower() not in suffixes or item.is_symlink():
                    continue
                target = stage / item.relative_to(repo)
                target.parent.mkdir(exist_ok=True, parents=True)
                shutil.copyfile(item, target)
    for name in (*SCRIPTS, "_e2e_auth.py", "sse_stream_probe.py"):
        shutil.copyfile(repo / name, stage / name)
    return stage


def _model_fixture():
    """只替换供应商客户端，保留提示词、分值校验、证据检索、流式传输和用量统计链路。"""
    from langchain_core.messages import AIMessage
    if __package__:
        from .local_provider_fixture import classify, synthetic_reply, USAGE
    else:
        from local_provider_fixture import classify, synthetic_reply, USAGE

    def reply(messages):
        def content(message):
            return message.get("content", "") if isinstance(message, dict) else getattr(message, "content", message)

        if isinstance(messages, (list, tuple)):
            system = content(messages[0]) if len(messages) > 1 else ""
            human = content(messages[-1])
        else:
            system, human = "", content(messages)
        kind, step = classify(system, human)
        if step in (1, 2, 3):
            time.sleep(0.18)
        return synthetic_reply(kind, step, system, human)

    class OfflineModel:
        def __init__(self, *args, **kwargs):
            pass

        def bind(self, **kwargs):
            return self

        def invoke(self, messages, **kwargs):
            return AIMessage(content=reply(messages), usage_metadata={
                "input_tokens": USAGE["prompt_tokens"], "output_tokens": USAGE["completion_tokens"],
                "total_tokens": USAGE["total_tokens"],
            })

        def stream(self, messages, **kwargs):
            result = self.invoke(messages)
            mid = len(result.content) // 2
            yield AIMessage(content=result.content[:mid])
            yield AIMessage(content=result.content[mid:], usage_metadata=result.usage_metadata)

    return OfflineModel


def _probe_provider(origin, session_id):
    """用真实模型客户端校验精修、项目聊天、SSE 和已完成请求重放。"""
    import requests
    import _e2e_auth

    user, password = _e2e_auth.ensure_e2e_admin()
    with requests.Session() as client:
        response = client.post(origin + "/api/auth/login", timeout=10, json={"username": user, "password": password})
        response.raise_for_status()
        client.headers["Authorization"] = "Bearer " + response.json()["data"]["access_token"]

        def post(path, **data):
            response = client.post(origin + path, json=data, timeout=25)
            response.raise_for_status()
            return response.json()["data"]

        preview = post("/api/agent/workflow/refine", session_id=session_id, step_number=8,
                       message="补充复核说明", preview=True)
        if not (preview["version"] and preview["diff"] and "复核补充" in preview["draft"]):
            raise AssertionError("Refinement draft, version or diff missing")
        chat = "/api/client/ai/chat"
        query = {"workflow_session_id": session_id, "context_mode": "project", "model": "deepseek-chat",
                 "message": "请复核本项目评分依据", "request_id": "fixture-ordinary"}
        first = post(chat, **query)
        if (not first["references"] or "本机验收样本" not in first["reply"]
                or first["usage"]["total_tokens"] != 45 or first["reused"]):
            raise AssertionError("Ordinary chat did not preserve references, content or usage")
        again = post(chat, **query)
        if not again["reused"] or again["reply"] != first["reply"] or again["conversation_id"] != first["conversation_id"]:
            raise AssertionError("Replay created a duplicate turn")
        query.update(conversation_id=first["conversation_id"], message="请再说明缺失的项目材料", request_id="fixture-stream")
        with client.post(origin + chat + "/stream", json=query, stream=True, timeout=25) as response:
            response.raise_for_status()
            event = None
            fragments, done = [], []
            for line in response.iter_lines():
                if line.startswith(b"event: "):
                    event = line[7:]
                elif line.startswith(b"data: "):
                    data = json.loads(line[6:])
                    if event == b"delta":
                        fragments.append(data["text"])
                    elif event == b"done":
                        done.append(data)
                    else:
                        raise AssertionError("Unexpected streaming event")
        if (len(fragments) < 2 or len(done) != 1 or done[0]["reply"] != "".join(fragments)
                or done[0]["conversation_id"] != first["conversation_id"] or done[0]["usage"]["total_tokens"] != 45):
            raise AssertionError("Incomplete conversation stream")
    print("Provider draft, chat, replay and streaming checks passed", flush=True)


def _run_scripts(stage, port, *, provider=None):
    import requests
    import _e2e_auth
    if __package__:
        from .workflow_evaluation import evaluate_initial
    else:
        from workflow_evaluation import evaluate_initial
    from backend import database
    from backend.models.user_models import TokenUsage, WorkflowSession

    from backend.services.auth_service import create_user

    # 创建全新的测试账号。只在隔离目录中创建的临时库执行，不接管任何已有账号。
    origin = f"http://127.0.0.1:{port}"
    credentials = {"AI_GRADE_E2E_BASE_URL": origin, "AI_GRADE_E2E_USER": "e2e_admin",
                   "AI_GRADE_E2E_PASSWORD": "Ex9#" + secrets.token_hex(12)}
    with database.SessionLocal() as db:
        create_user(db, credentials["AI_GRADE_E2E_USER"], credentials["AI_GRADE_E2E_PASSWORD"], role="admin")
    request = requests.Session.request

    def local_only(self, method, url, *args, **kwargs):
        parts = urlsplit(url)
        if parts.scheme != "http" or parts.netloc != f"127.0.0.1:{port}":
            raise RuntimeError("Unexpected external request in offline smoke test")
        self.trust_env = False
        kwargs["allow_redirects"] = False
        return request(self, method, url, *args, **kwargs)

    def on_generated(session_id, report, elapsed, sample):
        evaluate_initial(stage, session_id, report, elapsed, sample, provider)

    failures = []
    with patch.object(requests.Session, "request", local_only), patch.dict(os.environ, credentials):
        ready = requests.get(origin + "/ready", timeout=10)
        if ready.status_code != 200 or ready.json().get("status") != "ready":
            raise RuntimeError("Isolated service did not pass readiness check")
        # 先生成一个真实的已完成会话，后面的控制开关及写操作都在该账号名下执行。
        for script in SCRIPTS:
            argv = [script]
            try:
                if script == "wf_mutation_check.py":
                    result = json.loads((stage / "wf_e2e_result.json").read_text(encoding="utf-8"))
                    if not result.get("session_id"):
                        raise RuntimeError("No completed session available for mutation checks")
                    argv.append(result["session_id"])
                with patch.object(sys, "argv", argv):
                    if script == "wf_e2e.py":
                        code = runpy.run_path(str(stage / script))["execute"](on_generated=on_generated)
                    else:
                        runpy.run_path(str(stage / script), run_name="__main__")
                        code = 0
            except SystemExit as exc:
                code = int(exc.code or 0)
            except Exception as exc:
                print(f"{script} exception {type(exc).__name__}: {exc}")
                code = 1
            print(f"{script} exit {code}", flush=True)
            if code:
                failures.append(script)
            elif provider and script == "wf_e2e.py":
                completed = json.loads((stage / "wf_e2e_result.json").read_text(encoding="utf-8"))
                _probe_provider(origin, completed["session_id"])

        user, password = _e2e_auth.ensure_e2e_admin()
        response = requests.post(origin + "/api/auth/login", timeout=10,
                                 json={"username": user, "password": password})
        response.raise_for_status()
        owner = response.json()["data"]
        auth = {"Authorization": f"Bearer {owner['access_token']}"}
        result_file = stage / "wf_e2e_result.json"
        result = json.loads(result_file.read_text(encoding="utf-8")) if result_file.is_file() else {}
        summary = result.get("score_summary") or {}
        expected = {"total_score": 99, "grade": "优秀", "total_count": 20, "scored_count": 20,
                    "missing_count": 0, "complete": True}
        if summary != expected:
            failures.append("offline fixture scores")
        usage = requests.get(origin + "/api/client/token-stats", headers=auth, timeout=10)
        usage.raise_for_status()
        stats = usage.json()["data"]
        with database.SessionLocal() as db:
            rows = db.query(TokenUsage).filter_by(session_id=result.get("session_id")).all()
            total = sum(row.total_tokens for row in rows)
            if (not set(range(1, 14)).issubset({r.step_number for r in rows})
                    or any(row.user_id != owner["user_id"] or row.model_name != "deepseek-chat" for row in rows)
                    or not total or stats["total_tokens"] != total
                    or sum(row["tokens"] for row in stats["daily_usage"]) != total):
                failures.append("model usage attribution")
        print(f"Fixture score={summary.get('total_score')} recorded usage={total}")
        upload = requests.post(
            origin + "/api/agent/upload", timeout=15,
            headers=auth,
            files={"file": ("probe.txt", "道路项目验收记录\n经检查，部分监理资料尚待补充。".encode(), "text/plain")},
        )
        upload.raise_for_status()
        material = upload.json()["data"]
        if not material["parse_success"]:
            raise RuntimeError("SSE probe material was not parsed")
        with patch.dict(os.environ, {"AI_GRADE_PROBE_PORT": str(port),
                                     "AI_GRADE_PROBE_FILE": material["file_path"],
                                     "AI_GRADE_PROBE_TOKEN": owner["access_token"]}):
            probe = runpy.run_path(str(stage / "sse_stream_probe.py"))
            code = probe["main"]()
        print("sse_stream_probe.py exit", code)
        if code:
            failures.append("sse_stream_probe.py")
        status = None
        for _ in range(300):
            with database.SessionLocal() as db:
                record = db.query(WorkflowSession).filter_by(
                    project_name="SSE流式探测项目", user_id=owner["user_id"]).one_or_none()
                status = record.status if record else None
                current_step = record.current_step if record else None
            if status in ("completed", "failed", "cancelled"):
                break
            time.sleep(0.1)
        print("probe after disconnect:", status)
        if status != "completed" or current_step != 14:
            failures.append("probe completion")
        if (stage / ".e2e_credentials.json").exists() or (stage / ".env").exists():
            failures.append("unexpected credential file")
    print("Smoke failures:", failures)
    return int(bool(failures))


def replay(root, database_url, *, http_provider=False):
    _verify_disposable_database(root, database_url)
    from sqlalchemy import create_engine
    from sqlalchemy.dialects.mysql import MEDIUMTEXT
    from sqlalchemy.engine import make_url
    from sqlalchemy.ext.compiler import compiles
    from sqlalchemy.orm import sessionmaker
    import uvicorn

    if any(k == "backend" or k.startswith("backend.") for k in sys.modules):
        raise RuntimeError("Run the isolated smoke test in a fresh Python process")
    stage = _stage(root)
    url = make_url(database_url)
    env = {
        "MYSQL_HOST": "127.0.0.1", "MYSQL_PORT": str(url.port or 1), "MYSQL_DATABASE": "ai_grade_test",
        "MYSQL_USER": "root", "MYSQL_PASSWORD": url.password or secrets.token_hex(20),
        "JWT_SECRET_KEY": secrets.token_hex(32), "SECRET_ENCRYPTION_KEY": secrets.token_hex(32),
        "DEEPSEEK_API_KEY": "offline-synthetic-key", "DEEPSEEK_BASE_URL": "http://127.0.0.1:1/v1",
        # 清空继承环境后，Windows urllib 仍可能回退到系统代理，显式禁止代理回环请求。
        "NO_PROXY": "127.0.0.1,localhost,::1",
        "LANGCHAIN_TRACING_V2": "false", "LLM_RETRY_BACKOFF_SECONDS": "0",
        "USERNAME": "offline-smoke", "USER": "offline-smoke", "HF_HUB_OFFLINE": "1",
        "HF_HOME": str(root / "models"), "TORCHINDUCTOR_CACHE_DIR": str(root / "torch-cache"),
    }
    safe_env = {"PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "HOME", "USERPROFILE", "LOCALAPPDATA",
                "PROGRAMFILES", "PROGRAMFILES(X86)", "COMMONPROGRAMFILES", "COMSPEC", "APPDATA",
                "PYTHONIOENCODING", "PYTHONUTF8", "SYSTEMDRIVE", "PATHEXT"}
    env.update({k: v for k, v in os.environ.items() if k.upper() in safe_env})
    with ExitStack() as stack:
        previous = Path.cwd()
        stack.callback(os.chdir, previous)
        stack.enter_context(patch.dict(os.environ, env, clear=True))
        stack.enter_context(patch.object(sys, "path", [str(stage), *sys.path]))
        os.chdir(stage)
        sock = stack.enter_context(socket.socket())
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
        allowed = {("127.0.0.1", port)}
        if url.port:
            allowed.add(("127.0.0.1", url.port))
        if http_provider:
            if __package__:
                from .local_provider_fixture import FixtureServer, TEST_KEY
            else:
                from local_provider_fixture import FixtureServer, TEST_KEY
            provider = stack.enter_context(FixtureServer(delay=0.7))
            background = threading.Thread(target=provider.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
            background.start()
            stack.callback(background.join, 5)
            stack.callback(provider.shutdown)
            allowed.add(("127.0.0.1", provider.server_port))
            os.environ["DEEPSEEK_API_KEY"] = TEST_KEY
            os.environ["DEEPSEEK_BASE_URL"] = f"http://127.0.0.1:{provider.server_port}/v1"

        # Windows 对 socketpair 的标准库实现会自行占用临时回环端口，供 asyncio 唤醒事件循环。
        pair = threading.local()
        socketpair = socket.socketpair

        def local_pair(*args, **kwargs):
            pair.creating = True
            try:
                return socketpair(*args, **kwargs)
            finally:
                pair.creating = False

        stack.enter_context(patch.object(socket, "socketpair", local_pair))

        def local_connection(original):
            def guarded(client, address):
                internal = getattr(pair, "creating", False) and address[0] in ("127.0.0.1", "::1")
                if address not in allowed and not internal:
                    raise RuntimeError("External network access disabled in offline smoke test")
                return original(client, address)
            return guarded

        for method in ("connect", "connect_ex"):
            stack.enter_context(patch.object(socket.socket, method, local_connection(getattr(socket.socket, method))))
        getaddrinfo = socket.getaddrinfo

        def local_dns(host, *args, **kwargs):
            if host not in ("127.0.0.1", "localhost", "::1", None):
                raise socket.gaierror("External DNS disabled in offline smoke test")
            return getaddrinfo(host, *args, **kwargs)

        stack.enter_context(patch.object(socket, "getaddrinfo", local_dns))

        compiles(MEDIUMTEXT, "sqlite")(lambda element, compiler, **kwargs: "TEXT")
        from backend import database
        if not Path(database.__file__).resolve().is_relative_to(stage):
            raise RuntimeError("Unexpected backend module outside the temporary copy")
        database.engine.dispose()
        database.engine = create_engine(database_url)
        database.SessionLocal = sessionmaker(bind=database.engine, autoflush=False)
        stack.callback(database.engine.dispose)
        from backend.agents import base_agent
        from backend.main import app
        from backend.agents import performance_agent
        from backend.routes import _shared_state, agent_routes, client_routes, export_routes
        from backend.services import indicator_templates

        uploads = stage / "uploads"
        stack.enter_context(patch.object(_shared_state, "UPLOAD_DIR", uploads))
        stack.enter_context(patch.object(agent_routes, "UPLOAD_DIR", uploads))
        uploads.mkdir(exist_ok=True)
        paths = [uploads, client_routes.AVATARS_DIR, indicator_templates.TEMPLATES_DIR,
                 performance_agent.STATE_BACKUP_DIR, Path("backend") / export_routes.ExportService.EXPORT_DIR]
        if not all(Path(path).resolve().is_relative_to(stage) for path in paths):
            raise RuntimeError("A service storage path is outside the isolated application")
        if not http_provider:
            stack.enter_context(patch.object(base_agent, "build_configured_llm", _model_fixture()))
        server = uvicorn.Server(uvicorn.Config(app, lifespan="on", access_log=False, log_level="warning"))
        thread = threading.Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
        thread.start()
        try:
            for _ in range(400):
                if server.started or not thread.is_alive():
                    break
                time.sleep(0.05)
            if not server.started:
                raise RuntimeError("Temporary HTTP service failed to start")
            result = _run_scripts(stage, port, provider=provider if http_provider else None)
            if http_provider:
                with provider.lock:
                    calls = list(provider.calls)
                steps = {call["step"] for call in calls if call["kind"] == "workflow"}
                kinds = {call["kind"] for call in calls}
                print("Local provider:", len(calls), "calls", sorted(steps), sorted(kinds))
                # 步骤 14 在服务器本地组装，由 wf_e2e 的最终报告和步骤事件断言覆盖。
                if (not set(range(1, 14)).issubset(steps) or not {"logic", "format", "module", "refine"} <= kinds
                        or sorted(c["stream"] for c in calls if c["kind"] == "chat") != [False, True]):
                    raise AssertionError("Incomplete provider coverage or duplicated chat request")
            return result
        finally:
            server.should_exit = True
            thread.join(15)
            if thread.is_alive():
                raise RuntimeError("Temporary server did not stop")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--mysql-binary", type=Path, help="Use a fresh MySQL instance instead of SQLite")
    parser.add_argument("--http-provider", action="store_true",
                        help="Use the real SDKs against an isolated local synthetic model endpoint")
    parser.add_argument("--work-dir", type=Path, help="Parent directory for disposable test artifacts")
    args = parser.parse_args()
    binary = args.mysql_binary.resolve(strict=True) if args.mysql_binary else None
    root = Path(tempfile.mkdtemp(prefix="performance-eval-agent-replay-", dir=args.work_dir)).resolve()
    print(f"Isolated smoke artifacts: {root}")
    if binary:
        with isolated_mysql(binary, root) as database_url:
            return replay(root, database_url, http_provider=args.http_provider)
    return replay(root, f"sqlite:///{(root / 'test.sqlite').as_posix()}", http_provider=args.http_provider)


if __name__ == "__main__":
    raise SystemExit(main())
