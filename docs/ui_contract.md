# 前端页面与交互契约

前端由原生 HTML、CSS 和 JavaScript 组成。后端的页面映射见 [backend/main.py](../backend/main.py)，`/static/` 下的路径相对于 [frontend](../frontend/)。新增页面、拆分脚本或移动控件时，先核对页面加载顺序和具体操作，再执行文末测试。

## 入口和加载顺序

所有页面都先加载 `shared/config.js`，再加载 `shared/api.js`。脚本使用浏览器的普通脚本作用域。带 `defer` 的入口会在同步脚本执行完、文档解析后运行。表内列出额外依赖，文件路径都相对于 `frontend/`。

| 页面 | 可直接打开的路径 | 入口与依赖 |
|---|---|---|
| 首页 | `/` | `index.html` 的内联脚本处理移动导航和登录后的入口。登录与注册分别链接到 `/login` 和 `/login?tab=register`。 |
| 登录、注册 | `/login` | `login/app.js` 处理表单验证、重复提交、角色与首次改密跳转。 |
| 工作台 | `/client/#dashboard` | `shared/store.js`、`shared/ui.js`、工作流公共模块、`report/markdown.js`、`questionnaire/form.js` 和工作台业务脚本在 `client/app.js` 前加载。页面样式包括 `client/workspace.css`、`client/chat.css` 和 `client/surveys.css`。 |
| 管理后台 | `/admin#dashboard` | `admin/app.js` 通过 `/api/admin/me` 核实权限。导航的 `data-page` 与 `PAGE_LOADERS` 对应，包含用户、模型、提示词、知识库、工作流、审计和清理等 17 个模块。 |
| 独立工作流 | `/workflow?session=<sid>` | `shared/ui.js`、工作流公共模块与 `workflow/session.js` 在 `workflow/app.js` 前加载。新建项目可直接进入 `/workflow`。 |
| 报告编辑 | `/report?session=<sid>` | `shared/ui.js`、`report/markdown.js`、`report/download.js` 在 `report/app.js` 前加载。返回入口为 `/client/#reports`。 |
| 独立填写 | `/questionnaire?session=<sid>&version=<版本>` | `questionnaire/form.js`、`questionnaire/form.css` 和 `questionnaire/page.css` 配合 `questionnaire/app.js`。无版本参数时查询当前发布版。 |

`<sid>` 表示项目会话 ID，实际跳转要编码查询参数。工作台内直达已有项目可用 `/client/?session=<sid>#performance`。登录后的回跳要经过 `WBApi.safeRedirect` 校验。`WBApi.setSession` 根据“记住我”选择本地存储或会话存储，退出调用 `WBApi.clearAuth` 清理身份与关联缓存。管理员首次改密在后台处理，普通用户进入工作台设置。

## 工作台操作

工作台由 `client/app.js` 的 `TAB_MODULES` 挂载页面。标签切换、刷新、浏览器前进和后退应显示同一目标区域。账号设置从用户菜单进入。

| 标签 | 入口脚本 | 用户可核对的行为 |
|---|---|---|
| `#dashboard` | `client/projects.js` | 项目数、已完成工作流、对话数、Token 和最近活动来自接口，手动刷新会重新读取。 |
| `#performance` | `client/evaluation.js`、`client/step-editor.js` | 选择项目、评价视角、模型与参数，上传材料，观察或控制工作流，核对步骤证据。可编辑步骤提供 AI 草稿预览、人工修改、历史版本和回滚。 |
| `#reports` | `client/projects.js` | 按名称、状态、排序和页码查询项目。报告卡提供查看步骤、项目问答和符合条件的正文编辑与导出入口。删除项目需确认，并会影响关联问卷和历史记录。 |
| `#questionnaire` | `client/surveys.js` | 列表筛选、整卡打开、填写、增题、分版本统计和 CSV 导出。勾选、删除操作不会触发打开。 |
| `#ai-chat` | `client/chat.js` | 新建、切换、改名、删除会话，选择项目、附件和模型，发送或中止生成。语音输入还取决于浏览器能力及麦克风权限。 |
| `#settings`、`#help` | `client/app.js`、`client/index.html` | 修改用户名、头像和密码，查看用量与帮助。注销账号需再次确认。 |

动态值进入 HTML 文字和属性前使用 `WBUI.esc`，直接创建节点时优先写入 `textContent`。项目名、模型名和会话 ID 通过 `dataset` 或已绑定的监听器传递。工作台和后台各自的 `data-act` 由本页委托表分派。问卷卡片和共享确认框各自绑定局部监听器。

## 两个工作流入口

