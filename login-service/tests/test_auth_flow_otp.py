"""OTP 登录流程回归测试（用 FakeClient 替换 HTTP，不触网）。

锁定 2026-08 抓包修复的关键契约：
- signin 请求必须带 login_hint(邮箱) + screen_hint=login_or_signup；
- 发码由 GET authorize 触发，且必须发生在 otp_provider 的 trigger 内
  （即建立邮箱基线之后），不能在 bootstrap 阶段提前发码；
- 校验用 POST /email-otp/validate {"code": ...}；
- 不再调用 POST /authorize/continue 或 email-otp/send|resend。
"""
import base64
import json

from src.openai_auth.auth0_flow import Auth0LoginFlow
from src.openai_auth.constants import SCREEN_HINT_LOGIN
from src.openai_auth.models import LoginStatus

_AUTHORIZE_URL = (
    "https://auth.openai.com/api/accounts/authorize"
    "?client_id=app_x&screen_hint=login_or_signup&login_hint=u%40mail.com&state=st"
)


def _fake_jwt() -> str:
    def seg(d: dict) -> str:
        return base64.urlsafe_b64encode(json.dumps(d).encode()).rstrip(b"=").decode()

    payload = {
        "https://api.openai.com/auth": {
            "chatgpt_account_id": "acc-1",
            "user_id": "user-1",
            "chatgpt_plan_type": "pro",
        }
    }
    return f"{seg({'alg': 'none'})}.{seg(payload)}.sig"


class _Resp:
    def __init__(self, status=200, data=None, text="", url=""):
        self.status_code = status
        self._data = data if data is not None else {}
        self.text = text
        self.headers = {}
        # curl_cffi Response.url：跟随重定向后的最终 URL，供落地页判定
        self.url = url

    def json(self):
        return self._data


# GET authorize 跟随重定向后的最终落地页（免密账户落到 email-verification）
_LANDING_OTP = "https://auth.openai.com/email-verification"
_LANDING_PASSWORD = "https://auth.openai.com/log-in/password"


class FakeClient:
    """按 URL 路由的假 HTTP 客户端，记录调用序列供断言。

    authorize_landing 控制 GET authorize 的最终落地页，用于模拟免密账户
    （email-verification）与密码主账户（log-in/password）两种真实分支。
    """

    def __init__(self, authorize_landing: str = _LANDING_OTP, fail_providers: bool = False, password_mfa: bool = False):
        self.calls: list[tuple[str, str]] = []
        self.signin_url = ""
        self.validate_body = None
        self.authorize_landing = authorize_landing
        self.password_mfa = password_mfa
        # 模拟 bootstrap 首个请求网络失败（如无法连通 chatgpt.com:443）
        self.fail_providers = fail_providers

    def get(self, url, **_kw):
        self.calls.append(("GET", url))
        if "/api/auth/providers" in url:
            if self.fail_providers:
                raise RuntimeError("curl: (28) Failed to connect to chatgpt.com:443")
            return _Resp(200, {})
        if "/api/auth/csrf" in url:
            return _Resp(200, {"csrfToken": "csrf-xyz"})
        if "/api/accounts/authorize" in url:
            # 发码副作用（302 跟随后落 email-verification 或密码页）
            return _Resp(200, {}, url=self.authorize_landing)
        if "/callback/" in url:
            return _Resp(200, {})
        if "/api/auth/session" in url:
            return _Resp(200, {
                "accessToken": _fake_jwt(),
                "user": {"email": "u@mail.com", "name": "U"},
                "expires": "2026-11-07T00:00:00Z",
            })
        return _Resp(200, {})

    def post(self, url, data=None, json=None, **_kw):
        self.calls.append(("POST", url))
        if "/api/auth/signin/" in url:
            self.signin_url = url
            return _Resp(200, {"url": _AUTHORIZE_URL})
        if "authorize/continue" in url:
            if self.authorize_landing == _LANDING_PASSWORD:
                return _Resp(200, {"page": {"type": "login_password"}})
            return _Resp(200, {})
        if "password/verify" in url:
            if self.password_mfa:
                return _Resp(200, {"page": {"type": "email_otp_verification"}})
            return _Resp(200, {"continue_url": "https://chatgpt.com/api/auth/callback/openai?code=pwd"})
        if "email-otp/validate" in url:
            self.validate_body = json
            return _Resp(200, {"continue_url": "https://chatgpt.com/api/auth/callback/openai?code=c"})
        if "email-otp/resend" in url:
            return _Resp(200, {})
        return _Resp(200, {})

    def get_cookie(self, _name):
        return "refresh-cookie-value"


