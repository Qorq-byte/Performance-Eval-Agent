"""上游修改仅标记已生成的相关步骤，保留其他待复核项。"""
import pytest

from backend.agents.performance_agent import PerformanceAgent
from backend.routes._workflow_deps import _review_after
from tests.test_engineering_regressions import isolated  # noqa: F401


@pytest.mark.parametrize("step,expected", [
    *[(n, list(range(n + 1, 15))) for n in range(1, 6)],
    (6, [7, 8, 9, 10, 11, 14]),
    (7, [8, 9, 10, 11, 14]),
    (8, [11, 14]), (9, [10, 11, 14]), (10, [11, 14]),
    (11, [14]), (12, [14]), (13, [14]), (14, []),
])
def test_review_after_each_step(step, expected):
    values = {"completed_steps": list(range(1, 15)), "review_steps": [step]}
    assert _review_after(values, step) == expected


def test_experience_change_does_not_mark_an_unfinished_conclusion():
    partial = {"step_results": {"8": {}, "9": {}}, "review_steps": [8, 9]}
    assert _review_after(partial, 8) == [9]


def test_experience_edit_marks_summary_and_report_but_keeps_other_sections(isolated):
    PerformanceAgent.update_state_backup("owned", {
        "step_results": {str(n): {"content": f"旧稿 {n}", "version": 1} for n in range(8, 15)},
        "experience_summary": "旧经验", "review_steps": [8, 9],
    })
    result = isolated.client.put("/api/agent/workflow/owned/steps/8", headers=isolated.headers[1],
                                 json={"content": "复核后的经验", "version": 1})
    assert result.status_code == 200
    assert result.json()["data"]["review_steps"] == [9, 11, 14]
    restored = PerformanceAgent.load_state_backup("owned")
    assert restored["experience_summary"] == "复核后的经验"
    assert restored["review_steps"] == [9, 11, 14]
    assert restored["step_results"]["11"]["content"] == "旧稿 11"
