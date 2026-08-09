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

    def count_messages(self):
        return 1


class FailingClient(FakeClient):
    def __enter__(self):
        raise ImapError("IMAP 认证失败：invalid credentials")


class EmptyInboxClient(FakeClient):
    def fetch_latest(self, from_sender=None, subject_contains=None):
        return None


@pytest.fixture
def use_fake(monkeypatch):
    monkeypatch.setattr(service_mod, "ImapEmailClient", FakeClient)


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
    svc = EmailOtpService()
    res = await svc.fetch_latest(
        FetchLatestRequest(account=OtpAccount(email="u@mail.com", password="bad"))
    )
    assert res.success is False
    assert "认证失败" in (res.error or "")


async def test_fetch_latest_empty_inbox(monkeypatch):
    monkeypatch.setattr(service_mod, "ImapEmailClient", EmptyInboxClient)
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
