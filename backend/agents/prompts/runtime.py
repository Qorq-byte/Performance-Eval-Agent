"""按步骤选取通用模板，按真实指标树匹配局部补充规则。"""
from dataclasses import dataclass
from datetime import datetime
import re

from backend.agents.prompts.default_prompts import (
    PromptTemplateFactory, TemperatureProfile, _STYLE_INSTRUCTIONS,
    compose_human_template, render_template, system_variables,
)

DELIMITER = "\n\n---\n\n"


def default_content(step: int) -> str:
    return DELIMITER.join((
        PromptTemplateFactory.build_raw_system_prompt(step),
        PromptTemplateFactory.build_raw_human_prompt(step),
    ))


def is_scoped(row) -> bool:
    return bool(row.indicator_level or (row.parent_indicator or "").strip() or (row.dimension or "").strip())


def is_seed(row) -> bool:
    return (row.is_system and row.modified_by is None
            and row.change_log in ("系统初始化默认模板", "系统默认模板更新"))


def effective_content(row) -> str:
    # 未人工修改的初始化行跟随内置版本更新，无需覆盖线上模板或历史。
    if is_seed(row):
        return default_content(row.step_number)
    return row.prompt_content or ""


def active_templates(rows) -> dict[int, int]:
    """同一步内版本号只在本行有意义。未编辑的种子记录让位于显式保存的模板。"""
    ordered = sorted(
        (r for r in rows if not is_scoped(r) and (r.prompt_content or "").strip()),
        key=lambda r: (not is_seed(r), r.updated_at or datetime.min, r.id),
    )
    return {r.step_number: r.id for r in ordered}


def _dimension(label: str) -> str:
    return re.sub(r"(?:类)?(?:指标)?$", "", label.strip())


def _targets(row, tree: dict):
    """层级、上级、维度须同时命中同一个节点，避免将一条规则套用到整棵树。"""
    def walk(nodes, level=1, dimension="", parent=None):
        if level > 3 or not isinstance(nodes, list):
            return
        for node in nodes:
            if not isinstance(node, dict):
                continue
            dim = dimension or _dimension(str(node.get("dimension") or node.get("name") or ""))
            if (node.get("id") and (not row.indicator_level or row.indicator_level == level)
                    and (not row.dimension or _dimension(row.dimension) == dim)
                    and (not row.parent_indicator or (parent and row.parent_indicator in (
                        str(parent.get("name") or "").strip(), str(parent.get("id") or ""),
                    )))):
                yield str(node["id"])
            yield from walk(node.get("children"), level + 1, dim, node)

    if isinstance(tree, dict):
        yield from walk(tree.get("level1_indicators"))


@dataclass(frozen=True)
class Template:
    """脱离 ORM 的只读副本，系统消息和用户消息可以安全复用同一版。"""
    template_id: int
    version: int
    content: str
    source: str
    indicator_level: int | None
    parent_indicator: str
    dimension: str

    @classmethod
    def freeze(cls, row):
        return cls(row.id, row.version or 1, effective_content(row).replace("\r\n", "\n"),
                   "system" if row.is_system else "custom", row.indicator_level,
                   (row.parent_indicator or "").strip(), (row.dimension or "").strip())

    def scope(self):
        return {"indicator_level": self.indicator_level, "parent_indicator": self.parent_indicator,
                "dimension": self.dimension}

    def label(self, step, tree):
        ids = list(_targets(self, tree))
        labels = [f"{self.indicator_level}级" if self.indicator_level else "", self.dimension,
                  f"上级为{self.parent_indicator}" if self.parent_indicator else ""]
        if ids:
            labels.append("指标 ID " + "、".join(ids))
        elif step != 3 or tree:
            return None
        # 第 3 步首次构建指标树之前，只能按待生成的层级和维度描述适用范围。
        return "【补充规则，仅适用于" + "，".join(filter(None, labels)) + "】"


@dataclass(frozen=True)
class Selection:
    main: Template | None = None
    scoped: tuple[Template, ...] = ()

    @classmethod
    def from_rows(cls, step, rows):
        selected = active_templates(rows).get(step)
        main = next((Template.freeze(row) for row in rows if row.id == selected), None)
        supplements = tuple(Template.freeze(row) for row in rows
                            if is_scoped(row) and (row.prompt_content or "").strip())
        return cls(main, supplements)

    def resolve(self, step, tree, trace=None):
        main = self.main
        default = default_content(step)
        content = main.content if main else default
        system, _, human = content.partition(DELIMITER)
        human = human.strip() or PromptTemplateFactory.build_raw_human_prompt(step)
        matched = []
        for row in self.scoped:
            # 细粒度模板恢复为系统默认后不应再把整步模板重复附加一遍。
            if row.content == default or not (label := row.label(step, tree)):
                continue
            extra_system, _, extra_human = row.content.partition(DELIMITER)
            if extra_system.strip():
                system += f"\n\n{label}\n{extra_system}"
            if extra_human.strip():
                human += f"\n\n{label}\n{extra_human}"
            matched.append({"template_id": row.template_id, "version": row.version, **row.scope()})
        if isinstance(trace, dict):
            trace.update({"source": main.source if main else "builtin",
                          "template_id": main.template_id if main else None,
                          "version": main.version if main else None, "scoped": matched})
        return system, compose_human_template(step, human)


def render_system(step, template, profile, values):
    inputs = system_variables(profile, values)
    # 旧模板可能直接存下普通档的文案，切换温度时要替换原文，不能并列冲突指令。
    if "{style_instruction}" not in template:
        for style in _STYLE_INSTRUCTIONS.values():
            if style in template:
                template = template.replace(style, "{style_instruction}", 1)
                break
        else:
            template += "\n{style_instruction}"
    if step in (9, 10) and "{language_style_instruction}" not in template:
        template += "\n{language_style_instruction}"
    return render_template(template, inputs)
