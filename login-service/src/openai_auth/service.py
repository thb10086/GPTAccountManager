"""OpenAI Auth0 登录服务编排。

- 同步流程放入线程池并发（asyncio.to_thread）。
- OTP 通过注入回调复用 email_otp 的阻塞取码逻辑，二者解耦。
- 提供单账户与批量并发登录，结果状态归一化。
"""
from __future__ import annotations

import asyncio
import time
from typing import Optional

from ..config import Settings, get_settings
from ..email_otp import EmailOtpService, OtpAccount, WaitCodeRequest
from .auth0_flow import Auth0LoginFlow, OtpProvider
from .auth_client import AuthHttpClient
from .constants import OTP_SENDER_HINT
from .models import (
    BatchLoginRequest,
    BatchLoginResponse,
    LoginRequest,
    LoginResult,
    LoginStatus,
)


class OpenAiAuthService:
    """OpenAI 登录核心服务。"""

    def __init__(
        self,
        otp_service: Optional[EmailOtpService] = None,
        settings: Optional[Settings] = None,
    ) -> None:
        self.settings = settings or get_settings()
        # 默认接入 email_otp，用于登录触发邮箱验证码时自动取码
        self.otp_service = otp_service or EmailOtpService(self.settings)

    # ── 单账户登录 ───────────────────────────────────────────
    async def login(self, request: LoginRequest) -> LoginResult:
        return await asyncio.to_thread(self._login_sync, request)

    def _login_sync(self, request: LoginRequest) -> LoginResult:
        start = time.monotonic()
        try:
            with AuthHttpClient(proxy=request.proxy, timeout=self.settings.imap_timeout) as client:
                flow = Auth0LoginFlow(
                    client=client,
                    email=request.email,
                    password=request.password,
                    otp_provider=self._make_otp_provider(request),
                )
                outcome = flow.login()
            return LoginResult(
                email=request.email,
                status=outcome.status,
                success=outcome.status == LoginStatus.SUCCESS,
                credentials=outcome.credentials,
                otp_code=outcome.otp_code,
                error=outcome.error,
                elapsed_ms=self._elapsed_ms(start),
            )
        except Exception as exc:  # noqa: BLE001 - 归一化异常为失败结果
            return LoginResult(
                email=request.email,
                status=LoginStatus.ERROR,
                success=False,
                error=f"登录异常：{exc}",
                elapsed_ms=self._elapsed_ms(start),
            )

    # ── 批量登录 ─────────────────────────────────────────────
    async def login_batch(self, request: BatchLoginRequest) -> BatchLoginResponse:
        start = time.monotonic()
        concurrency = max(1, request.concurrency or self.settings.max_concurrency)
        semaphore = asyncio.Semaphore(concurrency)

        async def worker(item: LoginRequest) -> LoginResult:
            async with semaphore:
                return await self.login(item)

        results = await asyncio.gather(*(worker(a) for a in request.accounts))
        succeeded = sum(1 for r in results if r.success)
        return BatchLoginResponse(
            total=len(results),
            succeeded=succeeded,
            failed=len(results) - succeeded,
            elapsed_ms=self._elapsed_ms(start),
            results=list(results),
        )

    # ── OTP 回调（复用 email_otp 阻塞取码）──────────────────
    def _make_otp_provider(self, request: LoginRequest) -> Optional[OtpProvider]:
        if self.otp_service is None:
            return None

        def provider() -> Optional[str]:
            mailbox_password = request.email_password or request.password
            account = OtpAccount(
                email=request.email,
                password=mailbox_password,
                imap_host=request.imap_host,
                imap_port=request.imap_port,
                use_ssl=request.imap_use_ssl,
            )
            result = self.otp_service.wait_for_code_blocking(
                WaitCodeRequest(
                    account=account,
                    from_sender=OTP_SENDER_HINT,
                    # v1：接受最新的 OpenAI 验证码；生产可改为提交密码前先取基线
                    since_now=False,
                    timeout=self.settings.wait_timeout,
                    interval=self.settings.poll_interval,
                )
            )
            return result.code

        return provider

    @staticmethod
    def _elapsed_ms(start: float) -> int:
        return int((time.monotonic() - start) * 1000)
