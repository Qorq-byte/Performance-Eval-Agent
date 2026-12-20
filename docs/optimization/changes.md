# 发布文件清单与提交顺序

基线为 `main@5d07e4c`。本轮共 23 组，修改 108 个文件、新增 82 个、删除 0 个。190 个路径中包括 15 篇工程记录。原始验收清单中的 19 张浏览器截图留在本地，另将截图与回放 JSON 加入 `.gitignore`。测试代码与固定样例用于复现，真实配置、业务材料、导出文件、数据库及运行日志不随版本发布。

## 分组原则

- 每个路径仅列一次。启动诊断和数据库连接检查所需的模型凭据工具放入 01。清理账号时需要的答卷与模板服务放入 03。
- 06 提供统一评分规则，07 提供推理能力，08 接入工作流与评分路由。服务端联调测试在相关路由齐备后引入。
- 16 和 17 先提供工作台和聊天模块。18 统一接入表单、页面和脚本加载，避免提前引用尚未加入的资源。
- 各组按序应用。按对应功能验证中间版本，完整工作区结果见[测试记录](test-results.md)。回退从受影响的末端依赖开始。涉及写库时按[迁移说明](migration.md)先停写并保护新增资料，保留原始表列、私有模板归属与人工稿。

## 逐组清单

### 01 · `build: 统一启动诊断、就绪探针和容器依赖`

校验数据库与签名配置，确保连接探测结束后释放资源。容器采用有限重试，隔离本机数据和测试产物。

启动与容器契约，实际容器另验。回退时恢复匹配的依赖与入口，保留数据排除规则。

**修改 13 个**

- `.dockerignore`
- `.env.example`
- `.gitignore`
- `Dockerfile`
- `backend/config.py`
- `backend/database.py`
- `backend/main.py`
- `backend/utils/llm_helper.py`
- `docker-entrypoint.sh`
- `requirements-dev.txt`
- `requirements.txt`
- `start_backend.bat`
- `start_backend.ps1`

**新增 6 个**

- `.gitattributes`
- `backend/diagnostics.py`
- `backend/services/model_registry.py`
- `backend/wait_for_services.py`
- `tests/test_container_startup.py`
- `tests/test_startup_checks.py`

### 02 · `feat(db): 补齐问卷和对话存储结构，统一用量统计日期`

依赖 01。保留历史答卷与消息，按需补列。用量按账号累加，跨库查询沿用北京时间口径。

按迁移说明在临时库验证旧表、重复升级与跨日查询。回退应用时保留新增列、表和数据。

**修改 5 个**

- `backend/models/memory_models.py`
- `backend/models/user_models.py`
- `backend/services/token_service.py`
- `backend/utils/schema_patches.py`
- `backend/utils/time_utils.py`

### 03 · `fix(auth): 统一凭据失效规则并限制账号清理范围`

依赖 02。按归属和引用筛选可清理数据，预览与执行共用一份计划。同步引入清理所需的答卷和私有模板服务。

双用户与旧令牌回归。回退前暂停清理，不能恢复已经失效的令牌。

**修改 4 个**

- `backend/middleware/auth_middleware.py`
- `backend/routes/auth_routes.py`
- `backend/services/auth_service.py`
- `backend/services/cleanup_service.py`

**新增 2 个**

- `backend/services/indicator_templates.py`
- `backend/services/questionnaires.py`

### 04 · `fix(upload): 保留文档表格并区分空文件与格式错误`

依赖 01。解析失败时给出可操作的原因，避免将没有可读正文的资料作为生成依据。

解析和上传契约。回退解析器及调用方，保留原上传件。

**修改 1 个**

- `backend/services/file_processor.py`

**新增 1 个**

- `tests/test_file_processor.py`

### 05 · `fix(rag): 按项目和内容隔离检索缓存，校验引用来源`

依赖 04。预先计算分词统计并约束长行和相邻片段预算，防止等长材料复用其他项目的原文。

固定题库与等长异文档复核。回退索引和定位规则后重建内存索引。

**修改 3 个**

- `backend/services/evidence_anchor.py`
- `backend/services/retrieval.py`
- `backend/services/workflow_evidence.py`

**新增 2 个**

- `tests/test_evidence_isolation.py`
- `tests/test_retrieval_fields.py`

