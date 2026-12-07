"""Persistence, expiry and concurrency contracts for mail.com OAuth tokens."""
from __future__ import annotations

import json
import threading
import time
from concurrent.futures import ThreadPoolExecutor

from src.email_otp.mailcom_client import ANDROID_CLIENT_ID, FULL_SCOPE, MailComApiClient
from src.email_otp.mailcom_token_cache import (
    MailComTokenCache,
    MailComTokenRecord,
    default_mailcom_token_cache_path,
    record_from_token_response,
)


def _record(
    email: str = "user@mail.com",
    *,
    access: str = "access-1",
    refresh: str = "refresh-1",
    now: float | None = None,
    access_lifetime: float = 3600,
    refresh_lifetime: float | None = None,
) -> MailComTokenRecord:
    current = time.time() if now is None else now
    return MailComTokenRecord(
        email=email.casefold(),
        client_id=ANDROID_CLIENT_ID,
        scope_fingerprint=MailComTokenCache.scope_fingerprint(FULL_SCOPE),
        access_token=access,
        refresh_token=refresh,
        access_expires_at=current + access_lifetime,
        refresh_expires_at=current + refresh_lifetime if refresh_lifetime is not None else None,
        updated_at=current,
    )


def test_environment_selects_persistent_cache_path(monkeypatch, tmp_path):
    selected = tmp_path / "user-data" / "login-service-cache" / "tokens.json"
    monkeypatch.setenv("OTP_MAILCOM_TOKEN_CACHE", str(selected))
    assert default_mailcom_token_cache_path() == selected.resolve()


def test_cache_persists_tokens_without_mailbox_password(tmp_path):
    path = tmp_path / "mailcom-tokens.json"
    first = MailComTokenCache(path)
    first.put(_record(), FULL_SCOPE)

    raw = path.read_text(encoding="utf-8")
    assert "access-1" in raw
    assert "refresh-1" in raw
    assert "mailbox-secret" not in raw
    assert "password" not in raw.casefold()

    restored = MailComTokenCache(path).get("USER@MAIL.COM", ANDROID_CLIENT_ID, FULL_SCOPE)
    assert restored is not None
    assert restored.access_token == "access-1"
    assert restored.refresh_token == "refresh-1"


def test_expired_refresh_token_is_removed(tmp_path):
    path = tmp_path / "mailcom-tokens.json"
    cache = MailComTokenCache(path)
    cache.put(_record(now=100.0, refresh_lifetime=5.0), FULL_SCOPE)

    assert cache.get("user@mail.com", ANDROID_CLIENT_ID, FULL_SCOPE, now=106.0) is None
    document = json.loads(path.read_text(encoding="utf-8"))
    assert document["entries"] == {}


def test_cache_concurrent_writers_preserve_every_account(tmp_path):
    path = tmp_path / "mailcom-tokens.json"

    def write(index: int) -> None:
        # Separate instances model concurrent login requests constructing their
        # own clients while sharing one persisted cache file.
        cache = MailComTokenCache(path)
        cache.put(
            _record(f"user{index}@mail.com", access=f"at-{index}", refresh=f"rt-{index}"),
            FULL_SCOPE,
        )

    with ThreadPoolExecutor(max_workers=12) as pool:
        list(pool.map(write, range(40)))

    document = json.loads(path.read_text(encoding="utf-8"))
    assert len(document["entries"]) == 40
    for index in range(40):
        restored = MailComTokenCache(path).get(
            f"USER{index}@MAIL.COM", ANDROID_CLIENT_ID, FULL_SCOPE
        )
        assert restored is not None
        assert restored.refresh_token == f"rt-{index}"


