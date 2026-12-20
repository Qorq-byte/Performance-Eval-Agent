"""提示词作用域、热更新和结构化输入的运行时契约。"""
import json
import re
from string import Formatter

import pytest

from backend.agents.prompts.default_prompts import (
    PromptTemplateFactory as Factory, TemperatureProfile, _LANGUAGE_STYLE_INSTRUCTIONS,
)
from backend.agents.prompts.prompt_manager import get_prompt_manager
from backend.models.user_models import PromptTemplate
from tests.test_prompt_versions import api, PROMPT_ID, ORIGINAL  # noqa: F401


@pytest.fixture
def manager():
    manager = get_prompt_manager()
    manager.clear_cache()
    yield manager
    manager.clear_cache()


TREE = {"level1_indicators": [
    {"id": "L1", "name": "产出指标", "children": [
        {"id": "L2", "name": "数量", "children": [
            {"id": "L3", "name": "项目数量", "children": []},
        ]},
    ]},
]}


def _resolved(manager, factory, step=7, **variables):
    trace = {}
    with factory() as db:
        prompts = manager.get_full_prompt(step, db, prompt_trace=trace, **variables)
    return prompts["system"], prompts["human"], trace


def _scoped(**overrides):
    return dict({
        "step_number": 7, "step_name": "数量指标", "prompt_content": "仅调整数量指标",
        "dimension": "产出", "parent_indicator": "数量", "indicator_level": 3,
    }, **overrides)


def test_system_edit_is_effective_and_versioned(api, manager):
    client, headers, factory = api
    with factory.begin() as db:
        db.add(PromptTemplate(id=40, step_number=9, step_name="问题", prompt_content="旧系统提示",
                              is_system=True, version=1))
    assert "旧系统提示" in _resolved(manager, factory, 9)[0]
    content = ('调整后的系统指令 {style_instruction}\n{quality_rules}\n{language_style_instruction}'
               '\r\n\r\n---\r\n\r\n新提问 {project_name} {"code":{"active":true}}')
    response = client.put("/api/admin/prompts/40", json={"prompt_content": content}, headers=headers)
    assert response.status_code == 200
    system, human, trace = _resolved(
        manager, factory, 9, project_name="一号{project_type}", project_type="建设项目",
        temperature=TemperatureProfile.PRECISE, language_style_instruction="采用审慎语气",
    )
    assert "调整后的系统指令" in system and "措辞严谨" in system and "严禁编造" in system
    assert "采用审慎语气" in system and "{" not in system
    assert '新提问 一号{project_type} {"code":{"active":true}}' in human
    assert trace["source"] == "system" and trace["template_id"] == 40 and trace["version"] == 2
    assert "系统指令" not in str(trace) and "一号" not in str(trace)


def test_markdown_separator_is_not_human_delimiter(api, manager):
    _, _, factory = api
    with factory.begin() as db:
        db.get(PromptTemplate, PROMPT_ID).prompt_content = "|名称|分值|\n|---|---|\n|A|2|"
    system, human, _ = _resolved(manager, factory, project_name="样例甲")
    assert "|---|---|" in system
    assert "样例甲" in human and "{project_name}" not in human


def test_active_general_template_and_matched_scopes_only(api, manager):
    client, headers, factory = api
    _resolved(manager, factory)
    ids = []
    for req in [_scoped(), _scoped(parent_indicator="L2", prompt_content="匹配上级编号"),
                _scoped(indicator_level=2, prompt_content="层级不符"),
                _scoped(dimension="效益", prompt_content="维度不符"),
                _scoped(parent_indicator="其他", prompt_content="上级不符")]:
        response = client.post("/api/admin/prompts/granular", headers=headers, json=req)
        assert response.status_code == 200
        ids.append(response.json()["data"]["id"])
    system, _, trace = _resolved(manager, factory, indicator_system=TREE)
    assert ORIGINAL in system and "仅调整数量指标" in system and "匹配上级编号" in system
    assert "不符" not in system and "L3" in system
    assert trace["template_id"] == PROMPT_ID
    assert [s["template_id"] for s in trace["scoped"]] == ids[:2]
    assert "仅调整数量指标" not in _resolved(manager, factory)[0]
    response = client.get("/api/admin/prompts?step_number=7", headers=headers)
    data = {row["id"]: row for row in response.json()["data"]}
    assert data[PROMPT_ID]["active"] and data[PROMPT_ID]["scope"] == "step"
    assert data[ids[0]]["scope"] == "indicator"


