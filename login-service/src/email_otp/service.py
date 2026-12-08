"""Email OTP 异步服务层。

- 通过 asyncio + 线程池并发调度同步 IMAP 客户端，实现高并发。
- 提供：单账户取最新码、等待新邮件取码、批量并发取码。

success 语义：
- extract_code=True 时，success 表示"成功取到验证码"；
- extract_code=False 时，success 表示"成功取到邮件"。
"""
from __future__ import annotations

import asyncio
import logging
import time
from typing import Callable, Optional

from ..config import Settings, get_settings
from .code_extractor import extract_links, extract_verification_code
from .imap_client import FetchedEmail, ImapEmailClient, ImapError
from .mailcom_client import MailComApiClient
from .mailcom_token_cache import MailComTokenCache
from .microsoft_client import MicrosoftOAuthEmailClient
from .models import (
    BatchOtpRequest,
    BatchOtpResponse,
    EmailPreview,
    FetchLatestRequest,
    OtpAccount,
    OtpResult,
    WaitCodeRequest,
)
from .providers import ProviderConfig, resolve_provider

logger = logging.getLogger(__name__)

# 轮询中每隔多少轮做一次 deep 搜索（覆盖 SPAM）。其余轮次仅查实时收件箱（轻量）。
# 默认 5：在 1.5s 间隔下约每 7.5s 兜底一次 SPAM，兼顾及时性与 mail.com 负载。
_DEEP_EVERY = 5


