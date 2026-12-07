"""调试脚本：逐跳追踪 OpenAI 登录流程的真实响应，用于校准。

用法：
    python scripts/debug_auth_flow.py --email user@mail.com --proxy http://127.0.0.1:7890
若不传 --email，则取 data/test_accounts.md 第一个账号。
"""
from __future__ import annotations

import argparse
import pathlib
import re
import sys
from urllib.parse import parse_qs, urljoin, urlparse

_ROOT = pathlib.Path(__file__).resolve().parents[1]
if str(_ROOT) not in sys.path:
    sys.path.insert(0, str(_ROOT))

from src.openai_auth.auth_client import AuthHttpClient  # noqa: E402
from src.openai_auth.constants import (  # noqa: E402
    CSRF_URL,
    PROVIDERS_URL,
    SIGNIN_URL,
)

_LINE_RE = re.compile(r"^([^\s@]+@[^\s]+?)----(\S+?)----(\S+)$")
_SIGNAL_WORDS = ("just a moment", "arkose", "funcaptcha", "turnstile", "cloudflare", "cf-")


def _first_email() -> str:
    path = _ROOT / "data" / "test_accounts.md"
    if path.exists():
        for line in path.read_text(encoding="utf-8").splitlines():
            m = _LINE_RE.match(line.strip())
            if m:
                return m.group(1)
    return "test@mail.com"


def _snippet(text: str, n: int = 300) -> str:
    return (text or "").strip().replace("\n", " ")[:n]


def _dump_cookies(client, tag: str) -> None:
    print(f"  [cookies after {tag}]")
    try:
        jar = client._session.cookies.jar
        found = False
        for cookie in jar:
            found = True
            value = cookie.value or ""
            print(f"    {cookie.name} = {value[:40]}{'...' if len(value) > 40 else ''}  (domain={cookie.domain})")
        if not found:
            print("    (空)")
    except Exception as exc:  # noqa: BLE001
        try:
            print(f"    {dict(client._session.cookies)}")
        except Exception:  # noqa: BLE001
            print(f"    [无法读取 cookies: {exc}]")


def _dump(tag: str, resp) -> None:
    print(f"\n--- {tag} ---")
    print(f"  status : {resp.status_code}")
    print(f"  url    : {resp.url}")
    loc = resp.headers.get("location", "")
    if loc:
        print(f"  location: {loc}")
    cf = resp.headers.get("cf-mitigated", "")
    if cf:
        print(f"  cf-mitigated: {cf}")
    sc = resp.headers.get("set-cookie", "")
    if sc:
        print(f"  set-cookie: {sc[:160]}")
    body = ""
    try:
        body = resp.text or ""
    except Exception:  # noqa: BLE001
        pass
    hits = [w for w in _SIGNAL_WORDS if w in body.lower()]
    if hits:
        print(f"  [!] 风控特征命中: {hits}")
    print(f"  body   : {_snippet(body)}")


_HTML_HEADERS = {
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
    "Upgrade-Insecure-Requests": "1",
    "Sec-Fetch-Dest": "document",
    "Sec-Fetch-Mode": "navigate",
    "Sec-Fetch-Site": "none",
    "Sec-Fetch-User": "?1",
}


def _trace(client, start_url: str, max_hops: int) -> None:
    """从 start_url 逐跳跟随重定向，打印每跳与最终落地页的关键信息。"""
    url = start_url
    for hop in range(max_hops):
        resp = client.get(url, headers=_HTML_HEADERS, allow_redirects=False)
        _dump(f"HOP {hop}: GET {urlparse(url).netloc}{urlparse(url).path}", resp)
        # 检查 URL / location 是否含 authorize + PKCE 参数
        for label, target in (("url", str(resp.url)), ("location", resp.headers.get("location", ""))):
            if target:
                q = parse_qs(urlparse(target).query)
                for key in ("state", "code_challenge", "client_id", "nonce", "code"):
                    if key in q:
                        print(f"  [√] {label} 含 {key}: {q[key][0][:40]}")
        loc = resp.headers.get("location", "")
        if resp.status_code in (301, 302, 303, 307, 308) and loc:
            url = urljoin(url, loc)
            continue
        print(f"\n  >>> 终点落地: {resp.url}")
        break


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--email", default=None)
    parser.add_argument("--proxy", default="http://127.0.0.1:7890")
    parser.add_argument("--max-hops", type=int, default=10)
    parser.add_argument("--start-url", default=None, help="仅追踪该 URL 的重定向链")
    args = parser.parse_args()

    email = args.email or _first_email()
    print(f"调试账号: {email}  代理: {args.proxy}")

    client = AuthHttpClient(proxy=args.proxy, timeout=30)

    # 0) providers：确认真实 provider id 与 signin URL
    presp = client.get(PROVIDERS_URL, headers={"Accept": "application/json"})
    _dump("0) GET /api/auth/providers", presp)

    if args.start_url:
        _trace(client, args.start_url, args.max_hops)
        _dump_cookies(client, "trace")
        client.close()
        return

    # 1) csrf
    resp = client.get(CSRF_URL, headers={"Accept": "application/json"})
    _dump("1) GET /api/auth/csrf", resp)
    _dump_cookies(client, "csrf")
    try:
        csrf = resp.json().get("csrfToken", "")
        print(f"  csrfToken: {csrf[:24]}...")
    except Exception as exc:  # noqa: BLE001
        print(f"  [!] csrf 解析失败: {exc}")
        return

    # 2) signin
    resp = client.post(
        SIGNIN_URL,
        data={"callbackUrl": "/", "csrfToken": csrf, "json": "true"},
        headers={"Accept": "application/json", "Content-Type": "application/x-www-form-urlencoded"},
        allow_redirects=False,
    )
    _dump("2) POST /api/auth/signin/auth0", resp)
    _dump_cookies(client, "signin")
    authorize_url = ""
    try:
        authorize_url = resp.json().get("url", "")
        print(f"  authorize_url: {authorize_url}")
    except Exception as exc:  # noqa: BLE001
        print(f"  [!] signin 解析失败: {exc}")
        return
    if not authorize_url:
        print("  [!] 未取得 authorize_url，终止")
        return

    # 3) 手动逐跳跟随 authorize，观察重定向链
    url = authorize_url
    for hop in range(args.max_hops):
        resp = client.get(url, allow_redirects=False)
        _dump(f"3.{hop} GET {urlparse(url).netloc}{urlparse(url).path}", resp)
        state = parse_qs(urlparse(str(resp.url)).query).get("state", [])
        if state:
            print(f"  [√] 本跳 URL 含 state: {state[0][:24]}...")
        loc = resp.headers.get("location", "")
        if resp.status_code in (301, 302, 303, 307, 308) and loc:
            loc_state = parse_qs(urlparse(loc).query).get("state", [])
            if loc_state:
                print(f"  [√] location 含 state: {loc_state[0][:24]}...")
            url = urljoin(url, loc)
            continue
        # 非重定向：终点
        print(f"\n  >>> 终点落地: {resp.url}")
        break

    client.close()


if __name__ == "__main__":
    main()
