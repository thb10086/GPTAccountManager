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

    # 批量取码时的最大并发 IMAP 连接数
    max_concurrency: int = 20
    # 单账户 IMAP 操作超时（秒）
    imap_timeout: int = 30
    # 等待新邮件（OTP）时的轮询间隔（秒）
    poll_interval: int = 3
    # 等待新邮件（OTP）的默认总超时（秒）
    wait_timeout: int = 90

    # 预留：IMAP 代理（当前 imaplib 不直接支持，占位以便后续扩展）
    proxy: str = ""


_settings: Settings | None = None


def get_settings() -> Settings:
    """单例读取配置。"""
    global _settings
    if _settings is None:
        _settings = Settings()
    return _settings
