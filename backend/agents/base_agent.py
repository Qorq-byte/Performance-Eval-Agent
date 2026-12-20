"""
BaseAgent - Agent基类
提供统一的Agent接口，支持多模型、长短期记忆管理
"""
from typing import Optional, List, Dict, Any
from abc import ABC
from hashlib import sha256
from langchain_core.language_models import BaseLanguageModel
from langchain_openai import ChatOpenAI
from langchain_anthropic import ChatAnthropic
from loguru import logger
import uuid
import time

from backend.config import settings
from backend.services import token_service
from backend.services.memory_service import MemoryService
from backend.database import SessionLocal
from backend.utils.llm_helper import get_model_credentials


def build_llm_for(model_name: str, temperature: float = 0.7, top_p: float = 0.9,
                  max_tokens: int = 8192, *, timeout: float = 120) -> BaseLanguageModel:
    """工作流、精修和降级链共用同一配置。重试只由工作流控制。"""
    credentials = get_model_credentials(model_name)
    return build_configured_llm(model_name, credentials, temperature, top_p, max_tokens, timeout)


def build_configured_llm(model_name, credentials, temperature, top_p, max_tokens, timeout,
                         *, openai_factory=ChatOpenAI):
    params = dict(model=credentials.get("model_id") or model_name, temperature=temperature,
                  top_p=top_p, max_tokens=max_tokens, timeout=timeout, max_retries=0,
                  api_key=credentials["api_key"], base_url=credentials["base_url"])
    if credentials.get("provider") == "anthropic":
        return ChatAnthropic(**params)
    return openai_factory(**params)


