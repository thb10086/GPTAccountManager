"""Persistent token cache for the mail.com Android OAuth client.

The cache intentionally stores only OAuth tokens and token metadata.  Mailbox
passwords are never persisted.  Writes are atomic and all read/modify/write
operations are protected against concurrent threads in the login service.
"""
from __future__ import annotations

import hashlib
import json
import os
import sys
import tempfile
import threading
import time
from contextlib import contextmanager
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Iterator, Mapping, Optional


_CACHE_VERSION = 1
_CACHE_ENV = "OTP_MAILCOM_TOKEN_CACHE"


def default_mailcom_token_cache_path() -> Path:
    """Return a writable, update-stable default cache path.

    Electron sets ``OTP_MAILCOM_TOKEN_CACHE`` to its user-data directory.  The
    fallback below keeps source runs self-contained while avoiding writes into
    a frozen application's resources directory.
    """

    configured = os.environ.get(_CACHE_ENV, "").strip()
    if configured:
        return Path(os.path.expandvars(configured)).expanduser().resolve()

    if getattr(sys, "frozen", False):
        local_data = os.environ.get("LOCALAPPDATA") or os.environ.get("APPDATA")
        base = Path(local_data).expanduser() if local_data else Path.home() / ".gpt-account-manager"
        return (base / "GPT Account Manager" / "login-service-cache" / "mailcom-tokens.json").resolve()

    service_root = Path(__file__).resolve().parents[2]
    return service_root / "data" / "mailcom-tokens.json"


@dataclass(frozen=True)
class MailComTokenRecord:
    email: str
    client_id: str
    scope_fingerprint: str
    access_token: str
    refresh_token: str
    access_expires_at: float
    refresh_expires_at: Optional[float]
    updated_at: float

    def access_is_valid(self, *, now: Optional[float] = None, leeway_seconds: float = 30.0) -> bool:
        current = time.time() if now is None else now
        return bool(self.access_token) and self.access_expires_at > current + leeway_seconds

    def refresh_is_valid(self, *, now: Optional[float] = None) -> bool:
        current = time.time() if now is None else now
        return bool(self.refresh_token) and (
            self.refresh_expires_at is None or self.refresh_expires_at > current
        )


class _PostgresMailComTokenCache:
    """O(1) mailbox-token storage backed by the embedded PostgreSQL instance."""

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._connection = None

    @staticmethod
    def configured() -> bool:
        return bool(os.environ.get("GPTAM_PG_PORT", "").strip())

    def _connect(self):
        import psycopg

        connection = psycopg.connect(
            host=os.environ.get("GPTAM_PG_HOST", "127.0.0.1"),
            port=int(os.environ["GPTAM_PG_PORT"]),
            dbname=os.environ.get("GPTAM_PG_DATABASE", "gpt_account_manager"),
            user=os.environ.get("GPTAM_PG_USER", "gptam"),
            autocommit=True,
            connect_timeout=5,
        )
        with connection.cursor() as cursor:
            cursor.execute(
                """
                CREATE TABLE IF NOT EXISTS mailbox_token_cache (
                    cache_key text PRIMARY KEY,
                    email text NOT NULL,
                    client_id text NOT NULL,
                    scope_fingerprint text NOT NULL,
                    access_token text NOT NULL,
                    refresh_token text NOT NULL,
                    access_expires_at double precision NOT NULL,
                    refresh_expires_at double precision,
                    updated_at double precision NOT NULL
                )
                """
            )
        return connection

    def _execute(self, callback):
        with self._lock:
            for attempt in range(2):
                try:
                    if self._connection is None or self._connection.closed:
                        self._connection = self._connect()
                    return callback(self._connection)
                except Exception:
                    if self._connection is not None:
                        try:
                            self._connection.close()
                        except Exception:
                            pass
                    self._connection = None
                    if attempt:
                        raise
        return None

    def get(self, key: str) -> Optional[MailComTokenRecord]:
        def query(connection):
            with connection.cursor() as cursor:
                cursor.execute(
                    """
                    SELECT email, client_id, scope_fingerprint, access_token, refresh_token,
                           access_expires_at, refresh_expires_at, updated_at
                    FROM mailbox_token_cache WHERE cache_key = %s
                    """,
                    (key,),
                )
                row = cursor.fetchone()
            if row is None:
                return None
            return MailComTokenRecord(
                email=str(row[0]), client_id=str(row[1]), scope_fingerprint=str(row[2]),
                access_token=str(row[3]), refresh_token=str(row[4]),
                access_expires_at=float(row[5]),
                refresh_expires_at=float(row[6]) if row[6] is not None else None,
                updated_at=float(row[7]),
            )

        return self._execute(query)

    def put(self, key: str, record: MailComTokenRecord) -> None:
        def upsert(connection):
            with connection.cursor() as cursor:
                cursor.execute(
                    """
                    INSERT INTO mailbox_token_cache (
                        cache_key, email, client_id, scope_fingerprint, access_token,
                        refresh_token, access_expires_at, refresh_expires_at, updated_at
                    ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)
                    ON CONFLICT (cache_key) DO UPDATE SET
                        email = EXCLUDED.email,
                        client_id = EXCLUDED.client_id,
                        scope_fingerprint = EXCLUDED.scope_fingerprint,
                        access_token = EXCLUDED.access_token,
                        refresh_token = EXCLUDED.refresh_token,
                        access_expires_at = EXCLUDED.access_expires_at,
                        refresh_expires_at = EXCLUDED.refresh_expires_at,
                        updated_at = EXCLUDED.updated_at
                    """,
                    (
                        key, record.email, record.client_id, record.scope_fingerprint,
                        record.access_token, record.refresh_token, record.access_expires_at,
                        record.refresh_expires_at, record.updated_at,
                    ),
                )

        self._execute(upsert)

    def put_many(self, records: list[tuple[str, MailComTokenRecord]]) -> None:
        if not records:
            return

        def upsert_many(connection):
            values = [
                (
                    key, record.email, record.client_id, record.scope_fingerprint,
                    record.access_token, record.refresh_token, record.access_expires_at,
                    record.refresh_expires_at, record.updated_at,
                )
                for key, record in records
            ]
            with connection.cursor() as cursor:
                cursor.executemany(
                    """
                    INSERT INTO mailbox_token_cache (
                        cache_key, email, client_id, scope_fingerprint, access_token,
                        refresh_token, access_expires_at, refresh_expires_at, updated_at
                    ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)
                    ON CONFLICT (cache_key) DO UPDATE SET
                        email = EXCLUDED.email,
                        client_id = EXCLUDED.client_id,
                        scope_fingerprint = EXCLUDED.scope_fingerprint,
                        access_token = EXCLUDED.access_token,
                        refresh_token = EXCLUDED.refresh_token,
                        access_expires_at = EXCLUDED.access_expires_at,
                        refresh_expires_at = EXCLUDED.refresh_expires_at,
                        updated_at = EXCLUDED.updated_at
                    """,
                    values,
                )

        self._execute(upsert_many)

    def delete(self, key: str) -> None:
        def remove(connection):
            with connection.cursor() as cursor:
                cursor.execute("DELETE FROM mailbox_token_cache WHERE cache_key = %s", (key,))

        self._execute(remove)


