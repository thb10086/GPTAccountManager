"""未注册 GPT 账号自动注册流程单元测试（覆盖全部 OpenAI 落地页与状态机分支）。"""
from __future__ import annotations

import base64
import json
import re

import pytest

from src.openai_auth.auth0_flow import Auth0LoginFlow
from src.openai_auth.models import LoginStatus

_AUTHORIZE_URL = (
    "https://auth.openai.com/api/accounts/authorize"
    "?client_id=app_x&screen_hint=login_or_signup&login_hint=new%40outlook.com&state=st"
)


def _fake_jwt() -> str:
    def seg(d: dict) -> str:
        return base64.urlsafe_b64encode(json.dumps(d).encode()).rstrip(b"=").decode()

    payload = {
        "https://api.openai.com/auth": {
            "chatgpt_account_id": "acc-new-1",
            "user_id": "user-new-1",
            "chatgpt_plan_type": "free",
        }
    }
    return f"{seg({'alg': 'none'})}.{seg(payload)}.sig"


class _Resp:
    def __init__(self, status=200, data=None, text="", url=""):
        self.status_code = status
        self._data = data if data is not None else {}
        self.text = text
        self.headers = {}
        self.url = url

    def json(self):
        return self._data


class SignupFakeClient:
    """可编程模拟 OpenAI 未注册邮箱在各阶段的真实响应。"""

    def __init__(
        self,
        *,
        authorize_landing: str,
        continue_response: dict | None = None,
        register_response: dict | None = None,
        validate_response: dict | None = None,
        callback_landing: str = "https://chatgpt.com/",
        create_account_response: dict | None = None,
    ):
        self.authorize_landing = authorize_landing
        self.continue_response = continue_response if continue_response is not None else {}
        self.register_response = register_response if register_response is not None else {
            "page": {"type": "email_otp_verification"},
            "continue_url": "https://auth.openai.com/email-verification",
        }
        self.validate_response = validate_response if validate_response is not None else {
            "page": {"type": "about_you"},
            "continue_url": "https://auth.openai.com/about-you",
        }
        self.callback_landing = callback_landing
        self.create_account_response = create_account_response if create_account_response is not None else {
            "continue_url": "https://chatgpt.com/api/auth/callback/openai?code=registered"
        }
        self.calls: list[tuple[str, str]] = []
        self.register_body: dict | None = None
        self.create_account_body: dict | None = None
        self.validate_body: dict | None = None
        self._callback_count = 0

    def get(self, url, **_kw):
        self.calls.append(("GET", url))
        if "/api/auth/providers" in url:
            return _Resp(200, {})
        if "/api/auth/csrf" in url:
            return _Resp(200, {"csrfToken": "csrf-1"})
        if "/api/accounts/authorize" in url:
            return _Resp(200, {}, url=self.authorize_landing)
        if "/email-otp/send" in url:
            return _Resp(200, {"success": True})
        if "/callback/" in url or "/continue-onboarding" in url:
            self._callback_count += 1
            if self._callback_count == 1:
                return _Resp(200, {}, url=self.callback_landing)
            return _Resp(200, {}, url="https://chatgpt.com/")
        if "/api/auth/session" in url:
            return _Resp(
                200,
                {
                    "accessToken": _fake_jwt(),
                    "user": {"email": "new@outlook.com", "name": "Alex Miller"},
                    "expires": "2026-12-30T00:00:00Z",
                },
            )
        return _Resp(200, {})

    def post(self, url, data=None, json=None, **_kw):
        self.calls.append(("POST", url))
        if "/api/auth/signin/" in url:
            return _Resp(200, {"url": _AUTHORIZE_URL})
        if "authorize/continue" in url:
            return _Resp(200, self.continue_response)
        if "user/register" in url:
            self.register_body = json
            return _Resp(200, self.register_response)
        if "email-otp/validate" in url:
            self.validate_body = json
            return _Resp(200, self.validate_response)
        if "create_account" in url:
            self.create_account_body = json
            return _Resp(200, self.create_account_response)
        return _Resp(200, {})

    def get_cookie(self, _name):
        return "session-cookie-new-account"


