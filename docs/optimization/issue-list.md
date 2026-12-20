# 问题清单

按编号计数。位置为基线文件及函数或行号，后端省略 backend/，页面省略 frontend/。每行记录现象、影响、样本或复现步骤、原因、预期、方案和验收。风险及工作量依次列出。实测指隔离复现，源码指代码确认，风险指已定位条件但未在基线触发，建议指体验或工程改进。基线阶段均为待处理。复测依据见[测试结果](test-results.md)。

| 编号 | 优先级 | 分类 | 模块、现象及影响 | 复现与根因位置 | 预期、方案及验收 | 风险/量 | 状态 |
|---|---|---|---|---|---|---|---|
| RAG-001 | P0 | 实测 | 等长项目混用原文，影响评分与引用 | workflow_evidence.retrieve_step_evidence 顺序检索甲乙等长预算，缓存键仅 ID 和长度 | 按内容、来源、会话隔离索引，并发、等长和知识更新只命中本次原文 | 中/中 | [x] 隔离复测通过 |
| SCORE-001 | P0 | 实测 | 评分台账为空仍取树中 95 分，可能误判等级 | score_validator.actual_indicator_score 对不存在的键回退树内实际分 | 新评分只认有据或人工台账，缺项为待核，零分不丢，树内旧值可审阅 | 高/中 | [x] 隔离复测通过 |
| EXP-001 | P0 | 实测 | 同名 Word/PDF 缓存指向其他会话正文 | export_routes._export_with_cache 和 export_service 导出 A→B→A，缓存按会话、文件只按名称 | 版本和样式独立路径，原子发布，重读 A 两种格式均只含 A，命中复用 | 中/中 | [x] 定向复测通过 |
| DATA-001 | P0 | 源码 | 定时或手动清理可能误删其他数据，预览不符 | cleanup_service.cleanup_expired_files 全表按时间删除并先删文件，admin_routes:2134 执行无范围限制 | 预览和执行共用限定计划，只删确认归属的过期终态关联项，提交失败保留文件，拒绝非法天数 | 高/大 | [x] 隔离复测通过 |
| DATA-002 | P0 | 源码 | 自建模板对其他账号可见，损坏文件被覆盖 | agent_routes._load_templates、save_as_template 共享 JSON 未记 owner，捕获后写默认 | 公共内置、自建私有、无主旧模板保留管理员处理，A/B 列表、详情、导入一致，损坏保留 | 中/中 | [x] 定向复测通过 |
| WF-001 | P0 | 风险 | 终止任务后线程可把失败重新写成成功 | admin_routes.admin_fail_workflow 与 agent_routes._launch_workflow 在慢模型未返回时分别写状态 | 协作取消和终态保护，原线程释放后不再生成后续步骤或复活，活动期禁止删除 | 高/大 | [x] 隔离复测通过 |
| FE-001 | P0 | 源码 | 部分手动评分把未输入项改为 0 | workflow/app.js:876–977 空值转零，scoring_routes.get_indicators_for_scoring 未给旧分 | 预填已有值，只交修改，空白保留，0 有效，AI 操作不重置表单 | 高/中 | [x] 隔离复测通过 |
| FE-002 | P0 | 源码 | 独立编辑器可能用截断摘要覆盖全文 | report/app.js:68–119 加载失败或正文少于 50 字拼预览 | 正文权威，短文原样保留，读取失败禁保存，脏稿先保存再导出 | 高/中 | [x] 隔离复测通过 |
| SCORE-002 | P1 | 源码 | 步骤 11 与汇总接口对树深、分配与阈值判定不同 | scoring_routes:401、performance_agent._compute_score_summary 以父子不符、75–80 分复现 | 统一计算和阈值来源，审核父子和及总分，缺项不评级，API 与报告一致 | 高/大 | [x] 隔离复测通过 |
| SCORE-003 | P1 | 源码 | 改树、改分或人工改文后派生项与报告仍显示旧结论 | agent_routes._apply_step_edit、scoring_routes.save_indicator_scores 仅加复核号 | 更新派生字段或明确失效，复核链和导出提示能区分人工稿，回滚有可查版本 | 高/大 | [x] 隔离复测通过 |
| RAG-002 | P1 | 源码 | 上传名去前缀后找不到上下文，长行可突破预算 | workflow_evidence._expand_context 使用展示名，构造同名和超长行 | 按源序号查原文，限制扩展，验证上下文可追踪且长文不膨胀 | 中/中 | [x] 隔离复测通过 |
| RAG-003 | P1 | 风险 | 引用编号前缀、通用知识和长行定位可能误判 | evidence_anchor._ID_PATTERN、material 子串匹配，测试 P1-1-1 与 P1-1-10 | 保留历史材料引用，项目证据精确匹配，知识不能证明事实，长行号可识别 | 高/中 | [x] 隔离复测通过 |
| AI-001 | P1 | 实测 | 普通档 0.21/0.34 变为 0.7/0.9，tight 失效 | performance_agent.__init__ 用两个枚举作身份判断 | 归一档位、校验范围，普通保留自定义，严谨/发散按明示参数，图中检查调用 | 中/小 | [x] 隔离复测通过 |
| AI-002 | P1 | 源码 | 多模型实际可只有默认候选，系统消息及用量丢失 | WorkflowRequest、_ensure_system_config、multi_model_compare.compare 未传候选 | 明确有序模型列表，两候选均收到系统消息并记录用量，可查看及采用 | 中/大 | [x] 隔离复测通过 |
| AI-003 | P1 | 源码 | 修订标准与人工问题无法影响后续步骤 | performance_agent._build_human_vars、default_prompts 5→6/7 及 9 缺变量 | 固定样本核验修订标准、扣分、人审问题、资料边界及项目类型传递 | 中/中 | [x] 隔离复测通过 |
| AI-004 | P1 | 源码 | 永久错误仍重发，部分流重复，费用归属错误 | _execute_step 和 _invoke_once 多层兜底，_record_usage 记主模型 | 统一重试入口，永久错误不重发，部分流不重复，统计实际模型及用量 | 中/中 | [x] 隔离复测通过 |
| AI-005 | P1 | 源码 | 后台改系统提示无效，Markdown 表格可触发拆分异常 | prompt_manager.load_from_database 和 get_human_prompt 过滤系统模板且分隔判断不同 | 明确全步骤与层级作用域，生效版本可追踪，编辑、重置、表格和风格测试 | 中/中 | [x] 隔离复测通过 |
| AI-006 | P1 | 源码 | 管理模型配置、聊天和实际调用不一致 | admin_routes.models、client_routes._get_openai_client、llm_helper 各自选模型 | 统一配置及启用态，默认、凭据、测试和备用链按实际供应商解析，特殊设置不作为普通模型 | 高/大 | [x] 隔离联调与专项复测通过 |
| FILE-001 | P1 | 源码 | 旧格式、空文档、Word 表格可能无内容仍生成 | file_processor.process_file 与 _node_init 忽略失败，上传未等待完成 | 显示解析结果、支持表格，旧格式明确转换提示，有材料但全失败阻止生成，上传期锁定 | 中/中 | [x] 隔离复测通过 |
| WF-002 | P1 | 源码 | 同步启动失败报成功、暂停记失败，部分字段跨节点消失 | agent_routes.start_workflow 与 performance_state 漏 __interrupt__、尝试及复评字段 | 两种启动都正确暂停失败，真实图比对状态与磁盘，历史无新增字段可读 | 中/中 | [x] 隔离复测通过 |
| WF-003 | P1 | 风险 | 断开期间完成丢终态，重试审批仍展示旧状态 | agent_routes:932–1194 活动进度已移除，重连只看内存，先增量后开始 | 有序游标、快照终态、心跳与续流，重连不重新启动，历史无法续跑时明示 | 高/大 | [x] 隔离复测通过 |
| WF-004 | P1 | 源码 | 两页重连、切步和跟随不同，审批后无法重新开始 | workflow-controller.js、client/app.js:1048–1194、workflow/app.js:189–450 | 两入口共享重连和隔离，重复迟到不覆盖，滚动按步骤，上翻可读，终态可新建 | 高/大 | [x] 隔离复测通过 |
| WF-005 | P1 | 风险 | 异步优化、历史与回滚可能写入切换后的会话 | client/app.js:913–1005 采用时读取全局 ID，旧版本回滚无保护 | 锁定会话、步骤和版本，迟到响应丢弃，冲突 409，历史含时间 | 高/中 | [x] 隔离联调与专项复测通过 |
| REPORT-001 | P1 | 源码 | 手工报告在 DB、磁盘、聊天、14 步间不同步，重组混入评分 JSON | report_routes._save_report、assemble_final_report 使用两套来源 | 单一权威版本，编辑刷新、重启和重组一致，空文与人工稿受保护 | 高/大 | [x] 隔离联调与专项复测通过 |
| EXP-002 | P1 | 源码 | 独立页仅显示文件名，已存样式不读，重启单步 404 | export_routes:205–415、workflow/app.js:628、report/app.js:254 | 下载真实文件，使用确认样式和最新正文，重启后单步可用，非成功不提示成功 | 中/大 | [x] 隔离复测通过 |
| FE-003 | P1 | 源码 | 固定分值、图表、校验结果及空编辑器误导评价 | client/app.js:457–590、665、839–878 伪计算、空处理器、未声明 wfStep | 读取后端真实审核数据，缺失显示待核，评分、风格、模块和顺序可实际保存 | 高/大 | [x] 隔离复测通过 |
| FE-004 | P1 | 源码 | 仪表盘统计错位、报告没有查看入口、最近与状态错误 | client/app.js:1233、1301、1339，client_routes.dashboard 混合两种表 | 固定多状态样本核对统计、近期、筛选、打开与编辑，列表及时刷新 | 中/中 | [x] 隔离联调与专项复测通过 |
| Q-001 | P1 | 源码 | 旧答卷混用版本，重复发布或提交，未有指标也可显示 | questionnaire_routes:78–121、201–291、345，答卷缺版本与幂等标识 | 历史兼容，指定版本精确，批次去重，列表读取已发布优先，统计与导出可复核 | 高/大 | [x] 隔离联调与专项复测通过 |
| Q-002 | P1 | 源码 | 客户端按题数判已交，忽略题型和版本，独立页加载失败混表 | client/app.js:1444–1644、questionnaire/app.js:21–43、workflow/app.js:365 | 按实际题型、必答和版本提交，原问卷只读打开，返回、刷新、统计状态正确 | 中/大 | [x] 隔离联调与专项复测通过 |
| CHAT-001 | P1 | 源码 | 流失败自动二次 POST，旧会话与上下文互相覆盖 | client/app.js:1686–1784、client_routes:477–653 首条消息先入库、仅取最近快照 | 绑定会话来源，显式无上下文，切换和取消隔离，失败不自行重发，历史排序稳定 | 高/大 | [x] 隔离联调与专项复测通过 |
| CHAT-002 | P2 | 源码 | 附件仅提示，搜索、思考、画布只加前缀，重命名未接入 | client/app.js:1786–1787，PUT conversations 未调用 | 接入可验证的资料上下文、重命名、明确本地辅助能力与范围，失败给出原因 | 中/大 | [x] 隔离联调与专项复测通过 |
| AUTH-001 | P1 | 源码 | 跨账号残留和登录刷新口径不一，离线图标可阻塞登录 | login/app.js:329–351、admin/app.js:7、shared/api.js、client/app.js:1677 | 统一存取和清除，保留非身份偏好，刷新走请求体兼容旧协议，限制站内跳转，弱网可登录 | 高/中 | [x] 隔离联调与专项复测通过 |
| AUTH-002 | P1 | 源码 | 改密策略不一致，状态变化未可靠失效，注销有旧项目失败 | auth_service、client_routes:295–387、889、admin_routes:113、420 | 统一改密强度与失效，注销按外键事务处理，失败保留文件，区分操作者与目标 | 高/大 | [x] 隔离复测通过 |
| SEC-001 | P1 | 实测 | 注册页面常量暴露为查询参数，打包上下文未排除本地数据 | main._register_page_routes 的 OpenAPI 出现 p/n，.dockerignore、Dockerfile 复制全目录 | 无参闭包固定页面，构建只取必要业务文件，校验模板与跨域响应头 | 中/小 | [x] 隔离复测通过 |
| ADMIN-001 | P1 | 源码 | 清理天数与预览不一致，模板排序和指标偏好仅写，模块顺序未使用 | admin/app.js:748–810、1542–1585，ReportModuleSequence 仅 CRUD | 确认前按当前天数预览，多按钮锁定，刷新回读偏好，匹配范围的顺序进入组装 | 中/大 | [x] 隔离联调与专项复测通过 |
| DB-001 | P1 | 风险 | 长工作流保留会话，计数并发丢账，异常备份可能被覆盖 | base_agent.__init__、token_service、_persist_state 先写检查点、备份读取异常归空 | 短事务和原子增量，损坏与不存在分开，失败不确认，终态释放资源 | 高/大 | [x] 隔离复测通过 |
| PERF-001 | P2 | 实测 | 增量长度重复求和，每个块重复分词 | progress_bus.push_delta 和 retrieval.BM25Index.search 固定微基准 | 增量计数、每查询分词一次，保持顺序、预算和召回，复测相同输入 | 低/中 | [x] 隔离复测通过 |
| UI-001 | P2 | 实测 | 后台 375 宽文档达 598，工作区窄屏挤压，首页孤字断行 | admin/index.html、client/index.html、workflow/index.html、index.html 固定栏及间距 | 9 尺寸、缩放等效宽度测布局，键盘可操作，正文与操作区可达 | 中/大 | [x] 隔离复测通过 |
| UI-002 | P2 | 建议 | 工作台加载即提示换模型，顶部搜索和键盘指引不完整 | client/app.js.loadAiModels、管理导航 div、外链资源依赖 | 只在主动切换提示，搜索与键盘导航、焦点和状态反馈可验证，基础布局不依赖外网 | 低/中 | [x] 隔离复测通过 |
| TEST-001 | P1 | 实测 | 隔离烟测外链断言、假模型结构、格式检查、SSE 身份不匹配 | run_isolated_smoke.py MySQL 回放 4 个脚本非零且末尾查无记录 | 按真实加载和业务结构建夹具，不跳过失败项，SQLite 与临时 MySQL 均回放 | 中/大 | [x] 隔离复测通过 |
| OPS-001 | P2 | 源码 | 启动器路径依赖当前目录，DB 错误仍报告健康，模板占位值当有效配置 | start_backend.*、main._on_startup、.env.example、database.test_connection | 使用项目解释器，错误退出或明确就绪状态，模板不伪装有效，失败释放会话 | 中/中 | [x] 隔离复测通过 |
| DOC-001 | P3 | 源码 | 文档仍写旧计数、CI 未配置、接口鉴权过度概括 | README 双语、CONTRIBUTING、docs/API.md 与 OpenAPI 和 CI 对照 | 同步配置、测试、接口、恢复限制、迁移与回滚，中英一致 | 低/中 | [x] 已修复并复测通过 |
| DB-002 | P1 | 实测 | 回放时 SQLite 用量明细查询报错，接口仍伪装为空统计 | token_service.get_user_token_usage 使用 MySQL 专用 INTERVAL 参数，client_routes.get_my_token_stats 吞错，管理图表日期不一致 | 按北京时间自然日、跨库表达式，明细不可用返回 503，跨日及隔离样本复核 | 中/小 | [x] 跨日、分户、失败路径复测通过 |
| EXP-003 | P1 | 实测 | 导出残留语法，转义竖线可能丢列，公式和序号失真 | export_service 表格分隔与 Markdown 替换，回读同一报告和长表 | 统一常用标记处理、保留乘号和尾列、跨页表头，双格式解析测试 | 中/中 | [x] 已修复并复测通过 |
| CHAT-003 | P1 | 源码 | 兼容 Agent 对话重复发送当前输入，长对话遗失最近轮次 | BaseAgent.chat 先写再拼，MemoryService 正序取头 50 条，测试新建和第 51 条 | 取近期记录，成功成对入库，隔离并发与错误并释放连接 | 中/中 | [x] 已修复并复测通过 |
| AI-007 | P1 | 源码 | 视角分析在模型不可用时仍报成功，未计用量，依赖进程内对象 | agent_routes.analyze_perspective，重启后只剩持久化项目 | 复用配置与归属记账，按项目读快照，缺模型明确失败 | 中/中 | [x] 已修复并复测通过 |
| ADMIN-002 | P1 | 实测 | 知识库父指标静默丢失，筛选、导入和回读不完整 | admin_routes.KnowledgeBaseRequest 漏字段，创建后 GET 无值，超长值未拒绝 | 后台增改查导入保留父级，缺省保持，明确传空清除 | 中/中 | [x] 已修复并复测通过 |
| OPS-002 | P2 | 源码 | 组件状态在 SQLite 和关闭追踪时仍报告 MySQL、追踪已连接 | agent_routes.get_agent_status 硬编码，空配置启动后查询 | 读实际数据库方言，标明配置状态及未探测范围 | 低/小 | [x] 已修复并复测通过 |

