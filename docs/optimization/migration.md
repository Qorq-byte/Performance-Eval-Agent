# 数据库升级、验收与回滚

本文适用于从本轮优化前的 `main@5d07e4c` 升级。应用继续使用原数据库、账号编号和会话标识。升级新增两张表，在已有答卷表补三列。旧版用户表若缺少两列认证字段，启动时一并补齐。**升级前先备份数据库和同一时点的文件，升级后先核验再开放写入。**

相关实现见 [应用启动](../../backend/main.py)、[建表](../../backend/database.py)、[列补丁](../../backend/utils/schema_patches.py)和[数据模型](../../backend/models/user_models.py)。请求字段见 [API 参考](../API.md)。

## 1. 变更范围

| 对象 | 结构与用途 | 旧数据处理 |
| --- | --- | --- |
| `questionnaire_answers` | 新增可空的 `questionnaire_version VARCHAR(64)`、`submission_id VARCHAR(64)`、`selected_option_indices TEXT`。多选值按从 0 开始的序号存为 JSON 数组文本。 | 旧答案的三个新字段保持 `NULL`，保留原单选序号和文本。 |
| `questionnaire_submissions` | 新表，每批答卷一行。`uq_questionnaire_batch` 约束项目、版本和提交标识，`uq_questionnaire_user` 约束项目、版本和登录账号。`respondent_user_id` 可为空，关联用户删除后置空。 | 不从历史答案推算批次数、提交人或问卷版本。 |
| `ai_chat_turns` | 新表，记录用户、请求标识、对话、消息对、模型、项目及附件来源、引用和用量。`uq_chat_user_request` 约束同一用户的请求标识，`active_conversation_id` 唯一，`ix_chat_history` 用于检索同一对话和来源的已完成轮次。 | 沿用原 `ai_conversations` 和 `ai_messages`。不批量生成旧消息的轮次或引用记录。 |
| `users` | 兼容补丁只在缺列时增加 `must_change_password` 和 `token_version`。两者都不可空，默认值为 0。 | 启动会识别仍使用已知初始密码的账号并要求改密。成功登录时升级旧密码摘要，保留原用户编号。 |

应用在启动阶段加载 ORM 模型并调用 `init_db()`。先由 `Base.metadata.create_all()` 创建不存在的表，再按列检查并补齐。MySQL 通过 `information_schema.COLUMNS` 检测列，隔离测试也支持 SQLite。补列失败且复查仍缺列时，启动失败。如遇到已存在但类型、索引或外键不符的同名对象，需先在副本上比对并修复。启动补丁只判断列是否存在，不会自动重建这些对象。

## 2. 升级前准备

1. 记录当前代码版本、依赖版本、数据库版本、原库名、应用工作目录、文件挂载和部署配置版本。沿用受控的凭据管理方式，保留 `JWT_SECRET_KEY` 与已配置的 `SECRET_ENCRYPTION_KEY` 的恢复能力。不要在备份清单、命令行、工单或测试输出中写入密钥值。
2. 先在独立环境演练。数据库连接指向单独创建的测试实例，上传、快照、导出与模板目录均与业务目录分离。使用合成用户、答卷、项目和聊天消息。确认测试实例和目标目录后再执行初始化。
3. 选择维护窗口，暂停新任务和写入，等待运行中的工作流、聊天生成及清理任务结束。记录仍待审批、暂停和失败的工作流数量。进程内的流式生成和运行图不会通过数据库快照自动恢复。
4. 使用既有备份工具建立可恢复的一致性副本。数据库需包含表定义、数据、索引和外键。文件需覆盖 `state_backups/`、`uploads/`、`backend/exports/`、`templates/indicator_templates.json` 和 `frontend/avatars/`。如已使用持久化向量库，另保存实际 `CHROMA_DB_PATH` 目录。保留原相对路径和权限，记录备份时间、校验结果与恢复点。
5. 核对升级前的行数、工作流状态分布、问卷答案行数、会话和消息数。检查备份可恢复性，确认旧代码和同一恢复点的数据可配套回退。备份留存在独立的受控位置，避开应用会扫描和清理的目录。

## 3. 发布与验收

建议先启动一个实例，避免多个进程同时建表或重复启动清理任务。按原有启动入口运行新版。应用会校验数据库及登录配置，初始化表结构，检查管理员和初始密码状态，补充缺失的系统提示词并启动清理定时器。数据库需已创建，应用账号需能读取目标表结构并执行实际需要的建表、建索引、建外键及补列操作。若由运维账号预先完成建表或补列，应用账号仍需能读取结构并完成业务读写。

### 只读核验

先核对所连服务与库名，再检查结构。以下 MySQL 查询用于已授权的目标环境，仅读取元数据、状态和汇总数量。

