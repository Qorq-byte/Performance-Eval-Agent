"""Step evidence from authorized uploads and the administrator-maintained knowledge base.

默认按步骤意图和取证面融合 BM25 分数，末条项目证据优先补充未覆盖的数值字段。
显式查询按传入问题单独检索。两种路径均按规范化文本去重，并保留原文编号和位置。
项目与知识库分别计数，默认上限为 3 和 2 条。第 7 步可按小项目的材料量扩大覆盖范围。
"""
import re
from functools import lru_cache
from typing import Dict, List, Optional, Tuple

from sqlalchemy import or_

from backend.models.user_models import KnowledgeBase
from backend.services import retrieval
from backend.services.evidence_anchor import (
    CHUNK_SIZE, EXTRACTED_LINE, LOCATION_PREFIXES, MAX_INDEX_CHARS_PER_DOC, PROJECT_ID, doc_label,
)

# 返回条数。只改排序、不改预算，基线的提升才归因于排序本身。
PROJECT_LIMIT = 3
KNOWLEDGE_LIMIT = 2
#: 证据块向上下各扩几行（批次 50）。
#: 单行摘录经常缺主语/表头：模型看到「78%」却不知道是什么的 78%，
#: 于是引用对了、话说不全。扩两行能让一句事实带上它的上下文。
CONTEXT_RADIUS = 2

# ── 小材料全给（Batch 19）────────────────────────────────────────────
# 实测（29 份备份）：材料只有 16 行时，3 条块合计 **53 字**；而分类原文里一个块编号都没有，
# 于是模型只能写「fe_wf_sample.txt」这种文件名级引用——台账记成「引用无法定位」，
# 36 条真实失败里有 24 条属于这一类。问题不在模型，在于「可引的东西没下发」。
# 只对步骤 7 生效：那是唯一做锚点校验的步骤，其它步骤没有实测证据支持改动。
ADAPTIVE_PROJECT_STEPS = (7,)
# 材料总字数不超过这个预算时，才允许整份下发（超过仍按 PROJECT_LIMIT）。
PROJECT_CHAR_BUDGET = 6000
# 整份下发也要有条数上限：几千个短块会把提示词撑爆。
MAX_ADAPTIVE_PROJECT_BLOCKS = 40
INDEX_CACHE_SIZE = 4
# 步骤词表保留为「排序上的轻微偏好」，权重远小于 BM25，不再决定排序。
STEP_TERM_BOOST = 1.05
# 线上是否启用「多取证面软融合」。关掉即退回 Batch 7 的单查询排序，便于 A/B 与回滚。
USE_FACET_PLAN = True
# 各取证面在融合分里的权重。1.0 会让面分与基础分等权，容易被面词带偏，故取 0.5。
FACET_WEIGHT = 0.5

STEP_TERMS = {
    1: ("资料", "预算", "合同", "验收"),
    2: ("项目", "时间", "金额", "预算", "支出", "目标", "数量", "验收"),
    3: ("指标", "目标", "产出", "效益", "满意度"),
    4: ("指标", "分值", "权重", "合计"),
    5: ("评分", "标准", "扣分", "依据"),
    6: ("指标", "分值", "标准", "评价"),
    7: ("得分", "扣分", "指标", "实际", "完成", "验收"),
    8: ("经验", "措施", "成效", "做法"),
    9: ("问题", "原因", "扣分", "偏差", "未完成", "风险"),
    10: ("建议", "整改", "措施", "问题", "责任", "时限"),
    11: ("得分", "等级", "结论", "完成", "目标"),
    12: ("项目", "资金", "时间", "金额", "预算", "合同"),
    13: ("评价", "范围", "方法", "流程", "时间"),
}

