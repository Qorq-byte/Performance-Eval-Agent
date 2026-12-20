"""工作流、人工重组和历史快照共用的报告章节规则。"""
from __future__ import annotations

import re

from backend.agents.tools.structured_output import split_step7_output
from backend.services.workflow_evidence import report_evidence_index

# key 保留原有客户端标识。章节号仅在展示时生成。
CHAPTERS = {
    "step13_work_intro": (13, "work_introduction", "绩效评价工作开展情况"),
    "step12_basic_info": (12, "basic_info", "项目基本情况"),
    "step6_indicator_system": (6, "evaluation_table", "评价指标体系"),
    "step7_indicator_analysis": (7, "indicator_analysis", "指标得分及分析"),
    "step11_comprehensive": (11, "comprehensive_evaluation", "综合评价分析及结论"),
    "step8_experience": (8, "experience_summary", "主要经验做法"),
    "step9_problems": (9, "problems_analysis", "存在问题及原因分析"),
    "step10_suggestions": (10, "suggestions", "改进建议"),
}
_NUMBERS = "一二三四五六七八"
_PREFIX = re.compile(r"^\s*(?:#{1,6}\s*)?(?:[一二三四五六七八九十\d]+[、.．]\s*)?")
_ALIASES = {s: key for key, (_, field, title) in CHAPTERS.items() for s in (field, key, title)}
_DEFAULT = [{"key": k, "name": v[2], "enabled": True} for k, v in CHAPTERS.items()]


def normalize_sections(items) -> list[dict]:
    """兼容旧版状态字段名、带序号标题以及前端保存的对象数组。"""
    result, seen = [], set()
    for raw in items or []:
        item = raw if isinstance(raw, dict) else {"key": raw}
        alias = _PREFIX.sub("", str(item.get("key") or "")).strip()
        key = _ALIASES.get(alias)
        if not key or key in seen:
            continue
        seen.add(key)
        name = _PREFIX.sub("", str(item.get("name") or "")).strip() or CHAPTERS[key][2]
        result.append({"key": key, "name": name, "enabled": item.get("enabled", True) is not False,
                       "client_editable": item.get("client_editable", True) is not False})
    return result


def admin_order(db) -> list[dict]:
    """新会话快照使用后台步骤 14 的有效配置，未指定的章节保留默认顺序。"""
    from backend.models.user_models import ReportModuleSequence

    rows = db.query(ReportModuleSequence).filter_by(step_number=14).order_by(
        ReportModuleSequence.sort_order, ReportModuleSequence.id
    ).all()
    configured = normalize_sections([
        {"key": row.module_key, "name": row.module_name, "enabled": row.is_visible,
         "client_editable": row.client_editable} for row in rows
    ])
    return normalize_sections([*configured, *_DEFAULT]) if configured else []


def order_for(state: dict) -> list[dict]:
    system = state.get("system_config") or {}
    default = normalize_sections(system.get("report_section_order")) or normalize_sections(_DEFAULT)
    custom = normalize_sections(state.get("report_section_order"))
    if not custom:
        return default
    # 管理端锁定的项不能通过旧客户端移除、改名或调整顺序。
    locked = {index: item for index, item in enumerate(default) if not item["client_editable"]}
    keys = {item["key"] for item in locked.values()}
    custom = [item for item in custom if item["key"] not in keys]
    for index, item in locked.items():
        custom.insert(index, item)
    return custom


def chapter_text(state: dict, field: str, *, snapshot: bool = False) -> str:
    key = _ALIASES.get(field)
    value = state.get(field)
    if key:
        steps = state.get("step_results") or {}
        number = CHAPTERS[key][0]
        step = steps.get(number) or steps.get(str(number))
        body = step.get("content") if isinstance(step, dict) else step
        value = (body if snapshot else value) or value or body or state.get(key)
    text = value.strip() if isinstance(value, str) else ""
    if field == "indicator_analysis":
        prose = (state.get("step7_prose") or "").strip()
        if not prose and text:
            _, prose = split_step7_output(text)
        table = (state.get("score_table") or "").strip()
        if state.get("score_version") and table:
            # 人工台账更新后不复用旧模型评语中的分数。审核后手改的正文可与新表并列。
            step = (state.get("step_results") or {}).get(7) or (state.get("step_results") or {}).get("7") or {}
            version = step.get("score_version") if isinstance(step, dict) else None
            if version != state["score_version"] or table in prose:
                return table if version != state["score_version"] else prose
            return "\n\n".join(filter(None, (table, prose)))
        return prose or table or (text if "step7_prose" not in state else "")
    if field == "basic_info":
        names = state.get("module_names") or {}
        extras = [f"### {names.get(k, k)}\n\n{v.strip()}"
                  for k, v in (state.get("basic_info_modules") or {}).items()
                  if isinstance(v, str) and v.strip() and v.strip() not in text]
        text = "\n\n".join(filter(None, (text, *extras)))
    return text


def assemble(state: dict, *, include=None, show_title=True, snapshot=False) -> tuple[str, int]:
    """返回正文与章节数，复核中的旧正文以提示代替。"""
    review = set(state.get("review_steps") or [])
    allowed = {s["key"] for s in normalize_sections(include)} if include else None
    chapters = []
    for item in order_for(state):
        key = item["key"]
        if not item["enabled"] or (allowed is not None and key not in allowed):
            continue
        step, field, _ = CHAPTERS[key]
        text = chapter_text(state, field, snapshot=snapshot)
        if step in review:
            text = "待复核：上游结果已修改。"
        elif not text or text.startswith(("[调用失败", "[模型")):
            text = "（本部分内容尚未生成）"
        title = f"{_NUMBERS[len(chapters)]}、{item['name']}"
        first, _, rest = text.partition("\n")
        if first.startswith("#") and _PREFIX.sub("", first).strip() == item["name"] and rest.strip():
            text = rest.strip()
        # 生成内容中原有的小标题不能与章节平级。
        text = re.sub(r"^#{1,2}\s+", "### ", text, flags=re.MULTILINE)
        chapters.append((title, text))
    sections = []
    if show_title:
        sections.append(f"# {state.get('project_name') or '绩效评价报告'}")
    if chapters:
        if state.get("report_template") != "simple":
            sections.extend(["## 目 录\n\n" + "\n".join(t for t, _ in chapters), "---"])
        sections.extend(f"## {title}\n\n{text}" for title, text in chapters)
    if state.get("report_template") == "detail":
        files = []
        for item in state.get("uploaded_files") or []:
            original = item.get("original_name") if isinstance(item, dict) else None
            if isinstance(original, str):
                name = " ".join(original.replace("\\", "/").split("/")[-1].split())
                if name:
                    files.append(f"- {name}")
        if files:
            sections.append("## 项目资料清单\n\n" + "\n".join(files))
    evidence = report_evidence_index(state.get("step_evidence") or {})
    if evidence:
        sections.append(evidence)
    sections.extend(["---", "*报告由 Performance Eval Agent 自动生成*"])
    return "\n\n".join(sections), len(chapters)