### 06 · `fix(score): 统一分值预算、有效得分和等级计算`

依赖 05。按末级指标和评分台账核算。区分未填分与明确的零分，避免缺项时借用历史得分。

按台账独立复算并覆盖空台账。回退汇总与节点调用时保留历史台账，重新检查受影响报告。

**修改 1 个**

- `backend/agents/tools/score_validator.py`

**新增 1 个**

- `backend/services/scoring.py`

### 07 · `feat(models): 统一模型配置、提示词版本和多模型候选`

依赖 02、05。按启用配置创建推理客户端，保留系统指令和生成参数。记录模型用量，处理历史对话与失败重试。

固定输入回读调用参数、拒绝重发和双模型候选。回退配置读取及调用方时保留版本记录和密钥。

**修改 5 个**

- `backend/agents/base_agent.py`
- `backend/agents/prompts/default_prompts.py`
- `backend/agents/prompts/prompt_manager.py`
- `backend/agents/tools/multi_model_compare.py`
- `backend/services/memory_service.py`

**新增 2 个**

- `backend/agents/prompts/runtime.py`
- `backend/services/workflow_inference.py`

### 08 · `fix(workflow): 贯通材料校验、评分复核和审批断线恢复`

依赖 03、05–07。抽取运行时和事件处理，限制迟到结果写回。把上传、模型、评分与步骤复核接入工作流，补充生命周期及生成契约回归。

生命周期、审批与故障重试、备份并发及基准。回退前排空运行中任务，同时还原事件消费者。

**修改 9 个**

- `backend/agents/performance_agent.py`
- `backend/agents/states/performance_state.py`
- `backend/routes/_shared_state.py`
- `backend/routes/_workflow_deps.py`
- `backend/routes/agent_routes.py`
- `backend/routes/scoring_routes.py`
- `backend/services/progress_bus.py`
- `tests/test_state_backup_compaction.py`
- `tests/test_step7_output_length.py`

**新增 8 个**

- `backend/routes/_workflow_runtime.py`
- `backend/services/report_sections.py`
- `backend/services/workflow_events.py`
- `tests/benchmark_workflow.py`
- `tests/test_generation_contract.py`
- `tests/test_score_integrity.py`
- `tests/test_upload_contract.py`
- `tests/test_workflow_review_dependencies.py`

### 09 · `fix(report): 按版本保存全文，隔离同名报告导出`

依赖 06、08。保护人工修订，按会话与样式复用文件。修复长表跨页、公式和转义竖线的输出。

跨账号模板及同名回读、手改重入、跨页。回退时关闭旧缓存复用，保留模板归属及最新人工稿。

**修改 4 个**

- `backend/agents/tools/export_service.py`
- `backend/routes/export_routes.py`
- `backend/routes/report_routes.py`
- `backend/services/export_cache.py`

**新增 2 个**

- `tests/test_export_layout.py`
- `tests/test_project_isolation.py`

### 10 · `feat(survey): 按版本发布问卷并识别重复提交`

依赖 02、06。从现有指标生成题目，按答卷批次处理多选和重试，历史答案单独统计。

跨版本、重复请求和导出统计。回退前暂停发卷与提交，保留新版答案。

**修改 2 个**

- `backend/agents/tools/questionnaire_gen.py`
- `backend/routes/questionnaire_routes.py`

**新增 1 个**

- `tests/test_questionnaire_integrity.py`

### 11 · `fix(chat): 按项目和附件来源保存完整对话轮次`

依赖 02、07、08。使用近期对话和明确的资料来源，按请求标识处理重放，避免重复发送提问或留下半轮记录。

聊天、兼容 Agent、视角和用量回归。停止在途请求后成对还原服务与路由，保留新轮次。

**修改 1 个**

- `backend/services/chat_context.py`

**新增 3 个**

- `backend/services/chat_provider.py`
- `backend/services/chat_sessions.py`
- `tests/test_agent_roundtrip.py`

### 12 · `fix(client): 接通对话服务并校正工作台统计与报告筛选`

依赖 03、08–11。区分项目数、报告数与会话数。按账号和日期查询用量，清晰返回失败状态，统一会话和个人设置接口。

核对跨账号、跨日、筛选后计数及失败路径。回退接口与消费字段。

