"""指标与评分路由。评分事实、层级、满分及等级统一由 services.scoring 处理。"""
from __future__ import annotations

import json
import re
from copy import deepcopy
from datetime import datetime, timezone
from typing import Annotated, Any, Dict, List, Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field, field_validator
from starlette.concurrency import run_in_threadpool

from langchain_openai import ChatOpenAI
from loguru import logger

from backend.agents import performance_agent
from backend.agents.tools.score_validator import indicator_tree_error, score_number, validate_indicator_scores
from backend.services import scoring
from backend.services.workflow_inference import invoke_for_workflow
from backend.routes import _shared_state
from backend.routes._workflow_deps import (
    _get_workflow_values, _persist_state, _require_body_workflow, _require_path_workflow,
    _reset_derived, _review_after, _revised_steps, _state_edit,
)

router = APIRouter()


# ═══════════════════════════════════════════════════════
#  步骤7 - 逐指标评分分析接口
# ═══════════════════════════════════════════════════════

class IndicatorScoreInput(BaseModel):
    """缺省得分不等于零，空白项目由客户端略过。"""
    indicator_id: str = Field(min_length=1)
    indicator_name: str = ""
    level1_name: str = ""
    level2_name: str = ""
    level3_name: str = ""
    full_score: float = Field(gt=0, le=100, allow_inf_nan=False)
    actual_score: float = Field(ge=0, le=100, allow_inf_nan=False)
    score_reason: str = ""

    @field_validator("actual_score", "full_score", mode="before")
    @classmethod
    def reject_boolean_score(cls, value):
        if isinstance(value, bool):
            raise ValueError("分值必须是数字")
        return value


class VersionedScoreRequest(BaseModel):
    session_id: str
    score_version: int | None = Field(None, ge=0, strict=True)


class BatchIndicatorScoreRequest(VersionedScoreRequest):
    scores: List[IndicatorScoreInput] = Field(min_length=1)


class IndicatorScoreItem(BaseModel):
    """单指标分析项"""
    indicator_id: str
    evaluation_point: str
    score: Optional[float] = Field(None, ge=0, le=100, allow_inf_nan=False)
    reason: Optional[str] = None


class GenerateIndicatorAnalysisRequest(VersionedScoreRequest):
    indicator_id: str
    level1_name: str = ""
    level2_name: str = ""
    level3_name: str = ""
    indicator_explanation: str = ""
    scoring_standard: str = ""
    score_inputs: List[IndicatorScoreItem] = Field(default_factory=list)


def _version(values: dict) -> int:
    return int(values.get("score_version") or 0)


def _checked_state(req: VersionedScoreRequest, *, write=True) -> dict:
    if write and req.session_id in _shared_state._WORKFLOW_PROGRESS:
        raise HTTPException(status_code=409, detail="工作流执行中，暂不能修改评分")
    values = _get_workflow_values(req.session_id)
    if req.score_version is not None and req.score_version != _version(values):
        raise HTTPException(status_code=409, detail="评分或指标已被修改，请重新加载后核对")
    return values


def _indicator_rows(values: dict) -> list[dict]:
    system = values.get("indicator_system") or {}
    if not system.get("level1_indicators"):
        raise HTTPException(status_code=400, detail="指标体系尚未生成，请先完成步骤3")
    problem = indicator_tree_error(system)
    if problem:
        raise HTTPException(status_code=422, detail=problem)
    return scoring.score_rows(values)


def _invoke_analysis(session_id: str, values: dict, step: int, prompt: str) -> str:
    return invoke_for_workflow(
        session_id, values, step, prompt, config=_shared_state.active_workflow_configs.get(session_id),
        openai_factory=ChatOpenAI,
    )


@router.get("/workflow/{session_id}/indicators-for-scoring", dependencies=[Depends(_require_path_workflow)])
async def get_indicators_for_scoring(session_id: str):
    """
    步骤7：获取需要进行评分的指标体系结构（用于前端生成评分输入框）
    返回所有三级指标及其评分标准、指标解释，供逐指标填写得分和原因
    """
    values = _get_workflow_values(session_id)
    items = _indicator_rows(values)
    for item in items:
        item["evaluation_points"] = _parse_evaluation_points(str(item["scoring_standard"]))
    return {"success": True, "data": {
        "indicators": items, "total_count": len(items), "score_version": _version(values),
    }}


