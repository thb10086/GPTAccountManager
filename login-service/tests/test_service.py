"""服务编排测试（用 Fake IMAP 客户端替换，避免真实网络）。"""
import pytest

from src.email_otp import (
    BatchOtpRequest,
    EmailOtpService,
    FetchLatestRequest,
    OtpAccount,
    WaitCodeRequest,
)
from src.email_otp import service as service_mod
from src.email_otp.imap_client import FetchedEmail, ImapError

_OTP_MAIL = FetchedEmail(
    sender="OpenAI <noreply@openai.com>",
    subject="Your verification code",
    date="Mon, 01 Jan 2026 00:00:00 +0000",
    body="Your OpenAI verification code is 246810.",
    uid="mail-otp-new",
)


class FakeClient:
    def __init__(self, *_args, **_kwargs):
        pass

    def __enter__(self):
        return self

    def __exit__(self, *_exc):
        return False

    def fetch_latest(self, from_sender=None, subject_contains=None):
        return _OTP_MAIL

    def latest_uid(self, from_sender=None, subject_contains=None, deep=True):
        return _OTP_MAIL.uid


class FailingClient(FakeClient):
    def __enter__(self):
        raise ImapError("IMAP 认证失败：invalid credentials")


class EmptyInboxClient(FakeClient):
    def fetch_latest(self, from_sender=None, subject_contains=None):
        return None

    def latest_uid(self, from_sender=None, subject_contains=None, deep=True):
        return None


@pytest.fixture
def use_fake(monkeypatch):
    # mail.com 路由到 MailComApiClient，其余走 ImapEmailClient；两者均替换为 Fake
    monkeypatch.setattr(service_mod, "ImapEmailClient", FakeClient)
    monkeypatch.setattr(service_mod, "MailComApiClient", FakeClient)


async def test_fetch_latest_returns_code(use_fake):
    svc = EmailOtpService()
    res = await svc.fetch_latest(
        FetchLatestRequest(account=OtpAccount(email="u@mail.com", password="pw"))
    )
    assert res.success is True
    assert res.code == "246810"
    assert res.provider == "mail.com"
    assert res.email_preview is not None


async def test_fetch_latest_auth_failure(monkeypatch):
    monkeypatch.setattr(service_mod, "ImapEmailClient", FailingClient)
    monkeypatch.setattr(service_mod, "MailComApiClient", FailingClient)
    svc = EmailOtpService()
    res = await svc.fetch_latest(
        FetchLatestRequest(account=OtpAccount(email="u@mail.com", password="bad"))
    )
    assert res.success is False
    assert "认证失败" in (res.error or "")


async def test_fetch_latest_empty_inbox(monkeypatch):
    monkeypatch.setattr(service_mod, "ImapEmailClient", EmptyInboxClient)
    monkeypatch.setattr(service_mod, "MailComApiClient", EmptyInboxClient)
    svc = EmailOtpService()
    res = await svc.fetch_latest(
        FetchLatestRequest(account=OtpAccount(email="u@mail.com", password="pw"))
    )
    assert res.success is False
    assert "收件箱" in (res.error or "")


async def test_batch_concurrent(use_fake):
    svc = EmailOtpService()
    accounts = [OtpAccount(email=f"u{i}@mail.com", password="pw") for i in range(8)]
    res = await svc.fetch_batch(BatchOtpRequest(accounts=accounts, concurrency=4))
    assert res.total == 8
    assert res.succeeded == 8
    assert res.failed == 0
    assert all(r.code == "246810" for r in res.results)


async def test_wait_for_code_since_now(use_fake):
    # since_now=False：无需新增计数即可立即命中
    svc = EmailOtpService()
    res = await svc.wait_for_code(
        WaitCodeRequest(
            account=OtpAccount(email="u@mail.com", password="pw"),
            since_now=False,
            timeout=5,
            interval=1,
        )
    )
    assert res.success is True
    assert res.code == "246810"


def test_poll_delay_keeps_fast_initial_checks_and_backs_off():
    """轮询前几次低延迟，持续无邮件后才退避且有上限。"""
    svc = EmailOtpService()
    svc.settings.poll_backoff_after = 3
    svc.settings.poll_backoff_factor = 2
    svc.settings.poll_max_interval = 5

    assert svc._poll_delay(1.0, 1) == 1.0
    assert svc._poll_delay(1.0, 3) == 1.0
    assert svc._poll_delay(1.0, 4) == 2.0
    assert svc._poll_delay(1.0, 5) == 4.0
    assert svc._poll_delay(1.0, 6) == 5.0
    assert svc._poll_delay(1.0, 20) == 5.0


