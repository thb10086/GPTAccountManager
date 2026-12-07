"""Run a redacted real-account smoke test through the incremental login queue."""
from __future__ import annotations

import argparse
import pathlib
import re
import sys
import time


ROOT = pathlib.Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

LINE_RE = re.compile(r"^([^\s@]+@[^\s]+?)----(\S+?)----(\S+)$")


def accounts() -> list[tuple[str, str, str]]:
    rows: list[tuple[str, str, str]] = []
    source = ROOT / "data" / "test_accounts.md"
    for line in source.read_text(encoding="utf-8").splitlines():
        matched = LINE_RE.match(line.strip())
        if matched:
            rows.append((matched.group(1), matched.group(2), matched.group(3)))
    return rows


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--start", type=int, default=0)
    parser.add_argument("--count", type=int, default=2)
    parser.add_argument("--mailbox-concurrency", type=int, default=8)
    parser.add_argument("--openai-concurrency", type=int, default=3)
    parser.add_argument("--proxy", default="http://127.0.0.1:7890")
    args = parser.parse_args()

    from src.openai_auth import OpenAiAuthService
    from src.openai_auth.job_queue import LoginJobManager
    from src.openai_auth.models import LoginJobCreateRequest, LoginRequest

    selected = accounts()[args.start:args.start + args.count]
    service = OpenAiAuthService()
    manager = LoginJobManager(service, default_concurrency=args.mailbox_concurrency, ttl_seconds=60)
    created = manager.create(LoginJobCreateRequest(
        accounts=[
            LoginRequest(
                email=email,
                password=openai_password,
                email_password=mailbox_password,
                proxy=args.proxy or None,
            )
            for email, mailbox_password, openai_password in selected
        ],
        mailbox_concurrency=args.mailbox_concurrency,
        openai_concurrency=args.openai_concurrency,
        task_id="live-login-job-smoke",
    ))
    print(
        f"job={created.job_id[:8]} total={created.total} "
        f"mailbox={created.mailbox_concurrency} openai={created.openai_concurrency}"
    )
    cursor = 0
    wall_started = time.perf_counter()
    first_result_seconds: float | None = None
    results = 0
    try:
        while True:
            snapshot = manager.get(created.job_id, after_event_id=cursor, include_items=False)
            for event in snapshot.events:
                cursor = max(cursor, event.id)
                if event.type != "result":
                    continue
                results += 1
                first_result_seconds = first_result_seconds or (time.perf_counter() - wall_started)
                success = bool(event.result and event.result.success)
                print(
                    f"result {results}/{created.total} email={event.email} "
                    f"success={success} elapsed={event.elapsed_ms}ms"
                )
                if not success and event.result:
                    print(f"  error={event.result.error}")
            if snapshot.complete:
                wall = time.perf_counter() - wall_started
                print(
                    f"summary succeeded={snapshot.succeeded} failed={snapshot.failed} "
                    f"first={first_result_seconds or wall:.2f}s wall={wall:.2f}s"
                )
                manager.release(created.job_id)
                break
            time.sleep(0.15)
    finally:
        manager.close()


if __name__ == "__main__":
    main()
