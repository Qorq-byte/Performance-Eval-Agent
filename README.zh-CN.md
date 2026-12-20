# Performance Eval Agent

[![CI](https://github.com/Qorq-byte/Performance-Eval-Agent/actions/workflows/ci.yml/badge.svg)](https://github.com/Qorq-byte/Performance-Eval-Agent/actions/workflows/ci.yml)
[![Python](https://img.shields.io/badge/Python-3.13-3776AB?logo=python&logoColor=white)](https://www.python.org/)
[![License](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

[English](./README.md) · **简体中文**

用项目资料生成**财政绩效评价报告**。逐项核对得分与原文依据，修订报告后导出 Word 或 PDF。

基于 FastAPI 和 LangGraph，网页端无需单独构建。

[快速开始](#快速开始) · [完成第一次评价](#完成第一次评价) · [界面预览](#界面预览) · [流程图](./docs/usage.zh-CN.md#运行流程) · [文档与参与](#文档与参与)

## 快速开始

推荐使用 **Python 3.13** 和 **MySQL 8.x**。首次试用请准备一个[空数据库](./docs/setup.zh-CN.md#准备数据库)。已有部署请在启动前阅读[迁移与回滚指南](./docs/optimization/migration.md)。

```bash
git clone https://github.com/Qorq-byte/Performance-Eval-Agent.git
cd Performance-Eval-Agent
python -m venv .venv
```

macOS 或 Linux 可用 `python3` 创建虚拟环境，再运行 `source .venv/bin/activate` 激活。Windows PowerShell 使用 `.\.venv\Scripts\Activate.ps1`。

1. 将 [`.env.example`](./.env.example) 复制为 `.env`。本地试用时设置 `HOST=127.0.0.1`。
2. 按数据库连接信息填写 `MYSQL_*` 各项，为 `JWT_SECRET_KEY` 生成独立的随机密钥。
3. 生成报告需要可用模型。默认模型为 `deepseek-chat`，对应 `DEEPSEEK_API_KEY`。其他选项见[模型与环境配置](./docs/setup.zh-CN.md#环境配置)。

```bash
python -m pip install -r requirements.txt
python -m backend.diagnostics --check-db
python -m backend.main
```

打开[登录页](http://127.0.0.1:8000/login)注册账号。如果启动失败，请按[部署说明](./docs/setup.zh-CN.md)检查数据库和服务状态。

## 完成第一次评价

1. **上传资料**　新建绩效评价项目，上传一份示例预算表和验收报告，检查两份文件的解析结果。
2. **审核指标**　启用人工确认，可在第 3、6、11 步分别检查指标体系、指标表和综合结论。
3. **核对得分**　打开评分引用，对照原文核实给分理由。留空的分数仍待核实，明确填写的 0 分参与汇总。
4. **导出报告**　修订正文，复核受影响的步骤，重新组装后导出 Word 或 PDF。

首次试用建议使用模拟资料。模型服务商可能收到项目原文片段，并按调用计费。

## 界面预览

以虚构的市政道路工程为例，展示第 14 步组装完成的报告。截图中的项目资料和模型回复均为模拟内容。

![14 步评价全部完成，右侧显示报告正文、一致性检查结果和 Word、PDF 导出入口](./docs/assets/screenshots/workflow.png)

<details>
<summary>项目配置与资料上传</summary>

![评价配置页显示已解析的项目资料、模型选择和人工确认选项](./docs/assets/screenshots/setup.png)

</details>

<details>
<summary>指标体系与人工审批</summary>

![第 3 步列出三级指标及分值，评审员可以退回修改或确认通过](./docs/assets/screenshots/approval.png)

</details>

<details>
<summary>报告编辑与实时预览</summary>

![左侧编辑报告正文，右侧实时预览章节标题和建设任务表格](./docs/assets/screenshots/editor.png)

</details>

<details>
<summary>移动端项目问答</summary>

<img src="./docs/assets/screenshots/mobile-chat.png" width="310" alt="手机端项目问答展示资金来源、支出进度和参考资料入口">

</details>

## 文档与参与

请使用单个 worker。服务重启后无法续跑未完成的评价，详见[部署与备份](./docs/setup.zh-CN.md#部署与数据保留)。

- [评分、问卷与项目问答](./docs/usage.zh-CN.md) · [本地安装与 Docker](./docs/setup.zh-CN.md) · [API 参考](./docs/API.md)
- [贡献指南](./CONTRIBUTING.md) · [行为准则](./CODE_OF_CONDUCT.md) · [安全策略](./SECURITY.md) · [MIT 许可证](./LICENSE)
