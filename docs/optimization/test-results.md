# 验证记录

## 基线 5d07e4c

在 Git 导出副本使用项目 Python 3.13.6，禁用 dotenv，单测 MYSQL_PORT=1，Node 24.16.0。浏览器只用 gstack /browse。测试用户、资料和目录均为隔离夹具。没有调用真实大模型。

| 命令或路径 | 结果与范围 |
|---|---|
| python -m pip check | 无依赖冲突 |
| python -m compileall -q backend | 首次沙箱原子改名 WinError 650，导出副本在普通文件系统通过 |
| python -m pytest tests -q --ignore=tests/rag_eval | 沙箱长临时路径等导致 5 失败、1044 通过。干净副本正常文件系统 1049 通过、1746 警告、174.98s。警告包括 UTC 旧接口等 |
| node --test tests/test_*.cjs | 118 通过，0 失败，0 跳过 |
| python -m tests.rag_eval.run --check | 7 文档、271 块、29 样本。Recall@1 0.414、@3/@5 0.552、MRR 0.483、精确率 0.253、引用逐字率 1.000，与基线一致 |
| python -m tests.chat_eval.run --check | 40/40，平均 716.5 字、最大 834 字，仅测上下文 |
| python tests/run_isolated_smoke.py --mysql-binary ... | 临时 MySQL。test_all_apis 退出 0，frontend_e2e_check、wf_e2e、wf_mutation_check、sse_stream_probe 各退出 1。外链 JS、评分样本、格式校验、探针无记录，末尾 NoResultFound。回放替换了模型步骤，不能证明真实生成 |
| 定向复现 | 甲.txt 预算金额一百万与乙.txt 预算金额二百万顺序检索，乙返回甲。空计分表读取树内 95 分。普通档 0.21/0.34 和 tight 都成 0.7/0.9。A→B→A 同名实际 Word/PDF 末次命中缓存读到 B |
| gstack 页面 | 本机 18092，隔离 MySQL 和真实 lifespan。登录两种角色、切工作台、绩效、报告、问卷、设置、对话及独立页。浏览器见 Tailwind CDN 警告、表单 autocomplete 提示和资源 404。登录后客户端一次加载 179ms，单次样本，无趋势含义 |
| 布局 | 1920×1080、1536×864、1440×900、1366×768、1280×720、1024×768、768×1024、390×844、375×812。另测 1366×768 在 125%/150% 的等效 CSS 视口 1093×614 和 911×512。记录主文档宽高及溢出。后台手机宽度 598px。动态过渡需等稳定后复测 |

原始历史回复与真实备份相关的 verify_coverage_live、直接连接浏览器的两个 _probe_* 工具和会直接改源码的 _mutate_* 不在本地原目录运行。用户要求只用 gstack，因此直接 CDP 脚本的浏览器路径以 /browse 实测替代。

## 最终结果

2026-12-20。测试服务使用本机回环地址、合成项目、隔离账号和新建的临时数据库。未读取开发库或真实模型密钥。原虚拟环境依赖保持原样，后段使用临时 Python 3.13.9 加载现有包，Node 24.16.0。沙箱阻止临时文件改名和子进程时，改在经过许可的隔离副本运行。源目录的 .env、已上传资料、历史状态文件和现有服务未参与回放。

