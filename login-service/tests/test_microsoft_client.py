"""微软邮箱 OAuth2 接码客户端（Graph API + IMAP XOAUTH2 降级 + RT 轮换）单元测试。"""
from __future__ import annotations

import pytest

from src.email_otp import (
    EmailOtpService,
    FetchLatestRequest,
    MicrosoftOAuthEmailClient,
    OtpAccount,
    WaitCodeRequest,
)
from src.email_otp import microsoft_client as ms_mod
from src.email_otp import service as service_mod
from src.email_otp.imap_client import ImapError
from src.email_otp.providers import EmailProvider, ProviderConfig
from src.openai_auth.models import LoginRequest, LoginStatus
from src.openai_auth.service import OpenAiAuthService

_OUTLOOK_CFG = ProviderConfig(provider=EmailProvider.OUTLOOK, imap_host="outlook.office365.com")


class _FakeResponse:
    def __init__(self, status_code: int = 200, data=None, text: str = ""):
        self.status_code = status_code
        self._data = data if data is not None else {}
        self.text = text

    def json(self):
        return self._data


def test_graph_reads_junk_mail_extracts_code_and_exposes_rotated_rt(monkeypatch):
    calls: list[tuple[str, str]] = []

    class FakeSession:
        def post(self, url, data=None, **_kw):
            calls.append(("POST", url))
            assert data["client_id"] == "9e5f94bc-e8a4-4e73-b8be-63364c29d753"
            assert data["refresh_token"] == "M.C524_OLD_RT"
            return _FakeResponse(
                200,
                {
                    "access_token": "ms-at-1",
                    "expires_in": 3600,
                    "scope": "https://graph.microsoft.com/Mail.Read offline_access",
                    "refresh_token": "M.C524_ROTATED_RT",
                },
            )

        def get(self, url, headers=None, **_kw):
            calls.append(("GET", url))
            assert headers["Authorization"] == "Bearer ms-at-1"
            if "/me/messages?" in url:
                return _FakeResponse(
                    200,
                    {
                        "value": [
                            {
                                "id": "msg-junk-1",
                                "subject": "Your ChatGPT code is 849201",
                                "receivedDateTime": "2026-12-07T10:00:00Z",
                                "from": {"emailAddress": {"name": "OpenAI", "address": "noreply@tm.openai.com"}},
                                "bodyPreview": "Enter this temporary verification code",
                            }
                        ]
                    },
                )
            if "/me/messages/msg-junk-1" in url:
                return _FakeResponse(
                    200,
                    {
                        "body": {
                            "contentType": "html",
                            "content": "<html><body><p>Your ChatGPT verification code is <b>849201</b></p></body></html>",
                        }
                    },
                )
            return _FakeResponse(404, {})

        def close(self):
            pass

    monkeypatch.setattr(ms_mod.cffi_requests, "Session", FakeSession)

    with MicrosoftOAuthEmailClient(
        "user@outlook.com",
        "9e5f94bc-e8a4-4e73-b8be-63364c29d753",
        "M.C524_OLD_RT",
        _OUTLOOK_CFG,
    ) as client:
        uid = client.latest_uid(from_sender="openai", subject_contains="code")
        mail = client.fetch_latest(from_sender="openai", subject_contains="code")
        rotated = client.rotated_refresh_token

    assert uid == "msg-junk-1"
    assert mail is not None
    assert "849201" in mail.body
    assert "noreply@tm.openai.com" in mail.sender
    assert rotated == "M.C524_ROTATED_RT"