# 每步「这一步到底要找什么」——原来被当成打分项的那组词，现在改成检索的查询句。
STEP_QUERIES = {
    1: "项目资料清单 已提供文件 缺失资料 合同 验收报告 立项批复",
    2: "项目总投资 投资估算 资金来源 合同价款 工期 支出进度 预算执行率 实际完成 满意度",
    3: "绩效目标 产出指标 效益指标 满意度目标 完成率 服务人口",
    4: "指标分值 权重 分值合计 评分细则",
    5: "评分标准 扣分标准 违约金 付款比例 变更审批 质量验收标准",
    6: "评价表 指标得分 评分依据 权重",
    7: "实际完成 未完成 遗留问题 整改 扣分 验收结论 满意度得分",
    8: "经验做法 可复制 管理措施 成效 例会 旁站",
    9: "问题 原因 进度滞后 凭证缺失 未整改 审计 风险",
    10: "整改建议 责任主体 整改时限 措施 落实",
    11: "总分 等级 结论 自评得分 目标完成 综合评价",
    12: "项目基本情况 项目单位 批复文号 建设内容 资金来源 建设地点",
    13: "评价范围 评价方法 时间安排 验收时间 组织形式",
    14: "最终报告 结论 责任单位 整改要求 数据来源",
}

# 每步三个「取证面」。各面按相关性加权，不强制每面占一条。
# 这三个面按绩效评价的通用结构写（资金 / 实施 / 结果），不针对某份具体资料，
# 换一份语料仍然成立——这一点很重要，否则就是对着评估集调参。
STEP_SUBQUERIES = {
    1: ("立项批复 可行性研究报告 批复文号", "合同 中标通知书 招标投标", "验收报告 检测报告 档案 清单"),
    2: ("总投资 投资估算 资金来源 财政拨款 专项债", "合同价款 工期 开工 竣工 参建单位", "累计支付 支出进度 预算执行率 实际完成 满意度"),
    3: ("绩效目标 产出指标 效益指标", "完成率 服务人口 覆盖范围 建设规模", "满意度目标 质量目标 时限要求"),
    4: ("分值 权重 评分细则 计算方法", "指标 评分标准 依据 等级", "扣分 加分 合计 满分"),
    5: ("评分标准 扣分标准 得分区间", "违约金 违约责任 合同条款", "付款比例 支付条件 变更审批 验收标准"),
    6: ("评价表 指标得分 评分依据", "质量评定 验收结论 合格", "权重 分值 等级 合计"),
    7: ("实际完成 完成率 未完成 差异", "遗留问题 整改 缺陷 返工", "扣分 得分 满意度 验收"),
    8: ("经验做法 管理措施 成效 亮点", "例会 旁站 检查 制度 台账", "可复制 推广 培训 标准化"),
    9: ("问题 原因 分析 风险", "进度滞后 延期 征地拆迁 协调", "凭证缺失 计量 审计 违规 不规范"),
    10: ("整改建议 措施 责任主体 整改时限", "落实 台账 闭环 跟踪", "预算执行 资金 支付 管理"),
    11: ("总分 得分 等级 结论", "自评 目标完成 综合评价", "成效 问题 建议"),
    12: ("项目名称 项目单位 批复文号 建设地点", "建设内容 规模 投资 工程量", "资金来源 工期 参建单位 验收"),
    13: ("评价范围 评价方法 组织形式", "时间安排 工作进度 阶段", "验收 时点 基准日 资料依据"),
    14: ("结论 等级 总分 评价意见", "问题 建议 责任单位 整改要求", "数据来源 依据 附件 出处"),
}

_INDEX_FIELDS = ("id", "source", "locator", "kind", "text", "step_number")


def _chunks(source_id, source, text, kind, step_number=None):
    location = ""
    for line_no, line in enumerate(text.splitlines(), 1):
        if not line.strip():
            continue
        if line.startswith(LOCATION_PREFIXES):
            location = line.strip("#= ")
            continue
        for offset in range(0, len(line), CHUNK_SIZE):
            fragment = line[offset:offset + CHUNK_SIZE].strip()
            if not fragment:
                continue
            yield {
                "id": f"{source_id}-{line_no}-{offset // CHUNK_SIZE + 1}",
                "source": source, "locator": f"{location + ' · ' if location else ''}提取文本第{line_no}行",
                "kind": kind, "text": fragment,
                "step_number": step_number,
            }


