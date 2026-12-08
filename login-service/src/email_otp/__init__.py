"""Email OTP 模块。

职责：通过 IMAP 协议登录邮箱、拉取最新/新到邮件，并提取验证码（OTP）。
设计要点：
- 可插拔邮箱提供商（mail.com 优先，内置 outlook/gmail 等，支持自定义与自动探测）
- 高并发（asyncio + 线程池 + 信号量），批量取码
- 纯函数化的验证码提取逻辑，便于单元测试
"""
from .providers import (
    EmailProvider,
    ProviderConfig,
    resolve_provider,
    register_provider,
)
from .code_extractor import extract_verification_code, extract_links
from .models import (
    OtpAccount,
    OtpResult,
    FetchLatestRequest,
    WaitCodeRequest,
    BatchOtpRequest,
    BatchOtpResponse,
)
from .microsoft_client import MicrosoftOAuthEmailClient
from .service import EmailOtpService

__all__ = [
    "EmailProvider",
    "ProviderConfig",
    "resolve_provider",
    "register_provider",
    "extract_verification_code",
    "extract_links",
    "OtpAccount",
    "OtpResult",
    "FetchLatestRequest",
    "WaitCodeRequest",
    "BatchOtpRequest",
    "BatchOtpResponse",
    "MicrosoftOAuthEmailClient",
    "EmailOtpService",
]
