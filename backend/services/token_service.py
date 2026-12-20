"""
Token消耗记录服务
每次LLM调用后自动记录token使用量
"""
from datetime import datetime, timezone
from typing import Optional, Dict, Any
from sqlalchemy import func
from sqlalchemy.orm import Session
from loguru import logger


def record_token_usage(
    db: Session,
    user_id: int,
    model_name: str,
    prompt_tokens: int = 0,
    completion_tokens: int = 0,
    total_tokens: int = 0,
    session_id: Optional[str] = None,
    project_id: Optional[int] = None,
    step_number: Optional[int] = None,
    cost: float = 0.0,
    *,
    commit: bool = True,
) -> int:
    """
    记录一次LLM调用的token消耗
    
    Args:
        db: 数据库会话
        user_id: 用户ID
        model_name: 使用的模型名称
        prompt_tokens: 输入token数
        completion_tokens: 输出token数
        total_tokens: 总token数
        session_id: 工作流会话ID
        project_id: 项目ID
        step_number: 当前步骤号
        cost: 成本(元)
        commit: 默认自行提交。与聊天消息等业务数据共用事务时为 False，失败由调用方回滚。
    
    Returns:
        TokenUsage记录的ID
    """
    from backend.models.user_models import TokenUsage, User
    
    try:
        # 1. 记录TokenUsage详细记录
        record = TokenUsage(
            user_id=user_id,
            session_id=session_id,
            project_id=project_id,
            step_number=step_number,
            model_name=model_name,
            prompt_tokens=prompt_tokens,
            completion_tokens=completion_tokens,
            total_tokens=total_tokens,
            cost=cost,
            created_at=datetime.now(timezone.utc),
        )
        db.add(record)
        db.flush()  # 获取ID但不提交
        
        # 数据库内原子递增，避免两个并发模型调用读取同一个旧值。
        if total_tokens > 0:
            db.query(User).filter(User.id == user_id).update({
                User.tokens_used: func.coalesce(User.tokens_used, 0) + total_tokens,
            }, synchronize_session=False)
            if session_id:
                from backend.models.user_models import WorkflowSession
                db.query(WorkflowSession).filter(
                    WorkflowSession.session_id == session_id,
                    WorkflowSession.user_id == user_id,
                ).update({
                    WorkflowSession.token_used: func.coalesce(WorkflowSession.token_used, 0) + total_tokens,
                }, synchronize_session=False)

        record_id = record.id
        if commit:
            db.commit()
        logger.debug(
            f"Token记录: user={user_id}, model={model_name}, "
            f"prompt={prompt_tokens}, completion={completion_tokens}, total={total_tokens}"
        )
        return record_id
        
    except Exception as e:
        if not commit:
            raise
        logger.error("记录token消耗失败 ({})", type(e).__name__)
        try:
            db.rollback()
        except Exception:
            pass
        return -1


def record_workflow_usage(session_id: str, model_name: str, step_number: int, response: Any) -> int:
    """以项目实际所有者、实际执行模型记账，不为无用量信息的响应虚构消费。"""
    from backend.database import SessionLocal
    from backend.models.user_models import WorkflowSession

    usage = extract_token_usage_from_response(response)
    if not usage.get("total_tokens"):
        return 0
    try:
        with SessionLocal() as db:
            uid = db.query(WorkflowSession.user_id).filter_by(session_id=session_id).scalar()
            if uid is None:
                return 0
            return record_token_usage(
                db, uid, model_name, session_id=session_id, step_number=step_number, **usage,
            )
    except Exception as exc:
        logger.warning("工作流用量记录失败 ({})", type(exc).__name__)
        return -1


def extract_token_usage_from_response(response: Any) -> Dict[str, int]:
    """
    从LangChain响应对象中提取真实token用量
    
    Args:
        response: LLM调用返回的响应对象
    
    Returns:
        dict with prompt_tokens, completion_tokens, total_tokens
    """
    result = {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0}
    
    try:
        # LangChain ChatOpenAI 的 response_metadata
        if hasattr(response, 'response_metadata'):
            meta = response.response_metadata
            if 'token_usage' in meta:
                usage = meta['token_usage']
                result["prompt_tokens"] = usage.get('prompt_tokens', 0) or 0
                result["completion_tokens"] = usage.get('completion_tokens', 0) or 0
                result["total_tokens"] = usage.get('total_tokens', 0) or 0
                return result
        
        # 尝试从 usage_metadata 获取
        if hasattr(response, 'usage_metadata'):
            usage = response.usage_metadata
            if usage:
                result["prompt_tokens"] = usage.get('input_tokens', 0) or 0
                result["completion_tokens"] = usage.get('output_tokens', 0) or 0
                result["total_tokens"] = usage.get('total_tokens', 0) or 0
                return result
        
        # 尝试从 additional_kwargs 获取
        if hasattr(response, 'additional_kwargs'):
            ak = response.additional_kwargs
            if 'usage' in ak:
                u = ak['usage']
                result["prompt_tokens"] = u.get('prompt_tokens', 0) or 0
                result["completion_tokens"] = u.get('completion_tokens', 0) or 0
                result["total_tokens"] = u.get('total_tokens', 0) or 0
                return result
    except Exception as e:
        logger.info("提取token用量失败（非关键）: model={} error={}", 
                     getattr(response, 'model', 'unknown'), str(e))
    
    return result


def local_usage_date(db: Session, column):
    """时间戳存为 UTC，两个数据库均按北京时间归入自然日。"""
    from sqlalchemy import text

    dialect = db.get_bind().dialect.name
    if dialect == "mysql":
        return func.date(func.date_add(column, text("INTERVAL 8 HOUR")))
    if dialect == "sqlite":
        return func.date(column, "+8 hours")
    return func.date(column)


def get_user_token_usage(
    db: Session,
    user_id: int,
    days: int = 30
) -> Dict[str, Any]:
    """
    获取用户的token使用统计
    
    Args:
        db: 数据库会话
        user_id: 用户ID
        days: 统计最近N天
    
    Returns:
        统计结果字典
    """
    from backend.models.user_models import User, TokenUsage
    from backend.utils.time_utils import local_day_start_utc
    
    user = db.query(User).filter(User.id == user_id).first()
    if not user:
        return {"total_tokens": 0, "daily_usage": [], "by_model": []}
    
    day = local_usage_date(db, TokenUsage.created_at)
    daily = (
        db.query(
            day.label('date'),
            func.sum(TokenUsage.total_tokens).label('tokens'),
            func.count(TokenUsage.id).label('calls'),
        )
        .filter(
            TokenUsage.user_id == user_id,
            TokenUsage.created_at >= local_day_start_utc(days_ago=max(0, days - 1)),
            TokenUsage.created_at < local_day_start_utc(days_ago=-1),
        )
        .group_by(day)
        .order_by(day.desc())
        .all()
    )
    
    # 按模型统计
    by_model = (
        db.query(
            TokenUsage.model_name,
            func.sum(TokenUsage.total_tokens).label('tokens'),
            func.count(TokenUsage.id).label('calls'),
        )
        .filter(TokenUsage.user_id == user_id)
        .group_by(TokenUsage.model_name)
        .order_by(func.sum(TokenUsage.total_tokens).desc())
        .all()
    )
    
    return {
        "total_tokens": user.tokens_used or 0,
        "daily_usage": [
            {"date": str(d.date), "tokens": d.tokens, "calls": d.calls}
            for d in daily
        ],
        "by_model": [
            {"model": m.model_name, "tokens": m.tokens, "calls": m.calls}
            for m in by_model
        ],
    }