def test_token_endpoint_falls_back_from_consumers_to_common(monkeypatch):
    seen_endpoints: list[str] = []

    class FakeSession:
        def post(self, url, **_kw):
            seen_endpoints.append(url)
            if "/consumers/" in url:
                return _FakeResponse(400, {"error": "invalid_request", "error_description": "AADSTS50020 tenant mismatch"})
            return _FakeResponse(200, {"access_token": "common-at", "expires_in": 3600})

        def get(self, *_args, **_kw):
            return _FakeResponse(200, {"value": []})

        def close(self):
            pass

    monkeypatch.setattr(ms_mod.cffi_requests, "Session", FakeSession)

    with MicrosoftOAuthEmailClient(
        "corp@custom-domain.com",
        "9e5f94bc-e8a4-4e73-b8be-63364c29d753",
        "M.C524_RT",
        _OUTLOOK_CFG,
    ) as client:
        assert client.latest_uid() is None

    assert len(seen_endpoints) == 2
    assert "/consumers/" in seen_endpoints[0]
    assert "/common/" in seen_endpoints[1]


def test_invalid_grant_fails_with_clear_chinese_error(monkeypatch):
    class FakeSession:
        def post(self, *_args, **_kw):
            return _FakeResponse(400, {"error": "invalid_grant", "error_description": "AADSTS70000: token revoked"})

        def close(self):
            pass

    monkeypatch.setattr(ms_mod.cffi_requests, "Session", FakeSession)

    with pytest.raises(ImapError, match="Refresh Token 已失效或被撤销"):
        with MicrosoftOAuthEmailClient(
            "revoked@outlook.com",
            "9e5f94bc-e8a4-4e73-b8be-63364c29d753",
            "M.C524_REVOKED",
            _OUTLOOK_CFG,
        ):
            pass


def test_graph_401_automatically_falls_back_to_imap_xoauth2(monkeypatch):
    token_scopes: list[str | None] = []
    imap_auth_seen: list[bytes] = []

    class FakeSession:
        def post(self, _url, data=None, **_kw):
            token_scopes.append((data or {}).get("scope"))
            if (data or {}).get("scope"):
                return _FakeResponse(200, {"access_token": "imap-at", "expires_in": 3600})
            return _FakeResponse(200, {"access_token": "initial-at", "expires_in": 3600})

        def get(self, *_args, **_kw):
            # 模拟该 token 无 Graph Mail.Read 权限
            return _FakeResponse(401, {"error": {"code": "InvalidAuthenticationToken"}})

        def close(self):
            pass

    raw_email = (
        b"From: OpenAI <noreply@tm.openai.com>\r\n"
        b"Subject: Your ChatGPT code is 556677\r\n"
        b"Message-ID: <imap-msg-1@openai.com>\r\n"
        b"Content-Type: text/plain; charset=utf-8\r\n\r\n"
        b"Your verification code is 556677.\r\n"
    )

    class FakeImapSSL:
        def __init__(self, host, port, timeout=None):
            assert host == "outlook.office365.com"
            assert port == 993

        def authenticate(self, mechanism, authobject):
            assert mechanism == "XOAUTH2"
            imap_auth_seen.append(authobject(b""))
            return "OK", [b"Authenticated"]

        def select(self, folder, readonly=True):
            return ("OK", [b"1"]) if folder == "INBOX" else ("NO", [])

        def search(self, *_args):
            return "OK", [b"1"]

        def fetch(self, _mail_id, _spec):
            return "OK", [(b"1 (RFC822 {120})", raw_email)]

        def logout(self):
            return "BYE", []

    monkeypatch.setattr(ms_mod.cffi_requests, "Session", FakeSession)
    monkeypatch.setattr(ms_mod.imaplib, "IMAP4_SSL", FakeImapSSL)

    with MicrosoftOAuthEmailClient(
        "imap-only@hotmail.com",
        "9e5f94bc-e8a4-4e73-b8be-63364c29d753",
        "M.C524_IMAP_RT",
        _OUTLOOK_CFG,
    ) as client:
        mail = client.fetch_latest(from_sender="openai", subject_contains="code")

    assert mail is not None
    assert mail.uid == "<imap-msg-1@openai.com>"
    assert "556677" in mail.body
    assert any(s and "IMAP.AccessAsUser.All" in s for s in token_scopes)
    assert imap_auth_seen == [b"user=imap-only@hotmail.com\x01auth=Bearer imap-at\x01\x01"]


