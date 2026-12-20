"""页面静态契约。检查实际加载的脚本、样式、DOM、事件和可访问性关联。

只分析静态标记、可确定的 JS 字面量与本项目的委托表。动态构造的节点、
键盘交互和焦点移动还需要页面运行测试和真实浏览器验收。
"""
import re
from collections import Counter
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import urlsplit

import pytest

FRONTEND = Path(__file__).resolve().parent.parent / "frontend"
PAGES = {
    "home": FRONTEND / "index.html",
    **{name: FRONTEND / name / "index.html" for name in
       ("login", "client", "admin", "workflow", "report", "questionnaire")},
}


class PageMarkup(HTMLParser):
    """避免把 data-id 当成 id，保留标签顺序、内联处理器和按钮的可见名称。"""

    def __init__(self, html: str):
        super().__init__()
        self.tags = []
        self.unnamed = []
        self.fields = []
        self.in_label = False
        self.button = None
        self.feed(html)
        self.close()

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        self.tags.append((tag, attrs))
        if tag == "button":
            self.button = [attrs, attrs.get("aria-label") or attrs.get("aria-labelledby") or ""]
        if tag == "label":
            self.in_label = True
        if tag in ("input", "textarea", "select") and not self.in_label:
            self.fields.append(attrs)

    def handle_data(self, data):
        if self.button:
            self.button[1] += data

    def handle_endtag(self, tag):
        if tag == "label":
            self.in_label = False
        if tag == "button" and self.button:
            attrs, name = self.button
            if not any(c.isalnum() for c in name):
                self.unnamed.append(attrs)
            self.button = None


def _asset_path(url: str):
    parsed = urlsplit(url)
    if parsed.netloc or parsed.scheme or not parsed.path.startswith("/static/"):
        return None
    path = (FRONTEND / parsed.path.removeprefix("/static/")).resolve()
    return path if path.is_relative_to(FRONTEND) else None


def _calls(handlers):
    return set(re.findall(r"(?<![\w.$-])([A-Za-z_$][\w$]*)\s*\(", "\n".join(handlers)))


def _id_refs(js):
    # 计入拆分模块的单参数 DOM 查询包装函数，以及采用相同 id 的取值函数。
    helpers = re.findall(
        r"(?:const|var|let)\s+([\w$]+)\s*=\s*\(?(\w+)\)?\s*=>\s*document\.getElementById\(\2\)", js
    )
    names = ["getElementById", "wfValue", *(re.escape(name) for name, _ in helpers)]
    refs = set(re.findall(
        r"""(?<![\w$])(?:%s)\(\s*['"]([^'"]+)['"]\s*[,)]""" % "|".join(names), js
    ))
    refs.update(re.findall(
        r"""(?<![\w.$])(?:bind|click|status|setLabel|setText|show|showTool)\(\s*['"]([\w-]+)['"]\s*[,)]""", js
    ))
    for selector in re.findall(r"""querySelector(?:All)?\(\s*['"]([^'"]+)['"]\s*\)""", js):
        refs.update(re.findall(r"(?:^|[\s,>+~])#([\w-]+)", selector))
    return refs


def analyze(path: Path) -> dict:
    html = path.read_text(encoding="utf-8")
    markup = PageMarkup(html)
    scripts = [attrs for tag, attrs in markup.tags if tag == "script" and attrs.get("src")]
    linked_assets = [a.get("href", "") for tag, a in markup.tags
                     if tag == "link" and {"icon", "stylesheet"}.intersection(a.get("rel", "").split())]
    sources = {}
    for script in scripts:
        file = _asset_path(script["src"])
        if file and file.is_file():
            sources[file.relative_to(FRONTEND).as_posix()] = file.read_text(encoding="utf-8")
    inline = re.findall(r"<script\b[^>]*>([\s\S]*?)</script>", html, flags=re.I)
    js = "\n".join([*inline, *sources.values()])
    # 两个入口共用的工具面板由一份静态 HTML 模板挂载，视为对应页面的组成部分。
    if "workflow/panels.js" in sources:
        markup = PageMarkup(html + "\n" + sources["workflow/panels.js"])
    markup_ids = [attrs["id"] for _, attrs in markup.tags if "id" in attrs]
    js_ids = set(re.findall(r"""(?<![\w:-])id=["']([\w-]+)["']""", js))
    js_ids.update(re.findall(r"""\.id\s*=\s*['"]([^'"]+)['"]""", js))
    inline_events = [value for _, attrs in markup.tags for key, value in attrs.items()
                     if key.startswith("on") and value]
    inline_events.extend(re.findall(r'\bon[a-z]+="([^"]+)"', js))
    funcs = set(re.findall(r"function\s+([A-Za-z_$][\w$]*)\s*\(", js))
    funcs.update(re.findall(
        r"(?:var|let|const)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:function\b|(?:\w+|\([^)]*\))\s*=>)", js
    ))
    return {
        "html": html, "js": js, "markup": markup, "sources": sources, "scripts": scripts, "links": linked_assets,
        "markup_ids": markup_ids, "all_ids": set(markup_ids) | js_ids,
        "refs": _id_refs(js + "\n" + "\n".join(inline_events)), "handlers": _calls(inline_events),
        "funcs": funcs,
    }


