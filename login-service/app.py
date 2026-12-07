"""Email OTP 服务 HTTP 入口（FastAPI）。

启动：
    uvicorn app:app --host 127.0.0.1 --port 8100
文档：
    http://127.0.0.1:8100/docs
"""
from __future__ import annotations

from contextlib import asynccontextmanager
import hmac
import os

from fastapi import FastAPI, HTTPException, Query, Request, status
from fastapi.responses import JSONResponse

from src.config import get_settings
from src.logging_setup import configure_logging

# 在导入/实例化业务模块前初始化日志，确保各模块的 getLogger 输出走统一 handler。
configure_logging()

from src.email_otp import (  # noqa: E402 - 必须在 configure_logging 之后
    BatchOtpRequest,
    BatchOtpResponse,
    EmailOtpService,
    FetchLatestRequest,
    OtpResult,
    WaitCodeRequest,
)
from src.email_otp.mailcom_token_cache import MailComTokenCache  # noqa: E402
from src.openai_auth import OpenAiAuthService  # noqa: E402
from src.network_diagnostics import NetworkDiagnosticRequest, check_login_network  # noqa: E402
from src.openai_auth.job_queue import (  # noqa: E402
    LoginJobManager,
    LoginJobNotFoundError,
)
from src.openai_auth.models import (  # noqa: E402
    BatchLoginRequest,
    BatchLoginResponse,
    LoginJobCancelResponse,
    LoginJobCreateRequest,
    LoginJobCreated,
    LoginJobReleaseResponse,
    LoginJobSnapshot,
    LoginRequest,
    LoginResult,
    OAuthRefreshRequest,
    OAuthTokenSet,
)

settings = get_settings()
# The managed desktop process supplies PostgreSQL coordinates before starting
# this service. Probe the shared cache at startup so a packaged psycopg/runtime
# problem fails fast instead of surfacing halfway through a large import.
_mailbox_cache = MailComTokenCache() if os.getenv("GPTAM_PG_PORT", "").strip() else None
service = EmailOtpService(settings)
auth_service = OpenAiAuthService(otp_service=service, settings=settings)
try:
    _job_ttl_seconds = max(30.0, float(os.getenv("GPT_LOGIN_JOB_TTL_SECONDS", "3600")))
except ValueError:
    _job_ttl_seconds = 3600.0
job_manager = LoginJobManager(
    auth_service=auth_service,
    default_concurrency=settings.max_concurrency,
    ttl_seconds=_job_ttl_seconds,
)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    try:
        yield
    finally:
        job_manager.close()


app = FastAPI(
    title="Login Service",
    version="0.3.0",
    description="自建登录服务：Email OTP 取码 + OpenAI Auth0 登录。",
    lifespan=lifespan,
)

_service_token = os.getenv("GPT_LOGIN_SERVICE_TOKEN", "").strip()


@app.middleware("http")
async def authenticate_managed_client(request: Request, call_next):
    """Keep the random loopback port private to the owning Electron process."""
    if _service_token:
        supplied = request.headers.get("authorization", "")
        expected = f"Bearer {_service_token}"
        if not hmac.compare_digest(supplied, expected):
            return JSONResponse(status_code=401, content={"detail": "Unauthorized"})
    return await call_next(request)


@app.get("/")
async def root() -> dict:
    return {
        "service": "login-service",
        "version": app.version,
        "modules": ["email-otp", "openai-auth"],
        "max_concurrency": settings.max_concurrency,
    }


@app.get("/health")
async def health() -> dict:
    return {"status": "ok"}


@app.post("/diagnostics/network")
def network_diagnostics(request: NetworkDiagnosticRequest) -> dict:
    # FastAPI runs this blocking probe in its worker pool, away from job polling.
    return check_login_network(request.proxy or settings.proxy or None)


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


@app.post("/auth/login", response_model=LoginResult)
async def auth_login(request: LoginRequest) -> LoginResult:
    """OpenAI Auth0 登录：邮箱+密码换取 accessToken 与会话，必要时自动取邮箱 OTP。"""
    return await auth_service.login(request)


@app.post("/auth/batch", response_model=BatchLoginResponse)
async def auth_batch(request: BatchLoginRequest) -> BatchLoginResponse:
    """批量并发登录。"""
    return await auth_service.login_batch(request)


@app.post(
    "/auth/jobs",
    response_model=LoginJobCreated,
    status_code=status.HTTP_202_ACCEPTED,
)
async def create_auth_job(request: LoginJobCreateRequest) -> LoginJobCreated:
    """Create a background batch and return without waiting for logins."""
    try:
        return job_manager.create(request)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/auth/jobs/{job_id}", response_model=LoginJobSnapshot)
async def get_auth_job(
    job_id: str,
    after_event_id: int = Query(default=0, ge=0),
    include_items: bool = Query(default=True),
) -> LoginJobSnapshot:
    """Return item summary and only events newer than the supplied cursor."""
    try:
        return job_manager.get(
            job_id, after_event_id=after_event_id, include_items=include_items
        )
    except LoginJobNotFoundError as exc:
        raise HTTPException(status_code=404, detail="Login job not found or expired") from exc


@app.post("/auth/jobs/{job_id}/cancel", response_model=LoginJobCancelResponse)
async def cancel_auth_job(job_id: str) -> LoginJobCancelResponse:
    """Cancel queued items immediately and running mailbox polling cooperatively."""
    try:
        return job_manager.cancel(job_id)
    except LoginJobNotFoundError as exc:
        raise HTTPException(status_code=404, detail="Login job not found or expired") from exc


@app.delete("/auth/jobs/{job_id}", response_model=LoginJobReleaseResponse)
async def release_auth_job(job_id: str) -> LoginJobReleaseResponse:
    """Release token-bearing results/events after persistence."""
    try:
        return job_manager.release(job_id)
    except LoginJobNotFoundError as exc:
        raise HTTPException(status_code=404, detail="Login job not found or expired") from exc



@app.post("/auth/oauth/refresh", response_model=OAuthTokenSet)
async def auth_oauth_refresh(request: OAuthRefreshRequest) -> OAuthTokenSet:
    """使用 OAuth Refresh Token 轮换整套 Codex OAuth 凭证。"""
    return await auth_service.refresh_oauth(request)


@app.post("/auth/tasks/{task_id}/cancel")
async def cancel_auth_task(task_id: str) -> dict:
    """Cancel active mailbox polling/login workers for one desktop import."""
    canceled = auth_service.cancel_task(task_id)
    canceled = job_manager.cancel_by_task_id(task_id) or canceled
    return {"task_id": task_id, "canceled": canceled}


def main() -> None:
    import uvicorn

    uvicorn.run(app, host=settings.host, port=settings.port)


if __name__ == "__main__":
    main()