class BaseAgent(ABC):
    """
    Agent基类
    所有具体Agent都应继承此类
    """
    
    def __init__(
        self,
        session_id: Optional[str] = None,
        model_name: Optional[str] = None,
        temperature: Optional[float] = None,
        top_p: Optional[float] = None,
        max_tokens: Optional[int] = None,
        user_id: Optional[str] = None,
        *,
        defer_session: bool = False,
    ):
        """
        初始化Agent
        
        Args:
            session_id: 会话ID，如果不提供则自动生成
            model_name: 模型名称
            temperature: 温度参数
            top_p: Top-P参数
            max_tokens: 最大token数
            user_id: 用户ID（可选）
            defer_session: 新建对话首轮成功后再创建会话，与首次问答原子提交。
        """
        # 会话管理
        self.session_id = session_id or str(uuid.uuid4())
        self.user_id = user_id
        self._pending_session = defer_session
        
        # 模型配置
        self.model_name = model_name or settings.DEFAULT_MODEL
        self.temperature = temperature if temperature is not None else settings.TEMPERATURE
        self.top_p = top_p if top_p is not None else settings.TOP_P
        self.max_tokens = max_tokens or settings.MAX_TOKENS
        
        # 初始化LLM
        self._client_config = None
        self.switch_model(self.model_name)
        
        # 初始化数据库会话和记忆服务
        self.db_session = SessionLocal()
        self.memory_service = MemoryService(self.db_session)
        
        # 创建或获取会话
        try:
            if not self._pending_session:
                self._ensure_session()
        finally:
            # Session 可重复使用。等待模型或人工审批时先归还连接。
            self.db_session.close()
        
        logger.info(f"BaseAgent初始化完成: session_id={self.session_id}, model={self.model_name}")
    
    def _ensure_session(self):
        session = self.memory_service.get_session(self.session_id)
        if session:
            # 管理员代为续聊时仍以原会话所有者记账。
            self.user_id = session.user_id
        else:
            self.memory_service.create_session(session_id=self.session_id, user_id=self.user_id)

    def _chat_history(self):
        """每次读取独立使用数据库会话，进入模型调用前归还连接。"""
        with SessionLocal.begin() as db:
            memory = MemoryService(db)
            history = memory.get_conversation_history(self.session_id, limit=50)
            facts = memory.get_relevant_long_term_memories(self.session_id, limit=5, commit=False)
            context = "\n".join(f"- {fact.content}" for fact in facts)
            return history, f"相关背景信息:\n{context}" if context else None

    def _save_turn(self, message, reply, use_memory, usage):
        """成功的问答与供应商用量共用一次提交，失败时均不落库。"""
        charge = usage["total_tokens"] and str(self.user_id).isdecimal()
        if not self._pending_session and not use_memory and not charge:
            return
        with SessionLocal.begin() as db:
            memory = MemoryService(db)
            if self._pending_session:
                memory.create_session(self.session_id, self.user_id, commit=False)
            if use_memory:
                for role, text in (("user", message), ("assistant", reply)):
                    memory.add_short_term_memory(
                        self.session_id, role, text, self._estimate_tokens(text), commit=False,
                    )
            if charge:
                token_service.record_token_usage(
                    db, int(self.user_id), self.model_name, session_id=self.session_id,
                    **usage, commit=False,
                )
        self._pending_session = False

    @staticmethod
    def _reply_text(response) -> str:
        content = getattr(response, "content", "")
        if isinstance(content, list):
            content = "".join(
                part if isinstance(part, str) else part.get("text", "")
                for part in content
                if isinstance(part, str) or isinstance(part, dict) and part.get("type") == "text"
            )
        if not isinstance(content, str) or not content.strip():
            raise ValueError("模型未返回有效内容")
        return content

    def chat(self, message: str, use_memory: bool = True) -> Dict[str, Any]:
        """只向模型传递一次当前问题，成功后成对保存本轮问答。"""
        start = time.monotonic()
        code = "memory_error"
        try:
            history, context = self._chat_history() if use_memory and not self._pending_session else ([], None)
            messages = self._build_messages(message, history, context)
            code = "provider_error"
            response = self.llm.invoke(messages, config={"timeout": 120})
            reply = self._reply_text(response)
            usage = token_service.extract_token_usage_from_response(response)
            for key, value in usage.items():
                if type(value) is not int or value < 0:
                    usage[key] = 0
            if not usage["total_tokens"]:
                usage["total_tokens"] = usage["prompt_tokens"] + usage["completion_tokens"]
            code = "memory_error"
            self._save_turn(message, reply, use_memory, usage)
            return {
                "success": True,
                "session_id": self.session_id,
                "message": reply,
                "model": self.model_name,
                "response_time": time.monotonic() - start,
                "tokens_used": usage["total_tokens"] or self._estimate_tokens(message) + self._estimate_tokens(reply),
                "estimated": not usage["total_tokens"],
            }
        except Exception as exc:
            detail = "模型调用失败，请稍后重试" if code == "provider_error" else "会话读写失败，请稍后重试"
            logger.error("对话失败 {} ({})", code, type(exc).__name__)
            return {
                "success": False,
                "session_id": self.session_id,
                "code": code,
                "message": detail,
                "error": detail,
                "response_time": time.monotonic() - start,
                "tokens_used": 0,
            }

    def _build_messages(
        self,
        user_message: str,
        history: List[Dict[str, str]],
        system_prompt: Optional[str] = None
    ) -> List[Dict[str, str]]:
        """
        构建消息列表
        
        Args:
            user_message: 当前用户消息
            history: 对话历史
            system_prompt: 系统提示
            
        Returns:
            格式化的消息列表
        """
        messages = []
        
        # 添加系统提示
        if system_prompt:
            messages.append({
                "role": "system",
                "content": system_prompt
            })
        
        # 添加对话历史
        messages.extend(history)
        
        # 添加当前用户消息
        messages.append({
            "role": "user",
            "content": user_message
        })
        
        return messages
    
    def _estimate_tokens(self, text: str) -> int:
        """
        估算文本的token数量
        简单估算：中文约1.5字符/token，英文约4字符/token
        """
        if not text:
            return 0
        
        # 简化估算
        chinese_chars = sum(1 for c in text if '\u4e00' <= c <= '\u9fff')
        other_chars = len(text) - chinese_chars
        
        estimated_tokens = int(chinese_chars / 1.5 + other_chars / 4)
        return max(estimated_tokens, 1)
    
    def clear_memory(self, keep_long_term: bool = True):
        """
        清理记忆
        
        Args:
            keep_long_term: 是否保留长期记忆
        """
        with SessionLocal() as db:
            memory = MemoryService(db)
            if keep_long_term:
                memory.clear_old_short_term_memories(self.session_id, keep_latest=0)
            else:
                memory.close_session(self.session_id)

    def get_memory_stats(self) -> Dict:
        """读取统计后立即归还连接。"""
        with SessionLocal() as db:
            return MemoryService(db).get_memory_stats(self.session_id)

    def switch_model(
        self,
        model_name: str,
        temperature: Optional[float] = None,
        top_p: Optional[float] = None
    ):
        """
        切换模型
        
        Args:
            model_name: 新模型名称
            temperature: 新温度参数
            top_p: 新Top-P参数
        """
        # 仅在候选模型可用时切换，避免失败后旧客户端被错误标记为新模型。
        new_temperature = self.temperature if temperature is None else temperature
        new_top_p = self.top_p if top_p is None else top_p
        credentials = get_model_credentials(model_name)
        # 续聊时检查后台变更，停用或缺少凭据的模型不得回退到缓存客户端。
        signature = (
            model_name, new_temperature, new_top_p, self.max_tokens,
            credentials.get("provider"), credentials.get("model_id"), credentials["base_url"],
            sha256(credentials["api_key"].encode()).digest(),
        )
        if signature == self._client_config:
            return
        candidate = build_configured_llm(
            model_name, credentials, new_temperature, new_top_p, self.max_tokens, 120,
        )
        self.model_name = model_name
        self.temperature = new_temperature
        self.top_p = new_top_p
        self.llm = candidate
        self._client_config = signature
        logger.info("模型已切换到: {}", self.model_name)

    def close(self):
        """关闭Agent，释放资源"""
        if getattr(self, "db_session", None) is not None:
            self.db_session.close()
    
    def __del__(self):
        """析构函数"""
        self.close()