def test_sleep_with_cancel_stops_without_waiting_full_interval(monkeypatch):
    sleeps = []
    cancelled = iter([False, True])

    monkeypatch.setattr(service_mod.time, "sleep", lambda seconds: sleeps.append(seconds))
    assert EmailOtpService._sleep_with_cancel(6.0, lambda: next(cancelled)) is True
    assert sleeps == [0.25]


_OLD_MAIL = FetchedEmail(
    sender="OpenAI <noreply@openai.com>",
    subject="Your verification code",
    date="Mon, 01 Jan 2026 00:00:00 +0000",
    body="Your OpenAI verification code is 111111.",
    uid="mail-otp-old",
)


class TriggeredNewMailClient(FakeClient):
    """模拟真实场景：基线已有旧验证码邮件，trigger 触发发码后到达新码（uid 变化）。

    复现并锁定「count 截断导致检测不到新码」的回归：即便收件箱已有同类邮件，
    只要最新匹配邮件的 uid 变化即判定为新码。
    """

    def __init__(self, *_args, **_kwargs):
        self._sent = False

    def trigger(self):
        self._sent = True

    def latest_uid(self, from_sender=None, subject_contains=None, deep=True):
        return _OTP_MAIL.uid if self._sent else _OLD_MAIL.uid

    def fetch_latest(self, from_sender=None, subject_contains=None):
        return _OTP_MAIL if self._sent else _OLD_MAIL


def test_make_client_prefers_request_proxy(monkeypatch):
    """按请求传入的代理必须作用于 mail.com 读信客户端。

    回归：此前只用 settings.proxy（进程级环境变量），导致调用方传的代理
    只作用于 OpenAI 登录、读信却走直连。
    """
    captured: dict = {}

    class CaptureClient:
        def __init__(self, email, password, config, timeout=None, proxy=None, totp_secret=None):
            captured["proxy"] = proxy

    monkeypatch.setattr(service_mod, "MailComApiClient", CaptureClient)
    svc = EmailOtpService()
    config = service_mod.resolve_provider("u@mail.com")
    svc._make_client(
        OtpAccount(email="u@mail.com", password="pw", proxy="http://127.0.0.1:7890"),
        config,
    )
    assert captured["proxy"] == "http://127.0.0.1:7890"


def test_make_client_falls_back_to_settings_proxy(monkeypatch):
    """请求未带代理时回退 settings.proxy。"""
    captured: dict = {}

    class CaptureClient:
        def __init__(self, email, password, config, timeout=None, proxy=None, totp_secret=None):
            captured["proxy"] = proxy

    monkeypatch.setattr(service_mod, "MailComApiClient", CaptureClient)
    svc = EmailOtpService()
    svc.settings.proxy = "http://fallback:1080"
    config = service_mod.resolve_provider("u@mail.com")
    svc._make_client(OtpAccount(email="u@mail.com", password="pw"), config)
    assert captured["proxy"] == "http://fallback:1080"


def test_wait_for_code_uid_based_detects_new_after_trigger(monkeypatch):
    client = TriggeredNewMailClient()
    monkeypatch.setattr(service_mod, "ImapEmailClient", lambda *a, **k: client)
    monkeypatch.setattr(service_mod, "MailComApiClient", lambda *a, **k: client)
    svc = EmailOtpService()
    res = svc.wait_for_code_blocking(
        WaitCodeRequest(
            account=OtpAccount(email="u@mail.com", password="pw"),
            since_now=True,
            timeout=5,
            interval=1,
        ),
        trigger=client.trigger,
    )
    assert res.success is True
    # 必须取到 trigger 之后的新码，而非基线旧码
    assert res.code == "246810"


def test_wait_for_code_preserves_openai_trigger_error(monkeypatch):
    client = TriggeredNewMailClient()
    monkeypatch.setattr(service_mod, "ImapEmailClient", lambda *a, **k: client)
    monkeypatch.setattr(service_mod, "MailComApiClient", lambda *a, **k: client)
    svc = EmailOtpService()

    def blocked_trigger():
        raise RuntimeError("OpenAI 暂时要求浏览器验证：Cloudflare challenge")

    res = svc.wait_for_code_blocking(
        WaitCodeRequest(
            account=OtpAccount(email="u@mail.com", password="pw"),
            since_now=True,
            timeout=5,
            interval=1,
        ),
        trigger=blocked_trigger,
    )

    assert res.success is False
    assert res.error == "OpenAI 暂时要求浏览器验证：Cloudflare challenge"
