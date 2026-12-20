"""问卷版本、答卷归一化和按版统计。事务与工作流权限在路由层处理。"""
from __future__ import annotations

import csv
import hashlib
import io
import json
import re
from collections import Counter, defaultdict
from uuid import uuid4

from sqlalchemy import case, func, or_
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from backend.agents.tools.questionnaire_gen import DEFAULT_LIKERT_LEVELS, indicator_leaves
from backend.models.user_models import QuestionnaireAnswer as Answer, QuestionnaireSubmission as Submission
from backend.utils.time_utils import utc_iso, utcnow


class SubmissionConflict(Exception):
    """同一批次或同一账号已保存了另一份答卷。"""


def _fingerprint(value) -> str:
    encoded = json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(encoded.encode()).hexdigest()


def indicator_signature(system: dict) -> str:
    """题目取自叶子指标。分值、证据更新不应导致重复发布同一问卷。"""
    return _fingerprint([(str(item.get("id") or ""), item.get("name"))
                         for item in indicator_leaves(system.get("level1_indicators") or [])])


def publication_signature(system: dict, selected: list[str] | None, limit: int) -> str:
    return _fingerprint([indicator_signature(system), sorted(set(selected)) if selected is not None else None, limit])


def matches_legacy_signature(publication: dict, system: dict, selected: list[str] | None, limit: int) -> bool:
    """升级前按整个指标树和默认 JSON 分隔符计算版本。已有发布版只读兼容。"""
    if publication.get("indicator_signature") or not publication.get("indicator_version"):
        return False
    encoded = json.dumps([system, sorted(set(selected)) if selected is not None else None, limit],
                         ensure_ascii=False, sort_keys=True)
    return publication["indicator_version"] == hashlib.sha256(encoded.encode()).hexdigest()


def versioned(publication: dict) -> dict:
    """旧问卷题目可精确识别时分配稳定版本；旧答卷仍单独保留为未分版数据。"""
    if not publication.get("questions") or publication.get("version"):
        return publication
    return {**publication, "version": "snapshot-" + _fingerprint(publication["questions"])[:32]}


def question_id(question: dict) -> str:
    return str(question.get("question_id") or question.get("id") or "")


def question_kind(question: dict) -> str:
    kind = question.get("question_type") or question.get("type") or "likert"
    return {"radio": "single_choice", "single": "single_choice", "multiple": "multiple_choice",
            "checkbox": "multiple_choice", "text": "open_ended"}.get(kind, kind)


def options_for(question: dict) -> list[str]:
    options = question.get("scale_levels") or question.get("options")
    if not options and question_kind(question) == "likert":
        return list(DEFAULT_LIKERT_LEVELS)
    return [str(option.get("label", option.get("text", ""))) if isinstance(option, dict)
            else str(option) for option in (options or [])]


def canonical_answers(questions: list[dict], requested: list[dict]) -> list[dict]:
    """只采用所选发布版里的题干、题型、选项和指标。零是有效选项。"""
    available = {question_id(q) for q in questions}
    answers = {item["question_id"]: item for item in requested}
    if len(answers) != len(requested) or not answers.keys() <= available:
        raise ValueError("答卷包含未知或重复题目，请重新加载对应版本")
    if "" in available or len(available) != len(questions):
        raise ValueError("问卷题目标识异常，请联系发布者")
    rows = []
    for number, question in enumerate(questions, 1):
        qid = question_id(question)
        request = answers.get(qid, {})
        kind = question_kind(question)
        options = options_for(question)
        index = request.get("selected_level_index")
        indices = request.get("selected_option_indices") or []
        text = (request.get("text_answer") or "").strip()
        if kind in ("likert", "single_choice"):
            if indices or text or (index is not None and not 0 <= index < len(options)):
                raise ValueError(f"第 {number} 题请选择有效选项")
            filled = index is not None
        elif kind == "multiple_choice":
            if (index is not None or text or len(set(indices)) != len(indices)
                    or any(not 0 <= i < len(options) for i in indices)):
                raise ValueError(f"第 {number} 题选项重复或无效")
            filled = bool(indices)
        elif kind == "open_ended":
            if index is not None or indices:
                raise ValueError(f"第 {number} 题请填写文字")
            filled = bool(text)
        else:
            raise ValueError(f"第 {number} 题类型暂不支持，请联系发布者")
        if not filled:
            if question.get("required", question.get("is_required", False)):
                raise ValueError(f"请完成第 {number} 道必答题")
            continue
        rows.append({
            "question_id": qid,
            "question_text": question.get("question_text") or question.get("question") or "",
            "question_type": kind,
            "related_indicator_id": question.get("related_indicator_id"),
            "related_indicator_name": question.get("related_indicator_name"),
            "selected_level_index": index,
            "selected_option_indices": json.dumps(sorted(indices)) if indices else None,
            "text_answer": text or None,
        })
    if not rows:
        raise ValueError("请至少回答一道题")
    return rows


