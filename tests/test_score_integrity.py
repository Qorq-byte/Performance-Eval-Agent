"""逐指标评分、历史值及等级判定必须使用同一份已核实台账。"""
import asyncio
from copy import deepcopy
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from fastapi import HTTPException
from pydantic import ValidationError

from backend.agents.tools.score_validator import actual_indicator_score
from backend.routes import scoring_routes as routes


def _state():
    def group(number):
        leaf = {"id": f"c{number}", "name": f"项目{number}", "score": "50", "actual_score": 45}
        middle = {"id": f"b{number}", "name": "质量", "score": 50, "children": [leaf]}
        return {"id": f"a{number}", "name": "产出", "score": 50, "children": [middle]}

    return {
        "indicator_system": {"level1_indicators": [group(1), group(2)]},
        "indicator_score_map": {
            "c1": {"actual_score": "37", "score_reason": "人工已核", "source": "manual"},
            "c2": {"actual_score": 40},
        },
        "step_results": {"7": {}, "9": {}, "10": {}, "11": {}, "14": {}},
        "system_config": {"rating_thresholds": {"excellent": 90, "good": 75, "pass": 60}},
    }


@pytest.fixture
def state(monkeypatch):
    data = _state()
    monkeypatch.setattr(routes, "_get_workflow_values", lambda session_id: data)
    monkeypatch.setattr(routes, "_persist_state", lambda session_id, patch: data.update(patch))
    return data


def _call(function, *args, **kwargs):
    return asyncio.run(function(*args, **kwargs))["data"]


def _save(**kwargs):
    score = {"indicator_id": "c1", "indicator_name": "非准确信息", "actual_score": 0, "full_score": 50}
    request = routes.BatchIndicatorScoreRequest(session_id="audit", scores=[score], **kwargs)
    return _call(routes.save_indicator_scores, request)


@pytest.mark.parametrize("entry", [
    None, {}, "95", {"actual_score": True}, {"actual_score": "NaN"},
    {"actual_score": 95, "full_score": 99},
    {"actual_score": 95, "indicator_id": "another"},
    {"actual_score": 95, "source": "project_evidence"},
    {"actual_score": 95, "source": "knowledge"},
    {"actual_score": 95, "source": "model"},
    {"actual_score": 95, "evidence_anchor": {"ok": False, "kind": "none"}},
    {"actual_score": 95, "evidence_anchor": {"ok": True, "kind": "material_locator"}},
    {"actual_score": 95, "source": "project_evidence", "evidence_anchor": {
        "ok": True, "kind": "evidence_id", "matched": ["K1-1-1"],
    }},
])
def test_unverified_scores_are_never_promoted_from_the_tree(entry):
    leaf = {"id": "x", "score": 100, "actual_score": 95}
    scores = {} if entry is None else {"x": entry}
    assert actual_indicator_score(leaf, scores) is None


def test_historical_manual_and_confirmed_project_zero_are_preserved():
    leaf = {"id": "x", "score": "100"}
    for entry in (
        {"actual_score": 0}, {"actual_score": "0", "source": "manual"},
        {"actual_score": 0, "source": "project_evidence", "evidence_anchor": {
            "ok": True, "kind": "evidence_id", "matched": ["P1-1-1"],
        }},
    ):
        assert actual_indicator_score(leaf, {"x": entry}) == 0


def test_existing_scores_and_unconfirmed_legacy_values_are_separate(state):
    state["indicator_score_map"].pop("c2")
    result = _call(routes.get_indicators_for_scoring, "audit")
    first, second = result["indicators"]
    assert result["score_version"] == 0
    assert first["actual_score"] == 37 and first["score_reason"] == "人工已核"
    assert first["level1_index"] == 0 and second["level1_index"] == 1
    assert second["level1_count"] == 2 and second["level3_count"] == 1
    assert second["actual_score"] is None and second["legacy_actual_score"] == 45
    summary = _call(routes.get_score_summary, "audit")
    assert summary["total_score"] == 37 and summary["missing_count"] == 1
    assert summary["grade"] == "待核实" and summary["score_100"] is None


@pytest.mark.parametrize("actual", [None, False, True, -1, "NaN", "inf", 101, ""])
def test_manual_request_rejects_invalid_and_nonfinite_numbers(actual):
    with pytest.raises(ValidationError):
        routes.IndicatorScoreInput(indicator_id="c1", indicator_name="名称", full_score=50, actual_score=actual)


def test_omitting_a_manual_score_cannot_create_a_zero():
    with pytest.raises(ValidationError):
        routes.IndicatorScoreInput(indicator_id="c1", indicator_name="名称", full_score=50)
    with pytest.raises(ValidationError):
        routes.BatchIndicatorScoreRequest(session_id="audit", scores=[])