def _note_truncation(state, name, truncated_chars):
    """索引截断必须可见：写进 warnings（同一条只写一次）。"""
    if not truncated_chars or state is None:
        return
    noted = state.setdefault("_retrieval_truncated_files", [])
    if name in noted:
        return
    noted.append(name)
    state.setdefault("warnings", []).append(
        f"资料「{name}」超过 {MAX_INDEX_CHARS_PER_DOC} 字，其后 {truncated_chars} 字未建立检索索引，"
        "相关事实可能检索不到"
    )


def _project_chunks(state, name_filter=None) -> List[dict]:
    chunks: List[dict] = []
    for number, (name, content) in enumerate((state.get("all_raw_texts") or {}).items(), 1):
        label = doc_label(name)
        text = content or ""
        if len(text) > MAX_INDEX_CHARS_PER_DOC:
            _note_truncation(state, label, len(text) - MAX_INDEX_CHARS_PER_DOC)
            text = text[:MAX_INDEX_CHARS_PER_DOC]
        chunks.extend(_chunks(f"P{number}", label, text, "project"))
    return chunks


def _knowledge_chunks(db, step) -> List[dict]:
    if db is None:
        return []
    records = db.query(KnowledgeBase).filter(
        KnowledgeBase.is_active.is_(True),
        or_(KnowledgeBase.step_number == step, KnowledgeBase.step_number.is_(None)),
    ).order_by((KnowledgeBase.step_number == step).desc(), KnowledgeBase.id).limit(80)
    chunks: List[dict] = []
    for record in records:
        for hit in _chunks(f"K{record.id}", record.name, record.content[:20_000], "knowledge",
                           step_number=record.step_number):
            chunks.append(hit)
    return chunks


@lru_cache(maxsize=INDEX_CACHE_SIZE)
def _cached_index(scope: tuple, rows: tuple) -> retrieval.BM25Index:
    """按用户、会话和完整索引输入隔离。不可变行与索引共享原字符串。"""
    return retrieval.build_index(dict(zip(_INDEX_FIELDS, row)) for row in rows)


def clear_index_cache():
    _cached_index.cache_clear()


def step_query(state, step: int, extra: str = "") -> str:
    """步骤意图 → 检索查询句。没有 query 参数的调用方走这里。"""
    base = STEP_QUERIES.get(step) or STEP_QUERIES.get(2, "")
    parts = [base, extra or "", (state or {}).get("indicator_type") or ""]
    return " ".join(part for part in parts if part).strip()


def _norm_text(text: str) -> str:
    return re.sub(r"\s+", "", text or "").casefold()


def _score_map(index: retrieval.BM25Index, query: str, step: int,
               limit: int = 60) -> Dict[str, Tuple[float, retrieval.IndexedChunk]]:
    """一次查询 → {块id: (分数, 块)}，含步骤偏好与知识库亲和。"""
    terms = STEP_TERMS.get(step, ())
    out: Dict[str, Tuple[float, retrieval.IndexedChunk]] = {}
    for score, chunk in index.search(query, limit=limit):
        body = chunk.text.casefold()
        if any(term.casefold() in body for term in terms):
            score *= STEP_TERM_BOOST
        if chunk.kind == "knowledge" and chunk.step_number == step:
            score *= 1.1
        previous = out.get(chunk.id)
        if previous is None or score > previous[0]:
            out[chunk.id] = (score, chunk)
    return out


def _ordered(mapping: Dict[str, Tuple[float, retrieval.IndexedChunk]]):
    return sorted(mapping.values(), key=lambda item: (-item[0], item[1].id))