def delete_responses(db: Session, session_ids: list[str]) -> None:
    for start in range(0, len(session_ids), 300):
        ids = session_ids[start:start + 300]
        for model in (Answer, Submission):
            db.query(model).filter(model.session_id.in_(ids)).delete(synchronize_session=False)


def submit(db: Session, sid: str, version: str, batch_id: str | None, user_id: int | None,
           rows: list[dict]) -> dict:
    """版本内按账号和批次分别去重。匿名同答案有可能来自不同受访者。"""
    batch = batch_id or uuid4().hex
    digest = _fingerprint(rows)
    filters = [Submission.submission_id == batch]
    if user_id is not None:
        filters.append(Submission.respondent_user_id == user_id)

    def existing():
        records = db.query(Submission).filter(
            Submission.session_id == sid, Submission.questionnaire_version == version, or_(*filters)
        ).all()
        if not records:
            return None
        saved = records[0]
        if len(records) > 1 or saved.payload_hash != digest or saved.respondent_user_id != user_id:
            raise SubmissionConflict("该版本已提交其他内容，请重新打开问卷查看")
        return {"saved": saved.answer_count, "submission_id": saved.submission_id,
                "questionnaire_version": version, "reused": True, "errors": []}

    found = existing()
    if found:
        return found
    metadata = {"session_id": sid, "questionnaire_version": version,
                "submission_id": batch, "submitted_at": utcnow()}
    try:
        db.add(Submission(**metadata, respondent_user_id=user_id, payload_hash=digest, answer_count=len(rows)))
        db.add_all([Answer(**metadata, **row) for row in rows])
        db.commit()
    except IntegrityError:
        db.rollback()
        # 其他进程并发插入同一批次，按同一套规则核对内容后返回既有结果。
        found = existing()
        if found:
            return found
        raise
    except Exception:
        db.rollback()
        raise
    return {"saved": len(rows), "submission_id": batch, "questionnaire_version": version,
            "reused": False, "errors": []}


def _selected_indices(value: str | None) -> list[int]:
    if not value:
        return []
    try:
        indices = json.loads(value)
    except ValueError:
        return []
    return indices if isinstance(indices, list) and all(type(i) is int for i in indices) else []


def answer_view(row: Answer) -> dict:
    return {
        "id": row.id, "question_id": row.question_id,
        "question_text": row.question_text, "question_type": row.question_type,
        "related_indicator_id": row.related_indicator_id, "related_indicator_name": row.related_indicator_name,
        "selected_level_index": row.selected_level_index,
        "selected_option_indices": _selected_indices(row.selected_option_indices),
        "text_answer": row.text_answer, "submitted_at": utc_iso(row.submitted_at),
        "questionnaire_version": row.questionnaire_version, "submission_id": row.submission_id,
    }


def personal_answers(db: Session, sid: str, version: str, user_id: int | None) -> list[dict]:
    if user_id is None:
        return []
    saved = db.query(Submission.submission_id).filter_by(
        session_id=sid, questionnaire_version=version, respondent_user_id=user_id
    ).scalar()
    if not saved:
        return []
    rows = db.query(Answer).filter_by(session_id=sid, questionnaire_version=version,
                                      submission_id=saved).order_by(Answer.id)
    return [answer_view(row) for row in rows]


def response_counts(db: Session, sids: list[str], user_id: int) -> tuple[dict, dict]:
    """按批次计数，避免每张卡片额外查询。未分版旧记录只数行数。"""
    batches, legacy = {}, {}
    for start in range(0, len(sids), 500):
        group = sids[start:start + 500]
        mine = func.max(case((Submission.respondent_user_id == user_id, 1), else_=0))
        rows = db.query(Submission.session_id, Submission.questionnaire_version, func.count(), mine).filter(
            Submission.session_id.in_(group)
        ).group_by(Submission.session_id, Submission.questionnaire_version)
        batches.update({(sid, version): (total, bool(me)) for sid, version, total, me in rows})
        legacy.update({sid: total for sid, total in db.query(Answer.session_id, func.count()).filter(
            Answer.session_id.in_(group), Answer.questionnaire_version.is_(None)
        ).group_by(Answer.session_id)})
    return batches, legacy


