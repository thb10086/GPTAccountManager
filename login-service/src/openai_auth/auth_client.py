"""基于 curl_cffi 的 HTTP 客户端封装。

通过模拟 Chrome 的 TLS/JA3 指纹，规避基于指纹的基础风控；
提供受控重定向、代理、Cookie 读取等能力。同步实现，由服务层放入线程池并发。
"""
from __future__ import annotations

import json as json_lib
from typing import Any, Optional

from curl_cffi import requests as cffi_requests

from .constants import DEFAULT_TIMEOUT, IMPERSONATE, USER_AGENT


class AuthHttpClient:
    """封装单次登录会话所需的 HTTP 能力。"""

    def __init__(
        self,
        proxy: Optional[str] = None,
        timeout: int = DEFAULT_TIMEOUT,
        impersonate: str = IMPERSONATE,
    ) -> None:
        self._session = cffi_requests.Session()
        self.proxy = proxy
        self.timeout = timeout
        self.impersonate = impersonate

    # ── 请求 ─────────────────────────────────────────────────
    def get(
        self,
        url: str,
        headers: Optional[dict[str, str]] = None,
        allow_redirects: bool = True,
    ) -> cffi_requests.Response:
        return self._session.get(
            url,
            headers=self._headers(headers),
            allow_redirects=allow_redirects,
            impersonate=self.impersonate,
            timeout=self.timeout,
            proxies=self._proxies(),
        )

    def post(
        self,
        url: str,
        data: Optional[dict[str, Any]] = None,
        json: Optional[dict[str, Any]] = None,
        headers: Optional[dict[str, str]] = None,
        allow_redirects: bool = True,
    ) -> cffi_requests.Response:
        return self._session.post(
            url,
            data=data,
            json=json,
            headers=self._headers(headers),
            allow_redirects=allow_redirects,
            impersonate=self.impersonate,
            timeout=self.timeout,
            proxies=self._proxies(),
        )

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
        return {"http": self.proxy, "https": self.proxy}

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
