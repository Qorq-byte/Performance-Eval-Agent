"""用注册路由和请求模型校验 API 文档，全程不发送 HTTP 请求或调用模型。"""
import json
import re
from pathlib import Path

from fastapi.routing import APIRoute
from pydantic import TypeAdapter

from backend.main import app


REFERENCE = (Path(__file__).resolve().parents[1] / "docs" / "API.md").read_text(encoding="utf-8")
ROUTES = {
    (method, route.path): route
    for route in app.routes
    if isinstance(route, APIRoute)
    and (route.path.startswith("/api/") or route.path in {"/health", "/ready"})
    for method in route.methods
}


def _documented_routes():
    rows = {}
    for line in REFERENCE.splitlines():
        if not re.match(r"^\| [A-Z]+ \|", line):
            continue
        method, path, access, query, description = (part.strip() for part in line.strip("|").split("|"))
        key = method, path.strip("`")
        assert key not in rows, f"API 文档重复记录 {key}"
        assert description, key
        rows[key] = access, set(re.findall(r"`([^`]+)`", query))
    return rows


def test_api_reference_matches_registered_methods_and_query_parameters():
    rows = _documented_routes()
    assert rows.keys() == ROUTES.keys()
    for key, route in ROUTES.items():
        assert rows[key][1] == {param.alias for param in route.dependant.query_params}, key


def test_api_reference_distinguishes_public_authenticated_and_admin_routes():
    rows = _documented_routes()
    for key, route in ROUTES.items():
        dependencies = {getattr(dep.call, "__name__", None) for dep in route.dependant.dependencies}
        if "get_admin_user" in dependencies:
            expected = "管理员"
        elif "_respondent" in dependencies:
            expected = "可匿名"
        elif dependencies & {"_require_path_workflow", "_require_body_workflow"}:
            expected = "项目"
        elif "get_current_user" in dependencies:
            # 重连流在路由内额外校验项目归属。
            expected = "项目" if key[1] == "/api/agent/workflow/{session_id}/stream" else "登录"
        elif key[1] == "/api/auth/refresh":
            expected = "刷新令牌"
        else:
            expected = "公开"
        assert rows[key][0] == expected, key


def test_api_reference_request_examples_validate_with_the_registered_models():
    examples = re.findall(
        r"^\*\*POST `([^`]+)`\*\*[^\n]*\n\n```json\n(.*?)\n```", REFERENCE, re.MULTILINE | re.DOTALL
    )
    assert len(examples) == REFERENCE.count("```json") > 0
    for path, content in examples:
        body, = ROUTES["POST", path].dependant.body_params
        payload = json.loads(content)
        parsed = TypeAdapter(body.field_info.annotation).validate_python(payload)
        # Pydantic 默认忽略未声明的字段。文档把字段拼错时也要提示。
        assert not payload.keys() - type(parsed).model_fields.keys(), path