def _pick(ordered_items, project_limit: int, knowledge_limit: int) -> List[dict]:
    chosen, seen = [], set()
    for kind, limit in (("project", project_limit), ("knowledge", knowledge_limit)):
        if limit <= 0:
            continue
        count = 0
        for _, chunk in ordered_items:
            normalized = _norm_text(chunk.text)
            if chunk.kind != kind or not normalized or normalized in seen:
                continue
            seen.add(normalized)
            chosen.append(chunk.as_hit())
            count += 1
            if count == limit:
                break
    return chosen


def _rank(index: retrieval.BM25Index, query: str, step: int,
          project_limit: int, knowledge_limit: int) -> List[dict]:
    """单查询排序（显式传入 query 时走这条，评估的「问题模式」也用它）。"""
    return _pick(_ordered(_score_map(index, query, step)), project_limit, knowledge_limit)


_FIELD_LABEL = re.compile(r"^([^：:\r\n]+)[:：]\s*(\S.*)$")


def _prefer_uncovered_field(ordered, phrases: set[str], limit: int) -> None:
    """仅在最后一条项目证据重复已覆盖主题时，优先保留一个新字段的原始数值。"""
    if limit < 2 or len(ordered) <= limit:
        return
    seen, covered = set(), set()
    for position, (score, chunk) in enumerate(ordered):
        if chunk.kind != "project":
            continue
        normalized = _norm_text(chunk.text)
        if not normalized or normalized in seen:
            continue
        seen.add(normalized)
        topics = {term for term in phrases if term in chunk.text}
        if len(seen) < limit:
            covered.update(topics)
            continue
        if not topics or not topics <= covered:
            return
        if re.search(r"\d", chunk.text) or _FIELD_LABEL.match(chunk.text):
            return
        # 候选至少保留末条一半的相关分，并精确匹配字段名。原块和知识库相对顺序保持不变。
        missing = phrases - covered
        for i in range(position + 1, len(ordered)):
            candidate_score, candidate = ordered[i]
            if candidate_score < score / 2:
                break
            if candidate.kind != "project":
                continue
            field = _FIELD_LABEL.match(candidate.text)
            if field and field[1].strip() in missing and re.search(r"\d", field[2]):
                ordered.insert(position, ordered.pop(i))
                break
        return


def _plan_rank(index: retrieval.BM25Index, state, step: int,
               project_limit: int, knowledge_limit: int) -> List[dict]:
    """多查询**软融合**：基础分 + 各取证面分数的加权，再按融合分排序。

    试过「每面硬取一条」，实测没有净收益（Recall@3 0.414 → 0.414，精确率还降了）：
    3 个槽位被 3 个不同的面占住，反而挤掉了基础查询本来能命中的那条。
    软融合保留了「一个块同时匹配多个面就被抬高」的好处，又不强制分槽。
    """
    query = step_query(state, step)
    base_map = _score_map(index, query, step)
    fused: Dict[str, Tuple[float, retrieval.IndexedChunk]] = dict(base_map)

    facets = STEP_SUBQUERIES.get(step, ())
    for facet in facets:
        for chunk_id, (score, chunk) in _score_map(index, facet, step, limit=20).items():
            previous = fused.get(chunk_id)
            if previous is None:
                fused[chunk_id] = (FACET_WEIGHT * score, chunk)
            else:
                fused[chunk_id] = (previous[0] + FACET_WEIGHT * score, chunk)
    ordered = _ordered(fused)
    if FACET_WEIGHT > 0 and facets:
        _prefer_uncovered_field(ordered, set(" ".join((query, *facets)).split()), project_limit)
    return _pick(ordered, project_limit, knowledge_limit)