def test_scoped_update_keeps_history_and_delete_hides_content(api, manager):
    client, headers, factory = api
    response = client.post("/api/admin/prompts/granular", headers=headers, json=_scoped())
    url = "/api/admin/prompts/" + str(response.json()["data"]["id"])
    _resolved(manager, factory, indicator_system=TREE)
    response = client.put(url + "/granular", headers=headers, json=_scoped(prompt_content="数量改后"))
    assert response.status_code == 200
    system, _, trace = _resolved(manager, factory, indicator_system=TREE)
    assert ORIGINAL in system and "数量改后" in system and "仅调整数量指标" not in system
    assert trace["scoped"][0]["version"] == 2
    versions = client.get(url + "/versions", headers=headers).json()["data"]["versions"]
    assert [v["version"] for v in versions] == [2, 1]
    assert client.delete(url, headers=headers).status_code == 200
    assert "数量改后" not in _resolved(manager, factory, indicator_system=TREE)[0]


@pytest.mark.parametrize("params", [
    {"indicator_level": 4}, {"step_number": 15}, {"prompt_content": " \t"}, {"step_name": "  "},
])
def test_invalid_scopes_do_not_create_active_rows(api, params):
    client, headers, factory = api
    response = client.post("/api/admin/prompts/granular", headers=headers, json=_scoped(**params))
    assert response.status_code in (400, 422)
    with factory() as db:
        assert db.query(PromptTemplate).count() == 1


def test_stale_update_is_rejected_and_pair_stays_on_single_revision(api, manager):
    client, headers, factory = api
    url = f"/api/admin/prompts/{PROMPT_ID}"
    first = {"prompt_content": "模板甲\n\n---\n\n提问甲", "expected_version": 1}
    second = {"prompt_content": "模板乙\n\n---\n\n提问乙", "expected_version": 2}
    assert client.put(url, headers=headers, json=first).status_code == 200
    with factory() as db:
        assert "模板甲" in manager.get_system_prompt(7, db)
        assert client.put(url, headers=headers, json=second).status_code == 200
        assert "提问甲" in manager.get_human_prompt(7, db)
    assert client.put(url, headers=headers, json=first).status_code == 409
    system, human, trace = _resolved(manager, factory)
    assert "模板乙" in system and "提问乙" in human and trace["version"] == 3
    assert client.post(url + "/reset", headers=headers).status_code == 200
    system, human, trace = _resolved(manager, factory, temperature=TemperatureProfile.PRECISE)
    assert "模板乙" not in system and "提问乙" not in human
    assert "措辞严谨" in system and trace["version"] == 4


@pytest.mark.parametrize(("method", "path"), [
    ("POST", "/reset"), ("POST", "/rollback/1"), ("DELETE", ""),
])
def test_reset_rollback_delete_require_fresh_version_when_supplied(api, method, path):
    client, headers, factory = api
    url = f"/api/admin/prompts/{PROMPT_ID}"
    updated = client.put(url, headers=headers, json={"prompt_content": "第二版"})
    assert updated.status_code == 200
    for version, status in [(1, 409), (0, 422)]:
        stale = client.request(method, url + path, headers=headers, params={"expected_version": version})
        assert stale.status_code == status
        with factory() as db:
            current = db.get(PromptTemplate, PROMPT_ID)
            assert current.prompt_content == "第二版" and current.version == 2
        history = client.get(url + "/versions", headers=headers).json()["data"]["versions"]
        assert [r["version"] for r in history] == [2, 1]
    response = client.request(method, url + path, headers=headers, params={"expected_version": 2})
    assert response.status_code == 200
    with factory() as db:
        current = db.get(PromptTemplate, PROMPT_ID)
        if method == "DELETE":
            assert current is None
        else:
            assert current.version == 3
            if "rollback" in path:
                assert current.prompt_content == ORIGINAL


def test_prompt_cache_never_carries_selection_between_transactions(api, manager):
    _, _, factory = api
    with factory() as db:
        db.get(PromptTemplate, PROMPT_ID).prompt_content = "旧系统\n\n---\n\n旧问题"
        db.commit()
        assert "旧系统" in manager.get_system_prompt(7, db)
        db.commit()
        with factory.begin() as writer:
            writer.get(PromptTemplate, PROMPT_ID).prompt_content = "新系统\n\n---\n\n新问题"
        assert "新问题" in manager.get_human_prompt(7, db)


