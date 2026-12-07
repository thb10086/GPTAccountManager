"""区分「IP 被封」还是「curl_cffi TLS 伪装不兼容该代理」。

同一代理、同一目标，换三种客户端实现对比：
  A. curl_cffi + impersonate=chrome124（生产用法）
  B. curl_cffi 不做指纹伪装
  C. urllib（标准库，普通 TLS）

若 C 能通而 A 不能 → 是 curl_cffi + 该代理不兼容（客户端问题，可绕）。
若三者全 reset      → 该出口被目标站拦截（换出口才行）。

    python scripts/probe_tls.py --proxy "http://user:pass@host:port"
"""
from __future__ import annotations

import argparse
import ssl
import urllib.request

TARGETS = [
    ("chatgpt.com", "https://chatgpt.com/api/auth/providers"),
    ("ipinfo", "https://ipinfo.io/json"),
]


def try_curl_cffi(proxy: str, url: str, impersonate: str | None) -> str:
    try:
        from curl_cffi import requests as creq

        kwargs = {"proxies": {"http": proxy, "https": proxy}, "timeout": 30}
        if impersonate:
            kwargs["impersonate"] = impersonate
        with creq.Session(**kwargs) as s:
            r = s.get(url)
            return f"HTTP {r.status_code}  len={len(r.text)}"
    except Exception as exc:  # noqa: BLE001
        return f"ERR {type(exc).__name__}: {str(exc)[:90]}"


def try_urllib(proxy: str, url: str) -> str:
    try:
        opener = urllib.request.build_opener(
            urllib.request.ProxyHandler({"http": proxy, "https": proxy}),
            urllib.request.HTTPSHandler(context=ssl.create_default_context()),
        )
        opener.addheaders = [
            ("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                           "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"),
            ("Accept", "application/json"),
        ]
        with opener.open(url, timeout=30) as resp:
            body = resp.read(400)
            return f"HTTP {resp.status}  len={len(body)}"
    except Exception as exc:  # noqa: BLE001
        return f"ERR {type(exc).__name__}: {str(exc)[:90]}"


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--proxy", required=True)
    args = parser.parse_args()

    for name, url in TARGETS:
        print(f"\n=== {name} ===")
        print(f"  A curl_cffi(chrome124) : {try_curl_cffi(args.proxy, url, 'chrome124')}")
        print(f"  B curl_cffi(no-imp)    : {try_curl_cffi(args.proxy, url, None)}")
        print(f"  C urllib(stdlib)       : {try_urllib(args.proxy, url)}")


if __name__ == "__main__":
    main()