def test_otp_login_uses_login_hint_and_authorize_send():
    client = FakeClient()
    trigger_seen = {"authorize_before_return": False}
    stages: list[str] = []

    def fake_otp_provider(trigger):
        # 建立基线后由 trigger 发码：调用前 authorize 不应出现，调用后应出现
        before = any("/authorize" in u for _m, u in client.calls)
        trigger()
        after = any("/authorize" in u for _m, u in client.calls)
        trigger_seen["authorize_before_return"] = (not before) and after
        return "123456"

    flow = Auth0LoginFlow(
        client,
        "u@mail.com",
        "",
        fake_otp_provider,
        stage_reporter=lambda stage, _detail: stages.append(stage),
    )
    outcome = flow.login()

    assert outcome.status == LoginStatus.SUCCESS
    assert outcome.otp_code == "123456"
    assert outcome.credentials is not None
    assert outcome.credentials.access_token
    assert outcome.credentials.session_token == "refresh-cookie-value"
    assert outcome.credentials.plan_type == "pro"

    # 契约 1：signin 带 login_hint + screen_hint
    assert "login_hint=u%40mail.com" in client.signin_url
    assert f"screen_hint={SCREEN_HINT_LOGIN}" in client.signin_url

    # 契约 2：发码（GET authorize）发生在 trigger 内（基线之后）
    assert trigger_seen["authorize_before_return"] is True
    assert stages.index("connecting_mailbox") < stages.index("sending_otp")
    assert stages.index("sending_otp") < stages.index("waiting_otp")
    assert stages.index("waiting_otp") < stages.index("validating_otp")
    assert stages.index("validating_otp") < stages.index("fetching_session")


def test_web_login_keeps_oauth_optional_for_legacy_callers():
    client = FakeClient()

    def fake_otp_provider(trigger):
        trigger()
        return "123456"

    outcome = Auth0LoginFlow(client, "u@mail.com", "", fake_otp_provider).login()

    assert outcome.success if hasattr(outcome, "success") else outcome.credentials is not None
    assert outcome.credentials.oauth_refresh_token == ""
    assert not any("/oauth/token" in url for _method, url in client.calls)

    # 契约 3：validate 提交 code
    assert client.validate_body == {"code": "123456"}

    # 契约 4：不再调用 authorize/continue 或 email-otp/send|resend
    urls = " ".join(u for _m, u in client.calls)
    assert "authorize/continue" not in urls
    assert "email-otp/send" not in urls
    assert "email-otp/resend" not in urls


def test_otp_login_fails_when_no_code():
    client = FakeClient()

    flow = Auth0LoginFlow(client, "u@mail.com", "", lambda _trigger: None)
    outcome = flow.login()

    assert outcome.status == LoginStatus.OTP_FAILED
    assert outcome.credentials is None


def test_authorize_landing_on_password_page_fails_fast():
    """GET authorize 落在密码登录页时应立即失败并给出可操作原因，

    而不是把响应丢弃、傻等 90s 轮询超时误报“未能从邮箱获取验证码”。
    也不应调用 /email-otp/validate（因为压根没发码）。
    """
    client = FakeClient(authorize_landing=_LANDING_PASSWORD)

    def otp_provider(trigger):
        # 真实链路里 trigger 内发码；落到密码页会抛 FlowError，向上冒泡
        trigger()
        return "123456"

    flow = Auth0LoginFlow(client, "u@mail.com", "", otp_provider)
    outcome = flow.login()

    assert outcome.status == LoginStatus.OTP_REQUIRED
    assert outcome.credentials is None
    assert "GPT 密码" in (outcome.error or "")
    # 关键：未发码就不应尝试校验验证码
    assert client.validate_body is None


