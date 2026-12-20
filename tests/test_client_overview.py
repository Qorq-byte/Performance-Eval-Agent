from datetime import datetime

from backend.models.user_models import AiConversation, WorkflowSession
from tests.test_engineering_regressions import isolated  # noqa: F401


def seed(env):
    with env.db.begin() as db:
        for name, sid, owner, status, day in (
            ("桥梁_100%", "new", 1, "paused", 22),
            ("桥梁A1000", "other", 1, "failed", 12),
            ("桥梁_100%", "private", 2, "completed", 29),
        ):
            db.add(WorkflowSession(session_id=sid, user_id=owner, project_name=name,
                                   status=status, updated_at=datetime(2029, 3, day)))
        db.add(AiConversation(user_id=1, title="本人的问题"))
        db.add(AiConversation(user_id=2, title="其他人的问题"))
    env.client.headers.update(env.headers[1])


def test_dashboard_reports_activity_count_the_same_sessions(isolated):
    seed(isolated)
    c = isolated.client
    dashboard = c.get("/api/client/dashboard").json()["data"]
    profile = c.get("/api/client/me").json()["data"]
    assert dashboard["project_count"] == profile["project_count"] == 3
    assert dashboard["completed_workflows"] == profile["completed_workflows"] == 1
    assert dashboard["total_reports"] == profile["report_count"] == 1
    assert dashboard["ai_dialog_count"] == profile["ai_dialog_count"] == 1
    activity = c.get("/api/client/activity?limit=2").json()["data"]
    assert [a["session_id"] for a in activity] == ["new", "other"]
    assert c.get("/api/client/activity?limit=-1").status_code == 422
    assert c.delete("/api/client/reports/owned").status_code == 200
    after = c.get("/api/client/dashboard").json()["data"]
    assert after["project_count"] == 2 and after["total_reports"] == 0


def test_reports_filters_sort_and_page_before_reading_quality(isolated, monkeypatch):
    seed(isolated)
    from backend.services import quality
    seen = []
    monkeypatch.setattr(quality, "check_session", lambda sid: seen.append(sid) or {})
    c = isolated.client
    page = c.get("/api/client/reports?page=1&page_size=1").json()
    assert seen == ["new"]
    assert page["data"][0]["status"] == "已暂停" and page["data"][0]["status_code"] == "paused"
    assert page["total"] == page["summary"]["project_count"] == 3
    assert page["summary"]["latest"]["session_id"] == "new"
    rows = c.get("/api/client/reports", params={"q": "_100%"}).json()
    assert [r["session_id"] for r in rows["data"]] == ["new"]
    assert c.get("/api/client/reports?sort=oldest").json()["data"][0]["session_id"] == "owned"
    assert c.get("/api/client/reports?status=failed").json()["data"][0]["session_id"] == "other"
    assert c.get("/api/client/reports?status=unknown").status_code == 422
    assert c.get("/api/client/reports?page_size=501").status_code == 422
    assert c.get("/api/client/reports?page=2").status_code == 422
    assert len(c.get("/api/client/reports").json()["data"]) == 3
    assert "private" not in seen

def test_daily_usage_obeys_local_midnight_and_excludes_other_users(isolated, monkeypatch):
    from datetime import timedelta
    from backend.models.user_models import TokenUsage
    from backend.services import token_service
    from backend.utils.time_utils import local_day_start_utc, local_now

    midnight = local_day_start_utc()
    with isolated.db.begin() as db:
        for user_id, seconds in ((1, -1), (1, 0), (2, 20)):
            db.add(TokenUsage(user_id=user_id, model_name="sample", total_tokens=7,
                              created_at=midnight + timedelta(seconds=seconds)))
    response = isolated.client.get("/api/client/token-stats", headers=isolated.headers[1])
    rows = response.json()["data"]["daily_usage"]
    assert len(rows) == 2 and rows[0]["date"] == str(local_now().date())
    assert sum(r["tokens"] for r in rows) == 14

    def unavailable(*args):
        raise ValueError("SQL detail must not leave the API")

    monkeypatch.setattr(token_service, "get_user_token_usage", unavailable)
    response = isolated.client.get("/api/client/token-stats", headers=isolated.headers[1])
    assert response.status_code == 503 and "SQL detail" not in response.text
