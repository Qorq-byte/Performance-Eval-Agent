# 安装、部署与测试

[返回首页](../README.zh-CN.md) · [English](./setup.md) · [使用指南](./usage.zh-CN.md) · [迁移与回滚](./optimization/migration.md)

[数据库](#准备数据库) · [环境配置](#环境配置) · [本地启动](#本地启动) · [Docker](#docker) · [登录](#检查服务并登录) · [部署与数据保留](#部署与数据保留) · [测试](#测试)

## 环境与源码

服务默认版本号为 `1.0.0`。推荐 Python 3.13 与 MySQL 8.x。仓库 CI 使用 Python 3.13 和 Node.js 22，Dockerfile 基于 Python 3.11。网页用原生 HTML、CSS 和 JavaScript，运行时无需 Node.js 或前端构建。

```bash
git clone https://github.com/Qorq-byte/Performance-Eval-Agent.git
cd Performance-Eval-Agent
```

## 准备数据库

首次安装可用有建库权限的账号创建示例库。已有数据库请先备份，沿用原库名并阅读[迁移说明](./optimization/migration.md)。

```bash
mysql -u root -p -e "CREATE DATABASE IF NOT EXISTS ai_grade_db CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;"
```

## 环境配置

将 [`.env.example`](../.env.example) 复制为项目根目录的 `.env`，保留已有配置。请在启动前核对以下设置。

| 配置 | 用途与取值 |
| --- | --- |
| `MYSQL_HOST`, `MYSQL_PORT`, `MYSQL_USER`, `MYSQL_PASSWORD`, `MYSQL_DATABASE` | 与目标数据库一致。默认端口 `3306`，示例库名 `ai_grade_db`。使用有权初始化目标表的应用账号。 |
| `JWT_SECRET_KEY` | 必须使用独立的随机值。数据库凭据或签名密钥缺失、仍为示例值时会阻止启动。 |
| `SECRET_ENCRYPTION_KEY` | 用于加密管理端保存的供应商密钥。未配置时新密钥可能以明文保存。升级时保留原值。 |
| `DASHSCOPE_API_KEY`, `DEEPSEEK_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` | 可选择一个可用服务，或启动后在管理端配置。没有供应商凭据时可以启动服务，生成和聊天需要可用模型。 |
| `DEFAULT_MODEL`, `TEMPERATURE`, `TOP_P`, `MAX_TOKENS` | 环境默认值依次为 `deepseek-chat`、`0.7`、`0.9`、`4000`。管理端配置可覆盖默认模型，具体请求与步骤可采用独立生成预算。 |
| `HOST`, `PORT`, `DEBUG`, `ALLOWED_ORIGINS` | 默认监听 `0.0.0.0`，本地建议设置 `HOST=127.0.0.1`。默认端口 `8000`，调试关闭。允许的前端来源用逗号分隔并包含协议和端口。 |
| `ACCESS_TOKEN_EXPIRE_MINUTES`, `REFRESH_TOKEN_EXPIRE_DAYS` | 默认访问令牌有效 1440 分钟，刷新令牌有效 30 天。 |

请使用本地密码管理器生成并分开保管签名密钥和加密密钥。安装依赖后也可用 `python -m backend.services.secret_box` 生成加密密钥，避免在共享终端显示。不要提交 `.env`。管理端按展示名和实际模型标识覆盖环境列表。外部服务地址需用 HTTPS。自定义地址需单独保存凭据。`GET /api/client/ai/models` 显示已启用且有服务地址和凭据的模型。连通性测试会发起实际请求，可能产生费用。

## 本地启动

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

先检查依赖和配置。`--check-db` 额外执行只读数据库探测。确认目标环境后启动应用。

```bash
python -m backend.diagnostics
python -m backend.diagnostics --check-db
python -m backend.main
```

Windows 也可使用 `.\start_backend.ps1` 或 `.\start_backend.bat`。仅检查环境时分别加 `-Check` 或 `--check`，额外检查数据库时分别加 `-CheckDatabase` 或 `--check-db`。脚本使用项目 `.venv`，移动目录后如解释器失效，请重新创建虚拟环境。

## Docker

准备数据库和环境配置后可直接构建镜像。`MYSQL_HOST` 必须能从容器内访问，不能把宿主机数据库写成 `localhost`。可使用同一容器网络的数据库服务名，或在支持的宿主环境中使用 `host.docker.internal`。以下命令使用 Bash。

```bash
docker build -t performance-eval-agent .
docker run -d --name performance-eval-agent --env-file .env -p 127.0.0.1:8000:8000 \
  -v pea-uploads:/app/uploads -v pea-snapshots:/app/state_backups \
  -v pea-templates:/app/templates -v pea-exports:/app/backend/exports \
  -v pea-avatars:/app/frontend/avatars performance-eval-agent
```

容器使用 `appuser`，挂载目录需可写。入口脚本检查配置并有限等待 MySQL，仅显式设置 `REDIS_URL` 时等待 Redis。镜像内端口固定为 `8000`，健康检查请求 `/ready`。本轮受环境限制，Docker 构建和容器运行未实测。

## 检查服务并登录

```bash
curl -fsS http://127.0.0.1:8000/health
curl -fsS http://127.0.0.1:8000/ready
```

`/health` 返回 `status=healthy` 表示进程存活。`/ready` 在启动完成且数据库可查询时返回 `status=ready`，未就绪时返回 503。两个探针都不调用模型。

访问[登录页](http://127.0.0.1:8000/login)注册普通账号，进入[客户端](http://127.0.0.1:8000/client)。首次启动会检查管理员账号，首次登录[管理端](http://127.0.0.1:8000/admin)请从部署负责人处安全获取凭据并立即修改初始密码。API 客户端改密后须同时保存新的访问和刷新令牌。

独立入口包括 `/workflow`、`/report?session=<id>`、`/questionnaire?session=<id>&version=<version>`。本版 OpenAPI 按方法和路径统计，共 166 项 `/api/` 业务操作，另有两个健康探针，合计 168 项。在[交互文档](http://127.0.0.1:8000/docs)查看当前服务的参数，在 [API 参考](./API.md) 查看权限、错误处理和流式协议。

## 部署与数据保留

- **单实例、单 worker**。LangGraph 的 `MemorySaver`、工作流进度、审批中断、锁和 SSE 重放缓冲都驻留在同一进程。Redis 连通性检查不会改变这一点。停机前请先处理运行中、暂停和待审批的任务。重启后可查看已持久化的正文和报告，不能靠数据库或 JSON 快照续跑未完成的图。
- **反向代理**。关闭流式响应缓冲，例如为 Nginx 设置 `proxy_buffering off`，并留足 `proxy_read_timeout`。服务端发送 `X-Accel-Buffering: no`。本机通过代理访问时可设置 `NO_PROXY=127.0.0.1,localhost`。
- **升级**。启动时 `init_db()` 先建缺失的表，再执行[缺列补丁](../backend/utils/schema_patches.py)。本次新增 `questionnaire_submissions`、`ai_chat_turns`，为 `questionnaire_answers` 补三个可空字段，并兼容缺少 `must_change_password`、`token_version` 的旧用户表。已有同名对象的类型和索引需另行核对。
- **备份**。同时保存 MySQL、`state_backups/`、`uploads/`、`backend/exports/`、`templates/indicator_templates.json` 和 `frontend/avatars/`。使用持久化向量库时另存 `CHROMA_DB_PATH`。升级前参照[迁移说明](./optimization/migration.md)演练恢复。
- **清理**。每天服务器本地时间 03:00 检查失活的长时间运行任务，按默认 90 天保留期筛选符合条件的完成或失败项目和过期上传件。活动任务、文件引用及近期答卷或聊天会影响清理范围。手工清理前通过 `GET /api/admin/cleanup/preview` 预览，携带 `plan_id` 执行。返回 409 时重新预览。

## 测试

[GitHub Actions](../.github/workflows/ci.yml) 在推送至 `main`、提交 PR 或手工触发时运行。复现时请使用**一次性的干净代码副本和独立虚拟环境**，移除继承的服务凭据。副本中不要放 `.env`、业务数据库、上传件或快照。测试依赖由 [requirements-dev.txt](../requirements-dev.txt) 固定版本，省略了部分推理和向量库依赖。

在 Bash 中激活测试虚拟环境后运行以下命令。PowerShell 等价写法见[贡献指南](../CONTRIBUTING.md#开发环境)。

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

- 项目检索与聊天上下文各自用固定语料检查。[项目检索基线](../tests/rag_eval/baseline.json)中的 Recall@3 为 **0.5517**，MRR 为 **0.4828**。这些值用作回归门槛。聊天检查另跑关闭检索的对照组，详见[聊天基线](../tests/chat_eval/baseline.json)。
- [隔离回放](../tests/run_isolated_smoke.py)默认使用临时 SQLite 和进程内合成模型。`--http-provider` 通过真实 SDK 访问本机合成服务。可追加 `--mysql-binary` 和 `mysqld` 路径，由脚本另建临时 MySQL 实例。本轮在两种数据库上均验证了两种合成模型路径。外部模型受环境限制未实测，生成质量、真实费用及延迟仍需单独评估。HTTP 页面检查也无法验证浏览器中的排版、滚动与交互。
- `tests/_mutate_*.py` 会改写代码，每次只在新的隔离副本内执行一个。直接运行根目录的接口和工作流检查脚本可能向目标服务写入数据并产生费用。优先使用隔离回放。测试目录含临时账号和正文，请勿提交。

本轮方法与限制见[工作流评估](./optimization/ai-evaluation.md)和[优化记录](./optimization/README.md)，早期验证见[历史进度](../progress.md)。

## 代码导航

| 目录 | 内容 |
| --- | --- |
| [backend/agents/](../backend/agents/) | 工作流图、状态、提示词、解析与导出工具 |
| [backend/routes/](../backend/routes/)、[backend/services/](../backend/services/) | HTTP 接口、检索与证据、评分、报告、问卷、聊天和流式进度 |
| [backend/models/](../backend/models/)、[backend/middleware/](../backend/middleware/) | 数据表、鉴权、请求标识和限流 |
| [frontend/](../frontend/) | 客户端、管理端、独立页面和共享脚本 |
| [tests/](../tests/)、[docs/](./) | 自动化测试、基线、隔离执行器、接口与验证记录 |

## 后续方向

优先改善超长材料检索与覆盖度、问题和建议的对应性验证、跨进程检查点与进度共享，并补充运行指标和 CI 静态检查。
