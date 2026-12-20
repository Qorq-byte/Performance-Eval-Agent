"""合成的等长文本、重名上传件及引用边界回归。"""
from concurrent.futures import ThreadPoolExecutor

import pytest

from backend.services import evidence_anchor, retrieval, workflow_evidence as evidence


@pytest.fixture(autouse=True)
def empty_index():
    evidence.clear_index_cache()
    yield
    evidence.clear_index_cache()


def _search(docs, session="a", **options):
    state = {"all_raw_texts": docs, "session_id": session}
    return evidence.retrieve_step_evidence(None, state, 2, query="预算", **options)


def test_same_size_content_edits_reindex_even_within_session():
    for lines, expected in [("预算一\n合同二", "P1-1-1"), ("合同一\n预算二", "P1-2-1")]:
        hits = _search({"清单.txt": lines}, project_limit=1, context_radius=0)
        assert hits[0]["id"] == expected
        assert hits[0]["text"].startswith("预算")


def test_same_length_cross_session_and_parallel_retrieval():
    def lookup(number):
        filename = f"资料{number}.txt"
        line = f"预算{number:02d}万元"
        hit = _search({filename: line}, session=str(number))[0]
        assert (hit["source"], hit["text"]) == (filename, line)

    lookup(0)
    lookup(1)
    with ThreadPoolExecutor(max_workers=8) as pool:
        list(pool.map(lookup, range(64)))


def test_changed_knowledge_or_source_is_not_reused(monkeypatch):
    for name, text in [("办法", "预算甲"), ("办法", "预算乙"), ("新办法", "预算乙")]:
        rows = list(evidence._chunks("K1", name, text, "knowledge", step_number=2))
        monkeypatch.setattr(evidence, "_knowledge_chunks", lambda db, step: rows)
        hit = _search({}, include_knowledge=True)[0]
        assert (hit["source"], hit["text"]) == (name, text)


def test_duplicate_display_names_expand_in_their_own_document():
    docs = {
        f"u3_{'a' * 32}_清单.txt": "甲项目\n合同总额\n甲附件",
        f"u3_{'b' * 32}_清单.txt": "乙项目\n预算明细\n乙附件",
    }
    hit = _search(docs, project_limit=1)[0]
    assert hit["source"] == "清单.txt"
    assert hit["id"] == "P2-2-1"
    assert hit["text"] == "乙项目\n预算明细\n乙附件"


@pytest.mark.parametrize("radius", [0, 2])
def test_long_lines_and_neighbors_cannot_override_chunk_budget(radius):
    text = ("甲" * 5000 + "\n" + "前" * 1100 + "预算" + "后" * 3000 + "\n" + "乙" * 5000)
    hit = _search({"计划.txt": text}, project_limit=1, context_radius=radius)[0]
    assert hit["id"] == "P1-2-3"
    assert "预算" in hit["text"] and hit["text"] in text
    assert len(hit["text"]) <= 480 * (1 + radius * 2)


@pytest.mark.parametrize("text", ["预算", "合同"])
def test_zero_project_limit_is_honored_for_both_rankers(text):
    assert _search({"项目.txt": text}, project_limit=0) == []


@pytest.mark.parametrize("citation,material", [
    ("P1-1-1", "[P1-1-10]"),
    ("P1-1-1", "P1-1-1x"),
    ("P1-1-1", "P1-1-1-1"),
    ("K1-1-1", "参考 [K1-1-1]"),
])
def test_only_exact_project_ids_can_anchor_project_facts(citation, material):
    anchor = evidence_anchor.resolve(citation, evidence_ids={"K1-1-1"}, material=material)
    assert not anchor.ok
    assert citation in anchor.ids


def test_long_line_number_and_legacy_material_ids():
    for code in ("P1-24113-1", "P1-1-1"):
        assert evidence_anchor.resolve(code, evidence_ids={code}, material="").ok
        assert evidence_anchor.resolve(code, evidence_ids=set(), material=f"[{code}]").ok