def test_partial_manual_save_updates_summary_and_invalidates_old_conclusions(state):
    state.update(confirmed_deduction_points=[{"indicator_id": "c1"}],
                 logic_verification="旧结论", consistency={"ok": True}, final_report="手工稿",
                 evaluation_total_score=100, evaluation_grade="优秀")
    original = deepcopy(state["indicator_score_map"]["c2"])
    result = _save(score_version=0)
    assert result["score_version"] == state["score_version"] == 1
    assert result["score_summary"]["total_score"] == 40
    assert result["score_summary"]["grade"] == "不合格"
    assert state["indicator_score_map"]["c2"] == original
    first = state["indicator_score_map"]["c1"]
    assert first["actual_score"] == 0 and first["source"] == "manual"
    assert first["indicator_name"] == "项目1"
    assert state["score_summary"] == _call(routes.get_score_summary, "audit")
    assert not state["confirmed_deduction_points"] and not state["logic_verification"]
    assert not state["consistency"] and 14 in result["review_steps"]
    assert state["final_report"] == "手工稿"
    assert state["evaluation_total_score"] != 100 and state["evaluation_grade"] != "优秀"


def test_stale_score_version_is_rejected_before_write(state):
    state["score_version"] = 3
    before = deepcopy(state)
    with pytest.raises(HTTPException) as exc:
        _save(score_version=2)
    assert exc.value.status_code == 409
    assert state == before


def test_shared_calculation_honors_saved_thresholds_and_rejects_bad_overrides(state):
    from backend.services.scoring import compute_score_summary

    summary = _call(routes.get_score_summary, "audit")
    assert summary == compute_score_summary(state)
    assert summary["complete"] and summary["allocation_valid"] and summary["grade"] == "良好"
    assert summary["score_100"] == summary["total_score"] == 77
    assert summary["thresholds"]["medium"] == 60
    assert _call(routes.get_score_summary, "audit", good=80)["grade"] == "合格"
    with pytest.raises(HTTPException) as exc:
        _call(routes.get_score_summary, "audit", excellent=70)
    assert exc.value.status_code == 422


@pytest.mark.parametrize("fault", ["parent", "level", "duplicate", "truncated", "missing", "zero"])
def test_invalid_hierarchy_cannot_receive_any_grade(state, fault):
    first, second = state["indicator_system"]["level1_indicators"]
    if fault == "parent":
        first["score"], second["score"] = 60, 40
    elif fault == "level":
        first["children"][0]["level"] = 3
    elif fault == "duplicate":
        first["children"][0]["children"][0]["id"] = "c2"
    elif fault == "truncated":
        first["children"] = []
    elif fault == "missing":
        first["children"][0]["children"].append({"name": "待核", "id": "c3", "score": None})
    else:
        second["children"][0]["score"] = 0
    summary = _call(routes.get_score_summary, "audit", excellent=90, good=80, medium=60)
    assert not summary["allocation_valid"] and not summary["complete"]
    assert summary["grade"] == "待核实" and summary["score_100"] is None


def test_deductions_use_current_tree_and_exclude_unknown_ids(state):
    state["indicator_score_map"]["old"] = {"actual_score": 0, "full_score": 50}
    result = _call(routes.extract_deduction_points, "audit")
    assert result["total_deduction"] == 23
    assert [row["indicator_name"] for row in result["deduction_points"]] == ["项目1", "项目2"]


def test_threshold_loading_with_legacy_pass_and_invalid_settings():
    from backend.services.scoring import load_rating_thresholds

    db = Mock()
    row = SimpleNamespace(api_base_url='{"rating_thresholds":{"excellent":95,"good":77,"pass":61}}')
    db.query.return_value.filter.return_value.first.return_value = row
    assert load_rating_thresholds(db) == {"excellent": 95, "good": 77, "medium": 61}
    for raw in ("{", "null", '{"rating_thresholds":{"excellent":-1}}'):
        row.api_base_url = raw
        assert load_rating_thresholds(db) == {"excellent": 90, "good": 80, "medium": 60}


def test_threshold_preview_never_overwrites_the_session_snapshot(state):
    before = deepcopy(state)
    assert _call(routes.get_score_summary, "audit", good=80)["grade"] == "合格"
    assert _call(routes.get_score_summary, "audit")["grade"] == "良好"
    assert state == before


def test_exact_grade_boundaries_and_fractional_scores(state):
    for total, expected in [(90, "优秀"), (89.99, "良好"), (75, "良好"), (74.99, "合格"),
                            (60, "合格"), (59.99, "不合格")]:
        state["indicator_score_map"]["c1"]["actual_score"] = total - 40
        assert _call(routes.get_score_summary, "audit")["grade"] == expected


