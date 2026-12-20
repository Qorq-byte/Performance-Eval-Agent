# 项目审查与优化前基线

基线取自 2026-12-19 本地 main 的 5d07e4cab10632bd722c317cbfb29e0467e99e05。origin 为 https://github.com/Qorq-byte/Performance-Eval-Agent ，初始工作区干净，未切分支。仅取 Git 导出的 268 个文件。没有读取实际配置值、上传件、历史状态、数据库备份、令牌或个人文档。历史批次 24、25、28、31–35、40、49、52–56 及管理端 14 批等记录只作线索，例如外链 JS 已迁移，旧验收脚本的内联假设不再成立。

## 范围与入口

| 区域 | 跟踪文件 | 文本行数 | 结论 |
|---|---:|---:|---|
| 根目录 | 30 | 11974 | 启动、环境模板、容器、迁移、离线与在线探针、贡献和历史记录 |
| backend | 66 | 23293 | 801 个 Python 函数，12 个长度超过 100 行。含一份 GB18030 知识文本，不能据此推断已入库 |
| frontend | 19 | 10183 | 7 HTML、6 页面脚本、6 共享脚本，CSS 位于页面内 |
| tests | 143 | 25206 | 包含单测、离线评估、探针、变异工具、隔离 HTTP 回放 |
| docs 与 .github | 10 | 1941 | API、图示、历史审查与 CI |

按 Python AST、JS 语法树、HTML 控件、OpenAPI 和人工抽查交叉核对。初始可定位 201 个静态交互控件及多处动态片段，含管理端 data-page 和事件委托。详见[控件索引](controls.md)。初始 168 个应用方法含 7 个页面及 /health，另有 FastAPI 内建 4 个路由和 /static 挂载。160 个业务方法分为 agent 65、admin 61、client 26、auth 8。脚本提取 151 个带 API 字面量的调用，归一化后 129 个业务方法可直接定位入口。其余包括旧会话接口、管理扩展及程序接口。共享请求和变量转发还需按照实际函数查阅。[完整矩阵](api-matrix.md)随实现更新，仅建立映射不判通过。

## 模块和数据流

```mermaid
flowchart TD
  UI["首页与登录 · /client · /workflow · /report · /questionnaire · /admin"] --> JS["页面 app.js 与 shared 请求、UI、状态、工作流控制器"]
  JS -->|JSON / multipart / SSE / 下载| API["FastAPI main · 请求 ID · CORS · JWT · 角色与归属"]
  API --> A["auth / client / admin"]
  API --> W["agent / scoring / report / questionnaire / export"]
  W --> G["PerformanceAgent · StateGraph · 3/6/11 审核"]
  G --> P["文件解析 · 原文与分类 · BM25 · 提示词 · 模型调用"]
  P --> V["结构校验 · 证据与得分 · 章节一致性"]
  V --> G
  G --> B["内存检查点 · 进度和帧 · JSON 快照"]
  B --> W
  W --> D[("MySQL · 工作流、报告、答卷、用量")]
  A --> D
  D --> P
  W --> X["Word / PDF · 按用户下载目录"]
```

- 路由入口为 backend.main 的 lifespan。启动配置检查、create_all、旧表补丁、默认管理员和 14 份基础模板，再启动每日清理。关闭时取消并等待清理任务。初始数据库初始化异常被捕获，/health 仍正常，不能用作依赖就绪信号。
- 用户与管理端用 users、token_version、模型配置、PromptTemplate、PromptVersion、KnowledgeBase、审计及通知。工作流以 WorkflowSession.session_id 和 owner 为主，Project / ProjectFile / Report 还保留旧路径。会话内存、磁盘投影和 ORM 的写入时机不同。答卷以 session_id 指向问卷，题目版本位于备份。基线没有答卷批次和版本列。
- /client 使用 shared/api、store、ui 和 workflow-controller。独立工作流另用 workflow-steps，独立报告、问卷、登录和管理各有脚本。客户端既有 50ms 合并和每步缓存应保留。首次流由 POST 开始，GET stream 做回放，GET status 可在 after_step 后取全文。基线实际两页都没有完整利用重连控制器。
- 初始化后的步骤 1–13 经 PromptManager、系统及用户消息、项目资料证据和可选知识库进入模型。基线主检索为中文二元组 BM25 加多查询融合，知识库来自 SQL，ContentIndexer 默认 use_semantic=False。安装 Chroma、FAISS、Redis、Celery 不意味着主流程启用这些服务。第 14 步程序组装，无需为组装再付模型费用。

## 工作流逐步核对

各节点位于 backend/agents/performance_agent.py 的 _node_init 或 _node_stepN。生成步骤由 _execute_step 读取对应编号模板及 _build_human_vars，选择单模型或多模型。步骤结果通过 _record_step_result 写入 step_results、进度总线和快照，界面以 SSE 或状态详情显示。审批后重用 MemorySaver 检查点。基线步骤 3 需要 JSON，4 不接受直接文本编辑，7 区分打分及正文，14 另走保存报告接口。人工改动按 STEP_DEPENDENTS 标记复核。历史会话读取 JSON 投影，备份不含全部材料、线程执行栈和完整检查点。

