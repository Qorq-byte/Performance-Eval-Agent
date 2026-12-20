"""
配置管理模块
加载环境变量并提供统一的配置访问接口
"""
from pathlib import Path
from typing import List
from urllib.parse import quote

from dotenv import load_dotenv
from pydantic import Field, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

from backend.utils.llm_helper import key_present

# 只读取项目根目录配置。明确提供的进程环境变量优先，避免随工作目录切换配置。
load_dotenv(Path(__file__).resolve().parents[1] / ".env", encoding="utf-8-sig", override=False)


class Settings(BaseSettings):
    """应用配置类"""
    model_config = SettingsConfigDict(case_sensitive=True, hide_input_in_errors=True)
    
    # Application Settings
    APP_NAME: str = "Performance Eval Agent"
    APP_VERSION: str = "1.0.0"
    DEBUG: bool = False
    HOST: str = "0.0.0.0"
    PORT: int = Field(default=8000, ge=1, le=65535)
    
    # LLM API Configuration
    OPENAI_API_KEY: str = ""
    ANTHROPIC_API_KEY: str = ""
    DASHSCOPE_API_KEY: str = ""
    DEEPSEEK_API_KEY: str = ""
    
    # LLM API Base URLs
    DEEPSEEK_BASE_URL: str = "https://api.deepseek.com/v1"
    DASHSCOPE_BASE_URL: str = "https://dashscope.aliyuncs.com/compatible-mode/v1"
    OPENAI_BASE_URL: str = "https://api.openai.com/v1"
    ANTHROPIC_BASE_URL: str = "https://api.anthropic.com"
    
    # ─── 自定义模型列表（逗号分隔） ───
    QWEN_MODELS: str = "qwen3-max"
    DEEPSEEK_MODELS: str = ""
    OPENAI_MODELS: str = ""
    ANTHROPIC_MODELS: str = ""

    # LangSmith Configuration
    LANGCHAIN_TRACING_V2: bool = False
    LANGCHAIN_API_KEY: str = ""
    LANGCHAIN_PROJECT: str = "performance-eval-agent"
    LANGCHAIN_ENDPOINT: str = "https://api.smith.langchain.com"
    
    # Database Configuration
    MYSQL_HOST: str = "localhost"
    MYSQL_PORT: int = Field(default=3306, ge=1, le=65535)
    MYSQL_USER: str = "root"
    MYSQL_PASSWORD: str = ""
    MYSQL_DATABASE: str = "ai_grade_db"
    CHROMA_DB_PATH: str = "./backend/data/chroma_db"
    REDIS_URL: str = "redis://localhost:6379/0"
    
    @property
    def DATABASE_URL(self) -> str:
        """获取MySQL数据库连接URL"""
        encoded_user = quote(self.MYSQL_USER, safe="")
        encoded_password = quote(self.MYSQL_PASSWORD, safe="")
        return (
            f"mysql+pymysql://{encoded_user}:{encoded_password}"
            f"@{self.MYSQL_HOST}:{self.MYSQL_PORT}/{self.MYSQL_DATABASE}"
        )
    
    # JWT Configuration
    JWT_SECRET_KEY: str = ""
    ACCESS_TOKEN_EXPIRE_MINUTES: int = 60 * 24  # 24小时
    REFRESH_TOKEN_EXPIRE_DAYS: int = 30

    # 数据库内密钥加密（批次 24）
    # 一个口令即可（不必是 Fernet 格式，内部会做 SHA256 派生）；
    # 留空则 model_configs.api_key 以明文落库，并在启动日志里告警。
    SECRET_ENCRYPTION_KEY: str = ""

    # CORS Configuration
    ALLOWED_ORIGINS: str = "http://localhost:3000,http://localhost:5173,http://localhost:8000"
    
    # Model Parameters
    DEFAULT_MODEL: str = "deepseek-chat"  # 与 .env.example / README 保持一致
    TEMPERATURE: float = 0.7
    TOP_P: float = 0.9
    MAX_TOKENS: int = 4000
    
    # ─── 连接池配置 ───
    DB_POOL_SIZE: int = Field(default=10, ge=1)
    DB_POOL_RECYCLE: int = Field(default=3600, ge=-1)

    @field_validator("JWT_SECRET_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY",
                     "DASHSCOPE_API_KEY", "DEEPSEEK_API_KEY", "LANGCHAIN_API_KEY")
    @classmethod
    def _drop_placeholder(cls, value: str) -> str:
        return value if key_present(value) else ""
    
    def get_allowed_origins(self) -> List[str]:
        """获取CORS允许的源列表"""
        return [origin.strip() for origin in self.ALLOWED_ORIGINS.split(",") if origin.strip()]

    def startup_errors(self) -> list[str]:
        """缺少认证密钥或数据库凭据时，阻止初始化业务表和管理员。"""
        issues = []
        for name in ("MYSQL_HOST", "MYSQL_USER", "MYSQL_DATABASE", "MYSQL_PASSWORD", "JWT_SECRET_KEY"):
            if not key_present(getattr(self, name)):
                issues.append(f"{name} 未配置或仍为示例值")
        return issues

    def validate_required_settings(self) -> list[str]:
        """校验生产环境必需的配置项，返回缺失项的列表"""
        issues = self.startup_errors()
        if not any(map(key_present, (self.DASHSCOPE_API_KEY, self.OPENAI_API_KEY,
                                     self.DEEPSEEK_API_KEY, self.ANTHROPIC_API_KEY))):
            issues.append("环境变量中未配置 LLM API Key，请确认已在管理后台配置可用模型")
        if not key_present(self.SECRET_ENCRYPTION_KEY):
            issues.append(
                "SECRET_ENCRYPTION_KEY 未配置（管理后台的 API Key 将以明文存库；"
                "生成方式：python -m backend.services.secret_box）"
            )
        return issues


# 创建全局配置实例
settings = Settings()
