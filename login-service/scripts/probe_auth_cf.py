"""探测 auth.openai.com 是否对 curl_cffi(Chrome 指纹) 放行还是被 Cloudflare 拦截。

这是决定登录架构（纯协议 vs 浏览器自动化）的关键实验。
    python scripts/probe_auth_cf.py --proxy http://127.0.0.1:7890
"""
from __future__ import annotations

import argparse
import pathlib
import sys

_ROOT = pathlib.Path(__file__).resolve().parents[1]
if str(_ROOT) not in sys.path:
    sys.path.insert(0, str(_ROOT))

from src.openai_auth.auth_client import AuthHttpClient  # noqa: E402

_SIGNALS = ("just a moment", "cf-mitigated", "cf-chl", "challenge-platform", "turnstile", "attention required")


def probe(client: AuthHttpClient, url: str) -> None:
    print(f"\n=== GET {url} ===")
    try:
        resp = client.get(url, allow_redirects=False)
    except Exception as exc:  # noqa: BLE001
        print(f"  [!] 请求异常: {exc}")
        return
    print(f"  status: {resp.status_code}")
    cf = resp.headers.get("cf-mitigated", "")
    server = resp.headers.get("server", "")
    loc = resp.headers.get("location", "")
    print(f"  server: {server}  cf-mitigated: {cf or '(无)'}")
    if loc:
        print(f"  location: {loc[:120]}")
    body = ""
    try:
        body = (resp.text or "").lower()
    except Exception:  # noqa: BLE001
        pass
    hits = [s for s in _SIGNALS if s in body]
    verdict = "被 Cloudflare 挑战拦截" if (cf == "challenge" or hits or resp.status_code == 403) else "放行/正常"
    print(f"  风控特征: {hits or '(无)'}")
    print(f"  >>> 判定: {verdict}")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--proxy", default="http://127.0.0.1:7890")
    args = parser.parse_args()
    client = AuthHttpClient(proxy=args.proxy, timeout=30)
    print(f"代理: {args.proxy}  指纹: {client.impersonate}")

    # 经典 Web 客户端 authorize（client_id 为公开的 ChatGPT Web 客户端）
    authorize = (
        "https://auth.openai.com/authorize?"
        "client_id=TdJIcbe16WoTHtN95nyywh5E4yOo6ItG&"
        "scope=openid%20email%20profile%20offline_access&"
        "response_type=code&"
        "redirect_uri=https%3A%2F%2Fchatgpt.com%2Fapi%2Fauth%2Fcallback%2Fopenai&"
        "audience=https%3A%2F%2Fapi.openai.com%2Fv1"
    )
    for url in ("https://auth.openai.com/", authorize):
        probe(client, url)
    client.close()


if __name__ == "__main__":
    main()