def _legacy_rank(state, step: int, project_limit: int, knowledge_limit: int,
                 knowledge_chunks: List[dict]) -> List[dict]:
    """BM25 一个词都没命中时的回退：保持旧行为，避免退化查询直接空手而归。"""
    terms = (*STEP_TERMS.get(step, ()), state.get("indicator_type") or "")
    candidates = []
    for hit in _project_chunks(state) + list(knowledge_chunks):
        body = hit["text"].casefold()
        score = sum(term.casefold() in body for term in terms if term)
        if score:
            candidates.append((score, hit))
    candidates.sort(key=lambda item: -item[0])

    seen, selected = set(), []
    for kind, limit in (("project", project_limit), ("knowledge", knowledge_limit)):
        if limit <= 0:
            continue
        count = 0
        for _, hit in candidates:
            normalized = re.sub(r"\s+", "", hit["text"]).casefold()
            if hit["kind"] != kind or not normalized or normalized in seen:
                continue
            seen.add(normalized)
            selected.append({key: hit[key] for key in ("id", "source", "locator", "kind", "text")})
            count += 1
            if count == limit:
                break
    return selected


def effective_project_limit(project: List[dict], step: int, limit: int) -> int:
    """步骤 7 在小材料上把块发全；其余情形原样返回 `limit`。

    只在 `limit == PROJECT_LIMIT`（调用方没显式指定）时生效——显式传限额表示
    「我就要这么多」，不能被这里改掉（评估的问句模式就靠这个保持可比）。
    材料总字数超预算时也原样返回：大材料下发全部块会把提示词撑爆。
    """
    if step not in ADAPTIVE_PROJECT_STEPS or limit != PROJECT_LIMIT:
        return limit
    if len(project) <= limit:
        return limit
    total = sum(len(hit.get("text") or "") for hit in project)
    if total > PROJECT_CHAR_BUDGET:
        return limit
    return min(len(project), MAX_ADAPTIVE_PROJECT_BLOCKS)


def retrieve_step_evidence(db, state, step, include_knowledge=False, query=None,
                          project_limit: Optional[int] = None,
                          knowledge_limit: Optional[int] = None,
                          context_radius: Optional[int] = None):
    """返回一组可定位的原文摘录，项目资料与通用知识分开计数。

    query 为空 → 线上路径：步骤意图和多个取证面的分数加权，再检查末条的主题覆盖；
    query 显式传入 → 单查询排序（评估的「问题模式」用它量上限，也方便外部按需检索）。
    """
    project_limit = PROJECT_LIMIT if project_limit is None else project_limit
    knowledge_limit = KNOWLEDGE_LIMIT if knowledge_limit is None else knowledge_limit

    project = _project_chunks(state)
    knowledge = _knowledge_chunks(db, step) if include_knowledge else []
    if not project and not knowledge:
        return []

    explicit = (query or "").strip()
    adaptive = False
    if not explicit:
        # 只在线上路径（没有显式 query）放开：评估的「问题模式」必须保持固定预算，
        # 否则 Recall@3 的历史基线就不可比了。
        widened = effective_project_limit(project, step, project_limit)
        adaptive = widened > project_limit
        project_limit = widened

    scope = (state.get("user_id"), state.get("session_id"), step if include_knowledge else None)
    rows = tuple(tuple(hit.get(key) for key in _INDEX_FIELDS) for hit in project + knowledge)
    index = _cached_index(scope, rows)

    text_query = explicit or step_query(state, step)
    if not index.known_tokens(text_query):
        ranked = _legacy_rank(state, step, project_limit, knowledge_limit, knowledge)
    elif explicit or not USE_FACET_PLAN or step not in STEP_SUBQUERIES:
        ranked = _rank(index, text_query, step, project_limit, knowledge_limit)
    else:
        ranked = _plan_rank(index, state, step, project_limit, knowledge_limit)
    if not ranked:
        ranked = _legacy_rank(state, step, project_limit, knowledge_limit, knowledge)
    if adaptive:
        ranked = _augment_with_unscored(ranked, project, project_limit)
    return _expand_context(ranked, state, context_radius)


