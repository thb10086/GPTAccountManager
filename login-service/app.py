"""Email OTP 服务 HTTP 入口（FastAPI）。

启动：
    uvicorn app:app --host 127.0.0.1 --port 8100
文档：
    http://127.0.0.1:8100/docs
"""
from __future__ import annotations

from fastapi import FastAPI

from src.config import get_settings
from src.email_otp import (
    BatchOtpRequest,
    BatchOtpResponse,
    EmailOtpService,
    FetchLatestRequest,
    OtpResult,
    WaitCodeRequest,
)

settings = get_settings()
service = EmailOtpService(settings)

app = FastAPI(
    title="Email OTP Service",
    version="0.1.0",
    description="通过 IMAP 拉取邮箱验证码（mail.com 优先，可插拔多提供商）。",
)


@app.get("/")
async def root() -> dict:
    return {
        "service": "email-otp",
        "version": app.version,
        "max_concurrency": settings.max_concurrency,
    }


@app.get("/health")
async def health() -> dict:
    return {"status": "ok"}


@app.post("/otp/latest", response_model=OtpResult)
async def otp_latest(request: FetchLatestRequest) -> OtpResult:
    """获取最新一封邮件并尝试取码。"""
    return await service.fetch_latest(request)


@app.post("/otp/wait", response_model=OtpResult)
async def otp_wait(request: WaitCodeRequest) -> OtpResult:
    """等待新到邮件（触发 OTP 后调用），轮询直到取到码或超时。"""
    return await service.wait_for_code(request)


@app.post("/otp/batch", response_model=BatchOtpResponse)
async def otp_batch(request: BatchOtpRequest) -> BatchOtpResponse:
    """批量并发取码。"""
    return await service.fetch_batch(request)


def main() -> None:
    import uvicorn

    uvicorn.run(app, host=settings.host, port=settings.port)


if __name__ == "__main__":
    main()