ANALYSIS = {name: analyze(path) for name, path in PAGES.items()}
HTML = ANALYSIS["client"]["html"]
JS = ANALYSIS["client"]["js"]
WJS = ANALYSIS["workflow"]["js"]
MARKUP_IDS = ANALYSIS["client"]["markup_ids"]
_CONTROL = {"if", "for", "while", "switch", "return", "typeof", "function", "alert", "confirm",
            "Number", "encodeURIComponent"}


@pytest.mark.parametrize("page", PAGES, ids=list(PAGES))
def test_every_referenced_id_exists(page):
    data = ANALYSIS[page]
    missing = sorted(data["refs"] - data["all_ids"])

    assert missing == [], f"{page} 这些 id 被取用但没有定义：{missing}"


@pytest.mark.parametrize("page", PAGES, ids=list(PAGES))
def test_markup_has_no_duplicate_ids(page):
    duplicates = sorted(key for key, count in Counter(ANALYSIS[page]["markup_ids"]).items()
                        if count > 1)

    assert duplicates == [], f"{page} 标记里有重复 id（getElementById 只会拿到第一个）：{duplicates}"


@pytest.mark.parametrize("page", PAGES, ids=list(PAGES))
def test_inline_handlers_are_defined(page):
    data = ANALYSIS[page]
    missing = sorted(data["handlers"] - data["funcs"] - _CONTROL)

    assert missing == [], f"{page} 这些内联事件函数没有定义：{missing}"


@pytest.mark.parametrize("page", PAGES)
def test_local_assets_and_dependency_order(page):
    data = ANALYSIS[page]
    scripts = data["scripts"]
    assert not any("async" in script for script in scripts), "异步脚本会破坏共享模块加载顺序"
    assets = [script["src"] for script in scripts] + data["links"]
    for url in assets:
        file = _asset_path(url)
        assert file and file.is_file() and file.stat().st_size, f"{page} 本地资源不可用 {url}"
    paths = [urlsplit(url).path for url in assets]
    assert len(paths) == len(set(paths)), f"{page} 重复加载同一资源"
    # 看实际执行顺序。defer 即便写在另一个普通脚本前面，仍会更晚执行。
    ordered = [urlsplit(s["src"]).path.removeprefix("/static/")
               for s in sorted(scripts, key=lambda item: "defer" in item)]
    assert {"shared/config.js", "shared/api.js"} <= set(ordered)
    assert ordered.index("shared/config.js") < ordered.index("shared/api.js")
    if page != "home":
        assert ordered[-1] == f"{page}/app.js"
    if page in ("client", "workflow"):
        assert {"shared/workflow-controller.js", "shared/workflow-steps.js", "report/download.js",
                "workflow/panels.js", "workflow/tools.js", "workflow/assembly.js", "workflow/scoring.js"} <= set(ordered)
        assert "/static/workflow/panels.css" in paths
        assert 'id="workflow-tool-panels"' in data["html"]
        assert data["html"].index('id="workflow-tool-panels"') < data["html"].index("/static/workflow/panels.js")
    if page in ("client", "questionnaire"):
        assert "questionnaire/form.js" in ordered
        assert "/static/questionnaire/form.css" in paths
    if page == "workflow":
        assert "workflow/session.js" in ordered
    if page == "report":
        assert {"report/markdown.js", "report/download.js"} <= set(ordered)
    if page == "client":
        assert {"shared/store.js", "shared/ui.js", "report/markdown.js", "client/projects.js",
                "client/evaluation.js", "client/step-editor.js", "client/surveys.js", "client/chat.js"} <= set(ordered)
        assert ordered.index("questionnaire/form.js") < ordered.index("client/surveys.js")
        assert ordered.index("client/evaluation.js") < ordered.index("client/step-editor.js")
        assert {"/static/client/workspace.css", "/static/client/chat.css", "/static/client/surveys.css"} <= set(paths)


