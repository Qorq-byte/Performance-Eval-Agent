# Performance Eval Agent

[![CI](https://github.com/Qorq-byte/Performance-Eval-Agent/actions/workflows/ci.yml/badge.svg)](https://github.com/Qorq-byte/Performance-Eval-Agent/actions/workflows/ci.yml)
[![Python](https://img.shields.io/badge/Python-3.13-3776AB?logo=python&logoColor=white)](https://www.python.org/)
[![License](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

**English** · [简体中文](./README.zh-CN.md)

Create **performance reports for publicly funded projects**. Check each score against the source documents, revise the draft and export it to Word or PDF.

Built with FastAPI and LangGraph. The browser interface needs no separate build.

[Quick start](#quick-start) · [Your first evaluation](#your-first-evaluation) · [Workflow diagram](./docs/usage.md#runtime-flow) · [Documentation](#documentation)

## Quick start

Use **Python 3.13** and **MySQL 8.x** with an [empty database](./docs/setup.md#database). For an existing deployment, read the [migration guide](./docs/optimization/migration.md) before starting the service.

```bash
git clone https://github.com/Qorq-byte/Performance-Eval-Agent.git
cd Performance-Eval-Agent
python -m venv .venv
```

On macOS or Linux, use `python3` if needed and activate with `source .venv/bin/activate`. In Windows PowerShell, run `.\.venv\Scripts\Activate.ps1`.

1. Copy [`.env.example`](./.env.example) to `.env`. Set `HOST=127.0.0.1` for local use.
2. Set the `MYSQL_*` values for your database and generate a private random `JWT_SECRET_KEY`.
3. To generate reports, configure a model. The default is `deepseek-chat` with `DEEPSEEK_API_KEY`. See [other providers and settings](./docs/setup.md#configuration).

```bash
python -m pip install -r requirements.txt
python -m backend.diagnostics --check-db
python -m backend.main
```

Open [the login page](http://127.0.0.1:8000/login) and register an account. If startup fails, check [database setup and service readiness](./docs/setup.md).

## Your first evaluation

1. **Upload** a sample budget and completion report. Check that both files were read correctly.
2. **Review** the indicator hierarchy, scoring table and overall rating. Enable manual approval to pause at steps 3, 6 and 11.
3. **Verify** a score against its cited passage. A blank score stays pending. An explicit zero counts towards the total.
4. **Export** the report to Word or PDF after reviewing any flagged steps.

Use sample documents for your first run. A configured model provider may receive excerpts and charge for requests.

## Documentation

Run a single worker. In-progress evaluations cannot resume after a server restart. See [deployment and backups](./docs/setup.md#deployment-and-retention).

- [Scoring, questionnaires and chat](./docs/usage.md) · [Local setup and Docker](./docs/setup.md) · [API reference](./docs/API.md)
- [Contributing](./CONTRIBUTING.md) · [Code of conduct](./CODE_OF_CONDUCT.md) · [Security](./SECURITY.md) · [MIT license](./LICENSE)
