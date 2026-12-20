# API 参考

本文按使用场景列出服务的业务接口和健康探针。路径相对服务根地址，`{session_id}` 等占位符要换成实际值。表格第三列是访问权限，第四列列出声明的查询参数。未标注表单的结构化请求使用 `application/json`。字段类型和约束可对照运行中服务的 `/openapi.json`。

[认证](#认证-apiauth) · [工作流](#工作流-apiagent) · [问卷](#问卷) · [评分](#评分与分析) · [报告与导出](#报告组装与导出) · [客户端与聊天](#客户端-apiclient) · [管理端](#管理端-apiadmin) · [流式协议](#sse-流式协议)

## 认证 `/api/auth`

登录后，在请求头中发送 `Authorization: Bearer <access_token>`。登录、注册、刷新、健康探针和公开模型或开关查询不要求访问令牌。标有「可匿名」的问卷接口允许不发凭据，提供无效凭据会报错。标有「项目」的接口会检查登录身份和项目权限，管理员接口要求管理员身份。

| 方法 | 路径 | 权限 | 查询参数 | 用途及请求要点 |
| --- | --- | --- | --- | --- |
| GET | `/health` | 公开 | — | 存活探针。进程可响应时返回 `status=healthy`。 |
| GET | `/ready` | 公开 | — | 就绪探针。启动完成且数据库可用时返回 `status=ready`，否则 HTTP 503、`status=not_ready`。 |
| POST | `/api/auth/login` | 公开 | — | 用 `username`、`password` 登录，取得账号信息、两种令牌和 `must_change_password`。 |
| POST | `/api/auth/register` | 公开 | — | 用 `username`、`password` 注册普通账号，`phone` 可选。注册完成后再登录。 |
| POST | `/api/auth/refresh` | 刷新令牌 | `refresh_token_str` | 用刷新令牌换取新的 `data.access_token`。优先使用 JSON 请求体。 |
| GET | `/api/auth/me` | 登录 | — | 读取当前身份，包括是否必须修改密码。 |
| POST | `/api/auth/admin/create-user` | 管理员 | — | 管理员代建账号，初始密码要求在首次登录后更换。 |
| GET | `/api/auth/users` | 管理员 | — | 管理员读取旧版用户列表。分页检索使用管理端的用户列表接口。 |
| POST | `/api/auth/users/{user_id}/toggle-status` | 管理员 | — | 管理员切换用户启用状态。重复请求会再次切换。 |
| GET | `/api/auth/init-admin` | 管理员 | — | 管理员检查初始管理账号。响应只提供用户名。 |

`must_change_password=true` 时，先调用 `/api/client/password` 或 `/api/admin/me/password`。其他受限请求会收到 403，响应头带有 `X-Password-Change-Required: 1`。新注册账号的密码至少 8 位，不能包含空白，至少包括大写字母、小写字母、数字和符号中的三类。修改密码后，用响应中的 `data.access_token` 和 `data.refresh_token` 同时替换本机原有的两种令牌，旧令牌随即失效。

**POST `/api/auth/refresh`** 推荐用 JSON 提交刷新令牌。旧客户端可以使用兼容字段 `refresh_token_str`，也可通过查询参数传递该字段。请求中出现不同的刷新凭据会返回 422。刷新只更新访问令牌，保留已有刷新令牌。

```json
{"refresh_token": "<refresh_token>"}
```

### 响应与错误处理

常规 JSON 响应中的 `success` 表示业务结果，`data` 和 `message` 视接口而定。工作流一次性响应也可能在 HTTP 200 中给出 `success=false`。流式响应、文件下载、CSV 和探针分别按各自的格式读取。

- HTTP 异常通常返回 `success=false`、`detail` 和 `request_id`。`detail` 可能是字符串、对象或参数校验错误列表。排查问题时可提供响应头 `X-Request-ID`，请勿提供访问令牌、问卷正文或项目原文。
- 401 先检查登录是否过期。403 检查权限、强制改密标志或功能开关。404 可能表示资源不存在或当前账号无权访问。422 需核对字段、数据范围和参数组合。
- 409 通常表示版本、并发或任务状态冲突。重新读取对应资源，核对最新状态后再操作。对会创建任务、发送通知或删除数据的请求，遇到断线请先查询执行结果。

## 工作流 `/api/agent`

### 资料与启动

| 方法 | 路径 | 权限 | 查询参数 | 用途及请求要点 |
| --- | --- | --- | --- | --- |
| GET | `/api/agent/models` | 公开 | — | 读取工作流模型列表。 |
| POST | `/api/agent/upload` | 登录 | `session_id` | 上传一个文件，表单字段为 `file`。 |
| POST | `/api/agent/upload/batch` | 登录 | `session_id` | 用同名字段 `files` 批量上传，一次最多 10 个文件。 |

用 `multipart/form-data` 上传材料。允许 PDF、DOC、DOCX、XLS、XLSX、JPG、JPEG、PNG、BMP、TXT、CSV，单文件上限 50 MiB。先检查 `data.parse_success`。文件已保存但未能解析时，检查 `parse_error_code` 和 `parse_error`，修正或转换文档后再上传。批量结果分别读取 `data.uploaded`、`data.errors` 和 `data.parsed_count`。

**POST `/api/agent/workflow/start-stream`** 和一次性启动接口共用请求体。以下示例中的 `file_paths` 须替换为本人上传结果的相对 `file_path`（与 `saved_name` 相同）。建议保存新任务的 `session_id`，断开连接后凭它恢复读取。

```json
{
  "project_name": "培训专项绩效评价",
  "file_paths": ["u7_example_项目材料.docx"],
  "comparison_mode": "single",
  "temperature_profile": "normal",
  "require_approval": true,
  "perspective": "management",
  "template": "standard"
}
```

- 省略 `model_name` 时选用默认模型。`comparison_mode` 可选 `single`、`multi_compare`、`multi_dialogue`。多模型模式用 `comparison_models` 指定候选，与主模型合计至少两个不同模型。
- `template` 控制报告组装内容，可选 `simple`、`standard`、`detail`。`perspective` 可选 `finance`、`congress`、`audit`、`management`、`third_party`。`require_approval` 控制人工审批。
- 运行中用状态接口或[工作流事件流](#sse-流式协议)跟踪项目。`tokens_used=null` 表示尚无实际用量数据。界面显示估算值时应保留估算标志。

### 启动与状态

| 方法 | 路径 | 权限 | 查询参数 | 用途及请求要点 |
| --- | --- | --- | --- | --- |
| POST | `/api/agent/workflow/start-stream` | 登录 | — | 新建工作流并订阅进度，返回 SSE。 |
| POST | `/api/agent/workflow/start` | 登录 | — | 新建工作流并等待本轮结束或暂停，返回 JSON。 |
| GET | `/api/agent/workflow/{session_id}/stream` | 项目 | — | 重新订阅已有工作流，支持请求头 `Last-Event-ID` 或查询参数 `last_event_id`。 |
| GET | `/api/agent/workflow/{session_id}/status` | 项目 | `after_step` | 查询状态。`after_step` 用于增量读取步骤，响应包含 `step_summaries`、`review_steps`、`score_version`、`tokens_used`。 |
| POST | `/api/agent/workflow/{session_id}/pause` | 项目 | — | 请求暂停，等到状态确认暂停后再恢复。 |
| POST | `/api/agent/workflow/{session_id}/resume` | 项目 | — | 恢复主动暂停的工作流。 |
| POST | `/api/agent/workflow/{session_id}/stop` | 项目 | — | 请求停止运行，查询状态确认执行结果。 |
| POST | `/api/agent/workflow/retry` | 项目 | — | 用 `session_id` 重试失败的工作流。 |
| POST | `/api/agent/workflow/approve` | 项目 | — | 提交 `approved`、`feedback`，建议携带 `approval_step` 防止审批错步骤。可用 `background` 指定后台执行。 |
| POST | `/api/agent/workflow/{session_id}/consistency-check` | 项目 | — | 检查项目内容的一致性。 |
| GET | `/api/agent/workflow/{session_id}/quality` | 项目 | — | 读取质量检查结果与复核提示。 |

### 编辑、复核与模板

下表中项目类 POST 请求只要路径未含 `{session_id}`，就要在请求体中带上 `session_id`。步骤编辑、审批、指标评分、模块与最终报告各有各的校验字段，请使用同一资源最近一次读取的值。

| 方法 | 路径 | 权限 | 查询参数 | 用途及请求要点 |
| --- | --- | --- | --- | --- |
| PUT | `/api/agent/workflow/{session_id}/steps/{step}` | 项目 | — | 保存修改后的 `content`。建议携带当前 `version`，成功后读取新版本与 `review_steps`。 |
| POST | `/api/agent/workflow/{session_id}/steps/{step}/review` | 项目 | `version` | 确认当前版本已经复核。须先处理上游步骤，第 14 步改由重新组装处理。 |
| POST | `/api/agent/workflow/refine` | 项目 | — | 指定 `step_number` 和 `message` 优化内容，`preview=true` 只生成预览。 |
| GET | `/api/agent/workflow/{session_id}/steps/{step}/history` | 项目 | `include_content` | 获取历史版本，`include_content=true` 同时返回正文。 |
| POST | `/api/agent/workflow/{session_id}/steps/{step}/rollback` | 项目 | — | 用 `to_version` 指定目标历史版本，`version` 校验当前版本。 |
| GET | `/api/agent/workflow/{session_id}/comparison/{step}` | 项目 | — | 查看指定步骤的候选内容。 |
| GET | `/api/agent/workflow/{session_id}/comparison/{step}/diff` | 项目 | `left`、`right` | 比较 `left` 与 `right` 两个候选。 |
| GET | `/api/agent/workflow/{session_id}/comparison/{step}/diff-all` | 项目 | `base` | 以 `base` 为基准比较全部候选。 |
| POST | `/api/agent/workflow/comparison/select` | 项目 | — | 用 `step_number`、`model` 选用候选，建议携带当前 `version`。 |
| POST | `/api/agent/workflow/{session_id}/perspective` | 项目 | — | 用 `perspective` 指定视角，重新分析第 9 步。 |
| POST | `/api/agent/workflow/set-critique` | 项目 | — | 用 `step` 和 `enabled` 控制第 9、10 步的漏项补全。 |
| GET | `/api/agent/workflow/{session_id}/critique/{step}` | 项目 | — | 查询指定步骤的漏项检查结果。 |
| GET | `/api/agent/workflow/{session_id}/step9-critique` | 项目 | — | 兼容入口，读取第 9 步漏项检查结果。 |
| POST | `/api/agent/workflow/set-language-style` | 项目 | — | 用 `language_style` 设置后续步骤的表述风格。 |
| GET | `/api/agent/workflow/templates` | 登录 | — | 查看可用指标模板。 |
| GET | `/api/agent/workflow/templates/{template_id}` | 登录 | — | 读取模板详情。 |
| POST | `/api/agent/workflow/templates/import` | 项目 | — | 用 `template_id` 导入模板，建议携带当前 `score_version`。 |
| POST | `/api/agent/workflow/templates/save` | 项目 | — | 用 `template_name`、`template_type` 保存项目的指标模板。 |

步骤保存后先读取 `review_steps`。按上游到下游的顺序核对正文，再提交复核。复核的 `version` 是查询参数。编辑、回滚和选择候选的 `version` 放在请求体里。仅在需要查看完整历史正文时设置 `include_content=true`，避免传输整套历史稿。

### 兼容 Agent 会话

| 方法 | 路径 | 权限 | 查询参数 | 用途及请求要点 |
| --- | --- | --- | --- | --- |
| POST | `/api/agent/chat` | 登录 | — | 兼容 Agent 对话，发送 `message`，可指定 `session_id`、`model` 和 `use_memory`。 |
| GET | `/api/agent/status` | 登录 | — | 查询 Agent 状态。 |
| GET | `/api/agent/session/{session_id}/stats` | 登录 | — | 查看本人 Agent 会话的统计。 |
| DELETE | `/api/agent/session/{session_id}` | 登录 | — | 清除指定 Agent 会话。 |

## 问卷

读取问卷不会触发生成。无指定版本且附带 `allow_unpublished=true` 时，项目所有者或管理员可在指标已就绪、问卷尚未发布时收到 `data.published=false`。默认调用仍返回 404，已发布问卷的响应格式不变。项目管理者先显式生成问卷，再分享填写链接。问卷变更时保存各次发布的版本，按版本统计。再次生成问卷或添加题目时，建议带上最新的 `questionnaire_version`。获取历史未分版答卷时，在管理者的答案查询或 CSV 导出中使用 `questionnaire_version=legacy`。

| 方法 | 路径 | 权限 | 查询参数 | 用途及请求要点 |
| --- | --- | --- | --- | --- |
| GET | `/api/agent/workflow/questionnaire/list` | 登录 | — | 列出可管理的问卷及生成状态。可检查 `needs_generation`、`indicator_changed` 和 `submission_count`。 |
| POST | `/api/agent/workflow/questionnaire` | 项目 | — | 显式生成或发布问卷。`max_questions` 范围 1–100，`custom_indicator_ids` 可指定指标。 |
| POST | `/api/agent/workflow/questionnaire/add-open-question` | 项目 | — | 添加自定义题，传 `question_text` 和 `question_type`。选择题还需 `options`，可设置 `required`。 |
| GET | `/api/agent/workflow/{session_id}/questionnaire` | 可匿名 | `questionnaire_version`、`allow_unpublished` | 读取指定版本或当前问卷，返回 `data.questionnaire` 与 `data.questionnaire_version`。登录后可取 `my_answers` 和 `is_submitted`。 |
| POST | `/api/agent/workflow/questionnaire/submit` | 可匿名 | — | 提交 `session_id`、`questionnaire_version`、`submission_id`、`answers`，支持匿名填写。 |
| GET | `/api/agent/workflow/{session_id}/questionnaire/answers` | 项目 | `questionnaire_version` | 管理者查看 `data` 中的答案、顶层 `summary.questions`、`versions` 和 `legacy_answer_count`。 |
| GET | `/api/agent/workflow/{session_id}/questionnaire/answers/export` | 项目 | `questionnaire_version` | 下载指定版本的 CSV 答案。 |
| DELETE | `/api/agent/workflow/questionnaire/{session_id}` | 项目 | — | 删除该项目问卷及关联答卷。 |
| POST | `/api/agent/workflow/questionnaire/batch-delete` | 登录 | — | 用 `session_ids` 批量删除有权管理的问卷。 |

**POST `/api/agent/workflow/questionnaire/submit`** 示例中的版本号和题号均应取自实际问卷。单选和量表用从 0 开始的 `selected_level_index`，多选用不重复的整数数组 `selected_option_indices`，开放题用 `text_answer`。题目内容及类型以服务端发布的版本为准。

```json
{
  "session_id": "example-project",
  "questionnaire_version": "example-version",
  "submission_id": "answer_82rL",
  "answers": [
    {"question_id": "q1", "selected_level_index": 1},
    {"question_id": "q2", "selected_option_indices": [0, 2]},
    {"question_id": "q3", "text_answer": "建议增加实操环节"}
  ]
}
```

同一份答卷重试时沿用原 `submission_id`，最多 64 个英文字母、数字、下划线或连字符。相同提交成功重放时返回 `data.reused=true`。同一提交标识换用不同答案会冲突。登录用户按账号和问卷版本识别已有提交，匿名答卷依赖提交标识去重。

## 评分与分析

| 方法 | 路径 | 权限 | 查询参数 | 用途及请求要点 |
| --- | --- | --- | --- | --- |
| GET | `/api/agent/workflow/{session_id}/indicators-for-scoring` | 项目 | — | 读取指标、已有评分和 `score_version`。 |
| POST | `/api/agent/workflow/generate-indicator-analysis` | 项目 | — | 用 `indicator_id` 和 `score_inputs` 生成单项分析。 |
| POST | `/api/agent/workflow/save-indicator-scores` | 项目 | — | 批量保存非空 `scores`，每项至少传 `indicator_id`、`full_score` 和 `actual_score`。 |
| GET | `/api/agent/workflow/{session_id}/extract-deductions` | 项目 | — | 从项目提取扣分点。 |
| POST | `/api/agent/workflow/confirm-deductions` | 项目 | — | 保存 `selected_points` 和补充的 `manual_problems`。 |
| POST | `/api/agent/workflow/{session_id}/verify-logic` | 项目 | — | 校验项目逻辑一致性。 |
| GET | `/api/agent/workflow/{session_id}/score-summary` | 项目 | `excellent`、`good`、`medium` | 查询得分、等级和指标处置结果。查询阈值仅供当次预览。 |
| POST | `/api/agent/workflow/reorder-indicators` | 项目 | — | 用 `level`、`from_index`、`to_index` 调整同级指标顺序，下级需提供父级位置。 |

修改评分、调整指标、确认扣分点、生成分析或导入指标模板时，建议带上读取到的 `score_version`。保存评分时实际分不能高于满分。遇到 409，重新获取指标和当前评分，再核对本地修改。

`score-summary` 返回的 `data.disposition` 是逐指标处置台账。`counts` 按处置状态统计数量，`accepted_score` 汇总已采纳分数。`anchor_weak` 表示能定位到原文行，但该行未进入本步骤检索证据，留给人工确认，不计入总分。

## 报告组装与导出

| 方法 | 路径 | 权限 | 查询参数 | 用途及请求要点 |
| --- | --- | --- | --- | --- |
| GET | `/api/agent/workflow/{session_id}/report` | 项目 | — | 读取当前报告正文和 `revision`。 |
| POST | `/api/agent/workflow/save-report` | 项目 | — | 保存 `content`，使用报告的 `revision` 检查覆盖冲突。 |
| GET | `/api/agent/workflow/{session_id}/modules` | 项目 | — | 读取第 12 步模块列表及模块集的 `revision`。 |
| POST | `/api/agent/workflow/generate-module` | 项目 | — | 指定 `module_key` 生成模块内容，可指定 `module_name`。 |
| POST | `/api/agent/workflow/add-custom-module` | 项目 | — | 传 `module_key`、`module_name` 及 `content` 新增模块。 |
| POST | `/api/agent/workflow/update-module-content` | 项目 | — | 用 `module_key`、`module_name` 及 `content` 更新模块。 |
| POST | `/api/agent/workflow/delete-module` | 项目 | — | 指定 `module_key` 删除模块。 |
| GET | `/api/agent/workflow/{session_id}/report-order` | 项目 | — | 获取最终报告的章节顺序、启用状态和内容可用性。 |
| POST | `/api/agent/workflow/report-order` | 项目 | — | 用 `sections` 保存章节顺序。保留管理员锁定的配置，至少启用一章。 |
| POST | `/api/agent/workflow/assemble-report` | 项目 | — | 用 `show_title`、`include_sections` 和报告 `revision` 组装正文，检查返回的 `draft`。 |
| POST | `/api/agent/workflow/{session_id}/format-check` | 项目 | — | 对当前报告执行格式检查。 |
| GET | `/api/agent/workflow/{session_id}/export-style` | 项目 | — | 读取项目已保存的导出样式。 |
| POST | `/api/agent/workflow/export-style` | 项目 | — | 保存 `font_family`、`font_size`、`line_spacing` 和 `page_margin`。 |
| POST | `/api/agent/workflow/export` | 项目 | — | 导出整份报告，可传 `format`、`style_mode` 与报告 `revision`。 |
| POST | `/api/agent/workflow/export-step` | 项目 | — | 导出指定 `step_number`（1–14），第 14 步按整份报告处理。 |
| GET | `/api/agent/download/{file_name}` | 登录 | — | 使用导出结果中的 `file_name` 下载文件，须携带访问令牌。 |

模块操作使用模块列表的 `revision`，报告保存、组装与整份导出使用报告正文的 `revision`。组装结果若为 `draft=true`，项目还有上游步骤需要复核，返回的 `report` 仅供预览。复核完毕后重新组装，确认 `draft=false` 再导出。

**POST `/api/agent/workflow/export`** 使用 `word` 或 `pdf`。`style_mode=saved` 使用已保存的排版，`classic` 使用经典样式。内容模板在工作流启动时设置。

```json
{"session_id": "example-project", "format": "word", "style_mode": "saved"}
```

用户、项目、导出目标、正文、排版和格式等相同时，默认 10 分钟内可复用生成结果，`data.reused` 标明是否命中。先读取 `data.file_name`，再使用下载接口。导出遇到 409 时检查报告版本、复核状态和质量提示。响应头 `X-Export-Blocked: 1` 表示质量检查阻止导出。`force=true` 仅用于确认质量提示后的导出，不能绕过未复核步骤或报告版本冲突。

## 客户端 `/api/client`

### 个人资料、项目与通知

| 方法 | 路径 | 权限 | 查询参数 | 用途及请求要点 |
| --- | --- | --- | --- | --- |
| GET | `/api/client/me` | 登录 | — | 读取本人账号资料。 |
| PUT | `/api/client/profile` | 登录 | — | 用 `username` 更新用户名。 |
| POST | `/api/client/avatar` | 登录 | — | 通过表单 `file` 上传 PNG、JPEG、GIF 或 WebP，最多 5 MiB、1600 万像素。 |
| PUT | `/api/client/password` | 登录 | — | 用 `old_password`、`new_password` 修改密码。 |
| DELETE | `/api/client/account` | 登录 | — | 注销本人账号并清除关联数据。存在运行任务时返回 409。 |
| GET | `/api/client/token-stats` | 登录 | — | 读取个人用量统计。 |
| GET | `/api/client/dashboard` | 登录 | — | 读取仪表盘汇总。 |
| GET | `/api/client/activity` | 登录 | `limit` | 查询最近活动。 |
| GET | `/api/client/reports` | 登录 | `page`、`page_size`、`q`、`status`、`sort`、`include_review` | 查询本人项目和报告。返回数组 `data` 及顶层 `page`、`page_size`、`total`、`summary`。 |
| DELETE | `/api/client/reports/{session_id}` | 登录 | — | 删除本人项目及关联报告和问卷数据。 |
| POST | `/api/client/reports/batch-delete` | 登录 | — | 传入 `session_ids` 批量删除项目。 |
| GET | `/api/client/notifications` | 登录 | `limit`、`unread_only` | 获取通知列表，可用 `unread_only=true` 只读未读通知。 |
| PUT | `/api/client/notifications/{notification_id}/read` | 登录 | — | 标记指定通知为已读。 |
| PUT | `/api/client/notifications/read-all` | 登录 | — | 全部标记为已读。 |
| DELETE | `/api/client/notifications/{notification_id}` | 登录 | — | 删除本人指定通知。 |
| DELETE | `/api/client/notifications` | 登录 | — | 清空本人通知。 |

项目列表默认兼容全量读取。分页时从 `page=1` 开始，指定 `page_size`（1–100）。`q` 匹配项目名称，`status` 使用状态码，`sort` 可选 `updated`、`oldest`、`name` 或 `created`。只需要选择项目时可传 `include_review=false` 跳过逐项质量检查。项目行中的 `status_code` 是状态码，`status` 是显示用的中文名称。

### 聊天

| 方法 | 路径 | 权限 | 查询参数 | 用途及请求要点 |
| --- | --- | --- | --- | --- |
| GET | `/api/client/ai/chat-status` | 公开 | — | 查询聊天功能是否启用，读取 `data.enabled`。 |
| GET | `/api/client/ai/models` | 登录 | — | 查询聊天可用模型。 |
| GET | `/api/client/ai/conversations` | 登录 | — | 列出本人对话及最近使用的上下文。 |
| POST | `/api/client/ai/conversations` | 登录 | — | 新建空对话，可指定 `title`。 |
| GET | `/api/client/ai/conversations/{conversation_id}` | 登录 | — | 读取对话及历史消息、来源和用量。 |
| PUT | `/api/client/ai/conversations/{conversation_id}` | 登录 | — | 用非空 `title` 重命名对话，最多 200 字。 |
| DELETE | `/api/client/ai/conversations/{conversation_id}` | 登录 | — | 删除本人对话及其消息。 |
| POST | `/api/client/ai/chat` | 登录 | — | 发送消息，返回完整回复和更新后的会话信息。 |
| POST | `/api/client/ai/chat/stream` | 登录 | — | 发送消息，以 SSE 返回增量文本及最终结果。 |
| POST | `/api/client/ai/voice-chat` | 登录 | — | 提交已识别的文本，表单字段 `text` 必填，多个文件重复传 `file_paths`。 |

**POST `/api/client/ai/chat`** 与聊天流接口共用请求体。`message` 最多 16000 字，`model` 省略时采用默认模型。省略 `conversation_id` 可在成功后创建对话，后续提问传入返回的编号。语音接口接收识别出的文本，沿用同一套上下文、权限和用量规则。

```json
{
  "message": "概括这份报告中扣分最多的两项，并列出依据。",
  "context_mode": "project",
  "workflow_session_id": "example-project",
  "request_id": "chat_81c4"
}
```

| `context_mode` | 检索范围 |
| --- | --- |
| `project` | 必填本人项目的 `workflow_session_id`。优先使用已保存的报告正文，包括人工修订稿。可附加本人上传的资料。 |
| `files` | 仅用 `file_paths` 引用 1–5 个本人上传的文件，传上传结果中的相对文件名。 |
| `none` | 不检索项目或上传资料。请省略 `workflow_session_id` 和 `file_paths`。 |
| `auto` | 自动选择本人最近更新的已完成项目。 |

续聊时省略所有来源字段会沿用上一轮来源。切换来源时只使用匹配的历史轮次。回复结果包括 `conversation_id`、`reply`、`model`、`references`、`usage` 和本次使用的来源。上游未报告用量时 `usage` 为 `null`。

聊天请求体中的 `request_id` 是客户端生成的幂等标识，最多 64 个英文字母、数字或 `_:-`。同一账号用相同标识重发相同请求可复用已完成回复，`reused=true`，不会重复计量。改问新问题时换用新标识。同一对话已有回复生成中，或相同标识对应不同内容时返回 409。取消或失败时，未完成的问答不会单独写入历史。断线时若服务端已提交完整结果，先查询会话或用原标识重试。HTTP 响应头 `X-Request-ID` 只用于本次请求的故障排查。

## 管理端 `/api/admin`

### 账号、审计与工作流

| 方法 | 路径 | 权限 | 查询参数 | 用途及请求要点 |
| --- | --- | --- | --- | --- |
| GET | `/api/admin/me` | 管理员 | — | 获取管理员本人信息。 |
| PUT | `/api/admin/me/password` | 管理员 | — | 用 `old_password`、`new_password` 修改密码，同时换发两种令牌。 |
| GET | `/api/admin/dashboard` | 管理员 | — | 查询管理端仪表盘。 |
| GET | `/api/admin/users` | 管理员 | `page`、`page_size`、`search`、`role`、`sort` | 分页检索用户。默认每页 20 条，最多 100 条。 |
| POST | `/api/admin/users` | 管理员 | — | 用 `username`、`password` 创建账号，可传 `phone`、`role`。首次登录须改密。 |
| GET | `/api/admin/users/options` | 管理员 | `role`、`search`、`limit` | 查询用户选择器的候选项。 |
| GET | `/api/admin/users/{user_id}` | 管理员 | — | 读取用户信息和使用统计。 |
| PUT | `/api/admin/users/{user_id}` | 管理员 | — | 更新 `username`、`phone`、`is_active` 或重置 `password`。 |
| DELETE | `/api/admin/users/{user_id}` | 管理员 | — | 禁用普通账号，保留关联数据。 |
| POST | `/api/admin/users/{user_id}/deactivate` | 管理员 | — | 注销普通账号并清除关联数据。请先确认目标用户。 |
| GET | `/api/admin/audit-logs` | 管理员 | `page`、`page_size`、`action`、`user_id`、`start_date`、`end_date` | 按操作、用户及日期筛选审计记录。 |
| GET | `/api/admin/audit-logs/summary` | 管理员 | — | 读取审计汇总。 |
| GET | `/api/admin/audit-logs/export` | 管理员 | `action`、`user_id`、`start_date`、`end_date` | 按审计列表相同的筛选条件导出 CSV，响应头含 `X-Export-Total`。 |
| GET | `/api/admin/workflows` | 管理员 | `page`、`page_size`、`status` | 按状态分页查看工作流。 |
| GET | `/api/admin/workflows/{session_id}` | 管理员 | — | 读取工作流详情和运行进度。 |
| GET | `/api/admin/workflows/{session_id}/content` | 管理员 | `step` | 查看工作流正文。必传 `step`（1–14），每次读取写入审计记录。 |
| POST | `/api/admin/workflows/{session_id}/fail` | 管理员 | — | 将卡住的非终态工作流标记为失败。已进入终态时拒绝操作。 |

### 模型、设置与统计

| 方法 | 路径 | 权限 | 查询参数 | 用途及请求要点 |
| --- | --- | --- | --- | --- |
| GET | `/api/admin/models` | 管理员 | — | 列出模型配置，仅展示掩码密钥。 |
| POST | `/api/admin/models` | 管理员 | — | 新增模型。必填 `platform` 和 `model_name`，`model_id` 缺省时使用模型名称，自定义服务须提供 `api_base_url`。 |
| PUT | `/api/admin/models/{model_id}` | 管理员 | — | 更新模型配置。变更服务地址时需重新提供对应密钥。 |
| POST | `/api/admin/models/{model_id}/default` | 管理员 | — | 设为默认模型。 |
| POST | `/api/admin/models/{model_id}/test` | 管理员 | — | 实际调用模型进行连通性测试，可能产生费用。 |
| PATCH | `/api/admin/models/{model_id}/toggle` | 管理员 | — | 用 `is_enabled` 启用或禁用模型。 |
| DELETE | `/api/admin/models/{model_id}` | 管理员 | — | 删除模型配置。 |
| GET | `/api/admin/settings` | 管理员 | — | 读取系统设置、聊天开关、等级阈值和备用模型。 |
| POST | `/api/admin/settings/fallback-models` | 管理员 | — | 用 `models` 设置有序的备用模型列表，最多两个。 |
| POST | `/api/admin/settings/ai-chat-toggle` | 管理员 | — | 用 `ai_chat_enabled` 控制聊天可用性。 |
| POST | `/api/admin/settings/rating-thresholds` | 管理员 | — | 保存评分阈值 `excellent`、`good`、`pass`。 |
| GET | `/api/admin/token-stats` | 管理员 | — | 查看用量趋势与分布。 |
| GET | `/api/admin/ai-chat-stats` | 管理员 | — | 查看聊天使用统计。 |

### 提示词、知识库与模块

| 方法 | 路径 | 权限 | 查询参数 | 用途及请求要点 |
| --- | --- | --- | --- | --- |
| GET | `/api/admin/prompts` | 管理员 | `step_number`、`indicator_level`、`dimension`、`parent_indicator` | 筛选提示词列表。 |
| GET | `/api/admin/prompts/defaults` | 管理员 | — | 读取各步骤的默认提示词，供对照预览。 |
| GET | `/api/admin/prompts/{prompt_id}` | 管理员 | — | 读取提示词详情。 |
| PUT | `/api/admin/prompts/{prompt_id}` | 管理员 | — | 更新 `prompt_content`，可附 `change_log` 和 `expected_version`。 |
| POST | `/api/admin/prompts/granular` | 管理员 | — | 新增细分提示词，传入 `step_number`、`step_name` 和 `prompt_content`。 |
| PUT | `/api/admin/prompts/{prompt_id}/granular` | 管理员 | — | 更新细分提示词，可附 `expected_version`。 |
| GET | `/api/admin/prompts/{prompt_id}/versions` | 管理员 | — | 查看版本摘要。 |
| GET | `/api/admin/prompts/{prompt_id}/versions/{version}` | 管理员 | — | 读取指定版本的正文。 |
| POST | `/api/admin/prompts/{prompt_id}/rollback/{version}` | 管理员 | `expected_version` | 将指定版本恢复为一个新版本，保留历史记录。 |
| POST | `/api/admin/prompts/{prompt_id}/reset` | 管理员 | `expected_version` | 恢复系统默认提示词。 |
| DELETE | `/api/admin/prompts/{prompt_id}` | 管理员 | `expected_version` | 删除自定义提示词。 |
| GET | `/api/admin/knowledge` | 管理员 | `page`、`page_size`、`step_number`、`category`、`parent_indicator` | 按步骤、分类和上级指标组合筛选。上级指标按名称匹配，空值忽略。列表返回上级指标和正文预览。 |
| GET | `/api/admin/knowledge/{kb_id}` | 管理员 | — | 读取完整正文、分类、步骤、指标层级、上级指标和启用状态。 |
| POST | `/api/admin/knowledge` | 管理员 | — | 提交 `name`、`content`，可带 `category`、`step_number`、`indicator_level`、`parent_indicator`（最多 200 字）及 `is_active`。 |
| PUT | `/api/admin/knowledge/{kb_id}` | 管理员 | — | 按新增条目的格式更新。省略 `parent_indicator` 保留原上级指标，显式传 `null` 或空白字符串清空它。 |
| PUT | `/api/admin/knowledge/{kb_id}/granular` | 管理员 | — | 与普通更新共享字段和上级指标保留规则，另写操作记录。 |
| POST | `/api/admin/knowledge/bulk` | 管理员 | — | 用 `items` 批量导入，支持 `parent_indicator` 和 `skip_existing`。上级指标超长的行列入 `data.failed`，其余有效行可正常导入。 |
| DELETE | `/api/admin/knowledge/{kb_id}` | 管理员 | — | 删除知识条目。 |
| GET | `/api/admin/step-config` | 管理员 | — | 查看提示词、知识库与模块序列的步骤配置摘要。 |
| GET | `/api/admin/module-sequences` | 管理员 | `step_number` | 读取步骤的模块顺序。 |
| POST | `/api/admin/module-sequences` | 管理员 | — | 传入 `step_number`、`module_key`、`module_name` 新建模块配置。 |
| PUT | `/api/admin/module-sequences/batch` | 管理员 | — | 用 `modules` 批量更新顺序、可见性和客户端编辑权限。 |
| DELETE | `/api/admin/module-sequences/{module_id}` | 管理员 | — | 删除模块配置。 |

更新提示词时把 `expected_version` 放入请求体，回滚、恢复默认值或删除时通过查询参数传入。版本冲突后请先查看新的版本记录。

### 通知、服务健康与清理

| 方法 | 路径 | 权限 | 查询参数 | 用途及请求要点 |
| --- | --- | --- | --- | --- |
| POST | `/api/admin/notifications` | 管理员 | — | 发送 `title`、`content`。**省略 `user_ids` 或传空数组会发给全部普通用户**。 |
| GET | `/api/admin/notifications` | 管理员 | `page`、`page_size` | 分页查询已发送通知。 |
| DELETE | `/api/admin/notifications/{notification_id}` | 管理员 | — | 按编号撤回单条通知。 |
| POST | `/api/admin/notifications/batch-withdraw` | 管理员 | — | 用 `ids` 批量撤回，也可按 `title` 筛选。两者一起传时取交集。 |
| DELETE | `/api/admin/notifications/by-title` | 管理员 | `title` | 撤回同一标题的所有通知，须传 `title`。 |
| GET | `/api/admin/system-health` | 管理员 | — | 查看进程、数据库、磁盘与后台任务的健康状态。 |
| GET | `/api/admin/file-stats` | 管理员 | — | 查看文件存储统计。 |
| GET | `/api/admin/cleanup/preview` | 管理员 | `retention_days` | 预览清理范围，取得 `plan_id`。只读操作。 |
| POST | `/api/admin/cleanup/execute` | 管理员 | — | 按 `retention_days` 和预览结果的 `plan_id` 执行清理，检查返回的 `errors`。 |
| POST | `/api/admin/cleanup/fix-failed` | 管理员 | `max_age_hours` | 将长期未更新且无活动线程的运行中工作流标记为失败。`max_age_hours` 可选 1–168，默认 24。 |

保留天数 `retention_days` 为 1–365 的整数，默认 90。执行前先预览，确认范围后传递同样的天数及原 `plan_id`。候选数据发生变化时返回 409，需要重新预览。兼容旧调用允许省略 `plan_id`，此时会直接使用执行时的候选集合。清理或注销成功后若 `data.errors` 非空，数据库变更已提交，仍有文件或缓存待检查。

## SSE 流式协议

两种流都使用 `text/event-stream`，客户端需携带访问令牌，按空行拆分完整帧并忽略注释。请求在流建立前被拒绝时，先按 HTTP 状态读取错误响应。代理需允许分块传输，服务端设置 `X-Accel-Buffering: no`。

### 工作流事件流

工作流事件类型在 `data` 的 JSON 字段 `event` 中，`id` 对应同一工作流的 `seq`。一个步骤完成帧与一个心跳注释帧示例如下。

```text
id: 42
data: {"event":"step_complete","session_id":"example-project","seq":42,"step_number":3,"step_name":"指标体系","content":"示例正文","version":1,"timestamp":"2026-01-01T10:00:00Z"}

: ping 1767261600000

```

- `step_start` 标记步骤开始。`token_delta` 用 `delta` 追加草稿，`replace=true` 时替换草稿。`step_complete` 提供正文和版本，以此覆盖草稿并按步骤版本去重。
- `token_update` 可带 `estimated=true`。`questionnaire_ready` 表示已有建卷所需的指标，此时可显式调用问卷生成接口。
- `waiting_approval` 表示需要审批，`paused` 表示主动暂停。`complete` 表示本轮完成，`error` 中的 `status` 和 `message` 描述失败、取消或中断。
- 保存最近处理的事件编号。重连时向原会话的 GET 流接口发送 `Last-Event-ID`，忽略已处理过的编号。如果重放窗口已过期，服务端可根据状态补发步骤快照，`resumed=true` 标识恢复的正文。遇到 `interrupted` 时先查状态，再决定是否重试。

### 聊天事件流

聊天使用标准的 SSE `event:` 行标注事件类型。`delta` 的 `data.text` 是本次增量。`done` 的 `data` 与同步聊天响应中的 `data` 结构相同，使用最终 `reply` 覆盖拼接文本。`error` 的 `data.status` 和 `data.detail` 表示失败。连接在收到 `done` 前中断时，不要将已显示的增量视为完整答复。

```text
event: delta
data: {"text":"根据当前报告"}

```

## 本轮兼容接口补充

- `GET /api/agent/status` 的 database 为实际数据库方言。langsmith 取 configured 或 disabled，只说明追踪配置。数据库就绪应查 `/ready`。
- `POST /api/agent/chat` 仍支持不传 session_id 开始新会话。后续请求携带首次成功结果的会话标识。空输入 422，并发写同一会话 409。模型调用失败 502，记忆持久化失败 500。服务不会把供应商异常原文当作回答。无上报时的估算不记入实扣用量。
- `GET /api/agent/workflow/{session_id}/quality` 按已保存内容检查，读取 verdict、flags、verified、unavailable 和 review_required。partial 或 unknown 不能当作已验证通过。此请求不调用模型。
- `POST /api/agent/workflow/{session_id}/perspective` 传 `{"perspective":"audit"}`。支持 finance、congress、audit、management、third_party。已有步骤 7 或 9 内容时，使用项目模型生成预览并记录实际用量。返回 session_id、perspective、perspective_name、analysis。未配置凭据 503，未知视角 422，未返回有效内容 502。前端“质量与视角”仅在主动点击生成时调用。