async def test_email_otp_service_routes_ms_oauth_and_propagates_rotated_rt(monkeypatch):
    captured: dict = {}

    class FakeMsClient:
        def __init__(self, email, client_id, refresh_token, config, timeout=40, proxy=None, token_cache=None):
            captured.update(
                email=email,
                client_id=client_id,
                refresh_token=refresh_token,
                proxy=proxy,
                token_cache=token_cache,
            )
            self.rotated_refresh_token = "M.C524_NEW_RT_FROM_SERVICE"

        def __enter__(self):
            return self

        def __exit__(self, *_exc):
            return False

        def latest_uid(self, from_sender=None, subject_contains=None, deep=True):
            return "uid-1"

        def fetch_latest(self, from_sender=None, subject_contains=None):
            from src.email_otp.imap_client import FetchedEmail

            return FetchedEmail(
                sender="OpenAI <noreply@tm.openai.com>",
                subject="Your ChatGPT code is 314159",
                body="Your verification code is 314159",
                uid="uid-1",
            )

    monkeypatch.setattr(service_mod, "MicrosoftOAuthEmailClient", FakeMsClient)

    svc = EmailOtpService()
    res = await svc.fetch_latest(
        FetchLatestRequest(
            account=OtpAccount(
                email="test@outlook.com",
                password="",
                ms_client_id="9e5f94bc-e8a4-4e73-b8be-63364c29d753",
                ms_refresh_token="M.C524_INIT_RT",
                proxy="http://127.0.0.1:7890",
            )
        )
    )
    assert res.success is True
    assert res.code == "314159"
    assert res.provider == "outlook"
    assert res.ms_refresh_token == "M.C524_NEW_RT_FROM_SERVICE"
    assert captured["client_id"] == "9e5f94bc-e8a4-4e73-b8be-63364c29d753"
    assert captured["refresh_token"] == "M.C524_INIT_RT"


def test_ms_oauth_token_cache_reuses_access_token_and_persists_rotated_rt(monkeypatch, tmp_path):
    from src.email_otp.mailcom_token_cache import MailComTokenCache

    token_calls = 0

    class FakeSession:
        def post(self, url, data=None, headers=None, timeout=None, proxies=None):
            nonlocal token_calls
            token_calls += 1
            return _FakeResponse(
                200,
                {
                    "access_token": "ms-at-cached",
                    "refresh_token": "ms-rt-rotated-cached",
                    "expires_in": 3600,
                    "scope": "https://graph.microsoft.com/Mail.Read",
                },
            )

        def get(self, url, headers=None, timeout=None, proxies=None):
            return _FakeResponse(200, {"value": []})

        def close(self):
            pass

    monkeypatch.setattr(ms_mod.cffi_requests, "Session", FakeSession)
    from src.email_otp.providers import resolve_provider

    cache = MailComTokenCache(tmp_path / "ms-tokens.json")
    cfg = resolve_provider("cached@outlook.com")

    with MicrosoftOAuthEmailClient(
        "cached@outlook.com", "cid-1", "ms-rt-old", cfg, token_cache=cache
    ) as client1:
        assert client1.rotated_refresh_token == "ms-rt-rotated-cached"

    # 第二次连接直接命中缓存，不重复请求微软 token 端点，且依然暴露已轮换 RT
    with MicrosoftOAuthEmailClient(
        "cached@outlook.com", "cid-1", "ms-rt-old", cfg, token_cache=cache
    ) as client2:
        assert client2.rotated_refresh_token == "ms-rt-rotated-cached"
        assert client2.latest_uid() is None

    assert token_calls == 1


