"""客户端标记与事件绑定的静态守卫。

`client/app.js` 原来有 22 处把数据拼进内联 onclick 的 JS 字符串字面量，其中
`exportExistingReport('sid','word','pn')` 的第三个参数是**用户填的项目名** ——
名字里一个单引号就让「导出/删除」三个按钮同时失效，一个双引号还能提前闭合属性。

取工作台实际加载的脚本，检查转义、事件委托和文本节点。运行时输入见 test_client_rendering.cjs。
"""
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
HTML = (ROOT / "frontend" / "client" / "index.html").read_text(encoding="utf-8")
MODULES = {
    name: (ROOT / "frontend" / "client" / name).read_text(encoding="utf-8")
    for name in re.findall(r'<script\b[^>]*\bsrc="/static/client/([\w-]+\.js)(?:\?[^"]*)?"', HTML)
}
JS = "\n".join(MODULES.values())


def test_script_is_extracted_and_referenced():
    """客户端脚本由 HTML 引用，避免把业务代码重新写回内联脚本。"""
    assert {"app.js", "projects.js", "surveys.js", "chat.js", "evaluation.js", "step-editor.js"} <= MODULES.keys()
    inline = re.findall(r"<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)</script>", HTML)
    leftover = [b for b in inline if b.strip()]
    assert not leftover, f"index.html 里还残留 {len(leftover)} 段内联脚本"


def test_no_inline_handler_passes_a_string_literal():
    """值不能既在 JS 字符串字面量里、又参与拼接。

    判据：同一个 handler 里同时出现 `\\'`（转义单引号）和 `'+`（拼接收尾）。
    - `f('+sn+')`           只有拼接，参数是数字 —— 安全
    - `f(\\'reports\\')`   只有字面量，参数是常量 —— 安全
    - `f(\\'rcard_'+sid+'\\')` 两者都有 —— 值被拼进了字面量，一个引号就断
    """
    handlers = re.findall(r'\bon[a-z]+="([^"]*)"', JS)
    bad = [h for h in handlers if "\\'" in h and re.search(r"'\s*\+", h)]
    for handler in handlers:
        # 允许数字步骤和通知编号。项目名、会话、模型名等字符串通过 dataset 或监听器传递。
        values = re.findall(r"\$\{([^}]+)\}|'\s*\+\s*([^+]+)\s*\+\s*'", handler)
        if any((literal or joined).strip() not in {"step", "sn", "id"} for literal, joined in values):
            bad.append(handler)
    assert not bad, f"仍有内联 handler 把值拼进 JS 字面量：{len(bad)} 处，例如 {bad[:2]}"


def test_every_data_act_has_a_handler():
    declared = set(re.findall(r"'([a-z-]+)':function\(el\)", JS))
    used = set(re.findall(r'data-act="([a-z-]+)"', HTML + JS))
    assert used, "一个 data-act 都没找到，是不是改回内联写法了？"
    assert used <= declared, f"这些动作没有对应处理函数：{sorted(used - declared)}"


def test_dispatcher_is_the_single_action_entry():
    """data-act 只能有一个调度入口。

    页面里另有「点空白处收起用户菜单」的 document 监听，那是另一种职责，不算重复。
    """
    dispatchers = JS.count("closest('[data-act]')")
    assert dispatchers == 1, f"data-act 调度器应该只有一个，实际 {dispatchers} 个"


def test_user_supplied_fields_are_escaped_in_templates():
    """项目名在正文与属性里都应显示原文，原始值不能充当标记或处理器代码。"""
    assert "'>'+pn+'</div>'" not in JS, "项目名未经 esc 就拼进了标记"
    for module in ("projects.js", "surveys.js"):
        source = MODULES[module]
        assert re.search(r"\bname\s*=\s*esc\(row\.project_name\b", source), module
        assert re.search(r"\bsid\s*=\s*esc\(row\.session_id\)", source), module
        assert not re.search(r"\$\{(?:row\.)?project_name\}|'\s*\+\s*(?:row\.)?project_name\s*\+", source), module
    projects = MODULES["projects.js"]
    assert "encodeURIComponent(row.session_id)" in projects
    assert '<h2>${name}</h2>' in projects and 'data-name="${name}"' in projects
    assert "esc(row.description || row.action)" in projects
    surveys = MODULES["surveys.js"]
    assert """aria-label="打开 '+name+'">'+name+'</button>""" in surveys
    assert "esc(describeAnswer(answer,question))" in surveys
    assert "esc(q.question_text || q.question_id)" in surveys
    assert "esc(file.original_name)" in MODULES["evaluation.js"]
    assert "esc(item.title)" in MODULES["app.js"] and "esc(item.content)" in MODULES["app.js"]


def test_chat_names_are_text_nodes_and_messages_use_the_shared_renderer():
    source = MODULES["chat.js"]
    assert "el.textContent = String(text)" in source
    assert "open.append(node('span', '', row.title" in source
    assert "node('option', '', label)" in source
    # 唯一允许的 HTML 赋值经过同一份 Markdown 转义逻辑。
    assert re.findall(r"\.innerHTML\s*=\s*([^;]+)", source) == ["global.renderReportMarkdown(content)"]
    assert '/static/report/markdown.js' in HTML


def test_esc_covers_quotes_in_shared_layer():
    ui = (ROOT / "frontend" / "shared" / "ui.js").read_text(encoding="utf-8")
    body = re.search(r"function esc\(text\)\{?([\s\S]*?)\n    \}", ui)
    assert body, "shared/ui.js 的 esc 没找到"
    for entity in ("&amp;", "&lt;", "&gt;", "&quot;", "&#39;"):
        assert entity in body.group(1), f"shared/ui.js 的 esc 缺少 {entity}"
