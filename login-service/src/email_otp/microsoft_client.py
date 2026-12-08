"""微软邮箱 OAuth2 读信客户端（Microsoft Graph 主链路 + IMAP XOAUTH2 自动降级）。

专为 `email----password----client_id----refresh_token` 导入格式设计：
1. 主链路走 Microsoft Graph API (`https://graph.microsoft.com/v1.0`)，同时扫描
   `inbox` 与 `junkemail`（OpenAI 验证码邮件经常进入垃圾箱）；
2. 若该 `refresh_token` 仅授权了 `IMAP.AccessAsUser.All`（Graph 返回 401/403 或
   token 响应仅含 IMAP 作用域），自动降级到 `outlook.office365.com:993` 的
   IMAP XOAUTH2 认证，并扫描 `INBOX` 与 `Junk`；
3. 微软每次刷新可能轮换 `refresh_token`，通过 `rotated_refresh_token` 属性暴露
   新值，由上层持久化回账户库，防止下次取码失效。

与 ImapEmailClient / MailComApiClient 保持完全同构的上下文管理器与方法契约：
  with MicrosoftOAuthEmailClient(email, client_id, refresh_token, config) as client:
      uid = client.latest_uid(from_sender, subject_contains, deep=True)
      mail = client.fetch_latest(from_sender, subject_contains)
"""
from __future__ import annotations

import email as email_lib
import html as html_lib
import imaplib
import logging
import re
import time
from typing import Any, Optional
from urllib.parse import quote

from curl_cffi import CurlError
from curl_cffi import requests as cffi_requests

from .imap_client import (
    FetchedEmail,
    ImapEmailClient,
    ImapError,
    _TunneledIMAP4SSL,
)
from .mailcom_token_cache import MailComTokenCache, MailComTokenRecord
from .providers import ProviderConfig
from ..proxy import ProxyError, normalize_proxy_url, open_proxy_tunnel, to_curl_proxy_url

logger = logging.getLogger(__name__)

CONSUMERS_TOKEN_URL = "https://login.microsoftonline.com/consumers/oauth2/v2.0/token"
COMMON_TOKEN_URL = "https://login.microsoftonline.com/common/oauth2/v2.0/token"
GRAPH_API_BASE = "https://graph.microsoft.com/v1.0"
GRAPH_OAUTH_SCOPE = "https://graph.microsoft.com/.default"
OUTLOOK_IMAP_HOST = "outlook.office365.com"
OUTLOOK_IMAP_PORT = 993
IMAP_OAUTH_SCOPE = "https://outlook.office.com/IMAP.AccessAsUser.All offline_access"

_BODY_PREVIEW_LIMIT = 4000
_GRAPH_TOP = 15
_IMAP_RECENT_LIMIT = 10
_SCRIPT_STYLE_RE = re.compile(r"<(?:script|style)[^>]*>.*?</(?:script|style)>", re.IGNORECASE | re.DOTALL)
_HTML_TAG_RE = re.compile(r"<[^>]+>")
_MULTI_SPACE_RE = re.compile(r"[ \t\r\f\v]+")
_MULTI_NEWLINE_RE = re.compile(r"\n{3,}")


def _pick(data: Any, *names: str) -> Any:
    """兼容 Graph (camelCase) 与旧版 REST (PascalCase) 字段名。"""
    if not isinstance(data, dict):
        return None
    for name in names:
        if name in data and data[name] is not None:
            return data[name]
    return None


def _strip_html(raw: str) -> str:
    if not raw:
        return ""
    cleaned = _SCRIPT_STYLE_RE.sub(" ", raw)
    cleaned = re.sub(r"<(?:br|/p|/div|/tr|/li)\b[^>]*>", "\n", cleaned, flags=re.IGNORECASE)
    cleaned = _HTML_TAG_RE.sub(" ", cleaned)
    cleaned = html_lib.unescape(cleaned)
    cleaned = _MULTI_SPACE_RE.sub(" ", cleaned)
    cleaned = _MULTI_NEWLINE_RE.sub("\n\n", cleaned)
    return cleaned.strip()