@pytest.mark.parametrize("page", ["client", "admin"])
def test_delegated_actions_resolve_to_real_functions(page):
    data = ANALYSIS[page]
    app = data["sources"][f"{page}/app.js"]
    dispatcher = re.search(r"\bACTIONS\s*=\s*\{(.*?)\};", app, re.S)
    assert dispatcher and "ACTIONS[el.dataset.act]" in app
    declared = set(re.findall(r"""['"]([\w-]+)['"]\s*:\s*function\b""", dispatcher[1]))
    # 共享确认框有独立的本地监听器，不走页面的委托表。
    scripts = [source for name, source in data["sources"].items() if name != "shared/ui.js"]
    used = set(re.findall(r'data-act="([\w-]+)"', "\n".join([data["html"], *scripts])))
    assert used and used <= declared, f"{page} 缺少委托动作 {sorted(used - declared)}"
    missing = _calls([dispatcher[1]]) - data["funcs"] - _CONTROL
    assert not missing, f"{page} 委托动作调用了未定义的函数 {sorted(missing)}"


@pytest.mark.parametrize("page", PAGES)
def test_form_labels_and_aria_targets(page):
    data = ANALYSIS[page]
    markup = data["markup"]
    labels = {a["for"] for tag, a in markup.tags if tag == "label" and a.get("for")}
    ids = set(labels)
    for _, attrs in markup.tags:
        for key in ("aria-controls", "aria-describedby", "aria-labelledby"):
            if key in attrs:
                assert attrs[key] and attrs[key].strip(), (page, key, attrs)
                ids.update(attrs[key].split())
    for value in re.findall(r'\b(?:aria-(?:controls|describedby|labelledby)|for)="([\w -]+)"', data["js"]):
        ids.update(value.split())
    assert ids <= data["all_ids"], f"{page} 标签或 ARIA 指向不存在的控件 {sorted(ids - data['all_ids'])}"
    for field in markup.fields:
        if "hidden" in field or field.get("type") == "hidden" or "display:none" in field.get("style", "").replace(" ", ""):
            continue
        assert field.get("id") in labels or field.get("aria-label") or field.get("aria-labelledby"), (page, field)


@pytest.mark.parametrize("page", PAGES)
def test_buttons_have_names_and_keyboard_activation(page):
    data = ANALYSIS[page]
    assert not data["markup"].unnamed, f"{page} 未命名的按钮 {data['markup'].unnamed}"
    direct = set(re.findall(
        r"""(?:getElementById|byId)\(\s*['"]([\w-]+)['"]\s*\)\s*\.\s*addEventListener\(\s*['"]click['"]""",
        data["js"],
    ))
    direct.update(re.findall(r"""\bclick\(\s*['"]([\w-]+)['"]\s*,""", data["js"]))
    for tag, attrs in data["markup"].tags:
        if tag == "button" and not attrs.get("onclick") and attrs.get("type") != "submit":
            if not {"data-page", "data-guide", "data-act"}.intersection(attrs):
                assert attrs.get("id") in direct, f"{page} 按钮无点击处理器 {attrs}"
        if attrs.get("role") != "button" or tag == "button":
            continue
        assert attrs.get("tabindex") == "0", (page, attrs)
        key_handler = attrs.get("onkeydown")
        if not key_handler:
            app = data["sources"][f"{page}/app.js"]
            target = attrs.get("id")
            if page == "workflow" and target == "dropzone":
                assert "dropzone.addEventListener('keydown'" in app
                key_handler = app.split("dropzone.addEventListener('keydown'", 1)[1].split("});", 1)[0]
            else:
                assert "document.addEventListener('keydown'" in app
                assert '[role="button"][tabindex="0"]' in app
                assert "wf-upload-dropzone" not in attrs.get("class", "")
                key_handler = app
        assert "'Enter'" in key_handler and "' '" in key_handler and ".click()" in key_handler, (page, attrs)