**修改 3 个**

- `backend/routes/client_routes.py`
- `tests/_mutate_chat_context.py`
- `tests/test_chat_context.py`

**新增 2 个**

- `tests/test_chat_sessions.py`
- `tests/test_client_overview.py`

### 13 · `fix(admin): 让后台配置、知识父级与清理预览实际生效`

依赖 03、07–09。统一模型配置、提示词、用户管理及任务恢复入口，补齐前后端写入和回读所需的接口回归。

管理员往返、普通用户拒绝、导入及筛选。回退操作入口时保留已写设置。

**修改 4 个**

- `backend/routes/admin_routes.py`
- `tests/test_admin_recovery.py`
- `tests/test_admin_time_and_session.py`
- `tests/test_force_password_change.py`

**新增 5 个**

- `tests/test_account_retention.py`
- `tests/test_admin_roundtrip.py`
- `tests/test_prompt_runtime.py`
- `tests/test_registry_integration.py`
- `tests/test_workflow_lifecycle.py`

### 14 · `fix(web): 统一登录续期、会话清理与公共页面导航`

依赖 03、12。清除跨账号残留，修复注册直达、键盘操作和移动导航，减少关键页面的外部资源依赖。

登录续期、角色切换和窄屏。回退页面及共享模块，重新登录。

**修改 7 个**

- `frontend/index.html`
- `frontend/login/app.js`
- `frontend/login/index.html`
- `frontend/shared/api.js`
- `frontend/shared/config.js`
- `frontend/shared/store.js`
- `tests/test_shared_frontend.cjs`

**新增 2 个**

- `frontend/shared/mark.svg`
- `tests/test_public_pages.cjs`

### 15 · `fix(stream): 统一工作流断线补发和步骤阅读状态`

依赖 08、14。处理提前到达的首段与重复事件。分离正在生成和正在阅读的步骤，上翻时暂停自动跟随。

断开前后、重复事件和手动跟随回归。回退时保留服务端旧事件兼容性。

**修改 3 个**

- `frontend/shared/workflow-controller.js`
- `frontend/shared/workflow-steps.js`
- `tests/test_workflow_sse.cjs`

### 16 · `refactor(workspace): 拆分项目管理、评价配置和步骤编辑模块`

依赖 09、12、14、15。将项目选择、草稿、历史和回滚绑定当前会话与步骤，补齐窄屏工作区样式。

项目切换、迟到预览、版本回读和布局。回退脚本、加载顺序与样式。

**新增 11 个**

- `frontend/client/evaluation.js`
- `frontend/client/projects.js`
- `frontend/client/step-editor.js`
- `frontend/client/workspace.css`
- `frontend/report/download.js`
- `frontend/report/markdown.js`
- `frontend/workflow/assembly.js`
- `frontend/workflow/panels.css`
- `frontend/workflow/panels.js`
- `frontend/workflow/scoring.js`
- `frontend/workflow/tools.js`

### 17 · `feat(chat-ui): 增加流式问答、资料选择和对话历史操作`

依赖 11、16。支持查看引用、改名、停止和显式重试。会话内查找和画布草稿保留本地操作边界。

浏览器流程 6 与聊天脚本。回退页面入口和模块，保留消息。

**新增 2 个**

- `frontend/client/chat.css`
- `frontend/client/chat.js`

### 18 · `feat(survey-ui): 统一两端问卷填报并接入工作台模块`

依赖 10、16。问卷提交失败后保留输入，按版本恢复已交状态。等聊天和问卷模块齐备后再一起更新工作台入口及脚本加载顺序。

流程 5 及断网重试。回退两个入口和共享表单，保持后端版本校验。

**修改 6 个**

- `frontend/client/app.js`
- `frontend/client/index.html`
- `frontend/questionnaire/app.js`
- `frontend/questionnaire/index.html`
- `tests/test_client_markup.py`
- `tests/test_client_modules.cjs`

**新增 9 个**

- `frontend/client/surveys.css`
- `frontend/client/surveys.js`
- `frontend/questionnaire/form.css`
- `frontend/questionnaire/form.js`
- `frontend/questionnaire/page.css`
- `tests/test_client_chat.cjs`
- `tests/test_client_rendering.cjs`
- `tests/test_client_surveys.cjs`
- `tests/test_questionnaire_form.cjs`

