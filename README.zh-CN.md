<div align="center">

# Performance Eval Agent

**从项目资料到可复核的财政绩效评价报告**

基于 FastAPI 和 LangGraph 的评价工作台。上传资料、设计指标、核对逐项得分并编辑报告，最终导出 Word 或 PDF。

[![Python](https://img.shields.io/badge/Python-3.13-3776AB?logo=python&logoColor=white)](https://www.python.org/)
[![FastAPI](https://img.shields.io/badge/FastAPI-0.109%2B-009688?logo=fastapi&logoColor=white)](https://fastapi.tiangolo.com/)
[![LangGraph](https://img.shields.io/badge/LangGraph-0.0.20%2B-1C3C3C?logo=langchain&logoColor=white)](https://github.com/langchain-ai/langgraph)
[![MySQL](https://img.shields.io/badge/MySQL-8.0-4479A1?logo=mysql&logoColor=white)](https://www.mysql.com/)
[![Python tests](https://img.shields.io/badge/Python_tests-pytest-3776AB)](#测试)
[![JavaScript tests](https://img.shields.io/badge/JavaScript_tests-node%3Atest-339933)](#测试)
[![CI](https://github.com/Qorq-byte/Performance-Eval-Agent/actions/workflows/ci.yml/badge.svg)](https://github.com/Qorq-byte/Performance-Eval-Agent/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

[English](./README.md) · [简体中文](./README.zh-CN.md)

[快速开始](#快速开始) · [运行流程](#运行流程) · [API 参考](./docs/API.md) · [贡献指南](./CONTRIBUTING.md) · [安全策略](./SECURITY.md)

![运行流程动画，展示资料上传、评价步骤、可选人工确认、一致性检查与报告导出](docs/assets/workflow.zh-CN.svg)

<sub>图中 15 个业务阶段包括初始化和 14 个评价步骤。第 3、6、11 步后可暂停，等待人工确认。</sub>

</div>

## 这是什么

Performance Eval Agent 面向财政、审计、人大等绩效评价场景，支持项目支出、部门整体、下级政府运行、专项债、社保基金和自定义指标体系。每个项目保留步骤正文、引用、修改记录与报告，便于评价人员核对依据、补齐缺项或重做部分工作。

**第一次使用**可先看[本地启动](#快速开始)和[工作流演示与验证范围](./docs/optimization/ai-evaluation.md)。已有部署升级前请先读[数据库迁移与回滚](./docs/optimization/migration.md)。本轮审查范围、实施状态和验证证据见[优化记录](./docs/optimization/README.md)。

## 本次更新与升级要点

- **核对评分**　项目证据和同名导出按会话隔离。未填分保留待核状态，明确填写的 0 分参与汇总。修订上游步骤后，按页面提示复核受影响的章节，再组装终稿。
- **恢复工作**　断线后可重新连接，审批、暂停和重试沿用原项目。当前按单实例、单 worker 运行。重启前先处理未完成任务，重启后可查看已保存内容。
- **升级数据**　问卷按版本保存，聊天记录保留来源。启动会检查并补齐两张表和已有答卷表的缺失字段。请先按[迁移指南](./docs/optimization/migration.md)在副本中演练备份与恢复。

[本轮验收报告](./docs/optimization/final-report.md)列出了双库回放、浏览器操作及测试边界。14 步回放使用合成材料和本机模拟模型。正式使用前请用目标模型核对证据与评分。

## 运行流程

在客户端选择「绩效评价」，新建项目并上传测试资料。先检查每个文件的解析结果，再选择模型、评价视角、指标类型和报告模板。可按需勾选「使用知识库」或「第 3、6、11 步人工确认」。

| # | 步骤 | 产出 |
|:--:|------|------|
| 0 | 初始化 | 解析已上传的资料，记录可读内容和解析问题 |
| 1 | 整理所需资料清单 | 本次评价需要哪些材料 |
| 2 | 提取核心信息 | 抽取事实并按类别归类，供后续按需取用 |
| 3 | 构建三级指标体系 | 三级指标树 ◆ 可选人工确认 |
| 4 | 生成各指标分值 | 每个指标的分值预算 |
| 5 | 生成评分标准 | 什么情况给满分 / 部分分 / 零分 |
| 6 | 生成评价指标体系表 | 可展示的指标表 ◆ 可选人工确认 |
| 7 | 指标得分及分析 | 逐指标的得分、理由及证据 |
| 8 | 总结主要经验做法 | 有证据支撑的做法 |
| 9 | 分析存在问题及原因 | 问题、成因、证据 |
| 10 | 提出改进建议 | 针对问题提出改进措施 |
| 11 | 综合评价分析及结论 | 总体等级 ◆ 可选人工确认 |
| 12 | 生成基本情况 | 项目背景章节 |
| 13 | 生成评价工作简介 | 评价是怎么做的 |
| 14 | 组装最终报告 | 成稿，并过步骤间一致性检查 |

◆ 表示图中额外的审批节点。启动参数 `require_approval` 默认是 `false`，开启后每到相应步骤，服务端用 `interrupt()` 等待决定。向 `POST /api/agent/workflow/approve` 提交 `session_id`、`approval_step`、`approved` 和可选 `feedback`。退回后仍停在当前审批点，确认通过才继续。主动暂停使用独立的 `pause`、`resume` 接口。

## 核心特性

| 场景 | 使用方式 |
| --- | --- |
| 材料解析 | 支持有文字层的 PDF、DOCX、XLSX、TXT、CSV、JPEG、PNG、BMP，每个文件上限 50 MiB。上传后先核对 `parse_success`。旧 DOC、XLS 请转换后上传。扫描 PDF 需先识别文字。图片识别需安装 Tesseract 及中英文语言包。 |
| 检索与覆盖度 | 项目材料按可定位片段检索。`use_rag` 控制是否额外检索知识库。长文按预算分配正文与摘要，覆盖度声明区分原文、已用和省略的字符数。 |
| 步骤编辑与复核 | 在 `step_results` 中查看已完成正文。先预览 AI 改稿再采用，支持人工修订、版本对比和回滚。修改上游内容后按 `review_steps` 的顺序复核。分值分配通过第 3 步的指标树调整。第 4 步不支持直接改稿。 |
| 对比与复评 | 可比较并采用多个模型给出的候选。第 9、10 步可检查问题和建议的遗漏，接口默认启用。额外模型调用会增加用量。 |
| 报告 | 可调整模块、章节顺序及排版。`simple` 省略目录，`standard` 为标准版，`detail` 可附项目资料清单。程序核对分值、等级与正文的一致性。Word 和 PDF 分别由 `python-docx` 与 `reportlab` 生成。 |
| 问卷 | 从现有指标显式生成，按版本发布，支持量表、单选、多选和开放题。可匿名填写，管理者按版本查看统计、导出 CSV。 |
| AI 助手 | 可关联本人历史项目、上传件或明确选择不关联资料。查看消息引用、切换对话、改名、停止生成或重试。切换来源时隔离相关历史。 |
| 管理端 | 管理用户、模型、提示词版本、知识库、阈值和通知，查看用量、审计、健康状态和数据清理预览。 |

## 程序校验与人工复核

**步骤 3、4、7 的结构化输出**会经过 JSON 解析、容器与条目校验。若形状不合格，系统最多尝试修复一次。修复时会比较条目数和可计分数值数，拒绝丢项的结果。仍无法通过时保留原文并标为 `manual_review`。这能暴露结构问题，指标设计、证据是否足以支持结论、整改建议是否可行仍需人工判断。

### 评分与证据

系统使用 BM25 和中文二元组检索项目片段，按步骤组织证据。知识库可补充规则或背景，单独的知识库引用不能证明本项目的事实。长文有输入预算，省略内容可分批摘要。`used_chars + omitted_chars = total_chars` 反映材料分配，摘要仍可能漏掉细节。

模型给出的分数要对应当前指标，有合法分值、评分理由和可核验依据。可用依据包括当前检索的项目证据编号（`evidence_id`）、已下发的项目材料编号（`material_id`）、命中证据的文件名和行号（`evidence_locator`）、可还原的小节序号（`section_ordinal`）或原文标题（`heading`）。只定位到本步未检索的原文行时（`material_locator`），留给人工复核。

| `disposition` 状态 | 含义 | 计分 |
| --- | --- | --- |
| `accepted` | 该指标当前有可用分值 | 是 |
| `model_pending` | 模型给出待核实或资料不足 | 否 |
| `anchor_weak` | 能定位原文行，但该行未进入本步证据 | 否 |
| `anchor_too_coarse` | 只引用到文件名 | 否 |
| `anchor_unresolved` | 引用无法定位 | 否 |
| `score_invalid` | 分值缺失、非法或越界 | 否 |
| `reason_missing` | 缺少评分理由 | 否 |
| `not_mentioned` | 该指标尚无对应评分条目 | 否 |

人工补分时，留空与明确给 0 分含义不同。汇总中的 `total_score` 是已有有效分值之和。只有分值分配有效且所有末级指标均有分数，`complete` 才为 `true`。否则 `score_100` 为 `null`，等级显示「待核实」。台账还会单列 `no_evidence_scored`，提示复核基于缺少佐证而按规则赋分的条目，在报告中说明局限。

### 项目、报告、问卷与聊天

`GET /api/client/dashboard` 分开统计本人的全部项目（`project_count`）、已完成工作流（`completed_workflows`）和已保存非空报告的项目（`total_reports`）。`GET /api/client/reports` 的 `total` 是筛选后的条数，`summary` 汇总本人全部项目。工作流状态中的 `tokens_used=null` 表示尚未拿到用量数据，流式事件中的 `estimated=true` 表示估算值。

- **报告**按版本保存。读取时数据库的人工保存稿优先。保存或重新组装时带上最近的 `revision`。若返回 409，请保留草稿，读取最新版后核对。组装结果中的 `draft=true` 表示仍有上游步骤待复核。复核完成后重新组装第 14 步，再导出。相同目标、正文、格式和排版的导出文件默认可在 10 分钟内复用，命中时返回 `reused=true`。
- **问卷**按版本发布。打开已有问卷只读取已发布版本。生成、增补题目需主动确认。提交使用 `questionnaire_version` 和 `submission_id`，网络重试沿用原标识。登录用户按账号和版本识别提交。升级前无版本答案通过 `questionnaire_version=legacy` 单独查阅，答案行数无法推算提交人数。
- **聊天**支持显式选择上下文。`context_mode` 支持 `project`、`files`、`none` 和 `auto`。选择项目时传 `workflow_session_id`，附件用 `file_paths` 传本人上传返回的相对 `file_path`。旧对话没有来源记录时默认不绑定项目。相同提问重试沿用原 `request_id`。生成成功后保存完整问答对及服务商返回的用量。语音输入取决于浏览器支持，查找仅作用于当前会话，画布草稿需主动插入问题。

### 实时推送与步骤查看

`POST /api/agent/workflow/start-stream` 创建工作流。使用唯一 `session_id` 可识别重复启动，重复登记返回 409。前端把正在执行和正在查看的步骤分开，向上滚动可暂停跟随，最终正文替换流式草稿。

- 工作流 SSE 的 `data` 是 JSON，`event` 字段标识事件。按递增的 `id` 去重。断线后向 `GET /api/agent/workflow/{session_id}/stream` 发送 `Last-Event-ID`，重放后继续接收在线增量。进程内最多保留每个工作流最近 400 帧。超出窗口时可能补发快照，`replace=true` 表示替换当前草稿。也可以通过 `GET /api/agent/workflow/{session_id}/status` 读取状态。
- 聊天流 `POST /api/client/ai/chat/stream` 使用 SSE 的 `event` 行，分别处理 `delta`、`done`、`error`。断线时先检查对话历史，避免重复提问。
- 私有项目接口校验登录和归属。已发布问卷的填写链接允许匿名访问。HTTP 请求的 `X-Request-ID` 用于排查故障，与聊天正文中的幂等标识用途不同。

## 快速开始

服务默认版本号为 `1.0.0`。推荐 Python 3.13 与 MySQL 8.x。仓库 CI 使用 Python 3.13 和 Node.js 22，Dockerfile 基于 Python 3.11。网页用原生 HTML、CSS 和 JavaScript，运行时无需 Node.js 或前端构建。

```bash
git clone https://github.com/Qorq-byte/Performance-Eval-Agent.git
cd Performance-Eval-Agent
```

### 1. 准备数据库和配置

首次安装可用有建库权限的账号创建示例库。已有数据库请先备份，沿用原库名并阅读[迁移说明](./docs/optimization/migration.md)。

```bash
mysql -u root -p -e "CREATE DATABASE IF NOT EXISTS ai_grade_db CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;"
```

将 [`.env.example`](./.env.example) 复制为项目根目录的 `.env`，保留已有配置。请在启动前核对以下设置。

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

### 2. 本地启动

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

### 另选 Docker 启动

完成第 1 步后可直接构建镜像。`MYSQL_HOST` 必须能从容器内访问，不能把宿主机数据库写成 `localhost`。可使用同一容器网络的数据库服务名，或在支持的宿主环境中使用 `host.docker.internal`。以下命令使用 Bash。

```bash
docker build -t performance-eval-agent .
docker run -d --name performance-eval-agent --env-file .env -p 127.0.0.1:8000:8000 \
  -v pea-uploads:/app/uploads -v pea-snapshots:/app/state_backups \
  -v pea-templates:/app/templates -v pea-exports:/app/backend/exports \
  -v pea-avatars:/app/frontend/avatars performance-eval-agent
```

容器使用 `appuser`，挂载目录需可写。入口脚本检查配置并有限等待 MySQL，仅显式设置 `REDIS_URL` 时等待 Redis。镜像内端口固定为 `8000`，健康检查请求 `/ready`。本轮受环境限制，Docker 构建和容器运行未实测。

### 3. 检查服务并登录

```bash
curl -fsS http://127.0.0.1:8000/health
curl -fsS http://127.0.0.1:8000/ready
```

`/health` 返回 `status=healthy` 表示进程存活。`/ready` 在启动完成且数据库可查询时返回 `status=ready`，未就绪时返回 503。两个探针都不调用模型。

访问[登录页](http://127.0.0.1:8000/login)注册普通账号，进入[客户端](http://127.0.0.1:8000/client)。首次启动会检查管理员账号，首次登录[管理端](http://127.0.0.1:8000/admin)请从部署负责人处安全获取凭据并立即修改初始密码。API 客户端改密后须同时保存新的访问和刷新令牌。

独立入口包括 `/workflow`、`/report?session=<id>`、`/questionnaire?session=<id>&version=<version>`。本版 OpenAPI 按方法和路径统计，共 166 项 `/api/` 业务操作，另有两个健康探针，合计 168 项。在[交互文档](http://127.0.0.1:8000/docs)查看当前服务的参数，在 [API 参考](./docs/API.md) 查看权限、错误处理和流式协议。

## 部署与数据保留

- **单实例、单 worker**。LangGraph 的 `MemorySaver`、工作流进度、审批中断、锁和 SSE 重放缓冲都驻留在同一进程。Redis 连通性检查不会改变这一点。停机前请先处理运行中、暂停和待审批的任务。重启后可查看已持久化的正文和报告，不能靠数据库或 JSON 快照续跑未完成的图。
- **反向代理**。关闭流式响应缓冲，例如为 Nginx 设置 `proxy_buffering off`，并留足 `proxy_read_timeout`。服务端发送 `X-Accel-Buffering: no`。本机通过代理访问时可设置 `NO_PROXY=127.0.0.1,localhost`。
- **升级**。启动时 `init_db()` 先建缺失的表，再执行[缺列补丁](./backend/utils/schema_patches.py)。本次新增 `questionnaire_submissions`、`ai_chat_turns`，为 `questionnaire_answers` 补三个可空字段，并兼容缺少 `must_change_password`、`token_version` 的旧用户表。已有同名对象的类型和索引需另行核对。
- **备份**。同时保存 MySQL、`state_backups/`、`uploads/`、`backend/exports/`、`templates/indicator_templates.json` 和 `frontend/avatars/`。使用持久化向量库时另存 `CHROMA_DB_PATH`。升级前参照[迁移说明](./docs/optimization/migration.md)演练恢复。
- **清理**。每天服务器本地时间 03:00 检查失活的长时间运行任务，按默认 90 天保留期筛选符合条件的完成或失败项目和过期上传件。活动任务、文件引用及近期答卷或聊天会影响清理范围。手工清理前通过 `GET /api/admin/cleanup/preview` 预览，携带 `plan_id` 执行。返回 409 时重新预览。

## 测试

[GitHub Actions](./.github/workflows/ci.yml) 在推送至 `main`、提交 PR 或手工触发时运行。复现时请使用**一次性的干净代码副本和独立虚拟环境**，移除继承的服务凭据。副本中不要放 `.env`、业务数据库、上传件或快照。测试依赖由 [requirements-dev.txt](./requirements-dev.txt) 固定版本，省略了部分推理和向量库依赖。

在 Bash 中激活测试虚拟环境后运行以下命令。PowerShell 等价写法见[贡献指南](./CONTRIBUTING.md#开发环境)。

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

- 项目检索与聊天上下文各自用固定语料检查。[项目检索基线](./tests/rag_eval/baseline.json)中的 Recall@3 为 **0.5517**，MRR 为 **0.4828**。这些值用作回归门槛。聊天检查另跑关闭检索的对照组，详见[聊天基线](./tests/chat_eval/baseline.json)。
- [隔离回放](./tests/run_isolated_smoke.py)默认使用临时 SQLite 和进程内合成模型。`--http-provider` 通过真实 SDK 访问本机合成服务。可追加 `--mysql-binary` 和 `mysqld` 路径，由脚本另建临时 MySQL 实例。本轮在两种数据库上均验证了两种合成模型路径。外部模型受环境限制未实测，生成质量、真实费用及延迟仍需单独评估。HTTP 页面检查也无法验证浏览器中的排版、滚动与交互。
- `tests/_mutate_*.py` 会改写代码，每次只在新的隔离副本内执行一个。直接运行根目录的接口和工作流检查脚本可能向目标服务写入数据并产生费用。优先使用隔离回放。测试目录含临时账号和正文，请勿提交。

本轮方法与限制见[工作流评估](./docs/optimization/ai-evaluation.md)和[优化记录](./docs/optimization/README.md)，早期验证见[历史进度](./progress.md)。

## 代码导航

| 目录 | 内容 |
| --- | --- |
| [backend/agents/](./backend/agents/) | 工作流图、状态、提示词、解析与导出工具 |
| [backend/routes/](./backend/routes/)、[backend/services/](./backend/services/) | HTTP 接口、检索与证据、评分、报告、问卷、聊天和流式进度 |
| [backend/models/](./backend/models/)、[backend/middleware/](./backend/middleware/) | 数据表、鉴权、请求标识和限流 |
| [frontend/](./frontend/) | 客户端、管理端、独立页面和共享脚本 |
| [tests/](./tests/)、[docs/](./docs/) | 自动化测试、基线、隔离执行器、接口与验证记录 |

## 后续方向

优先改善超长材料检索与覆盖度、问题和建议的对应性验证、跨进程检查点与进度共享，并补充运行指标和 CI 静态检查。

## 参与贡献

欢迎提 Issue 与 PR。请先读[贡献指南](./CONTRIBUTING.md)和[行为准则](./CODE_OF_CONDUCT.md)。安全漏洞请按[安全策略](./SECURITY.md)私下报告。

## 许可证

本项目采用 [MIT License](./LICENSE)。

---

<div align="center">
<sub>如果这个项目对你有帮助，欢迎点一个 ⭐</sub>
</div>