def summarize(questions: list[dict], answers: list[dict], submission_count: int | None) -> dict:
    """量表均分采用 1 到 N。普通选项没有分值，旧答卷不推断批次。"""
    grouped = defaultdict(list)
    for answer in answers:
        grouped[answer["question_id"]].append(answer)
    statistics = []
    for question in questions:
        qid = question_id(question)
        kind = question_kind(question)
        options = options_for(question)
        rows = grouped[qid]
        counts = Counter()
        for row in rows:
            if kind == "multiple_choice":
                counts.update(row["selected_option_indices"])
            elif row["selected_level_index"] is not None:
                counts[row["selected_level_index"]] += 1
        average = None
        if kind == "likert" and counts.total() and all(0 <= i < len(options) for i in counts):
            average = round(sum((i + 1) * count for i, count in counts.items()) / counts.total(), 2)
        statistics.append({
            "question_id": qid, "question_text": question.get("question_text") or question.get("question"),
            "question_type": kind, "related_indicator_id": question.get("related_indicator_id"),
            "related_indicator_name": question.get("related_indicator_name"),
            "answer_count": len(rows), "average": average,
            "options": [{"label": label, "count": counts[i]} for i, label in enumerate(options)],
        })
    return {"submission_count": submission_count, "answer_count": len(answers), "questions": statistics}


def results(db: Session, sid: str, publications: list[dict], version: str | None) -> dict:
    """指定版本查询。旧答卷不能根据题号或相同题干混入新版本。"""
    by_version = {q["version"]: q for q in publications}
    answer_counts = dict(db.query(Answer.questionnaire_version, func.count()).filter(
        Answer.session_id == sid
    ).group_by(Answer.questionnaire_version).all())
    batch_counts = dict(db.query(Submission.questionnaire_version, func.count()).filter(
        Submission.session_id == sid
    ).group_by(Submission.questionnaire_version).all())
    versions = []
    for key, publication in by_version.items():
        versions.append({"questionnaire_version": key, "updated_at": publication.get("updated_at"),
                         "question_count": len(publication["questions"]), "submission_count": batch_counts.get(key, 0),
                         "answer_count": answer_counts.get(key, 0)})
    # 数据库仍有答卷而旧快照缺失时，保留这些记录供查阅，不推断选项含义。
    for key in answer_counts:
        if key not in by_version:
            versions.append({"questionnaire_version": key or "legacy", "updated_at": None,
                             "question_count": None, "submission_count": batch_counts.get(key),
                             "answer_count": answer_counts[key]})
    if not version:
        version = versions[0]["questionnaire_version"] if versions else None
    if version and version not in {v["questionnaire_version"] for v in versions}:
        raise LookupError("未找到所选问卷版本")
    selected = None if version == "legacy" else version
    rows = db.query(Answer).filter_by(session_id=sid, questionnaire_version=selected).order_by(
        Answer.submitted_at, Answer.id
    )
    answers = [answer_view(row) for row in rows]
    questions = by_version.get(selected, {}).get("questions", [])
    summary = summarize(questions, answers, batch_counts.get(selected, 0) if selected else None)
    return {"success": True, "data": answers, "total": len(answers), "summary": summary,
            "questionnaire_version": version, "versions": versions, "legacy_answer_count": answer_counts.get(None, 0)}


def _csv_cell(value) -> str:
    text = "" if value is None else str(value)
    return "'" + text if re.match(r"^\s*[=+@-]|^[\t\r]", text) else text


def export_csv(result: dict) -> bytes:
    """按版本导出全部答卷，不输出受访者账号或网络地址。"""
    output = io.StringIO(newline="")
    writer = csv.writer(output)
    writer.writerow(("问卷版本", "答卷批次", "提交时间 UTC", "题号", "题型", "题目",
                     "关联指标编号", "关联指标", "选项序号（从1开始）", "答案"))
    options = {q["question_id"]: [o["label"] for o in q["options"]]
               for q in result["summary"]["questions"]}
    for row in result["data"]:
        labels = options.get(row["question_id"], [])
        indices = row["selected_option_indices"]
        if row["selected_level_index"] is not None:
            indices = [row["selected_level_index"]]
        answer = row["text_answer"] or "、".join(labels[i] for i in indices if 0 <= i < len(labels))
        values = [row["questionnaire_version"] or "未分版", row["submission_id"] or "未知", row["submitted_at"],
                  row["question_id"], row["question_type"], row["question_text"], row["related_indicator_id"],
                  row["related_indicator_name"], "、".join(str(i + 1) for i in indices), answer]
        writer.writerow([_csv_cell(v) for v in values])
    return output.getvalue().encode("utf-8-sig")