class MicrosoftOAuthEmailClient:
    """单账户微软邮箱 OAuth2 客户端（Graph API + IMAP XOAUTH2 兜底）。"""

    def __init__(
        self,
        email_addr: str,
        client_id: str,
        refresh_token: str,
        config: ProviderConfig,
        timeout: int = 40,
        proxy: Optional[str] = None,
        token_cache: Optional[MailComTokenCache] = None,
    ) -> None:
        self.email_addr = email_addr.strip().lower()
        self.client_id = client_id.strip()
        self.initial_refresh_token = refresh_token.strip()
        self.refresh_token = self.initial_refresh_token
        self.config = config
        self.timeout = timeout
        self.proxy = normalize_proxy_url(proxy) or None
        if proxy and not self.proxy:
            raise ProxyError("代理地址格式不正确")
        self._token_cache = token_cache

        self._session: Optional[cffi_requests.Session] = None
        self._imap_conn: Optional[imaplib.IMAP4] = None
        self._access_token: str = ""
        self._token_expires_at: float = 0.0
        self._granted_scopes: str = ""
        self._token_endpoint: str = CONSUMERS_TOKEN_URL
        self._mode: str = "graph"  # "graph" | "imap"
        self._rotated_refresh_token: Optional[str] = None
        # 微软官方 OAuth / Graph 端点默认直连优先（商业住宅代理如 BrightData 常拦截
        # login.microsoftonline.com 返回 CONNECT 403，且直连更省流量、延迟更低）；
        # 若直连网络不通且配置了代理，则自动切换走代理。
        self._use_proxy_for_http: bool = False

    @property
    def rotated_refresh_token(self) -> Optional[str]:
        """若微软在刷新时返回了新的 refresh_token，则暴露给上层持久化。"""
        if self._rotated_refresh_token and self._rotated_refresh_token != self.initial_refresh_token:
            return self._rotated_refresh_token
        return None

    # ── 连接与生命周期 ────────────────────────────────────────
    def connect(self) -> None:
        if not self.client_id or not self.refresh_token:
            raise ImapError("微软邮箱缺少 client_id 或 refresh_token")
        self._session = cffi_requests.Session()
        # 优先显式申请 Graph .default 作用域（实测 9e5f94bc 等消费级 RT 不带 scope 会签发 IMAP 令牌）
        try:
            self._ensure_token(scope=GRAPH_OAUTH_SCOPE)
        except ImapError as exc:
            if "scope" in str(exc).lower() or "aadsts" in str(exc).lower():
                self._ensure_token(force=True, scope=None)
            else:
                raise
        scopes_low = self._granted_scopes.lower()
        if (
            "imap.accessasuser.all" in scopes_low
            and "mail.read" not in scopes_low
            and "graph.microsoft.com" not in scopes_low
        ):
            logger.info("[%s] 微软令牌为 IMAP 作用域，直接启用 IMAP XOAUTH2", self.email_addr)
            self._switch_to_imap(reacquire_token=False)

    def disconnect(self) -> None:
        self._close_imap()
        if self._session is not None:
            try:
                self._session.close()
            except Exception:  # noqa: BLE001
                pass
            self._session = None

    def __enter__(self) -> "MicrosoftOAuthEmailClient":
        self.connect()
        return self

    def __exit__(self, *_exc: object) -> None:
        self.disconnect()

    def _close_imap(self) -> None:
        if self._imap_conn is not None:
            try:
                self._imap_conn.logout()
            except Exception:  # noqa: BLE001
                pass
            self._imap_conn = None

    # ── OAuth2 Token 刷新 ─────────────────────────────────────
    def _proxies(self) -> Optional[dict[str, str]]:
        if not self.proxy:
            return None
        curl_proxy = to_curl_proxy_url(self.proxy)
        return {"http": curl_proxy, "https": curl_proxy}

    def _http_call(self, method: str, url: str, **kwargs):
        """执行微软 HTTP 请求：直连优先，传输失败时自动回退到已配置代理。"""
        if self._session is None:
            raise ImapError("微软邮箱客户端尚未连接")
        attempts: list[bool] = [self._use_proxy_for_http]
        if self.proxy:
            attempts.append(not self._use_proxy_for_http)

        last_exc: Optional[Exception] = None
        for use_proxy in attempts:
            proxies = self._proxies() if use_proxy else None
            try:
                fn = self._session.post if method == "POST" else self._session.get
                # 仅在明确走代理时传 proxies；直连时禁用环境代理劫持
                call_kwargs = dict(kwargs)
                if proxies is not None:
                    call_kwargs["proxies"] = proxies
                else:
                    call_kwargs["proxies"] = {"http": "", "https": ""}
                resp = fn(url, **call_kwargs)
                self._use_proxy_for_http = use_proxy
                return resp
            except CurlError as exc:
                last_exc = exc
                logger.debug(
                    "[%s] 微软请求 %s（proxy=%s）失败，尝试切换链路：%s",
                    self.email_addr, method, use_proxy, exc,
                )
                continue
        assert last_exc is not None
        raise last_exc

    def _request_token(self, endpoint: str, scope: Optional[str] = None) -> tuple[int, dict[str, Any]]:
        if self._session is None:
            raise ImapError("微软邮箱客户端尚未连接")
        form: dict[str, str] = {
            "client_id": self.client_id,
            "grant_type": "refresh_token",
            "refresh_token": self.refresh_token,
        }
        if scope:
            form["scope"] = scope
        try:
            resp = self._http_call(
                "POST",
                endpoint,
                data=form,
                headers={"Accept": "application/json"},
                timeout=self.timeout,
            )
        except CurlError as exc:
            raise ImapError(f"无法连接微软授权服务（请检查网络或代理配置）：{exc}") from exc
        except Exception as exc:  # noqa: BLE001
            raise ImapError(f"微软授权请求异常：{exc}") from exc
        try:
            payload = resp.json()
            if not isinstance(payload, dict):
                payload = {}
        except Exception:  # noqa: BLE001
            payload = {}
        return resp.status_code, payload

    def _cache_scope_key(self, scope: Optional[str]) -> str:
        return f"ms:{(scope or 'default').strip().lower()}"

    def _read_cached_token(self, scope: Optional[str]) -> Optional[MailComTokenRecord]:
        if self._token_cache is None:
            return None
        try:
            return self._token_cache.get(
                self.email_addr,
                self.client_id,
                self._cache_scope_key(scope),
            )
        except Exception as exc:  # noqa: BLE001 - 缓存读写故障绝不能阻断取码
            logger.debug("[%s] 读取微软令牌缓存失败：%s", self.email_addr, exc)
            return None

    def _write_cached_token(self, scope: Optional[str], access_token: str, expires_at: float) -> None:
        if self._token_cache is None or not access_token or not self.refresh_token:
            return
        cache_scope = self._cache_scope_key(scope)
        record = MailComTokenRecord(
            email=self.email_addr,
            client_id=self.client_id,
            scope_fingerprint=MailComTokenCache.scope_fingerprint(cache_scope),
            access_token=access_token,
            refresh_token=self.refresh_token,
            access_expires_at=expires_at,
            refresh_expires_at=None,
            updated_at=time.time(),
        )
        try:
            self._token_cache.put(record, cache_scope)
        except Exception as exc:  # noqa: BLE001
            logger.debug("[%s] 写入微软令牌缓存失败：%s", self.email_addr, exc)

    def _delete_cached_token(self, scope: Optional[str]) -> None:
        if self._token_cache is None:
            return
        try:
            self._token_cache.delete(
                self.email_addr,
                self.client_id,
                self._cache_scope_key(scope),
            )
        except Exception:  # noqa: BLE001
            return

    def _ensure_token(self, *, force: bool = False, scope: Optional[str] = None) -> str:
        if not force and self._access_token and time.time() < self._token_expires_at - 90:
            return self._access_token

        cache_scope = self._cache_scope_key(scope)
        if self._token_cache is not None:
            with self._token_cache.account_lock(self.email_addr, self.client_id, cache_scope):
                return self._ensure_token_locked(force=force, scope=scope)
        return self._ensure_token_locked(force=force, scope=scope)

    def _ensure_token_locked(self, *, force: bool = False, scope: Optional[str] = None) -> str:
        if not force and self._access_token and time.time() < self._token_expires_at - 90:
            return self._access_token

        cached = self._read_cached_token(scope)
        used_cached_rt = False
        if cached is not None:
            if cached.refresh_token and cached.refresh_token != self.refresh_token:
                self.refresh_token = cached.refresh_token
                if cached.refresh_token != self.initial_refresh_token:
                    self._rotated_refresh_token = cached.refresh_token
                used_cached_rt = True
            if not force and cached.access_is_valid(leeway_seconds=90):
                self._access_token = cached.access_token
                self._token_expires_at = cached.access_expires_at
                if scope == GRAPH_OAUTH_SCOPE:
                    self._granted_scopes = "https://graph.microsoft.com/Mail.Read"
                elif scope == IMAP_OAUTH_SCOPE:
                    self._granted_scopes = IMAP_OAUTH_SCOPE
                return self._access_token

        endpoints = [self._token_endpoint]
        alt = COMMON_TOKEN_URL if self._token_endpoint == CONSUMERS_TOKEN_URL else CONSUMERS_TOKEN_URL
        endpoints.append(alt)

        last_error = ""
        for idx, endpoint in enumerate(endpoints):
            status_code, data = self._request_token(endpoint, scope=scope)
            if status_code == 200 and data.get("access_token"):
                self._token_endpoint = endpoint
                self._access_token = str(data["access_token"])
                try:
                    expires_in = max(60, int(data.get("expires_in") or 3600))
                except (TypeError, ValueError):
                    expires_in = 3600
                self._token_expires_at = time.time() + expires_in
                self._granted_scopes = str(data.get("scope") or self._granted_scopes or "")
                new_rt = str(data.get("refresh_token") or "").strip()
                if new_rt:
                    self.refresh_token = new_rt
                    if new_rt != self.initial_refresh_token:
                        self._rotated_refresh_token = new_rt
                self._write_cached_token(scope, self._access_token, self._token_expires_at)
                return self._access_token

            err_code = str(data.get("error") or "").strip()
            err_desc = str(data.get("error_description") or "").strip()
            last_error = f"{err_code}: {err_desc}".strip(": ") or f"HTTP {status_code}"
            low = last_error.lower()
            # 若使用了旧缓存 RT 导致 invalid_grant，回退到调用方传入的最新初始 RT 重试一次
            if (
                used_cached_rt
                and err_code == "invalid_grant"
                and self.initial_refresh_token
                and self.refresh_token != self.initial_refresh_token
            ):
                self._delete_cached_token(scope)
                self.refresh_token = self.initial_refresh_token
                self._rotated_refresh_token = None
                used_cached_rt = False
                return self._ensure_token_locked(force=True, scope=scope)
            # AADSTS50196 / AADSTS90033 为微软瞬时节流，并非 RT 失效
            if status_code == 429 or any(code in low for code in ("aadsts50196", "aadsts90033", "temporarily unavailable")):
                raise ImapError(f"微软令牌刷新被限流（请稍后重试）：{err_desc[:180] or err_code or f'HTTP {status_code}'}")
            if err_code == "invalid_grant" and "scope" not in low and "aadsts70000" in low:
                self._delete_cached_token(scope)
                # 明确 RT 失效/被吊销，无需重试备用端点
                raise ImapError("微软邮箱 Refresh Token 已失效或被撤销，请更换或重新授权邮箱凭证")
            if idx == 0 and any(
                hint in low
                for hint in ("aadsts50020", "aadsts9002331", "aadsts700016", "consumers", "tenant", "unauthorized_client")
            ):
                continue
            if err_code == "invalid_grant" and "scope" not in low:
                self._delete_cached_token(scope)
                raise ImapError(f"微软邮箱 Refresh Token 无效或已过期：{err_desc[:180] or err_code}")
            if err_code in ("invalid_client", "unauthorized_client"):
                raise ImapError(f"微软邮箱 client_id 无效或未启用：{err_desc[:180] or err_code}")
            if idx == 0:
                continue

        raise ImapError(f"微软邮箱令牌刷新失败：{last_error[:200]}")

    # ── Graph API 读信 ────────────────────────────────────────
    def _graph_get(self, path: str) -> dict[str, Any]:
        if self._session is None:
            raise ImapError("微软邮箱客户端尚未连接")
        token = self._ensure_token()
        url = f"{GRAPH_API_BASE}{path}"
        try:
            resp = self._http_call(
                "GET",
                url,
                headers={
                    "Authorization": f"Bearer {token}",
                    "Accept": "application/json",
                },
                timeout=self.timeout,
            )
        except CurlError as exc:
            raise ImapError(f"连接 Microsoft Graph 失败（请检查代理配置）：{exc}") from exc
        except Exception as exc:  # noqa: BLE001
            raise ImapError(f"请求 Microsoft Graph 异常：{exc}") from exc

        if resp.status_code == 429:
            raise ImapError("Microsoft Graph 请求被限流（HTTP 429），请稍后重试")
        if resp.status_code in (401, 403):
            raise _GraphAuthUnsupported(f"Graph API 权限不足或令牌不适用（HTTP {resp.status_code}）")
        if resp.status_code >= 400:
            snippet = (getattr(resp, "text", "") or "")[:200]
            raise ImapError(f"Microsoft Graph 返回 HTTP {resp.status_code}：{snippet}")
        try:
            data = resp.json()
            return data if isinstance(data, dict) else {}
        except Exception as exc:  # noqa: BLE001
            raise ImapError(f"Microsoft Graph 响应解析失败：{exc}") from exc

    def _graph_list_messages(self, *, deep: bool = True) -> list[dict[str, Any]]:
        # 单次 GET /me/messages 覆盖全文件夹（含收件箱与垃圾箱），比分别查 inbox+junkemail 快一倍
        path = (
            f"/me/messages"
            f"?$top={_GRAPH_TOP}"
            "&$orderby=receivedDateTime%20desc"
            "&$select=id,subject,receivedDateTime,from,bodyPreview"
        )
        try:
            data = self._graph_get(path)
            items = data.get("value")
            if isinstance(items, list):
                collected = [item for item in items if isinstance(item, dict)]
                collected.sort(
                    key=lambda item: str(_pick(item, "receivedDateTime", "ReceivedDateTime") or ""),
                    reverse=True,
                )
                return collected
        except _GraphAuthUnsupported:
            raise
        except ImapError:
            if not deep:
                raise
        # 兼容兜底：按 inbox + junkemail 分别拉取
        folders = ("inbox", "junkemail")
        collected = []
        for folder in folders:
            folder_path = (
                f"/me/mailFolders/{folder}/messages"
                f"?$top={_GRAPH_TOP}"
                "&$orderby=receivedDateTime%20desc"
                "&$select=id,subject,receivedDateTime,from,bodyPreview"
            )
            try:
                data = self._graph_get(folder_path)
            except _GraphAuthUnsupported:
                raise
            except ImapError:
                if folder == "junkemail" and collected:
                    continue
                raise
            items = data.get("value")
            if isinstance(items, list):
                collected.extend(item for item in items if isinstance(item, dict))
        collected.sort(
            key=lambda item: str(_pick(item, "receivedDateTime", "ReceivedDateTime") or ""),
            reverse=True,
        )
        return collected

    def _graph_fetch_body(self, msg_id: str) -> str:
        encoded = quote(msg_id, safe="")
        data = self._graph_get(f"/me/messages/{encoded}?$select=body,bodyPreview")
        body_obj = _pick(data, "body", "Body")
        if isinstance(body_obj, dict):
            content = str(_pick(body_obj, "content", "Content") or "")
            content_type = str(_pick(body_obj, "contentType", "ContentType") or "").lower()
            if content:
                return _strip_html(content) if content_type == "html" or "<html" in content.lower() else content
        return str(_pick(data, "bodyPreview", "BodyPreview") or "")

    @staticmethod
    def _extract_graph_sender(msg: dict[str, Any]) -> str:
        from_obj = _pick(msg, "from", "From") or {}
        email_obj = _pick(from_obj, "emailAddress", "EmailAddress") or {}
        address = str(_pick(email_obj, "address", "Address") or "")
        name = str(_pick(email_obj, "name", "Name") or "")
        if name and address and name.lower() != address.lower():
            return f"{name} <{address}>"
        return address or name

    @staticmethod
    def _matches_meta(
        sender: str,
        subject: str,
        from_sender: Optional[str],
        subject_contains: Optional[str],
    ) -> bool:
        if from_sender and from_sender.lower() not in sender.lower():
            return False
        if subject_contains and subject_contains.lower() not in subject.lower():
            return False
        return True

    def _graph_find_latest(
        self,
        from_sender: Optional[str],
        subject_contains: Optional[str],
        *,
        deep: bool,
    ) -> Optional[dict[str, Any]]:
        for msg in self._graph_list_messages(deep=deep):
            sender = self._extract_graph_sender(msg)
            subject = str(_pick(msg, "subject", "Subject") or "")
            if self._matches_meta(sender, subject, from_sender, subject_contains):
                return msg
        return None

    # ── IMAP XOAUTH2 降级模式 ─────────────────────────────────
    def _switch_to_imap(self, *, reacquire_token: bool = True) -> None:
        if reacquire_token:
            self._ensure_token(force=True, scope=IMAP_OAUTH_SCOPE)
        self._connect_imap_xoauth2()
        self._mode = "imap"

    def _connect_imap_xoauth2(self) -> None:
        self._close_imap()
        host = self.config.imap_host or OUTLOOK_IMAP_HOST
        port = self.config.imap_port or OUTLOOK_IMAP_PORT
        try:
            if self.proxy:
                tunnel = open_proxy_tunnel(self.proxy, host, port, timeout=self.timeout)
                conn: imaplib.IMAP4 = _TunneledIMAP4SSL(host, port, self.timeout, tunnel)
            else:
                conn = imaplib.IMAP4_SSL(host, port, timeout=self.timeout)
        except Exception as exc:  # noqa: BLE001
            raise ImapError(f"微软 IMAP 连接失败（{host}:{port}）：{exc}") from exc

        auth_bytes = f"user={self.email_addr}\x01auth=Bearer {self._access_token}\x01\x01".encode("utf-8")
        try:
            conn.authenticate("XOAUTH2", lambda _challenge: auth_bytes)
        except imaplib.IMAP4.error as exc:
            try:
                conn.logout()
            except Exception:  # noqa: BLE001
                pass
            raise ImapError(f"微软邮箱 OAuth2 认证失败（Graph 与 IMAP XOAUTH2 均不可用）：{exc}") from exc
        self._imap_conn = conn

    def _imap_fetch_latest(
        self,
        from_sender: Optional[str],
        subject_contains: Optional[str],
        *,
        deep: bool = True,
    ) -> Optional[FetchedEmail]:
        if self._imap_conn is None:
            self._connect_imap_xoauth2()
        assert self._imap_conn is not None
        folders = ("INBOX", "Junk") if deep else ("INBOX", "Junk")
        for folder in folders:
            try:
                status, _ = self._imap_conn.select(folder, readonly=True)
            except imaplib.IMAP4.error:
                continue
            if status != "OK":
                continue
            status, data = self._imap_conn.search(None, "ALL")
            if status != "OK" or not data or not data[0]:
                continue
            mail_ids = data[0].split()
            recent = list(reversed(mail_ids[-_IMAP_RECENT_LIMIT:]))
            for mail_id in recent:
                fetched = self._imap_fetch_one(folder, mail_id)
                if fetched is None:
                    continue
                if self._matches_meta(fetched.sender, fetched.subject, from_sender, subject_contains):
                    return fetched
        return None

    def _imap_fetch_one(self, folder: str, mail_id: bytes) -> Optional[FetchedEmail]:
        assert self._imap_conn is not None
        status, msg_data = self._imap_conn.fetch(mail_id, "(RFC822)")
        if status != "OK" or not msg_data or not msg_data[0]:
            return None
        raw = msg_data[0][1]
        if not isinstance(raw, (bytes, bytearray)):
            return None
        msg = email_lib.message_from_bytes(raw)
        body = ImapEmailClient._get_body(msg)[:_BODY_PREVIEW_LIMIT]
        msg_uid = str(msg.get("Message-ID") or "").strip() or f"{folder}:{mail_id.decode('ascii', errors='ignore')}"
        return FetchedEmail(
            sender=ImapEmailClient._decode_header(msg.get("From")),
            subject=ImapEmailClient._decode_header(msg.get("Subject")),
            date=str(msg.get("Date") or ""),
            body=body,
            uid=msg_uid,
        )

    # ── 对外统一接口（与 ImapEmailClient / MailComApiClient 同构）─
    def latest_uid(
        self,
        from_sender: Optional[str] = None,
        subject_contains: Optional[str] = None,
        deep: bool = True,
    ) -> Optional[str]:
        if self._mode == "graph":
            try:
                msg = self._graph_find_latest(from_sender, subject_contains, deep=deep)
                if not msg:
                    return None
                return str(_pick(msg, "id", "Id") or "") or None
            except _GraphAuthUnsupported as exc:
                logger.info("[%s] %s，自动降级到 IMAP XOAUTH2", self.email_addr, exc)
                self._switch_to_imap(reacquire_token=True)
        mail = self._imap_fetch_latest(from_sender, subject_contains, deep=deep)
        return mail.uid if mail else None

    def fetch_latest(
        self,
        from_sender: Optional[str] = None,
        subject_contains: Optional[str] = None,
    ) -> Optional[FetchedEmail]:
        if self._mode == "graph":
            try:
                msg = self._graph_find_latest(from_sender, subject_contains, deep=True)
                if not msg:
                    return None
                msg_id = str(_pick(msg, "id", "Id") or "")
                body = self._graph_fetch_body(msg_id) if msg_id else str(_pick(msg, "bodyPreview", "BodyPreview") or "")
                return FetchedEmail(
                    sender=self._extract_graph_sender(msg),
                    subject=str(_pick(msg, "subject", "Subject") or ""),
                    date=str(_pick(msg, "receivedDateTime", "ReceivedDateTime") or ""),
                    body=body[:_BODY_PREVIEW_LIMIT],
                    uid=msg_id,
                )
            except _GraphAuthUnsupported as exc:
                logger.info("[%s] %s，自动降级到 IMAP XOAUTH2", self.email_addr, exc)
                self._switch_to_imap(reacquire_token=True)
        return self._imap_fetch_latest(from_sender, subject_contains, deep=True)


class _GraphAuthUnsupported(Exception):
    """内部信号：当前令牌无 Graph Mail.Read 权限，应切换 IMAP XOAUTH2。"""
