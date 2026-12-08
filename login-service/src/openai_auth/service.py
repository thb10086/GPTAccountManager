"""OpenAI Auth0 登录服务编排。

- 同步流程放入线程池并发（asyncio.to_thread）。
- OTP 通过注入回调复用 email_otp 的阻塞取码逻辑，二者解耦。
- 提供单账户与批量并发登录，结果状态归一化。
"""
from __future__ import annotations

import asyncio
from concurrent.futures import ThreadPoolExecutor
from functools import partial
import threading
import time
from typing import Callable, Optional

from ..config import Settings, get_settings
from ..email_otp import EmailOtpService, OtpAccount, WaitCodeRequest
from .auth0_flow import Auth0LoginFlow, FlowError, OtpProvider
from .auth_client import AuthHttpClient, AuthNetworkError
from .constants import OTP_SENDER_HINT, OTP_SUBJECT_MATCH
from .models import (
    BatchLoginRequest,
    BatchLoginResponse,
    LoginRequest,
    LoginResult,
    LoginStatus,
    OAuthRefreshRequest,
    OAuthTokenSet,
)

StageReporter = Callable[[str, str], None]


class _CombinedSemaphore:
    """Acquire a per-request gate and the process-wide OpenAI gate together."""

    def __init__(self, local_gate: threading.Semaphore, global_gate: threading.Semaphore) -> None:
        self._local_gate = local_gate
        self._global_gate = global_gate

    def acquire(self) -> bool:
        self._local_gate.acquire()
        try:
            self._global_gate.acquire()
        except BaseException:
            self._local_gate.release()
            raise
        return True

    def release(self) -> None:
        self._global_gate.release()
        self._local_gate.release()

    def __enter__(self) -> "_CombinedSemaphore":
        self.acquire()
        return self

    def __exit__(self, _exc_type, _exc, _traceback) -> None:
        self.release()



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
        self._tasks: dict[str, threading.Event] = {}
        self._tasks_lock = threading.Lock()
        self._openai_gate = threading.Semaphore(12)
        # Optional Codex OAuth enrichment has a separate, conservative gate.
        # It is deliberately independent from bootstrap/OTP concurrency: a
        # slow consent/phone page must not consume the OpenAI login slots, and
        # a large import must not open one OAuth flow per mailbox worker.
        self._oauth_gate = threading.Semaphore(2)


    # ── 单账户登录 ───────────────────────────────────────────
    async def login(self, request: LoginRequest) -> LoginResult:
        cancel_event = self._register_task(request.task_id)
        try:
            return await asyncio.to_thread(self._login_sync, request, cancel_event)
        finally:
            self._release_task(request.task_id, cancel_event)

    async def refresh_oauth(self, request: OAuthRefreshRequest) -> OAuthTokenSet:
        return await asyncio.to_thread(self._refresh_oauth_sync, request)

    def _refresh_oauth_sync(self, request: OAuthRefreshRequest) -> OAuthTokenSet:
        refresh_token = request.refresh_token.strip()
        if not refresh_token:
            raise ValueError("OAuth Refresh Token 为空")
        proxy = request.proxy or self.settings.proxy or None
        with AuthHttpClient(proxy=proxy, timeout=self.settings.mailcom_timeout) as client:
            response = client.post(
                "https://auth.openai.com/oauth/token",
                data={
                    "grant_type": "refresh_token",
                    "refresh_token": refresh_token,
                    "client_id": "app_EMoamEEZ73f0CkXaXp7hrann",
                    "scope": "openid email profile offline_access",
                },
                headers={"Accept": "application/json", "Content-Type": "application/x-www-form-urlencoded"},
                allow_redirects=False,
            )
        if response.status_code != 200:
            raise ValueError(f"OAuth Refresh Token 已失效或被拒绝（HTTP {response.status_code}）")
        data = response.json()
        access_token = str(data.get("access_token") or "")
        if not access_token:
            raise ValueError("OAuth 刷新响应缺少 Access Token")
        try:
            seconds = max(0, int(data.get("expires_in") or 0))
        except (TypeError, ValueError):
            seconds = 0
        expires_at = ""
        if seconds:
            from datetime import datetime, timedelta, timezone
            expires_at = (datetime.now(timezone.utc) + timedelta(seconds=seconds)).isoformat().replace("+00:00", "Z")
        return OAuthTokenSet(
            access_token=access_token,
            refresh_token=str(data.get("refresh_token") or refresh_token),
            id_token=str(data.get("id_token") or ""),
            expires_at=expires_at,
        )

    def _login_sync(
        self,
        request: LoginRequest,
        cancel_event: Optional[threading.Event] = None,
        stage_reporter: Optional[StageReporter] = None,
        openai_gate: Optional[object] = None,
    ) -> LoginResult:
        start = time.monotonic()
        report_stage = self._safe_stage_reporter(stage_reporter)
        if cancel_event and cancel_event.is_set():
            report_stage("canceled", "任务已取消")
            return self._canceled_result(request.email, start)
        otp_state: dict[str, Optional[str]] = {"ms_refresh_token": None}
        last_stage: dict[str, str] = {"stage": "starting"}

        def tracked_stage(stage: str, detail: str = "") -> None:
            if stage:
                last_stage["stage"] = stage
            report_stage(stage, detail)

        try:
            proxy = request.proxy or self.settings.proxy or None
            with AuthHttpClient(proxy=proxy, timeout=self.settings.mailcom_timeout) as client:
                flow = Auth0LoginFlow(
                    client=client,
                    email=request.email,
                    password=request.password,
                    otp_provider=self._make_otp_provider(request, cancel_event, otp_state),
                    should_cancel=cancel_event.is_set if cancel_event else None,
                    include_oauth=request.include_oauth,
                    stage_reporter=tracked_stage,
                    openai_gate=openai_gate or self._openai_gate,
                    oauth_gate=self._oauth_gate,
                    mailbox_password=request.email_password or "",
                    auto_register=request.auto_register,
                )
                outcome = flow.login()
            rotated_rt = otp_state.get("ms_refresh_token") or ""
            reg_pwd = outcome.registered_password or (
                outcome.credentials.registered_password if outcome.credentials is not None else ""
            )
            if outcome.credentials is not None and rotated_rt:
                outcome.credentials.ms_refresh_token = rotated_rt
            if outcome.status == LoginStatus.SUCCESS:
                report_stage(
                    "completed",
                    "新账号注册并登录完成" if (outcome.credentials and outcome.credentials.newly_registered) else "登录完成",
                )
            elif outcome.status == LoginStatus.CANCELED:
                report_stage("canceled", outcome.error or "任务已取消")
            else:
                report_stage("failed", outcome.error or "登录失败")
            return LoginResult(
                email=request.email,
                status=outcome.status,
                success=outcome.status == LoginStatus.SUCCESS,
                credentials=outcome.credentials,
                otp_code=outcome.otp_code,
                registration_status=outcome.registration_status,  # type: ignore[arg-type]
                failed_stage="" if outcome.status == LoginStatus.SUCCESS else (outcome.failed_stage or last_stage["stage"]),
                ms_refresh_token=rotated_rt,
                registered_password=reg_pwd,
                error=outcome.error,
                elapsed_ms=self._elapsed_ms(start),
            )
        except AuthNetworkError as exc:
            report_stage("failed", str(exc))
            return LoginResult(
                email=request.email,
                status=LoginStatus.ERROR,
                success=False,
                failed_stage=last_stage["stage"],
                ms_refresh_token=otp_state.get("ms_refresh_token") or "",
                error=str(exc),
                elapsed_ms=self._elapsed_ms(start),
            )
        except Exception as exc:  # noqa: BLE001 - 归一化异常为失败结果
            report_stage("failed", str(exc))
            return LoginResult(
                email=request.email,
                status=LoginStatus.ERROR,
                success=False,
                failed_stage=last_stage["stage"],
                ms_refresh_token=otp_state.get("ms_refresh_token") or "",
                error=f"登录异常：{exc}",
                elapsed_ms=self._elapsed_ms(start),
            )

    # ── 批量登录 ─────────────────────────────────────────────
    async def login_batch(self, request: BatchLoginRequest) -> BatchLoginResponse:
        start = time.monotonic()
        requested_concurrency = request.mailbox_concurrency or request.concurrency
        concurrency = min(24, max(1, requested_concurrency or self.settings.max_concurrency))
        request_openai_gate = self.create_openai_gate(request.openai_concurrency) if request.openai_concurrency else None
        semaphore = asyncio.Semaphore(concurrency)
        cancel_event = self._register_task(request.task_id)
        loop = asyncio.get_running_loop()

        try:
            # Do not use asyncio's process-wide default executor here: on many
            # client machines it is capped at CPU+4 (often 8-20 threads), which
            # silently kept mailbox concurrency below the user's setting.
            with ThreadPoolExecutor(max_workers=concurrency, thread_name_prefix="login-batch") as executor:
                async def worker(item: LoginRequest) -> LoginResult:
                    async with semaphore:
                        if cancel_event.is_set():
                            return self._canceled_result(item.email, start)
                        call = partial(
                            self._login_sync,
                            item,
                            cancel_event,
                            None,
                            request_openai_gate,
                        ) if request_openai_gate is not None else partial(
                            self._login_sync,
                            item,
                            cancel_event,
                        )
                        return await loop.run_in_executor(executor, call)

                results = await asyncio.gather(*(worker(a) for a in request.accounts))
        finally:
            self._release_task(request.task_id, cancel_event)
        succeeded = sum(1 for r in results if r.success)
        return BatchLoginResponse(
            total=len(results),
            succeeded=succeeded,
            failed=len(results) - succeeded,
            elapsed_ms=self._elapsed_ms(start),
            results=list(results),
        )

    # ── OTP 回调（复用 email_otp 阻塞取码）──────────────────
    def _make_otp_provider(
        self,
        request: LoginRequest,
        cancel_event: Optional[threading.Event] = None,
        otp_state: Optional[dict[str, Optional[str]]] = None,
    ) -> Optional[OtpProvider]:
        if self.otp_service is None:
            return None

        def provider(trigger: Callable[[], None]) -> Optional[str]:
            # 邮箱密码用于读信取码；留空则回退用 OpenAI 密码
            mailbox_password = request.email_password or request.password
            account = OtpAccount(
                email=request.email,
                password=mailbox_password,
                imap_host=request.imap_host,
                imap_port=request.imap_port,
                use_ssl=request.imap_use_ssl,
                totp_secret=request.totp_secret,
                ms_client_id=request.ms_client_id,
                ms_refresh_token=request.ms_refresh_token,
                # 与 OpenAI 登录使用同一代理，避免读信走直连造成不一致/失败
                proxy=request.proxy,
            )
            # since_now=True：建立基线后由 trigger 触发发码，只取本次新验证码
            result = self.otp_service.wait_for_code_blocking(
                WaitCodeRequest(
                    account=account,
                    from_sender=OTP_SENDER_HINT,
                    subject_contains=OTP_SUBJECT_MATCH,
                    since_now=True,
                    timeout=self.settings.wait_timeout,
                    interval=self.settings.poll_interval,
                ),
                trigger=trigger,
                should_cancel=cancel_event.is_set if cancel_event else None,
            )
            if otp_state is not None and result.ms_refresh_token:
                otp_state["ms_refresh_token"] = result.ms_refresh_token
            if result.code:
                return result.code

            # 保留邮箱服务给出的具体失败原因。此前这里只返回 None，Auth0 流程会把
            # “邮箱认证失败 / API 异常 / 等待超时 / 任务取消”等原因统一覆盖成
            # “未能从邮箱获取验证码”，导致客户端无法给出可操作的排查信息。
            error = result.error or "未能从邮箱获取验证码（超时或未识别）"
            if "取消" in error:
                status = LoginStatus.CANCELED
            elif "手机号" in error or "人机验证" in error or "captcha" in error.lower():
                status = LoginStatus.CAPTCHA_REQUIRED
            elif "Cloudflare" in error or "浏览器验证" in error:
                # trigger() 在邮箱基线建立后执行；这里的异常来自 OpenAI 发码请求，
                # 并不是邮箱连接/轮询失败。保留独立状态，避免 UI 误导为“取码异常”。
                status = LoginStatus.CLOUDFLARE_BLOCKED
            elif "被限流" in error or "HTTP 429" in error or "风控" in error:
                status = LoginStatus.RATE_LIMITED
            elif "连接 OpenAI 失败" in error or "代理配置" in error or "不支持 OpenAI" in error or "限制注册" in error:
                status = LoginStatus.ERROR
            else:
                status = LoginStatus.OTP_FAILED
            raise FlowError(status, error)

        return provider

    def create_openai_gate(self, requested_limit: Optional[int] = None):
        """Observe both per-request and process-wide OpenAI network limits."""
        limit = min(12, max(1, requested_limit or 3))
        if limit >= 12:
            return self._openai_gate
        return _CombinedSemaphore(threading.Semaphore(limit), self._openai_gate)

    @staticmethod
    def _safe_stage_reporter(reporter: Optional[StageReporter]) -> StageReporter:
        """Progress callback errors must never fail authentication."""
        if reporter is None:
            return lambda _stage, _detail: None

        def safe_report(stage: str, detail: str = "") -> None:
            try:
                reporter(stage, detail)
            except Exception:
                return

        return safe_report

    def cancel_task(self, task_id: str) -> bool:
        """Cooperatively cancel all logins associated with a desktop import task."""
        if not task_id:
            return False
        with self._tasks_lock:
            event = self._tasks.get(task_id)
            if event is None:
                return False
            event.set()
            return True

    def _register_task(self, task_id: Optional[str]) -> threading.Event:
        if not task_id:
            return threading.Event()
        with self._tasks_lock:
            event = self._tasks.get(task_id)
            if event is None:
                event = threading.Event()
                self._tasks[task_id] = event
            return event

    def _release_task(self, task_id: Optional[str], event: threading.Event) -> None:
        if not task_id:
            return
        with self._tasks_lock:
            if self._tasks.get(task_id) is event:
                self._tasks.pop(task_id, None)

    def _canceled_result(self, email: str, start: float) -> LoginResult:
        return LoginResult(
            email=email,
            status=LoginStatus.CANCELED,
            success=False,
            error="任务已取消",
            elapsed_ms=self._elapsed_ms(start),
        )

    @staticmethod
    def _elapsed_ms(start: float) -> int:
        return int((time.monotonic() - start) * 1000)