- `shared/workflow-controller.js` 和 `shared/workflow-steps.js` 提供事件读取、状态及阅读位置处理。`workflow/panels.js` 在页面的 `#workflow-tool-panels` 挂载后执行，复用 `workflow/panels.css`、`workflow/tools.js`、`workflow/scoring.js` 和 `workflow/assembly.js`。报告下载共用 `report/download.js`。
- 新建工作流只发一次 `POST /api/agent/workflow/start-stream`。断线后以最新事件序号通过 `GET /api/agent/workflow/{sid}/stream` 续读，必要时使用 `/status` 查询状态。重复或过期帧不应再次追加。恢复快照的 `token_delta.replace=true` 会替换当前步骤草稿。
- 查看其他步骤或上翻阅读时保留位置，用户可以选择跟随进度。`pausing` 表示已请求在当前步骤结束后暂停。`paused` 可按服务端返回的资格继续，`awaiting_approval` 等待人工通过或退回。失败时按 `retryable` 提供重试。
- 评分表区分未核实的空白和明确填写的零分。模板导入、排序和评分写入使用读取时的 `score_version`。步骤正文使用 `version`，报告与基本情况模块使用各自的 `revision`。出现版本冲突时保留用户输入，先核对新版再提交。
- 报告编辑器读取 `GET /api/agent/workflow/{sid}/report` 的完整正文。步骤摘要仅供参考。修改后导出会先保存，保存失败时中止下载。导出用服务器已保存的样式，下载前核对文件扩展名和 PDF 或 ZIP 文件头。待复核步骤和组装草稿应明确显示。
- 后台模板的“保存本机偏好”只影响本机。管理员确认“应用到新会话”后，支持的报告章节顺序与可见性才会进入新项目配置。提示词写入按 `expected_version` 检查冲突。数据清理先预览，执行时使用同一份 `plan_id` 和保留天数。

## 问卷发布、填写与统计

工作台和独立工作流使用 `readProjectQuestionnaire` 请求 `GET /api/agent/workflow/{sid}/questionnaire?allow_unpublished=true`。有已发布问卷时直接打开。尚未发布且允许生成时返回 `data.published=false`，用户确认后才会提交生成请求。兼容旧服务明确提示未生成的 404。其他读取错误应显示原因，不能据此发布。

独立填写页只读取已发布版本。两处填写入口共用 `QuestionnaireForm` 的题型、进度和必答校验。提交携带 `questionnaire_version` 和 `submission_id`，重试同一答卷沿用原批次。工作台切换标签时保留未提交的本地输入，切换项目需确认是否放弃。已提交的版本只读。统计和 CSV 下载按选定版本读取，历史未分版答案单独查看。

## 复测

在项目根目录使用已安装 pytest 的 Python 环境以及 Node.js。以下命令仅覆盖本地前端，不需要真实模型、业务库或账号。

```powershell
python -m pytest --noconftest -q tests/test_frontend_contract.py tests/test_client_markup.py tests/test_admin_markup.py tests/test_admin_theme.py
python tests/_mutate_frontend_contract.py
node --test tests/test_*.cjs
```

- [静态契约](../tests/test_frontend_contract.py) 从 HTML 跟踪本地脚本、样式和图标，检查重复 ID、DOM 引用、内联事件、动作表、按钮名称、表单标签、对话框及 ARIA 目标。客户端和后台的标记检查补充转义与事件约束。
- [变异检查](../tests/_mutate_frontend_contract.py) 先验证原始断言，再在内存副本中逐项破坏查询、引用、导航、按钮与对话框。只有对应断言能识别改动才计为检出。原文件全程只读。
- [渲染测试](../tests/test_client_rendering.cjs) 按工作台页面脚本顺序检查带引号和 HTML 字符的项目、会话、问卷和资料名称。其他 Node 测试覆盖登录、独立页、后台、工作流流式事件、聊天、问卷等交互。
- 静态规则无法确认每个动态 ID 是否实际渲染，Node 测试中的 DOM 与网络替身也无法验证真实布局、浏览器焦点移动、文件内容和服务端写入。浏览器验收按仓库 AGENTS 指引使用 gstack `/browse`，在隔离数据上检查键盘操作、移动端布局、断线恢复、冲突保稿、提交后刷新和实际下载。

## 历史修复

批次 49 删除了仍指向旧 `#wfFileList` 的 `renderWfFiles`、`handleWfFiles`、`removeWfFile`，并清理了 `setLayoutMode` 对缺失 `#wfLayoutLabel` 的访问。批次 55 扩展检查到工作流页后补齐 `#token-used`，用于显示真实用量。

## 质量检查与阅读位置

工作台与独立工作流使用同一个“质量与视角”面板。打开面板只调用质量检查，缺少的检查资料和触发的提示分别显示。生成视角分析前明确告知使用模型，返回时校验项目与视角并刷新用量。预览不改写步骤 9。窄屏下步骤列表局部横向滚动，切步或窗口缩放后将选中项移入可视区。同一步收到片段不会重置列表位置。正文上翻会保留阅读步骤，点击跟随后回到实际执行步骤。