def test_passwordless_signup_completes_about_you_after_otp():
    """免密注册路径：authorize -> /email-verification -> OTP -> about_you -> create_account -> session。"""
    client = SignupFakeClient(
        authorize_landing="https://auth.openai.com/email-verification",
        validate_response={"page": {"type": "about_you"}, "continue_url": "https://auth.openai.com/about-you"},
    )
    stages: list[str] = []

    def otp_provider(trigger):
        trigger()
        return "778899"

    outcome = Auth0LoginFlow(
        client,
        "new@outlook.com",
        "",
        otp_provider,
        stage_reporter=lambda s, _d: stages.append(s),
    ).login()

    assert outcome.status == LoginStatus.SUCCESS
    assert outcome.credentials is not None
    assert outcome.credentials.newly_registered is True
    assert outcome.credentials.access_token
    assert outcome.credentials.session_token == "session-cookie-new-account"
    assert client.validate_body == {"code": "778899"}
    assert client.create_account_body is not None
    assert len(client.create_account_body["name"].split()) == 2
    assert re.match(r"^(199\d|2000)-\d{2}-\d{2}$", client.create_account_body["birthdate"])
    assert "completing_profile" in stages


def test_password_first_signup_registers_sends_otp_and_completes_profile():
    """未注册账号直接落到 /create-account/password：先在邮箱基线后建密码、发码、验码、补资料。"""
    client = SignupFakeClient(authorize_landing="https://auth.openai.com/create-account/password")
    events: list[str] = []

    def otp_provider(trigger):
        events.append("baseline_ready")
        trigger()
        events.append("poll_code")
        return "223344"

    outcome = Auth0LoginFlow(
        client,
        "new@outlook.com",
        "",
        otp_provider,
        mailbox_password="shortpw",  # 不足 12 位时应自动生成合规强密码
    ).login()

    assert outcome.status == LoginStatus.SUCCESS
    assert outcome.credentials is not None
    assert outcome.credentials.newly_registered is True
    assert len(outcome.credentials.registered_password) >= 12
    assert client.register_body == {
        "username": "new@outlook.com",
        "password": outcome.credentials.registered_password,
    }
    assert any("email-otp/send" in url for _m, url in client.calls)
    assert client.validate_body == {"code": "223344"}
    assert client.create_account_body is not None
    assert events == ["baseline_ready", "poll_code"]


def test_password_signup_reuses_mailbox_password_when_12_plus_chars():
    client = SignupFakeClient(authorize_landing="https://auth.openai.com/create-account/password")

    outcome = Auth0LoginFlow(
        client,
        "new@outlook.com",
        "",
        lambda trigger: (trigger(), "112233")[1],
        mailbox_password="StrongMailboxPass2026!",
    ).login()

    assert outcome.status == LoginStatus.SUCCESS
    assert outcome.credentials is not None
    assert outcome.credentials.registered_password == "StrongMailboxPass2026!"
    assert client.register_body["password"] == "StrongMailboxPass2026!"


def test_create_account_landing_calls_authorize_continue_and_registers():
    """落地 /create-account 时通过 authorize/continue 进入注册密码页并完成全流程。"""
    client = SignupFakeClient(
        authorize_landing="https://auth.openai.com/create-account",
        continue_response={"page": {"type": "create_account_password"}},
    )

    outcome = Auth0LoginFlow(
        client,
        "new@outlook.com",
        "",
        lambda trigger: (trigger(), "445566")[1],
    ).login()

    assert outcome.status == LoginStatus.SUCCESS
    assert outcome.credentials is not None
    assert outcome.credentials.newly_registered is True
    assert any("authorize/continue" in url for _m, url in client.calls)
    assert any("user/register" in url for _m, url in client.calls)
    assert any("create_account" in url for _m, url in client.calls)


def test_follow_continue_redirect_to_about_you_completes_registration():
    """validate 未返回 page.type，但跟随 continue_url 302 落到 /about-you 时仍自动补齐资料。"""
    client = SignupFakeClient(
        authorize_landing="https://auth.openai.com/email-verification",
        validate_response={"continue_url": "https://auth.openai.com/continue-onboarding"},
        callback_landing="https://auth.openai.com/about-you",
    )

    outcome = Auth0LoginFlow(
        client,
        "new@outlook.com",
        "",
        lambda trigger: (trigger(), "667788")[1],
    ).login()

    assert outcome.status == LoginStatus.SUCCESS
    assert outcome.credentials is not None
    assert outcome.credentials.newly_registered is True
    assert client.create_account_body is not None


