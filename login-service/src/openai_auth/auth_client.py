"""基于 curl_cffi 的 HTTP 客户端封装。

通过模拟 Chrome 的 TLS/JA3 指纹，规避基于指纹的基础风控；
提供受控重定向、代理、Cookie 读取等能力。同步实现，由服务层放入线程池并发。
"""
from __future__ import annotations

import json as json_lib
from typing import Any, Optional
from urllib.parse import urlsplit

from curl_cffi import CurlError
from curl_cffi import requests as cffi_requests

from .constants import DEFAULT_TIMEOUT, IMPERSONATE, USER_AGENT
from ..proxy import ProxyError, describe_proxy_route, normalize_proxy_url, to_curl_proxy_url


class AuthNetworkError(ConnectionError):
    """A transport failure, with actionable context and no URL/token secrets."""

    def __init__(self, error: CurlError, method: str, url: str, proxy: Optional[str]):
        self.curl_code = int(error.code)
        self.target_host = urlsplit(url).hostname or "目标服务"
        self.route = describe_proxy_route(proxy)
        reason = {
            5: "代理域名解析失败，请检查代理地址和 DNS",
            6: "目标域名解析失败，请检查 DNS 或使用代理端解析",
            7: "无法建立连接，请检查代理端口及节点是否运行",
            28: "连接或响应超时，请检查节点连通性",
            35: "TLS 握手失败或连接被中断，请检查代理节点、DNS 和网络拦截",
            56: "接收连接被中断，请检查代理节点或隧道认证",
            60: "TLS 证书校验失败，请检查系统时间、信任证书及 HTTPS 拦截",
            97: "SOCKS 代理连接失败，请检查代理认证及目标域名解析",
        }.get(self.curl_code, "网络传输失败，请检查代理及网络连接")
        super().__init__(
            f"网络连接失败：{method} {self.target_host}；{reason}"
            f"（curl {self.curl_code}；{self.route}）。请在设置中测试登录连接后重试"
        )


class AuthHttpClient:
    """封装单次登录会话所需的 HTTP 能力。"""

    def __init__(
        self,
        proxy: Optional[str] = None,
        timeout: int = DEFAULT_TIMEOUT,
        impersonate: str = IMPERSONATE,
    ) -> None:
        self._session = cffi_requests.Session()
        self.proxy = normalize_proxy_url(proxy) or None
        if proxy and not self.proxy:
            raise ProxyError("代理地址格式不正确")
        self.timeout = timeout
        self.impersonate = impersonate

    # ── 请求 ─────────────────────────────────────────────────
    def get(
        self,
        url: str,
        headers: Optional[dict[str, str]] = None,
        allow_redirects: bool = True,
    ) -> cffi_requests.Response:
        return self._request("GET", url, headers=headers, allow_redirects=allow_redirects)

    def post(
        self,
        url: str,
        data: Optional[dict[str, Any]] = None,
        json: Optional[dict[str, Any]] = None,
        headers: Optional[dict[str, str]] = None,
        allow_redirects: bool = True,
    ) -> cffi_requests.Response:
        return self._request(
            "POST", url,
            data=data,
            json=json,
            headers=headers,
            allow_redirects=allow_redirects,
        )

    def _request(self, method: str, url: str, headers=None, **kwargs):
        try:
            return self._session.request(
                method, url, headers=self._headers(headers),
                impersonate=self.impersonate, timeout=self.timeout,
                proxies=self._proxies(), **kwargs,
            )
        except CurlError as exc:
            # Do not replay requests here: even GET authorize can send an OTP.
            raise AuthNetworkError(exc, method, url, self.proxy) from exc

    # ── Cookie ───────────────────────────────────────────────
    def get_cookie(self, name: str) -> str:
        try:
            value = self._session.cookies.get(name)
            return value or ""
        except Exception:  # noqa: BLE001
            return ""

    @property
    def cookies(self) -> Any:
        return self._session.cookies

    # ── 辅助 ─────────────────────────────────────────────────
    def _headers(self, extra: Optional[dict[str, str]]) -> dict[str, str]:
        headers = {
            "User-Agent": USER_AGENT,
            "Accept-Language": "en-US,en;q=0.9",
        }
        if extra:
            headers.update(extra)
        return headers

    def _proxies(self) -> Optional[dict[str, str]]:
        if not self.proxy:
            return None
        proxy = to_curl_proxy_url(self.proxy)
        return {"http": proxy, "https": proxy}

    def close(self) -> None:
        try:
            self._session.close()
        except Exception:  # noqa: BLE001
            pass

    def __enter__(self) -> "AuthHttpClient":
        return self

    def __exit__(self, *_exc: object) -> None:
        self.close()


def parse_jwt_payload(token: str) -> dict[str, Any]:
    """解析 JWT 的 payload 段（不校验签名），失败返回空 dict。"""
    try:
        parts = token.split(".")
        if len(parts) != 3:
            return {}
        payload = parts[1]
        padding = "=" * (-len(payload) % 4)
        import base64

        raw = base64.urlsafe_b64decode(payload + padding)
        data = json_lib.loads(raw.decode("utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:  # noqa: BLE001
        return {}
