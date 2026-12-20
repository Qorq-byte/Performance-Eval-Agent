"""
四维度分值校验工具
严格按客户端需求实现分值分配的自动化校验
"""
import math
from typing import List, Optional
from loguru import logger
from backend.services.evidence_anchor import ANCHOR_KINDS, PROJECT_ID
from backend.agents.states.performance_state import (
    IndicatorInfo,
    IndicatorSystem,
    ScoreValidationResult,
    ScoreValidationDetail,
)


class ScoreValidator:
    """
    四维度分值校验器

    一维度：所有一级/二级/三级指标分值总和=100分
    二维度：一级=其二级之和=其三级之和
    三维度：二级=其三级之和
    四维度：产出+效益指标分值总和达到 60 分时预警
    """

    # 产出和效益类指标的关键词匹配
    OUTPUT_KEYWORDS = ["产出", "output", "结果"]
    BENEFIT_KEYWORDS = ["效益", "benefit", "效果", "影响", "满意度"]

    def __init__(self):
        self._reset()

    def _reset(self):
        """重置校验状态"""
        self.validations: List[ScoreValidationDetail] = []
        self.warnings: List[str] = []

    def validate(self, indicator_system: IndicatorSystem) -> ScoreValidationResult:
        """
        对完整指标体系执行四维度校验

        Args:
            indicator_system: 完整的指标体系

        Returns:
            ScoreValidationResult: 校验结果
        """
        self._reset()
        issue = indicator_tree_error(indicator_system)
        if issue:
            return {
                "overall_passed": False,
                "validations": [{
                    "dimension": 0,
                    "passed": False,
                    "message": issue,
                    "details": None
                }],
                "warnings": [issue]
            }
        level1 = indicator_system["level1_indicators"]
        # 历史树未必写入 level，按真实嵌套关系检查。有冲突的显式层级不能静默覆盖。
        for depth in (1, 2, 3):
            for node in self._collect_all_level(level1, depth):
                if node.get("level", depth) != depth or isinstance(node.get("level"), bool):
                    self._add_validation(0, False, f"「{node['name']}」层级与实际位置不符")
                children = node.get("children") or []
                if (depth < 3) != bool(children):
                    self._add_validation(0, False, f"「{node['name']}」层级不完整或超过三级")
                if any(child.get("parent_id") not in (None, "", node["id"]) for child in children):
                    self._add_validation(0, False, f"「{node['name']}」的下级指标指向了其他父级")
                if not indicator_full_score(node):
                    self._add_validation(0, False, f"「{node['name']}」满分缺失或无效")

        # 一维度：总分=100
        self._validate_dimension_1(level1)

        # 二维度：一级分=二级和=三级和
        self._validate_dimension_2(level1)

        # 三维度：二级分=三级和
        self._validate_dimension_3(level1)

        # 四维度：产出+效益<60预警
        self._validate_dimension_4(level1)

        overall_passed = all(v["passed"] for v in self.validations)

        result: ScoreValidationResult = {
            "overall_passed": overall_passed,
            "validations": self.validations,
            "warnings": self.warnings
        }

        logger.info(
            f"分值校验完成: overall_passed={overall_passed}, "
            f"validations={len(self.validations)}, warnings={len(self.warnings)}"
        )
        return result

    # ─── 一维度 ──────────────────────────────────────
    def _validate_dimension_1(self, level1: List[IndicatorInfo]):
        """一维度：各层级总分=100"""
        total_l1 = self._sum_scores(level1)
        total_l2 = self._sum_scores(self._collect_all_level(level1, 2))
        total_l3 = self._sum_scores(self._collect_all_level(level1, 3))

        passed = True
        details_parts = []

        if not self._approx_equal(total_l1, 100.0):
            passed = False
            details_parts.append(f"一级指标总分={total_l1}，应为100")
        else:
            details_parts.append(f"一级指标总分={total_l1} ✓")

        if not self._approx_equal(total_l2, 100.0):
            passed = False
            details_parts.append(f"二级指标总分={total_l2}，应为100")
        else:
            details_parts.append(f"二级指标总分={total_l2} ✓")

        if not self._approx_equal(total_l3, 100.0):
            passed = False
            details_parts.append(f"三级指标总分={total_l3}，应为100")
        else:
            details_parts.append(f"三级指标总分={total_l3} ✓")

        self._add_validation(1, passed, "所有指标层级总分=100分校验", "; ".join(details_parts))

    # ─── 二维度 ──────────────────────────────────────
    def _validate_dimension_2(self, level1: List[IndicatorInfo]):
        """二维度：每个一级=其二级之和=其三级之和"""
        passed = True
        details_parts = []

        for l1 in level1:
            name = l1.get("name", "未命名")
            l1_score = indicator_full_score(l1) or 0
            children = l1.get("children", []) or []
            l2_sum = self._sum_scores(children)
            l3_sum = self._sum_scores(self._collect_all_level([l1], 3))

            if not self._approx_equal(l1_score, l2_sum):
                passed = False
                details_parts.append(
                    f"「{name}」一级={l1_score} ≠ 二级和={l2_sum}"
                )
            if not self._approx_equal(l1_score, l3_sum):
                passed = False
                details_parts.append(
                    f"「{name}」一级={l1_score} ≠ 三级和={l3_sum}"
                )

        if passed:
            details_parts.append("所有一级指标等于其二级/三级指标分值之和 ✓")

        self._add_validation(
            2, passed,
            "每个一级指标=其二级之和=其三级之和",
            "; ".join(details_parts) if details_parts else "全部通过"
        )

    # ─── 三维度 ──────────────────────────────────────
    def _validate_dimension_3(self, level1: List[IndicatorInfo]):
        """三维度：每个二级=其三级之和"""
        passed = True
        details_parts = []

        all_l2 = self._collect_all_level(level1, 2)
        for l2 in all_l2:
            name = l2.get("name", "未命名")
            l2_score = indicator_full_score(l2) or 0
            children = l2.get("children", []) or []
            l3_sum = self._sum_scores(children)

            if not self._approx_equal(l2_score, l3_sum):
                passed = False
                details_parts.append(
                    f"「{name}」二级={l2_score} ≠ 三级和={l3_sum}"
                )

        if passed:
            details_parts.append("所有二级指标等于其三级指标分值之和 ✓")

        self._add_validation(
            3, passed,
            "每个二级指标=其三级之和",
            "; ".join(details_parts) if details_parts else "全部通过"
        )

    # ─── 四维度 ──────────────────────────────────────
    def _validate_dimension_4(self, level1: List[IndicatorInfo]):
        """四维度的建议值只作策略提示，不影响分值合计。"""
        warnings_generated = []
        details = []
        for level, name in enumerate(("一级", "二级", "三级"), 1):
            nodes = self._collect_all_level(level1, level)
            total = self._sum_scores([item for item in nodes if self._is_output_or_benefit(item["name"])])
            details.append(f"{name}产出+效益={total}")
            if total >= 60:
                warnings_generated.append(f"{name}指标中产出+效益分值={total}≥60，建议<60分")
        self.warnings.extend(warnings_generated)
        self._add_validation(4, not warnings_generated, "产出+效益指标分值建议低于60分", ", ".join(details))

    # ─── 工具方法 ────────────────────────────────────
    def _sum_scores(self, indicators: List[IndicatorInfo]) -> float:
        """计算指标列表的分值总和"""
        return round(
            sum(indicator_full_score(ind) or 0 for ind in indicators), 2
        )

    def _collect_all_level(
        self,
        indicators: List[IndicatorInfo],
        target_level: int
    ) -> List[IndicatorInfo]:
        """按真实深度收集，兼容省略 level 的旧记录。"""
        result = indicators
        for _ in range(1, target_level):
            result = [child for node in result for child in node.get("children") or []]
        return result

    def _is_output_or_benefit(self, name: str) -> bool:
        """判断指标名称是否属于产出或效益类"""
        name_lower = name.lower()
        return any(
            kw in name_lower for kw in self.OUTPUT_KEYWORDS + self.BENEFIT_KEYWORDS
        )

    def _approx_equal(self, a: float, b: float, tolerance: float = 0.01) -> bool:
        """浮点数近似相等判断"""
        return abs(a - b) <= tolerance

    def _add_validation(
        self,
        dimension: int,
        passed: bool,
        message: str,
        details: Optional[str] = None
    ):
        self.validations.append(
            ScoreValidationDetail(
                dimension=dimension,
                passed=passed,
                message=message,
                details=details
            )
        )