def test_password_landing_uses_password_then_completes_without_mailbox_poll():
    """密码账号先校验 GPT 密码；服务端给出 continue_url 后直接建会话。"""
    client = FakeClient(authorize_landing=_LANDING_PASSWORD)
    trigger_called = False

    def otp_provider(trigger):
        nonlocal trigger_called
        trigger_called = True
        return "never"

    outcome = Auth0LoginFlow(client, "u@mail.com", "gpt-password", otp_provider).login()

    assert outcome.status == LoginStatus.SUCCESS
    assert outcome.credentials is not None
    # The password-first optimization must not even initialize the mailbox
    # when the password branch completes successfully.
    assert trigger_called is False
    assert any("authorize/continue" in url for _method, url in client.calls)
    assert any("password/verify" in url for _method, url in client.calls)
    assert client.validate_body is None


def test_password_landing_then_email_mfa_uses_mailbox_code():
    """Password MFA sends a code after password verification and validates it."""
    client = FakeClient(authorize_landing=_LANDING_PASSWORD, password_mfa=True)

    def otp_provider(trigger):
        trigger()
        return "654321"

    outcome = Auth0LoginFlow(client, "u@mail.com", "gpt-password", otp_provider).login()

    assert outcome.status == LoginStatus.SUCCESS
    assert outcome.otp_code == "654321"
    assert client.validate_body == {"code": "654321"}
    assert any("email-otp/send" in url for _method, url in client.calls)


def test_authorize_unknown_landing_fails_without_waiting_for_mail():
    """没有落到 email-verification 就没有发码证据，不能再占槽等待 90 秒。"""
    client = FakeClient(authorize_landing="https://auth.openai.com/log-in")
    returned_from_trigger = False

    def otp_provider(trigger):
        nonlocal returned_from_trigger
        trigger()
        returned_from_trigger = True
        return "123456"

    outcome = Auth0LoginFlow(client, "u@mail.com", "", otp_provider).login()

    assert outcome.status == LoginStatus.OTP_FAILED
    assert "未触发邮箱验证码" in (outcome.error or "")
    assert returned_from_trigger is False
    assert client.validate_body is None


def test_bootstrap_network_failure_surfaces_real_cause():
    """bootstrap 网络异常（非 FlowError）必须收敛并透出真实原因，

    而不是被后台线程静默吞掉、再以下游空 authorize URL 的 "curl(3) malformed URL"
    误导性错误出现。回归此前 _run_bootstrap 只 except FlowError 的掩盖 bug。
    """
    client = FakeClient(fail_providers=True)

    def otp_provider(trigger):
        trigger()  # join bootstrap 后应抛出被收敛的真实错误
        return "123456"

    flow = Auth0LoginFlow(client, "u@mail.com", "", otp_provider)
    outcome = flow.login()

    assert outcome.status == LoginStatus.ERROR
    assert outcome.credentials is None
    assert "连接 OpenAI 失败" in (outcome.error or "")
    assert "chatgpt.com:443" in (outcome.error or "")  # 真实底层原因被保留
    assert "malformed" not in (outcome.error or "").lower()  # 不再出现误导性错误
    assert client.validate_body is None


def test_authorize_landing_classification():
    """落地页分类：密码页/验证码页/错误页/未知。"""
    flow = Auth0LoginFlow(FakeClient(), "u@mail.com", "pw", lambda _t: None)
    assert flow._classify_landing(_Resp(url=_LANDING_PASSWORD)) == "password"
    assert flow._classify_landing(_Resp(url=_LANDING_OTP)) == "email_otp"
    assert flow._classify_landing(_Resp(url="https://auth.openai.com/error?x=1")) == "error"
    assert flow._classify_landing(_Resp(url="https://auth.openai.com/log-in")) == "login"
    assert flow._classify_landing(_Resp(url="")) == "unknown"
