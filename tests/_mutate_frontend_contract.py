"""在内存副本中逐项破坏页面接线，只有对应的前端契约断言失败才算检出。"""
import runpy
import sys
from pathlib import Path
from unittest.mock import patch

TEST = Path(__file__).resolve().with_name("test_frontend_contract.py")

# 页面文件、原文、变异文本、期望暴露问题的具体检查及参数。
MUTATIONS = [
    ("client/chat.js", "byId('chatMessages')", "byId('chatMessagesX')",
     "test_every_referenced_id_exists", "client"),
    ("client/step-editor.js", "function selectCandidate(", "function selectCandidateX(",
     "test_delegated_actions_resolve_to_real_functions", "client"),
    ("client/index.html", 'id="wfFileZone"', 'id="wfLayout"',
     "test_markup_has_no_duplicate_ids", "client"),
    ("login/index.html", 'onfocus="onFieldFocus()"', 'onfocus="onFieldFocus();missingFocusHandler()"',
     "test_inline_handlers_are_defined", "login"),
    ("client/index.html", '/static/client/workspace.css', '/static/client/missing.css',
     "test_local_assets_and_dependency_order", "client"),
    ("index.html", '/static/shared/mark.svg', '/static/shared/missing.svg',
     "test_local_assets_and_dependency_order", "home"),
    ("client/index.html", '<script src="/static/client/surveys.js"></script>', '',
     "test_local_assets_and_dependency_order", "client"),
    ("index.html", 'aria-controls="mobileSheet"', 'aria-controls="missingSheet"',
     "test_form_labels_and_aria_targets", "home"),
    ("workflow/index.html", 'id="dropzone" tabindex="0"', 'id="dropzone" tabindex="-1"',
     "test_buttons_have_names_and_keyboard_activation", "workflow"),
    ("index.html", 'role="dialog" aria-label="移动导航"', 'role="dialog"',
     "test_dialog_titles_and_keyboard_bindings"),
    ("client/surveys.js", "click('qRefresh',", "click('qOther',",
     "test_buttons_have_names_and_keyboard_activation", "client"),
    ("workflow/tools.js", "questionnaire?allow_unpublished=true", "questionnaire",
     "test_opening_a_questionnaire_never_regenerates_it"),
    ("client/step-editor.js", "['模板库','openTemplateLibrary']", "['模板库','missingLibrary']",
     "test_workspace_tabs_shortcuts_and_step_tools"),
    ("admin/app.js", "'models':loadModels", "'models':missingModels",
     "test_admin_navigation_and_loaders_match"),
]


def load_contract(sources):
    """仅替换读入的源码，真实项目、临时目录和其他测试进程都不会被修改。"""
    read_text = Path.read_text
    frontend = TEST.parent.parent / "frontend"

    def read_copy(file, *args, **kwargs):
        if not file.is_relative_to(frontend):
            return read_text(file, *args, **kwargs)
        name = file.relative_to(frontend).as_posix()
        if name not in sources:
            sources[name] = read_text(file, *args, **kwargs)
        return sources[name]

    with patch.object(Path, "read_text", read_copy):
        return runpy.run_path(str(TEST))


def main():
    if not __debug__:
        raise RuntimeError("变异检验需要启用 Python 断言。")
    sources = {}
    baseline = load_contract(sources)
    failures = []
    for path, original, damaged, case, *args in MUTATIONS:
        baseline[case](*args)
        source = sources[path]
        if original not in source:
            failures.append(f"{path} 缺少变异点 {original}")
            continue
        modified = load_contract({**sources, path: source.replace(original, damaged, 1)})
        try:
            modified[case](*args)
        except AssertionError:
            print(f"检出 {path} {original}")
        else:
            failures.append(f"{path} {case} 未能检出 {original}")
    print(f"检出 {len(MUTATIONS) - len(failures)} / {len(MUTATIONS)}", *failures, sep="\n")
    return int(bool(failures))


if __name__ == "__main__":
    sys.exit(main())
