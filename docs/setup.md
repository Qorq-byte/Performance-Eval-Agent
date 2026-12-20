# Installation, deployment and testing

[Project home](../README.md) · [简体中文](./setup.zh-CN.md) · [Workflow guide](./usage.md) · [Migration and rollback](./optimization/migration.md)

[MySQL](#database) · [Configuration](#configuration) · [Local setup](#run-locally) · [Docker](#docker) · [Sign in](#verify-the-service-and-sign-in) · [Deployment](#deployment-and-retention) · [Tests](#tests)

## Prerequisites and source code

The application reports version `1.0.0` by default. Use Python 3.13 and MySQL 8.x for local development. CI uses Python 3.13 and Node.js 22. The Dockerfile uses Python 3.11. The web client uses plain HTML, CSS and JavaScript, with no Node.js runtime or build step.

```bash
git clone https://github.com/Qorq-byte/Performance-Eval-Agent.git
cd Performance-Eval-Agent
```

## Database

For a new installation, create the example database with an account allowed to create databases. For an existing installation, back up the original database, keep its name and follow the [migration guide](./optimization/migration.md).

```bash
mysql -u root -p -e "CREATE DATABASE IF NOT EXISTS ai_grade_db CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;"
```

## Configuration

Copy [`.env.example`](../.env.example) to `.env` at the repository root for a new installation. Keep any existing configuration. Check the following settings before starting.

| Setting | Purpose and expected values |
| --- | --- |
| `MYSQL_HOST`, `MYSQL_PORT`, `MYSQL_USER`, `MYSQL_PASSWORD`, `MYSQL_DATABASE` | Match the target database. The default port is `3306` and the example database is `ai_grade_db`. Use an application account allowed to initialise its tables. |
| `JWT_SECRET_KEY` | Use a private random value. Missing or placeholder database credentials or signing keys block startup. |
| `SECRET_ENCRYPTION_KEY` | Encrypts provider keys saved in the admin panel. New keys can be stored in plaintext if omitted. Preserve the original value across upgrades. |
| `DASHSCOPE_API_KEY`, `DEEPSEEK_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` | Configure a provider here or through the admin panel after startup. Provider keys are optional at startup. Generation and chat require an available model. |
| `DEFAULT_MODEL`, `TEMPERATURE`, `TOP_P`, `MAX_TOKENS` | Environment defaults are `deepseek-chat`, `0.7`, `0.9` and `4000`. An admin-selected model may take precedence. Requests and steps can supply their own generation settings. |
| `HOST`, `PORT`, `DEBUG`, `ALLOWED_ORIGINS` | The default bind address is `0.0.0.0`. For local use set `HOST=127.0.0.1`. The default port is `8000` and debug mode is off. Specify allowed origins as a comma-separated list with scheme and port. |
| `ACCESS_TOKEN_EXPIRE_MINUTES`, `REFRESH_TOKEN_EXPIRE_DAYS` | Defaults are 1440 minutes for access tokens and 30 days for refresh tokens. |

Generate separate signing and encryption keys in a local password manager. Once dependencies are installed, `python -m backend.services.secret_box` can also generate the encryption key in a private terminal. Keep `.env` out of version control. The admin catalog can override environment entries by display name or model ID. External endpoints require HTTPS. Save separate credentials for custom endpoints. `GET /api/client/ai/models` lists enabled models with an endpoint and credentials. A provider connectivity test makes a real request and may incur charges.

## Run locally

**Windows PowerShell**

```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install -r requirements.txt
```

**Linux / macOS**

```bash
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt
```

Check dependencies and configuration first. The `--check-db` option adds a read-only database probe. Start the service once you have verified the target environment.

```bash
python -m backend.diagnostics
python -m backend.diagnostics --check-db
python -m backend.main
```

On Windows, `.\start_backend.ps1` and `.\start_backend.bat` use the project `.venv`. For diagnostics only, pass `-Check` or `--check` respectively. To include database connectivity, use `-CheckDatabase` or `--check-db`. Recreate the virtual environment if moving the project breaks its interpreter path.

## Docker

After preparing MySQL and the environment file, you can build the image directly. Set `MYSQL_HOST` to a database reachable from inside the container, such as a database service name on the same network or `host.docker.internal` where supported. Inside the container, `localhost` points to the container itself. The example uses Bash.

```bash
docker build -t performance-eval-agent .
docker run -d --name performance-eval-agent --env-file .env -p 127.0.0.1:8000:8000 \
  -v pea-uploads:/app/uploads -v pea-snapshots:/app/state_backups \
  -v pea-templates:/app/templates -v pea-exports:/app/backend/exports \
  -v pea-avatars:/app/frontend/avatars performance-eval-agent
```

The container runs as `appuser` and needs write access to the mounted directories. The entrypoint checks configuration and waits for MySQL with a retry limit. It checks Redis only if `REDIS_URL` is explicitly set. The image listens on port `8000` and probes `/ready`. The review environment did not support a Docker build or a running-container check.

## Verify the service and sign in

```bash
curl -fsS http://127.0.0.1:8000/health
curl -fsS http://127.0.0.1:8000/ready
```

`/health` reports `status=healthy` for a live process. Once startup completes and the database responds, `/ready` reports `status=ready`. Otherwise the readiness check returns 503. Neither probe calls a model.

Register a regular account on the [login page](http://127.0.0.1:8000/login) and open the [client](http://127.0.0.1:8000/client). Startup checks for an administrator account. Obtain initial credentials privately from the deployment owner and change the password at first sign-in to the [admin panel](http://127.0.0.1:8000/admin). API clients should replace both access and refresh tokens after a password change.

Standalone pages include `/workflow`, `/report?session=<id>` and `/questionnaire?session=<id>&version=<version>`. Counting method and path pairs, this version of OpenAPI lists 166 `/api/` operations and two health probes, 168 in total. The [interactive docs](http://127.0.0.1:8000/docs) show request schemas. The [API reference](./API.md) covers permissions, errors and streaming.

## Deployment and retention

- **Run one instance with one worker.** LangGraph's `MemorySaver`, workflow progress, approval interrupts, locks and the SSE replay buffer live in the same process. The Redis connectivity check does not change this. Resolve running, paused and pending approval tasks before shutdown. After a restart, saved text and reports remain readable. Database and JSON snapshots cannot resume an unfinished graph.
- **Configure the reverse proxy for streaming.** For Nginx, set `proxy_buffering off` and a generous `proxy_read_timeout`. The service sends `X-Accel-Buffering: no`. Set `NO_PROXY=127.0.0.1,localhost` for local calls if you use an HTTP proxy.
- **Check the schema on upgrade.** At startup `init_db()` creates missing tables, then applies [column patches](../backend/utils/schema_patches.py). This upgrade adds `questionnaire_submissions`, `ai_chat_turns` and three nullable columns to `questionnaire_answers`. It also adds `must_change_password` and `token_version` to older user tables if missing. Check types and indexes separately for existing objects.
- **Back up related data together.** Include MySQL, `state_backups/`, `uploads/`, `backend/exports/`, `templates/indicator_templates.json` and `frontend/avatars/`. Add `CHROMA_DB_PATH` if you use a persistent vector store. Rehearse recovery with the [migration guide](./optimization/migration.md) before upgrading.
- **Review retention.** At 03:00 server time the scheduler checks for stalled workflows, then applies a default 90-day retention period to eligible completed or failed projects and old uploads. Active work, file references and recent answers or chats affect eligibility. Before manual cleanup, preview with `GET /api/admin/cleanup/preview` and submit the returned `plan_id`. Refresh the preview after HTTP 409.

## Tests

[GitHub Actions](../.github/workflows/ci.yml) runs on pushes to `main`, pull requests and manual dispatch. Reproduce the checks in a **disposable clean copy with a separate virtual environment**. Remove inherited service credentials and keep `.env`, business data, uploaded files and snapshots out of the copy. [requirements-dev.txt](../requirements-dev.txt) pins the test dependencies and omits some inference and vector database packages.

Activate the test environment, then run these commands in Bash. The [contribution guide](../CONTRIBUTING.md#开发环境) includes the PowerShell equivalent.

```bash
export MYSQL_HOST=127.0.0.1 MYSQL_PORT=1 PYTHON_DOTENV_DISABLED=1
export LANGCHAIN_TRACING_V2=false HF_HUB_OFFLINE=1 PYTHONUTF8=1 PYTHONIOENCODING=utf-8
python -m pip install -r requirements-dev.txt
python -m compileall -q backend
python -m pytest tests -q --ignore=tests/rag_eval
python -m tests.rag_eval.run --check
python -m tests.chat_eval.run --control --check
node --test tests/test_*.cjs
python tests/run_isolated_smoke.py --http-provider
```

- Project retrieval and chat context checks use separate fixed datasets. The checked-in [retrieval baseline](../tests/rag_eval/baseline.json) sets regression thresholds of **0.5517** for Recall@3 and **0.4828** for MRR. The [chat check](../tests/chat_eval/baseline.json) also runs a control with retrieval disabled.
- The [isolated smoke runner](../tests/run_isolated_smoke.py) uses temporary SQLite and an in-process synthetic model by default. With `--http-provider` the actual SDK calls a synthetic service on loopback. Pass `--mysql-binary` followed by the path to `mysqld` to create a separate temporary MySQL instance. Both model paths were checked on both databases. External providers were unavailable for verification. Actual output quality, costs and latency still need separate evaluation. HTTP checks of page resources cannot verify browser layout, scrolling or interactions.
- The `tests/_mutate_*.py` scripts modify files in place. Run each one separately in a fresh disposable copy. Directly running the root API and workflow probes against a configured server can write data and incur provider charges. Prefer the isolated runner. Keep temporary accounts and generated content out of commits.

See the [workflow evaluation](./optimization/ai-evaluation.md) and [engineering review](./optimization/README.md) for current methods and limitations. The [earlier verification log](../progress.md) records historical runs.

## Project layout

| Directory | Contents |
| --- | --- |
| [backend/agents/](../backend/agents/) | Workflow graph, state, prompts, parsing and export tools |
| [backend/routes/](../backend/routes/), [backend/services/](../backend/services/) | HTTP APIs, retrieval, evidence checks, scoring, reports, questionnaires, chat and progress streaming |
| [backend/models/](../backend/models/), [backend/middleware/](../backend/middleware/) | Database models, authentication, request IDs and rate limiting |
| [frontend/](../frontend/) | Client, admin interface, standalone pages and shared scripts |
| [tests/](../tests/), [docs/](./) | Automated checks, baselines, isolated runner, API and verification records |

## Roadmap

Priorities include better coverage of long documents, validating the links between issues and recommendations, shared checkpoints and progress across workers, operational metrics and CI linting.