def test_workspace_tabs_shortcuts_and_step_tools():
    client = ANALYSIS["client"]
    pages = {a["id"] for _, a in client["markup"].tags if "content-section" in a.get("class", "").split()}
    links = set(re.findall(r"switchTab\('([\w-]+)'", HTML))
    handlers = set(re.findall(r"""['"]?([\w-]+)['"]?\s*:\s*\{\s*mount\s*:""", client["sources"]["client/app.js"]))
    assert {"dashboard", "performance", "reports", "questionnaire", "ai-chat", "settings", "help"} <= pages
    assert pages == handlers == links
    guides = {a["data-guide"] for _, a in client["markup"].tags if "data-guide" in a}
    chat = client["sources"]["client/chat.js"]
    assert guides and "guides[el.dataset.guide]" in chat
    for guide in guides:
        assert re.search(rf"\b{re.escape(guide)}:\s*['\"]", chat)
    editor = client["sources"]["client/step-editor.js"]
    tools = re.search(r"const tools\s*=\s*\{(.*?)\};", editor, re.S)
    declared = re.search(r"const byStep\s*=\s*\{(.*?)\};", editor, re.S)
    assert declared
    actions = set(re.findall(r"\['[^']+',\s*'(\w+)'\]", declared[1]))
    assert tools and actions and "tools[name]()" in editor
    for action in actions:
        assert re.search(rf"\b{action}\b", tools[1]), action
        assert action in client["funcs"] or re.search(rf"\b{action}\s*:\s*\(", tools[1]), action


def test_admin_navigation_and_loaders_match():
    admin = ANALYSIS["admin"]
    links = [attrs["data-page"] for tag, attrs in admin["markup"].tags if "data-page" in attrs]
    registry = re.search(r"PAGE_LOADERS\s*=\s*\{(.*?)\};", admin["js"], re.S)
    assert registry and "navigateTo(item.dataset.page)" in admin["js"]
    handlers = dict(re.findall(r"""['"]([\w-]+)['"]\s*:\s*(\w+)""", registry[1]))
    assert len(links) >= 17 and len(links) == len(set(links))
    assert set(links) == handlers.keys()
    assert set(handlers.values()) <= admin["funcs"]


def test_dialog_titles_and_keyboard_bindings():
    home = ANALYSIS["home"]
    sheet = next(a for _, a in home["markup"].tags if a.get("id") == "mobileSheet")
    assert sheet.get("role") == "dialog" and sheet.get("aria-modal") == "true" and sheet.get("aria-label")
    assert "document.getElementById('closeMobileMenu').focus()" in home["js"]
    admin = ANALYSIS["admin"]["sources"]["admin/app.js"]
    assert admin.count("prepareDialog(ov)") >= 2  # 常规弹窗和首次改密弹窗
    assert "dialog.setAttribute('role','dialog')" in admin
    assert "dialog.setAttribute('aria-labelledby',title.id)" in admin
    assert "dialog.setAttribute('aria-modal','true')" in admin
    assert "modalOrigin.focus()" in admin
    shared = ANALYSIS["client"]["sources"]["shared/ui.js"]
    assert 'role="dialog" aria-modal="true" aria-labelledby="wbModalTitle"' in shared
    for action in ("ok", "cancel"):
        assert f"mask.querySelector('[data-act=\"{action}\"]')" in shared
        assert f"{action}Btn.addEventListener('click'" in shared
    for source in (home["js"], admin, shared):
        assert "addEventListener('keydown'" in source
        assert "'Escape'" in source and "'Tab'" in source and ".shiftKey" in source


@pytest.mark.parametrize("anchor", [
    "chatMessages", "promptTextarea", "aiModelSelect",
    "wfLayout", "wfFileZone", "wfProgress",
])
def test_key_anchors_still_exist(anchor):
    assert anchor in MARKUP_IDS


def test_comparison_panel_is_wired_into_the_step_panel():
    """面板本身是 JS 拼出来的，这里只查"有没有被挂到步骤面板上、有没有入口"。"""
    assert "inner+=buildComparisonPanel(sn)" in JS
    assert "function buildComparisonPanel(sn)" in JS
    # 批次 13：入口从内联 onclick 改成 data-act（避免把模型名拼进 JS 字符串）
    assert 'data-act="cmp-select"' in JS
    assert 'data-act="cmp-diff"' in JS
    assert 'onclick="selectCandidate(' not in JS
    assert 'onclick="showCandidateDiff(' not in JS
    assert 'onclick="showAllDiffs(' in JS


