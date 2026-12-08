"""OpenAI 新版登录流程（auth.openai.com/api/accounts，2024+）。

纯协议实现，产出 Web 会话凭证（accessToken + NextAuth session cookie = refreshCookie）。
逆向自 auth.openai.com 的 Remix 前端 bundle，各端点已逐一实测校准。

流程（passwordless 为服务端默认，password 为可选分支）：
  1. GET  /api/auth/providers / csrf           预热并取 csrfToken
  2. POST /api/auth/signin/openai              取 authorize 跳转 URL
  3. GET  authorize URL（跟随）                落到 /log-in，建立会话 cookie
  4. POST /api/accounts/authorize/continue     提交邮箱，返回下一页(page.type)
  5. 状态机驱动：
       - email_otp_verification：触发发码 → 取码 → /email-otp/validate
       - login_password：/password/verify（可选，之后可能再走 OTP 2FA）
  6. 跟随终态 continue_url → 回到 chatgpt.com 回调，写入 session cookie
  7. GET  /api/auth/session                    取 accessToken；读 refreshCookie

OTP 取码通过注入的 otp_provider 回调完成（与 email_otp 模块解耦）；
otp_provider 接收一个 trigger 回调：在建立收件箱基线后调用它触发发码，
从而只取到本次登录的新验证码。
"""
from __future__ import annotations

import logging
import base64
import json
import random
import re
import secrets
import string
import threading
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from dataclasses import dataclass
from typing import Callable, Optional
from urllib.parse import parse_qs, urlencode, urljoin, urlparse

from .auth_client import AuthHttpClient, parse_jwt_payload
from .constants import (
    ABOUT_YOU_PAGE_URL,
    AUTH_BASE,
    AUTHORIZE_CONTINUE_URL,
    CREATE_ACCOUNT_PAGE_URL,
    CREATE_ACCOUNT_PASSWORD_PAGE_URL,
    CREATE_ACCOUNT_URL,
    EMAIL_OTP_RESEND_URL,
    EMAIL_OTP_SEND_URL,
    CSRF_URL,
    EMAIL_OTP_VALIDATE_URL,
    EMAIL_VERIFICATION_PAGE_URL,
    LANDING_ABOUT_YOU,
    LANDING_CREATE_ACCOUNT,
    LANDING_CREATE_ACCOUNT_PASSWORD,
    LANDING_EMAIL_VERIFICATION,
    LANDING_ERROR,
    LANDING_LOGIN,
    LANDING_PASSWORD,
    LOGIN_PAGE_URL,
    LOGIN_PASSWORD_PAGE_URL,
    PAGE_ABOUT_YOU,
    PAGE_ADD_PHONE,
    PAGE_CREATE_ACCOUNT_PASSWORD,
    PAGE_EMAIL_OTP,
    PAGE_LOGIN_PASSWORD,
    PASSWORD_VERIFY_URL,
    PROVIDERS_URL,
    SCREEN_HINT_LOGIN,
    SESSION_COOKIE_NAMES,
    SESSION_URL,
    SIGNIN_URL,
    USER_REGISTER_URL,
)
from .models import LoginCredentials, LoginStatus
from .pkce import generate_pkce, generate_state

logger = logging.getLogger(__name__)

CODEX_OAUTH_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann"
CODEX_OAUTH_REDIRECT_URI = "http://localhost:1455/auth/callback"
CODEX_OAUTH_SCOPE = "openid email profile offline_access"

# GET authorize 落地页判定结果
LANDING_KIND_OTP = "email_otp"
LANDING_KIND_PASSWORD = "password"
LANDING_KIND_CREATE_PASSWORD = "create_account_password"
LANDING_KIND_CREATE_ACCOUNT = "create_account"
LANDING_KIND_ABOUT_YOU = "about_you"
LANDING_KIND_ERROR = "error"
LANDING_KIND_LOGIN = "login"
LANDING_KIND_UNKNOWN = "unknown"

_FIRST_NAMES = (
    "Alex", "Daniel", "Lucas", "Nathan", "Oliver", "Ethan", "Ryan", "Kevin",
    "Emma", "Sophia", "Chloe", "Grace", "Hannah", "Claire", "Rachel", "Lauren",
)
_LAST_NAMES = (
    "Miller", "Wilson", "Taylor", "Clark", "Lewis", "Walker", "Hall", "Young",
    "Allen", "Wright", "Scott", "Adams", "Baker", "Carter", "Parker", "Brooks",
)

# OTP 取码回调：接收 trigger（触发发码）并返回验证码字符串或 None
OtpProvider = Callable[[Callable[[], None]], Optional[str]]
CancelCheck = Callable[[], bool]
StageReporter = Callable[[str, str], None]

_MAX_STEPS = 6


@dataclass
class FlowOutcome:
    """流程内部结果，供 service 映射为 LoginResult。"""

    status: LoginStatus
    credentials: Optional[LoginCredentials] = None
    otp_code: Optional[str] = None
    error: Optional[str] = None
    registration_status: str = "unknown"
    failed_stage: str = ""
    registered_password: str = ""