@router.post("/workflow/generate-indicator-analysis", dependencies=[Depends(_require_body_workflow)])
async def generate_indicator_analysis(req: GenerateIndicatorAnalysisRequest):
    """
    步骤7：为单个三级指标生成分析内容
    根据操作者输入的评分要点的得分和原因，由大模型撰写指标分析
    """
    try:
        values = _checked_state(req, write=False)
        version = _version(values)
        indicator = next((row for row in _indicator_rows(values)
                          if row["indicator_id"] == req.indicator_id), None)
        if indicator is None:
            raise HTTPException(status_code=422, detail="请从当前项目选择可评分的三级指标")
        if (not indicator["full_score"] or any(item.indicator_id != req.indicator_id for item in req.score_inputs)
                or sum(item.score or 0 for item in req.score_inputs) > indicator["full_score"] + 1e-9):
            raise HTTPException(status_code=422, detail="指标编号、分项得分或满分无效")
        project_core = (values.get("effective_data") or "")[:3000]
        score_inputs_text = "\n".join([
            f"- 评价要点「{s.evaluation_point}」: 得分={s.score}, 原因={s.reason or '无'}"
            for s in req.score_inputs
        ]) if req.score_inputs else "（无评分输入）"

        prompt = f"""## 项目核心内容
{project_core}

## 当前分析指标
- 一级指标：{indicator['level1_name']}
- 二级指标：{indicator['level2_name']}
- 三级指标：{indicator['level3_name']}
- 指标解释：{indicator['indicator_explanation']}
- 评分标准：{indicator['scoring_standard']}
- 满分分值：{indicator['full_score']}

## 操作者评分输入
{score_inputs_text}

## 任务
请根据上述信息，撰写该三级指标的详细分析内容。分析应：
1. 逐条对照评分标准中的评价要点
2. 说明得分/扣分原因
3. 引用项目核心内容中的具体事实和数据
4. 资料中没有依据的内容要标注待核实，不可虚构数据、文档来源或审核结论
5. 只给出分析建议，保留操作者的原始得分，不要重新评分

请直接输出分析内容。"""
        analysis = await run_in_threadpool(_invoke_analysis, req.session_id, values, 7, prompt)
        if _version(_get_workflow_values(req.session_id)) != version:
            raise HTTPException(status_code=409, detail="分析期间评分已变更，请重新生成")
        return {"success": True, "data": {"analysis": analysis, "indicator_id": req.indicator_id}}
    except HTTPException:
        raise
    except Exception as exc:
        logger.error("生成指标分析失败 ({})", type(exc).__name__)
        raise HTTPException(status_code=502, detail="生成指标分析失败，请检查模型配置后重试") from exc


