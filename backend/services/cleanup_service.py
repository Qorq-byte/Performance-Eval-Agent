"""按工作流归属清理过期记录。磁盘副作用仅在数据库成功提交后执行。"""
from __future__ import annotations

import hashlib
import json
import re
import shutil
from dataclasses import dataclass
from datetime import datetime, timedelta
from pathlib import Path

from loguru import logger
from sqlalchemy import func, tuple_
from sqlalchemy.orm import Session

from backend.models.memory_models import ConversationSummary, LongTermMemory, ShortTermMemory, UserSession
from backend.models.user_models import (
    AiChatTurn, AiConversation, AiMessage, Notification, OperationLog, Project, ProjectFile,
    QuestionnaireAnswer, Report, TokenUsage, User, UserRole, WorkflowSession,
)
from backend.services.auth_service import lock_user
from backend.services.questionnaires import delete_responses
from backend.utils.time_utils import attach_utc, utc_iso, utcnow


class RetentionPlanChanged(ValueError):
    """预览后范围发生了变化，必须重新确认。"""


class AccountInUse(RuntimeError):
    """账号仍有关联的活动任务。"""


def _root() -> Path:
    return Path(__file__).resolve().parents[2]


def _is_local(path: Path) -> bool:
    # 路径由已解析的根目录和受控名称组成。拒绝目录链接、联接及文件符号链接。
    return not path.is_symlink() and path.resolve() == path


def _working(session_id: str) -> bool:
    from backend.routes import _shared_state

    progress = _shared_state._WORKFLOW_PROGRESS.get(session_id)
    if progress is None:
        return False
    alive = progress.get("alive")
    if alive is not None and (alive.is_set() if hasattr(alive, "is_set") else bool(alive)):
        return True
    return progress.get("status") not in {"completed", "failed", "cancelled", "paused", "awaiting_approval"}


def _batches(items: list, limit: int = 300):
    for offset in range(0, len(items), limit):
        yield items[offset:offset + limit]


def _delete_memories(db: Session, session_ids: list[str]) -> None:
    for ids in _batches(session_ids):
        for model in (ShortTermMemory, LongTermMemory, ConversationSummary, UserSession):
            db.query(model).filter(model.session_id.in_(ids)).delete(synchronize_session=False)


def _forget_workflows(session_ids: list[str], errors: list[str]) -> None:
    from backend.routes import _shared_state
    from backend.services import progress_bus

    for sid in session_ids:
        _shared_state._QUESTIONNAIRE_CACHE.pop(sid, None)
        _shared_state.active_workflow_configs.pop(sid, None)
        _shared_state._WORKFLOW_PROGRESS.pop(sid, None)
        progress_bus.clear(sid)
        workflow = _shared_state.active_workflows.pop(sid, None)
        if workflow:
            try:
                workflow.close()
            except Exception:
                errors.append("工作流资源释放失败")


@dataclass(frozen=True)
class _Artifact:
    path: Path
    size: int
    mtime_ns: int
    inode: int
    session_id: str | None = None

    @classmethod
    def inspect(cls, path: Path, session_id: str | None = None) -> _Artifact | None:
        if not path.is_file() or not _is_local(path):
            return None
        info = path.stat()
        return cls(path, info.st_size, info.st_mtime_ns, info.st_ino, session_id)

    def remove(self) -> bool:
        if _Artifact.inspect(self.path, self.session_id) != self:
            return False
        if self.session_id:
            from backend.agents.performance_agent import PerformanceAgent
            return PerformanceAgent.delete_state_backup(self.session_id)
        self.path.unlink()
        return True


def _backups(session_ids: list[str]) -> list[_Artifact]:
    from backend.agents.performance_agent import STATE_BACKUP_DIR

    files = []
    for sid in session_ids:
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,100}", sid):
            continue
        item = _Artifact.inspect(STATE_BACKUP_DIR / f"{sid}.json", sid)
        if item:
            files.append(item)
    return files


