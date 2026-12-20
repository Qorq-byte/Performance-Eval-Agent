"""Business regressions from the project-wide audit. All files belong to tmp_path."""
import json
from concurrent.futures import ThreadPoolExecutor
from io import BytesIO
from pathlib import Path
from types import SimpleNamespace

import pytest
from docx import Document
from pypdf import PdfReader

from backend.agents.performance_agent import PerformanceAgent
from backend.agents.tools.export_service import ExportStyle
from backend.main import app, _PAGE_ROUTES
from backend.models.user_models import WorkflowSession
from backend.routes import export_routes
from backend.services import indicator_templates
from tests.test_engineering_regressions import isolated  # noqa: F401

API = "/api/agent/workflow"


def test_page_routes_have_no_user_supplied_filenames(isolated):
    for path, (filename, _) in _PAGE_ROUTES.items():
        assert not app.openapi()["paths"][path]["get"].get("parameters")
        response = isolated.client.get(path, params={"p": "index.html", "n": "test"})
        assert response.content == (Path(__file__).parents[1] / "frontend" / filename).read_bytes()
        assert "no-store" in response.headers["cache-control"]


def template_fixture(isolated, monkeypatch, tmp_path):
    filename = tmp_path / "isolated-templates.json"
    monkeypatch.setattr(indicator_templates, "_get_templates_file", lambda: str(filename))
    with isolated.db.begin() as db:
        db.add(WorkflowSession(session_id="other", user_id=2, project_name="other", status="paused"))
    tree = {"level1_indicators": [{"id": "a", "name": "质量", "score": 100, "actual_score": 95,
                                  "evidence_id": "P1-1-1", "score_reason": "项目专有说明"}]}
    for sid in ("owned", "other"):
        PerformanceAgent.update_state_backup(sid, {"indicator_system": tree})
    return filename


def test_private_templates_keep_structure_but_not_project_results(isolated, monkeypatch, tmp_path):
    template_fixture(isolated, monkeypatch, tmp_path)
    client, h = isolated.client, isolated.headers
    base = API + "/templates"
    builtin = client.get(base, headers=h[1]).json()["data"]
    assert builtin == client.get(base, headers=h[2]).json()["data"] and builtin
    saved = client.post(base + "/save", headers=h[1],
                        json={"session_id": "owned", "template_name": "项目甲专用"})
    tid = saved.json()["data"]["id"]
    assert tid in {x["id"] for x in client.get(base, headers=h[1]).json()["data"]}
    assert tid not in {x["id"] for x in client.get(base, headers=h[2]).json()["data"]}
    assert client.get(f"{base}/{tid}", headers=h[2]).status_code == 404
    assert client.post(base + "/import", headers=h[2],
                       json={"session_id": "other", "template_id": tid}).status_code == 404
    entry = client.get(f"{base}/{tid}", headers=h[1]).json()["data"]
    assert entry["level1_indicators"] == [{"id": "a", "name": "质量", "score": 100}]
    assert client.post(base + "/import", headers=h[1],
                       json={"session_id": "owned", "template_id": tid}).json()["success"]


def test_templates_preserve_unowned_legacy_and_invalid_json(isolated, monkeypatch, tmp_path):
    path = template_fixture(isolated, monkeypatch, tmp_path)
    legacy = {"legacy": {"name": "未归属模板", "type": "自定义", "level1_indicators": []}}
    path.write_text(json.dumps(legacy), encoding="utf8")
    api, h = isolated.client, isolated.headers
    assert api.get(API + "/templates/legacy", headers=h[2]).status_code == 404
    assert api.get(API + "/templates/legacy", headers=h[3]).json()["data"]["name"] == "未归属模板"
    path.write_text("{unfinished", encoding="utf8")
    assert api.get(API + "/templates", headers=h[1]).status_code == 500
    assert path.read_text(encoding="utf8") == "{unfinished"


def export_sample(fmt, which, title="同名项目", style=None):
    return export_routes._export_with_cache(
        user=SimpleNamespace(id=1), session_id=which, target="report", fmt=fmt,
        content=f"验收项目 {which}-QA-RESULT", file_label=title,
        style=style or ExportStyle.classic(), title=title,
    )


def extract_text(fmt, path):
    if fmt == "pdf":
        return "".join(page.extract_text() for page in PdfReader(path).pages)
    return "\n".join(p.text for p in Document(path).paragraphs)


@pytest.mark.parametrize("fmt", ["word", "pdf"])
def test_same_named_reports_never_share_output(isolated, fmt):
    a, b = (export_sample(fmt, name)[0] for name in "AB")
    again, hit = export_sample(fmt, "A")
    assert hit and again == a and a != b
    for path, expected, forbidden in [(a, "A", "B"), (b, "B", "A")]:
        text = extract_text(fmt, path)
        assert f"{expected}-QA-RESULT" in text and f"{forbidden}-QA-RESULT" not in text
        url = "/api/agent/download/" + Path(path).name
        assert isolated.client.get(url, headers=isolated.headers[1]).content == Path(path).read_bytes()
        assert isolated.client.get(url, headers=isolated.headers[2]).status_code == 404
    renamed, hit = export_sample(fmt, "A", "新标题")
    assert not hit and renamed != a and "新标题" in extract_text(fmt, renamed)


def test_parallel_export_one_render_and_short_unique_names(isolated):
    with ThreadPoolExecutor(max_workers=5) as executor:
        results = list(executor.map(lambda _: export_sample("word", "A", "名" * 220), range(5)))
    assert len(set(path for path, _ in results)) == 1
    assert sum(not hit for _, hit in results) == 1
    assert "A-QA-RESULT" in extract_text("word", results[0][0])


