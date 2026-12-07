from __future__ import annotations

import threading
import time

from fastapi.testclient import TestClient

import app as app_module
from src.openai_auth.job_queue import LoginJobManager
from src.openai_auth.models import LoginResult, LoginStatus


class ApiFakeAuthService:
    @staticmethod
    def create_openai_gate(limit: int):
        return threading.Semaphore(limit)

    @staticmethod
    def cancel_task(_task_id: str) -> bool:
        return True

    @staticmethod
    def _login_sync(request, cancel_event, stage_reporter, openai_gate):
        stage_reporter("connecting_mailbox", "Connecting mailbox")
        with openai_gate:
            stage_reporter("sending_otp", "Sending OTP")
        stage_reporter("waiting_otp", "Waiting OTP")
        for _ in range(10):
            if cancel_event.is_set():
                return LoginResult(
                    email=request.email,
                    status=LoginStatus.CANCELED,
                    success=False,
                    error="Task canceled",
                )
            time.sleep(0.002)
        return LoginResult(email=request.email, status=LoginStatus.SUCCESS, success=True)


def test_job_http_create_poll_cursor_and_errors(monkeypatch) -> None:
    manager = LoginJobManager(
        ApiFakeAuthService(),  # type: ignore[arg-type]
        ttl_seconds=5,
        cleanup_interval=1,
    )
    monkeypatch.setattr(app_module, "job_manager", manager)
    monkeypatch.setattr(app_module, "_service_token", "")
    with TestClient(app_module.app) as client:
        created_response = client.post(
            "/auth/jobs",
            json={
                "accounts": [
                    {"email": "api-fast@mail.com", "password": "pw"},
                    {"email": "api-second@mail.com", "password": "pw"},
                ],
                "mailbox_concurrency": 2,
                "openai_concurrency": 1,
                "task_id": "api-task",
            },
        )
        assert created_response.status_code == 202
        created = created_response.json()
        assert created["job_id"]
        assert created["mailbox_concurrency"] == 2
        assert created["openai_concurrency"] == 1

        first = client.get(f"/auth/jobs/{created['job_id']}")
        assert first.status_code == 200
        cursor = first.json()["next_event_id"]

        deadline = time.monotonic() + 2
        final = None
        while time.monotonic() < deadline:
            response = client.get(
                f"/auth/jobs/{created['job_id']}",
                params={"after_event_id": cursor, "include_items": False},
            )
            assert response.status_code == 200
            body = response.json()
            assert all(event["id"] > cursor for event in body["events"])
            assert body["items"] == []
            if body["complete"]:
                final = body
                break
            time.sleep(0.005)
        assert final is not None
        assert final["succeeded"] == 2
        assert any(event["type"] == "result" for event in final["events"])

        assert client.get("/auth/jobs/missing").status_code == 404
        assert client.post("/auth/jobs/missing/cancel").status_code == 404
        assert client.delete("/auth/jobs/missing").status_code == 404
        assert client.get(
            f"/auth/jobs/{created['job_id']}",
            params={"after_event_id": -1},
        ).status_code == 422
        assert client.post("/auth/jobs", json={"accounts": []}).status_code == 422
        released = client.delete(f"/auth/jobs/{created['job_id']}")
        assert released.status_code == 200
        assert released.json()["released"] is True
        assert client.get(f"/auth/jobs/{created['job_id']}").status_code == 404