def _old_uploads(db: Session, cutoff: datetime, expired_ids: set[str], user_id: int | None) -> list[_Artifact]:
    """只清理平铺的无引用旧上传。不能由同名项目猜测上传件归属。"""
    root = _root()
    uploads = root / "uploads"
    if not uploads.is_dir() or not _is_local(uploads):
        return []
    # 旧版绝对路径及相对路径按文件名保守保护，兼容 Windows 与 Linux 分隔符。
    referenced = {str(path).replace("\\", "/").rsplit("/", 1)[-1].casefold()
                  for (path,) in db.query(ProjectFile.file_path)}
    chat_files = db.query(AiChatTurn.file_paths).filter(
        AiChatTurn.file_paths.isnot(None), AiChatTurn.retained_at(utcnow())
    )
    for (names,) in chat_files.yield_per(250):
        referenced.update(name.casefold() for name in names or [])
    retained_users = {owner for sid, owner in db.query(WorkflowSession.session_id, WorkflowSession.user_id)
                      if sid not in expired_ids}
    cutoff_ns = int(attach_utc(cutoff).timestamp() * 1_000_000_000)
    files = []
    for path in uploads.iterdir():
        if path.name.casefold() in referenced:
            continue
        owner = re.match(r"u([0-9]+)_", path.name, re.IGNORECASE)
        uid = int(owner[1]) if owner else None
        if user_id is not None and uid != user_id:
            continue
        if uid is not None and uid in retained_users:
            continue
        item = _Artifact.inspect(path)
        if item and item.mtime_ns < cutoff_ns:
            files.append(item)
    return files


@dataclass
class _RetentionPlan:
    days: int
    cutoff: datetime
    sessions: dict[str, int | None]
    files: list[_Artifact]

    @property
    def plan_id(self) -> str:
        # 哈希仅用于检查预览范围，不向客户端返回文件名或会话标识。
        rows = sorted((str(f.path), f.size, f.mtime_ns, f.inode) for f in self.files)
        payload = json.dumps((self.days, sorted(self.sessions.items()), rows))
        return hashlib.sha256(payload.encode()).hexdigest()

    def preview(self) -> dict:
        return {"plan_id": self.plan_id, "retention_days": self.days, "cutoff_date": utc_iso(self.cutoff),
                "expired_sessions": len(self.sessions), "expired_files": len(self.files),
                "expired_reports": 0, "estimated_disk_mb": round(sum(f.size for f in self.files) / 2**20, 2)}


def _days(retention_days: int | None) -> int:
    days = CleanupService.RETENTION_DAYS if retention_days is None else retention_days
    if type(days) is not int or not 1 <= days <= 365:
        raise ValueError("保留天数必须为 1 到 365 的整数")
    return days


def _plan(db: Session, days: int, *, lock: bool = False, user_id: int | None = None) -> _RetentionPlan:
    cutoff = utcnow() - timedelta(days=days)
    ws = WorkflowSession
    query = db.query(ws.session_id, ws.user_id).filter(
        ws.status.in_(("completed", "failed")), ws.completed_at < cutoff,
        func.coalesce(ws.updated_at, ws.completed_at) < cutoff,
        ~db.query(QuestionnaireAnswer.id).filter(
            QuestionnaireAnswer.session_id == ws.session_id, QuestionnaireAnswer.submitted_at >= cutoff
        ).exists(),
        ~db.query(AiChatTurn.id).filter(
            AiChatTurn.workflow_session_id == ws.session_id, AiChatTurn.created_at >= cutoff,
            AiChatTurn.retained_at(utcnow()),
        ).exists(),
    )
    if user_id is not None:
        query = query.filter(ws.user_id == user_id)
    if lock:
        query = query.with_for_update()
    owners = {sid: uid for sid, uid in query if not _working(sid)}
    files = _backups(list(owners))
    files.extend(_old_uploads(db, cutoff, set(owners), user_id))
    return _RetentionPlan(days, cutoff, owners, files)


def _delete_expired(db: Session, plan: _RetentionPlan) -> None:
    # Project/Report/ProjectFile 没有 session_id。保留这些记录和全局通知、审计信息。
    delete_responses(db, list(plan.sessions))
    for ids in _batches(list(plan.sessions)):
        if any(_working(sid) for sid in ids):
            raise RetentionPlanChanged("任务活动状态已变化，请重新预览")
        memory_ids = [sid for sid, owner in db.query(UserSession.session_id, UserSession.user_id).filter(
            UserSession.session_id.in_(ids)
        ) if owner is None or owner == str(plan.sessions[sid])]
        _delete_memories(db, memory_ids)
        pairs = [(sid, plan.sessions[sid]) for sid in ids if plan.sessions[sid] is not None]
        if pairs:
            db.query(TokenUsage).filter(tuple_(TokenUsage.session_id, TokenUsage.user_id).in_(pairs)).delete(
                synchronize_session=False
            )
        deleted = db.query(WorkflowSession).filter(
            WorkflowSession.session_id.in_(ids), WorkflowSession.status.in_(("completed", "failed")),
            WorkflowSession.completed_at < plan.cutoff,
            func.coalesce(WorkflowSession.updated_at, WorkflowSession.completed_at) < plan.cutoff,
        ).delete(synchronize_session=False)
        if deleted != len(ids):
            raise RetentionPlanChanged("工作流状态已变化，请重新预览")


