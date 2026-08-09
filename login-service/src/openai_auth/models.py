"""OpenAI Auth0 登录模块的数据模型。"""
from __future__ import annotations

from enum import Enum
from typing import Optional

from pydantic import BaseModel, Field


class LoginStatus(str, Enum):
    """登录结果状态（覆盖主要失败分支，便于上层区分处理）。"""

    SUCCESS = "success"
    INVALID_CREDENTIALS = "invalid_credentials"
    OTP_REQUIRED = "otp_required"  # 需要邮箱验证码但未提供取码能力
    OTP_FAILED = "otp_failed"  # 取到/提交验证码失败
    RATE_LIMITED = "rate_limited"
    CAPTCHA_REQUIRED = "captcha_required"  # 触发 Arkose/FunCaptcha
    CLOUDFLARE_BLOCKED = "cloudflare_blocked"  # auth 域名被 CF 挑战拦截
    ERROR = "error"


class LoginRequest(BaseModel):
    """单账户登录请求。"""

    email: str
    # OpenAI 账号密码
    password: str
    # 邮箱/IMAP 密码（用于取 OTP）；留空则复用 password
    email_password: Optional[str] = None
    # 邮箱 IMAP 覆盖（自定义域名场景）
    imap_host: Optional[str] = None
    imap_port: Optional[int] = None
    imap_use_ssl: Optional[bool] = None
    # 出网代理（形如 http://host:port），留空直连
    proxy: Optional[str] = None


class LoginCredentials(BaseModel):
    """登录成功后取得的 Web 会话凭证。"""

    email: str
    access_token: str
    # NextAuth 会话 Cookie（即 refreshCookie）
    session_token: str = ""
    expires: str = ""
    account_id: str = ""
    user_id: str = ""
    plan_type: str = "free"


class LoginResult(BaseModel):
    """登录结果。"""

    email: str
    status: LoginStatus
    success: bool
    credentials: Optional[LoginCredentials] = None
    # 若发生 OTP，记录取到的验证码（便于排查）
    otp_code: Optional[str] = None
    error: Optional[str] = None
    elapsed_ms: int = 0


class BatchLoginRequest(BaseModel):
    """批量登录请求。"""

    accounts: list[LoginRequest]
    concurrency: Optional[int] = None


class BatchLoginResponse(BaseModel):
    """批量登录汇总。"""

    total: int
    succeeded: int
    failed: int
    elapsed_ms: int
    results: list[LoginResult] = Field(default_factory=list)
