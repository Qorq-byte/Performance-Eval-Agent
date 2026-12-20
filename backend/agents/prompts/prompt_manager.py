"""数据库模板管理。一个步骤只读一次，系统消息与用户消息固定使用同一版本。"""
from datetime import datetime
from threading import RLock
from time import monotonic
from typing import Any, Dict, Optional
from weakref import WeakKeyDictionary

from loguru import logger
from sqlalchemy.exc import SQLAlchemyError

from backend.agents.prompts.default_prompts import (
    PromptTemplateFactory, TemperatureProfile, STEP_META, render_template,
)
from backend.agents.prompts.runtime import (
    DELIMITER, Selection, active_templates, default_content, is_scoped, render_system,
)
from backend.models.user_models import PromptTemplate, PromptVersion
from backend.utils.time_utils import utcnow


def snapshot_prompt(db, prompt, *, version, change_log, modified_by):
    """随模板一起提交，失败时整笔事务回滚。"""
    db.add(PromptVersion(
        prompt_id=prompt.id, version=version, prompt_content=prompt.prompt_content,
        change_log=change_log, modified_by=modified_by,
    ))


def ensure_prompt_baseline(db, prompt):
    if prompt.prompt_content is None:
        return
    version = prompt.version or 1
    if not db.query(PromptVersion.id).filter_by(prompt_id=prompt.id, version=version).first():
        snapshot_prompt(db, prompt, version=version, modified_by=prompt.modified_by,
                        change_log="（历史起点）首次改动前的原始内容")


