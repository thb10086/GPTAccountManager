from __future__ import annotations

import threading
import time

import pytest
from pydantic import ValidationError

from src.openai_auth.job_queue import LoginJobManager, LoginJobNotFoundError
from src.openai_auth.models import (
    LoginJobCreateRequest,
    LoginJobItemStatus,
    LoginJobStatus,
    LoginRequest,
    LoginResult,
    LoginStatus,
)


class FakeAuthService:
    def __init__(self, delays: dict[str, float]) -> None:
        self.delays = delays
        self.canceled_task_ids: list[str] = []

    @staticmethod
    def create_openai_gate(limit: int):
        return threading.Semaphore(limit)

    def cancel_task(self, task_id: str) -> bool:
        self.canceled_task_ids.append(task_id)
        return True

    def _login_sync(self, request, cancel_event, stage_reporter, openai_gate):
        started = time.monotonic()
        stage_reporter("connecting_mailbox", "Connecting mailbox")
        with openai_gate:
            stage_reporter("bootstrapping", "Starting OpenAI login")
            time.sleep(0.005)
            stage_reporter("sending_otp", "Sending OTP")
        stage_reporter("waiting_otp", "Waiting for email")
        delay = self.delays.get(request.email, 0.01)
        while time.monotonic() - started < delay:
            if cancel_event.is_set():
                return LoginResult(
                    email=request.email,
                    status=LoginStatus.CANCELED,
                    success=False,
                    error="Task canceled",
                    elapsed_ms=int((time.monotonic() - started) * 1000),
                )
            time.sleep(0.003)
        stage_reporter("validating_otp", "Validating OTP")
        stage_reporter("fetching_session", "Fetching session")
        return LoginResult(
            email=request.email,
            status=LoginStatus.SUCCESS,
            success=True,
            elapsed_ms=int((time.monotonic() - started) * 1000),
        )


def _request(emails: list[str], concurrency: int = 2) -> LoginJobCreateRequest:
    return LoginJobCreateRequest(
        accounts=[LoginRequest(email=email, password="pw") for email in emails],
        mailbox_concurrency=concurrency,
        openai_concurrency=min(3, concurrency),
        task_id="test-task",
    )


def _wait_until(manager: LoginJobManager, job_id: str, predicate, timeout: float = 2.0):
    deadline = time.monotonic() + timeout
    snapshot = manager.get(job_id)
    while time.monotonic() < deadline:
        snapshot = manager.get(job_id)
        if predicate(snapshot):
            return snapshot
        time.sleep(0.005)
    raise AssertionError(f"condition not reached; status={snapshot.status} items={snapshot.items}")


def test_fast_result_is_visible_while_slow_item_is_still_running() -> None:
    service = FakeAuthService({"fast@mail.com": 0.05, "slow@mail.com": 0.35})
    manager = LoginJobManager(service, ttl_seconds=5, cleanup_interval=1)  # type: ignore[arg-type]
    try:
        created = manager.create(_request(["fast@mail.com", "slow@mail.com"]))
        initial = manager.get(created.job_id)
        cursor = initial.last_event_id

        partial = _wait_until(
            manager,
            created.job_id,
            lambda value: value.items[0].status == LoginJobItemStatus.SUCCEEDED
            and value.items[1].status == LoginJobItemStatus.RUNNING,
        )

        assert partial.complete is False
        assert partial.succeeded == 1
        assert partial.running == 1
        light = manager.get(created.job_id, after_event_id=cursor, include_items=False)
        assert light.items == []
        assert light.succeeded == 1
        assert light.running == 1
        delta = manager.get(created.job_id, after_event_id=cursor)
        assert delta.events
        assert all(event.id > cursor for event in delta.events)
        fast_results = [
            event
            for event in delta.events
            if event.type == "result" and event.email == "fast@mail.com"
        ]
        assert len(fast_results) == 1
        assert fast_results[0].result is not None
        assert fast_results[0].result.success is True

        final = _wait_until(manager, created.job_id, lambda value: value.complete)
        assert final.status == LoginJobStatus.COMPLETED
        assert final.succeeded == 2
        assert final.completed == 2
        assert final.progress == 100.0
        assert "waiting_otp" in final.items[0].stage_timings_ms
        assert manager.release(created.job_id).released is True
        with pytest.raises(LoginJobNotFoundError):
            manager.get(created.job_id)
    finally:
        manager.close()


def test_rolling_queue_refills_a_finished_slot_without_waiting_for_slow_tail() -> None:
    service = FakeAuthService({
        "slow@mail.com": 0.35,
        "fast@mail.com": 0.04,
        "next@mail.com": 0.04,
    })
    manager = LoginJobManager(service, ttl_seconds=5, cleanup_interval=1)  # type: ignore[arg-type]
    try:
        created = manager.create(
            _request(["slow@mail.com", "fast@mail.com", "next@mail.com"], concurrency=2)
        )
        partial = _wait_until(
            manager,
            created.job_id,
            lambda value: value.items[2].status == LoginJobItemStatus.SUCCEEDED,
        )
        assert partial.items[0].status == LoginJobItemStatus.RUNNING
        assert partial.succeeded == 2
        assert partial.running == 1
        assert partial.queued == 0
    finally:
        manager.close()