class FlowError(Exception):
    def __init__(self, status: LoginStatus, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.message = message


class _PasswordFlowCompleted(BaseException):
    """Signal a completed password branch from inside the mailbox trigger.

    The mailbox service intentionally owns the polling loop and catches normal
    ``Exception`` instances as OTP failures.  A password-only account does not
    need mailbox polling at all, so this private control-flow signal escapes
    that loop without being turned into a misleading timeout result.
    """

    def __init__(self, data: dict) -> None:
        super().__init__()
        self.data = data


class Auth0LoginFlow:
    """单账户 OpenAI 登录流程（纯协议）。"""

    def __init__(
        self,
        client: AuthHttpClient,
        email: str,
        password: str,
        otp_provider: Optional[OtpProvider] = None,
        should_cancel: Optional[CancelCheck] = None,
        include_oauth: bool = False,
        stage_reporter: Optional[StageReporter] = None,
        openai_gate: Optional[threading.Semaphore] = None,
        oauth_gate: Optional[threading.Semaphore] = None,
        mailbox_password: str = "",
        auto_register: bool = True,
    ) -> None:
        self.client = client
        self.email = email
        self.password = password
        self.mailbox_password = mailbox_password
        self.auto_register = auto_register
        self.otp_provider = otp_provider
        self.should_cancel = should_cancel
        self.include_oauth = include_oauth
        self.stage_reporter = stage_reporter
        self.openai_gate = openai_gate
        # Codex OAuth is an optional post-login enrichment step.  Keep it on
        # its own small gate so enabling it for a batch cannot fan out one
        # auth.openai.com authorize flow per mailbox worker and trigger rate
        # limits.  It intentionally does not share the bootstrap/OTP gate.
        self.oauth_gate = oauth_gate
        self._last_otp: Optional[str] = None
        self._authorize_url: str = ""
        # GET authorize 的落地页类型（诊断用；见 _send_otp_via_authorize）
        self._landing_kind: str = ""
        self._verification_referer: str = EMAIL_VERIFICATION_PAGE_URL
        self._registration_detected: bool = False
        self._newly_registered: bool = False
        self._registered_password: str = ""
        self._last_stage: str = "starting"

    # ── 顶层编排 ─────────────────────────────────────────────
    def login(self) -> FlowOutcome:
        try:
            self._check_canceled()
            if self.otp_provider is not None and self.password.strip():
                # A supplied GPT/OpenAI password is a useful fast path.  Do
                # not connect to the mailbox before we know that OpenAI has
                # actually requested a second factor; password-only accounts
                # otherwise paid the full IMAP/OAuth + baseline cost before
                # doing the cheap password exchange.
                data = self._login_password_first()
            elif self.otp_provider is not None:
                # OTP 路径（passwordless）：bootstrap 与 mail.com 连接/基线并行执行
                # （见 _login_with_otp），随后 GET authorize(含 login_hint) 由服务端发码。
                data = self._login_with_otp()
            else:
                # 密码路径：串行 bootstrap → 提交邮箱 → 状态机驱动到密码校验
                self._bootstrap()
                data = self._submit_email()
                data = self._drive(data)
            data = self._drive_post_auth(data)
            self._report_stage("establishing_session", "正在建立 ChatGPT 会话")
            self._follow_continue(data)
            self._check_canceled()
            self._report_stage("fetching_session", "正在获取账户会话与 Access Token")
            credentials = self._get_session()
            registration_status = "newly_registered" if self._newly_registered else "existing"
            credentials.registration_status = registration_status
            if self._newly_registered:
                credentials.newly_registered = True
            if self._registered_password:
                credentials.registered_password = self._registered_password
            if self.include_oauth:
                self._report_stage("preparing_oauth", "正在准备可自动刷新的 OAuth 凭证")
                with self._oauth_slot():
                    oauth, oauth_error = self._get_codex_oauth_tokens()
                if oauth:
                    credentials.oauth_access_token = str(oauth.get("access_token") or "")
                    credentials.oauth_refresh_token = str(oauth.get("refresh_token") or "")
                    credentials.oauth_id_token = str(oauth.get("id_token") or "")
                    credentials.oauth_expires_at = self._oauth_expiry(oauth)
                else:
                    # OAuth 补全失败不应让 Web 登录、充值和资料获取一起失败。
                    credentials.oauth_error = oauth_error
            return FlowOutcome(
                status=LoginStatus.SUCCESS,
                credentials=credentials,
                otp_code=self._last_otp,
                registration_status=registration_status,
                registered_password=self._registered_password,
            )
        except FlowError as exc:
            reg_status = (
                "newly_registered"
                if self._newly_registered
                else ("unregistered" if self._registration_detected else "unknown")
            )
            return FlowOutcome(
                status=exc.status,
                otp_code=self._last_otp,
                error=exc.message,
                registration_status=reg_status,
                failed_stage=self._last_stage,
                registered_password=self._registered_password,
            )

    def _get_codex_oauth_tokens(self) -> tuple[dict, str]:
        """复用刚完成的 auth.openai.com 会话执行 Codex OAuth + PKCE。"""
        self._check_canceled()
        pkce = generate_pkce(64)
        state = generate_state(24)
        authorize_url = "https://auth.openai.com/oauth/authorize?" + urlencode({
            "client_id": CODEX_OAUTH_CLIENT_ID,
            "response_type": "code",
            "redirect_uri": CODEX_OAUTH_REDIRECT_URI,
            "scope": CODEX_OAUTH_SCOPE,
            "state": state,
            "code_challenge": pkce.challenge,
            "code_challenge_method": pkce.method,
            "id_token_add_organizations": "true",
            "codex_cli_simplified_flow": "true",
            "originator": "codex_cli_rs",
            # 已完成网页登录时，用 login_hint 尽量直接选中当前账号，避开多账号选择页。
            "login_hint": self.email,
        })
        try:
            callback_url, final_url = self._follow_codex_authorize(authorize_url)
            if not callback_url:
                return {}, self._codex_oauth_blocker(final_url)
            query = parse_qs(urlparse(callback_url).query)
            code = str((query.get("code") or [""])[0])
            returned_state = str((query.get("state") or [""])[0])
            if not code:
                return {}, "Codex OAuth 回调缺少授权码"
            if returned_state and returned_state != state:
                return {}, "Codex OAuth state 校验失败"
            response = self.client.post(
                "https://auth.openai.com/oauth/token",
                data={
                    "grant_type": "authorization_code",
                    "client_id": CODEX_OAUTH_CLIENT_ID,
                    "code": code,
                    "redirect_uri": CODEX_OAUTH_REDIRECT_URI,
                    "code_verifier": pkce.verifier,
                },
                headers={"Accept": "application/json", "Content-Type": "application/x-www-form-urlencoded"},
                allow_redirects=False,
            )
            if response.status_code != 200:
                return {}, f"OAuth 令牌交换失败（HTTP {response.status_code}）"
            data = response.json()
            if not isinstance(data, dict) or not data.get("access_token") or not data.get("refresh_token") or not data.get("id_token"):
                return {}, "OAuth 服务未返回完整的 Access Token / Refresh Token / ID Token"
            return data, ""
        except Exception as exc:  # noqa: BLE001 - 作为非致命补全结果返回
            return {}, f"OAuth 凭证补全失败：{exc}"

    @staticmethod
    def _codex_oauth_blocker(final_url: str) -> str:
        """把官方 OAuth 的人工节点转换成可供批量任务展示的明确原因。"""
        normalized = (final_url or "").lower()
        if "/add-phone" in normalized or "phone" in normalized:
            return "Codex OAuth 要求绑定手机号；Web 登录和邮箱 OTP 已成功，但邮箱验证码不能替代手机号验证"
        if "/consent" in normalized or "/sign-in-with-chatgpt/" in normalized:
            return "Codex OAuth 要求用户确认授权；批量任务已跳过，可稍后手动补全"
        if "/workspace" in normalized:
            return "Codex OAuth 要求选择工作区；批量任务已跳过，可稍后手动补全"
        if "/choose-an-account" in normalized:
            return "Codex OAuth 要求选择账户；批量任务已跳过，可稍后手动补全"
        if any(part in normalized for part in ("/captcha", "/challenge", "/arkose")):
            return "Codex OAuth 被安全验证拦截；批量任务已跳过，请降低并发或稍后手动补全"
        return f"Codex OAuth 未返回授权结果（停留在 {final_url or '未知页面'}）"

    def _follow_codex_authorize(self, start_url: str) -> tuple[str, str]:
        current = start_url
        for _ in range(16):
            self._check_canceled()
            if self._is_codex_callback(current):
                return current, current
            response = self.client.get(current, allow_redirects=False)
            # Some HTTP adapters expose the effective URL on the response even
            # when a challenge page is returned without a Location header.
            effective_url = str(getattr(response, "url", "") or "")
            if effective_url:
                current = effective_url
            if self._is_codex_callback(current):
                return current, current
            if response.status_code in (301, 302, 303, 307, 308):
                location = str(response.headers.get("location") or "")
                if not location:
                    break
                current = urljoin(current, location)
                continue
            if response.status_code == 200 and any(part in current for part in ("/workspace", "/consent", "/sign-in-with-chatgpt/")):
                workspace_id = self._find_workspace_id(str(getattr(response, "text", "") or ""))
                if workspace_id:
                    selected = self.client.post(
                        "https://auth.openai.com/api/accounts/workspace/select",
                        json={"workspace_id": workspace_id},
                        headers={
                            "Accept": "application/json",
                            "Content-Type": "application/json",
                            "Origin": "https://auth.openai.com",
                            "Referer": current,
                        },
                        allow_redirects=False,
                    )
                    try:
                        next_url = str((selected.json() or {}).get("continue_url") or "")
                    except Exception:
                        next_url = ""
                    if next_url:
                        current = urljoin("https://auth.openai.com", next_url)
                        continue
            if response.status_code == 200 and "/choose-an-account" in current:
                session_match = re.search(r'name=["\']session_id["\'][^>]*value=["\']([^"\']+)', str(getattr(response, "text", "") or ""), re.IGNORECASE)
                if not session_match:
                    session_match = re.search(r'value=["\']([^"\']+)["\'][^>]*name=["\']session_id["\']', str(getattr(response, "text", "") or ""), re.IGNORECASE)
                if session_match:
                    selected = self.client.post(
                        "https://auth.openai.com/choose-an-account",
                        data={"intent": "select", "session_id": session_match.group(1)},
                        headers={
                            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
                            "Content-Type": "application/x-www-form-urlencoded",
                            "Origin": "https://auth.openai.com",
                            "Referer": current,
                        },
                        allow_redirects=False,
                    )
                    if selected.status_code in (301, 302, 303, 307, 308) and selected.headers.get("location"):
                        current = urljoin(current, str(selected.headers["location"]))
                        continue
                    if selected.status_code >= 400:
                        return "", f"{current}（账户选择提交失败 HTTP {selected.status_code}）"
            break
        return "", current

    @staticmethod
    def _is_codex_callback(url: str) -> bool:
        if not url:
            return False
        parsed = urlparse(url)
        return parsed.netloc in {"localhost:1455", "127.0.0.1:1455"} and bool(parse_qs(parsed.query).get("code"))

    def _find_workspace_id(self, html: str) -> str:
        uuid_pattern = r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"
        for pattern in (rf'"workspace_id"\s*:\s*"({uuid_pattern})"', rf'"workspaceId"\s*:\s*"({uuid_pattern})"', rf'workspaces.{{0,1200}}?"id"\s*:\s*"({uuid_pattern})"'):
            match = re.search(pattern, html.replace('\\"', '"'), flags=re.IGNORECASE | re.DOTALL)
            if match:
                return match.group(1)
        cookie = self.client.get_cookie("oai-client-auth-session")
        for part in cookie.split(".")[:2]:
            try:
                payload = json.loads(base64.urlsafe_b64decode(part + "=" * (-len(part) % 4)).decode("utf-8"))
            except Exception:
                continue
            if isinstance(payload, dict):
                direct = str(payload.get("workspace_id") or "")
                if direct:
                    return direct
                for workspace in payload.get("workspaces") or []:
                    if isinstance(workspace, dict) and workspace.get("id"):
                        return str(workspace["id"])
        return ""

    @staticmethod
    def _oauth_expiry(tokens: dict) -> str:
        try:
            seconds = max(0, int(tokens.get("expires_in") or 0))
        except (TypeError, ValueError):
            seconds = 0
        return (datetime.now(timezone.utc) + timedelta(seconds=seconds)).isoformat().replace("+00:00", "Z") if seconds else ""

    # ── 步骤 1-3：建立会话，落到 /log-in ────────────────────
    def _bootstrap(self, *, defer_landing: Optional[bool] = None):
        self._check_canceled()
        # 预热 providers（与真实浏览器一致，建立初始 cookie）
        self.client.get(PROVIDERS_URL, headers={"Accept": "application/json"})

        csrf_resp = self.client.get(CSRF_URL, headers={"Accept": "application/json"})
        self._guard_cloudflare(csrf_resp)
        try:
            csrf_token = str(csrf_resp.json().get("csrfToken") or "")
        except Exception as exc:  # noqa: BLE001
            raise FlowError(LoginStatus.ERROR, f"CSRF 响应解析失败：{exc}") from exc
        if not csrf_token:
            raise FlowError(LoginStatus.ERROR, "CSRF 响应缺少 csrfToken")

        signin_url = SIGNIN_URL
        if self.otp_provider is not None:
            # 关键：把 login_hint(邮箱) + screen_hint 传给 signin，NextAuth 会将其带入
            # authorize URL。随后 GET 该 authorize URL 时，服务端直接发码并 302 到
            # email-verification（浏览器真实行为，抓包确认）。此前用 POST authorize/continue
            # + email-otp/resend 会返回 {success:true} 但邮件不投递。
            signin_url = SIGNIN_URL + "?" + urlencode(
                {"screen_hint": SCREEN_HINT_LOGIN, "login_hint": self.email}
            )

        signin = self.client.post(
            signin_url,
            data={"callbackUrl": "/", "csrfToken": csrf_token, "json": "true"},
            headers={
                "Accept": "application/json",
                "Content-Type": "application/x-www-form-urlencoded",
            },
            allow_redirects=False,
        )
        self._guard_cloudflare(signin)
        self._guard_rate_limit(signin)
        try:
            authorize_url = str(signin.json().get("url") or "")
        except Exception:  # noqa: BLE001
            authorize_url = ""
        if not authorize_url:
            raise FlowError(LoginStatus.ERROR, f"未取得 authorize URL（HTTP {signin.status_code}）")
        if "/error" in authorize_url.lower():
            raise FlowError(LoginStatus.RATE_LIMITED, f"发起登录被限流/拒绝：{authorize_url}")
        self._authorize_url = authorize_url
        logger.debug("[%s] 已取得 authorize URL（otp=%s）", self.email, self.otp_provider is not None)
        self._check_canceled()

        # 密码路径：立即 GET authorize 落地 /log-in（与旧版一致）。
        # OTP 路径：延后到 trigger 内 GET —— otp_provider 先建立邮箱基线再触发发码，
        # 保证「先基线、后发码、再轮询」时序，避免误取旧码或漏检新码。
        # Password-first callers need the landing page immediately to decide
        # whether mailbox access is necessary.  The legacy passwordless path
        # keeps deferring this GET until after the mailbox baseline.
        if defer_landing is not True and (self.otp_provider is None or defer_landing is False):
            landing = self.client.get(authorize_url, allow_redirects=True)
            self._guard_cloudflare(landing)
            return landing
        return None

    # ── 步骤 4：提交邮箱 ─────────────────────────────────────
    def _submit_email(self, *, referer: str = LOGIN_PAGE_URL, signup: bool = False) -> dict:
        self._check_canceled()
        body: dict = {"username": {"kind": "email", "value": self.email}}
        if signup:
            body["screen_hint"] = "signup"
        resp = self.client.post(
            AUTHORIZE_CONTINUE_URL,
            json=body,
            headers=self._json_headers(referer),
            allow_redirects=False,
        )
        self._guard_cloudflare(resp)
        self._guard_rate_limit(resp)
        data = self._parse(resp)
        self._raise_on_error(data, default_status=LoginStatus.INVALID_CREDENTIALS,
                             default_msg="邮箱被拒绝或非法")
        return data

    # ── 密码路径状态机（OTP 路径已由 _login_with_otp 独立处理）─────
    def _drive(self, data: dict) -> dict:
        for _ in range(_MAX_STEPS):
            page_type = self._page_type(data)
            if page_type == PAGE_LOGIN_PASSWORD:
                data = self._do_password(data)
            elif page_type == PAGE_EMAIL_OTP:
                # 走到此说明服务端要求邮箱验证码，但当前无取码能力
                raise FlowError(LoginStatus.OTP_REQUIRED, "需要邮箱验证码，但未配置取码能力")
            else:
                # 无已知输入页 → 终态（continue_url 指向回调）
                return data
        raise FlowError(LoginStatus.ERROR, "登录步骤过多，流程未收敛")

    def _login_password_first(self) -> dict:
        """Try the supplied GPT password before touching the mailbox.

        OpenAI's authorize landing page tells us whether this account is a
        password account or an email-code account.  We can therefore defer
        the relatively expensive mailbox connection/baseline until the
        server explicitly returns an OTP page.  This also keeps the normal
        passwordless flow in ``_login_with_otp`` unchanged.
        """
        landing_resp = self._bootstrap(defer_landing=False)
        landing = self._classify_landing(landing_resp)
        final_url = self._final_url(landing_resp)
        logger.info(
            "[%s] password-first authorize landing: kind=%s url=%s",
            self.email,
            landing,
            final_url,
        )
        if landing == LANDING_KIND_ERROR:
            raise FlowError(LoginStatus.RATE_LIMITED, f"GET authorize 跳转到错误页(被风控/拒绝)：{final_url}")
        if landing in {LANDING_KIND_CREATE_PASSWORD, LANDING_KIND_CREATE_ACCOUNT, LANDING_KIND_ABOUT_YOU}:
            if not self.auto_register:
                raise FlowError(
                    LoginStatus.OTP_FAILED,
                    f"该邮箱尚未注册 GPT 账号（停留在 {final_url}），且未开启自动注册",
                )
            if landing == LANDING_KIND_ABOUT_YOU:
                return self._do_create_account()

            def register_then_send() -> None:
                if landing == LANDING_KIND_CREATE_PASSWORD:
                    self._register_password_in_trigger()
                else:
                    self._continue_signup_in_trigger(
                        referer=CREATE_ACCOUNT_PAGE_URL,
                        signup=True,
                        final_url=final_url,
                        landing=landing,
                    )

            return self._complete_email_otp(register_then_send)
        if landing not in {LANDING_KIND_PASSWORD, LANDING_KIND_OTP}:
            raise FlowError(
                LoginStatus.OTP_FAILED,
                f"未取得可用登录页面：登录请求停留在 {final_url or landing or '未知页面'}；请稍后重试或更换代理节点",
            )

        if landing == LANDING_KIND_OTP:
            # The initial GET is only a classification probe.  Trigger a
            # fresh authorize request after the mailbox baseline so that the
            # code we read belongs to this attempt.
            def resend_from_authorize() -> None:
                self._report_stage("sending_otp", "正在请求 OpenAI 发送邮箱验证码")
                self._send_otp_via_authorize()
                self._report_stage("waiting_otp", "验证码已发送，正在等待邮件到达")

            return self._complete_email_otp(resend_from_authorize)

        self._report_stage("submitting_email", "检测到密码登录，正在提交邮箱")
        data = self._submit_email()
        for _ in range(_MAX_STEPS):
            page_type = self._page_type(data)
            if page_type == PAGE_LOGIN_PASSWORD:
                self._report_stage("verifying_password", "正在校验 GPT 密码")
                data = self._do_password(data)
                continue
            if page_type == PAGE_EMAIL_OTP:
                self._landing_kind = LANDING_KIND_OTP
                def send_password_mfa() -> None:
                    self._report_stage("sending_otp", "密码已通过，正在请求邮箱验证码")
                    self._send_password_mfa_otp()
                    self._report_stage("waiting_otp", "验证码已发送，正在等待邮件到达")

                return self._complete_email_otp(send_password_mfa)
            if page_type == PAGE_CREATE_ACCOUNT_PASSWORD:
                if not self.auto_register:
                    raise FlowError(LoginStatus.OTP_FAILED, "该邮箱尚未注册 GPT 账号，且未开启自动注册")
                return self._complete_email_otp(self._register_password_in_trigger)
            if page_type == PAGE_ABOUT_YOU:
                data = self._do_create_account()
                continue
            return data
        raise FlowError(LoginStatus.ERROR, "密码登录步骤过多，流程未收敛")

    def _complete_email_otp(self, trigger: Callable[[], None]) -> dict:
        """Connect/poll the mailbox only after an OTP is explicitly needed."""
        if self.otp_provider is None:
            raise FlowError(LoginStatus.OTP_REQUIRED, "需要邮箱验证码，但未配置取码能力")
        self._report_stage("connecting_mailbox", "正在连接邮箱并建立验证码基线")
        try:
            code = self.otp_provider(trigger)
        except _PasswordFlowCompleted as completed:
            return completed.data
        if not code:
            raise FlowError(LoginStatus.OTP_FAILED, "未能从邮箱获取验证码（超时或未识别）")
        self._last_otp = code
        self._report_stage("validating_otp", "已收到验证码，正在完成校验")
        resp = self.client.post(
            EMAIL_OTP_VALIDATE_URL,
            json={"code": code},
            headers=self._json_headers(self._verification_referer),
            allow_redirects=False,
        )
        self._guard_cloudflare(resp)
        self._guard_rate_limit(resp)
        data = self._parse(resp)
        self._raise_on_error(data, default_status=LoginStatus.OTP_FAILED, default_msg="验证码校验失败")
        return data

    # ── 邮箱 OTP 登录（passwordless，与浏览器一致）──────────────
    def _login_with_otp(self) -> dict:
        """并行执行 OpenAI bootstrap 与 mail.com 连接/基线，再发码→取码→校验。

        优化（实测）：mail.com OAuth 连接约 3.3s，OpenAI bootstrap 约 1.8s，二者无依赖。
        将 bootstrap 放入后台线程，与 otp_provider 内部的 mail.com 连接+基线重叠；
        otp_provider 在建立基线后调 trigger 发码，trigger 先 join bootstrap 以确保
        authorize_url 就绪。顺序仍为：建立基线 → GET authorize 发码 → 轮询取码 → 校验。

        线程安全：bootstrap 线程独占 self.client，主线程在 join 之后才使用它（validate/
        session）；mail.com 用独立会话；self._authorize_url 经 join 建立 happens-before。
        """
        boot_error: list[FlowError] = []

        def _run_bootstrap() -> None:
            try:
                self._report_stage("bootstrapping", "正在连接 OpenAI 登录服务")
                with self._openai_slot():
                    self._bootstrap()
            except FlowError as exc:
                boot_error.append(exc)
            except Exception as exc:  # noqa: BLE001
                # 网络/TLS/底层 curl 异常也必须收敛进 boot_error。否则线程内未捕获会：
                # (1) 丢失真实原因（如无法连通 chatgpt.com:443）；
                # (2) 让 _authorize_url 停留空串，下游 GET("") 触发误导性的
                #     "curl(3) malformed URL / 等待 OTP 异常"，把网络问题伪装成取码问题。
                logger.warning("[%s] bootstrap 失败：%s", self.email, exc)
                boot_error.append(
                    FlowError(LoginStatus.ERROR, f"连接 OpenAI 失败（请检查网络或代理配置）：{exc}")
                )

        boot_thread = threading.Thread(target=_run_bootstrap, daemon=True)
        boot_thread.start()

        def trigger() -> None:
            boot_thread.join()  # 确保 authorize_url 已就绪
            if boot_error:
                raise boot_error[0]
            self._check_canceled()
            self._report_stage("sending_otp", "正在请求 OpenAI 发送邮箱验证码")
            with self._openai_slot():
                self._landing_kind = self._send_otp_via_authorize()
            self._report_stage("waiting_otp", "验证码已发送，正在等待邮件到达")

        try:
            self._report_stage("connecting_mailbox", "正在连接邮箱并建立验证码基线")
            try:
                code = self.otp_provider(trigger)  # type: ignore[misc]
            except _PasswordFlowCompleted as completed:
                # Password verification reached a terminal continue_url.  The
                # mailbox provider never had to poll, so continue the normal
                # session exchange directly.
                return completed.data
        finally:
            # otp_provider 可能在建立邮箱连接时直接失败且不调用 trigger；无论成功、
            # 返回空值还是抛出带详情的 FlowError，都要等待 bootstrap 线程收敛。
            boot_thread.join()
        if boot_error:
            raise boot_error[0]
        self._check_canceled()
        if not code:
            raise FlowError(LoginStatus.OTP_FAILED, "未能从邮箱获取验证码（超时或未识别）")
        self._last_otp = code

        self._report_stage("validating_otp", "已收到验证码，正在完成校验")
        resp = self.client.post(
            EMAIL_OTP_VALIDATE_URL,
            json={"code": code},
            headers=self._json_headers(self._verification_referer),
            allow_redirects=False,
        )
        self._guard_cloudflare(resp)
        self._guard_rate_limit(resp)
        data = self._parse(resp)
        self._raise_on_error(data, default_status=LoginStatus.OTP_FAILED,
                             default_msg="验证码校验失败")
        return data

    def _send_otp_via_authorize(self) -> str:
        """GET authorize(含 login_hint) → 服务端发码并 302 到 email-verification。

        这是浏览器真实发码方式（实测抓包确认）：邮件由 authorize 重定向触发，
        无需 POST authorize/continue，也无需 email-otp/send|resend。

        返回落地页类型（LANDING_KIND_*）。关键改进：跟随重定向后判定最终落地页——
        - /email-verification：验证码已发出，正常返回，交由轮询取码；
        - /log-in/password：该账户走密码登录。提供 GPT 密码时继续完成密码分支，必要时
          再进入邮箱 MFA；未提供 GPT 密码时立即返回明确原因，不再傻等 90s 误报 OTP 超时；
        - /error：被风控/拒绝，按限流快速失败；
        - 其他（/log-in 或未知）：没有发码证据，立即失败并释放队列槽位。
        """
        self._check_canceled()
        if not self._authorize_url:
            # 防御：bootstrap 失败时 authorize URL 会为空，直接 GET("") 会得到令人误解的
            # "curl(3) malformed URL"。正常路径下 trigger 已先行 raise boot_error，不会到这里。
            raise FlowError(LoginStatus.ERROR, "authorize URL 为空：bootstrap 未成功（网络/代理问题）")
        resp = self.client.get(self._authorize_url, allow_redirects=True)
        self._guard_cloudflare(resp)
        self._guard_rate_limit(resp)

        landing = self._classify_landing(resp)
        final_url = self._final_url(resp)
        logger.info(
            "[%s] GET authorize 落地：kind=%s status=%s url=%s",
            self.email, landing, getattr(resp, "status_code", "?"), final_url,
        )
        if landing == LANDING_KIND_PASSWORD:
            # Password accounts cannot be converted to passwordless login by
            # adding another query parameter.  If an OpenAI password is
            # available, finish that branch and only wait for mailbox OTP when
            # the server explicitly asks for a second factor.
            if not self.password.strip():
                raise FlowError(
                    LoginStatus.OTP_REQUIRED,
                    "该账号要求 GPT 密码登录（GET authorize 落在 /log-in/password），"
                    "当前导入只提供邮箱密码，无法用邮箱验证码替代。请补充 GPT 密码后重试。",
                )
            self._report_stage("submitting_email", "检测到密码登录，正在提交邮箱")
            data = self._submit_email()
            for _ in range(_MAX_STEPS):
                page_type = self._page_type(data)
                if page_type == PAGE_LOGIN_PASSWORD:
                    self._report_stage("verifying_password", "正在校验 GPT 密码")
                    data = self._do_password(data)
                    continue
                if page_type == PAGE_EMAIL_OTP:
                    # Password + email MFA: submit the OTP send request after
                    # the mailbox baseline has been established by the caller.
                    self._report_stage("sending_otp", "密码已通过，正在请求邮箱验证码")
                    self._send_password_mfa_otp()
                    self._landing_kind = LANDING_KIND_OTP
                    return LANDING_KIND_OTP
                # No further page means password authentication is complete.
                raise _PasswordFlowCompleted(data)
            raise FlowError(LoginStatus.ERROR, "密码登录步骤过多，流程未收敛")
        if landing == LANDING_KIND_CREATE_PASSWORD and self.auto_register:
            self._registration_detected = True
            return self._register_password_in_trigger()
        if landing == LANDING_KIND_CREATE_ACCOUNT and self.auto_register:
            self._registration_detected = True
            return self._continue_signup_in_trigger(
                referer=CREATE_ACCOUNT_PAGE_URL,
                signup=True,
                final_url=final_url,
                landing=landing,
            )
        if landing == LANDING_KIND_ABOUT_YOU and self.auto_register:
            self._registration_detected = True
            data = self._do_create_account()
            raise _PasswordFlowCompleted(data)
        if landing == LANDING_KIND_LOGIN and self.auto_register:
            return self._continue_signup_in_trigger(
                referer=LOGIN_PAGE_URL,
                signup=False,
                final_url=final_url,
                landing=landing,
            )
        if landing == LANDING_KIND_ERROR:
            raise FlowError(
                LoginStatus.RATE_LIMITED,
                f"GET authorize 跳转到错误页(被风控/拒绝)：{final_url}",
            )
        if landing != LANDING_KIND_OTP:
            # 只有明确落在 /email-verification 才证明服务端已触发发码。过去对 /log-in
            # 或未知页面继续轮询会白等完整个 90 秒，并一直占用任务槽；实测这类请求并
            # 不会投递邮件，因此直接失败，让队列立即调度下一个账号。
            raise FlowError(
                LoginStatus.OTP_FAILED,
                f"未触发邮箱验证码：登录请求停留在 {final_url or landing or '未知页面'}；"
                "请稍后重试或更换代理节点",
            )
        if final_url:
            self._verification_referer = final_url
        # OpenAI 新版 auth_page 流程（2026-12 实测校准）：
        # GET authorize 落在 /email-verification?auth_page=... 时仅渲染验证页，
        # 尚未实际发信，必须显式调用 GET /api/accounts/email-otp/send 触发投递
        # （覆盖 passwordless_login 与 passwordless_signup 两种模式）。
        if "auth_page=" in final_url:
            send_data = self._send_signup_otp(referer=final_url)
            next_ref = str(send_data.get("continue_url") or "") if isinstance(send_data, dict) else ""
            if next_ref:
                self._verification_referer = next_ref
            page = send_data.get("page") if isinstance(send_data, dict) else None
            payload = page.get("payload") if isinstance(page, dict) else None
            mode = str(payload.get("email_verification_mode") or "") if isinstance(payload, dict) else ""
            if mode == "passwordless_signup":
                self._registration_detected = True
                if not self.auto_register:
                    raise FlowError(
                        LoginStatus.OTP_FAILED,
                        "该邮箱尚未注册 GPT 账号（passwordless_signup），且未开启自动注册",
                    )
        return landing

    # ── 未注册账号自动注册子流程 ─────────────────────────────
    def _pick_registration_password(self) -> str:
        """为新注册 GPT 账号选择合规密码（OpenAI 要求至少 12 位）。"""
        for candidate in (self.password.strip(), self.mailbox_password.strip()):
            if len(candidate) >= 12:
                return candidate
        # 自动生成 16 位强密码（含大小写字母、数字与符号），完成后回写账户库
        required = [
            secrets.choice(string.ascii_uppercase),
            secrets.choice(string.ascii_lowercase),
            secrets.choice(string.digits),
            secrets.choice("!@#$%&*"),
        ]
        alphabet = string.ascii_letters + string.digits + "!@#$%&*"
        rest = [secrets.choice(alphabet) for _ in range(12)]
        chars = required + rest
        secrets.SystemRandom().shuffle(chars)
        return "".join(chars)

    @staticmethod
    def _generate_registration_profile() -> tuple[str, str]:
        """生成合规的英文姓名与成年出生日期（YYYY-MM-DD）。"""
        rng = random.SystemRandom()
        name = f"{rng.choice(_FIRST_NAMES)} {rng.choice(_LAST_NAMES)}"
        year = rng.randint(1990, 2000)
        month = rng.randint(1, 12)
        day = rng.randint(1, 28)
        return name, f"{year:04d}-{month:02d}-{day:02d}"

    def _do_register_password(self) -> dict:
        self._check_canceled()
        self._registration_detected = True
        self._report_stage("registering_account", "检测到未注册 GPT 账号，正在创建登录密码")
        reg_password = self._pick_registration_password()
        resp = self.client.post(
            USER_REGISTER_URL,
            json={"username": self.email, "password": reg_password},
            headers=self._json_headers(CREATE_ACCOUNT_PASSWORD_PAGE_URL),
            allow_redirects=False,
        )
        self._guard_cloudflare(resp)
        self._guard_rate_limit(resp)
        data = self._parse(resp)
        self._raise_on_error(
            data,
            default_status=LoginStatus.ERROR,
            default_msg=f"创建 GPT 账号失败（HTTP {resp.status_code}）",
        )
        if resp.status_code >= 400:
            raise FlowError(LoginStatus.ERROR, f"创建 GPT 账号失败（HTTP {resp.status_code}）")
        self._newly_registered = True
        self._registered_password = reg_password
        return data

    def _do_create_account(self) -> dict:
        self._check_canceled()
        self._registration_detected = True
        self._report_stage("completing_profile", "检测到未注册 GPT 账号，正在填写注册资料")
        name, birthdate = self._generate_registration_profile()
        resp = self.client.post(
            CREATE_ACCOUNT_URL,
            json={"name": name, "birthdate": birthdate},
            headers=self._json_headers(ABOUT_YOU_PAGE_URL),
            allow_redirects=False,
        )
        self._guard_cloudflare(resp)
        self._guard_rate_limit(resp)
        data = self._parse(resp)
        self._raise_on_error(
            data,
            default_status=LoginStatus.ERROR,
            default_msg=f"提交 GPT 注册资料失败（HTTP {resp.status_code}）",
        )
        if resp.status_code >= 400:
            raise FlowError(LoginStatus.ERROR, f"提交 GPT 注册资料失败（HTTP {resp.status_code}）")
        self._newly_registered = True
        return data

    def _send_signup_otp(self, *, referer: Optional[str] = None) -> dict:
        """触发邮箱验证码（优先 GET email-otp/send，失败时回退 POST resend）。"""
        ref = referer or self._verification_referer or EMAIL_VERIFICATION_PAGE_URL
        send = self.client.get(
            EMAIL_OTP_SEND_URL,
            headers={"Accept": "application/json", "Referer": ref},
            allow_redirects=False,
        )
        self._guard_cloudflare(send)
        self._guard_rate_limit(send)
        if send.status_code < 400:
            return self._parse(send)
        resend = self.client.post(
            EMAIL_OTP_RESEND_URL,
            json={},
            headers=self._json_headers(ref),
            allow_redirects=False,
        )
        self._guard_cloudflare(resend)
        self._guard_rate_limit(resend)
        if resend.status_code >= 400:
            raise FlowError(
                LoginStatus.OTP_FAILED,
                f"发送邮箱验证码失败（HTTP {resend.status_code}）",
            )
        return self._parse(resend)

    def _register_password_in_trigger(self) -> str:
        """在邮箱基线建立后提交注册密码，并按服务端响应决定等待 OTP 或直接完成。"""
        data = self._do_register_password()
        page_type = self._page_type(data)
        continue_url = str(data.get("continue_url") or "").lower()
        if page_type == PAGE_EMAIL_OTP or LANDING_EMAIL_VERIFICATION in continue_url:
            self._report_stage("sending_otp", "账号已创建，正在请求发送邮箱验证码")
            self._send_signup_otp()
            self._landing_kind = LANDING_KIND_OTP
            return LANDING_KIND_OTP
        if page_type == PAGE_ABOUT_YOU or LANDING_ABOUT_YOU in continue_url:
            data = self._do_create_account()
            raise _PasswordFlowCompleted(data)
        if page_type == PAGE_ADD_PHONE or "/add-phone" in continue_url:
            raise FlowError(LoginStatus.CAPTCHA_REQUIRED, "OpenAI 注册流程要求绑定手机号验证，纯协议无法跳过")
        if continue_url:
            raise _PasswordFlowCompleted(data)
        self._report_stage("sending_otp", "账号已创建，正在请求发送邮箱验证码")
        self._send_signup_otp()
        self._landing_kind = LANDING_KIND_OTP
        return LANDING_KIND_OTP

    def _continue_signup_in_trigger(
        self,
        *,
        referer: str,
        signup: bool,
        final_url: str,
        landing: str,
    ) -> str:
        """落地 /create-account 或 /log-in 时调用 authorize/continue 探测真实下一步。"""
        data = self._submit_email(referer=referer, signup=signup)
        page_type = self._page_type(data)
        continue_url = str(data.get("continue_url") or "").lower()
        if page_type == PAGE_CREATE_ACCOUNT_PASSWORD or LANDING_CREATE_ACCOUNT_PASSWORD in continue_url:
            return self._register_password_in_trigger()
        if page_type == PAGE_EMAIL_OTP or LANDING_EMAIL_VERIFICATION in continue_url:
            self._report_stage("sending_otp", "正在请求 OpenAI 发送邮箱验证码")
            self._send_signup_otp()
            self._landing_kind = LANDING_KIND_OTP
            return LANDING_KIND_OTP
        if page_type == PAGE_ABOUT_YOU or LANDING_ABOUT_YOU in continue_url:
            data = self._do_create_account()
            raise _PasswordFlowCompleted(data)
        if page_type == PAGE_LOGIN_PASSWORD:
            if not self.password.strip():
                raise FlowError(
                    LoginStatus.OTP_REQUIRED,
                    "该账号要求 GPT 密码登录，当前导入未提供 GPT 密码。请补充 GPT 密码后重试。",
                )
            self._report_stage("verifying_password", "正在校验 GPT 密码")
            data = self._do_password(data)
            if self._page_type(data) == PAGE_EMAIL_OTP:
                self._report_stage("sending_otp", "密码已通过，正在请求邮箱验证码")
                self._send_password_mfa_otp()
                self._landing_kind = LANDING_KIND_OTP
                return LANDING_KIND_OTP
            raise _PasswordFlowCompleted(data)
        if page_type == PAGE_ADD_PHONE or "/add-phone" in continue_url:
            raise FlowError(LoginStatus.CAPTCHA_REQUIRED, "OpenAI 注册流程要求绑定手机号验证，纯协议无法跳过")
        if continue_url:
            raise _PasswordFlowCompleted(data)
        raise FlowError(
            LoginStatus.OTP_FAILED,
            f"未触发邮箱验证码：登录请求停留在 {final_url or landing or '未知页面'}；"
            "请稍后重试或更换代理节点",
        )

    def _drive_post_auth(self, data: dict) -> dict:
        """OTP 校验或注册推进后的收尾状态机：自动处理补填资料（about_you）或设置密码。"""
        for _ in range(_MAX_STEPS):
            page_type = self._page_type(data)
            continue_url = str(data.get("continue_url") or "").lower()
            if page_type == PAGE_ABOUT_YOU or LANDING_ABOUT_YOU in continue_url:
                if not self.auto_register:
                    raise FlowError(LoginStatus.OTP_FAILED, "该邮箱尚未完成 GPT 注册（需要填写个人资料）")
                data = self._do_create_account()
                continue
            if page_type == PAGE_CREATE_ACCOUNT_PASSWORD or LANDING_CREATE_ACCOUNT_PASSWORD in continue_url:
                if not self.auto_register:
                    raise FlowError(LoginStatus.OTP_FAILED, "该邮箱尚未完成 GPT 注册（需要设置密码）")
                data = self._do_register_password()
                continue
            if page_type == PAGE_ADD_PHONE or "/add-phone" in continue_url:
                raise FlowError(LoginStatus.CAPTCHA_REQUIRED, "OpenAI 注册流程要求绑定手机号验证，纯协议无法跳过")
            return data
        raise FlowError(LoginStatus.ERROR, "注册收尾步骤过多，流程未收敛")

    def _send_password_mfa_otp(self) -> None:
        """Trigger the email code used as a second factor after password login."""
        send = self.client.get(
            EMAIL_OTP_SEND_URL,
            headers={"Accept": "application/json", "Referer": EMAIL_VERIFICATION_PAGE_URL},
            allow_redirects=False,
        )
        self._guard_cloudflare(send)
        self._guard_rate_limit(send)
        if send.status_code < 400:
            return
        # Some password-MFA sessions expose only the resend endpoint.  Use it
        # as a fallback, while avoiding duplicate messages after a successful
        # send response.
        resend = self.client.post(
            EMAIL_OTP_RESEND_URL,
            json={},
            headers=self._json_headers(EMAIL_VERIFICATION_PAGE_URL),
            allow_redirects=False,
        )
        self._guard_cloudflare(resend)
        self._guard_rate_limit(resend)
        if resend.status_code >= 400:
            raise FlowError(
                LoginStatus.OTP_FAILED,
                f"密码校验后的邮箱验证码发送失败（HTTP {resend.status_code}）",
            )

    def _report_stage(self, stage: str, detail: str) -> None:
        if stage:
            self._last_stage = stage
        if self.stage_reporter is None:
            return
        try:
            self.stage_reporter(stage, detail)
        except Exception:  # noqa: BLE001 - 进度上报绝不能中断登录主流程
            logger.debug("[%s] 阶段进度上报失败", self.email, exc_info=True)

    @contextmanager
    def _openai_slot(self):
        """限制 OpenAI bootstrap/发码操作，但邮箱轮询期间不占用槽位。"""
        if self.openai_gate is None:
            yield
            return
        self.openai_gate.acquire()
        try:
            yield
        finally:
            self.openai_gate.release()

    @contextmanager
    def _oauth_slot(self):
        """Bound optional Codex OAuth enrichment independently of login OTP."""
        if self.oauth_gate is None:
            yield
            return
        self.oauth_gate.acquire()
        try:
            yield
        finally:
            self.oauth_gate.release()

    @staticmethod
    def _final_url(resp) -> str:
        """跟随重定向后的最终 URL（curl_cffi Response.url），取不到返回空串。"""
        return str(getattr(resp, "url", "") or "")

    @classmethod
    def _classify_landing(cls, resp) -> str:
        """按最终 URL 路径片段判定 authorize 落地页类型。"""
        url = cls._final_url(resp).lower()
        if not url:
            return LANDING_KIND_UNKNOWN
        if LANDING_ERROR in url:
            return LANDING_KIND_ERROR
        # 注意顺序：子路径必须先于父路径判定
        if LANDING_CREATE_ACCOUNT_PASSWORD in url:
            return LANDING_KIND_CREATE_PASSWORD
        if LANDING_CREATE_ACCOUNT in url:
            return LANDING_KIND_CREATE_ACCOUNT
        if LANDING_ABOUT_YOU in url:
            return LANDING_KIND_ABOUT_YOU
        if LANDING_PASSWORD in url:
            return LANDING_KIND_PASSWORD
        if LANDING_EMAIL_VERIFICATION in url:
            return LANDING_KIND_OTP
        if LANDING_LOGIN in url:
            return LANDING_KIND_LOGIN
        return LANDING_KIND_UNKNOWN

    # ── 密码分支（可选）──────────────────────────────────────
    def _do_password(self, _page_data: Optional[dict] = None) -> dict:
        self._check_canceled()
        resp = self.client.post(
            PASSWORD_VERIFY_URL,
            json={"password": self.password},
            headers=self._json_headers(LOGIN_PASSWORD_PAGE_URL),
            allow_redirects=False,
        )
        self._guard_cloudflare(resp)
        self._guard_rate_limit(resp)
        if resp.status_code == 401:
            raise FlowError(LoginStatus.INVALID_CREDENTIALS, "邮箱或密码错误")
        data = self._parse(resp)
        self._raise_on_error(data, default_status=LoginStatus.INVALID_CREDENTIALS,
                             default_msg="密码校验失败")
        return data

    def _check_canceled(self) -> None:
        if self.should_cancel and self.should_cancel():
            raise FlowError(LoginStatus.CANCELED, "任务已取消")

    # ── 步骤 6：跟随终态 continue_url 回到 chatgpt.com ──────
    def _follow_continue(self, data: dict) -> None:
        current_data = data
        for _ in range(_MAX_STEPS):
            continue_url = str(current_data.get("continue_url") or "")
            if not continue_url:
                return
            resp = self.client.get(continue_url, allow_redirects=True)
            self._guard_cloudflare(resp)
            landed = self._final_url(resp).lower()
            if LANDING_ABOUT_YOU in landed and self.auto_register:
                current_data = self._drive_post_auth(self._do_create_account())
                continue
            if LANDING_CREATE_ACCOUNT_PASSWORD in landed and self.auto_register:
                current_data = self._drive_post_auth(self._do_register_password())
                continue
            if "/add-phone" in landed:
                raise FlowError(LoginStatus.CAPTCHA_REQUIRED, "OpenAI 注册流程要求绑定手机号验证，纯协议无法跳过")
            if LANDING_ERROR in landed:
                raise FlowError(LoginStatus.RATE_LIMITED, f"登录/注册回调跳转到错误页（被风控或会话失效）：{self._final_url(resp)}")
            return

    # ── 步骤 7：取 session（accessToken + refreshCookie）────
    def _get_session(self) -> LoginCredentials:
        resp = self.client.get(SESSION_URL, headers={"Accept": "application/json"})
        self._guard_cloudflare(resp)
        if resp.status_code != 200:
            raise FlowError(LoginStatus.ERROR, f"获取 session 失败：HTTP {resp.status_code}")
        try:
            data = resp.json()
        except Exception as exc:  # noqa: BLE001
            raise FlowError(LoginStatus.ERROR, f"session 响应解析失败：{exc}") from exc

        access_token = str(data.get("accessToken") or "") if isinstance(data, dict) else ""
        if not access_token:
            raise FlowError(LoginStatus.ERROR, "登录成功但 session 未返回 accessToken")

        session_token = self._read_session_cookie()
        claims = parse_jwt_payload(access_token)
        auth = claims.get("https://api.openai.com/auth", {}) if isinstance(claims, dict) else {}
        user = data.get("user", {}) if isinstance(data, dict) else {}

        return LoginCredentials(
            email=str(user.get("email") or self.email),
            access_token=access_token,
            session_token=session_token,
            expires=str(data.get("expires") or ""),
            account_id=str(auth.get("chatgpt_account_id") or "") if isinstance(auth, dict) else "",
            user_id=str(auth.get("user_id") or auth.get("chatgpt_user_id") or "")
            if isinstance(auth, dict)
            else "",
            plan_type=str(auth.get("chatgpt_plan_type") or "free")
            if isinstance(auth, dict)
            else "free",
        )

    def _read_session_cookie(self) -> str:
        """读取 NextAuth/Auth.js 会话 Cookie（支持服务端分片）。"""
        for cookie_name in SESSION_COOKIE_NAMES:
            token = self.client.get_cookie(cookie_name)
            if token:
                return token
            parts = []
            for i in range(16):
                chunk = self.client.get_cookie(f"{cookie_name}.{i}")
                if not chunk:
                    break
                parts.append(chunk)
            if parts:
                return "".join(parts)
        return ""

    # ── 解析/校验辅助 ────────────────────────────────────────
    @staticmethod
    def _parse(resp) -> dict:
        try:
            data = resp.json()
            return data if isinstance(data, dict) else {}
        except Exception:  # noqa: BLE001
            return {}

    @staticmethod
    def _page_type(data: dict) -> Optional[str]:
        page = data.get("page") if isinstance(data, dict) else None
        return page.get("type") if isinstance(page, dict) else None

    def _raise_on_error(self, data: dict, default_status: LoginStatus, default_msg: str) -> None:
        error = data.get("error") if isinstance(data, dict) else None
        if not error:
            return
        code = ""
        message = default_msg
        if isinstance(error, dict):
            code = str(error.get("code") or "")
            message = str(error.get("message") or default_msg)
        low = f"{code} {message}".lower()
        if code == "invalid_username_or_password" or ("password" in low and "invalid" in low):
            raise FlowError(LoginStatus.INVALID_CREDENTIALS, "邮箱或密码错误")
        if any(k in low for k in ("unsupported_country", "country_not_supported", "region_not_supported", "not available in your country", "unsupported region")):
            raise FlowError(LoginStatus.ERROR, f"当前代理出口地区不支持 OpenAI 注册/登录，请切换美/日/新等支持地区代理：{message}")
        if any(k in low for k in ("signup_disabled", "account_creation_disabled", "user_creation_disabled", "signup is currently unavailable", "identity_provider_not_allowed")):
            raise FlowError(LoginStatus.ERROR, f"当前代理 IP 触发 OpenAI 限制注册，请更换干净住宅/静态代理节点：{message}")
        if any(k in low for k in ("account_deactivated", "user_deactivated", "deactivated", "suspended", "banned", "account_deleted")):
            raise FlowError(LoginStatus.INVALID_CREDENTIALS, f"该 GPT 账号已被 OpenAI 停用或封禁：{message}")
        if any(k in low for k in ("phone_verification", "add_phone", "phone_required")):
            raise FlowError(LoginStatus.CAPTCHA_REQUIRED, f"OpenAI 注册流程要求绑定手机号验证，纯协议无法跳过：{message}")
        if any(k in low for k in ("expired_code", "invalid_code", "incorrect_code", "wrong_code", "otp_invalid")):
            raise FlowError(LoginStatus.OTP_FAILED, f"邮箱验证码无效或已过期，请重试：{message}")
        if any(k in low for k in ("session_expired", "invalid_state", "state_mismatch", "login_session_expired")):
            raise FlowError(LoginStatus.ERROR, f"OpenAI 登录会话已过期（超时），请重试：{message}")
        if "rate" in low or "too many" in low:
            raise FlowError(LoginStatus.RATE_LIMITED, f"被限流：{message}")
        if "captcha" in low or "arkose" in low or "sentinel" in low:
            raise FlowError(LoginStatus.CAPTCHA_REQUIRED, f"触发人机验证：{message}")
        raise FlowError(default_status, message)

    def _json_headers(self, referer: str) -> dict[str, str]:
        return {
            "Accept": "application/json",
            "Content-Type": "application/json",
            "Origin": AUTH_BASE,
            "Referer": referer,
        }

    @staticmethod
    def _safe_text(resp) -> str:
        try:
            return resp.text or ""
        except Exception:  # noqa: BLE001
            return ""

    def _guard_cloudflare(self, resp) -> None:
        mitigated = resp.headers.get("cf-mitigated", "")
        if mitigated == "challenge" or (
            resp.status_code == 403 and "just a moment" in self._safe_text(resp).lower()
        ):
            raise FlowError(
                LoginStatus.CLOUDFLARE_BLOCKED,
                "OpenAI 暂时要求浏览器验证：当前代理出口或请求频率触发 Cloudflare 挑战；"
                "请降低导入并发，等待 1–3 分钟后重试，或切换代理节点",
            )

    def _guard_rate_limit(self, resp) -> None:
        if resp.status_code == 429:
            raise FlowError(LoginStatus.RATE_LIMITED, "被限流（HTTP 429），建议降低频率或换代理")