def test_ms_oauth_preserves_rotated_rt_even_when_openai_fails(monkeypatch):
    from src.email_otp.models import OtpResult
    from src.openai_auth import service as auth_svc_mod
    from src.openai_auth.auth0_flow import FlowOutcome

    class FakeOtpService:
        def wait_for_code_blocking(self, request: WaitCodeRequest, trigger=None, should_cancel=None):
            if trigger:
                trigger()
            return OtpResult(
                email=request.account.email,
                success=False,
                error="等待 OTP 超时（90s）",
                ms_refresh_token="M.C524_ROTATED_BEFORE_FAIL",
            )

    class FakeFlow:
        def __init__(self, **kwargs):
            self.otp_provider = kwargs["otp_provider"]
            self.stage_reporter = kwargs["stage_reporter"]

        def login(self):
            self.stage_reporter("waiting_otp", "等待验证码")
            try:
                self.otp_provider(lambda: None)
            except Exception as exc:
                return FlowOutcome(
                    status=LoginStatus.OTP_FAILED,
                    error=str(exc),
                    registration_status="unregistered",
                    failed_stage="waiting_otp",
                )
            raise AssertionError("should have raised")

    class DummyClient:
        def __init__(self, **_kw):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *_exc):
            return False

    monkeypatch.setattr(auth_svc_mod, "AuthHttpClient", DummyClient)
    monkeypatch.setattr(auth_svc_mod, "Auth0LoginFlow", FakeFlow)

    svc = OpenAiAuthService(otp_service=FakeOtpService())
    res = svc._login_sync(
        LoginRequest(
            email="fail@outlook.com",
            ms_client_id="cid-fail",
            ms_refresh_token="M.C524_OLD",
        )
    )
    assert res.success is False
    assert res.ms_refresh_token == "M.C524_ROTATED_BEFORE_FAIL"
    assert res.registration_status == "unregistered"
    assert res.failed_stage == "waiting_otp"


def test_openai_auth_service_passes_ms_oauth_and_returns_rotated_rt(monkeypatch):
    from src.email_otp.models import OtpResult
    from src.openai_auth import service as auth_svc_mod
    from src.openai_auth.auth0_flow import FlowOutcome
    from src.openai_auth.models import LoginCredentials

    seen_otp_account: list[OtpAccount] = []

    class FakeOtpService:
        def wait_for_code_blocking(self, request: WaitCodeRequest, trigger=None, should_cancel=None):
            seen_otp_account.append(request.account)
            if trigger:
                trigger()
            return OtpResult(
                email=request.account.email,
                success=True,
                code="908070",
                provider="outlook",
                ms_refresh_token="M.C524_ROTATED_IN_AUTH",
            )

    class FakeFlow:
        def __init__(self, **kwargs):
            self.otp_provider = kwargs["otp_provider"]
            self.email = kwargs["email"]

        def login(self):
            code = self.otp_provider(lambda: None)
            assert code == "908070"
            return FlowOutcome(
                status=LoginStatus.SUCCESS,
                credentials=LoginCredentials(email=self.email, access_token="at-1", session_token="st-1"),
                otp_code=code,
            )

    class DummyClient:
        def __init__(self, **_kw):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *_exc):
            return False

    monkeypatch.setattr(auth_svc_mod, "AuthHttpClient", DummyClient)
    monkeypatch.setattr(auth_svc_mod, "Auth0LoginFlow", FakeFlow)

    auth_svc = OpenAiAuthService(otp_service=FakeOtpService())
    result = auth_svc._login_sync(
        LoginRequest(
            email="fresh@outlook.com",
            password="",
            email_password="BoxPassword123!",
            ms_client_id="9e5f94bc-e8a4-4e73-b8be-63364c29d753",
            ms_refresh_token="M.C524_ORIG",
        )
    )

    assert result.success is True
    assert result.credentials is not None
    assert result.credentials.ms_refresh_token == "M.C524_ROTATED_IN_AUTH"
    assert seen_otp_account[0].ms_client_id == "9e5f94bc-e8a4-4e73-b8be-63364c29d753"
    assert seen_otp_account[0].ms_refresh_token == "M.C524_ORIG"