def test_untouched_seed_follows_builtin_and_explicit_changes_take_priority(api, manager):
    client, headers, factory = api
    with factory.begin() as db:
        db.add(PromptTemplate(id=22, step_number=11, step_name="综合评价", prompt_content="旧版内置",
                              is_system=True, version=1, change_log="系统初始化默认模板"))
    system, _, _ = _resolved(manager, factory, 11)
    assert "旧版内置" not in system and "程序评分汇总" in system
    listed = client.get("/api/admin/prompts?step_number=11", headers=headers).json()["data"][0]
    assert "程序评分汇总" in listed["prompt_content"]
    with factory.begin() as db:
        assert db.get(PromptTemplate, 22).prompt_content == "旧版内置"
        db.add(PromptTemplate(id=23, step_number=11, step_name="自定义", prompt_content="已选通用模板",
                              is_system=False, version=7))
    assert "已选通用模板" in _resolved(manager, factory, 11)[0]
    assert client.put("/api/admin/prompts/22", headers=headers,
                      json={"prompt_content": "管理员新版本", "expected_version": 1}).status_code == 200
    system, _, trace = _resolved(manager, factory, 11)
    assert "管理员新版本" in system and "已选通用模板" not in system
    assert trace["template_id"] == 22 and trace["version"] == 2


@pytest.mark.parametrize("step", [3, 4])
def test_json_examples_are_valid_for_direct_and_langchain_paths(step):
    template = Factory.build(step)
    assert all(v.isidentifier() for v in template.input_variables)
    messages = template.format_messages(**{k: "" for k in template.input_variables})
    for system in (messages[0], Factory.build_system_message(step)):
        sample = re.search(r"```json\s*(.*?)```", str(system.content), re.S)[1]
        assert isinstance(json.loads(sample), dict)


@pytest.mark.parametrize("step", [9, 10])
def test_language_style_is_injected_once(step, manager):
    style = _LANGUAGE_STYLE_INSTRUCTIONS["委婉"]
    system = manager.get_system_prompt(step, language_style_instruction=style)
    assert system.count(style) == 1 and "{language_style_instruction}" not in system


@pytest.mark.parametrize("step,fields", [
    (6, {"scoring_standards_full": "修订标准内容"}),
    (7, {"scoring_standards_full": "修订标准内容"}),
    (9, {"deduction_context": "确认选中的扣分", "manual_problems": "补充问题待核实"}),
    (11, {"score_summary_json": '{"grade":"待核定"}'}),
    (13, {"effective_data_summary": "依据文件节选"}),
])
@pytest.mark.parametrize("complete", [False, True])
def test_required_inputs_are_rendered_once_even_for_old_templates(manager, step, fields, complete):
    values = {}
    if complete:
        # 普通变量都齐备时，也要验证后续步骤能收到人工确认内容。
        names = Formatter().parse(Factory.build_raw_human_prompt(step))
        values = {name: "普通字段" for _, name, _, _ in names if name and name.isidentifier()}
    values.update(project_name="样例", project_type="建设类", **fields)
    prompts = manager.get_full_prompt(step, **values)
    for value in [*fields.values(), "建设类"]:
        assert prompts["human"].count(value) == 1
    assert "{project_name}" not in prompts["human"]
    if step == 11:
        assert "≥90" not in prompts["system"] and "程序" in prompts["system"]


def test_custom_human_template_respects_existing_inputs(api, manager):
    _, _, factory = api
    with factory.begin() as db:
        db.get(PromptTemplate, PROMPT_ID).prompt_content = (
            "保留系统\n\n---\n\n保留问题 {scoring_standards_full}\n{project_type}"
        )
    _, human, _ = _resolved(manager, factory, project_type="专项", scoring_standards_full="修订文本")
    assert human.count("修订文本") == human.count("专项") == 1


def test_manager_writes_only_general_templates_and_detects_human_only_diff(api, manager):
    client, headers, factory = api
    client.post("/api/admin/prompts/granular", headers=headers, json=_scoped(step_number=8))
    with factory() as db:
        manager.save_to_database(db, 8, Factory.build_raw_system_prompt(8), "新提问")
        assert manager.compare_prompts(8, db)["has_difference"]
        assert manager.reset_to_default(db, 8) == 1
        assert not manager.compare_prompts(8, db)["has_difference"]
        assert db.query(PromptTemplate).filter_by(step_number=8).count() == 2
        assert db.query(PromptTemplate).filter_by(step_number=8, indicator_level=3).one().prompt_content == "仅调整数量指标"
        assert [row.version for row in manager.get_prompt_history(db, 8)] == [2, 1]
