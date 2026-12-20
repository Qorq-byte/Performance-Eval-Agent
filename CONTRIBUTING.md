# 贡献指南

感谢你参与 Performance Eval Agent。这里说明如何复现检查、提交改动和描述验证结果。

- [行为准则](#行为准则)
- [开发环境](#开发环境)
- [分支与提交](#分支与提交)
- [可以做什么](#可以做什么)
- [改动的验收标准](#改动的验收标准)
- [提交 PR](#提交-pr)
- [报告问题](#报告问题)

## 行为准则

参与本项目即表示同意遵守[行为准则](./CODE_OF_CONDUCT.md)。讨论技术分歧时，请针对具体行为和可复现的证据。

## 开发环境

应用安装、数据库配置、启动检查与 Docker 运行说明见[中文版](./README.zh-CN.md)和[英文版](./README.md)。本地开发推荐 Python 3.13、MySQL 8.x，Dockerfile 使用 Python 3.11。网页是原生 HTML、CSS 和 JavaScript，无需构建。前端测试使用 Node.js 22。

### 复现 CI

[GitHub Actions](./.github/workflows/ci.yml) 在推送到 `main`、提交 PR 和手工触发时运行。先准备一个一次性的代码副本。测试未提交改动时，仅同步需要验证的源代码、测试和静态资源。新副本可从仓库克隆。

```bash
git clone https://github.com/Qorq-byte/Performance-Eval-Agent.git
cd Performance-Eval-Agent
```

**不要复制实际 `.env`、业务文件、备份、日志或服务凭据。** 在无继承凭据的独立终端中，为测试单独创建虚拟环境。测试使用 [requirements-dev.txt](./requirements-dev.txt)，无需常驻数据库和外部模型。以下两组选一组执行。测试结束后关闭这个终端，避免把测试端口带到应用环境。

**Linux / macOS · Bash**

```bash
python3 -m venv .venv
source .venv/bin/activate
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

**Windows · PowerShell**

```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
$env:MYSQL_HOST = '127.0.0.1'
$env:MYSQL_PORT = '1'
$env:PYTHON_DOTENV_DISABLED = '1'
$env:LANGCHAIN_TRACING_V2 = 'false'
$env:HF_HUB_OFFLINE = '1'
$env:PYTHONUTF8 = '1'
$env:PYTHONIOENCODING = 'utf-8'
python -m pip install -r requirements-dev.txt
python -m compileall -q backend
python -m pytest tests -q --ignore=tests/rag_eval
python -m tests.rag_eval.run --check
python -m tests.chat_eval.run --control --check
$cases = (Get-ChildItem -Path tests -Filter 'test_*.cjs' -File).FullName
node --test $cases
python tests/run_isolated_smoke.py --http-provider
```

`MYSQL_PORT=1` 让误用默认 MySQL 连接的用例尽早失败。Python 单测、固定语料检索、聊天上下文和前端脚本分别检查。`--control` 额外运行关闭检索的聊天对照组。检索阈值见[项目基线](./tests/rag_eval/baseline.json)与[聊天基线](./tests/chat_eval/baseline.json)。

### 集成测试边界

- [隔离执行器](./tests/run_isolated_smoke.py)另建代码、数据和临时账号，默认使用 SQLite 和进程内合成模型。`--http-provider` 让真实 SDK 请求回环地址上的合成服务。可追加 `--mysql-binary` 和 `mysqld` 可执行文件路径以启动独立临时实例。执行器会打印产物目录，`--work-dir` 可指定其父目录。临时账号、正文和日志留在本机。
- 合成模型可验证请求、事件、结果落库、计分和用量传递。模型判断是否准确、实际费用与速度需要单独评估。详见[工作流与生成质量评估](./docs/optimization/ai-evaluation.md)。涉及网页操作时，按仓库约定使用 gstack `/browse`，记录视口、操作和结果。静态 DOM、Node 脚本和 HTTP 资源检查无法验证真实浏览器的排版或滚动。
- `tests/_mutate_*.py` 会改写源文件。每个脚本单独使用一份全新的代码副本，核对未变异基线、捕获结果及还原情况。请勿在开发中的工作树上执行。
- 根目录的 `test_all_apis.py`、`frontend_e2e_check.py`、`wf_e2e.py` 等脚本会请求配置的服务，部分会修改数据或调用计费模型。优先使用隔离执行器。直接联调前必须确认目标是获准使用的独立测试环境，采用合成材料和测试账号，并核对费用范围。

## 分支与提交

从 `main` 切出主题分支。可使用以下命名。

| 前缀 | 用途 | 示例 |
| --- | --- | --- |
| `feat/` | 新功能 | `feat/section-anchor` |
| `fix/` | 缺陷修复 | `fix/repair-shrink` |
| `test/` | 只改测试 | `test/mutation-step7` |
| `docs/` | 只改文档 | `docs/readme-refresh` |
| `chore/` | 构建、依赖、脚本 | `chore/gitignore` |

提交信息遵循 [Conventional Commits](https://www.conventionalcommits.org/)。正文说明改动原因，格式化、重命名和功能变更分开提交。

```text
fix(scoring): 弱定位条目保留复核状态

只有原文行号时，无法确认这行是否进入当前步骤的证据。
将这类条目单独标记，复核前排除在已确认得分之外。
```

## 可以做什么

- 用固定样本提高项目检索和聊天上下文的召回率，记录误命中和长文覆盖度。
- 改善结构化结果校验、拒绝丢项的修复结果，保留人工复核所需的原文。
- 补充问题与建议的对应性验证、耗时和成本归因、跨进程进度与检查点恢复测试。
- 完善中文和英文示例、界面可访问性及故障排查。当前优先级和验证范围见[优化记录](./docs/optimization/README.md)。

## 改动的验收标准

### 1. 不削弱断言

修复缺陷时先用合成数据复现，再验证修复。不要为通过测试而放宽断言、跳过用例、降低阈值或删除边界场景。如原断言错误，说明原因并补上能识别同类回归的断言。

### 2. 向后兼容

- 保留已有接口路径、字段和 SSE 语义。新增字段须兼容缺字段的旧状态。同步更新 [API 参考](./docs/API.md)，可用 `python -m pytest -q tests/test_api_reference.py` 检查文档与路由。
- 工作流 SSE 在 JSON 数据中标记事件，聊天 SSE 使用 `event` 行。检查断线重连、重复请求、取消和失败，验证跨账号隔离以及已保存内容的恢复。当前仅支持单实例单 worker，进程内的审批中断和流式缓冲不能跨重启恢复。
- 修改数据库时按[迁移说明](./docs/optimization/migration.md)同步模型、建表及缺列补丁。分别验证空库、含合成历史数据的旧库和重复启动。保留无版本问卷答案与未关联项目的旧聊天，说明备份、回滚和数据保留影响。

### 3. 用数字说话

对同一输入给出改动前后的结果、运行命令、版本和条件。评分变更要说明缺分、显式零分、无效引用对汇总和等级的影响。检索变更应报告 Recall@3、MRR 等指标和失败样本。分开记录本地测试、托管 CI、实际浏览器、合成模型和外部服务的结果。受环境限制的项目请明列原因与剩余风险。

## 提交 PR

1. 每个 PR 聚焦一个主题，说明问题、改动、验证方式和剩余风险。
2. 附上相关测试和 CI 结果，注明尚未执行或失败的项目及原因。
3. 同步中英文说明与受影响的接口文档。界面改动附脱敏截图，判定逻辑改动附同一输入的前后对比。
4. 核查提交范围，排除真实材料、个人信息、密钥、访问令牌、数据库、日志、快照和测试产物。

## 报告问题

普通缺陷或功能建议通过 [Issues](https://github.com/Qorq-byte/Performance-Eval-Agent/issues) 提交。请附环境、最小合成示例、复现步骤、预期和实际现象。需要定位请求时可提供脱敏的 `X-Request-ID`。安全问题按[安全策略](./SECURITY.md)私下报告。

有关模型结果的疑问，请先参阅[程序校验与人工复核](./docs/usage.zh-CN.md#程序校验与人工复核)或 [Automated checks and human review](./docs/usage.md#automated-checks-and-human-review)。