## 第二轮逐项核销

初查 42 项，联调新增 DB-002，第二轮再增 5 项。按唯一编号共 48 项，P0 为 8 项、P1 为 33 项、P2 为 6 项、P3 为 1 项。均已修复并在表中所列范围复测通过。未处理、验证失败、因环境限制不能关闭的编号均为 0。另有 9 项外部验收条件未满足，见[验收矩阵 M 组](feature-matrix.md)。风险项验证的是保护行为，未在真实业务库重现故障。

每行给出同组编号的主要回归入口和实际验收结果。流程号见[浏览器记录](browser-acceptance.md)，运行环境和总数见[测试记录](test-results.md)。

| 问题编号 | 主要测试文件 | 复测内容与结果 |
|---|---|---|
| RAG-001、RAG-002、RAG-003 | [test_evidence_isolation.py](../../tests/test_evidence_isolation.py)、[test_retrieval_fields.py](../../tests/test_retrieval_fields.py)、[test_evidence_anchor.py](../../tests/test_evidence_anchor.py) | 等长文件隔离、文件身份、长行预算、项目来源与引用边界。离线题库仍有漏项。 |
| SCORE-001、SCORE-002、SCORE-003 | [test_score_integrity.py](../../tests/test_score_integrity.py)、[test_workflow_review_dependencies.py](../../tests/test_workflow_review_dependencies.py)、[test_step7_anchor_coverage.py](../../tests/test_step7_anchor_coverage.py) | 空台账不借旧分、深层额度及等级统一，改稿或改分后标记待复核。 |
| EXP-001、EXP-002、EXP-003 | [test_project_isolation.py](../../tests/test_project_isolation.py)、[test_export_layout.py](../../tests/test_export_layout.py)、[test_independent_pages.cjs](../../tests/test_independent_pages.cjs) | 同名 A→B→A 回读 2/2，实际下载双格式及单步 Word，跨页、公式和转义竖线。 |
| REPORT-001、FE-002 | [test_report_routes.py](../../tests/test_report_routes.py)、[test_project_isolation.py](../../tests/test_project_isolation.py)、[test_report_no_raw_json.py](../../tests/test_report_no_raw_json.py)、[test_independent_pages.cjs](../../tests/test_independent_pages.cjs) | 读取完整稿、手改回写步骤 14、重入和重组，正文无原始评分 JSON。 |
| DATA-001、AUTH-002 | [test_account_retention.py](../../tests/test_account_retention.py)、[test_force_password_change.py](../../tests/test_force_password_change.py) | 清理预览及账号边界、旧项目注销、改密后失效，合成账号演练。 |
| DATA-002 | [test_project_isolation.py](../../tests/test_project_isolation.py) | 不同用户私有模板隔离，损坏文件保护及历史兼容。 |
| WF-001、WF-002、WF-003 | [test_workflow_lifecycle.py](../../tests/test_workflow_lifecycle.py)、[test_progress_bus.py](../../tests/test_progress_bus.py)、[test_admin_recovery.py](../../tests/test_admin_recovery.py)、[test_workflow_sse.cjs](../../tests/test_workflow_sse.cjs)、[test_engineering_regressions.py](../../tests/test_engineering_regressions.py) | 主动停止后晚到结果、初次启动失败、拒绝后仍在原审批点、暂停与重试、断线期间完成。 |
| WF-004、WF-005 | [test_workflow_sse.cjs](../../tests/test_workflow_sse.cjs)、[test_client_modules.cjs](../../tests/test_client_modules.cjs)、[test_independent_pages.cjs](../../tests/test_independent_pages.cjs)、[test_refine_preview.py](../../tests/test_refine_preview.py)、[test_workflow_review_dependencies.py](../../tests/test_workflow_review_dependencies.py) | 流程 3、4、8 验证两端跟随、审批恢复首段、历史与改稿隔离。 |
| AI-001、AI-002、AI-003、AI-004 | [test_generation_contract.py](../../tests/test_generation_contract.py)、[test_step7_output_length.py](../../tests/test_step7_output_length.py)、[test_llm_resilience.py](../../tests/test_llm_resilience.py)、[test_candidates.py](../../tests/test_candidates.py) | 参数、模型候选、修订标准、用量及流失败路径。双模型回放可选用其他结果。 |
| AI-005、AI-006 | [test_prompt_runtime.py](../../tests/test_prompt_runtime.py)、[test_registry_integration.py](../../tests/test_registry_integration.py) | 系统提示版本、变量与表格，模型管理端写入和运行时读取。 |
| AI-007、OPS-002 | [test_agent_roundtrip.py](../../tests/test_agent_roundtrip.py) | 视角失败与计量、快照回读、数据库方言及追踪配置。浏览器视角用量 675→720 为合成计量。 |
| FILE-001 | [test_file_processor.py](../../tests/test_file_processor.py)、[test_upload_contract.py](../../tests/test_upload_contract.py) | 空文件、错误格式、表格及解析失败提示，真实 OCR 另验。 |
| FE-001、FE-003 | [test_independent_pages.cjs](../../tests/test_independent_pages.cjs)、[test_client_rendering.cjs](../../tests/test_client_rendering.cjs)、[test_client_modules.cjs](../../tests/test_client_modules.cjs) | 将 1 条评分改成 0，刷新核对另外 19 条不变。空态与校验视图按项目呈现。 |
| FE-004 | [test_client_overview.py](../../tests/test_client_overview.py)、[test_client_modules.cjs](../../tests/test_client_modules.cjs) | 项目、会话、最近活动、报告入口及用量回读。 |
| Q-001、Q-002 | [test_questionnaire_integrity.py](../../tests/test_questionnaire_integrity.py)、[test_questionnaire_form.cjs](../../tests/test_questionnaire_form.cjs)、[test_client_surveys.cjs](../../tests/test_client_surveys.cjs) | 按指标生成、跨版本多题型与重复提交。流程 5 拦截请求再提交，刷新已交状态。 |
| CHAT-001、CHAT-002 | [test_chat_sessions.py](../../tests/test_chat_sessions.py)、[test_chat_context.py](../../tests/test_chat_context.py)、[test_client_chat.cjs](../../tests/test_client_chat.cjs) | 流失败不自动再发，切换、改名、附件、引用和历史持久化，流程 6 复核。 |
| CHAT-003 | [test_agent_roundtrip.py](../../tests/test_agent_roundtrip.py) | 兼容对话本次发言一次入参，超过 50 条保留最近轮次，异常时不写半轮。 |
| AUTH-001、SEC-001 | [test_public_pages.cjs](../../tests/test_public_pages.cjs)、[test_shared_frontend.cjs](../../tests/test_shared_frontend.cjs)、[test_frontend_contract.py](../../tests/test_frontend_contract.py)、[test_container_startup.py](../../tests/test_container_startup.py) | 账号切换、续期、注册入口、静态资源和镜像上下文排除项。容器运行另验。 |
| ADMIN-001、ADMIN-002 | [test_admin_roundtrip.py](../../tests/test_admin_roundtrip.py)、[test_admin_pages.cjs](../../tests/test_admin_pages.cjs)、[test_admin_client.cjs](../../tests/test_admin_client.cjs) | 清理预览、模板配置与排序。父指标写入、导入、筛选、修改及刷新回读。 |
| DB-001、DB-002 | [test_state_backup_race.py](../../tests/test_state_backup_race.py)、[test_state_backup_compaction.py](../../tests/test_state_backup_compaction.py)、[test_workflow_lifecycle.py](../../tests/test_workflow_lifecycle.py)、[test_admin_time_and_session.py](../../tests/test_admin_time_and_session.py)、[test_client_overview.py](../../tests/test_client_overview.py) | 备份并发、失败恢复、连接释放与自然日用量，SQLite 和 MySQL 双库回放。 |
| PERF-001 | [test_progress_bus.py](../../tests/test_progress_bus.py)、[test_retrieval_fields.py](../../tests/test_retrieval_fields.py) | 同机 9 次中位数，3,000 条增量和 1,000 行检索均复测，原始样本见性能对照。 |
| UI-001、UI-002 | [test_public_pages.cjs](../../tests/test_public_pages.cjs)、[test_admin_pages.cjs](../../tests/test_admin_pages.cjs)、[test_client_modules.cjs](../../tests/test_client_modules.cjs) | 132 组视口，后台 375 px 文档多出宽度归零，复核键盘、搜索和切换反馈。 |
| TEST-001 | [test_smoke_isolation.py](../../tests/test_smoke_isolation.py)、[test_local_provider_fixture.py](../../tests/test_local_provider_fixture.py)、[test_ci_workflow.py](../../tests/test_ci_workflow.py) | 四种库和推理组合，五个回放脚本成功退出，HTTP 双库各 285 项。 |
| OPS-001 | [test_startup_checks.py](../../tests/test_startup_checks.py)、[test_container_startup.py](../../tests/test_container_startup.py)、[test_lifespan.py](../../tests/test_lifespan.py) | 检查入口、占位配置、数据库不可用与就绪探针。 |
| DOC-001 | [test_api_reference.py](../../tests/test_api_reference.py)、[test_ci_workflow.py](../../tests/test_ci_workflow.py) | 双语说明、配置模板、接口文档与实际路由、权限和测试入口对照。 |