def test_large_rolling_job_prunes_acknowledged_events_and_results() -> None:
    count = 300
    service = FakeAuthService({})
    manager = LoginJobManager(service, ttl_seconds=5, cleanup_interval=1)  # type: ignore[arg-type]
    try:
        created = manager.create(
            _request([f"bulk-{index}@mail.com" for index in range(count)], concurrency=24)
        )
        cursor = 0
        largest_delta = 0
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:
            snapshot = manager.get(created.job_id, after_event_id=cursor, include_items=False)
            largest_delta = max(largest_delta, len(snapshot.events))
            cursor = snapshot.last_event_id
            if snapshot.complete:
                break
            time.sleep(0.005)
        else:
            raise AssertionError("large rolling job did not complete")

        # One final acknowledgement releases token-bearing result payloads.
        final = manager.get(created.job_id, after_event_id=cursor, include_items=False)
        assert final.succeeded == count
        assert final.complete is True
        assert largest_delta < count
        state = manager._jobs[created.job_id]  # noqa: SLF001 - memory contract assertion
        assert len(state.events) == 0
        assert all(item.result is None for item in state.items)
    finally:
        manager.close()


def test_cancel_stops_running_item_and_immediately_cancels_queued_item() -> None:
    service = FakeAuthService({"one@mail.com": 0.8, "two@mail.com": 0.8})
    manager = LoginJobManager(service, ttl_seconds=5, cleanup_interval=1)  # type: ignore[arg-type]
    try:
        created = manager.create(_request(["one@mail.com", "two@mail.com"], concurrency=1))
        _wait_until(manager, created.job_id, lambda value: value.running == 1)

        response = manager.cancel(created.job_id)
        assert response.canceled is True
        assert response.status == LoginJobStatus.CANCELING

        final = _wait_until(manager, created.job_id, lambda value: value.complete)
        assert final.status == LoginJobStatus.CANCELED
        assert final.canceled == 2
        assert final.cancelled == 2
        assert final.running == 0
        result_events = [event for event in final.events if event.type == "result"]
        assert len(result_events) == 2
        assert all(event.result and event.result.status == LoginStatus.CANCELED for event in result_events)
        assert service.canceled_task_ids == ["test-task"]
    finally:
        manager.close()


def test_delete_while_canceling_defers_release_until_worker_stops() -> None:
    service = FakeAuthService({"running@mail.com": 1.0, "queued@mail.com": 1.0})
    manager = LoginJobManager(service, ttl_seconds=5, cleanup_interval=1)  # type: ignore[arg-type]
    try:
        created = manager.create(
            _request(["running@mail.com", "queued@mail.com"], concurrency=1)
        )
        _wait_until(manager, created.job_id, lambda value: value.running == 1)
        manager.cancel(created.job_id)

        release = manager.release(created.job_id)
        assert release.released is False

        deadline = time.monotonic() + 1
        while time.monotonic() < deadline:
            try:
                manager.get(created.job_id, include_items=False)
            except LoginJobNotFoundError:
                break
            time.sleep(0.005)
        else:
            raise AssertionError("deferred release did not remove the canceled job")
    finally:
        manager.close()


def test_completed_job_is_removed_after_ttl() -> None:
    manager = LoginJobManager(
        FakeAuthService({"ttl@mail.com": 0.01}),  # type: ignore[arg-type]
        ttl_seconds=0.04,
        cleanup_interval=0.01,
    )
    try:
        created = manager.create(_request(["ttl@mail.com"], concurrency=1))
        _wait_until(manager, created.job_id, lambda value: value.complete)
        time.sleep(0.08)
        with pytest.raises(LoginJobNotFoundError):
            manager.get(created.job_id)
    finally:
        manager.close()


def test_concurrency_and_cursor_boundaries() -> None:
    manager = LoginJobManager(
        FakeAuthService({"cap@mail.com": 0.02}),  # type: ignore[arg-type]
        ttl_seconds=5,
        cleanup_interval=1,
    )
    try:
        created = manager.create(
            LoginJobCreateRequest(
                accounts=[LoginRequest(email="cap@mail.com", password="pw")],
                concurrency=99,
            )
        )
        assert created.mailbox_concurrency == 24
        assert created.concurrency == 24
        assert created.openai_concurrency == 3
        with pytest.raises(ValueError):
            manager.get(created.job_id, after_event_id=-1)
        with pytest.raises(ValidationError):
            LoginJobCreateRequest(accounts=[])
        with pytest.raises(ValidationError):
            LoginJobCreateRequest(
                accounts=[LoginRequest(email="bad@mail.com", password="pw")],
                openai_concurrency=13,
            )
    finally:
        manager.close()
