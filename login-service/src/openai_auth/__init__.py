"""OpenAI Auth0 登录模块。

职责：用邮箱+密码，通过 OpenAI 的 Auth0/NextAuth 流程换取 Web 会话凭证
（accessToken + __Secure-next-auth.session-token），必要时通过 email_otp
模块获取邮箱验证码完成挑战。

设计要点：
- 使用 curl_cffi 模拟 Chrome TLS/JA3 指纹，规避基础风控
- 多步流程拆分为独立方法，便于随 OpenAI 变更逐步调整
- OTP 通过依赖注入的回调获取，与 email_otp 解耦
"""
from .models import (
    LoginCredentials,
    LoginRequest,
    LoginResult,
    LoginStatus,
)
from .pkce import PkcePair, generate_pkce
from .service import OpenAiAuthService

__all__ = [
    "LoginCredentials",
    "LoginRequest",
    "LoginResult",
    "LoginStatus",
    "PkcePair",
    "generate_pkce",
    "OpenAiAuthService",
]
