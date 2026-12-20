# -*- coding: utf-8 -*-
"""对已完成工作流会话执行写操作端点，验证 update_state 持久化链路。
推荐通过 python tests/run_isolated_smoke.py 启动独立回放。
单独运行需按 _e2e_auth.py 配置测试地址和账号，再执行 python wf_mutation_check.py <session_id>。
"""
import json
import sys
import time

try:
    sys.stdout.reconfigure(encoding="utf-8")
except Exception:
    pass

import requests

from _e2e_auth import e2e_base_url
BASE = e2e_base_url() if __name__ == "__main__" else ""


def req(method, path, token=None, json_body=None, timeout=120):
    h = {}
    if token:
        h["Authorization"] = f"Bearer {token}"
    url = BASE + path
    if method == "GET":
        return requests.get(url, headers=h, timeout=timeout)
    if method == "POST":
        return requests.post(url, headers=h, json=json_body, timeout=timeout)
    raise ValueError(method)


def bof(r):
    try:
        return r.json()
    except Exception:
        return {}


def main():
    from _e2e_auth import ensure_e2e_admin
    sid = sys.argv[1]
    username, password = ensure_e2e_admin(BASE)
    t = bof(requests.post(BASE + "/api/auth/login",
                          json={"username": username, "password": password},
                          timeout=30)).get("data", {}).get("access_token", "")
    if not t:
        print("E2E 管理员登录失败")
        return 1
    fails = 0

    def check(name, ok, extra=""):
        nonlocal fails
        if not ok:
            fails += 1
        print(f"  [{'PASS' if ok else 'FAIL'}] {name} {str(extra)[:140]}", flush=True)

    # 1. 语言风格设置 → 再读取状态验证持久化
    r = req("POST", "/api/agent/workflow/set-language-style", token=t,
            json_body={"session_id": sid, "language_style": "尖锐"})
    check("set-language-style", bof(r).get("success"), str(bof(r))[:100])

    # 2. 报告章节顺序 → 读取验证
    r = req("GET", f"/api/agent/workflow/{sid}/report-order", token=t)
    sections = bof(r).get("data") or []
    check("章节清单可重排", len(sections) >= 2)
    if sections:
        reordered = list(reversed(sections))
        r = req("POST", "/api/agent/workflow/report-order", token=t,
                json_body={"session_id": sid, "sections": reordered})
        check("report-order 保存", bof(r).get("success"))
        r = req("GET", f"/api/agent/workflow/{sid}/report-order", token=t)
        d = bof(r)
        got = d.get("data") or []
        persisted = bool(got) and got[0].get("key") == reordered[0].get("key") and d.get("is_custom")
        check("report-order 持久化生效（is_custom=True且顺序反转）", persisted,
              f"is_custom={d.get('is_custom')} first={got[0].get('key') if got else None}")

    # 3. 指标重排序（此前 workflow.graph 不存在导致500）
    r = req("GET", f"/api/agent/workflow/{sid}/indicators-for-scoring", token=t)
    current = bof(r).get("data") or {}
    inds = current.get("indicators", [])
    check("有两个同组三级指标和两个一级指标", len(inds) >= 2 and inds[0]["level1_count"] >= 2
          and inds[0]["level3_count"] >= 2)
    if len(inds) >= 2:
        r = req("POST", "/api/agent/workflow/reorder-indicators", token=t,
                json_body={"session_id": sid, "level": "level3",
                           "from_index": 0, "to_index": 1,
                           "parent_l1_idx": 0, "parent_l2_idx": 0, "score_version": current["score_version"]})
        check("reorder-indicators (level3)", bof(r).get("success"),
              f"status={r.status_code} {str(bof(r))[:120]}")
        # 一级重排
        current = bof(req("GET", f"/api/agent/workflow/{sid}/indicators-for-scoring", token=t))["data"]
        check("三级指标顺序已保存", current["indicators"][0]["indicator_id"] == inds[1]["indicator_id"])
        r = req("POST", "/api/agent/workflow/reorder-indicators", token=t,
                json_body={"session_id": sid, "level": "level1",
                           "from_index": 0, "to_index": 1, "score_version": current["score_version"]})
        check("reorder-indicators (level1)", bof(r).get("success"),
              f"status={r.status_code} {str(bof(r))[:120]}")

    # 4. 模板保存（写入templates目录）
    r = req("POST", "/api/agent/workflow/templates/save", token=t,
            json_body={"session_id": sid, "template_name": "E2E测试模板",
                       "template_type": "自定义"})
    check("templates/save", bof(r).get("success"), str(bof(r))[:120])
    tid = (bof(r).get("data") or {}).get("id")

    # 5. 模板导入（覆盖指标体系）
    r = req("GET", "/api/agent/workflow/templates", token=t)
    tmpls = bof(r).get("data") or []
    check("模板列表包含刚保存的版本", bool(tid) and any(t.get("id") == tid for t in tmpls))
    if tid:
        r = req("POST", "/api/agent/workflow/templates/import", token=t,
                json_body={"session_id": sid, "template_id": tid})
        check("templates/import", bof(r).get("success"), str(bof(r))[:120])

    # 6. 生成模块 + 更新 + 删除（Step12 模块链路）
    r = req("POST", "/api/agent/workflow/generate-module", token=t,
            json_body={"session_id": sid, "module_key": "project_background"})
    check("generate-module", bof(r).get("success"), str(bof(r))[:120])
    r = req("POST", "/api/agent/workflow/update-module-content", token=t,
            json_body={"session_id": sid, "module_key": "project_background",
                       "module_name": "项目背景", "content": "更新后的模块内容测试"})
    check("update-module-content", bof(r).get("success"), str(bof(r))[:100])
    r = req("POST", "/api/agent/workflow/delete-module", token=t,
            json_body={"session_id": sid, "module_key": "project_background"})
    check("delete-module", bof(r).get("success"), str(bof(r))[:100])

    # 7. 按当前生效的指标和满分保存评分。
    r = req("GET", f"/api/agent/workflow/{sid}/indicators-for-scoring", token=t)
    rows = (bof(r).get("data") or {}).get("indicators", [])
    indicator = next((item for item in rows if float(item.get("full_score") or 0) > 0), None)
    check("有效评分指标", indicator is not None)
    if indicator:
        indicator_id = indicator["indicator_id"]
        full = float(indicator["full_score"])
        r = req("POST", "/api/agent/workflow/save-indicator-scores", token=t, json_body={
            "session_id": sid, "score_version": bof(r)["data"]["score_version"], "scores": [{
                "indicator_id": indicator_id, "indicator_name": indicator["level3_name"],
                "level1_name": indicator["level1_name"], "level2_name": indicator["level2_name"],
                "full_score": full, "actual_score": max(full - 1, 0), "score_reason": "隔离回归扣分",
            }],
        })
        check("save-indicator-scores", bof(r).get("success"), str(bof(r))[:140])
        r = req("GET", f"/api/agent/workflow/{sid}/extract-deductions", token=t)
        d = bof(r)
        check("extract-deductions 读到新评分", any(
            item.get("indicator_id") == indicator_id for item in (d.get("data") or {}).get("deduction_points", [])
        ), str(d)[:140])

    print(f"\n写操作检查完成: 失败 {fails}")
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
