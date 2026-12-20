"""
客户端功能API路由
头像上传 / 用户名修改 / 注销账户 / AI聊天 / AI对话管理 / AI聊天开关
"""
import io
import json
import re
import uuid
from anyio import CancelScope
from fastapi import APIRouter, Depends, HTTPException, Query, UploadFile, File, Request
from fastapi.responses import StreamingResponse
from starlette.concurrency import iterate_in_threadpool, run_in_threadpool
from pydantic import BaseModel, Field, ValidationError, field_validator
from typing import Annotated, Literal, Optional
from sqlalchemy import case, func
from sqlalchemy.orm import Session
from loguru import logger
from pathlib import Path

from backend.database import get_db
from backend.middleware.auth_middleware import get_current_user, issue_session_tokens
from backend.models.user_models import (
    User, OperationLog, AiConversation,
    WorkflowSession, Notification,
)
from backend.services.auth_service import (
    audit_user, change_own_password, commit_user_change, lock_user, validate_username,
)
from backend.services.cleanup_service import AccountInUse, CleanupService
from backend.config import settings
from backend.routes import _shared_state
from backend.services import chat_sessions, model_registry
from backend.utils.time_utils import utc_iso, utcnow

router = APIRouter(prefix="/api/client", tags=["客户端功能"])

AVATARS_DIR = Path(__file__).parent.parent.parent / "frontend" / "avatars"
AVATARS_DIR.mkdir(parents=True, exist_ok=True)

def _get_openai_client(model_name: str = None):
    """按当次配置解析。调用方在完成、失败或流取消时释放连接。"""
    from backend.services.chat_provider import ChatProvider
    from backend.services.model_registry import resolve

    return ChatProvider(resolve(model_name))


def _chat_error_detail(exc: Exception) -> tuple:
    """把上游异常翻成 (状态码, 可读提示)。同步与流式共用一份口径。"""
    if isinstance(exc, HTTPException):
        return exc.status_code, exc.detail
    error_msg = str(exc).lower()
    if "quota" in error_msg or "free tier" in error_msg or "freetier" in error_msg or "free quota" in error_msg:
        return 503, "AI服务配额已用完，请充值或更换模型"
    if "api_key" in error_msg or "authentication" in error_msg or "unauthorized" in error_msg:
        return 500, "AI服务认证失败，请检查API密钥配置"
    if "rate" in error_msg and "limit" in error_msg:
        return 429, "AI服务请求过于频繁，请稍后重试"
    if "model" in error_msg and ("not" in error_msg or "invalid" in error_msg):
        return 500, "AI模型配置异常，请联系管理员"
    return 500, "AI服务暂时不可用，请稍后重试"


def _get_ai_chat_enabled(db: Session) -> bool:
    from backend.models.user_models import ModelConfig
    cfg = db.query(ModelConfig).filter(ModelConfig.platform == "system_config").first()
    if cfg and cfg.api_base_url:
        try:
            saved = json.loads(cfg.api_base_url)
            return saved.get("ai_chat_enabled", True)
        except Exception:
            pass
    return True


class UpdateProfileRequest(BaseModel):
    username: str


class AiChatRequest(BaseModel):
    message: str = Field(max_length=16_000)
    conversation_id: Optional[int] = Field(default=None, ge=0)
    model: Optional[str] = Field(default=None, max_length=100)
    workflow_session_id: Optional[str] = Field(default=None, pattern=r"^[A-Za-z0-9_-]{1,100}$")
    context_mode: Optional[Literal["auto", "project", "files", "none"]] = None
    file_paths: Optional[list[Annotated[str, Field(min_length=1, max_length=1024)]]] = Field(None, max_length=5)
    request_id: Optional[str] = Field(default=None, pattern=r"^[A-Za-z0-9_:-]{1,64}$")

    @field_validator("conversation_id")
    @classmethod
    def zero_means_new(cls, value):
        return value or None


class CreateConversationRequest(BaseModel):
    title: str = Field(default="新对话", max_length=200)


class UpdateConversationTitleRequest(BaseModel):
    title: str = Field(min_length=1, max_length=200)


