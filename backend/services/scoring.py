"""指标评分的程序汇总、等级阈值与可审阅台账。所有调用方只从当前指标树取满分。"""
from __future__ import annotations

import json
from collections import Counter
from itertools import groupby

from loguru import logger

from backend.agents.tools.score_validator import (
    actual_indicator_score,
    allocation_valid,
    indicator_full_score,
    score_number,
    validate_indicator_scores,
)

DEFAULT_THRESHOLDS = {"excellent": 90, "good": 80, "medium": 60}


def normalize_thresholds(mapping: dict) -> dict:
    """管理端历史字段 pass 与汇总接口的 medium 都表示合格线。"""
    if not isinstance(mapping, dict):
        raise ValueError("评分阈值必须为对象")
    raw = {**DEFAULT_THRESHOLDS, **mapping}
    if "medium" not in mapping and "pass" in mapping:
        raw["medium"] = mapping["pass"]
    result = {key: score_number(raw[key]) for key in DEFAULT_THRESHOLDS}
    if None in result.values() or not result["excellent"] > result["good"] > result["medium"]:
        raise ValueError("评分阈值应满足 100 ≥ 优秀线 > 良好线 > 合格线 ≥ 0")
    return result


def _stored_thresholds(config: dict) -> dict:
    try:
        return normalize_thresholds(config.get("rating_thresholds", {}))
    except (ValueError, AttributeError):
        logger.warning("评分阈值配置无效，采用历史默认阈值 90/80/60")
        return DEFAULT_THRESHOLDS.copy()


def load_rating_thresholds(db) -> dict:
    """创建工作流时读取一次。旧会话沿用快照，后台改动不改写历史报告。"""
    from backend.models.user_models import ModelConfig

    row = db.query(ModelConfig).filter(ModelConfig.platform == "system_config").first()
    try:
        settings = json.loads(row.api_base_url) if row and row.api_base_url else {}
    except (ValueError, TypeError):
        logger.warning("系统设置解析失败，采用历史默认阈值 90/80/60")
        settings = {}
    return _stored_thresholds(settings)


def _nodes(items):
    return [item for item in items if isinstance(item, dict)] if isinstance(items, list) else []


def score_rows(state: dict) -> list[dict]:
    """按当前树顺序对齐台账，保留零分，未知 ID 与树内旧值不参与计算。"""
    system = state.get("indicator_system") or {}
    level1 = _nodes(system.get("level1_indicators"))
    scores = state.get("indicator_score_map") or {}
    rows = []
    for i, top in enumerate(level1):
        level2 = _nodes(top.get("children"))
        for j, group in enumerate(level2):
            level3 = _nodes(group.get("children"))
            for k, leaf in enumerate(level3):
                key = leaf.get("id")
                if not isinstance(key, str):
                    key = ""
                actual = actual_indicator_score(leaf, scores) if key and not leaf.get("children") else None
                entry = scores[key] if actual is not None else {}
                legacy = score_number(leaf.get("actual_score", leaf.get("score_obtained")))
                rows.append({
                    "indicator_id": key, "indicator_name": leaf.get("name", ""),
                    "level1_name": top.get("name", ""), "level1_score": indicator_full_score(top),
                    "level2_name": group.get("name", ""), "level2_score": indicator_full_score(group),
                    "level3_name": leaf.get("name", ""), "full_score": indicator_full_score(leaf),
                    "level1_index": i, "level2_index": j, "level3_index": k,
                    "level1_count": len(level1), "level2_count": len(level2), "level3_count": len(level3),
                    "indicator_explanation": leaf.get("explanation") or "",
                    "scoring_standard": leaf.get("scoring_standard") or "",
                    "actual_score": actual, "legacy_actual_score": legacy if actual is None else None,
                    "score_reason": entry.get("score_reason") or "",
                    "source": entry.get("source") or ("legacy" if entry else ""),
                    "evidence_id": entry.get("evidence_id") or "",
                    "evidence_anchor": entry.get("evidence_anchor"),
                })
    # 重复编号不能将一条台账重复加总。
    counts = Counter(row["indicator_id"] for row in rows)
    for row in rows:
        if counts[row["indicator_id"]] > 1:
            row.update(actual_score=None, score_reason="", source="", evidence_id="", evidence_anchor=None)
    return rows


