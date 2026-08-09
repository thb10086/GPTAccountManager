"""Email OTP 异步服务层。

- 通过 asyncio + 线程池并发调度同步 IMAP 客户端，实现高并发。
- 提供：单账户取最新码、等待新邮件取码、批量并发取码。

success 语义：
- extract_code=True 时，success 表示"成功取到验证码"；
- extract_code=False 时，success 表示"成功取到邮件"。
"""
from __future__ import annotations

import asyncio
import time
from typing import Optional

from ..config import Settings, get_settings
from .code_extractor import extract_links, extract_verification_code
from .imap_client import FetchedEmail, ImapEmailClient, ImapError
from .models import (
    BatchOtpRequest,
    BatchOtpResponse,
    EmailPreview,
    FetchLatestRequest,
    OtpAccount,
    OtpResult,
    WaitCodeRequest,
)
from .providers import resolve_provider


class EmailOtpService:
    """Email OTP 核心服务。"""

    def __init__(self, settings: Optional[Settings] = None) -> None:
        self.settings = settings or get_settings()

    # ── 单账户：取最新邮件并尝试取码 ─────────────────────────
    async def fetch_latest(self, request: FetchLatestRequest) -> OtpResult:
        return await asyncio.to_thread(self._fetch_latest_sync, request)

    def _fetch_latest_sync(self, request: FetchLatestRequest) -> OtpResult:
        account = request.account
        start = time.monotonic()
        try:
            config = resolve_provider(
                account.email,
                imap_host=account.imap_host,
                imap_port=account.imap_port,
                use_ssl=account.use_ssl,
            )
            with ImapEmailClient(
                account.email, account.password, config, self.settings.imap_timeout
            ) as client:
                mail = client.fetch_latest(request.from_sender, request.subject_contains)
            return self._build_result(
                account.email, config.provider.value, mail, request.extract_code, start
            )
        except ImapError as exc:
            return self._error_result(account.email, str(exc), start)
        except Exception as exc:  # noqa: BLE001 - 归一化异常为失败结果
            return self._error_result(account.email, f"取码异常：{exc}", start)

    # ── 单账户：等待新到邮件（触发 OTP 后调用）──────────────
    async def wait_for_code(self, request: WaitCodeRequest) -> OtpResult:
        return await asyncio.to_thread(self._wait_for_code_sync, request)

    def wait_for_code_blocking(self, request: WaitCodeRequest) -> OtpResult:
        """同步阻塞版等待取码。

        供已在独立线程中运行的调用方复用（如登录流程的 OTP 回调），
        避免重复实现轮询逻辑。
        """
        return self._wait_for_code_sync(request)

    def _wait_for_code_sync(self, request: WaitCodeRequest) -> OtpResult:
        account = request.account
        timeout = request.timeout or self.settings.wait_timeout
        interval = request.interval or self.settings.poll_interval
        start = time.monotonic()
        try:
            config = resolve_provider(
                account.email,
                imap_host=account.imap_host,
                imap_port=account.imap_port,
                use_ssl=account.use_ssl,
            )
            with ImapEmailClient(
                account.email, account.password, config, self.settings.imap_timeout
            ) as client:
                baseline = client.count_messages() if request.since_now else -1
                deadline = start + timeout
                while time.monotonic() < deadline:
                    current = client.count_messages()
                    has_new = (not request.since_now) or current > baseline
                    if has_new:
                        mail = client.fetch_latest(
                            request.from_sender, request.subject_contains
                        )
                        code = (
                            extract_verification_code(mail.body, mail.subject)
                            if mail
                            else None
                        )
                        if code:
                            return self._success_result(
                                account.email, config.provider.value, mail, code, start
                            )
                    time.sleep(interval)
            return self._error_result(
                account.email, f"等待 OTP 超时（{timeout}s）", start
            )
        except ImapError as exc:
            return self._error_result(account.email, str(exc), start)
        except Exception as exc:  # noqa: BLE001
            return self._error_result(account.email, f"等待 OTP 异常：{exc}", start)

    # ── 批量：并发取码 ───────────────────────────────────────
    async def fetch_batch(self, request: BatchOtpRequest) -> BatchOtpResponse:
        start = time.monotonic()
        concurrency = max(1, request.concurrency or self.settings.max_concurrency)
        semaphore = asyncio.Semaphore(concurrency)

        async def worker(account: OtpAccount) -> OtpResult:
            async with semaphore:
                return await self.fetch_latest(
                    FetchLatestRequest(
                        account=account,
                        extract_code=request.extract_code,
                        from_sender=request.from_sender,
                        subject_contains=request.subject_contains,
                    )
                )

        results = await asyncio.gather(*(worker(a) for a in request.accounts))
        succeeded = sum(1 for r in results if r.success)
        return BatchOtpResponse(
            total=len(results),
            succeeded=succeeded,
            failed=len(results) - succeeded,
            elapsed_ms=self._elapsed_ms(start),
            results=list(results),
        )

    # ── 结果构造辅助 ─────────────────────────────────────────
    def _build_result(
        self,
        email: str,
        provider: str,
        mail: Optional[FetchedEmail],
        extract_code: bool,
        start: float,
    ) -> OtpResult:
        if mail is None:
            return OtpResult(
                email=email,
                success=False,
                provider=provider,
                error="收件箱为空或无匹配邮件",
                elapsed_ms=self._elapsed_ms(start),
            )
        code = extract_verification_code(mail.body, mail.subject) if extract_code else None
        success = (code is not None) if extract_code else True
        return OtpResult(
            email=email,
            success=success,
            code=code,
            provider=provider,
            email_preview=self._preview(mail),
            links=extract_links(mail.body),
            error=None if success else "已取到邮件但未识别到验证码",
            elapsed_ms=self._elapsed_ms(start),
        )

    def _success_result(
        self,
        email: str,
        provider: str,
        mail: Optional[FetchedEmail],
        code: str,
        start: float,
    ) -> OtpResult:
        return OtpResult(
            email=email,
            success=True,
            code=code,
            provider=provider,
            email_preview=self._preview(mail) if mail else None,
            links=extract_links(mail.body) if mail else [],
            elapsed_ms=self._elapsed_ms(start),
        )

    def _error_result(self, email: str, error: str, start: float) -> OtpResult:
        return OtpResult(
            email=email,
            success=False,
            error=error,
            elapsed_ms=self._elapsed_ms(start),
        )

    @staticmethod
    def _preview(mail: FetchedEmail) -> EmailPreview:
        return EmailPreview(
            sender=mail.sender,
            subject=mail.subject,
            date=mail.date,
            body=mail.body[:2000],
        )

    @staticmethod
    def _elapsed_ms(start: float) -> int:
        return int((time.monotonic() - start) * 1000)