def test_material_id_needs_existing_project_chunk_if_raw_text_available():
    docs = {"清单.txt": "【PDF 第1页】\n预算10万元"}
    for code in ("P2-2-1", "P1-3-1", "P1-2-2", "P1-1-1"):
        result = evidence_anchor.resolve(code, evidence_ids=set(), material=f"[{code}]", raw_texts=docs)
        assert not result.ok
    assert evidence_anchor.resolve(
        "P1-2-1", evidence_ids=set(), material="[P1-2-1]", raw_texts=docs,
    ).ok


def test_bm25_tokenizes_each_search_once(monkeypatch):
    chunks = list(evidence._chunks("P1", "清单", "预算\n预算金额\n其他\n" * 12, "project"))
    index = retrieval.build_index(chunks)
    tokenize = retrieval.tokenize
    calls = []

    def counting(text):
        calls.append(text)
        return tokenize(text)

    monkeypatch.setattr(retrieval, "tokenize", counting)
    hits = index.search("预算")
    assert len(hits) == 24
    assert calls == ["预算"]


def test_long_middle_line_remains_a_single_addressable_fragment():
    hit = _search({"清单.txt": "开头\n" + "甲" * 550 + "预算" + "乙" * 850 + "\n末尾"}, project_limit=1)[0]
    assert hit["id"] == "P1-2-2" and len(hit["text"]) <= evidence_anchor.CHUNK_SIZE


def test_context_budget_applies_to_all_hits_not_only_individual_neighbors():
    lines = [f"{n}预算" + "甲" * 375 for n in range(14)]
    state = {"all_raw_texts": {"清单.txt": "\n".join(lines)}}
    hits = evidence.retrieve_step_evidence(None, state, 7)
    assert len(hits) == len(lines)
    assert sum(len(hit["text"]) for hit in hits) <= evidence.PROJECT_CHAR_BUDGET
    for hit in hits:
        line = int(hit["id"].split("-")[1]) - 1
        assert lines[line] in hit["text"]


@pytest.mark.parametrize("citation", ["data.txt 第2行", "a.txt.bak 第2行", "另一份.docx第2行", "K1-2-1 第2行"])
def test_other_sources_cannot_be_promoted_by_ambiguous_line_numbers(citation):
    chunks = [{"id": "P1-2-1", "kind": "project", "locator": "提取文本第2行", "source": "a.txt"}]
    anchor = evidence_anchor.resolve(citation, evidence_ids=set(), material="", chunks=chunks)
    assert not anchor.ok


def test_original_line_numbers_preserve_internal_blank_lines():
    raw = {"资料.txt": "第一行\n \n第三行\n\n"}
    assert evidence_anchor.doc_line_counts(raw) == {"资料.txt": 3}
    good = evidence_anchor.resolve("资料.txt 第3行", evidence_ids=(), material="", raw_texts=raw)
    assert good.ok and good.kind == "material_locator"
    assert not evidence_anchor.resolve("资料.txt 第2行", evidence_ids=(), material="", raw_texts=raw).ok


def test_duplicate_file_labels_require_unambiguous_ids():
    raw = {f"u3_{letter * 32}_合同和清单.txt": f"第一行\n{letter}" for letter in "ab"}
    chunks = [{"id": "P1-2-1", "kind": "project", "locator": "提取文本第2行", "source": "合同和清单.txt"}]
    args = dict(evidence_ids={"P1-2-1"}, material="", chunks=chunks, raw_texts=raw)
    assert not evidence_anchor.resolve("合同和清单.txt 第2行", **args).ok
    assert evidence_anchor.resolve("P1-2-1", **args).ok
    raw.pop(next(reversed(raw)))
    assert evidence_anchor.resolve("详见合同和清单.txt 第2行", **args).kind == "evidence_locator"