class PromptManager:
    """缓存以数据库事务为边界，避免不同数据库、不同连接池及不同请求之间串用模板。"""
    _instance = None
    _lock = RLock()

    def __new__(cls):
        with cls._lock:
            if cls._instance is None:
                instance = super().__new__(cls)
                instance._cache = WeakKeyDictionary()
                instance._pending = WeakKeyDictionary()
                instance._refresh_interval = 60.0
                instance._last_refresh = None
                cls._instance = instance
            return cls._instance

    def _load(self, db, step, force_refresh=False):
        if db is None or not hasattr(db, "get_transaction"):
            return Selection()
        with self._lock:
            cached = self._cache.get(db.get_transaction(), {}).get(step) if db.in_transaction() else None
            if cached and not force_refresh and monotonic() - cached[0] < self._refresh_interval:
                return cached[1]
        try:
            query = db.query(PromptTemplate).populate_existing().order_by(PromptTemplate.id)
            if step is not None:
                query = query.filter_by(step_number=step)
            rows = query.all()
        except SQLAlchemyError as exc:
            # SQL 异常的正文可能包含参数或提示词内容，日志仅留类型。
            logger.warning("提示模板加载失败，使用内置模板，步骤 {}，异常 {}", step, type(exc).__name__)
            return Selection()

        grouped = {}
        for row in rows:
            grouped.setdefault(row.step_number, []).append(row)
        selections = {number: Selection.from_rows(number, records) for number, records in grouped.items()}
        if step is not None:
            selections.setdefault(step, Selection())
        with self._lock:
            transaction = db.get_transaction()
            if transaction is not None:
                entries = self._cache.setdefault(transaction, {})
                if step is None:
                    entries.clear()
                entries.update({number: (monotonic(), item) for number, item in selections.items()})
            self._last_refresh = datetime.now()
        return selections.get(step, Selection())

    def load_from_database(self, db_session, step_number=None, force_refresh=False) -> Optional[str]:
        selected = self._load(db_session, step_number, force_refresh)
        return selected.main.content if selected.main else None

    def get_system_prompt(
        self, step_number: int, db_session=None, temperature=TemperatureProfile.NORMAL,
        *, indicator_system=None, prompt_trace=None, **kwargs,
    ) -> str:
        selected = self._load(db_session, step_number)
        system, human = selected.resolve(step_number, indicator_system, prompt_trace)
        transaction = db_session.get_transaction() if hasattr(db_session, "get_transaction") else None
        if transaction is not None:
            # 只保留尚未渲染的用户模板，不缓存项目全文、调用参数或用户输入。
            with self._lock:
                self._pending.setdefault(transaction, {})[step_number] = human
        return render_system(step_number, system, temperature, kwargs)

    def get_human_prompt(self, step_number: int, db_session=None, **kwargs) -> str:
        transaction = db_session.get_transaction() if hasattr(db_session, "get_transaction") else None
        with self._lock:
            template = self._pending.get(transaction, {}).pop(step_number, None) if transaction is not None else None
        if template is None:
            selected = self._load(db_session, step_number)
            _, template = selected.resolve(step_number, kwargs.get("indicator_system"), kwargs.get("prompt_trace"))
        return render_template(template, kwargs)

    def get_full_prompt(
        self, step_number: int, db_session=None, temperature=TemperatureProfile.NORMAL, **kwargs,
    ) -> Dict[str, str]:
        return {
            "system": self.get_system_prompt(step_number, db_session, temperature, **kwargs),
            "human": self.get_human_prompt(step_number, db_session, **kwargs),
        }

    @staticmethod
    def _write(db, step, content, modified_by=None, change_log=None):
        if step not in STEP_META or not content.strip():
            raise ValueError("步骤号无效或提示词为空")
        rows = (db.query(PromptTemplate).filter_by(step_number=step, is_system=False)
                .populate_existing().with_for_update().all())
        selected = active_templates(rows).get(step)
        record = next((r for r in rows if not is_scoped(r) and r.id == selected), None)
        if record:
            ensure_prompt_baseline(db, record)
            record.version = (record.version or 1) + 1
        else:
            record = PromptTemplate(step_number=step, is_system=False, version=1)
            db.add(record)
        record.step_name = STEP_META[step]["name"]
        record.prompt_content = content
        record.modified_by = modified_by
        record.change_log = change_log or f"手动更新 v{record.version}"
        record.updated_at = utcnow()
        db.flush()
        snapshot_prompt(db, record, version=record.version, modified_by=modified_by,
                        change_log=record.change_log)
        return record

    def save_to_database(
        self, db_session, step_number: int, system_prompt: str, human_prompt: str,
        modified_by: Optional[int] = None, change_log: Optional[str] = None,
    ) -> PromptTemplate:
        if not system_prompt.strip():
            raise ValueError("系统提示词不能为空")
        record = self._write(db_session, step_number, DELIMITER.join((system_prompt, human_prompt)),
                             modified_by, change_log)
        db_session.commit()
        self.clear_cache()
        return record

    def reset_to_default(self, db_session, step_number: Optional[int] = None) -> int:
        steps = [step_number] if step_number is not None else list(STEP_META)
        for step in steps:
            self._write(db_session, step, default_content(step), change_log="重置为系统默认模板")
        db_session.commit()
        self.clear_cache()
        return len(steps)

    def get_prompt_history(self, db_session, step_number: int) -> list[PromptVersion]:
        selected = self._load(db_session, step_number, force_refresh=True)
        if not selected.main:
            return []
        return (db_session.query(PromptVersion).filter_by(prompt_id=selected.main.template_id)
                .order_by(PromptVersion.version.desc()).all())

    def compare_prompts(self, step_number: int, db_session) -> Dict[str, Any]:
        main = self._load(db_session, step_number, force_refresh=True).main
        default = default_content(step_number)
        changed = bool(main and main.content.strip() != default.strip())
        return {
            "has_difference": changed,
            "db_version": main.version if main else 0,
            "default_version": "内置默认",
            "diff_summary": (f"数据库版本长度={len(main.content)}字符, 默认版本长度={len(default)}字符"
                             if changed else "当前生效内容与系统默认一致"),
        }

    def clear_cache(self):
        with self._lock:
            self._cache.clear()
            self._last_refresh = None

    def set_refresh_interval(self, seconds: float):
        with self._lock:
            self._refresh_interval = max(0.0, float(seconds))

    def get_cache_stats(self) -> Dict[str, Any]:
        with self._lock:
            versions = {step: item.main.version for entries in self._cache.values()
                        for step, (_, item) in entries.items() if item.main}
            return {
                "cached_prompts": len(versions),
                "cached_versions": versions,
                "last_refresh": self._last_refresh.isoformat() if self._last_refresh else None,
                "refresh_interval": self._refresh_interval,
            }


# ==================== 全局单例 + 便捷函数 ====================

# 全局单例
_prompt_manager_instance: Optional[PromptManager] = None


def get_prompt_manager() -> PromptManager:
    """获取PromptManager全局单例"""
    global _prompt_manager_instance
    if _prompt_manager_instance is None:
        _prompt_manager_instance = PromptManager()
    return _prompt_manager_instance


def get_prompt(
    step_number: int,
    db_session = None,
    temperature: TemperatureProfile = TemperatureProfile.NORMAL,
    **kwargs,
) -> Dict[str, str]:
    """便捷函数：获取指定步骤的完整Prompt"""
    manager = get_prompt_manager()
    return manager.get_full_prompt(step_number, db_session, temperature, **kwargs)


def seed_default_prompts(
    db_session,
    override_existing: bool = False,
) -> int:
    """
    初始化数据库：将14步默认Prompt写入 prompt_templates 表
    通常在应用首次启动时调用

    Args:
        db_session: 数据库会话
        override_existing: 是否覆盖已有记录

    Returns:
        写入的记录数
    """
    return PromptTemplateFactory.seed_to_database(db_session, override_existing)
