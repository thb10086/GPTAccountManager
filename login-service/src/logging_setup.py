"""集中式日志配置（stdout + 轮转文件），供服务入口一次性初始化。

此前整个服务零日志，OTP 登录一旦失败只能看到被压平的“未能从邮箱获取验证码”，
无法区分「没发码 / 发了没匹配 / 匹配了没抽出码 / mail.com 连接失败」。
统一在此配置根 logger，各模块用 logging.getLogger(__name__) 输出关键节点。

环境变量：
- OTP_LOG_LEVEL：日志级别（默认 INFO；排障时设 DEBUG 可看每轮轮询细节）。
- OTP_LOG_DIR：日志文件目录（默认 <login-service>/data）。
"""
from __future__ import annotations

import logging
import os
import sys
from logging.handlers import RotatingFileHandler
from pathlib import Path

_LOG_FORMAT = "%(asctime)s %(levelname)s %(name)s: %(message)s"
_configured = False


def configure_logging() -> None:
    """初始化根 logger（幂等）。stdout 供 Electron 捕获，文件供事后排障。"""
    global _configured
    if _configured:
        return

    level_name = os.getenv("OTP_LOG_LEVEL", "INFO").upper()
    level = getattr(logging, level_name, logging.INFO)
    formatter = logging.Formatter(_LOG_FORMAT)

    root = logging.getLogger()
    root.setLevel(level)

    stream = logging.StreamHandler(sys.stdout)
    stream.setFormatter(formatter)
    root.addHandler(stream)

    default_dir = Path(__file__).resolve().parents[1] / "data"
    log_dir = Path(os.getenv("OTP_LOG_DIR", str(default_dir)))
    try:
        log_dir.mkdir(parents=True, exist_ok=True)
        file_handler = RotatingFileHandler(
            log_dir / "login-service.log",
            maxBytes=2_000_000,
            backupCount=3,
            encoding="utf-8",
        )
        file_handler.setFormatter(formatter)
        root.addHandler(file_handler)
    except Exception:  # noqa: BLE001 - 文件日志失败不应阻断服务
        root.warning("无法初始化文件日志（仅 stdout）", exc_info=True)

    # uvicorn 自带 handler，避免其日志被根 handler 重复输出
    logging.getLogger("uvicorn").propagate = False
    logging.getLogger("uvicorn.access").propagate = False

    _configured = True