def test_phone_verification_gate_surfaces_clear_captcha_required():
    """遇到手机号验证门禁时明确返回 CAPTCHA_REQUIRED，不盲目重试或绕过。"""
    client = SignupFakeClient(
        authorize_landing="https://auth.openai.com/email-verification",
        validate_response={"page": {"type": "add_phone"}, "continue_url": "https://auth.openai.com/add-phone"},
    )

    outcome = Auth0LoginFlow(
        client,
        "new@outlook.com",
        "",
        lambda trigger: (trigger(), "990011")[1],
    ).login()

    assert outcome.status == LoginStatus.CAPTCHA_REQUIRED
    assert "手机号" in (outcome.error or "")


def test_auto_register_disabled_rejects_signup_landing():
    client = SignupFakeClient(authorize_landing="https://auth.openai.com/create-account/password")

    outcome = Auth0LoginFlow(
        client,
        "new@outlook.com",
        "",
        lambda trigger: (trigger(), "123456")[1],
        auto_register=False,
    ).login()

    assert outcome.status == LoginStatus.OTP_FAILED
    assert client.register_body is None


def test_landing_classification_includes_signup_pages():
    flow = Auth0LoginFlow(
        SignupFakeClient(authorize_landing="https://auth.openai.com/create-account"),
        "new@outlook.com",
        "",
    )
    assert flow._classify_landing(_Resp(url="https://auth.openai.com/create-account/password")) == "create_account_password"
    assert flow._classify_landing(_Resp(url="https://auth.openai.com/create-account")) == "create_account"
    assert flow._classify_landing(_Resp(url="https://auth.openai.com/about-you")) == "about_you"


def test_auth_page_email_verification_explicitly_calls_email_otp_send():
    """新版 auth.openai.com 落地 /email-verification?auth_page=... 时必须调用 GET email-otp/send。"""
    client = SignupFakeClient(
        authorize_landing="https://auth.openai.com/email-verification?auth_page=live_token_123",
        validate_response={"page": {"type": "about_you"}, "continue_url": "https://auth.openai.com/about-you"},
    )
    outcome = Auth0LoginFlow(
        client,
        "new@outlook.com",
        "",
        lambda trigger: (trigger(), "512345")[1],
    ).login()

    assert outcome.status == LoginStatus.SUCCESS
    assert outcome.credentials is not None
    assert outcome.credentials.newly_registered is True
    assert outcome.registration_status == "newly_registered"
    assert outcome.credentials.registration_status == "newly_registered"
    assert any("email-otp/send" in url for _m, url in client.calls)


def test_existing_account_login_reports_existing_registration_status():
    """已有账号仅通过 OTP 登录并直达 session 时，明确标记为 existing。"""
    client = SignupFakeClient(
        authorize_landing="https://auth.openai.com/email-verification",
        validate_response={"continue_url": "https://chatgpt.com/api/auth/callback/openai?code=ok"},
    )
    outcome = Auth0LoginFlow(
        client,
        "existing@outlook.com",
        "",
        lambda trigger: (trigger(), "112233")[1],
    ).login()

    assert outcome.status == LoginStatus.SUCCESS
    assert outcome.registration_status == "existing"
    assert outcome.credentials is not None
    assert outcome.credentials.newly_registered is False
    assert outcome.credentials.registration_status == "existing"


def test_unsupported_country_and_signup_disabled_surface_actionable_errors():
    flow = Auth0LoginFlow(
        SignupFakeClient(authorize_landing="https://auth.openai.com/email-verification"),
        "geo@outlook.com",
        "",
    )
    with pytest.raises(Exception) as exc1:
        flow._raise_on_error(
            {"error": {"code": "unsupported_country", "message": "Service not available in your country"}},
            LoginStatus.ERROR,
            "fallback",
        )
    assert "不支持 OpenAI" in str(exc1.value)

    with pytest.raises(Exception) as exc2:
        flow._raise_on_error(
            {"error": {"code": "signup_disabled", "message": "Signup is currently unavailable"}},
            LoginStatus.ERROR,
            "fallback",
        )
    assert "限制注册" in str(exc2.value)