def test_workflow_page_loads_the_step_module_before_using_it():
    """顺序错了页面就整个不工作（`WorkflowSteps` 未定义），而浏览器只在控制台报错。

    脚本抽离后页面里全是 `<script src>`，顺序靠标签先后决定：
    共享模块必须排在页面自己的 app.js 之前。
    """
    html = ANALYSIS["workflow"]["html"]
    shared = html.index("/static/shared/workflow-steps.js")
    own = html.index("/static/workflow/app.js")

    assert shared < own, "app.js 排在了 workflow-steps.js 前面，运行时会拿不到 WorkflowSteps"
    for fn in ("statesFromStatus", "mergeStatus", "shouldAutoFollow", "stepIcon"):
        assert f"WorkflowSteps.{fn}" in WJS, f"{fn} 没接上，模块白加了"


def test_workflow_step_list_has_its_anchors():
    ids = ANALYSIS["workflow"]["all_ids"]

    for anchor in ("step-list", "step-detail-panel", "step-detail-content",
                   "workflow-step-detail", "workflow-step-content", "token-used"):
        assert anchor in ids, anchor


def test_workflow_step_list_renders_from_step_states():
    """回归（批次 55）：只按 completedSteps 画，正在运行的那行一次重画就变 ⏳。

    用户报的现象就是它：运行中点别的步骤再点回来，运行中的步骤和后面一串
    都显示"未开始"—— 因为 pollStatus 每 5 秒调一次 renderStepList()。
    """
    assert "const status = stepStates[n] || 'pending';" in WJS
    assert "completedSteps.has(n) ? 'completed'" not in WJS


def test_questionnaire_card_is_clickable_as_a_whole():
    """回归（批次 56）：问卷卡片只有项目名那 30px 挂了 onclick。

    用户点卡片图标/「N 题 待填写」/空白处都没反应 —— 真浏览器探针实测
    `点卡片空白处能打开问卷` 失败、`点项目名能打开问卷` 通过。
    改成整卡可点 + 网格上做事件委托（顺带绕开"项目名里带单引号会把 onclick 打断"）。
    """
    # 勾选框也有 data-sid，所以要钉到卡片本身（只给勾选框带 = 点卡片还是没反应）
    assert '''id="qcard_'+sid+'" data-sid="'+sid+'"''' in JS, \
        "卡片上没有 data-sid，事件委托没法定位会话"
    assert "function bindQuestionnaireGrid()" in JS
    assert "bindQuestionnaireGrid()" in JS.replace("function bindQuestionnaireGrid()", "")
    # 旧写法：把项目名塞进内联 onclick（名字里有单引号就整段失效）
    assert 'onclick="openQuestionnaire(' not in JS


def test_opening_a_questionnaire_never_regenerates_it():
    """项目端先读取发布状态，只有确认未发布才提示生成。公开填写页仅读取发布版。"""
    assert "function fetchPublishedQuestionnaire(sid)" in JS
    assert JS.count("fetchPublishedQuestionnaire(sid)") >= 2, "定义了却没被打开流程用上"
    for code in (JS, WJS):
        assert "questionnaire?allow_unpublished=true" in code
        assert code.count("readProjectQuestionnaire(") >= 2
        assert "data.published !== false" in code
    assert "allow_unpublished" not in ANALYSIS["questionnaire"]["js"]


def test_questionnaire_section_markup_is_not_duplicated_in_js():
    """回归（批次 57）：`backToQuestionnaireList()` 里硬编码重建了整段问卷区。

    三张统计卡 + 搜索框 + 状态筛选 + 全选 + 批量删除 + 流程 stepper，全都各抄了一份，
    和静态标记是两份 —— 已经漂移过（`#qTotalCount` 只在 JS 里，静态标记里没有）。
    现在保留列表与详情的原始节点，返回时重新展示列表，保留筛选条件和事件绑定。
    """
    assert HTML.count('id="statQPending"') == 1, "静态标记里不该出现两次"
    assert HTML.count('id="qStatusFilter"') == 1
    # 标记只存在于 HTML；JS 里再抄一份就是又漂移了
    assert 'id="statQPending"' not in JS, "问卷区标记又被复制到 JS 里"
    assert 'id="qStatusFilter"' not in JS
    assert "function questionnaireSectionSnapshot()" in JS