def _aggregate(rows: list[dict], level: int) -> list[dict]:
    """对未核实的项目只展示已核实小计，未核实项目的得分率留空。"""
    items = []
    for _, group in groupby(rows, key=lambda row: row[f"level{level}_index"]):
        members = list(group)
        full = sum(row["full_score"] or 0 for row in members)
        known = [row["actual_score"] for row in members if row["actual_score"] is not None]
        total = sum(known)
        complete = len(known) == len(members)
        result = {
            "name": members[0][f"level{level}_name"],
            "full_score": round(full, 2),
            "actual_score": round(total, 2) if level < 3 else members[0]["actual_score"],
            "score_rate": round(total / full * 100, 1) if full and complete else None,
            "complete": complete,
        }
        if level < 3:
            result["items"] = _aggregate(members, level + 1)
        else:
            result["indicator_id"] = members[0]["indicator_id"]
        items.append(result)
    return items


def compute_score_summary(state: dict, thresholds: dict | None = None) -> dict:
    """工作流、读取接口和人工补分共享。完整评级要求满分分配及每个叶子均通过校验。"""
    limits = _stored_thresholds(state.get("system_config") or {})
    if thresholds:
        overrides = dict(thresholds)
        if "pass" in overrides and "medium" not in overrides:
            overrides["medium"] = overrides.pop("pass")
        limits = normalize_thresholds({**limits, **overrides})

    validation = validate_indicator_scores(state.get("indicator_system") or {})
    rows = score_rows(state)
    known = [row["actual_score"] for row in rows if row["actual_score"] is not None]
    total = round(sum(known), 2)
    full = round(sum(row["full_score"] or 0 for row in rows), 2)
    valid = bool(rows) and allocation_valid(validation)
    complete = valid and len(known) == len(rows)
    grade = "待核实"
    if complete:
        grade = next((label for key, label in (
            ("excellent", "优秀"), ("good", "良好"), ("medium", "合格"),
        ) if total >= limits[key]), "不合格")
    groups = _aggregate(rows, 1)
    return {
        "total_score": total, "total_full": full, "score_100": total if complete else None,
        "grade": grade, "complete": complete, "allocation_valid": valid,
        "scored_count": len(known), "total_count": len(rows), "missing_count": len(rows) - len(known),
        "thresholds": limits, "level1_scores": groups,
        "disposition": state.get("score_disposition") or {},
        "chart_data": {
            "categories": [group["name"] for group in groups],
            "full_scores": [group["full_score"] for group in groups],
            "actual_scores": [group["actual_score"] for group in groups],
            "score_rates": [group["score_rate"] for group in groups],
        },
    }


def deduction_points(state: dict) -> list[dict]:
    """仅从当前可用台账提取扣分项，防止旧编号、旧名称或旧满分污染后续步骤。"""
    points = []
    for row in score_rows(state):
        actual, full = row["actual_score"], row["full_score"]
        if actual is None or actual >= full:
            continue
        points.append({
            **{key: row[key] for key in ("indicator_id", "indicator_name", "level1_name",
                                        "level2_name", "full_score", "actual_score", "score_reason")},
            "deduction": round(full - actual, 2), "selected": True, "source": "score_map",
        })
    return points


def _cell(value) -> str:
    # 现有 Word 和 PDF 导出器均以竖线分列，字号和内容不应改变表格结构。
    return " ".join(str(value).splitlines()).replace("|", "｜").strip()


def render_score_table(state: dict) -> str:
    """人工调整后可逐项复查分值、理由和依据，历史无来源记录不虚构证据。"""
    rows = score_rows(state)
    if not rows:
        return ""
    lines = [
        "| 一级指标 | 二级指标 | 三级指标 | 分值 | 得分 | 得分率 | 理由 | 依据 |",
        "|---|---|---|---|---|---|---|---|",
    ]
    for _, members in groupby(rows, key=lambda row: (row["level1_index"], row["level2_index"])):
        full_total = total = 0.0
        for row in members:
            full, actual = row["full_score"], row["actual_score"]
            full_total += full or 0
            total += actual or 0
            rate = f"{actual / full * 100:.1f}%" if actual is not None and full else "—"
            basis = {"manual": "人工确认", "legacy": "历史台账"}.get(row["source"])
            if not basis:
                anchor = row["evidence_anchor"] or {}
                basis = "、".join(anchor.get("matched") or []) or row["evidence_id"] or "—"
            cells = (row["level1_name"], row["level2_name"], row["indicator_name"],
                     f"{full:g}" if full else "待核实", f"{actual:g}" if actual is not None else "待核实",
                     rate, row["score_reason"] or "—", basis)
            lines.append("| " + " | ".join(map(_cell, cells)) + " |")
        name = _cell(row["level2_name"])
        lines.append(f"| | **{name} 已核实小计** | | **{full_total:g}** | **{total:g}** | — | | |")
    return "\n".join(lines)