@router.post("/workflow/save-indicator-scores", dependencies=[Depends(_require_body_workflow)])
async def save_indicator_scores(req: BatchIndicatorScoreRequest):
    """基于当前树合并局部改分，整批有效后再发布版本、台账与复核清单。"""
    with _state_edit(req.session_id):
        values = _checked_state(req)
        indicators = {row["indicator_id"]: row for row in _indicator_rows(values)}
        score_map = dict(values.get("indicator_score_map") or {})
        seen = set()
        now = datetime.now(timezone.utc).isoformat()
        for entry in req.scores:
            row = indicators.get(entry.indicator_id)
            if (entry.indicator_id in seen or row is None or entry.full_score != row["full_score"]
                    or entry.actual_score > entry.full_score):
                raise HTTPException(status_code=422, detail=f"指标 {entry.indicator_id} 的分值、满分或 ID 无效")
            seen.add(entry.indicator_id)
            prior = score_map.get(entry.indicator_id)
            revisions = []
            if isinstance(prior, dict):
                revisions = list(prior.get("revisions") or [])
                revisions.append({key: val for key, val in prior.items() if key != "revisions"})
            score_map[entry.indicator_id] = {
                **{key: row[key] for key in ("indicator_id", "indicator_name", "level1_name",
                                            "level2_name", "level3_name", "full_score")},
                "actual_score": entry.actual_score, "score_reason": entry.score_reason.strip(),
                "source": "manual", "updated_at": now, "revisions": revisions,
                "score_version": _version(values) + 1,
            }

        current = {**values, "indicator_score_map": score_map}
        verified = {row["indicator_id"]: score_map[row["indicator_id"]]
                    for row in scoring.score_rows(current) if row["actual_score"] is not None}
        previous = values.get("score_disposition") or {}
        original = {key: item for key, item in (previous.get("items") or {}).items()
                    if key in indicators and isinstance(item, dict)}
        # 编辑一项不得丢失其他项目「未取得佐证」等原始标记。
        refresh = [
            key for key in indicators if key in seen or key not in verified
            or original.get(key, {}).get("status") != "accepted"
            or score_number(original[key].get("actual_score")) != score_number(verified[key]["actual_score"])
        ]
        disposition = performance_agent.refresh_disposition({**previous, "items": original}, verified, refresh)
        current["score_disposition"] = disposition
        summary = scoring.compute_score_summary(current)
        table = scoring.render_score_table(current)
        changes = _reset_derived(values, 7)
        # 分值与第 7 步的模型原文分开保存。旧分析仍能查阅，但必须重新核对。
        if values.get("indicator_analysis") or values.get("step7_prose"):
            changes["review_steps"] = sorted(set(changes["review_steps"]) | {7})
        version = _version(values) + 1
        changes.update(
            indicator_score_map=score_map, score_version=version, score_table=table,
            score_summary=summary, score_disposition=disposition,
            score_validation=validate_indicator_scores(values["indicator_system"]),
            evaluation_total_score=summary["score_100"], evaluation_grade=summary["grade"],
            confirmed_deduction_points=[], deduction_points=[], deductions_confirmed=False,
            logic_verification="",
        )
        _persist_state(req.session_id, changes)
        return {"success": True, "data": {
            "score_table": table, "saved_count": len(seen), "score_version": version,
            "score_summary": summary, "review_steps": changes["review_steps"],
        }}


# ═══════════════════════════════════════════════════════
#  步骤9 - 扣分点一键提取
# ═══════════════════════════════════════════════════════

@router.get("/workflow/{session_id}/extract-deductions", dependencies=[Depends(_require_path_workflow)])
async def extract_deduction_points(session_id: str):
    """
    步骤9：从步骤7指标分析中提取扣分点
    返回扣分指标列表，供操作者选择哪些作为问题提出
    """
    values = _get_workflow_values(session_id)
    if not values.get("indicator_analysis") and not values.get("indicator_score_map"):
        raise HTTPException(status_code=400, detail="步骤7尚未完成，请先生成指标分析")
    points = scoring.deduction_points(values)
    if values.get("deductions_confirmed"):
        selected = {item["indicator_id"] for item in values.get("confirmed_deduction_points") or []}
        for point in points:
            point["selected"] = point["indicator_id"] in selected
    return {"success": True, "data": {
        "deduction_points": points, "total_count": len(points),
        "total_deduction": round(sum(point["deduction"] for point in points), 2),
        "score_version": _version(values), "manual_problems": values.get("manual_problems") or [],
    }}


class DeductionSelectionRequest(VersionedScoreRequest):
    selected_points: List[Dict[str, Any]]
    manual_problems: Optional[List[Dict[str, str]]] = None


@router.post("/workflow/confirm-deductions", dependencies=[Depends(_require_body_workflow)])
async def confirm_deduction_points(req: DeductionSelectionRequest):
    """
    步骤9：确认扣分点选择（含手动添加的问题）
    操作者选择哪些扣分点作为问题提出，也可以手动添加问题
    """
    with _state_edit(req.session_id):
        values = _checked_state(req)
        available = {point["indicator_id"]: point for point in scoring.deduction_points(values)}
        selected = []
        for item in req.selected_points:
            key = item.get("indicator_id")
            point = available.pop(key, None) if isinstance(key, str) else None
            if not point:
                raise HTTPException(status_code=422, detail="仅可确认当前台账中的扣分项，不能重复选择")
            selected.append(point)

        manual = req.manual_problems or []
        if any(not item.get("problem", "").strip() for item in manual):
            raise HTTPException(status_code=422, detail="手动添加的问题不能为空")
        completed = {int(key) for key in values.get("step_results") or {}}
        completed.update(int(key) for key in values.get("completed_steps") or [])
        review = sorted(set(_review_after(values, 9)) | (completed & {9}))
        _persist_state(req.session_id, {
            "confirmed_deduction_points": selected, "manual_problems": manual,
            "deductions_confirmed": True, "review_steps": review,
            "logic_verification": "", "consistency": {},
        })
        return {"success": True, "message": "扣分点已确认", "data": {
            "confirmed_count": len(selected), "manual_count": len(manual),
            "review_steps": review, "score_version": _version(values),
        }}


