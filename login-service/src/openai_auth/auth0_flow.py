"""OpenAI Auth0 / NextAuth 多步登录流程。

流程（Web 会话目标，产出 accessToken + NextAuth session cookie）：
  1. GET  /api/auth/csrf                      取 csrfToken
  2. POST /api/auth/signin/auth0              取 authorize 跳转 URL
  3. GET  authorize URL（跟随跳转）           落到登录页，提取 state
  4. POST /u/login/identifier                 提交邮箱
  5. POST /u/login/password                   提交密码
  6. （可选）邮箱 OTP 挑战：取码并提交
  7. 跟随 /authorize/resume → callback        回到 chatgpt.com
  8. GET  /api/auth/session                   取 accessToken；读取 session cookie

说明：OpenAI 风控与挑战端点会变化。identifier/password 为稳定基线；
OTP/Arkose/Cloudflare 的具体端点需在真实测试中校准（见 docstring 内 TODO）。
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Callable, Optional
from urllib.parse import parse_qs, urlparse

from .auth_client import AuthHttpClient, parse_jwt_payload
from .constants import (
    AUTH_BASE,
    CSRF_URL,
    LOGIN_IDENTIFIER_PATH,
    LOGIN_PASSWORD_PATH,
    SESSION_COOKIE_NAME,
    SESSION_URL,
    SIGNIN_AUTH0_URL,
)
from .models import LoginCredentials, LoginStatus

# OTP 取码回调：返回验证码字符串或 None
OtpProvider = Callable[[], Optional[str]]


@dataclass
class FlowOutcome:
    """流程内部结果，供 service 映射为 LoginResult。"""

    status: LoginStatus
    credentials: Optional[LoginCredentials] = None
    otp_code: Optional[str] = None
    error: Optional[str] = None


# ── 控制流异常 ───────────────────────────────────────────────
class FlowError(Exception):
    def __init__(self, status: LoginStatus, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.message = message


class Auth0LoginFlow:
    """单账户登录流程。"""

    def __init__(
        self,
        client: AuthHttpClient,
        email: str,
        password: str,
        otp_provider: Optional[OtpProvider] = None,
    ) -> None:
        self.client = client
        self.email = email
        self.password = password
        self.otp_provider = otp_provider

    # ── 顶层编排 ─────────────────────────────────────────────
    def login(self) -> FlowOutcome:
        try:
            csrf = self._get_csrf()
            authorize_url = self._signin(csrf)
            state = self._follow_authorize(authorize_url)
            self._submit_email(state)
            resume_location = self._submit_password(state)
            otp_code = None
            if resume_location is None:
                # 未直接拿到 resume，可能进入 OTP/挑战分支
                resume_location, otp_code = self._handle_challenge(state)
            self._resume(resume_location)
            credentials = self._get_session()
            return FlowOutcome(
                status=LoginStatus.SUCCESS,
                credentials=credentials,
                otp_code=otp_code,
            )
        except FlowError as exc:
            return FlowOutcome(status=exc.status, error=exc.message)

    # ── 步骤 1：CSRF ─────────────────────────────────────────
    def _get_csrf(self) -> str:
        resp = self.client.get(
            CSRF_URL, headers={"Accept": "application/json", "Referer": f"{AUTH_BASE}/"}
        )
        self._guard_cloudflare(resp)
        if resp.status_code != 200:
            raise FlowError(LoginStatus.ERROR, f"获取 CSRF 失败：HTTP {resp.status_code}")
        try:
            token = str(resp.json().get("csrfToken") or "")
        except Exception as exc:  # noqa: BLE001
            raise FlowError(LoginStatus.ERROR, f"CSRF 响应解析失败：{exc}") from exc
        if not token:
            raise FlowError(LoginStatus.ERROR, "CSRF 响应缺少 csrfToken")
        return token

    # ── 步骤 2：发起 Auth0 登录 ─────────────────────────────
    def _signin(self, csrf_token: str) -> str:
        resp = self.client.post(
            SIGNIN_AUTH0_URL,
            data={"callbackUrl": "/", "csrfToken": csrf_token, "json": "true"},
            headers={
                "Accept": "application/json",
                "Content-Type": "application/x-www-form-urlencoded",
            },
            allow_redirects=False,
        )
        self._guard_cloudflare(resp)
        self._guard_rate_limit(resp)
        try:
            url = str(resp.json().get("url") or "")
        except Exception:
            url = ""
        if not url:
            raise FlowError(LoginStatus.ERROR, f"未取得 authorize URL（HTTP {resp.status_code}）")
        if "error" in url.lower():
            raise FlowError(LoginStatus.RATE_LIMITED, f"发起登录被限流/拒绝：{url}")
        return url

    # ── 步骤 3：跟随 authorize，提取 state ──────────────────
    def _follow_authorize(self, authorize_url: str) -> str:
        resp = self.client.get(authorize_url, allow_redirects=True)
        self._guard_cloudflare(resp)
        state = self._extract_state(str(resp.url))
        if not state:
            # 有时 state 在中间跳转，尝试从响应文本兜底
            raise FlowError(
                LoginStatus.ERROR, "未能从 authorize 跳转中提取 state（可能触发风控或流程变更）"
            )
        return state

    # ── 步骤 4：提交邮箱 ─────────────────────────────────────
    def _submit_email(self, state: str) -> None:
        url = f"{AUTH_BASE}{LOGIN_IDENTIFIER_PATH}?state={state}"
        resp = self.client.post(
            url,
            data={
                "state": state,
                "username": self.email,
                "js-available": "true",
                "webauthn-available": "false",
                "is-brave": "false",
                "webauthn-platform-available": "false",
                "action": "default",
            },
            headers=self._auth_form_headers(url),
            allow_redirects=False,
        )
        self._guard_cloudflare(resp)
        self._guard_rate_limit(resp)
        if resp.status_code not in (200, 302):
            raise FlowError(LoginStatus.INVALID_CREDENTIALS, "邮箱地址被拒绝或非法")

    # ── 步骤 5：提交密码 ─────────────────────────────────────
    def _submit_password(self, state: str) -> Optional[str]:
        """返回 resume 的 Location；若进入挑战分支返回 None。"""
        url = f"{AUTH_BASE}{LOGIN_PASSWORD_PATH}?state={state}"
        resp = self.client.post(
            url,
            data={
                "state": state,
                "username": self.email,
                "password": self.password,
                "action": "default",
            },
            headers=self._auth_form_headers(url),
            allow_redirects=False,
        )
        self._guard_cloudflare(resp)
        self._guard_rate_limit(resp)

        if resp.status_code == 400:
            raise FlowError(LoginStatus.INVALID_CREDENTIALS, "邮箱或密码错误")

        location = resp.headers.get("location", "")
        if resp.status_code == 302 and location.startswith("/authorize/resume"):
            return location

        # 非 resume：可能是 OTP/邮箱验证挑战
        body = self._safe_text(resp)
        if self._looks_like_captcha(body):
            raise FlowError(LoginStatus.CAPTCHA_REQUIRED, "触发 Arkose/FunCaptcha 验证")
        return None

    # ── 步骤 6：处理邮箱 OTP 挑战（需 otp_provider）─────────
    def _handle_challenge(self, state: str) -> tuple[str, Optional[str]]:
        """尝试处理邮箱验证码挑战。

        TODO(实测校准)：OpenAI 邮箱验证挑战的具体端点与表单字段需在真实
        登录时抓包确认（常见形如 /u/mfa-email-challenge 或 email code 页）。
        当前实现：若提供 otp_provider 则取码并按通用字段提交，失败则上报。
        """
        if self.otp_provider is None:
            raise FlowError(LoginStatus.OTP_REQUIRED, "需要邮箱验证码，但未配置取码能力")

        code = self.otp_provider()
        if not code:
            raise FlowError(LoginStatus.OTP_FAILED, "未能从邮箱获取验证码（超时或未识别）")

        # 通用尝试：提交验证码（端点/字段名以实测为准）
        url = f"{AUTH_BASE}/u/mfa-email-challenge?state={state}"
        resp = self.client.post(
            url,
            data={"state": state, "code": code, "action": "default"},
            headers=self._auth_form_headers(url),
            allow_redirects=False,
        )
        self._guard_cloudflare(resp)
        location = resp.headers.get("location", "")
        if resp.status_code == 302 and location.startswith("/authorize/resume"):
            return location, code
        raise FlowError(
            LoginStatus.OTP_FAILED,
            f"提交验证码后未进入 resume（HTTP {resp.status_code}），需按实测校准端点",
        )

    # ── 步骤 7：跟随 resume 回到 chatgpt.com ────────────────
    def _resume(self, location: str) -> None:
        url = location if location.startswith("http") else f"{AUTH_BASE}{location}"
        resp = self.client.get(url, allow_redirects=True)
        self._guard_cloudflare(resp)
        if resp.status_code not in (200, 302):
            raise FlowError(LoginStatus.ERROR, f"resume 跳转失败：HTTP {resp.status_code}")

    # ── 步骤 8：取 session（accessToken + cookie）───────────
    def _get_session(self) -> LoginCredentials:
        resp = self.client.get(SESSION_URL, headers={"Accept": "application/json"})
        self._guard_cloudflare(resp)
        if resp.status_code != 200:
            raise FlowError(LoginStatus.ERROR, f"获取 session 失败：HTTP {resp.status_code}")
        try:
            data = resp.json()
        except Exception as exc:  # noqa: BLE001
            raise FlowError(LoginStatus.ERROR, f"session 响应解析失败：{exc}") from exc

        access_token = str(data.get("accessToken") or "")
        if not access_token:
            raise FlowError(LoginStatus.ERROR, "登录成功但 session 未返回 accessToken")

        session_token = self.client.get_cookie(SESSION_COOKIE_NAME)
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

    # ── 辅助 ─────────────────────────────────────────────────
    @staticmethod
    def _extract_state(url: str) -> str:
        query = urlparse(url).query
        values = parse_qs(query).get("state", [])
        return values[0] if values else ""

    def _auth_form_headers(self, referer: str) -> dict[str, str]:
        return {
            "Content-Type": "application/x-www-form-urlencoded",
            "Origin": AUTH_BASE,
            "Referer": referer,
        }

    @staticmethod
    def _safe_text(resp) -> str:
        try:
            return resp.text or ""
        except Exception:  # noqa: BLE001
            return ""

    @staticmethod
    def _looks_like_captcha(body: str) -> bool:
        low = body.lower()
        return "arkose" in low or "funcaptcha" in low or "enforcement" in low

    def _guard_cloudflare(self, resp) -> None:
        mitigated = resp.headers.get("cf-mitigated", "")
        if mitigated == "challenge" or (
            resp.status_code == 403 and "just a moment" in self._safe_text(resp).lower()
        ):
            raise FlowError(
                LoginStatus.CLOUDFLARE_BLOCKED,
                "被 Cloudflare 挑战拦截（需浏览器/打码降级方案）",
            )

    def _guard_rate_limit(self, resp) -> None:
        if resp.status_code == 429:
            raise FlowError(LoginStatus.RATE_LIMITED, "被限流（HTTP 429），建议降低频率或换代理")
