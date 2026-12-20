<div align="center">

# Performance Eval Agent

**From project files to a public-sector performance report you can review**

A FastAPI and LangGraph workspace for designing indicators, checking scores against source material, editing the report and exporting it as Word or PDF.

[![Python](https://img.shields.io/badge/Python-3.13-3776AB?logo=python&logoColor=white)](https://www.python.org/)
[![FastAPI](https://img.shields.io/badge/FastAPI-0.109%2B-009688?logo=fastapi&logoColor=white)](https://fastapi.tiangolo.com/)
[![LangGraph](https://img.shields.io/badge/LangGraph-0.0.20%2B-1C3C3C?logo=langchain&logoColor=white)](https://github.com/langchain-ai/langgraph)
[![MySQL](https://img.shields.io/badge/MySQL-8.0-4479A1?logo=mysql&logoColor=white)](https://www.mysql.com/)
[![Python tests](https://img.shields.io/badge/Python_tests-pytest-3776AB)](#tests)
[![JavaScript tests](https://img.shields.io/badge/JavaScript_tests-node%3Atest-339933)](#tests)
[![CI](https://github.com/Qorq-byte/Performance-Eval-Agent/actions/workflows/ci.yml/badge.svg)](https://github.com/Qorq-byte/Performance-Eval-Agent/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

[English](./README.md) · [简体中文](./README.zh-CN.md)

[Quick start](#quick-start) · [Runtime flow](#runtime-flow) · [API reference](./docs/API.md) · [Contributing](./CONTRIBUTING.md) · [Security](./SECURITY.md)

![Animated workflow showing uploads, evaluation steps, optional approvals, consistency checks and report export](docs/assets/workflow.svg)

<sub>The diagram shows initialisation and 14 evaluation steps. Optional approval points follow steps 3, 6 and 11.</sub>

</div>

## What this is

Performance Eval Agent helps public finance, audit and legislative teams evaluate projects, departments, subnational government operations, special-purpose bonds and social security funds. You can also design custom indicators. Each project keeps step outputs, citations, revisions and a report so reviewers can trace a score, fill gaps or revisit a decision.

**New users** can start with [local setup](#quick-start) and the [workflow demonstration and evaluation limits](./docs/optimization/ai-evaluation.md). Before upgrading an existing deployment, read [migration and rollback](./docs/optimization/migration.md). The [engineering review](./docs/optimization/README.md) tracks changes and verification. The linked project reports are in Chinese.

## What changed and how to upgrade

- **Review scores.** Project evidence and exports with matching names stay separate across sessions. Missing scores remain open for review. An explicit zero counts towards the total. After revising an earlier step, review the flagged sections before rebuilding the report.
- **Resume work.** Reconnect after a network interruption. Approvals, pauses and retries stay with the original project. Run one instance with one worker. Finish pending tasks before a restart. Saved content remains readable afterwards.
- **Upgrade data.** Surveys retain their versions and chat turns retain their sources. Startup creates two tables and adds missing answer fields as needed. Rehearse backup and recovery on a copy with the [migration guide](./docs/optimization/migration.md).

The [verification report](./docs/optimization/final-report.md) covers both databases, browser interactions and test limitations. The 14-step replay used synthetic documents and a local model simulator. Check evidence and scores with your chosen model before using the results.

## Runtime flow

Open the evaluation workspace in the client, create a project and upload sample files. Check the parsing result for each file, then choose a model, a review perspective, an indicator type and a report template. You can enable knowledge-base retrieval and manual approval separately.

| # | Step | Output |
|:--:|------|--------|
| 0 | Initialise | Read uploaded material and collect extraction results |
| 1 | Required documents | Checklist of what the evaluation needs |
| 2 | Core information | Extracted facts, categorised for later retrieval |
| 3 | Indicator system | Three-level indicators — ◆ optional approval |
| 4 | Score allocation | Point budget per indicator |
| 5 | Scoring criteria | What full / partial / zero credit means |
| 6 | Indicator table | The rendered evaluation table — ◆ optional approval |
| 7 | Scores & analysis | Per-indicator score + reason + citation anchor |
| 8 | Lessons learned | What worked, with supporting evidence |
| 9 | Problems & causes | Issues, root causes, evidence |
| 10 | Recommendations | Proposed actions for identified problems |
| 11 | Comprehensive conclusion | Overall rating — ◆ optional approval |
| 12 | Basic information | Project background section |
| 13 | Work profile | How the evaluation was carried out |
| 14 | Final report | Assembled document, consistency-checked |

◆ marks an additional approval node. The start request defaults to `require_approval=false`. With approval enabled, `interrupt()` waits for a decision after each marked step. Send `session_id`, `approval_step`, `approved` and optional `feedback` to `POST /api/agent/workflow/approve`. A rejection leaves the workflow at that approval point until a reviewer approves. Use the separate `pause` and `resume` endpoints for a user-requested pause.

## Core capabilities

| Task | What you can do |
| --- | --- |
| Read files | Upload text-based PDF, DOCX, XLSX, TXT, CSV, JPEG, PNG or BMP files up to 50 MiB each. Check `parse_success` before using a file. Convert old DOC and XLS files first. Run OCR on scanned PDFs before upload. Image recognition requires Tesseract with Chinese and English language data. |
| Inspect evidence | Retrieve passages from project files with source locations. Enable `use_rag` to include knowledge-base entries. Coverage records distinguish original, included and omitted characters. Summaries of long files have a separate budget. |
| Edit and review steps | Inspect completed text in `step_results`, preview AI edits, save manual changes, compare versions and roll back. Review affected steps in `review_steps` order. Adjust allocations in the indicator tree at step 3. Step 4 is read-only. |
| Compare outputs | Compare and select model candidates. Steps 9 and 10 can check for missing issues and recommendations, enabled by default in the API. Additional calls increase usage. |
| Assemble reports | Edit modules, chapter order and typography. Choose `simple` to omit the contents page, `standard` for the regular layout or `detail` to include a list of project files when available. The service checks for inconsistent totals, ratings and report text before Word and PDF export with `python-docx` and `reportlab`. |
| Collect responses | Publish a versioned questionnaire from the project indicators. Use scales, single or multiple choice and open text. Respondents may remain anonymous. Owners can view statistics and export CSV by version. |
| Ask the assistant | Select one of your projects, choose uploaded files or explicitly use no project context. Inspect citations, rename a conversation, stop generation or retry. Conversation history is scoped to the selected sources. |
| Administer the service | Manage users, models, prompt versions, knowledge entries, thresholds and notifications. Inspect usage, audit records, health and retention previews. |

## Automated checks and human review

**Structured output in steps 3, 4 and 7** goes through JSON parsing and checks on containers and usable entries. On a structural error, the system attempts at most one repair. It compares item counts and numeric scores to catch lost entries. If repair fails, reviewers can inspect the original text under `manual_review`. People still need to assess indicator design, the strength of the evidence and whether recommendations are practical.

### Scoring and evidence

The workflow retrieves project passages with BM25 and Chinese bigrams and selects evidence for each step. Knowledge-base entries can supply rules and context. A knowledge-base citation alone cannot establish a fact about the project. The input budget limits long documents. The system can summarise omitted sections in batches. `used_chars + omitted_chars = total_chars` tracks text allocation, and summaries can still miss details.

A model score must match a current indicator, fall within its allowed range and include a reason and verifiable support. Supported references include a retrieved project evidence ID (`evidence_id`), a material ID in the prompt (`material_id`), a retrieved file and line (`evidence_locator`), a mapped section number (`section_ordinal`) or an original heading (`heading`). A source line outside this step's retrieval (`material_locator`) is flagged for review.

| `disposition` status | Meaning | Counted |
| --- | --- | --- |
| `accepted` | A usable score is available for this indicator | Yes |
| `model_pending` | The model requested verification or more evidence | No |
| `anchor_weak` | A real source line outside this step's retrieved evidence | No |
| `anchor_too_coarse` | Only the file is identified | No |
| `anchor_unresolved` | The citation cannot be located | No |
| `score_invalid` | Missing, invalid or out-of-range score | No |
| `reason_missing` | Missing scoring rationale | No |
| `not_mentioned` | No score entry for this indicator | No |

Leaving a field blank and explicitly entering zero have different effects. `total_score` is the sum of the valid scores available so far. `complete` requires a valid allocation and a score for every leaf indicator. Otherwise `score_100` is `null` and the rating is pending verification. Review `no_evidence_scored` separately. It counts cases scored under a rule for missing documentation, a limitation that should be disclosed in the report.

### Projects, reports, questionnaires and chat

`GET /api/client/dashboard` distinguishes all your projects (`project_count`), completed workflows (`completed_workflows`) and projects with nonempty saved reports (`total_reports`). In `GET /api/client/reports`, `total` counts matches after filtering and `summary` covers all your projects. For workflow usage, `tokens_used=null` means the provider has yet to report usage. `estimated=true` on a streamed count marks an estimate.

- **Reports** use revisions. The manually saved database copy takes precedence. Supply the most recent `revision` when saving or reassembling. On HTTP 409, keep the draft and reconcile it with the latest version. If `draft=true`, review upstream changes first, then reassemble step 14 and export. Matching exports can be reused for up to ten minutes by default. Look for `reused=true`.
- **Questionnaires** are versioned. Opening a published form only reads that version. Generate a form or add questions explicitly. Send `questionnaire_version` and `submission_id`, reusing the same ID on retries. Signed-in submissions are associated with the account and version. Use `questionnaire_version=legacy` to inspect answers that predate versioning. Their row count cannot establish the number of respondents.
- **Chat** supports explicit context. Choose `project`, `files`, `none` or `auto` for `context_mode`. Pass `workflow_session_id` for a project and the relative `file_path` values returned by your uploads in `file_paths` for attachments. Old conversations without recorded sources start unlinked. Retry the same question with the original `request_id`. A completed turn saves the message pair and provider usage when available. Voice input depends on the browser. Search is local to the conversation, and you choose when to insert canvas notes into a prompt.

### Streaming and step navigation

Start a workflow with `POST /api/agent/workflow/start-stream`. A unique `session_id` lets you detect an accidental repeat start, which returns HTTP 409. You can inspect an earlier step while execution continues. Scrolling up pauses automatic following. The final text replaces the streamed draft.

- Workflow SSE events carry an `event` field inside the JSON `data` payload. Deduplicate by increasing `id`. Reconnect to `GET /api/agent/workflow/{session_id}/stream` with `Last-Event-ID` to replay missing events and continue receiving live deltas. The in-process buffer holds up to 400 recent frames per workflow. A snapshot may replace older frames. On `replace=true`, replace the current draft. Check `GET /api/agent/workflow/{session_id}/status` for the current state.
- Chat uses `POST /api/client/ai/chat/stream` and the SSE `event` line for `delta`, `done` and `error`. After a disconnect, inspect the conversation before sending a new question.
- Private project endpoints check authentication and ownership. Published questionnaire links allow anonymous responses. Use the `X-Request-ID` response header for support and the chat request body's `request_id` for retry deduplication.

## Quick start

The application reports version `1.0.0` by default. Use Python 3.13 and MySQL 8.x for local development. CI uses Python 3.13 and Node.js 22. The Dockerfile uses Python 3.11. The web client uses plain HTML, CSS and JavaScript, with no Node.js runtime or build step.

```bash
git clone https://github.com/Qorq-byte/Performance-Eval-Agent.git
cd Performance-Eval-Agent
```

### 1. Prepare MySQL and configuration

For a new installation, create the example database with an account allowed to create databases. For an existing installation, back up the original database, keep its name and follow the [migration guide](./docs/optimization/migration.md).

```bash
mysql -u root -p -e "CREATE DATABASE IF NOT EXISTS ai_grade_db CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;"
```

Copy [`.env.example`](./.env.example) to `.env` at the repository root for a new installation. Keep any existing configuration. Check the following settings before starting.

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

### 2. Run locally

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

### Docker alternative

After step 1, you can build the image directly. Set `MYSQL_HOST` to a database reachable from inside the container, such as a database service name on the same network or `host.docker.internal` where supported. Inside the container, `localhost` points to the container itself. The example uses Bash.

```bash
docker build -t performance-eval-agent .
docker run -d --name performance-eval-agent --env-file .env -p 127.0.0.1:8000:8000 \
  -v pea-uploads:/app/uploads -v pea-snapshots:/app/state_backups \
  -v pea-templates:/app/templates -v pea-exports:/app/backend/exports \
  -v pea-avatars:/app/frontend/avatars performance-eval-agent
```

The container runs as `appuser` and needs write access to the mounted directories. The entrypoint checks configuration and waits for MySQL with a retry limit. It checks Redis only if `REDIS_URL` is explicitly set. The image listens on port `8000` and probes `/ready`. The review environment did not support a Docker build or a running-container check.

### 3. Verify the service and sign in

```bash
curl -fsS http://127.0.0.1:8000/health
curl -fsS http://127.0.0.1:8000/ready
```

`/health` reports `status=healthy` for a live process. Once startup completes and the database responds, `/ready` reports `status=ready`. Otherwise the readiness check returns 503. Neither probe calls a model.

Register a regular account on the [login page](http://127.0.0.1:8000/login) and open the [client](http://127.0.0.1:8000/client). Startup checks for an administrator account. Obtain initial credentials privately from the deployment owner and change the password at first sign-in to the [admin panel](http://127.0.0.1:8000/admin). API clients should replace both access and refresh tokens after a password change.

Standalone pages include `/workflow`, `/report?session=<id>` and `/questionnaire?session=<id>&version=<version>`. Counting method and path pairs, this version of OpenAPI lists 166 `/api/` operations and two health probes, 168 in total. The [interactive docs](http://127.0.0.1:8000/docs) show request schemas. The [API reference](./docs/API.md) covers permissions, errors and streaming.

## Deployment and retention

- **Run one instance with one worker.** LangGraph's `MemorySaver`, workflow progress, approval interrupts, locks and the SSE replay buffer live in the same process. The Redis connectivity check does not change this. Resolve running, paused and pending approval tasks before shutdown. After a restart, saved text and reports remain readable. Database and JSON snapshots cannot resume an unfinished graph.
- **Configure the reverse proxy for streaming.** For Nginx, set `proxy_buffering off` and a generous `proxy_read_timeout`. The service sends `X-Accel-Buffering: no`. Set `NO_PROXY=127.0.0.1,localhost` for local calls if you use an HTTP proxy.
- **Check the schema on upgrade.** At startup `init_db()` creates missing tables, then applies [column patches](./backend/utils/schema_patches.py). This upgrade adds `questionnaire_submissions`, `ai_chat_turns` and three nullable columns to `questionnaire_answers`. It also adds `must_change_password` and `token_version` to older user tables if missing. Check types and indexes separately for existing objects.
- **Back up related data together.** Include MySQL, `state_backups/`, `uploads/`, `backend/exports/`, `templates/indicator_templates.json` and `frontend/avatars/`. Add `CHROMA_DB_PATH` if you use a persistent vector store. Rehearse recovery with the [migration guide](./docs/optimization/migration.md) before upgrading.
- **Review retention.** At 03:00 server time the scheduler checks for stalled workflows, then applies a default 90-day retention period to eligible completed or failed projects and old uploads. Active work, file references and recent answers or chats affect eligibility. Before manual cleanup, preview with `GET /api/admin/cleanup/preview` and submit the returned `plan_id`. Refresh the preview after HTTP 409.

## Tests

[GitHub Actions](./.github/workflows/ci.yml) runs on pushes to `main`, pull requests and manual dispatch. Reproduce the checks in a **disposable clean copy with a separate virtual environment**. Remove inherited service credentials and keep `.env`, business data, uploaded files and snapshots out of the copy. [requirements-dev.txt](./requirements-dev.txt) pins the test dependencies and omits some inference and vector database packages.

Activate the test environment, then run these commands in Bash. The [contribution guide](./CONTRIBUTING.md#开发环境) includes the PowerShell equivalent.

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

- Project retrieval and chat context checks use separate fixed datasets. The checked-in [retrieval baseline](./tests/rag_eval/baseline.json) sets regression thresholds of **0.5517** for Recall@3 and **0.4828** for MRR. The [chat check](./tests/chat_eval/baseline.json) also runs a control with retrieval disabled.
- The [isolated smoke runner](./tests/run_isolated_smoke.py) uses temporary SQLite and an in-process synthetic model by default. With `--http-provider` the actual SDK calls a synthetic service on loopback. Pass `--mysql-binary` followed by the path to `mysqld` to create a separate temporary MySQL instance. Both model paths were checked on both databases. External providers were unavailable for verification. Actual output quality, costs and latency still need separate evaluation. HTTP checks of page resources cannot verify browser layout, scrolling or interactions.
- The `tests/_mutate_*.py` scripts modify files in place. Run each one separately in a fresh disposable copy. Directly running the root API and workflow probes against a configured server can write data and incur provider charges. Prefer the isolated runner. Keep temporary accounts and generated content out of commits.

See the [workflow evaluation](./docs/optimization/ai-evaluation.md) and [engineering review](./docs/optimization/README.md) for current methods and limitations. The [earlier verification log](./progress.md) records historical runs.

## Project layout

| Directory | Contents |
| --- | --- |
| [backend/agents/](./backend/agents/) | Workflow graph, state, prompts, parsing and export tools |
| [backend/routes/](./backend/routes/), [backend/services/](./backend/services/) | HTTP APIs, retrieval, evidence checks, scoring, reports, questionnaires, chat and progress streaming |
| [backend/models/](./backend/models/), [backend/middleware/](./backend/middleware/) | Database models, authentication, request IDs and rate limiting |
| [frontend/](./frontend/) | Client, admin interface, standalone pages and shared scripts |
| [tests/](./tests/), [docs/](./docs/) | Automated checks, baselines, isolated runner, API and verification records |

## Roadmap

Priorities include better coverage of long documents, validating the links between issues and recommendations, shared checkpoints and progress across workers, operational metrics and CI linting.

## Contributing

Issues and PRs are welcome. Please read the [contribution guide](./CONTRIBUTING.md) and [code of conduct](./CODE_OF_CONDUCT.md). Report vulnerabilities privately through the [security policy](./SECURITY.md).

## License

[MIT](./LICENSE).

---

<div align="center">
<sub>If this project is useful to you, a star is appreciated.</sub>
</div>
