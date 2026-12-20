"""只读评估隔离烟测的首稿。指标只针对 wf_e2e.py 的合成道路项目，不评价外部模型能力。"""
import json
import re


FACTS = ("总投资5000万元", "建设周期2年", "改造主路3.2公里", "安装路灯220盏",
         "专项债1000万元", "已支出3200万元", "支出进度64%", "个别标段监理记录不完整")
HEADINGS = ("绩效评价工作开展情况", "项目基本情况", "评价指标体系", "指标得分及分析",
            "综合评价分析及结论", "主要经验做法", "存在问题及原因分析", "改进建议")


def _traceable(item, hits, lines):
    """核对单条直接引用的来源、原文行、检索命中和非空理由。支持性需人工判断。"""
    code = item.get("evidence_id", "")
    evidence = hits.get(code, {})
    match = re.fullmatch(r"P1-(\d+)-\d+", code)
    if not match or not item.get("score_reason", "").strip():
        return False
    line = int(match[1])
    anchor = item.get("evidence_anchor", {})
    return bool(0 < line <= len(lines) and lines[line - 1] in evidence.get("text", "")
                and evidence.get("source") == "fe_wf_sample.txt" and evidence.get("kind") == "project"
                and anchor.get("ok") and code in anchor.get("matched", []))


def measure(state, report, sample):
    """同一时刻的资料、步骤、报告和台账交叉核验。输出只含指标与计数。"""
    roots = state["indicator_system"]["level1_indicators"]
    groups = [child for top in roots for child in top["children"]]
    leaves = [leaf for group in groups for leaf in group["children"]]
    parents = roots + groups
    all_nodes = roots + groups + leaves
    scores = state["indicator_score_map"]
    summary = state["score_summary"]
    hits = {hit["id"]: hit for hit in state["step_evidence"]["7"]}
    coverage = state["document_coverage"]
    structured = [state["step_results"][str(n)].get("structured_status") for n in (3, 4, 7)]
    lines = sample.splitlines()
    problems, advice = state["problems_analysis"], state["suggestions"]
    deducted = [leaf["name"] for leaf in leaves if scores[leaf["id"]]["actual_score"] < leaf["score"]]
    headings = re.findall(r"^## [一二三四五六七八]、([^\n]+)$", report, re.M)
    return {
        "completed_steps": len(state["completed_steps"]),
        "input_facts_found": sum(f in sample and f in state["effective_data"] for f in FACTS),
        "node_counts": [len(roots), len(groups), len(leaves)],
        "unique_ids": len({node["id"] for node in all_nodes}),
        "valid_levels": sum(node["level"] == i for i, layer in enumerate((roots, groups, leaves), 1) for node in layer),
        "parent_links": sum(c["parent_id"] == p["id"] for p in parents for c in p["children"]),
        "parent_score_sums": sum(sum(c["score"] for c in p["children"]) == p["score"] for p in parents),
        "layer_points": [sum(n["score"] for n in layer) for layer in (roots, groups, leaves)],
        "standard_coverage": state["step5_coverage"]["covered"],
        "table_coverage": state["step6_table"]["covered"],
        "scored": len(scores),
        "accepted": state["score_disposition"]["counts"]["accepted"],
        "traceable_scores": sum(_traceable(item, hits, lines) for item in scores.values()),
        "distinct_score_references": len({item.get("evidence_id") for item in scores.values()}),
        "independent_sum": sum(row["actual_score"] for row in scores.values()),
        "summary_score": summary["total_score"], "grade": summary["grade"],
        "deductions": len(deducted),
        "problem_and_advice_mentions": sum(name in problems and name in advice for name in deducted),
        "headings_in_order": headings == list(HEADINGS), "headings": len(headings),
        "same_report": state["final_report"] == report,
        "conclusion_in_report": all(text in report and text in state["comprehensive_evaluation"]
                                    for text in ("99.00", "优秀")),
        "consistency_checks": len(state["consistency"]["checked"]),
        "errors": state["consistency"]["error_count"], "warnings": state["consistency"]["warning_count"],
        "source_chars": len(sample), "used_chars": coverage["used_chars"], "omitted_chars": coverage["omitted_chars"],
        "structured_first_pass": structured.count("ok"),
        "steps_using_project_hits": sum(any(hit.get("kind") == "project" for hit in pool)
                                        for pool in state["step_evidence"].values()),
        "prompt_versions": {k: v["version"] for k, v in state["prompt_versions"].items()},
        "attempts": len(state["llm_attempts"]), "truncated": len(state.get("truncated_steps", [])),
    }


def evaluate_initial(stage, session_id, report, elapsed, sample, provider):
    """首稿完成即记录，避免把短稿、重组和人工改分混入生成指标。"""
    from backend import database
    from backend.agents.performance_agent import PerformanceAgent
    from backend.models.user_models import TokenUsage

    state = PerformanceAgent.load_state_backup(session_id)
    metrics = measure(state, report, sample)
    with database.SessionLocal() as db:
        rows = db.query(TokenUsage).filter_by(session_id=session_id).all()
        usage = {field: sum(getattr(r, field) for r in rows)
                 for field in ("prompt_tokens", "completion_tokens", "total_tokens")}
        usage["records"] = len(rows)
    calls = []
    if provider:
        with provider.lock:
            calls = list(provider.calls)
    info = {"mode": "local-http" if provider else "in-process", "elapsed_s": round(elapsed, 3),
            "metrics": metrics, "usage": usage, "calls": calls}
    (stage / "workflow-evaluation.json").write_text(json.dumps(info, ensure_ascii=False, indent=2), encoding="utf-8")
    print("Synthetic initial report:", json.dumps(info, ensure_ascii=False), flush=True)

    expected = {
        "completed_steps": 14, "input_facts_found": len(FACTS), "node_counts": [4, 10, 20],
        "unique_ids": 34, "valid_levels": 34, "parent_links": 30, "parent_score_sums": 14,
        "layer_points": [100, 100, 100], "standard_coverage": 20, "table_coverage": 20, "scored": 20,
        "traceable_scores": 20, "accepted": 20, "independent_sum": 99, "summary_score": 99, "grade": "优秀",
        "deductions": 1, "problem_and_advice_mentions": 1, "headings_in_order": True, "headings": len(HEADINGS),
        "same_report": True, "conclusion_in_report": True, "consistency_checks": 6, "errors": 0, "warnings": 0,
        "used_chars": len(sample), "omitted_chars": 0, "structured_first_pass": 3, "attempts": 13, "truncated": 0,
        "prompt_versions": {str(step): 1 for step in range(1, 14)},
    }
    failures = [name for name, value in expected.items() if metrics.get(name) != value]
    if usage != {"records": 13, "prompt_tokens": 390, "completion_tokens": 195, "total_tokens": 585}:
        failures.append("usage")
    if provider:
        if [c["step"] for c in calls] != list(range(1, 14)):
            failures.append("step_sequence")
        for call in calls:
            step = call["step"]
            limit = {k: call[k] for k in ("max_tokens", "max_completion_tokens") if k in call}
            if step in (5, 6, 7):
                correct = limit == {"max_tokens": 8000 if step == 5 else 6000}
            else:
                correct = limit == {"max_completion_tokens": 4000}
            if (not correct or not call["stream"] or call["model"] != "deepseek-chat"
                    or call.get("temperature") != 0.7 or call.get("top_p") != 0.9):
                failures.append(f"parameters_step_{step}")
    if failures:
        raise AssertionError("Synthetic first report failed " + ", ".join(failures))