def _remove_files(files: list[_Artifact], errors: list[str]) -> tuple[int, int]:
    count = size = 0
    for f in files:
        try:
            if f.remove():
                count += 1
                size += f.size
            else:
                errors.append("文件已变更，已跳过")
        except OSError:
            errors.append("文件删除失败，请检查存储权限")
    return count, size


class CleanupService:
    """定时清理及管理员预览使用同一份筛选规则。"""

    RETENTION_DAYS = 90

    @staticmethod
    def get_cleanup_preview(db: Session, retention_days: int | None = None) -> dict:
        return _plan(db, _days(retention_days)).preview()

    @staticmethod
    def cleanup_expired_files(db: Session, retention_days: int | None = None, *,
                              plan_id: str | None = None, user_id: int | None = None) -> dict:
        days = _days(retention_days)
        stats = {"retention_days": days, "cutoff_date": None, "deleted_files": 0,
                 "deleted_sessions": 0, "deleted_reports": 0, "freed_disk_bytes": 0,
                 "errors": [], "committed": False}
        try:
            plan = _plan(db, days, lock=True, user_id=user_id)
            stats["cutoff_date"] = utc_iso(plan.cutoff)
            if plan_id is not None and plan_id != plan.plan_id:
                raise RetentionPlanChanged("待清理数据已变化，请重新预览并确认")
            _delete_expired(db, plan)
            db.commit()
        except RetentionPlanChanged:
            db.rollback()
            raise
        except Exception as exc:
            db.rollback()
            logger.error("清理事务失败，已保留文件 ({})", type(exc).__name__)
            stats["errors"].append("清理事务失败，数据库变更已回滚，文件已保留")
            return stats

        stats.update(committed=True, deleted_sessions=len(plan.sessions))
        _forget_workflows(list(plan.sessions), stats["errors"])
        count, size = _remove_files(plan.files, stats["errors"])
        stats.update(deleted_files=count, freed_disk_bytes=size)
        return stats

    @staticmethod
    def cleanup_user_data(db: Session, user_id: int) -> dict:
        if not db.get(User, user_id):
            return {"error": "用户不存在"}
        result = CleanupService.cleanup_expired_files(db, user_id=user_id)
        if result["errors"]:
            result["error"] = result["errors"][0]
        return {**result, "user_id": user_id, "deleted_records": result["deleted_sessions"]}

    @staticmethod
    def cleanup_failed_workflows(db: Session, max_age_hours: int = 24) -> int:
        """只标记长时间无更新且没有活跃线程的运行任务。暂停不代表失败。"""
        if type(max_age_hours) is not int or not 1 <= max_age_hours <= 168:
            raise ValueError("运行时限必须为 1 到 168 小时的整数")
        cutoff = utcnow() - timedelta(hours=max_age_hours)
        ws = WorkflowSession
        stale = (ws.status == "running", func.coalesce(ws.updated_at, ws.created_at) < cutoff)
        count = 0
        try:
            items = [sid for (sid,) in db.query(ws.session_id).filter(*stale).with_for_update()
                     if not _working(sid)]
            for ids in _batches(items):
                count += db.query(ws).filter(*stale, ws.session_id.in_(ids)).update(
                    {ws.status: "failed", ws.completed_at: utcnow(), ws.updated_at: utcnow()},
                    synchronize_session=False,
                )
            db.commit()
            return count
        except Exception:
            db.rollback()
            raise

    @staticmethod
    def purge_user_disk_artifacts(user_id: int, root: Path | None = None) -> dict:
        """只处理本账号命名空间的上传、头像和独立导出目录。"""
        stats = {"files": 0, "bytes": 0, "dirs": 0, "errors": []}
        if type(user_id) is not int or user_id <= 0:
            stats["errors"].append("账号标识无效")
            return stats
        root = _root() if root is None else Path(root).resolve()
        files = []
        for directory, pattern in ((root / "uploads", f"u{user_id}_*"),
                                   (root / "frontend" / "avatars", f"{user_id}_*")):
            try:
                if not directory.exists():
                    continue
                if not _is_local(directory):
                    stats["errors"].append("用户资料目录位置异常，已跳过")
                    continue
                for path in directory.glob(pattern):
                    item = _Artifact.inspect(path)
                    if item:
                        files.append(item)
            except OSError:
                stats["errors"].append("无法读取用户资料目录")
        stats["files"], stats["bytes"] = _remove_files(files, stats["errors"])
        export_dir = root / "backend" / "exports" / str(user_id)
        try:
            if export_dir.is_dir():
                if not _is_local(export_dir):
                    stats["errors"].append("导出目录位置异常，已跳过")
                else:
                    shutil.rmtree(export_dir)
                    stats["dirs"] = 1
        except OSError:
            stats["errors"].append("删除导出目录失败")
        return stats

    @staticmethod
    def deactivate_user(db: Session, user_id: int, *, admin: User | None = None) -> dict:
        """注销账号。关联数据及审计一并提交，提交失败保留本地文件与缓存。"""
        try:
            user = lock_user(db, user_id)
            if user is None:
                raise LookupError("用户不存在")
            if user.role == UserRole.ADMIN:
                raise ValueError("不能注销管理员账户")
            username = user.username
            sessions = db.query(WorkflowSession.session_id, WorkflowSession.status).filter(
                WorkflowSession.user_id == user_id
            ).with_for_update().all()
            if any(status in {"created", "running", "retrying"} or _working(sid)
                   for sid, status in sessions):
                raise AccountInUse("账号有正在运行的工作流，请先停止任务")
            sids = [sid for sid, _ in sessions]
            backups = _backups(sids)
            delete_responses(db, sids)
            # 早期工作流 UserSession 的 user_id 可能为空。仅通过精确 session_id 补全归属。
            memory_ids = {sid for (sid,) in db.query(UserSession.session_id).filter(
                UserSession.user_id == str(user_id)
            )}
            for ids in _batches(sids):
                memory_ids.update(sid for (sid,) in db.query(UserSession.session_id).filter(
                    UserSession.user_id.is_(None), UserSession.session_id.in_(ids)
                ))
            _delete_memories(db, list(memory_ids))
            db.query(AiChatTurn).filter_by(user_id=user_id).delete(synchronize_session=False)
            conversations = db.query(AiConversation.id).filter(AiConversation.user_id == user_id)
            db.query(AiMessage).filter(AiMessage.conversation_id.in_(conversations)).delete(
                synchronize_session=False
            )
            for model in (AiConversation, Notification, TokenUsage, Report, ProjectFile,
                          WorkflowSession, Project, OperationLog):
                db.query(model).filter(model.user_id == user_id).delete(synchronize_session=False)
            db.add(OperationLog(
                user_id=admin.id if admin else None, username=admin.username if admin else None,
                action="admin_deactivate_user" if admin else "delete_account",
                resource_type="user", resource_id=str(user_id),
                detail=f"管理员注销用户 {username}" if admin else "用户自助注销",
            ))
            db.query(User).filter(User.id == user_id).delete(synchronize_session=False)
            db.commit()
        except Exception:
            db.rollback()
            raise

        errors = []
        _forget_workflows(sids, errors)
        count, size = _remove_files(backups, errors)
        try:
            stats = CleanupService.purge_user_disk_artifacts(user_id)
        except Exception as exc:
            logger.error("用户文件清理失败 ({})", type(exc).__name__)
            stats = {"files": 0, "bytes": 0, "dirs": 0, "errors": ["用户文件清理失败"]}
        errors.extend(stats["errors"])
        try:
            from backend.services import indicator_templates
            indicator_templates.remove_owned_templates(user_id)
        except Exception as exc:
            logger.error("私人模板清理失败 ({})", type(exc).__name__)
            errors.append("私人模板清理失败")
        return {
            "deleted_files": stats["files"] + count, "freed_bytes": stats["bytes"] + size,
            "deleted_export_dirs": stats["dirs"], "errors": errors,
        }