# ═══════════════════════════════════════════════════════
#  步骤10后 - 逻辑校对
# ═══════════════════════════════════════════════════════

@router.post("/workflow/{session_id}/verify-logic", dependencies=[Depends(_require_path_workflow)])
async def verify_logic_consistency(session_id: str):
    """
    步骤10后：对指标体系、指标分析、问题、建议进行逻辑校对
    确保通篇逻辑合理、数据一致
    """
    try:
        values = _get_workflow_values(session_id)
        indicator_system = values.get("indicator_system", {})
        indicator_analysis = values.get("indicator_analysis", "")
        problems_analysis = values.get("problems_analysis", "")
        suggestions = values.get("suggestions", "")
        score_table = scoring.render_score_table(values)
        version = _version(values)

        if not all([indicator_analysis, problems_analysis, suggestions]):
            raise HTTPException(status_code=400, detail="请先完成步骤7-10后再进行逻辑校对")

        prompt = f"""你是绩效评价报告逻辑校对专家。请对以下内容进行逻辑一致性校对：

## 一、指标体系（Step6）
{json.dumps(indicator_system, ensure_ascii=False, indent=2)[:2000]}

## 二、指标分析与已核实台账（Step7）
{(values.get('step7_prose') or indicator_analysis)[:2000]}

{score_table[:6000]}

## 三、问题及原因分析（Step9）
{problems_analysis[:2000]}

## 四、改进建议（Step10）
{suggestions[:2000]}

## 校对要求
请检查以下维度：
1. **总分一致性**：核对满分合计是否为 100，逐项得分与分值应区分，待核实项不能按零分计算
2. **问题-指标对应**：问题分析中提到的扣分项是否与指标分析中的扣分一致
3. **建议-问题对应**：每条建议是否都有对应的问题
4. **数据一致性**：全文提及的金额、比例、数字是否前后矛盾
5. **逻辑连贯性**：从指标体系到分析到问题到建议的逻辑链条是否完整

请按以下格式输出：
### 校对通过项
（列出通过校对的维度）

### 发现的问题
| 序号 | 类型 | 问题描述 | 涉及内容 | 修改建议 |
|------|------|----------|----------|----------|

### 总结
（是否需要修改，关键问题概述）"""
        result_text = await run_in_threadpool(_invoke_analysis, session_id, values, 10, prompt)
        with _state_edit(session_id):
            current = _get_workflow_values(session_id)
            if (_version(current) != version or any(
                current.get(key) != values.get(key)
                for key in ("indicator_system", "indicator_analysis", "problems_analysis", "suggestions")
            )):
                raise HTTPException(status_code=409, detail="校对期间指标或分析内容已更新，请重新校对")
            _persist_state(session_id, {"logic_verification": result_text})
        return {"success": True, "data": {"verification_result": result_text}}
    except HTTPException:
        raise
    except Exception as exc:
        logger.error("逻辑校对失败 ({})", type(exc).__name__)
        raise HTTPException(status_code=502, detail="逻辑校对失败，请检查模型配置后重试") from exc


# ═══════════════════════════════════════════════════════
#  步骤11 - 自动评分汇总与等级判定
# ═══════════════════════════════════════════════════════

