"""服务配置（集中管理，避免硬编码散落各处）。"""
from __future__ import annotations

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """从环境变量 / .env 读取的运行时配置。"""

    model_config = SettingsConfigDict(
        env_prefix="OTP_",
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    host: str = "127.0.0.1"
    port: int = 8100

    # 批量取码时的最大并发连接数
    # Mailbox waits are network-bound and run in the rolling executor. OpenAI
    # bootstrap remains independently capped by the sensitive-request gate.
    max_concurrency: int = 12
    # 单账户 IMAP 操作超时（秒）
    imap_timeout: int = 30
    # mail.com 移动 API / HTTP 操作超时（秒）
    mailcom_timeout: int = 40
    # 等待新邮件（OTP）时的轮询间隔（秒）。
    # 实测：list_inbox 实时检测约 0.33s/次，1.5s 间隔可更快检出验证码且不致压垮 mail.com。
    poll_interval: float = 1.5
    # 连续未命中时的自适应退避参数。前几轮保持低延迟，随后逐步降低
    # 邮箱 API 请求频率，避免大量账号同时轮询时放大 mail.com 限流。
    poll_backoff_factor: float = 1.35
    poll_backoff_after: int = 3
    poll_max_interval: float = 6.0
    # 等待新邮件（OTP）的默认总超时（秒）
    wait_timeout: int = 90

    # 出网代理：用于 OpenAI、mail.com 移动 API 与 IMAP（支持 http/https/socks4/socks5）。
    # 示例：http://127.0.0.1:7890 或 socks5://user:pass@host:1080
    proxy: str = ""


_settings: Settings | None = None


def get_settings() -> Settings:
    """单例读取配置。"""
    global _settings
    if _settings is None:
        _settings = Settings()
    return _settings
