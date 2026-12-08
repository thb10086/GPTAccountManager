"""OpenAI Auth0 登录模块的数据模型。"""
from __future__ import annotations

from enum import Enum
from typing import Literal, Optional

from pydantic import BaseModel, Field

RegistrationStatus = Literal["newly_registered", "existing", "unregistered", "unknown"]


class LoginStatus(str, Enum):
    """登录结果状态（覆盖主要失败分支，便于上层区分处理）。"""

    SUCCESS = "success"
    INVALID_CREDENTIALS = "invalid_credentials"
    OTP_REQUIRED = "otp_required"  # 需要邮箱验证码但未提供取码能力
    OTP_FAILED = "otp_failed"  # 取到/提交验证码失败
    RATE_LIMITED = "rate_limited"
    CAPTCHA_REQUIRED = "captcha_required"  # 触发 Arkose/FunCaptcha
    CLOUDFLARE_BLOCKED = "cloudflare_blocked"  # auth 域名被 CF 挑战拦截
    CANCELED = "canceled"
    ERROR = "error"


class LoginRequest(BaseModel):
    """单账户登录/自动注册请求。"""

    email: str
    # OpenAI 账号密码（passwordless 或纯微软 RT 导入时可为空）
    password: str = ""
    # 邮箱/IMAP 密码（用于取 OTP）；留空则复用 password
    email_password: Optional[str] = None
    # 邮箱 2FA/TOTP 密钥（GMX 等需要两步验证的邮箱）
    totp_secret: Optional[str] = None
    # 微软邮箱 OAuth2 凭据（email----password----client_id----refresh_token）
    ms_client_id: Optional[str] = None
    ms_refresh_token: Optional[str] = None
    # 若该邮箱尚未注册 ChatGPT/OpenAI 账号，自动走完注册流程
    auto_register: bool = True
    # 邮箱 IMAP 覆盖（自定义域名场景）
    imap_host: Optional[str] = None
    imap_port: Optional[int] = None
    imap_use_ssl: Optional[bool] = None
    # 出网代理（http/https/socks4/socks5，可带 user:password@），留空直连
    proxy: Optional[str] = None
    # Desktop import task identifier, used for end-to-end cancellation.
    task_id: Optional[str] = None
    # Web 登录完成后继续走 Codex OAuth + PKCE，取得可轮换的 OAuth 凭证。
    include_oauth: bool = False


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
    # Codex OAuth 凭证与 Web Session 是两套登录态，不能混用。
    oauth_access_token: str = ""
    oauth_refresh_token: str = ""
    oauth_id_token: str = ""
    oauth_expires_at: str = ""
    oauth_error: str = ""
    # 微软邮箱刷新令牌轮换后的新值（有值时由桌面端回写持久化）
    ms_refresh_token: str = ""
    # 未注册账号自动注册时设置的 GPT 密码（有值时回写账户库）
    registered_password: str = ""
    # 本次导入是否触发并完成了新账号注册
    newly_registered: bool = False
    # 明确区分新注册 / 已有 GPT 账号 / 未完成注册 / 未知
    registration_status: RegistrationStatus = "unknown"


class OAuthRefreshRequest(BaseModel):
    refresh_token: str
    proxy: Optional[str] = None


class OAuthTokenSet(BaseModel):
    access_token: str
    refresh_token: str
    id_token: str = ""
    expires_at: str = ""


class LoginResult(BaseModel):
    """登录结果。"""

    email: str
    status: LoginStatus
    success: bool
    credentials: Optional[LoginCredentials] = None
    # 若发生 OTP，记录取到的验证码（便于排查）
    otp_code: Optional[str] = None
    # 账号注册态（即使中途失败也可回传已探测到的状态，避免丢失生命周期上下文）
    registration_status: RegistrationStatus = "unknown"
    # 失败时停留在哪一个协议阶段（connecting_mailbox/sending_otp/waiting_otp/completing_profile 等）
    failed_stage: str = ""
    # 即使登录/注册中途失败，也要把微软轮换后的 RT 或已创建的 GPT 密码回传落库
    ms_refresh_token: str = ""
    registered_password: str = ""
    error: Optional[str] = None
    elapsed_ms: int = 0


class BatchLoginRequest(BaseModel):
    """批量登录请求。"""

    accounts: list[LoginRequest]
    concurrency: Optional[int] = None
    mailbox_concurrency: Optional[int] = Field(default=None, ge=1)
    openai_concurrency: Optional[int] = Field(default=None, ge=1, le=12)
    task_id: Optional[str] = None


class BatchLoginResponse(BaseModel):
    """批量登录汇总。"""

    total: int
    succeeded: int
    failed: int
    elapsed_ms: int
    results: list[LoginResult] = Field(default_factory=list)


class LoginJobStatus(str, Enum):
    """Lifecycle status of a background login job."""

    QUEUED = "queued"
    RUNNING = "running"
    CANCELING = "canceling"
    COMPLETED = "completed"
    CANCELED = "canceled"


class LoginJobItemStatus(str, Enum):
    """Execution status of one account within a job."""

    QUEUED = "queued"
    RUNNING = "running"
    SUCCEEDED = "succeeded"
    FAILED = "failed"
    CANCELED = "canceled"


class LoginJobCreateRequest(BaseModel):
    """Create an incrementally pollable batch login job."""

    accounts: list[LoginRequest] = Field(min_length=1, max_length=10_000)
    # Legacy compatibility alias for mailbox_concurrency.
    concurrency: Optional[int] = Field(default=None, ge=1)
    mailbox_concurrency: Optional[int] = Field(default=None, ge=1)
    openai_concurrency: Optional[int] = Field(default=None, ge=1, le=12)
    task_id: Optional[str] = None


class LoginJobCreated(BaseModel):
    job_id: str
    task_id: str
    status: LoginJobStatus
    total: int
    concurrency: int
    mailbox_concurrency: int
    openai_concurrency: int
    created_at: str


class LoginJobItem(BaseModel):
    index: int
    email: str
    status: LoginJobItemStatus
    stage: str
    stage_detail: str = ""
    elapsed_ms: int = 0
    stage_elapsed_ms: int = 0
    stage_timings_ms: dict[str, int] = Field(default_factory=dict)
    queued_at: str
    started_at: Optional[str] = None
    completed_at: Optional[str] = None
    result: Optional[LoginResult] = None


class LoginJobEvent(BaseModel):
    """Incremental event fetched using the after_event_id cursor."""

    id: int
    type: str
    timestamp: str
    index: Optional[int] = None
    email: Optional[str] = None
    status: Optional[LoginJobItemStatus] = None
    stage: Optional[str] = None
    detail: str = ""
    elapsed_ms: int = 0
    result: Optional[LoginResult] = None


class LoginJobSnapshot(BaseModel):
    job_id: str
    task_id: str
    status: LoginJobStatus
    total: int
    queued: int
    running: int
    succeeded: int
    failed: int
    canceled: int
    # British spelling is kept too because earlier renderer prototypes used it.
    cancelled: int
    completed: int
    complete: bool
    progress: float
    concurrency: int
    mailbox_concurrency: int
    openai_concurrency: int
    elapsed_ms: int
    created_at: str
    started_at: Optional[str] = None
    completed_at: Optional[str] = None
    last_event_id: int = 0
    next_event_id: int = 0
    items: list[LoginJobItem] = Field(default_factory=list)
    events: list[LoginJobEvent] = Field(default_factory=list)


class LoginJobCancelResponse(BaseModel):
    job_id: str
    status: LoginJobStatus
    canceled: bool


class LoginJobReleaseResponse(BaseModel):
    job_id: str
    released: bool
