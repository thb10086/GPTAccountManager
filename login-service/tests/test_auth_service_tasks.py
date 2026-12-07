from __future__ import annotations

import asyncio
import threading
import time

from src.config import Settings
from src.openai_auth.models import (
    BatchLoginRequest,
    LoginRequest,
    LoginResult,
    LoginStatus,
)
from src.openai_auth.service import OpenAiAuthService


def test_pre_canceled_login_does_not_open_network_client() -> None:
    service = OpenAiAuthService(settings=Settings())
    event = threading.Event()
    event.set()

    result = service._login_sync(LoginRequest(email="cancel@mail.com", password=""), event)

    assert result.status == LoginStatus.CANCELED
    assert result.success is False
    assert result.error == "任务已取消"


def test_cancel_task_sets_registered_event() -> None:
    service = OpenAiAuthService(settings=Settings())
    event = service._register_task("task-1")

    assert service.cancel_task("task-1") is True
    assert event.is_set()
    assert service.cancel_task("missing") is False


def test_batch_concurrency_is_hard_capped_at_twenty_four() -> None:
    service = OpenAiAuthService(settings=Settings())
    lock = threading.Lock()
    active = 0
    peak = 0

    def fake_login(request: LoginRequest, _event: threading.Event) -> LoginResult:
        nonlocal active, peak
        with lock:
            active += 1
            peak = max(peak, active)
        time.sleep(0.05)
        with lock:
            active -= 1
        return LoginResult(email=request.email, status=LoginStatus.SUCCESS, success=True)

    service._login_sync = fake_login  # type: ignore[method-assign]
    request = BatchLoginRequest(
        accounts=[LoginRequest(email=f"u{i}@mail.com", password="") for i in range(48)],
        concurrency=99,
        task_id="batch-cap",
    )
    result = asyncio.run(service.login_batch(request))

    assert result.succeeded == 48
    assert peak == 24