def _augment_with_unscored(ranked: List[dict], project: List[dict], target: int) -> List[dict]:
    """把「没被查询词打上分」的项目块补进结果，直到项目块数达到 target。

    为什么光调高 limit 不够：BM25 只返回命中的块。样例材料 16 行、limit 放到 16，
    实测仍然只回来 8 条——未命中的那 8 行在提示词里根本不存在，模型没有编号可引，
    只能写「fe_wf_sample.txt」，台账于是记成「引用无法定位」（16 条因此丢分）。

    补的是「同一份材料里、只是没匹配上查询词」的块，不是放宽任何判定：
    编号照旧来自真实块，锚点照旧要能落到行。顺序按原文，便于模型按小节阅读。
    """
    if target <= 0:
        return ranked
    kept = list(ranked)
    have = {hit.get("id") for hit in kept}
    project_have = sum(1 for hit in kept if hit.get("kind") == "project")
    if project_have >= target:
        return kept
    for chunk in project:
        if project_have >= target:
            break
        if chunk.get("id") in have:
            continue
        kept.append(chunk)
        have.add(chunk.get("id"))
        project_have += 1
    return kept


def _expand_context(hits: List[dict], state: dict,
                    radius: Optional[int] = None) -> List[dict]:
    """给每条项目证据补上前后各 CONTEXT_RADIUS 行，返回**副本**（不改进度缓存）。

    编号与 locator 原样保留 —— 扩的只是"可读范围"，不是放宽引用判定。
    """
    radius = CONTEXT_RADIUS if radius is None else max(0, int(radius))
    if not radius:
        return hits
    docs = tuple((state.get("all_raw_texts") or {}).items())
    split_docs = {}
    # 保留每个命中的原块，余下预算才分给邻行，避免小材料逐行重复扩写。
    remaining = max(0, PROJECT_CHAR_BUDGET - sum(
        len(hit["text"]) for hit in hits if hit.get("kind") == "project"
    ))
    expanded: List[dict] = []
    for hit in hits:
        code = PROJECT_ID.fullmatch(hit.get("id") or "")
        match = EXTRACTED_LINE.search(hit.get("locator") or "")
        if hit.get("kind") != "project" or not code or not match or not remaining:
            expanded.append(hit)
            continue
        number = int(code.group(1))
        if number > len(docs) or doc_label(docs[number - 1][0]) != hit.get("source"):
            expanded.append(hit)
            continue
        if number not in split_docs:
            text = docs[number - 1][1] or ""
            split_docs[number] = text[:MAX_INDEX_CHARS_PER_DOC].splitlines()
        lines = split_docs[number]
        index = int(match.group(1)) - 1
        if not 0 <= index < len(lines) or len(lines[index]) > CHUNK_SIZE:
            expanded.append(hit)
            continue
        # 长行保持原始切片。邻行只摘连续的原文字段，不绕过过长的行拼接远处文本。
        budget = min(radius * CHUNK_SIZE, remaining // 2)
        before = "\n".join(lines[max(0, index - radius):index] + [""])
        after = "\n".join([""] + lines[index + 1:index + radius + 1])
        context = (before[-budget:] if budget else "") + lines[index] + after[:budget]
        extra = len(context) - len(hit["text"])
        if extra > remaining:
            expanded.append(hit)
            continue
        remaining -= extra
        expanded.append({**hit, "text": context})
    return expanded


def render_evidence(hits):
    if not hits:
        return "资料不足，当前步骤没有检索到可定位的证据。"
    return "\n".join(
        f"[{hit['id']}] {hit['source']}（{hit['locator']}，"
        f"{'项目资料' if hit['kind'] == 'project' else '通用知识'}）{hit['text']}" for hit in hits
    )


def report_evidence_index(step_evidence):
    unique = {}
    for hits in step_evidence.values():
        for hit in hits:
            unique[hit["id"]] = hit
    if not unique:
        return ""
    return "## 证据索引\n\n" + "\n".join(
        f"- [{hit['id']}] {hit['source']} · {hit['locator']}" for hit in unique.values()
    )