| 验证 | 命令或方法 | 结果 |
|---|---|---|
| 编译 | `python -m compileall -q backend tests` | 通过 |
| Python 全集 | `python -m pytest -q --tb=short tests`，本轮另附仅统计路径模板和状态码的本地观察插件 | 两次均为 1,455 通过，178.23 s 和 159.20 s，最后两次没有警告摘要 |
| JavaScript | `node --test tests/test_*.cjs` | 264 通过、0 失败、0 跳过。真实浏览器操作另列 |
| 契约和接口 | 从 Starlette 路由发送的 http.response.start 取方法、模板、状态码，与浏览器回环请求及 OpenAPI 比对 | [166 个业务方法](api-matrix.md)均有 2xx。临时单测 143，SQLite 回放 80，MySQL 回放 80，浏览器 74，类别重叠。117 个另有错误码样本。认证层提前拒绝的请求可能不进入路由统计。响应码不代表所有分支都正确 |
| 隔离 HTTP | `python tests/run_isolated_smoke.py --http-provider`，同命令追加 `--mysql-binary "<mysqld 路径>"` | 双库各 50/50 API、62/62 工作流、156/156 前端资源与 HTTP 契约、17/17 写操作，断流后均 completed。每组本机供应商 32 次调用。另见[四种组合](ai-evaluation.md) |
| 真实浏览器 | [八条流程与网络记录](browser-acceptance.md) | 8 条隔离流程复测完成。另测独立页、对比、用量、项目名转义和弱网。原生页面缩放及物理设备未覆盖 |
| 评分与报告 | 合成首稿在人工修改前核对 | 14 步，8 项样本事实，指标层数分布 4/10/20、每层 100 分、34 个不同 ID，20 条标准、评分与可定位证据，按台账复算与汇总均为 99 分。正文 8 章顺序一致。此分数属于测试样本 |
| 检索与上下文 | `python -m tests.rag_eval.run --check`、`python -m tests.chat_eval.run --control --check` | 检索 18/29，Recall@1 0.414，@3/@5 0.621，MRR 0.506，精确率 0.276，逐字率 1.000。聊天 40/40，对照 13/40，平均 723.5 字、最大 841 字 |
| 数据 | [临时 MySQL 旧表、部分补丁及清理演练](migration.md)、SQLite 幂等升级、并发、故障和跨用户用例 | 新旧数据可共存，合成旧答卷和旧聊天均可回读。测试不包含实际业务数据量和生产锁等待 |
| 导出 | Word 和 PDF 解析、同名串档、单步、跨页与特殊字符 | 两种格式均可读，12 项排版专项通过。没有使用 Office 桌面打印预览 |
| 工程 | CI 定义、依赖清单、启动诊断、Bash 入口语法、变异与 Git 检查 | 变异脚本只在可丢弃副本运行，b7_enablement、report_json、report_routes、secret_storage、workflow_deps 均报告无漏检。GitHub 托管运行和完整 Docker 运行仍待验证 |

### 运行中发现与处理

1. 初轮 pytest 1,266 通过、16 失败。迭代后 1,389 通过、3 失败。逐项定位契约旧桩、问卷未发布探测和静态页面契约，保留真实加载及渲染转义断言。随后 1,424 通过、3,033 条警告，统一数据库 UTC 默认函数、SQLite 只查列名、改用 pypdf，未屏蔽警告。
2. 抽取辅助生成后，两项模型桩仍替换原模块函数，代码却缓存了导入时的引用，导致测试访问禁用端口。恢复按模块解析，154 项复测通过。管理员头像测试在一处深层临时路径失败，缩短临时目录后通过，另用浏览器上传 PNG 并刷新核对。
3. 页面联调发现首次问卷探测、用量类型、对话刷新、步骤切换、续跑首段、评分保留、报告排版和父指标等问题。[问题清单](issue-list.md)按编号给出证据。不把验收工具中断、截断报告或模拟回复算作真实模型成功。
4. `bash -n docker-entrypoint.sh` 通过。Docker 服务 29.6.2 可达，本机无缓存基础镜像，`docker build --check --progress=plain -f Dockerfile .` 获取 python:3.11-slim 元数据时连接 Docker Hub 超时。无法据此确认镜像依赖、OCR、卷权限或运行时健康检查实际生效。未向任何外部系统发布。

正式复跑请使用[中文 README](../../README.zh-CN.md)的独立测试目录和环境设置，按需设置较短的临时路径，尤其在 Windows 上。不要从开发库目录直接运行会写库的旧脚本。详细测量见[性能对照](performance-comparison.md)。

### 交付前抽查

末次定向复跑覆盖 API 参考、管理端、模型生成、兼容对话与导出等，共 142 项通过，用时 34.88 秒。这些用例与全集重叠。另核对 `test_engineering_regressions.py::test_real_graph_start_pause_retry_and_resume`，第 3 步拒绝后状态仍等待该步审批，再批准后可完成第 14 步，且第 3 步只执行一次。测试使用真实图和替代步骤函数。
