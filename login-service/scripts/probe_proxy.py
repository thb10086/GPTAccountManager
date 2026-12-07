"""只读探测：某代理能否稳定连到 OpenAI 登录端点（不涉及发码）。

    python scripts/probe_proxy.py --proxy "http://user:pass@host:port"
    python scripts/probe_proxy.py --proxy "..." --session streaming-2   # 换住宅会话/出口IP
"""
from __future__ import annotations

import argparse
import pathlib
import sys

_ROOT = pathlib.Path(__file__).resolve().parents[1]
if str(_ROOT) not in sys.path:
    sys.path.insert(0, str(_ROOT))


def _probe(proxy: str, attempts: int) -> None:
    from src.openai_auth.auth_client import AuthHttpClient
    from src.openai_auth.constants import PROVIDERS_URL, CSRF_URL

    # 出口 IP
    try:
        c = AuthHttpClient(proxy=proxy, timeout=30)
        r = c.get("https://ipinfo.io/json")
        print(f"[exit-ip] {r.status_code} {r.text[:200]}")
        c.close()
    except Exception as exc:  # noqa: BLE001
        print(f"[exit-ip] ERROR {exc!r}")

    import json as _json

    for i in range(attempts):
        c = AuthHttpClient(proxy=proxy, timeout=30)
        # 同一个 client（同一连接会话）内先看出口 IP，再打 OpenAI —— 判断是否每请求都换 IP
        try:
            ip = c.get("https://ipinfo.io/json")
            j = ip.json()
            print(f"[{i}] exit-ip    {j.get('ip')}  {j.get('city')}/{j.get('org', '')[:24]}")
        except Exception as exc:  # noqa: BLE001
            print(f"[{i}] exit-ip    ERROR  {exc!r}")
        try:
            r = c.get(PROVIDERS_URL, headers={"Accept": "application/json"})
            print(f"[{i}] providers  {r.status_code}  {r.text[:60]!r}")
        except Exception as exc:  # noqa: BLE001
            print(f"[{i}] providers  ERROR  {type(exc).__name__}: {str(exc)[:60]}")
        c.close()


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--proxy", required=True)
    parser.add_argument("--attempts", type=int, default=3)
    args = parser.parse_args()
    _probe(args.proxy, args.attempts)


if __name__ == "__main__":
    main()