STATUS_LABELS = {"created": "已创建", "completed": "已完成", "running": "运行中", "paused": "已暂停",
                 "awaiting_approval": "待审批", "failed": "失败", "cancelled": "已取消", "stopped": "已停止"}


def _workflow_counts(db: Session, user_id: int) -> dict:
    """项目按工作流计，报告按实际持久化正文计。旧 Report 表存的是章节历史。"""
    ws = WorkflowSession
    total, done, saved = db.query(
        func.count(ws.id),
        func.count(case((ws.status == "completed", 1))),
        func.count(case((func.length(func.trim(ws.final_report)) > 0, 1))),
    ).filter(ws.user_id == user_id).one()
    return {"project_count": total, "completed_workflows": done, "total_reports": saved}


@router.get("/me")
def get_client_me(current_user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    counts = _workflow_counts(db, current_user.id)
    ai_dialog_count = db.query(AiConversation).filter(AiConversation.user_id == current_user.id).count()
    return {
        "success": True,
        "data": {
            "user_id": current_user.id,
            "username": current_user.username,
            "role": current_user.role.value,
            "phone": current_user.phone,
            "avatar_url": current_user.avatar_url,
            "is_active": current_user.is_active,
            "tokens_used": current_user.tokens_used,
            "created_at": utc_iso(current_user.created_at),
            **counts,
            "report_count": counts["total_reports"],
            "ai_dialog_count": ai_dialog_count,
        }
    }


@router.put("/profile")
def update_profile(req: UpdateProfileRequest, current_user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    try:
        username = validate_username(req.username)
        user = lock_user(db, current_user.id)
        if not user or not user.is_active:
            raise HTTPException(status_code=401, detail="账号状态已变化，请重新登录")
        if username != user.username:
            user.username = username
            user.updated_at = utcnow()
            audit_user(db, user, user, "update_profile", "修改用户名")
            commit_user_change(db)
    except ValueError as exc:
        db.rollback()
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {
        "success": True,
        "message": "用户名修改成功",
        "data": {
            "user_id": current_user.id,
            "username": current_user.username,
            "avatar_url": current_user.avatar_url,
            "role": current_user.role.value,
        }
    }


@router.get("/token-stats")
def get_my_token_stats(current_user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    """获取当前用户的Token消耗统计"""
    try:
        from backend.services.token_service import get_user_token_usage
        stats = get_user_token_usage(db, current_user.id)
        return {"success": True, "data": stats}
    except Exception as exc:
        logger.error("获取用量统计失败 ({})", type(exc).__name__)
        raise HTTPException(503, "用量统计暂时不可用，请稍后重试") from exc


def _avatar_extension(content: bytes) -> str:
    from PIL import Image

    types = {"JPEG": ".jpg", "PNG": ".png", "GIF": ".gif", "WEBP": ".webp"}
    try:
        with Image.open(io.BytesIO(content), formats=list(types)) as image:
            if image.width * image.height > 16_000_000:
                raise HTTPException(status_code=400, detail="头像尺寸不能超过1600万像素")
            suffix = types[image.format]
            image.verify()
        with Image.open(io.BytesIO(content), formats=list(types)) as image:
            image.load()
    except (Image.DecompressionBombError, OSError, ValueError, SyntaxError) as exc:
        raise HTTPException(status_code=400, detail="头像文件无效，请上传 PNG、JPEG、GIF 或 WebP 图片") from exc
    return suffix


@router.post("/avatar")
def upload_avatar(file: UploadFile = File(...), current_user: User = Depends(get_current_user),
                  db: Session = Depends(get_db)):
    if not (file.content_type or "").startswith("image/"):
        raise HTTPException(status_code=400, detail="仅支持图片格式")
    limit = 5 * 1024 * 1024
    content = file.file.read(limit + 1)
    if len(content) > limit:
        raise HTTPException(status_code=400, detail="图片大小不能超过5MB")
    suffix = _avatar_extension(content)
    user = lock_user(db, current_user.id)
    if not user or not user.is_active:
        raise HTTPException(status_code=401, detail="账号状态已变化，请重新登录")
    previous = user.avatar_url or ""
    uid = user.id
    filename = f"{uid}_{uuid.uuid4().hex}{suffix}"
    path = AVATARS_DIR / filename
    url = f"/static/avatars/{filename}"
    created = False
    try:
        with path.open("xb") as handle:
            created = True
            handle.write(content)
        user.avatar_url = url
        user.updated_at = utcnow()
        audit_user(db, user, user, "update_avatar", "更换头像")
        db.commit()
    except Exception as exc:
        db.rollback()
        if created:
            path.unlink(missing_ok=True)
        raise HTTPException(status_code=500, detail="头像保存失败，原头像已保留") from exc

    if re.fullmatch(rf"/static/avatars/{uid}_[a-fA-F0-9]+\.(?:png|jpe?g|gif|webp)", previous):
        try:
            (AVATARS_DIR / Path(previous).name).unlink(missing_ok=True)
        except OSError:
            logger.warning("原头像文件清理失败")
    return {"success": True, "message": "头像上传成功", "data": {"avatar_url": url}}


@router.delete("/account")
def delete_account(current_user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    """普通用户自助注销，复用管理员注销时的外键顺序和事务边界。"""
    try:
        data = CleanupService.deactivate_user(db, current_user.id)
    except LookupError as exc:
        raise HTTPException(status_code=404, detail="用户不存在") from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail="不能注销管理员账户") from exc
    except AccountInUse as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except Exception as exc:
        logger.error("自助注销账号失败 ({})", type(exc).__name__)
        raise HTTPException(status_code=500, detail="注销失败，请检查关联数据后重试") from exc
    message = "账号已注销，部分文件或缓存需管理员检查" if data["errors"] else "账号及其关联数据已注销"
    return {"success": True, "message": message, "data": data}


@router.post("/ai/conversations")
def create_conversation(req: CreateConversationRequest, current_user: User = Depends(get_current_user),
                        db: Session = Depends(get_db)):
    conv = AiConversation(user_id=current_user.id, title=req.title.strip() or "新对话")
    db.add(conv)
    db.commit()
    db.refresh(conv)
    return {"success": True, "data": chat_sessions.summary(conv)}


@router.get("/ai/conversations")
def list_conversations(current_user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    return {"success": True, "data": chat_sessions.list_for_user(db, current_user.id)}


@router.get("/ai/conversations/{conversation_id}")
def get_conversation(conversation_id: int, current_user: User = Depends(get_current_user),
                     db: Session = Depends(get_db)):
    return {"success": True, "data": chat_sessions.detail(db, conversation_id, current_user.id)}


@router.put("/ai/conversations/{conversation_id}")
def update_conversation_title(conversation_id: int, req: UpdateConversationTitleRequest,
                              current_user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    conv = chat_sessions.conversation(db, conversation_id, current_user.id, lock=True)
    title = req.title.strip()
    if not title:
        raise HTTPException(422, "对话标题不能为空")
    conv.title, conv.updated_at = title, utcnow()
    db.commit()
    return {"success": True, "data": {"id": conversation_id, "title": title}}


@router.delete("/ai/conversations/{conversation_id}")
def delete_conversation(conversation_id: int, current_user: User = Depends(get_current_user),
                        db: Session = Depends(get_db)):
    title = chat_sessions.delete(db, conversation_id, current_user.id)
    return {"success": True, "message": f"对话 '{title}' 已删除"}


def _prepare_chat(req: AiChatRequest, current_user: User, db: Session):
    if not _get_ai_chat_enabled(db):
        raise HTTPException(403, "AI聊天功能已被管理员禁用")
    if not req.message.strip():
        raise HTTPException(400, "消息不能为空")
    used_model = req.model or model_registry.default_name(db)
    try:
        return chat_sessions.prepare(db, req, current_user, used_model,
                                     _shared_state.UPLOAD_DIR, _shared_state.MAX_FILE_SIZE)
    except HTTPException:
        raise
    except Exception as exc:
        db.rollback()
        logger.warning("聊天准备失败 ({})", type(exc).__name__)
        raise HTTPException(500, "对话或资料读取失败，请刷新后重试") from exc


def _usage(value) -> dict | None:
    """仅记录模型实际提供的用量。只给输入和输出时求和，不用字符数估算。"""
    if value is None:
        return None

    def count(name):
        number = value.get(name) if isinstance(value, dict) else getattr(value, name, None)
        return max(0, number) if isinstance(number, int) else 0

    prompt, completion = count("prompt_tokens"), count("completion_tokens")
    total = count("total_tokens") or prompt + completion
    if not total:
        return None
    return {"prompt_tokens": prompt, "completion_tokens": completion, "total_tokens": total}


def _close_client(resource):
    close = getattr(resource, "close", None)
    if close:
        try:
            close()
        except Exception as exc:
            logger.warning("AI 聊天连接关闭失败 ({})", type(exc).__name__)


def _parameters(task):
    return {"model": task.model, "messages": task.messages, "temperature": settings.TEMPERATURE,
            "top_p": settings.TOP_P, "max_tokens": settings.MAX_TOKENS}


def _call_ai_chat(task):
    client = _get_openai_client(task.model)
    try:
        response = client.chat.completions.create(**_parameters(task))
        return response.choices[0].message.content, _usage(getattr(response, "usage", None))
    finally:
        _close_client(client)


def _stream_completion(task, usage: dict):
    client = _get_openai_client(task.model)
    stream = None
    try:
        params = _parameters(task)
        try:
            stream = client.chat.completions.create(**params, stream=True, stream_options={"include_usage": True})
        except TypeError as exc:
            # 仅兼容本地旧 SDK 的参数签名。网络错误、鉴权或上游业务异常均不得自动再次请求。
            if "unexpected keyword argument 'stream_options'" not in str(exc):
                raise
            stream = client.chat.completions.create(**params, stream=True)
        incomplete = False
        for chunk in stream:
            reported = _usage(getattr(chunk, "usage", None))
            if reported:
                usage.update(reported)
            choices = getattr(chunk, "choices", None) or []
            if not choices:
                continue
            choice = choices[0]
            if hasattr(choice, "finish_reason"):
                incomplete = choice.finish_reason is None
            text = getattr(getattr(choice, "delta", None), "content", None)
            if text:
                yield text
        if incomplete:
            raise HTTPException(502, "模型连接提前结束，本轮未保存，请重试")
    finally:
        _close_client(stream)
        _close_client(client)


@router.post("/ai/chat")
async def ai_chat(req: AiChatRequest, request: Request, current_user: User = Depends(get_current_user),
                  db: Session = Depends(get_db)):
    task = await run_in_threadpool(_prepare_chat, req, current_user, db)
    if isinstance(task, dict):
        return {"success": True, "data": task}
    committed = False
    try:
        reply, usage = await run_in_threadpool(_call_ai_chat, task)
        if await request.is_disconnected():
            raise HTTPException(499, "请求已取消")
        result = await run_in_threadpool(chat_sessions.finish, task, reply, usage)
        committed = True
        return {"success": True, "data": result}
    except HTTPException:
        raise
    except Exception as exc:
        logger.warning("AI 聊天失败 ({})", type(exc).__name__)
        status, detail = _chat_error_detail(exc)
        raise HTTPException(status, detail) from exc
    finally:
        if not committed:
            with CancelScope(shield=True):
                await run_in_threadpool(chat_sessions.release, task.key)


def _sse(event: str, data: dict) -> str:
    return f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"


@router.post("/ai/chat/stream")
async def ai_chat_stream(req: AiChatRequest, request: Request, current_user: User = Depends(get_current_user),
                         db: Session = Depends(get_db)):
    task = await run_in_threadpool(_prepare_chat, req, current_user, db)

    async def event_stream():
        if isinstance(task, dict):
            yield _sse("done", task)
            return
        parts, usage = [], {}
        iterator = _stream_completion(task, usage)
        committed = False
        try:
            async for piece in iterate_in_threadpool(iterator):
                if await request.is_disconnected():
                    return
                parts.append(piece)
                yield _sse("delta", {"text": piece})
            if await request.is_disconnected():
                return
            result = await run_in_threadpool(chat_sessions.finish, task, "".join(parts), usage or None)
            committed = True
            yield _sse("done", result)
        except Exception as exc:
            logger.warning("AI 聊天流式失败 ({})", type(exc).__name__)
            status, detail = _chat_error_detail(exc)
            yield _sse("error", {"status": status, "detail": detail})
        finally:
            with CancelScope(shield=True):
                await run_in_threadpool(_close_client, iterator)
                if not committed:
                    await run_in_threadpool(chat_sessions.release, task.key)

    return StreamingResponse(event_stream(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"})


@router.post("/ai/voice-chat")
async def ai_voice_chat(request: Request, current_user: User = Depends(get_current_user),
                        db: Session = Depends(get_db)):
    """兼容既有语音转写表单，识别文本使用与普通消息相同的会话、权限和用量逻辑。"""
    form = await request.form()
    text = form.get("text")
    if not isinstance(text, str) or not text.strip():
        raise HTTPException(400, "语音识别文本不能为空")
    try:
        req = AiChatRequest(
            message=text, conversation_id=form.get("conversation_id") or None,
            model=form.get("model") or None, request_id=form.get("request_id") or None,
            workflow_session_id=form.get("workflow_session_id") or None,
            context_mode=form.get("context_mode") or None,
            file_paths=form.getlist("file_paths") if "file_paths" in form else None,
        )
    except ValidationError as exc:
        raise HTTPException(422, "请检查文本长度、对话编号与所选资料") from exc
    return await ai_chat(req, request, current_user, db)


@router.get("/ai/chat-status")
def get_ai_chat_status(db: Session = Depends(get_db)):
    return {"success": True, "data": {"enabled": _get_ai_chat_enabled(db)}}


@router.get("/ai/models")
def get_available_models(current_user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    """只展示已启用、具有实际服务地址和凭据的模型。"""
    from backend.services.model_registry import available

    return {"success": True, "data": available(db)}


@router.get("/dashboard")
def get_client_dashboard(current_user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    """客户端仪表盘数据"""
    counts = _workflow_counts(db, current_user.id)
    ai_dialog_count = db.query(AiConversation).filter(AiConversation.user_id == current_user.id).count()
    return {
        "success": True,
        "data": {
            **counts,
            "tokens_used": current_user.tokens_used or 0,
            "ai_dialog_count": ai_dialog_count,
            "username": current_user.username,
        }
    }


@router.get("/activity")
def get_recent_activity(current_user: User = Depends(get_current_user), db: Session = Depends(get_db),
                        limit: Annotated[int, Query(ge=1, le=50)] = 10):
    """合并最近的项目、对话和账号操作，各自只取前 limit 条。"""
    uid = current_user.id
    events = []

    def add(time, action, description, **extra):
        events.append({"time": utc_iso(time) if time else "", "action": action,
                       "description": description, **extra})

    ws = WorkflowSession
    projects = db.query(ws.updated_at, ws.project_name, ws.session_id, ws.status).filter(
        ws.user_id == uid).order_by(ws.updated_at.desc(), ws.id.desc()).limit(limit)
    for row in projects:
        add(row.updated_at, "workflow_update", row.project_name, session_id=row.session_id,
            status=STATUS_LABELS.get(row.status, "状态未知"))
    conversations = db.query(AiConversation.updated_at, AiConversation.title).filter(
        AiConversation.user_id == uid).order_by(AiConversation.updated_at.desc(), AiConversation.id.desc()).limit(limit)
    for updated_at, title in conversations:
        add(updated_at, "ai_chat", title)
    logs = db.query(OperationLog.created_at, OperationLog.action, OperationLog.detail).filter(
        OperationLog.user_id == uid).order_by(OperationLog.created_at.desc(), OperationLog.id.desc()).limit(limit)
    for created_at, action, detail in logs:
        add(created_at, action, detail or action)
    events.sort(key=lambda event: event["time"], reverse=True)
    return {"success": True, "data": events[:limit]}


@router.get("/reports")
def get_user_reports(current_user: User = Depends(get_current_user), db: Session = Depends(get_db),
                     page: Annotated[int, Query(ge=1, le=1000000)] = 1,
                     page_size: Annotated[int | None, Query(ge=1, le=100)] = None,
                     q: Annotated[str, Query(max_length=200)] = "", status: str = "all",
                     sort: Literal["updated", "oldest", "name", "created"] = "updated",
                     include_review: bool = True):
    """兼容无参数全量读取，工作台按页查询，只有本页项目读取质量快照。"""
    from backend.services import quality

    if status != "all" and status not in STATUS_LABELS:
        raise HTTPException(status_code=422, detail="未知的工作流状态")
    if page_size is None and page != 1:
        raise HTTPException(status_code=422, detail="分页查询时请指定每页数量")
    ws = WorkflowSession
    base = db.query(ws.session_id, ws.project_name, ws.status, ws.created_at, ws.updated_at,
                    ws.current_step, ws.project_type, ws.token_used,
                    (func.length(func.trim(ws.final_report)) > 0).label("has_report")
                    ).filter(ws.user_id == current_user.id)
    summary = _workflow_counts(db, current_user.id)
    latest = base.order_by(ws.updated_at.desc(), ws.id.desc()).first()
    summary["latest"] = ({"session_id": latest.session_id, "project_name": latest.project_name,
                          "updated_at": utc_iso(latest.updated_at)} if latest else None)
    query = base
    if q.strip():
        query = query.filter(ws.project_name.icontains(q.strip(), autoescape=True))
    if status != "all":
        query = query.filter(ws.status == status)
    total = query.count() if status != "all" or q.strip() else summary["project_count"]
    order = {"updated": ws.updated_at.desc(), "oldest": ws.updated_at.asc(),
             "created": ws.created_at.desc(), "name": ws.project_name.asc()}
    query = query.order_by(order[sort], ws.id.desc())
    if page_size:
        query = query.offset((page - 1) * page_size).limit(page_size)
    records = query.all()
    # 释放读取事务，再进行磁盘检查。
    db.close()
    result = []
    for r in records:
        # 质量结论现算（读磁盘投影，按 (路径, mtime, 大小) 缓存）。
        # 读不到备份 / 解析失败一律返回 unknown，不在这里抛 —— 一份坏掉的备份
        # 不该让「我的报告」整页 500（`check_session` 内部已 fail-open）。
        try:
            review = quality.review_brief(quality.check_session(r.session_id)) if include_review else None
        except Exception:
            logger.exception("读取报告质量结论失败: {}", r.session_id)
            review = {"checked": False, "verdict": "unknown", "required": False, "reasons": []}
        result.append({
            "session_id": r.session_id,
            "project_name": r.project_name,
            "status": STATUS_LABELS.get(r.status, r.status or "状态未知"),
            "status_code": r.status, "has_report": bool(r.has_report),
            "current_step": r.current_step, "project_type": r.project_type, "token_used": r.token_used,
            "created_at": utc_iso(r.created_at) if r.created_at else "",
            "updated_at": utc_iso(r.updated_at) if r.updated_at else "",
            "review": review,
        })

    return {"success": True, "data": result, "page": page, "page_size": page_size,
            "total": total, "summary": summary}


def _delete_report_records(session_id: str, user_id: int, db: Session) -> None:
    from backend.models.memory_models import ShortTermMemory, LongTermMemory, ConversationSummary
    from backend.routes._shared_state import _validate_session_id

    _validate_session_id(session_id)
    record = db.query(WorkflowSession).filter(
        WorkflowSession.session_id == session_id, WorkflowSession.user_id == user_id,
    ).with_for_update().first()
    if record is None or record.session_id != session_id:
        raise HTTPException(status_code=404, detail="报告不存在")
    if session_id in _shared_state._WORKFLOW_PROGRESS or record.status in {"running", "created", "pausing", "retrying"}:
        raise HTTPException(status_code=409, detail="工作流正在执行")
    from backend.services.questionnaires import delete_responses

    delete_responses(db, [session_id])
    for model in (ShortTermMemory, LongTermMemory, ConversationSummary):
        db.query(model).filter(model.session_id == session_id).delete(synchronize_session=False)
    db.delete(record)


def _remove_report_snapshot(session_id: str) -> None:
    from backend.agents import performance_agent
    from backend.services import progress_bus

    progress_bus.clear(session_id)
    workflow = _shared_state.active_workflows.pop(session_id, None)
    _shared_state.active_workflow_configs.pop(session_id, None)
    _shared_state._QUESTIONNAIRE_CACHE.pop(session_id, None)
    if workflow:
        try:
            workflow.close()
        except Exception:
            logger.exception("关闭已删除的工作流失败: {}", session_id)
    try:
        performance_agent.PerformanceAgent.delete_state_backup(session_id)
    except OSError:
        logger.exception("删除报告备份失败: {}", session_id)


@router.delete("/reports/{session_id}")
def delete_report(session_id: str, current_user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    _delete_report_records(session_id, current_user.id, db)
    db.commit()
    _remove_report_snapshot(session_id)
    return {"success": True, "message": "报告已删除"}


class BatchDeleteRequest(BaseModel):
    session_ids: list[str] = Field(min_length=1, max_length=100)


@router.post("/reports/batch-delete")
def batch_delete_reports(req: BatchDeleteRequest, current_user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    deleted = []
    errors = []
    for session_id in dict.fromkeys(req.session_ids):
        try:
            _delete_report_records(session_id, current_user.id, db)
        except HTTPException as exc:
            errors.append(f"{session_id}: {exc.detail}")
        else:
            deleted.append(session_id)

    db.commit()
    for session_id in deleted:
        _remove_report_snapshot(session_id)
    return {"success": True, "data": {"deleted": len(deleted), "deleted_ids": deleted, "errors": errors},
            "message": f"成功删除 {len(deleted)} 条记录"}


from backend.utils.log_utils import log_operation as _log_operation


class ChangePasswordRequest(BaseModel):
    old_password: str
    new_password: str


@router.put("/password")
def change_password(req: ChangePasswordRequest, current_user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    try:
        current_user = change_own_password(db, current_user, req.old_password, req.new_password)
        current_user.must_change_password = False
        audit_user(db, current_user, current_user, "change_password", "用户修改密码")
        tokens = issue_session_tokens(current_user)
        commit_user_change(db)
    except ValueError as exc:
        db.rollback()
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {"success": True, "message": "密码修改成功", "data": tokens}


# ─── 通知相关 ───

@router.get("/notifications")
def get_notifications(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
    limit: int = 50,
    unread_only: bool = False,
):
    """获取当前用户的通知列表"""
    q = db.query(Notification).filter(Notification.user_id == current_user.id)
    if unread_only:
        q = q.filter(Notification.is_read == False)
    notifications = q.order_by(Notification.created_at.desc()).limit(limit).all()
    unread_count = db.query(Notification).filter(
        Notification.user_id == current_user.id, Notification.is_read == False
    ).count()
    return {
        "success": True,
        "data": {
            "unread_count": unread_count,
            "notifications": [
                {
                    "id": n.id,
                    "title": n.title,
                    "content": n.content,
                    "is_read": n.is_read,
                    "created_at": utc_iso(n.created_at),
                }
                for n in notifications
            ],
        }
    }


@router.put("/notifications/{notification_id}/read")
def mark_notification_read(
    notification_id: int,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """标记单条通知为已读"""
    n = db.query(Notification).filter(
        Notification.id == notification_id, Notification.user_id == current_user.id
    ).first()
    if not n:
        raise HTTPException(status_code=404, detail="通知不存在")
    n.is_read = True
    db.commit()
    return {"success": True, "message": "已标记为已读"}


@router.put("/notifications/read-all")
def mark_all_notifications_read(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """标记所有通知为已读"""
    db.query(Notification).filter(
        Notification.user_id == current_user.id, Notification.is_read == False
    ).update({"is_read": True}, synchronize_session=False)
    db.commit()
    return {"success": True, "message": "所有通知已标记为已读"}


@router.delete("/notifications/{notification_id}")
def delete_notification(
    notification_id: int,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """删除单条通知 — 仅能删除本人的通知"""
    n = db.query(Notification).filter(
        Notification.id == notification_id, Notification.user_id == current_user.id
    ).first()
    if not n:
        raise HTTPException(status_code=404, detail="通知不存在")
    db.delete(n)
    db.commit()
    return {"success": True, "message": "通知已删除"}


@router.delete("/notifications")
def clear_all_notifications(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """清空当前用户的所有通知"""
    count = db.query(Notification).filter(
        Notification.user_id == current_user.id
    ).delete(synchronize_session=False)
    db.commit()
    return {"success": True, "message": f"已清空 {count} 条通知"}