@dataclass
class _LockState:
    lock: threading.Lock
    users: int = 0


class MailComTokenCache:
    """Small JSON token cache with process-local thread coordination."""

    _registry_guard = threading.Lock()
    _file_locks: dict[str, threading.RLock] = {}
    _account_locks: dict[str, _LockState] = {}
    _postgres_backend: Optional[_PostgresMailComTokenCache] = None
    _legacy_migration_lock = threading.Lock()
    _legacy_migrated_paths: set[str] = set()

    def __init__(self, path: Optional[Path | str] = None) -> None:
        self._postgres = None
        if path is None and _PostgresMailComTokenCache.configured():
            with self._registry_guard:
                if self._postgres_backend is None:
                    self.__class__._postgres_backend = _PostgresMailComTokenCache()
                self._postgres = self._postgres_backend
        self.path = Path(path) if path is not None else default_mailcom_token_cache_path()
        self.path = self.path.expanduser().resolve()
        path_key = os.path.normcase(str(self.path))
        with self._registry_guard:
            self._file_lock = self._file_locks.setdefault(path_key, threading.RLock())
        self._path_key = path_key
        if self._postgres is not None:
            self._migrate_legacy_cache_once()

    @staticmethod
    def cache_key(email: str, client_id: str, scope: str) -> str:
        normalized_email = email.strip().casefold()
        material = f"{normalized_email}\0{client_id.strip()}\0{scope.strip()}".encode("utf-8")
        return hashlib.sha256(material).hexdigest()

    @staticmethod
    def scope_fingerprint(scope: str) -> str:
        return hashlib.sha256(scope.strip().encode("utf-8")).hexdigest()

    @contextmanager
    def account_lock(self, email: str, client_id: str, scope: str) -> Iterator[None]:
        """Serialize token rotation for the same cache identity.

        mail.com may rotate refresh tokens.  Without this lock, two concurrent
        requests for one mailbox can invalidate each other's refresh token.
        """

        key = f"{self._path_key}:{self.cache_key(email, client_id, scope)}"
        with self._registry_guard:
            state = self._account_locks.get(key)
            if state is None:
                state = _LockState(threading.Lock())
                self._account_locks[key] = state
            state.users += 1

        state.lock.acquire()
        try:
            yield
        finally:
            state.lock.release()
            with self._registry_guard:
                state.users -= 1
                if state.users == 0:
                    self._account_locks.pop(key, None)

    def get(self, email: str, client_id: str, scope: str, *, now: Optional[float] = None) -> Optional[MailComTokenRecord]:
        key = self.cache_key(email, client_id, scope)
        if self._postgres is not None:
            record = self._postgres.get(key)
            current = time.time() if now is None else now
            if record is None or not record.refresh_is_valid(now=current):
                if record is not None:
                    self._postgres.delete(key)
                return None
            if (
                record.email != email.strip().casefold()
                or record.client_id != client_id
                or record.scope_fingerprint != self.scope_fingerprint(scope)
            ):
                self._postgres.delete(key)
                return None
            return record
        with self._file_lock:
            document = self._read_document_unlocked()
            raw = document["entries"].get(key)
            record = self._parse_record(raw)
            current = time.time() if now is None else now
            if record is None or not record.refresh_is_valid(now=current):
                if raw is not None:
                    document["entries"].pop(key, None)
                    self._write_document_unlocked(document)
                return None
            if (
                record.email != email.strip().casefold()
                or record.client_id != client_id
                or record.scope_fingerprint != self.scope_fingerprint(scope)
            ):
                document["entries"].pop(key, None)
                self._write_document_unlocked(document)
                return None
            return record

    def _migrate_legacy_cache_once(self) -> None:
        """Promote the old JSON cache once, avoiding an O(accounts²) miss path."""

        with self._legacy_migration_lock:
            if self._path_key in self._legacy_migrated_paths:
                return
            with self._file_lock:
                entries = self._read_document_unlocked()["entries"]
            records = [
                (key, record)
                for key, raw in entries.items()
                if (record := self._parse_record(raw)) is not None
            ]
            self._postgres.put_many(records)
            self._legacy_migrated_paths.add(self._path_key)

    def put(self, record: MailComTokenRecord, scope: str) -> None:
        if not record.refresh_token or not record.access_token:
            return
        key = self.cache_key(record.email, record.client_id, scope)
        if self._postgres is not None:
            self._postgres.put(key, record)
            return
        with self._file_lock:
            document = self._read_document_unlocked()
            document["entries"][key] = asdict(record)
            self._write_document_unlocked(document)

    def delete(self, email: str, client_id: str, scope: str) -> None:
        key = self.cache_key(email, client_id, scope)
        if self._postgres is not None:
            self._postgres.delete(key)
            return
        with self._file_lock:
            document = self._read_document_unlocked()
            if document["entries"].pop(key, None) is not None:
                self._write_document_unlocked(document)

    def _read_document_unlocked(self) -> dict:
        try:
            raw = json.loads(self.path.read_text(encoding="utf-8"))
        except (FileNotFoundError, OSError, UnicodeError, json.JSONDecodeError):
            return {"version": _CACHE_VERSION, "entries": {}}
        if not isinstance(raw, dict) or raw.get("version") != _CACHE_VERSION:
            return {"version": _CACHE_VERSION, "entries": {}}
        entries = raw.get("entries")
        if not isinstance(entries, dict):
            entries = {}
        return {"version": _CACHE_VERSION, "entries": entries}

    def _write_document_unlocked(self, document: Mapping) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        fd, temporary_name = tempfile.mkstemp(
            prefix=f".{self.path.name}.", suffix=".tmp", dir=str(self.path.parent)
        )
        temporary = Path(temporary_name)
        try:
            with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as stream:
                json.dump(document, stream, ensure_ascii=False, separators=(",", ":"), sort_keys=True)
                stream.flush()
                os.fsync(stream.fileno())
            try:
                os.chmod(temporary, 0o600)
            except OSError:
                pass
            os.replace(temporary, self.path)
            try:
                os.chmod(self.path, 0o600)
            except OSError:
                pass
        finally:
            if temporary.exists():
                try:
                    temporary.unlink()
                except OSError:
                    pass

    @staticmethod
    def _parse_record(raw: object) -> Optional[MailComTokenRecord]:
        if not isinstance(raw, dict):
            return None
        try:
            refresh_expiry = raw.get("refresh_expires_at")
            return MailComTokenRecord(
                email=str(raw["email"]).strip().casefold(),
                client_id=str(raw["client_id"]),
                scope_fingerprint=str(raw["scope_fingerprint"]),
                access_token=str(raw["access_token"]),
                refresh_token=str(raw["refresh_token"]),
                access_expires_at=float(raw["access_expires_at"]),
                refresh_expires_at=float(refresh_expiry) if refresh_expiry is not None else None,
                updated_at=float(raw["updated_at"]),
            )
        except (KeyError, TypeError, ValueError):
            return None


def record_from_token_response(
    *,
    email: str,
    client_id: str,
    scope: str,
    token: Mapping[str, object],
    fallback_refresh_token: str = "",
    now: Optional[float] = None,
) -> MailComTokenRecord:
    current = time.time() if now is None else now

    def _duration(name: str, default: float) -> float:
        try:
            value = float(token.get(name) or default)
        except (TypeError, ValueError):
            value = default
        return max(0.0, value)

    refresh_lifetime = _duration("refresh_token_expires_in", 0.0)
    return MailComTokenRecord(
        email=email.strip().casefold(),
        client_id=client_id,
        scope_fingerprint=MailComTokenCache.scope_fingerprint(scope),
        access_token=str(token.get("access_token") or ""),
        refresh_token=str(token.get("refresh_token") or fallback_refresh_token),
        access_expires_at=current + _duration("expires_in", 3600.0),
        refresh_expires_at=current + refresh_lifetime if refresh_lifetime > 0 else None,
        updated_at=current,
    )


__all__ = [
    "MailComTokenCache",
    "MailComTokenRecord",
    "default_mailcom_token_cache_path",
    "record_from_token_response",
]