# 便捷函数
def validate_indicator_scores(indicator_system: IndicatorSystem) -> ScoreValidationResult:
    """便捷校验函数"""
    validator = ScoreValidator()
    return validator.validate(indicator_system)

def score_number(value):
    """Use None for missing, malformed or non-finite scores. Zero is a score."""
    if isinstance(value, bool):
        return None
    try:
        number = float(value)
    except (TypeError, ValueError, OverflowError):
        return None
    return number if math.isfinite(number) and 0 <= number <= 100 else None


def indicator_full_score(indicator):
    return score_number(indicator.get("score", indicator.get("max_score")))


def actual_indicator_score(indicator, scores, indicator_id=None):
    """只认当前指标的评分台账。旧台账可能没有来源字段，树内得分保留给人工复核。"""
    key = indicator_id or indicator.get("id")
    entry = scores.get(key) if isinstance(scores, dict) and isinstance(key, str) else None
    if not isinstance(entry, dict) or entry.get("indicator_id", key) != key:
        return None
    full = indicator_full_score(indicator)
    actual = score_number(entry.get("actual_score"))
    if not full or actual is None or actual > full or score_number(entry.get("full_score", full)) != full:
        return None
    source = entry.get("source")
    if source not in (None, "", "manual", "legacy", "project_evidence"):
        return None
    anchor = entry.get("evidence_anchor")
    if anchor is not None or source == "project_evidence":
        if not isinstance(anchor, dict) or anchor.get("ok") is not True or anchor.get("kind") not in ANCHOR_KINDS:
            return None
        matched = anchor.get("matched")
        if (not isinstance(matched, (list, tuple)) or not matched
                or not all(isinstance(x, str) and x.strip() for x in matched)):
            return None
        if anchor["kind"] in {"evidence_id", "material_id", "evidence_locator"}:
            if not all(PROJECT_ID.fullmatch(x) for x in matched):
                return None
    return actual


def indicator_tree_error(system):
    """Validate required fields without inventing names, IDs or scores."""
    ids = set()

    def check(nodes):
        if not isinstance(nodes, list) or not nodes:
            return "指标列表为空或格式错误"
        for node in nodes:
            if not isinstance(node, dict):
                return "指标必须是对象"
            identifier, name = node.get("id"), node.get("name")
            if not isinstance(identifier, str) or not identifier.strip() or identifier in ids:
                return "指标 ID 缺失或重复"
            if not isinstance(name, str) or not name.strip():
                return "指标名称缺失"
            ids.add(identifier)
            if node.get("score") is not None and score_number(node["score"]) is None:
                return "指标分值超出 0–100 或格式错误"
            if node.get("children") is not None and not isinstance(node["children"], list):
                return "下级指标必须是列表"
            if node.get("children"):
                error = check(node["children"])
                if error:
                    return error
        return ""

    return check(system.get("level1_indicators")) if isinstance(system, dict) else "指标体系必须是对象"


def allocation_valid(validation):
    """Treat total and hierarchy as hard checks, with allocation policy warnings separate."""
    return all(result["passed"] for result in validation["validations"] if result["dimension"] != 4)