```sql
SELECT DATABASE() AS current_db, VERSION() AS server_version;

SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT
FROM information_schema.COLUMNS
WHERE TABLE_SCHEMA = DATABASE()
  AND ((TABLE_NAME = 'users' AND COLUMN_NAME IN ('must_change_password', 'token_version'))
    OR (TABLE_NAME = 'questionnaire_answers' AND COLUMN_NAME IN
        ('questionnaire_version', 'submission_id', 'selected_option_indices')))
ORDER BY TABLE_NAME, ORDINAL_POSITION;

SELECT TABLE_NAME, INDEX_NAME, NON_UNIQUE,
       GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) AS indexed_columns
FROM information_schema.STATISTICS
WHERE TABLE_SCHEMA = DATABASE()
  AND TABLE_NAME IN ('questionnaire_submissions', 'ai_chat_turns')
GROUP BY TABLE_NAME, INDEX_NAME, NON_UNIQUE
ORDER BY TABLE_NAME, INDEX_NAME;

SELECT TABLE_NAME, COLUMN_NAME, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME
FROM information_schema.KEY_COLUMN_USAGE
WHERE TABLE_SCHEMA = DATABASE()
  AND TABLE_NAME IN ('questionnaire_submissions', 'ai_chat_turns')
  AND REFERENCED_TABLE_NAME IS NOT NULL;
```

列查询应返回 5 行。确认问卷的两项唯一约束及聊天的请求唯一约束、活跃对话唯一约束、历史索引均存在。两张新表共有关联用户和会话的三条外键。可在授权的维护窗口对照升级前后的汇总。大表统计宜在验证副本上执行，避开服务高峰。

```sql
SELECT status, COUNT(*) AS workflows FROM workflow_sessions GROUP BY status;
SELECT COUNT(*) AS answer_rows FROM questionnaire_answers;
SELECT COUNT(*) AS legacy_rows FROM questionnaire_answers WHERE questionnaire_version IS NULL;
SELECT COUNT(*) AS conversations FROM ai_conversations;
SELECT COUNT(*) AS messages FROM ai_messages;
SELECT COUNT(*) AS submitted_batches FROM questionnaire_submissions;
SELECT COUNT(*) AS recorded_turns FROM ai_chat_turns;
```

全旧数据首次升级且没有新增业务写入时，历史答卷、会话和消息数应与备份一致，按原版存储的答案都归入 `legacy_rows`，两张新表为空。部分升级或已有新版数据的环境应按原有基数比较。旧库管理员记录、改密标志或缺失的系统提示词可能因启动检查而变化。

### 功能核验

- `GET /health` 应返回 `status=healthy`。`GET /ready` 应返回 HTTP 200 且 `status=ready`。就绪检查包含数据库连接，不能替代表结构、提示词、模型可用性和持久化检查。
- 先在隔离环境用合成数据做登录、改密、重启、查看历史问卷和聊天、重新发布问卷、重复提交、编辑报告及版本冲突验证。上线后使用已授权的测试账号核对只读页面，避免改写业务记录。检查管理端健康、文件统计和清理预览。
- 同一副本再次启动后，检查旧行数量和唯一约束。重复调用 `apply_schema_patches` 应返回空列表。若发现列未补齐、外键不全、历史正文消失或不同账号之间出现数据混用，停止开放写入，先定位差异。

## 4. 历史数据的读取规则

**问卷**。旧版发布快照若有题目而无版本号，读取时根据题目生成稳定的 `snapshot-` 标识。它只标识题目快照，不能证明历史答案属于这份问卷。项目管理者在 `GET /api/agent/workflow/{session_id}/questionnaire/answers?questionnaire_version=legacy` 查询无版本答案，在 `GET /api/agent/workflow/{session_id}/questionnaire/answers/export?questionnaire_version=legacy` 导出历史 CSV。`legacy_answer_count` 表示答案行数。无批次依据的提交数为 `null`，不可用答案行数或题数反推答卷份数。新提交按问卷版本和批次单独统计。

**聊天**。无轮次记录的旧消息仍可按创建时间和消息编号查看。旧对话默认使用 `context_mode=none`，仅将完整问答对作为续聊历史。选择项目或附件后，只拼接与当前来源匹配的历史，避免把旧对话自动连到最近项目。新回复完整写入时才提交问答对和可得的用量。进程异常退出遗留的未完成预留，在同一用户下一次请求时清理已超过 1 小时的记录。恢复检查时不要给旧消息批量填充项目标识或生成虚构用量。

**报告与模板**。读取当前报告时优先使用 `workflow_sessions.final_report`，已保存的空字符串也保留其含义。没有数据库正文时再查询运行状态及历史快照。工作流快照需通过已有读取逻辑还原压缩正文，避免直接改写 JSON。旧模板若缺少 `owner_id`，自定义模板只对管理员可见。内置模板继续共享，个人模板按其所有者显示。

## 5. 保留与删除边界

[清理服务](../../backend/services/cleanup_service.py)默认保留 90 天。管理端可用 `GET /api/admin/cleanup/preview?retention_days=90` 只读预览。手动执行时应沿用同一保留天数及返回的 `plan_id`。范围变化会返回 409，需要重新预览。**预览不会暂停自动清理。** 应用进程按服务所在机器的本地时间每天 03:00 先处理长时间无更新的失活运行任务，再按默认策略清理。