class EmailOtpService:
    """Email OTP 核心服务。"""

    def __init__(self, settings: Optional[Settings] = None) -> None:
        self.settings = settings or get_settings()
        self._ms_token_cache = MailComTokenCache()

    def _poll_delay(self, base_interval: float, poll: int) -> float:
        """Return an adaptive delay for the next OTP poll.

        OTP delivery is usually fast, so the first few checks remain at the
        configured interval.  When a message has not arrived yet, exponential
        backoff reduces needless mailbox requests while retaining a bounded
        upper delay.  ``poll`` is one-based (the number of the just-completed
        poll), which keeps the first sleep deterministic for callers/tests.
        """
        base = max(0.2, float(base_interval))
        after = max(0, int(self.settings.poll_backoff_after))
        factor = max(1.0, float(self.settings.poll_backoff_factor))
        maximum = max(base, float(self.settings.poll_max_interval))
        if poll <= after or factor <= 1.0:
            return min(base, maximum)
        exponent = min(poll - after, 12)
        return min(maximum, base * (factor ** exponent))

    @staticmethod
    def _sleep_with_cancel(
        delay: float,
        should_cancel: Optional[Callable[[], bool]],
    ) -> bool:
        """Sleep in short slices so a cancelled import is released promptly.

        Returns ``True`` when cancellation was observed.  This avoids making
        a user wait through a full backoff interval after pressing Cancel.
        """
        remaining = max(0.0, float(delay))
        while remaining > 0:
            if should_cancel and should_cancel():
                return True
            slice_seconds = min(0.25, remaining)
            time.sleep(slice_seconds)
            remaining -= slice_seconds
        return bool(should_cancel and should_cancel())

    def _make_client(self, account: OtpAccount, config: ProviderConfig):
        """按提供商与凭据选择读信客户端：

        1. 带微软 OAuth2 凭据（ms_client_id + ms_refresh_token）→ MicrosoftOAuthEmailClient；
        2. mail.com / GMX → 移动 API；
        3. 其余 → 标准 IMAP。

        代理优先级：本次请求的 account.proxy > 服务端 settings.proxy > 直连。
        """
        proxy = account.proxy or self.settings.proxy or None
        if account.ms_client_id and account.ms_refresh_token:
            return MicrosoftOAuthEmailClient(
                account.email,
                account.ms_client_id,
                account.ms_refresh_token,
                config,
                timeout=self.settings.mailcom_timeout,
                proxy=proxy,
                token_cache=self._ms_token_cache,
            )
        if config.use_mobile_api:
            return MailComApiClient(
                account.email,
                account.password,
                config,
                timeout=self.settings.mailcom_timeout,
                proxy=proxy,
                totp_secret=account.totp_secret or None,
            )
        return ImapEmailClient(
            account.email,
            account.password,
            config,
            self.settings.imap_timeout,
            proxy=proxy,
        )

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
            with self._make_client(account, config) as client:
                mail = client.fetch_latest(request.from_sender, request.subject_contains)
                rotated_rt = getattr(client, "rotated_refresh_token", None)
            provider_name = "outlook" if (account.ms_client_id and account.ms_refresh_token) else config.provider.value
            return self._build_result(
                account.email, provider_name, mail, request.extract_code, start,
                ms_refresh_token=rotated_rt,
            )
        except ImapError as exc:
            return self._error_result(account.email, str(exc), start)
        except Exception as exc:  # noqa: BLE001 - 归一化异常为失败结果
            return self._error_result(account.email, f"取码异常：{exc}", start)

    # ── 单账户：等待新到邮件（触发 OTP 后调用）──────────────
    async def wait_for_code(self, request: WaitCodeRequest) -> OtpResult:
        return await asyncio.to_thread(self._wait_for_code_sync, request)

    def wait_for_code_blocking(
        self,
        request: WaitCodeRequest,
        trigger: Optional[Callable[[], None]] = None,
        should_cancel: Optional[Callable[[], bool]] = None,
    ) -> OtpResult:
        """同步阻塞版等待取码。

        供已在独立线程中运行的调用方复用（如登录流程的 OTP 回调），
        避免重复实现轮询逻辑。

        trigger：在建立基线（已有邮件数）之后、轮询之前执行的回调，
        用于触发发码（如 OpenAI email-otp/resend），确保只取到新验证码。
        """
        return self._wait_for_code_sync(request, trigger, should_cancel)

    def _wait_for_code_sync(
        self,
        request: WaitCodeRequest,
        trigger: Optional[Callable[[], None]] = None,
        should_cancel: Optional[Callable[[], bool]] = None,
    ) -> OtpResult:
        account = request.account
        timeout = request.timeout or self.settings.wait_timeout
        interval = request.interval or self.settings.poll_interval
        start = time.monotonic()
        last_rotated_rt: Optional[str] = None
        try:
            config = resolve_provider(
                account.email,
                imap_host=account.imap_host,
                imap_port=account.imap_port,
                use_ssl=account.use_ssl,
            )
            with self._make_client(account, config) as client:
                last_rotated_rt = getattr(client, "rotated_refresh_token", None) or last_rotated_rt
                logger.info(
                    "[%s] 邮箱连接成功（provider=%s），开始等待 OTP（timeout=%ss interval=%ss）",
                    account.email, config.provider.value, timeout, interval,
                )
                if should_cancel and should_cancel():
                    return self._error_result(account.email, "任务已取消", start, ms_refresh_token=last_rotated_rt)
                # 基线：触发发码前"最新一封匹配邮件"的稳定标识（uid）。
                # 用 uid 变化判定新邮件，避免依赖"邮件数量增加"——收件箱同类邮件
                # 已很多时数量会被搜索条数截断而永不增长，导致永远检测不到新码。
                baseline_uid = (
                    client.latest_uid(
                        request.from_sender, request.subject_contains, deep=True
                    )
                    if request.since_now
                    else None
                )
                last_rotated_rt = getattr(client, "rotated_refresh_token", None) or last_rotated_rt
                logger.info(
                    "[%s] 已建立基线 uid=%s（from~%s subject~%s）",
                    account.email, baseline_uid, request.from_sender, request.subject_contains,
                )
                # 建立基线后再触发发码，确保只取本次登录的新验证码
                if trigger is not None:
                    if should_cancel and should_cancel():
                        return self._error_result(account.email, "任务已取消", start, ms_refresh_token=last_rotated_rt)
                    try:
                        trigger()
                    except Exception as exc:  # noqa: BLE001 - OpenAI 发码回调的原始原因需要透传
                        logger.warning("[%s] 触发 OTP 发送失败：%s", account.email, exc)
                        return self._error_result(account.email, str(exc), start, ms_refresh_token=last_rotated_rt)
                    logger.info("[%s] 已触发发码，进入轮询取码", account.email)
                deadline = start + timeout
                # 轮询热路径用 deep=False（仅实时收件箱，轻量），每 _DEEP_EVERY 轮做一次
                # deep 搜索兜底 SPAM，避免每轮都打搜索放大 mail.com 负载（实测会触发限流）。
                poll = 0
                while time.monotonic() < deadline:
                    if should_cancel and should_cancel():
                        return self._error_result(account.email, "任务已取消", start, ms_refresh_token=last_rotated_rt)
                    deep = poll % _DEEP_EVERY == 0
                    poll += 1
                    current_uid = client.latest_uid(
                        request.from_sender, request.subject_contains, deep=deep
                    )
                    last_rotated_rt = getattr(client, "rotated_refresh_token", None) or last_rotated_rt
                    is_new = current_uid is not None and (
                        not request.since_now or current_uid != baseline_uid
                    )
                    if is_new:
                        mail = client.fetch_latest(
                            request.from_sender, request.subject_contains
                        )
                        last_rotated_rt = getattr(client, "rotated_refresh_token", None) or last_rotated_rt
                        code = (
                            extract_verification_code(mail.body, mail.subject)
                            if mail
                            else None
                        )
                        subject = mail.subject if mail else ""
                        if code:
                            logger.info(
                                "[%s] 命中新邮件并取到验证码（poll=%s subject=%r）",
                                account.email, poll, subject,
                            )
                            provider_name = (
                                "outlook"
                                if (account.ms_client_id and account.ms_refresh_token)
                                else config.provider.value
                            )
                            return self._success_result(
                                account.email,
                                provider_name,
                                mail,
                                code,
                                start,
                                ms_refresh_token=last_rotated_rt,
                            )
                        # 检测到新邮件但没抽出验证码：明确记录，区别于“压根没收到邮件”
                        logger.warning(
                            "[%s] 检测到新邮件但未识别到验证码（poll=%s subject=%r）",
                            account.email, poll, subject,
                        )
                    if should_cancel and should_cancel():
                        return self._error_result(account.email, "任务已取消", start, ms_refresh_token=last_rotated_rt)
                    delay = self._poll_delay(interval, poll)
                    # Do not sleep past the timeout deadline, and make the
                    # cancellation path responsive even when backoff is high.
                    remaining = max(0.0, deadline - time.monotonic())
                    if self._sleep_with_cancel(min(delay, remaining), should_cancel):
                        return self._error_result(account.email, "任务已取消", start, ms_refresh_token=last_rotated_rt)
            logger.warning(
                "[%s] 等待 OTP 超时：%ss 内未取到验证码（共轮询 %s 次，基线 uid=%s）",
                account.email, timeout, poll, baseline_uid,
            )
            return self._error_result(
                account.email, f"等待 OTP 超时（{timeout}s）", start, ms_refresh_token=last_rotated_rt
            )
        except ImapError as exc:
            logger.warning("[%s] 邮箱读取/连接失败：%s", account.email, exc)
            return self._error_result(account.email, str(exc), start, ms_refresh_token=last_rotated_rt)
        except Exception as exc:  # noqa: BLE001
            logger.warning("[%s] 等待 OTP 异常：%s", account.email, exc)
            return self._error_result(account.email, f"等待 OTP 异常：{exc}", start, ms_refresh_token=last_rotated_rt)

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
        *,
        ms_refresh_token: Optional[str] = None,
    ) -> OtpResult:
        if mail is None:
            return OtpResult(
                email=email,
                success=False,
                provider=provider,
                ms_refresh_token=ms_refresh_token,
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
            ms_refresh_token=ms_refresh_token,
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
        *,
        ms_refresh_token: Optional[str] = None,
    ) -> OtpResult:
        return OtpResult(
            email=email,
            success=True,
            code=code,
            provider=provider,
            email_preview=self._preview(mail) if mail else None,
            links=extract_links(mail.body) if mail else [],
            ms_refresh_token=ms_refresh_token,
            elapsed_ms=self._elapsed_ms(start),
        )

    def _error_result(
        self,
        email: str,
        error: str,
        start: float,
        *,
        ms_refresh_token: Optional[str] = None,
    ) -> OtpResult:
        return OtpResult(
            email=email,
            success=False,
            ms_refresh_token=ms_refresh_token,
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
