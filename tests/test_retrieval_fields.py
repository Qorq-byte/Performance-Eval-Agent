"""独立合成材料验证主题覆盖、引用位置、分词和检索边界。"""
import pytest

from backend.services import retrieval, workflow_evidence as evidence


def test_plan_preserves_leading_hits_and_cites_the_uncovered_field(monkeypatch):
    query = "招生人数 新增席位 课后班数"
    facets = ("招生人数 新增席位", "新增席位")
    monkeypatch.setitem(evidence.STEP_QUERIES, 35, query)
    monkeypatch.setitem(evidence.STEP_SUBQUERIES, 35, facets)
    rows = [
        "招生人数120，新增席位40",
        "新增席位40",
        "新增席位变化",
        "课后班数：12个（小学和初中合并统计）",
        "2020年课后班数数据收录于年报附件，年末结算。",
    ]
    state = {"all_raw_texts": {"学校.txt": "\n".join(rows)}}

    def fetch(**kwargs):
        return evidence.retrieve_step_evidence(None, state, 35, context_radius=0, **kwargs)

    hits = fetch()
    assert [hit["text"] for hit in hits] == [rows[0], rows[1], rows[3]]
    assert hits[-1]["id"] == "P1-4-1"
    assert hits[-1]["source"] == "学校.txt"
    assert fetch(project_limit=1) == hits[:1]
    assert fetch(project_limit=2) == hits[:2]
    assert fetch(project_limit=0) == []

    # 指定问题只走单查询，关闭多面融合也应得到完全相同的排序。
    explicit = fetch(query=query)
    assert explicit != hits
    monkeypatch.setattr(evidence, "USE_FACET_PLAN", False)
    assert fetch() == explicit


def _ordered(repeated, alternative, score=3, kind="project"):
    def item(key, body, weight, source="project"):
        return weight, retrieval.IndexedChunk(key, "档案.txt", key, source, body)

    return [
        item("p1", "总里程 78 公里", 9),
        item("p2", "总里程 78 公里 ", 8),
        item("k1", "桥梁数量：5 座", 7, "knowledge"),
        item("p3", repeated, 6),
        item("k2", "总里程测算指南", 5, "knowledge"),
        item("p4", alternative, score, kind),
    ]


def test_exact_label_at_half_score_counts_only_distinct_project_hits():
    ordered = _ordered("总里程复核记录", "桥梁数量: 2 座")
    evidence._prefer_uncovered_field(ordered, {"总里程", "桥梁数量"}, limit=2)
    hits = evidence._pick(ordered, 2, 2)
    assert [hit["id"] for hit in hits] == ["p1", "p4", "k1", "k2"]
    assert hits[1]["text"] == "桥梁数量: 2 座"


@pytest.mark.parametrize(
    "repeated, alternative, score, kind",
    [
        ("总里程减少 5 公里", "桥梁数量：2 座", 3, "project"),
        ("总里程：填报缺失", "桥梁数量：2 座", 3, "project"),
        ("总里程及沿线环境变化", "桥梁数量：2 座", 3, "project"),
        ("阶段性说明", "桥梁数量：2 座", 3, "project"),
        ("总里程复核", "桥梁数量：2 座", 3, "knowledge"),
        ("总里程复核", "桥梁数量：2 座", 2.99, "project"),
        ("总里程复核", "沿线桥梁数量：2 座", 3, "project"),
        ("总里程复核", "桥梁数量：待核实", 3, "project"),
        ("总里程复核", "总里程：85 公里", 3, "project"),
        ("总里程复核", "桥梁数量：", 3, "project"),
    ],
)
def test_no_promotion_when_evidence_is_distinct_or_field_is_ineligible(repeated, alternative, score, kind):
    ordered = _ordered(repeated, alternative, score, kind)
    original = ordered.copy()
    evidence._prefer_uncovered_field(ordered, {"总里程", "桥梁数量", "沿线环境"}, limit=2)
    assert ordered == original


def test_mixed_language_token_boundaries_and_unknown_query_terms():
    assert retrieval.tokenize("A1管B2 桥梁、涵洞数3,000.5 万元") == [
        "a1", "b2", "桥梁", "涵洞", "洞数", "3000", "5", "万元",
    ]
    index = retrieval.build_index([
        {"id": key, "source": "桥梁.txt", "locator": key, "kind": "project", "text": "涵洞"}
        for key in ["p2", "p1"]
    ])
    assert index.search("涵洞、未知字段") == index.search("涵洞")
    assert [chunk.id for _, chunk in index.search("涵洞")] == ["p1", "p2"]
