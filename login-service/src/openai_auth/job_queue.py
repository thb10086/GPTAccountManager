"""Thread-safe background queue for incremental OpenAI login results."""
from __future__ import annotations

from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from dataclasses import dataclass, field
from datetime import datetime, timezone
import threading
import time
import uuid
from typing import Optional

from .models import (
    LoginJobCancelResponse,
    LoginJobCreateRequest,
    LoginJobCreated,
    LoginJobEvent,
    LoginJobReleaseResponse,
    LoginJobItem,
    LoginJobItemStatus,
    LoginJobSnapshot,
    LoginJobStatus,
    LoginRequest,
    LoginResult,
    LoginStatus,
)
from .service import OpenAiAuthService


TERMINAL_JOB_STATUSES = {LoginJobStatus.COMPLETED, LoginJobStatus.CANCELED}
TERMINAL_ITEM_STATUSES = {
    LoginJobItemStatus.SUCCEEDED,
    LoginJobItemStatus.FAILED,
    LoginJobItemStatus.CANCELED,
}


class LoginJobNotFoundError(KeyError):
    pass


@dataclass
class _ItemState:
    index: int
    request: LoginRequest
    queued_at: str
    queued_mono: float
    status: LoginJobItemStatus = LoginJobItemStatus.QUEUED
    stage: str = "queued"
    stage_detail: str = ""
    stage_started_mono: float = 0.0
    stage_timings_ms: dict[str, int] = field(default_factory=dict)
    started_at: Optional[str] = None
    started_mono: Optional[float] = None
    completed_at: Optional[str] = None
    completed_mono: Optional[float] = None
    result: Optional[LoginResult] = None


@dataclass
class _JobState:
    job_id: str
    task_id: str
    mailbox_concurrency: int
    openai_concurrency: int
    created_at: str
    created_mono: float
    items: list[_ItemState]
    openai_gate: object
    cancel_event: threading.Event = field(default_factory=threading.Event)
    status: LoginJobStatus = LoginJobStatus.QUEUED
    started_at: Optional[str] = None
    started_mono: Optional[float] = None
    completed_at: Optional[str] = None
    completed_mono: Optional[float] = None
    events: list[LoginJobEvent] = field(default_factory=list)
    next_event_id: int = 1
    coordinator: Optional[threading.Thread] = None
    release_when_complete: bool = False
    queued_count: int = 0
    running_count: int = 0
    succeeded_count: int = 0
    failed_count: int = 0
    canceled_count: int = 0