def test_client_refreshes_cached_token_with_full_scope(tmp_path):
    cache = MailComTokenCache(tmp_path / "tokens.json")
    cache.put(_record(now=time.time() - 120), FULL_SCOPE)
    client = MailComApiClient("USER@mail.com", "mailbox-secret", token_cache=cache)
    forms: list[dict[str, str]] = []

    def refresh(form: dict[str, str]) -> dict:
        forms.append(form)
        return {
            "access_token": "access-2",
            "refresh_token": "refresh-2",
            "expires_in": 3600,
        }

    client._token_request = refresh  # type: ignore[method-assign]
    client._login_android_oauth_full = lambda: (_ for _ in ()).throw(  # type: ignore[method-assign]
        AssertionError("valid cached refresh token must avoid full OAuth")
    )
    client._login_android_oauth()

    assert forms == [{
        "grant_type": "refresh_token",
        "refresh_token": "refresh-1",
        "scope": FULL_SCOPE,
    }]
    assert client.access_token == "access-2"
    assert client.refresh_token == "refresh-2"
    persisted = cache.get("user@mail.com", ANDROID_CLIENT_ID, FULL_SCOPE)
    assert persisted is not None and persisted.refresh_token == "refresh-2"


def test_invalid_cached_refresh_falls_back_to_full_oauth(tmp_path):
    cache = MailComTokenCache(tmp_path / "tokens.json")
    cache.put(_record(now=time.time() - 120), FULL_SCOPE)
    client = MailComApiClient("user@mail.com", "mailbox-secret", token_cache=cache)
    client._token_request = lambda _form: {"error": "invalid_grant"}  # type: ignore[method-assign]
    fallback_calls = 0

    def full_oauth() -> MailComTokenRecord:
        nonlocal fallback_calls
        fallback_calls += 1
        return _record(access="access-full", refresh="refresh-full")

    client._login_android_oauth_full = full_oauth  # type: ignore[method-assign]
    client._login_android_oauth()

    assert fallback_calls == 1
    assert client.access_token == "access-full"
    assert client.refresh_token == "refresh-full"
    persisted = cache.get("user@mail.com", ANDROID_CLIENT_ID, FULL_SCOPE)
    assert persisted is not None and persisted.refresh_token == "refresh-full"


def test_same_account_concurrency_collapses_refresh_rotation(tmp_path):
    path = tmp_path / "tokens.json"
    MailComTokenCache(path).put(_record(now=time.time() - 120), FULL_SCOPE)
    refresh_calls = 0
    counter_lock = threading.Lock()
    ready = threading.Barrier(8)

    def login(_index: int) -> tuple[str, str]:
        nonlocal refresh_calls
        client = MailComApiClient(
            "user@mail.com", "mailbox-secret", token_cache=MailComTokenCache(path)
        )

        def refresh(_form: dict[str, str]) -> dict:
            nonlocal refresh_calls
            with counter_lock:
                refresh_calls += 1
            time.sleep(0.03)
            return {
                "access_token": "shared-access",
                "refresh_token": "shared-refresh",
                "expires_in": 3600,
            }

        client._token_request = refresh  # type: ignore[method-assign]
        client._login_android_oauth_full = lambda: (_ for _ in ()).throw(  # type: ignore[method-assign]
            AssertionError("concurrent cache hit must not use full OAuth")
        )
        ready.wait()
        client._login_android_oauth()
        return client.access_token, client.refresh_token

    with ThreadPoolExecutor(max_workers=8) as pool:
        results = list(pool.map(login, range(8)))

    assert refresh_calls == 1
    assert results == [("shared-access", "shared-refresh")] * 8


def test_record_from_response_handles_expiry_and_rotating_refresh_token():
    record = record_from_token_response(
        email="USER@mail.com",
        client_id=ANDROID_CLIENT_ID,
        scope=FULL_SCOPE,
        token={"access_token": "at", "expires_in": "120"},
        fallback_refresh_token="existing-rt",
        now=1000.0,
    )
    assert record.email == "user@mail.com"
    assert record.refresh_token == "existing-rt"
    assert record.access_expires_at == 1120.0
    assert record.refresh_expires_at is None