def test_step_export_after_restart_reads_saved_style(isolated):
    PerformanceAgent.update_state_backup("owned", {
        "project_name": "样式项目", "step_results": {"1": {"content": "步骤历史正文"}},
        "export_style": {"font_family": "SimHei", "font_size": 15, "page_margin": 3.0, "line_spacing": 2.0},
    })
    client, headers = isolated.client, isolated.headers[1]
    exported = client.post(API + "/export-step", headers=headers, json={"session_id": "owned", "step_number": 1})
    assert exported.status_code == 200, exported.text
    downloaded = client.get("/api/agent/download/" + exported.json()["data"]["file_name"], headers=headers)
    doc = Document(BytesIO(downloaded.content))
    assert any("步骤历史正文" in p.text for p in doc.paragraphs)
    assert doc.styles["Normal"].font.size.pt == 15
    assert abs(doc.sections[0].left_margin.cm - 3.0) < .01
    for payload in ({"font_size": -4}, {"page_margin": 100}, {"line_spacing": 0}):
        assert client.post(API + "/export-style", headers=headers,
                           json={"session_id": "owned", **payload}).status_code == 422


def test_manual_report_revision_survives_restart_and_rejects_stale_editor(isolated):
    PerformanceAgent.update_state_backup("owned", {"final_report": "existing report",
        "step_results": {"14": {"content": "existing report", "version": 1}}})
    client, headers = isolated.client, isolated.headers[1]
    current = client.get(API + "/owned/report", headers=headers).json()["data"]
    revised = {"content": "短稿", "session_id": "owned", "revision": current["revision"]}
    saved = client.post(API + "/save-report", headers=headers, json=revised)
    assert saved.status_code == 200
    assert saved.json()["data"]["revision"] != current["revision"]
    stale = client.post(API + "/save-report", headers=headers, json={**revised, "content": "过期稿"})
    assert stale.status_code == 409
    backup = PerformanceAgent.load_state_backup("owned")
    assert backup["final_report"] == backup["step_results"]["14"]["content"] == "短稿"
    assert backup["step_results"]["14"]["version"] == 2
    assert client.get(API + "/owned/report", headers=headers).json()["data"]["content"] == "短稿"


def test_reassembly_uses_prose_and_releases_only_final_review(isolated):
    client, headers = isolated.client, isolated.headers[1]
    state = {"indicator_analysis": '{"scores": {}}\n人工正文', "step7_prose": "人工正文",
             "review_steps": [14], "completed_steps": list(range(1, 15)),
             "step_results": {"14": {"content": "原正文", "version": 1}}}
    PerformanceAgent.update_state_backup("owned", state)
    result = client.post(API + "/assemble-report", headers=headers, json={"session_id": "owned"})
    data = result.json()["data"]
    assert "人工正文" in data["report"] and "scores" not in data["report"]
    assert not data.get("draft")
    assert not PerformanceAgent.load_state_backup("owned")["review_steps"]
    assert client.get(API + "/owned/report", headers=headers).json()["data"]["content"] == data["report"]


def test_completed_step_template_creates_a_reviewable_version(isolated, monkeypatch, tmp_path):
    template_fixture(isolated, monkeypatch, tmp_path)
    client, headers = isolated.client, isolated.headers[1]
    PerformanceAgent.update_state_backup("owned", {
        "step_results": {"3": {"content": "原指标", "version": 3}, "6": {"content": "旧表", "version": 4}},
        "score_version": 5, "indicator_score_map": {"a": {"score": 87}},
    })
    request = {"session_id": "owned", "template_id": "project_expenditure", "score_version": 5}
    response = client.post(API + "/templates/import", headers=headers, json=request)
    assert response.status_code == 200, response.text
    tree = response.json()["data"]
    nodes = [leaf for group in tree["level1_indicators"] for mid in group["children"] for leaf in mid["children"]]
    assert nodes and len({n.get("id") for n in nodes if n.get("id")}) == len(nodes)
    backup = PerformanceAgent.load_state_backup("owned")
    assert not backup["indicator_score_map"] and backup["review_steps"] == [6]
    assert client.post(API + "/templates/import", headers=headers, json=request).status_code == 409
    step = API + "/owned/steps/"
    history = step + "3/history"
    assert all("content" not in r for r in client.get(history, headers=headers).json()["data"])
    rows = client.get(history + "?include_content=true", headers=headers).json()["data"]
    assert [r["version"] for r in rows] == [4, 3]
    assert json.loads(rows[0]["content"]) == tree
    assert rows[1]["content"] == "原指标"
    assert client.get(history + "?include_content=true", headers=isolated.headers[2]).status_code in (403, 404)
    review = step + "6/review"
    assert client.post(review + "?version=3", headers=headers).status_code == 409
    assert client.post(review + "?version=4", headers=headers).json()["data"]["review_steps"] == []


@pytest.mark.parametrize("style", ["standard", "simple", "detail"])
def test_report_templates_after_recovery(isolated, style):
    PerformanceAgent.update_state_backup("owned", {
        "report_template": style, "step7_prose": "同一段指标分析",
        "uploaded_files": [{"original_name": r"C:\private\合同.docx"}, {"original_name": "验收\n记录.pdf"},
                           {"file_path": "/private/secret.xlsx"}],
    })
    result = isolated.client.post(API + "/assemble-report", headers=isolated.headers[1], json={"session_id": "owned"})
    body = result.json()["data"]["report"]
    assert "同一段指标分析" in body and "private" not in body
    assert ("## 目 录" in body) == (style != "simple")
    assert ("合同.docx" in body) == (style == "detail")
    assert "验收\n记录" not in body