@router.get("/workflow/{session_id}/score-summary", dependencies=[Depends(_require_path_workflow)])
async def get_score_summary(
    session_id: str,
    excellent: Annotated[float | None, Query(description="优秀线")] = None,
    good: Annotated[float | None, Query(description="良好线")] = None,
    medium: Annotated[float | None, Query(description="合格线")] = None,
):
    """读取同一份程序汇总。可选阈值只用于本次预览，不更改项目快照。"""
    values = _get_workflow_values(session_id)
    if not values.get("indicator_system"):
        raise HTTPException(status_code=400, detail="指标体系尚未生成")
    overrides = {"excellent": excellent, "good": good, "medium": medium}
    try:
        summary = scoring.compute_score_summary(
            values, {key: value for key, value in overrides.items() if value is not None}
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return {"success": True, "data": summary}


# ═══════════════════════════════════════════════════════
#  评分标准解析
# ═══════════════════════════════════════════════════════

def _parse_evaluation_points(scoring_standard: str) -> list:
    """从评分标准文本中解析评价要点"""
    points = []
    if not scoring_standard:
        return points
    # 按常见序号分割
    lines = re.split(r'[\n;；]', scoring_standard)
    for line in lines:
        line = re.sub(r'^\s*[\d一二三四五六七八九十]+[、.)）]\s*', '', line).strip()
        if line and len(line) > 2:
            points.append(line)
    if not points:
        points = [scoring_standard]
    return points


def _generate_score_table(indicator_system: dict, score_map: dict) -> str:
    """为旧调用方保留原函数签名。"""
    return scoring.render_score_table({"indicator_system": indicator_system, "indicator_score_map": score_map})


# ═══════════════════════════════════════════════════════
#  步骤6 - 指标拖拽重排序
# ═══════════════════════════════════════════════════════

class ReorderRequest(VersionedScoreRequest):
    level: str
    from_index: int
    to_index: int
    parent_l1_idx: Optional[int] = None
    parent_l2_idx: Optional[int] = None


def _ordered_siblings(system: dict, req: ReorderRequest) -> list:
    siblings = system.get("level1_indicators") or []
    ancestors = {"level1": (), "level2": (req.parent_l1_idx,),
                 "level3": (req.parent_l1_idx, req.parent_l2_idx)}
    if req.level not in ancestors:
        raise HTTPException(status_code=400, detail="level 参数只支持 level1、level2 或 level3")
    for index in ancestors[req.level]:
        if index is None or not 0 <= index < len(siblings):
            raise HTTPException(status_code=400, detail="父级指标索引缺失或越界")
        siblings = siblings[index].get("children") or []
    if not (0 <= req.from_index < len(siblings) and 0 <= req.to_index < len(siblings)):
        raise HTTPException(status_code=400, detail="移动位置超出当前指标范围")
    return siblings


@router.post("/workflow/reorder-indicators", dependencies=[Depends(_require_body_workflow)])
async def reorder_indicators(req: ReorderRequest):
    """仅允许同父级内移动。先验证索引，保留原台账并按新顺序重排表格。"""
    with _state_edit(req.session_id):
        values = _checked_state(req)
        system = deepcopy(values.get("indicator_system") or {})
        if not system.get("level1_indicators"):
            raise HTTPException(status_code=400, detail="指标体系尚未生成")
        siblings = _ordered_siblings(system, req)
        if req.from_index == req.to_index:
            return {"success": True, "message": "指标顺序未变", "data": {
                "score_version": _version(values), "review_steps": values.get("review_steps") or [],
            }}
        siblings.insert(req.to_index, siblings.pop(req.from_index))
        for number, item in enumerate(siblings, 1):
            item["order"] = number
        updates = _reset_derived(values, 3, preserve_scores=True)
        updates["score_version"] = _version(values) + 1
        updates["indicator_system"] = system
        if 3 in (values.get("step_results") or {}):
            updates["step_results"] = _revised_steps(
                values, 3, json.dumps(system, ensure_ascii=False, indent=2), "reorder",
            )
        current = {**values, **updates}
        if values.get("score_table") or values.get("indicator_score_map"):
            updates["score_table"] = scoring.render_score_table(current)
        if values.get("score_summary") or values.get("indicator_score_map"):
            updates["score_summary"] = scoring.compute_score_summary(current)
        _persist_state(req.session_id, updates)
        return {"success": True, "message": "指标重排序完成", "data": {
            "score_version": updates["score_version"], "review_steps": updates["review_steps"],
        }}
