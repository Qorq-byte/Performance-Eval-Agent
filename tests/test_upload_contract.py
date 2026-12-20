"""从上传到真实初始化节点验证资料可用性与历史路径兼容。"""
from types import SimpleNamespace

import pytest

from backend.agents.performance_agent import MaterialReadError, PerformanceAgent
from backend.routes import agent_routes
from tests.test_engineering_regressions import isolated  # noqa: F401


def test_batch_reports_parse_errors_and_only_includes_readable_files(isolated, monkeypatch):
    c, h = isolated.client, isolated.headers[1]
    batch = c.post("/api/agent/upload/batch", headers=h, files=[
        ("files", ("项目.doc", b"legacy")), ("files", ("空材料.txt", b"  ")),
        ("files", ("核验.txt", "明细 50 万元".encode())), ("files", ("bad.xyz", b"unsupported")),
    ]).json()["data"]
    assert (batch["success_count"], batch["parsed_count"], batch["failure_count"]) == (3, 1, 1)
    files = batch["uploaded"]
    assert [item["parse_error_code"] for item in files] == ["legacy_format", "empty", None]
    assert files[-1]["content_length"] == len("明细 50 万元")
    for item in files:
        assert item["file_path"] == item["saved_name"]
    paths = [item["file_path"] for item in files]
    paths[-1] = str(agent_routes.UPLOAD_DIR / paths[-1])
    seen = []

    def invoke(state, config):
        seen.append(PerformanceAgent._node_init(
            SimpleNamespace(comparison_mode="single", temperature_profile="normal"), state))
        return {"completed_steps": list(range(1, 15)), "final_report": "已审核"}

    monkeypatch.setattr(agent_routes, "_get_or_create_workflow",
                        lambda sid, params: (SimpleNamespace(app=SimpleNamespace(invoke=invoke)), sid))
    result = c.post("/api/agent/workflow/start", headers=h,
                    json={"project_name": "混合格式", "file_paths": paths})
    assert result.status_code == 200 and result.json()["success"]
    assert len(seen) == 1 and seen[0]["raw_text"] == "明细 50 万元"
    assert [f["original_name"] for f in seen[0]["uploaded_files"]] == ["核验.txt"]
    assert len(seen[0]["warnings"]) == 2


def test_unreadable_material_does_not_allow_empty_generation(isolated):
    response = isolated.client.post("/api/agent/upload", headers=isolated.headers[1],
                                    files={"file": ("表格.xls", b"legacy")})
    item = response.json()["data"]
    assert not item["parse_success"] and ".xlsx" in item["parse_error"]
    with pytest.raises(MaterialReadError, match="所有资料"):
        PerformanceAgent._node_init(None, {"file_paths": [str(agent_routes.UPLOAD_DIR / item["saved_name"])]})