- 只有 `completed`、`failed` 且完成时间和最后更新时间均早于截止时间的工作流才可能过期。仍有活动线程、保留期内新答卷或有效聊天轮次的项目会被排除。暂停和待审批任务不会仅因年限被定时删除。
- 过期工作流清理会处理其问卷和答卷批次、匹配的会话记忆、可核对所有者的用量明细、工作流记录及状态快照。数据库中的当前报告随工作流记录删除。独立的 `projects`、`reports` 和 `project_files` 表没有对应的会话标识，定时清理不会仅凭日期删除这些记录。历史聊天和全局审计也不会随工作流批量清空。
- 对上传目录还会检查过期的无引用文件。登记的项目文件、有效聊天引用和仍有保留工作流的账号所属上传件会受到保护。磁盘删除在数据库提交之后进行。若返回 `committed=true` 且 `errors` 非空，先核对残留文件或缓存，避免重复提交删除。
- 禁用用户、注销账号和过期清理的范围不同。`DELETE /api/admin/users/{user_id}` 执行禁用。注销普通账号会移除其关联记录和个人文件，包括会话、上传、头像、导出和本人模板。正在运行的项目会阻止注销。不要以注销、批量删除或清理执行作为线上冒烟测试。

## 6. 中断处理与回滚

1. **补列期间失败**。保持维护状态，核对目标库、权限、已有字段定义、索引及外键。逐项确认已生效的结构，勿假定所有 DDL 会随一次事务自动撤销。若只有缺表或缺列，修复原因后重启同一版本，让幂等逻辑补齐。若同名表结构已不匹配，先在隔离副本确认修复方案。
2. **尚未写入新版业务数据**。保留失败现场的副本，先在独立恢复环境还原升级前同一时点的数据库、文件、代码与配置。再次核对原会话、问卷、报告和登录后，按既有部署方式切回已验证的恢复点。原有的数据库名称与项目编号保持不变。
3. **已有新版写入或用户登录**。先暂停写入并保存当前版本的数据库及文件副本。新登录可能已升级密码摘要，旧服务可能无法验证。新版问卷版本、批次、聊天来源及报告修订也无法由旧服务完整表达。优先修复新版。必须回退时，先在副本中核对增量、确认数据恢复点及改密处理方案，再恢复配套的代码和数据。保留增量副本供核对，避免直接覆盖业务库、删列或删表。
4. **恢复上线**。检查就绪探针、数据汇总、账号权限、历史内容、文件读取、清理范围和任务状态。核对旧令牌失效策略，避免恢复旧认证状态后重新接受本应失效的登录。确认一致后再逐步恢复写入。

## 7. 本轮验证证据

使用隔离代码副本、合成账号和合成资料，分别在内存 SQLite 与独立临时 MySQL 9.7.0 上运行。MySQL 实例使用新建数据目录、仅本机可访问的随机端口，连接后核对实际数据目录与测试库名。在第二个全新的临时 MySQL 实例中，对空库、旧库和部分升级库逐一跑通上文 11 条只读查询，确认 5 个字段、3 条外键和预置数据的数量。验证结束后两次启动的临时进程均已关闭。没有访问真实业务数据库，也没有改写线上文件。

| 场景 | 验证结果 |
| --- | --- |
| 空库 | 连续调用两次 `init_db()`。加载用户与记忆模型后共 22 张表，重复补丁为空，索引和唯一约束完整。 |
| 旧结构 | 从合成结构移除两张新表、答卷三列及两列认证字段，预置一条旧答案和两条旧消息。两次启动后旧答案仍无版本，按 `legacy` 读取。旧消息按原顺序显示，无自动关联项目。 |
| 部分补丁 | 预置 `users.token_version` 和 `questionnaire_answers.questionnaire_version`，其余新增列和表缺失。重复启动仅补齐缺失项，合成旧记录保持可读。 |
| MySQL 保留规则 | 失效 `plan_id` 被拒绝，合成数据和文件原样保留。使用有效计划仅清理 1 个过期工作流与 2 个测试文件，保留有新答卷、运行中、暂停、近期聊天引用的 4 个工作流，以及旧答卷和两条消息。 |

以上验证覆盖合成结构、读写兼容与清理边界。生产库的数据规模、锁等待、历史结构差异及备份恢复耗时仍需在各部署环境的授权副本上评估。旧的 SQLite 列反射在读取 MySQL 风格的 `TINYINT(1)` 时曾产生类型警告。最终版改为仅查询 SQLite 列名，MySQL 补丁保持不变。默认值 0、缺列检测、旧行读取和重复升级均已复测。

可在已隔离、禁用真实服务配置的测试副本中复跑仓库回归。以下命令的第一项使用临时 SQLite，第二项使用独立临时 MySQL 回放 HTTP 流程。第二项将 `<mysqld 路径>` 替换为本机 MySQL 服务程序路径。HTTP 回放与上述旧库迁移演练分开进行。

```text
python -m pytest -q tests/test_questionnaire_integrity.py tests/test_chat_sessions.py tests/test_account_retention.py tests/test_force_password_change.py
python tests/run_isolated_smoke.py --mysql-binary "<mysqld 路径>"
```