def test_score_table_keeps_full_row_width_and_source(state):
    from backend.services.scoring import render_score_table

    state["indicator_score_map"]["c1"]["score_reason"] = "已复核|资料\n2024 年"
    state["indicator_score_map"]["c2"].update(
        source="project_evidence", score_reason="验收",
        evidence_anchor={"ok": True, "kind": "evidence_id", "matched": ["P1-1-1"]},
    )
    table = render_score_table(state)
    assert all(line.count("|") == 9 for line in table.splitlines())
    assert "人工确认" in table and "已复核｜资料 2024 年" in table
    assert "验收" in table and "P1-1-1" in table
    state["indicator_score_map"].pop("c2")
    assert "待核实" in render_score_table(state)


def test_changed_scores_preserve_revision_and_invalidate_prior_analysis(state):
    state.update(indicator_analysis="模型旧分为 37 分", step7_prose="旧分析")
    _save(score_version=0)
    saved = state["indicator_score_map"]["c1"]
    assert saved["revisions"][0]["actual_score"] == "37"
    assert 7 in state["review_steps"] and 11 in state["review_steps"]
    assert state["indicator_analysis"] == "模型旧分为 37 分"


def test_reorder_updates_order_without_mutating_previous_checkpoint(state):
    previous = state["indicator_system"]
    previous_map = deepcopy(state["indicator_score_map"])
    request = routes.ReorderRequest(session_id="audit", level="level1", from_index=1, to_index=0, score_version=0)
    response = _call(routes.reorder_indicators, request)
    assert response["score_version"] == 1
    assert previous["level1_indicators"][0]["id"] == "a1"
    assert state["indicator_system"]["level1_indicators"][0]["id"] == "a2"
    assert state["indicator_score_map"] == previous_map
    assert state["score_table"].index("项目2") < state["score_table"].index("项目1")
    with pytest.raises(HTTPException) as exc:
        _call(routes.reorder_indicators, request)
    assert exc.value.status_code == 409


@pytest.mark.parametrize("change", [
    {"from_index": -1}, {"to_index": 2}, {"level": "level2", "parent_l1_idx": -1},
    {"level": "level3", "parent_l1_idx": 0, "parent_l2_idx": 3},
])
def test_out_of_range_reorder_never_writes_or_claims_success(state, change):
    before = deepcopy(state)
    params = dict(session_id="audit", level="level1", from_index=1, to_index=0)
    with pytest.raises(HTTPException) as exc:
        _call(routes.reorder_indicators, routes.ReorderRequest(**{**params, **change}))
    assert exc.value.status_code == 400 and state == before


def test_deduction_confirmation_uses_server_numbers_and_restores_selection(state):
    request = routes.DeductionSelectionRequest(
        session_id="audit", selected_points=[{"indicator_id": "c2", "deduction": 99}],
        manual_problems=[{"problem": "报告时间不明"}], score_version=0,
    )
    returned = _call(routes.confirm_deduction_points, request)
    assert returned["confirmed_count"] == 1 and 9 in returned["review_steps"]
    assert state["confirmed_deduction_points"][0]["deduction"] == 10
    result = _call(routes.extract_deduction_points, "audit")
    assert [row["selected"] for row in result["deduction_points"]] == [False, True]
    assert result["manual_problems"] == request.manual_problems
    _save()
    with pytest.raises(HTTPException) as exc:
        _call(routes.confirm_deduction_points, request)
    assert exc.value.status_code == 409


def test_one_bad_row_aborts_the_entire_manual_batch(state):
    before = deepcopy(state)
    request = routes.BatchIndicatorScoreRequest(session_id="audit", scores=[
        {"indicator_id": "c1", "full_score": 50, "actual_score": 0},
        {"indicator_id": "unknown", "full_score": 50, "actual_score": 3},
    ])
    with pytest.raises(HTTPException) as exc:
        _call(routes.save_indicator_scores, request)
    assert exc.value.status_code == 422 and state == before


def test_ai_analysis_uses_the_assigned_maximum_and_current_name(state, monkeypatch):
    model = Mock()
    model.invoke.return_value = SimpleNamespace(content="分析建议")
    monkeypatch.setattr(routes, "ChatOpenAI", lambda **kwargs: model)
    monkeypatch.setattr("backend.utils.llm_helper.get_model_credentials", lambda model: {
        "base_url": "http://127.0.0.1:1", "api_key": "offline",
    })
    request = routes.GenerateIndicatorAnalysisRequest(
        session_id="audit", indicator_id="c1", level3_name="旧名称",
        score_inputs=[{"indicator_id": "c1", "evaluation_point": "验收", "score": 23}],
    )
    before = deepcopy(state)
    assert _call(routes.generate_indicator_analysis, request)["analysis"] == "分析建议"
    prompt = model.invoke.call_args.args[0]
    assert "满分分值：50" in prompt and "得分=23" in prompt
    assert "项目1" in prompt and "旧名称" not in prompt
    assert state == before
