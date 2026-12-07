"""1&1/United Internet 移动端 API 客户端（Android OAuth，无需 IMAP）。

mail.com / GMX 等 1&1 旗下品牌默认关闭 IMAP，逐账号手动开启不现实。
本客户端复刻官方安卓 App 的 OAuth2 授权码 + PKCE 登录流程，用
「邮箱 + 邮箱密码」即可读信，绕开 IMAP 开关。

设计为与 ImapEmailClient 同构（上下文管理器 + fetch_latest + latest_uid），
供 EmailOtpService 按提供商无差别调度；同步实现，由服务层放入线程池并发。

支持品牌：mail.com、GMX（gmx.com / gmx.net / gmx.de / gmx.us）。
品牌通过邮箱域名自动检测，端点由 BrandEndpoints 统一描述。

参考实现：tanu360/maildotcom-sdk（Android OAuth flow）。
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import logging
import os
import re
import struct
import time
from typing import Any, Optional
from urllib.parse import parse_qs, urljoin, urlparse

from curl_cffi import requests as cffi_requests

from dataclasses import dataclass

from .imap_client import FetchedEmail, ImapError
from .mailcom_token_cache import MailComTokenCache, MailComTokenRecord, record_from_token_response
from .providers import ProviderConfig
from ..proxy import ProxyError, normalize_proxy_url, to_curl_proxy_url


# ── 品牌端点配置（1&1/United Internet 旗下品牌共享 API 架构）─────
@dataclass(frozen=True)
class BrandEndpoints:
    """1&1 品牌端点配置；mail.com 和 GMX 共享相同的 OAuth + HSP2 API 协议。"""
    oauth_base: str
    hsp2_base: str
    client_id: str
    basic_auth: str
    redirect_uri: str
    login_url: str
    auth_base: str
    app_ua: str


# ── mail.com 品牌（默认）─────────────────────────────────────
_MAILCOM_ENDPOINTS = BrandEndpoints(
    oauth_base="https://oauth2.mail.com",
    hsp2_base="https://hsp2.mail.com/service",
    client_id="mailcom_mailapp_android",
    basic_auth="Basic bWFpbGNvbV9tYWlsYXBwX2FuZHJvaWQ6a2luMmxTU2tVUXRRQ0NsWG9YZklOaEp1bUc2SmQwM0taNVdMN05KOQ==",
    redirect_uri="com.mail.androidmail.redirect://authorization_code_grant",
    login_url="https://login.mail.com/login",
    auth_base="https://auth.mail.com",
    app_ua="mailcom.android.androidmail/9.8.0 Dalvik/2.1.0 (Linux; U; Android 13; SM-S908E Build/TQ2B.230505.005.A1)",
)

# ── GMX 品牌（gmx.com / gmx.net / gmx.de / gmx.us）─────────
# GMX 和 mail.com 同属 1&1 Mail & Media，共享 API 协议；仅域名/应用标识不同。
# 端点与客户端凭证源自 GMX Android App（de.gmx.mobile.android.mail）。
_GMX_COM_ENDPOINTS = BrandEndpoints(
    oauth_base="https://oauth2.gmx.com",
    hsp2_base="https://hsp2.gmx.com/service",
    client_id="gmxcom_mailapp_android",
    basic_auth="Basic Z214Y29tX21haWxhcHBfYW5kcm9pZDpLdHM0RjFhM1lRbXFPcFVwV2dDbTR1SHdKN3FHb2NERjJFSzhsSHI5",
    redirect_uri="com.gmx.androidmail.redirect://authorization_code_grant",
    login_url="https://login.gmx.com/login",
    auth_base="https://auth.gmx.com",
    app_ua="gmxcom.android.androidmail/9.8.0 Dalvik/2.1.0 (Linux; U; Android 13; SM-S908E Build/TQ2B.230505.005.A1)",
)

_GMX_NET_ENDPOINTS = BrandEndpoints(
    oauth_base="https://oauth2.gmx.net",
    hsp2_base="https://hsp2.gmx.net/service",
    client_id="gmx_mailapp_android",
    basic_auth="Basic Z214X21haWxhcHBfYW5kcm9pZDpLdHM0RjFhM1lRbXFPcFVwV2dDbTR1SHdKN3FHb2NERjJFSzhsSHI5",
    redirect_uri="de.gmx.mobile.android.mail.redirect://authorization_code_grant",
    login_url="https://login.gmx.net/login",
    auth_base="https://auth.gmx.net",
    app_ua="gmx.android.androidmail/9.8.0 Dalvik/2.1.0 (Linux; U; Android 13; SM-S908E Build/TQ2B.230505.005.A1)",
)

# 域名 → 品牌端点映射
_BRAND_REGISTRY: dict[str, BrandEndpoints] = {}


def _seed_brands() -> None:
    from .providers import _MAIL_COM_DOMAINS, _GMX_DOMAINS  # noqa: F811
    for domain in _MAIL_COM_DOMAINS:
        _BRAND_REGISTRY[domain.lower()] = _MAILCOM_ENDPOINTS
    # gmx.com / gmx.us → 国际版端点；gmx.net / gmx.de → 德语版端点
    for domain in _GMX_DOMAINS:
        endpoint = _GMX_NET_ENDPOINTS if domain in ("gmx.net", "gmx.de") else _GMX_COM_ENDPOINTS
        _BRAND_REGISTRY[domain.lower()] = endpoint


_seed_brands()


def resolve_brand(email: str) -> BrandEndpoints:
    """根据邮箱域名解析品牌端点配置；未知域名回退 mail.com。"""
    domain = email.rsplit("@", 1)[-1].strip().lower() if "@" in email else ""
    return _BRAND_REGISTRY.get(domain, _MAILCOM_ENDPOINTS)


# ── 向后兼容：保留模块级常量引用（旧测试/脚本可能直接引用）──────
OAUTH_BASE = _MAILCOM_ENDPOINTS.oauth_base
HSP2_BASE = _MAILCOM_ENDPOINTS.hsp2_base
MAILBOX_BASE = f"{HSP2_BASE}/msgsrv/Mailbox/primaryMailbox"
ANDROID_CLIENT_ID = _MAILCOM_ENDPOINTS.client_id
ANDROID_REDIRECT_URI = _MAILCOM_ENDPOINTS.redirect_uri
BASIC_AUTH = _MAILCOM_ENDPOINTS.basic_auth

FULL_SCOPE = (
    "mailbox_user_full_access mailbox_user_status_access hsp_user_full_access "
    "onlinestorage_user_meta_read onlinestorage_user_meta_write foo bar"
)

APP_UA = _MAILCOM_ENDPOINTS.app_ua
WEBVIEW_UA = (
    "Mozilla/5.0 (Linux; Android 13; SM-S908E Build/TQ2B.230505.005.A1; wv) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/101.0.4951.61 Mobile Safari/537.36"
)
_WEBVIEW_HEADERS = {"User-Agent": WEBVIEW_UA, "Accept-Language": "en-IN,en-GB;q=0.9,en;q=0.8"}

MIME_MESSAGES = "application/vnd.ui.trinity.messages+json"
MIME_MAILQUERY = "application/vnd.ui.trinity.mailquery+json"

# 排除的文件夹（含 TRASH/DRAFTS/OUTBOX，但保留 SPAM——OTP 可能被判垃圾）
_EXCLUDED_FOLDERS = ["TRASH", "DRAFTS", "OUTBOX"]
_DEFAULT_OTP_QUERY = "openai"
# 搜索取回条数：需大于收件箱里已有的同类邮件数，避免验证码邮件被挤出结果窗口。
_SEARCH_AMOUNT = 20
_IMPERSONATE = "chrome124"
_RECENT_ACCESS_REUSE_SECONDS = 15.0
_LOGGER = logging.getLogger(__name__)


def _b64url(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")


class MailComError(ImapError):
    """mail.com 移动 API 错误（登录失败、读取失败等）。

    继承 ImapError，便于服务层以同一 except 分支归一化处理。
    """


class MailComApiClient:
    """单账户 1&1 移动 API 会话（mail.com / GMX，与 ImapEmailClient 同构）。

    用法：
        with MailComApiClient(email, password, config, timeout, proxy) as client:
            mail = client.fetch_latest(subject_contains="code")

    品牌端点通过邮箱域名自动检测（mail.com / GMX），无需调用方感知差异。
    """

    def __init__(
        self,
        email_addr: str,
        password: str,
        config: Optional[ProviderConfig] = None,
        timeout: int = 40,
        proxy: Optional[str] = None,
        token_cache: Optional[MailComTokenCache] = None,
        totp_secret: Optional[str] = None,
    ) -> None:
        self.email_addr = email_addr
        self.password = password
        self.config = config
        self.timeout = timeout
        self.proxy = normalize_proxy_url(proxy) or None
        if proxy and not self.proxy:
            raise ProxyError("代理地址格式不正确")
        self.totp_secret = totp_secret
        self._session: Optional[cffi_requests.Session] = None
        self.access_token: str = ""
        self.refresh_token: str = ""
        self._token_cache = token_cache or MailComTokenCache()
        # 品牌端点：根据邮箱域名自动选择 mail.com / GMX 端点
        self._brand = resolve_brand(email_addr)

    # ── 连接/登录 ────────────────────────────────────────────
    def connect(self) -> None:
        self._session = cffi_requests.Session()
        self._login_android_oauth()

    def disconnect(self) -> None:
        if self._session is not None:
            try:
                self._session.close()
            except Exception:  # noqa: BLE001
                pass
            self._session = None

    def __enter__(self) -> "MailComApiClient":
        self.connect()
        return self

    def __exit__(self, *_exc: object) -> None:
        self.disconnect()

    # ── 内部：请求封装 ───────────────────────────────────────
    def _proxies(self) -> Optional[dict[str, str]]:
        proxy = to_curl_proxy_url(self.proxy)
        return {"http": proxy, "https": proxy} if proxy else None

    def _get(self, url: str, *, headers: dict, allow_redirects: bool = False, params: Optional[dict] = None):
        return self._session.get(
            url, headers=headers, params=params, allow_redirects=allow_redirects,
            impersonate=_IMPERSONATE, timeout=self.timeout, proxies=self._proxies(),
        )

    def _post(self, url: str, *, headers: dict, data=None, json=None, params=None, allow_redirects: bool = False):
        return self._session.post(
            url, headers=headers, data=data, json=json, params=params, allow_redirects=allow_redirects,
            impersonate=_IMPERSONATE, timeout=self.timeout, proxies=self._proxies(),
        )

    def _token_request(self, form: dict[str, str]) -> dict[str, Any]:
        resp = self._post(
            f"{self._brand.oauth_base}/token",
            data=form,
            headers={
                "User-Agent": self._brand.app_ua, "Accept": "*/*", "Authorization": self._brand.basic_auth,
                "Content-Type": 'application/x-www-form-urlencoded;charset="UTF-8"',
            },
        )
        try:
            return resp.json()
        except Exception as exc:  # noqa: BLE001
            raise MailComError(f"{self._brand_label} token 响应解析失败：{exc}") from exc

    @property
    def _brand_label(self) -> str:
        domain = self.email_addr.rsplit("@", 1)[-1].lower() if "@" in self.email_addr else "mail.com"
        if "gmx" in domain:
            return "GMX"
        return "mail.com"

    def _login_android_oauth(self) -> None:
        """Restore a session from cache, falling back to full OAuth.

        A refresh-token rotation is serialized per mailbox because 1&1 may
        invalidate the previous refresh token.  A token refreshed by another
        concurrent request in the last few seconds can be reused directly.
        """
        cache = self._token_cache
        client_id = self._brand.client_id
        with cache.account_lock(self.email_addr, client_id, FULL_SCOPE):
            try:
                cached = cache.get(self.email_addr, client_id, FULL_SCOPE)
            except OSError as exc:
                _LOGGER.warning("%s token cache read failed for %s: %s", self._brand_label, self.email_addr, exc)
                cached = None

            now = time.time()
            if cached is not None:
                if (
                    cached.access_is_valid(now=now)
                    and now - cached.updated_at <= _RECENT_ACCESS_REUSE_SECONDS
                ):
                    self._apply_token_record(cached)
                    return

                try:
                    refreshed = self._token_request({
                        "grant_type": "refresh_token",
                        "refresh_token": cached.refresh_token,
                        "scope": FULL_SCOPE,
                    })
                except Exception as exc:  # noqa: BLE001 - cache failure must fall back to full OAuth
                    _LOGGER.info("%s cached token refresh failed for %s: %s", self._brand_label, self.email_addr, exc)
                    refreshed = {}

                if refreshed.get("access_token"):
                    record = record_from_token_response(
                        email=self.email_addr,
                        client_id=client_id,
                        scope=FULL_SCOPE,
                        token=refreshed,
                        fallback_refresh_token=cached.refresh_token,
                    )
                    self._apply_token_record(record)
                    self._store_token_record(record)
                    return

                try:
                    cache.delete(self.email_addr, client_id, FULL_SCOPE)
                except OSError as exc:
                    _LOGGER.warning("%s invalid token cache cleanup failed for %s: %s", self._brand_label, self.email_addr, exc)

            record = self._login_android_oauth_full()
            self._apply_token_record(record)
            self._store_token_record(record)

    def _login_android_oauth_full(self) -> MailComTokenRecord:
        brand = self._brand
        label = self._brand_label
        verifier = _b64url(os.urandom(48))
        challenge = _b64url(hashlib.sha256(verifier.encode()).digest())
        state = _b64url(os.urandom(48))

        # 1) authorize -> 302 loginAppUrl（含 authcode-context）
        authorize = self._get(
            f"{brand.oauth_base}/authorize",
            headers=_WEBVIEW_HEADERS,
            params={
                "client_id": brand.client_id,
                "redirect_uri": brand.redirect_uri,
                "response_type": "code",
                "state": state,
                "code_challenge": challenge,
                "login_hint": self.email_addr,
                "code_challenge_method": "S256",
            },
        )
        login_app_url = authorize.headers.get("location", "")
        ctx = parse_qs(urlparse(login_app_url).query).get("authcode-context", [None])[0]
        if not ctx:
            raise MailComError(f"{label} 授权未返回 authcode-context（可能被风控或端点变更）")

        # 2) GET loginAppUrl（吸收 cookie）
        self._get(login_app_url, headers=_WEBVIEW_HEADERS)

        # 3) POST 登录表单 -> 302 authcodeUrl
        login_failed = (
            f"{brand.auth_base}/loginapp/oauth2?status=login_failed"
            f"&login_hint={self.email_addr}&authcode-context={ctx}"
        )
        login_resp = self._post(
            brand.login_url,
            data={
                "password": self.password,
                "service": "oauth2",
                "successURL": f"{brand.oauth_base}/authcode?authcode-context={ctx}",
                "loginFailedURL": login_failed,
                "loginErrorURL": f"{brand.auth_base}/login/error",
                "statistics": "",
                "username": self.email_addr,
            },
            headers={
                **_WEBVIEW_HEADERS,
                "Content-Type": "application/x-www-form-urlencoded",
                "Origin": brand.auth_base,
                "Referer": login_app_url,
            },
        )
        authcode_url = login_resp.headers.get("location", "")
        if not authcode_url or "login_failed" in authcode_url:
            raise MailComError(f"{label} 登录失败（邮箱密码错误或账号异常）")

        # 3.5) 如果登录后重定向到 2FA 页面（需要 TOTP 验证码）
        authcode_url = self._handle_2fa_if_needed(authcode_url, login_app_url, ctx)

        # 4) 跟随重定向直到拿到 code=
        code = self._follow_until_code(authcode_url)
        if not code:
            raise MailComError(f"{label} 未取得授权 code")

        # 5) code -> token
        token = self._token_request({
            "grant_type": "authorization_code",
            "code": code,
            "redirect_uri": brand.redirect_uri,
            "client_id": brand.client_id,
            "code_verifier": verifier,
        })
        if not token.get("access_token") or not token.get("refresh_token"):
            raise MailComError(f"{label} code 换 token 失败：{token.get('error_description') or token.get('error')}")

        # 6) refresh 换取带完整 scope 的 access_token（初始 token 无邮箱 scope）
        refreshed = self._token_request({
            "grant_type": "refresh_token",
            "refresh_token": token["refresh_token"],
            "scope": FULL_SCOPE,
        })
        if not refreshed.get("access_token"):
            raise MailComError(f"{label} refresh 换 scope 失败：{refreshed.get('error_description') or refreshed.get('error')}")

        return record_from_token_response(
            email=self.email_addr,
            client_id=brand.client_id,
            scope=FULL_SCOPE,
            token=refreshed,
            fallback_refresh_token=str(token["refresh_token"]),
        )

    def _apply_token_record(self, record: MailComTokenRecord) -> None:
        self.access_token = record.access_token
        self.refresh_token = record.refresh_token

    def _store_token_record(self, record: MailComTokenRecord) -> None:
        try:
            self._token_cache.put(record, FULL_SCOPE)
        except OSError as exc:
            # Cache persistence is an optimization; a valid live login must not
            # be failed merely because the local cache directory is unavailable.
            _LOGGER.warning("%s token cache write failed for %s: %s", self._brand_label, self.email_addr, exc)

    def _handle_2fa_if_needed(self, authcode_url: str, login_app_url: str, ctx: str) -> str:
        """检测并处理 2FA/TOTP 表单。

        密码登录后，如果账号开启了两步验证，GMX 会重定向到 2FA 页面而非直接
        返回 authcode。此方法检测这种情况，生成 TOTP 验证码并提交 2FA 表单。

        返回值为最终的 authcode URL（可能是原始的或 2FA 完成后的重定向目标）。
        """
        brand = self._brand
        label = self._brand_label

        # 如果 authcode_url 已经指向 authcode 端点或包含 code=，说明不需要 2FA
        parsed = urlparse(authcode_url)
        qs = parse_qs(parsed.query)
        if "code" in qs or "authcode" in parsed.path:
            return authcode_url

        # 密码登录后的重定向可能是 2FA 页面（仍在 auth.xxx.com 域名下）
        # 需要 GET 该页面获取表单参数，然后 POST TOTP 验证码
        if not self.totp_secret:
            raise MailComError(f"{label} 账号需要 2FA 验证但未提供 TOTP 密钥")

        _LOGGER.info("%s account %s requires 2FA, generating TOTP", label, self.email_addr)

        # GET 2FA 页面，吸收 cookie 和表单参数
        tfa_page = self._get(authcode_url, headers=_WEBVIEW_HEADERS, allow_redirects=True)
        tfa_url = str(tfa_page.url) if hasattr(tfa_page, 'url') else authcode_url

        # 从页面提取 view-properties（含 loginServiceLegacy 配置）
        vp_match = re.search(r'id="view-properties"[^>]*>(.*?)</script>', tfa_page.text)
        vp = json.loads(vp_match.group(1)) if vp_match else {}
        legacy = vp.get("loginServiceLegacy", {})
        legacy_url = legacy.get("serviceUrl", brand.login_url)
        success_url = f"{brand.oauth_base}/authcode?authcode-context={ctx}"
        fail_base = legacy.get("failureUrl", f"{brand.auth_base}/loginapp/oauth2")
        sep = "&" if "?" in fail_base else "?"
        fail_url = f"{fail_base}{sep}login_hint={self.email_addr}&authcode-context={ctx}"
        origin = f"https://{urlparse(tfa_url).hostname}"

        totp_code = self._generate_totp()
        _LOGGER.info("%s submitting TOTP for %s", label, self.email_addr)

        tfa_resp = self._post(
            legacy_url,
            data={
                "service": "oauth2",
                "successURL": success_url,
                "loginFailedURL": fail_url,
                "loginErrorURL": legacy.get("errorUrl", f"{brand.auth_base}/login/error"),
                "statistics": legacy.get("statistics", ""),
                "username": self.email_addr,
                "totp": totp_code,
                "mfs": "",
            },
            headers={
                **_WEBVIEW_HEADERS,
                "Content-Type": "application/x-www-form-urlencoded",
                "Origin": origin,
                "Referer": tfa_url,
            },
        )
        result_url = tfa_resp.headers.get("location", "")
        if not result_url or "login_failed" in result_url:
            raise MailComError(f"{label} 2FA 验证失败（TOTP 验证码被拒绝）")
        return result_url

    def _generate_totp(self) -> str:
        """从 TOTP 密钥生成当前 6 位验证码。"""
        if not self.totp_secret:
            raise MailComError("TOTP 密钥未设置")
        # 解码 base32 密钥
        secret = self.totp_secret.strip().upper()
        # 补齐 base32 填充
        missing = (8 - len(secret) % 8) % 8
        secret += "=" * missing
        try:
            key = base64.b32decode(secret)
        except Exception as exc:
            raise MailComError(f"TOTP 密钥 base32 解码失败：{exc}") from exc
        # TOTP: RFC 6238（30 秒步长）
        counter = int(time.time()) // 30
        counter_bytes = struct.pack(">Q", counter)
        mac = hmac.new(key, counter_bytes, hashlib.sha1).digest()
        offset = mac[-1] & 0x0F
        code = struct.unpack(">I", mac[offset:offset + 4])[0] & 0x7FFFFFFF
        return str(code % 1_000_000).zfill(6)

    def _follow_until_code(self, start_url: str, max_hops: int = 6) -> Optional[str]:
        current = start_url
        for _ in range(max_hops):
            resp = self._get(current, headers=_WEBVIEW_HEADERS)
            location = resp.headers.get("location", "")
            target = location or current
            qs = parse_qs(urlparse(target).query)
            if "code" in qs:
                return qs["code"][0]
            if not location:
                return None
            current = urljoin(current, location)
        return None

    # ── 读信 ─────────────────────────────────────────────────
    def _auth_headers(self, accept: str) -> dict[str, str]:
        return {"User-Agent": self._brand.app_ua, "Accept": accept, "Authorization": f"Bearer {self.access_token}"}

    def list_inbox(self, amount: int = _SEARCH_AMOUNT) -> list[dict]:
        """收件箱实时视图（Folder/INBOX/Mail，非索引接口），按时间倒序。

        search（Mail/Query）走索引，对刚到达的新邮件可能有秒级~更久的延迟；
        收码是时效敏感场景，用实时收件箱视图作兜底能更快检出新验证码邮件。
        """
        mailbox_base = f"{self._brand.hsp2_base}/msgsrv/Mailbox/primaryMailbox"
        resp = self._get(
            f"{mailbox_base}/Folder/INBOX/Mail",
            params={
                "absoluteURI": "false",
                "orderBy": "INTERNALDATE desc",
                "amount": str(amount),
                "tagsShowAll": "true",
            },
            headers=self._auth_headers(MIME_MESSAGES),
        )
        if resp.status_code != 200:
            raise MailComError(f"{self._brand_label} 收件箱读取失败 HTTP {resp.status_code}")
        try:
            data = resp.json()
        except Exception as exc:  # noqa: BLE001
            raise MailComError(f"{self._brand_label} 收件箱响应解析失败：{exc}") from exc
        return data.get("mail", []) if isinstance(data, dict) else []

    def search(self, query: str, amount: int = 10) -> list[dict]:
        """全文件夹搜索（含 SPAM，排除 TRASH/DRAFTS/OUTBOX），按时间倒序。"""
        mailbox_base = f"{self._brand.hsp2_base}/msgsrv/Mailbox/primaryMailbox"
        body = {
            "amount": amount,
            "excludeFolderTypeOrId": _EXCLUDED_FOLDERS,
            "include": [{"conditions": [f"mail.header:from,replyTo,cc,bcc,to,subject:{query}"]}],
            "orderBy": "INTERNALDATE desc",
            "preferAbsoluteURIs": False,
        }
        resp = self._post(
            f"{mailbox_base}/Mail/Query",
            params={"absoluteURI": "false"},
            json=body,
            headers={**self._auth_headers(MIME_MESSAGES), "Content-Type": MIME_MAILQUERY},
        )
        if resp.status_code != 200:
            raise MailComError(f"{self._brand_label} 搜索失败 HTTP {resp.status_code}")
        try:
            data = resp.json()
        except Exception as exc:  # noqa: BLE001
            raise MailComError(f"{self._brand_label} 搜索响应解析失败：{exc}") from exc
        return data.get("mail", []) if isinstance(data, dict) else []

    def get_body(self, mail_id: str, as_text: bool = True) -> str:
        mailbox_base = f"{self._brand.hsp2_base}/msgsrv/Mailbox/primaryMailbox"
        pure_id = mail_id.split("/")[-1]
        accept = "text/plain" if as_text else "text/vnd.ui.insecure+html; removeCharsetMetaInfo=true"
        resp = self._get(
            f"{mailbox_base}/Mail/{pure_id}/Body",
            params={"absoluteURI": "false"},
            headers=self._auth_headers(accept),
        )
        return resp.text if resp.status_code == 200 else ""

    # ── 与 ImapEmailClient 同构的高层接口 ────────────────────
    @staticmethod
    def _match(
        msg: dict,
        from_sender: Optional[str],
        subject_contains: Optional[str],
    ) -> bool:
        """判断邮件是否匹配发件人 + 主题关键词（大小写不敏感）。"""
        header = msg.get("mailHeader", {}) or {}
        frm = (header.get("from", "") or "").lower()
        subject = (header.get("subject", "") or "").lower()
        if from_sender:
            fs = from_sender.lower()
            if fs not in frm and fs not in subject:
                return False
        if subject_contains and subject_contains.lower() not in subject:
            return False
        return True

    def _latest_msg(
        self,
        from_sender: Optional[str] = None,
        subject_contains: Optional[str] = None,
        deep: bool = True,
    ) -> Optional[dict]:
        """最新一封匹配邮件的原始 msg。

        优化（实测）：优先查实时收件箱视图 list_inbox（~0.33s，无索引延迟），
        命中即返回。OpenAI 验证码通常落 INBOX，故绝大多数轮询只需这一次轻量调用。

        deep 控制 SPAM 兜底：
        - deep=True（基线 / 周期性安全网）：收件箱未命中时再走全文搜索 Mail/Query
          （~0.84s，覆盖 SPAM）；收件箱异常时也回退搜索。
        - deep=False（轮询热路径）：仅查实时收件箱，未命中即返回，避免每轮都打搜索
          放大 mail.com 负载（实测高并发下会触发限流/瞬时错误）。
        """
        inbox_ok = True
        try:
            for msg in self.list_inbox(_SEARCH_AMOUNT):
                if self._match(msg, from_sender, subject_contains):
                    return msg
        except MailComError:
            inbox_ok = False
        # 浅查且收件箱正常：不打搜索，交给周期性 deep 轮次兜底
        if not deep and inbox_ok:
            return None
        for msg in self.search(from_sender or _DEFAULT_OTP_QUERY, amount=_SEARCH_AMOUNT):
            if self._match(msg, from_sender, subject_contains):
                return msg
        return None

    def fetch_latest(
        self,
        from_sender: Optional[str] = None,
        subject_contains: Optional[str] = None,
    ) -> Optional[FetchedEmail]:
        """取最新一封匹配邮件（默认锁定 OpenAI 验证码邮件），含正文。"""
        msg = self._latest_msg(from_sender, subject_contains)
        if msg is None:
            return None
        header = msg.get("mailHeader", {}) or {}
        mail_id = _mail_id(msg)
        return FetchedEmail(
            sender=header.get("from", "") or "",
            subject=header.get("subject", "") or "",
            date=str(header.get("date", "")),
            body=self.get_body(mail_id),
            uid=mail_id,
        )

    def latest_uid(
        self,
        from_sender: Optional[str] = None,
        subject_contains: Optional[str] = None,
        deep: bool = True,
    ) -> Optional[str]:
        """最新一封匹配邮件的 mailIdentifier（仅取头，不拉正文）。

        作为新邮件检测基线：新验证码到达后，最新匹配邮件的 uid 会变化，
        无需依赖"邮件数量增加"（数量在收件箱已满/被截断时不可靠）。
        deep 语义见 _latest_msg：轮询热路径传 deep=False 走轻量实时收件箱。
        """
        msg = self._latest_msg(from_sender, subject_contains, deep=deep)
        return _mail_id(msg) if msg else None


def _mail_id(mail: dict) -> str:
    attr = mail.get("attribute", {})
    return attr.get("mailIdentifier") or mail.get("mailURI") or ""


_CODE_RE = re.compile(r"\b(\d{6})\b")


def extract_code_from_body(body: str) -> Optional[str]:
    """从 OTP 邮件正文提取 6 位验证码（供快速路径复用）。"""
    match = _CODE_RE.search(body or "")
    return match.group(1) if match else None