class LoginJobManager:
    """Own background login jobs and expose cursor-based incremental snapshots."""

    def __init__(
        self,
        auth_service: OpenAiAuthService,
        default_concurrency: int = 12,
        ttl_seconds: float = 3600,
        cleanup_interval: float = 30,
    ) -> None:
        self.auth_service = auth_service
        self.default_concurrency = min(24, max(1, int(default_concurrency)))
        self.ttl_seconds = max(0.01, float(ttl_seconds))
        self.cleanup_interval = max(0.01, float(cleanup_interval))
        self._jobs: dict[str, _JobState] = {}
        self._lock = threading.RLock()
        self._closed = threading.Event()
        self._cleanup_thread = threading.Thread(
            target=self._cleanup_loop,
            name="login-job-cleanup",
            daemon=True,
        )
        self._cleanup_thread.start()

    def create(self, request: LoginJobCreateRequest) -> LoginJobCreated:
        if not request.accounts:
            raise ValueError("accounts must not be empty")
        requested_mailbox = request.mailbox_concurrency or request.concurrency
        mailbox_concurrency = min(24, max(1, requested_mailbox or self.default_concurrency))
        openai_concurrency = min(
            12,
            max(1, request.openai_concurrency or min(3, mailbox_concurrency)),
        )
        now_wall = _utc_now()
        now_mono = time.monotonic()
        job_id = uuid.uuid4().hex
        task_id = (request.task_id or job_id).strip() or job_id
        gate_factory = getattr(self.auth_service, "create_openai_gate", None)
        if callable(gate_factory):
            openai_gate = gate_factory(openai_concurrency)
        else:
            openai_gate = threading.Semaphore(openai_concurrency)
        items = [
            _ItemState(
                index=index,
                request=_copy_request(account, task_id),
                queued_at=now_wall,
                queued_mono=now_mono,
                stage_started_mono=now_mono,
            )
            for index, account in enumerate(request.accounts)
        ]
        job = _JobState(
            job_id=job_id,
            task_id=task_id,
            mailbox_concurrency=mailbox_concurrency,
            openai_concurrency=openai_concurrency,
            created_at=now_wall,
            created_mono=now_mono,
            items=items,
            openai_gate=openai_gate,
            queued_count=len(items),
        )
        with self._lock:
            if self._closed.is_set():
                raise RuntimeError("login job manager is closed")
            self._jobs[job_id] = job
            self._append_event_locked(job, event_type="job", stage="queued", detail="任务已进入队列")
        coordinator = threading.Thread(
            target=self._run_job,
            args=(job_id,),
            name=f"login-job-{job_id[:8]}",
            daemon=True,
        )
        job.coordinator = coordinator
        coordinator.start()
        return LoginJobCreated(
            job_id=job_id,
            task_id=task_id,
            status=LoginJobStatus.QUEUED,
            total=len(items),
            concurrency=mailbox_concurrency,
            mailbox_concurrency=mailbox_concurrency,
            openai_concurrency=openai_concurrency,
            created_at=now_wall,
        )

    def get(
        self,
        job_id: str,
        after_event_id: int = 0,
        include_items: bool = True,
    ) -> LoginJobSnapshot:
        if after_event_id < 0:
            raise ValueError("after_event_id must be non-negative")
        self.cleanup()
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None:
                raise LoginJobNotFoundError(job_id)
            if after_event_id:
                # The desktop client uses a monotonic cursor. Discard events it
                # has acknowledged so long jobs keep bounded memory and polling
                # does not repeatedly scan the full event history.
                for event in job.events:
                    if event.id <= after_event_id and event.type == "result" and event.index is not None:
                        job.items[event.index].result = None
                job.events = [event for event in job.events if event.id > after_event_id]
            return self._snapshot_locked(job, after_event_id, include_items)

    def cancel(self, job_id: str) -> LoginJobCancelResponse:
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None:
                raise LoginJobNotFoundError(job_id)
            if job.status in TERMINAL_JOB_STATUSES:
                return LoginJobCancelResponse(job_id=job_id, status=job.status, canceled=False)
            self._request_cancel_locked(job)
        # Also notify any legacy task registered directly on the auth service.
        self.auth_service.cancel_task(job.task_id)
        return LoginJobCancelResponse(
            job_id=job_id,
            status=LoginJobStatus.CANCELING,
            canceled=True,
        )

    def cancel_by_task_id(self, task_id: str) -> bool:
        with self._lock:
            job_ids = [
                job.job_id
                for job in self._jobs.values()
                if job.task_id == task_id and job.status not in TERMINAL_JOB_STATUSES
            ]
        canceled = False
        for job_id in job_ids:
            canceled = self.cancel(job_id).canceled or canceled
        return canceled

    def release(self, job_id: str) -> LoginJobReleaseResponse:
        """Discard now, or cancel and discard automatically after workers stop."""
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None:
                raise LoginJobNotFoundError(job_id)
            if job.status in TERMINAL_JOB_STATUSES:
                self._jobs.pop(job_id, None)
                return LoginJobReleaseResponse(job_id=job_id, released=True)
            job.release_when_complete = True
            self._request_cancel_locked(job)
            task_id = job.task_id
        self.auth_service.cancel_task(task_id)
        return LoginJobReleaseResponse(job_id=job_id, released=False)

    def _request_cancel_locked(self, job: _JobState) -> None:
        if not job.cancel_event.is_set():
            job.cancel_event.set()
            job.status = LoginJobStatus.CANCELING
            self._append_event_locked(
                job,
                event_type="job",
                stage="canceling",
                detail="正在取消任务",
            )
        for item in job.items:
            if item.status == LoginJobItemStatus.QUEUED:
                self._finish_canceled_locked(job, item)


    def cleanup(self) -> int:
        now = time.monotonic()
        with self._lock:
            expired = [
                job_id
                for job_id, job in self._jobs.items()
                if job.completed_mono is not None
                and now - job.completed_mono >= self.ttl_seconds
            ]
            for job_id in expired:
                self._jobs.pop(job_id, None)
            return len(expired)

    def close(self, wait_timeout: float = 1.0) -> None:
        if self._closed.is_set():
            return
        self._closed.set()
        with self._lock:
            active_ids = [
                job_id
                for job_id, job in self._jobs.items()
                if job.status not in TERMINAL_JOB_STATUSES
            ]
            coordinators = [
                job.coordinator for job in self._jobs.values() if job.coordinator is not None
            ]
        for job_id in active_ids:
            try:
                self.cancel(job_id)
            except LoginJobNotFoundError:
                pass
        deadline = time.monotonic() + max(0, wait_timeout)
        for coordinator in coordinators:
            coordinator.join(timeout=max(0, deadline - time.monotonic()))
        self._cleanup_thread.join(timeout=max(0, deadline - time.monotonic()))

    def _cleanup_loop(self) -> None:
        while not self._closed.wait(self.cleanup_interval):
            self.cleanup()

    def _run_job(self, job_id: str) -> None:
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None:
                return
            if job.cancel_event.is_set():
                self._complete_job_locked(job)
                return
            job.status = LoginJobStatus.RUNNING
            job.started_at = _utc_now()
            job.started_mono = time.monotonic()
            self._append_event_locked(
                job,
                event_type="job",
                stage="running",
                detail="任务已开始执行",
            )

        with ThreadPoolExecutor(
            max_workers=job.mailbox_concurrency,
            thread_name_prefix=f"login-worker-{job.job_id[:6]}",
        ) as executor:
            indexes = iter(range(len(job.items)))
            pending = set()
            prefetch = max(job.mailbox_concurrency, job.mailbox_concurrency * 2)

            def fill_pending() -> None:
                while len(pending) < prefetch and not job.cancel_event.is_set():
                    try:
                        index = next(indexes)
                    except StopIteration:
                        return
                    pending.add(executor.submit(self._run_item, job_id, index))

            fill_pending()
            while pending:
                completed, pending = wait(pending, return_when=FIRST_COMPLETED)
                for future in completed:
                    try:
                        future.result()
                    except Exception:
                        # _run_item normalizes failures; this is a final containment guard.
                        continue
                fill_pending()

        with self._lock:
            current = self._jobs.get(job_id)
            if current is not None:
                self._complete_job_locked(current)

    def _run_item(self, job_id: str, index: int) -> None:
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None:
                return
            item = job.items[index]
            if item.status in TERMINAL_ITEM_STATUSES:
                return
            if job.cancel_event.is_set():
                self._finish_canceled_locked(job, item)
                return
            now_mono = time.monotonic()
            item.status = LoginJobItemStatus.RUNNING
            job.queued_count = max(0, job.queued_count - 1)
            job.running_count += 1
            item.started_at = _utc_now()
            item.started_mono = now_mono
            self._set_stage_locked(job, item, "starting", "开始登录", now_mono)

        def report_stage(stage: str, detail: str = "") -> None:
            self._report_stage(job_id, index, stage, detail)

        try:
            result = self.auth_service._login_sync(
                item.request,
                job.cancel_event,
                report_stage,
                job.openai_gate,
            )
        except Exception as exc:  # noqa: BLE001 - worker must always produce a result event
            result = LoginResult(
                email=item.request.email,
                status=LoginStatus.ERROR,
                success=False,
                error=f"登录执行异常：{exc}",
                elapsed_ms=_elapsed_ms(item.started_mono or item.queued_mono),
            )

        with self._lock:
            current = self._jobs.get(job_id)
            if current is None:
                return
            item = current.items[index]
            if item.status in TERMINAL_ITEM_STATUSES:
                return
            if current.cancel_event.is_set() or result.status == LoginStatus.CANCELED:
                item.status = LoginJobItemStatus.CANCELED
                current.canceled_count += 1
                final_stage = "canceled"
            elif result.success:
                item.status = LoginJobItemStatus.SUCCEEDED
                current.succeeded_count += 1
                final_stage = "completed"
            else:
                item.status = LoginJobItemStatus.FAILED
                current.failed_count += 1
                final_stage = "failed"
            current.running_count = max(0, current.running_count - 1)
            now_mono = time.monotonic()
            item.result = result
            item.completed_at = _utc_now()
            item.completed_mono = now_mono
            self._set_stage_locked(
                current,
                item,
                final_stage,
                result.error or ("登录完成" if result.success else "登录失败"),
                now_mono,
            )
            self._append_event_locked(
                current,
                event_type="result",
                item=item,
                stage=final_stage,
                detail=result.error or "",
                result=result,
            )

    def _report_stage(self, job_id: str, index: int, stage: str, detail: str) -> None:
        normalized_stage = (stage or "running").strip().lower() or "running"
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None:
                return
            item = job.items[index]
            if item.status in TERMINAL_ITEM_STATUSES:
                return
            self._set_stage_locked(
                job,
                item,
                normalized_stage,
                detail or "",
                time.monotonic(),
            )

    def _set_stage_locked(
        self,
        job: _JobState,
        item: _ItemState,
        stage: str,
        detail: str,
        now_mono: float,
    ) -> None:
        if item.stage == stage and item.stage_detail == detail:
            return
        if item.stage_started_mono:
            spent = max(0, int((now_mono - item.stage_started_mono) * 1000))
            item.stage_timings_ms[item.stage] = item.stage_timings_ms.get(item.stage, 0) + spent
        item.stage = stage
        item.stage_detail = detail
        item.stage_started_mono = now_mono
        self._append_event_locked(
            job,
            event_type="stage",
            item=item,
            stage=stage,
            detail=detail,
        )

    def _finish_canceled_locked(self, job: _JobState, item: _ItemState) -> None:
        now_mono = time.monotonic()
        result = LoginResult(
            email=item.request.email,
            status=LoginStatus.CANCELED,
            success=False,
            error="任务已取消",
            elapsed_ms=_elapsed_ms(item.started_mono or item.queued_mono, now_mono),
        )
        item.status = LoginJobItemStatus.CANCELED
        job.queued_count = max(0, job.queued_count - 1)
        job.canceled_count += 1
        item.result = result
        item.completed_at = _utc_now()
        item.completed_mono = now_mono
        self._set_stage_locked(job, item, "canceled", "任务已取消", now_mono)
        self._append_event_locked(
            job,
            event_type="result",
            item=item,
            stage="canceled",
            detail="任务已取消",
            result=result,
        )

    def _complete_job_locked(self, job: _JobState) -> None:
        if job.status in TERMINAL_JOB_STATUSES:
            return
        now_mono = time.monotonic()
        job.completed_at = _utc_now()
        job.completed_mono = now_mono
        if job.cancel_event.is_set():
            job.status = LoginJobStatus.CANCELED
            stage = "canceled"
            detail = "任务已取消"
        else:
            job.status = LoginJobStatus.COMPLETED
            stage = "completed"
            detail = "任务已完成"
        self._append_event_locked(job, event_type="job", stage=stage, detail=detail)
        if job.release_when_complete:
            self._jobs.pop(job.job_id, None)
            job.events.clear()
            job.items.clear()

    def _append_event_locked(
        self,
        job: _JobState,
        event_type: str,
        item: Optional[_ItemState] = None,
        stage: Optional[str] = None,
        detail: str = "",
        result: Optional[LoginResult] = None,
    ) -> None:
        elapsed_start = item.started_mono if item and item.started_mono else job.started_mono
        if elapsed_start is None:
            elapsed_start = item.queued_mono if item else job.created_mono
        event = LoginJobEvent(
            id=job.next_event_id,
            type=event_type,
            timestamp=_utc_now(),
            index=item.index if item else None,
            email=item.request.email if item else None,
            status=item.status if item else None,
            stage=stage,
            detail=detail,
            elapsed_ms=_elapsed_ms(elapsed_start),
            result=result,
        )
        job.next_event_id += 1
        job.events.append(event)

    def _snapshot_locked(
        self,
        job: _JobState,
        after_event_id: int,
        include_items: bool,
    ) -> LoginJobSnapshot:
        now_mono = time.monotonic()
        queued = job.queued_count
        running = job.running_count
        succeeded = job.succeeded_count
        failed = job.failed_count
        canceled = job.canceled_count
        completed = succeeded + failed + canceled
        total = len(job.items)
        terminal = job.status in TERMINAL_JOB_STATUSES
        end_mono = job.completed_mono or now_mono
        start_mono = job.started_mono or job.created_mono
        last_event_id = job.next_event_id - 1
        return LoginJobSnapshot(
            job_id=job.job_id,
            task_id=job.task_id,
            status=job.status,
            total=total,
            queued=queued,
            running=running,
            succeeded=succeeded,
            failed=failed,
            canceled=canceled,
            cancelled=canceled,
            completed=completed,
            complete=terminal and completed == total,
            progress=round((completed / total * 100) if total else 100.0, 2),
            concurrency=job.mailbox_concurrency,
            mailbox_concurrency=job.mailbox_concurrency,
            openai_concurrency=job.openai_concurrency,
            elapsed_ms=_elapsed_ms(start_mono, end_mono),
            created_at=job.created_at,
            started_at=job.started_at,
            completed_at=job.completed_at,
            last_event_id=last_event_id,
            next_event_id=last_event_id,
            items=(
                [self._item_snapshot(item, now_mono) for item in job.items]
                if include_items else []
            ),
            events=[event for event in job.events if event.id > after_event_id],
        )

    @staticmethod
    def _item_snapshot(item: _ItemState, now_mono: float) -> LoginJobItem:
        end_mono = item.completed_mono or now_mono
        start_mono = item.started_mono or item.queued_mono
        timings = dict(item.stage_timings_ms)
        if item.stage_started_mono and item.status not in TERMINAL_ITEM_STATUSES:
            timings[item.stage] = timings.get(item.stage, 0) + _elapsed_ms(
                item.stage_started_mono,
                now_mono,
            )
        return LoginJobItem(
            index=item.index,
            email=item.request.email,
            status=item.status,
            stage=item.stage,
            stage_detail=item.stage_detail,
            elapsed_ms=_elapsed_ms(start_mono, end_mono),
            stage_elapsed_ms=_elapsed_ms(item.stage_started_mono or start_mono, end_mono),
            stage_timings_ms=timings,
            queued_at=item.queued_at,
            started_at=item.started_at,
            completed_at=item.completed_at,
            result=item.result,
        )


def _copy_request(request: LoginRequest, task_id: str) -> LoginRequest:
    if hasattr(request, "model_copy"):
        return request.model_copy(update={"task_id": task_id})
    return request.copy(update={"task_id": task_id})


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _elapsed_ms(start: float, end: Optional[float] = None) -> int:
    return max(0, int(((end if end is not None else time.monotonic()) - start) * 1000))