### 19 · `fix(editor): 恢复独立页全文编辑、部分评分和文件下载`

依赖 06、09、15。只保存明确填写的分数，阻止摘要覆盖全文，将单步和整份报告导出分开处理。

编辑后刷新、改零、双格式与单步文件回读。按页面整体回退，保留人工版本。

**修改 4 个**

- `frontend/report/app.js`
- `frontend/report/index.html`
- `frontend/workflow/app.js`
- `frontend/workflow/index.html`

**新增 2 个**

- `frontend/workflow/session.js`
- `tests/test_independent_pages.cjs`

### 20 · `fix(admin-ui): 补齐管理表单回读与移动端导航`

依赖 13、14。对齐知识库父级、模型和偏好配置，完善表单自动填充和小屏操作。

流程 7、375 px 复核。按脚本与页面成组回退，保留已保存数据。

**修改 4 个**

- `frontend/admin/app.js`
- `frontend/admin/index.html`
- `tests/test_admin_client.cjs`
- `tests/test_frontend_contract.py`

**新增 1 个**

- `tests/test_admin_pages.cjs`

### 21 · `test(e2e): 增加双库隔离回放、回环模型与文件回读`

依赖 08–20。用合成数据检验真实工作流、写入、流式恢复和导出内容，修正探针身份与业务断言。

四种组合复跑，核对五个探针及最终内容。可单独撤回测试工具。

**修改 7 个**

- `_e2e_auth.py`
- `frontend_e2e_check.py`
- `sse_stream_probe.py`
- `test_all_apis.py`
- `tests/run_isolated_smoke.py`
- `wf_e2e.py`
- `wf_mutation_check.py`

**新增 4 个**

- `tests/local_provider_fixture.py`
- `tests/test_local_provider_fixture.py`
- `tests/test_smoke_isolation.py`
- `tests/workflow_evaluation.py`

### 22 · `ci: 更新隔离回放流程和变异测试断言`

依赖 21。让流水线覆盖检索与聊天对照及本地 HTTP 回放，更新重构后的变异位置校验。

本地 CI 契约和可丢弃副本变异。回退流水线与对应断言，远程执行另验。

**修改 17 个**

- `.github/workflows/ci.yml`
- `tests/_mutate_b7_enablement.py`
- `tests/_mutate_backup_race.py`
- `tests/_mutate_chapter_refs.py`
- `tests/_mutate_chat_report_source.py`
- `tests/_mutate_ci_workflow.py`
- `tests/_mutate_evidence_context.py`
- `tests/_mutate_frontend_contract.py`
- `tests/_mutate_password_change.py`
- `tests/_mutate_report_json.py`
- `tests/_mutate_report_routes.py`
- `tests/_mutate_secret_storage.py`
- `tests/_mutate_step7_length.py`
- `tests/_mutate_synonyms.py`
- `tests/_mutate_workflow_deps.py`
- `tests/test_ci_workflow.py`
- `tests/test_mutation_anchors.py`

### 23 · `docs: 更新中英文 README、接口参考和升级验收指南`

依赖 01–22。说明评分、断线恢复、数据库迁移与回退方法，记录 23 组变更、验证方法和未验证范围。

文档链接、路由契约和清单核对。文档及其校验可成组回退，迁移说明与部署版本配套。

**修改 5 个**

- `CONTRIBUTING.md`
- `README.md`
- `README.zh-CN.md`
- `docs/API.md`
- `docs/ui_contract.md`

**新增 16 个**

- `docs/optimization/README.md`
- `docs/optimization/ai-evaluation.md`
- `docs/optimization/api-matrix.md`
- `docs/optimization/browser-acceptance.md`
- `docs/optimization/changes.md`
- `docs/optimization/controls.md`
- `docs/optimization/feature-matrix.md`
- `docs/optimization/final-report.md`
- `docs/optimization/implementation-plan.md`
- `docs/optimization/issue-list.md`
- `docs/optimization/migration.md`
- `docs/optimization/performance-comparison.md`
- `docs/optimization/progress.md`
- `docs/optimization/project-audit.md`
- `docs/optimization/test-results.md`
- `tests/test_api_reference.py`
