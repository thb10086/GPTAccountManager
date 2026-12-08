"""Email OTP 模块的请求/响应数据模型。"""
from __future__ import annotations

from typing import Optional

from pydantic import BaseModel, Field


class OtpAccount(BaseModel):
    """单个邮箱账户（支持自定义 IMAP 覆盖及微软 OAuth2 令牌）。"""

    email: str
    password: str = ""
    # 可选：覆盖自动解析的 IMAP 配置（自定义域名场景）
    imap_host: Optional[str] = None
    imap_port: Optional[int] = None
    use_ssl: Optional[bool] = None
    # 可选：邮箱 2FA/TOTP 密钥（GMX 等需要两步验证的邮箱登录）。
    totp_secret: Optional[str] = None
    # 可选：微软邮箱 OAuth2 凭据（email----password----client_id----refresh_token）。
    ms_client_id: Optional[str] = None
    ms_refresh_token: Optional[str] = None
    # 可选：本次请求使用的 HTTP/SOCKS 代理（mail.com 移动 API、微软 Graph 与 IMAP）。
    # 留空则回退 settings.proxy。
    proxy: Optional[str] = None


class EmailPreview(BaseModel):
    """邮件精简视图。"""

    sender: str = ""
    subject: str = ""
    date: str = ""
    body: str = ""


class OtpResult(BaseModel):
    """取码结果。"""

    email: str
    success: bool
    code: Optional[str] = None
    provider: str = ""
    email_preview: Optional[EmailPreview] = None
    links: list[str] = Field(default_factory=list)
    # 若微软邮箱在取码刷新时轮换了 refresh_token，透传给上层回写持久化
    ms_refresh_token: Optional[str] = None
    error: Optional[str] = None
    elapsed_ms: int = 0


class FetchLatestRequest(BaseModel):
    """获取最新一封邮件并尝试取码。"""

    account: OtpAccount
    extract_code: bool = True
    # 可选：按发件人/主题关键词过滤
    from_sender: Optional[str] = None
    subject_contains: Optional[str] = None


class WaitCodeRequest(BaseModel):
    """等待新到邮件（触发 OTP 后调用），轮询直到取到码或超时。"""

    account: OtpAccount
    from_sender: Optional[str] = None
    subject_contains: Optional[str] = None
    # 总超时（秒），留空使用服务默认
    timeout: Optional[int] = None
    # 轮询间隔（秒，支持小数），留空使用服务默认
    interval: Optional[float] = None
    # 仅接受调用之后新到达的邮件（基于起始邮件数量基线）
    since_now: bool = True


class BatchOtpRequest(BaseModel):
    """批量取码（并发）。"""

    accounts: list[OtpAccount]
    extract_code: bool = True
    from_sender: Optional[str] = None
    subject_contains: Optional[str] = None
    # 覆盖服务默认并发
    concurrency: Optional[int] = None


class BatchOtpResponse(BaseModel):
    """批量取码汇总。"""

    total: int
    succeeded: int
    failed: int
    elapsed_ms: int
    results: list[OtpResult]