| 步骤 | 主要输入与输出 | 验证或风险 |
|---|---|---|
| 0 | 本人上传路径 → raw_text、all_raw_texts、行数及控制参数 | 部分格式无解析器，空文档和同名来源 |
| 1 | 文件清单和原文摘录 → cost_list | 区分缺失、已提供及资料覆盖限制 |
| 2 | 资料清单、原文 → effective_data、分类、内容索引 | 人工改文后下游仍可能读旧分类 |
| 3 | 分类、指标类型、检索证据 → indicator_system | 唯一 ID、层级、结构校验、标准纯度、审批 |
| 4 | 树、材料摘要 → indicator_scores、score_validation | 父子和、100 分、分配规则，数字字符串及空项 |
| 5 | 已分配树、摘要 → scoring_standards.raw | 逐叶覆盖，原模板未把标准传给 6、7 |
| 6 | 树和摘要 → evaluation_table | 表格行、问卷来源及审批 |
| 7 | 指标、评价表、分类材料、项目证据 → indicator_score_map、台账、正文 | 证据定位、弱定位、未核实、0 分、避免 JSON 入报告 |
| 8 | 7、有效信息 → experience_summary | 经验只能依据材料 |
| 9 | 7、扣分点、分类 → problems_analysis | 既有补全与人工问题的上下文、台账留存 |
| 10 | 9、摘要 → suggestions | 问题对应、责任与验收、复评 |
| 11 | 7–10 与程序汇总 → score_summary、comprehensive_evaluation | 缺分不出等级、阈值、审批 |
| 12 | 预算内的项目原文 → basic_info | 项目时间、金额、来源 |
| 13 | 名称、类型及证据 → work_introduction | 输入项目类型及实际流程依据 |
| 14 | 6–13 → 八章报告、目录、证据索引、consistency | 顺序、人工稿、重组、导出与复核冲突 |

## 环境与限制

- 本地 .venv/Scripts/python.exe 为 3.13.6，有效。默认 python 属其他应用，为 3.11.15，py 启动器没有登记解释器。pip check 未报冲突。Node 24.16.0。CI 为 Ubuntu、Python 3.13、Node 22、requirements-dev.txt。Docker CLI 29.6.2，Dockerfile 使用 Python 3.11、非 root、中文 OCR，入口脚本可选等待 Redis。
- 初始 netstat 未见 8000 或 3306 监听。用 Git 导出副本禁用 dotenv 与外部追踪，MySQL Community 9.7.0 以 --no-defaults 独立数据目录及随机本地端口运行，隔离服务 127.0.0.1:18092。未操作原有服务。SSE、测试和计时分开记录。
- 基线测试与页面在[验证记录](test-results.md)，准确性问题在[问题清单](issue-list.md)。数据库及第三方模型的真实生产行为、线上 CI、专业审稿均不能从本轮本地结果直接推断。

## 交付前第二轮扫描

2026-12-20 对基线文件及本轮新增的源代码、测试和配置再次清点。表中源文件含注释、空行和测试夹具。单独列出的规则文件和优化记录不进入应用测试副本。

| 部分 | 文件数 | 文本行数 | 核对结果 |
|---|---:|---:|---|
| 根目录既有文件 | 30 | 11,626 | Windows 启动、HTTP 探针、README、依赖、入口、镜像等。另有新增 .gitattributes 1 个文件，规定入口脚本 LF |
| backend | 79 | 24,541 | Python AST 1,020 个函数，跨度超过 100 行的 6 个，基线 12 个。抽取运行时、事件、模型配置、记账、评分、问卷、聊天、报告章节和模板服务 |
| frontend | 39 | 15,182 | 7 个页面。脚本按实际加载顺序解析，静态 283 个控件及 214 个含交互元素的动态片段见[控件清单](controls.md)，表单、链接、对话框也计入 |
| tests | 176 | 33,873 | 单测、端到端、质量夹具与变异锚点。原有危险实库探针不在开发目录运行 |
| 原 docs 与 CI | 10 | 2,110 | 当前 API、UI 契约和流水线核对。历史审查原件保留 |

将 OpenAPI 和处理器按业务域、方法及模板路径匹配，修正同名函数跨域误配。应用注册 180 个路由对象，包含框架文档和静态挂载。OpenAPI 有 159 条路径，业务操作从 160 项增至 166 项。另有 7 个页面和 2 个探针。新增操作及访问规则见[接口参考](../API.md)。脚本层识别 144 个业务操作，剩余 22 个保留如下。

- 认证 5 个，含管理员建号和检查、旧 me、人员清单与状态切换。管理页面走管理域，普通用户走客户端资料接口。
- Agent 9 个，含旧对话、模型目录、状态及会话统计与关闭，同步启动、模板详情、候选详情和单步审校。页面使用流式启动、列表或状态投影及统一审校入口。
- 客户端 3 个，含非流式问答、显式创建会话和语音接口。页面通过流式发送建立会话，语音输入依赖浏览器能力。
- 管理端 5 个，含批量按标题撤回、默认提示词、两个细粒度修改接口及管理端用户删除，现有界面优先停用账号。外部使用量未知，未删除这些接口。

第二轮沿步骤、请求、写库和回读重排风险。补完 25 个缺正向响应的接口，其中发现旧对话、组件状态、视角分析以及知识库父指标问题。另从实物回读修复导出排版。48 条问题逐一对照，见[关闭证据](issue-list.md)。页面复查还补充质量与视角面板、窄屏步骤定位、分隔全文和步骤下载、管理端原生表单。

### 仍需维护的边界

- 同一进程维护生成线程、暂停与审批检查点、SSE 重放、旧 Agent 对话实例和部分互斥锁。重启可以读持久化资料，不能续接所有运行中的模型请求。多实例之前需先实施持久化检查点、跨进程任务调度及幂等事件交付。
- PerformanceAgent 和管理页脚本仍较大。下一轮可沿节点、配置和管理页面拆分，先固定旧会话、模板与字段契约。数据库补丁覆盖本轮已知结构，不能代替生产副本迁移演练。
- 当前工作站原 3.13.6 解释器路径在执行中失效。最终验证使用临时 3.13.9 解释器加载项目已安装的依赖，不改写用户原虚拟环境。生产环境需依照当前依赖文件重新建环境并验证。
