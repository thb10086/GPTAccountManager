"""批量探测：各账号用字段A/B 尝试 /password/verify，判定是否存在有效密码。

    python scripts/probe_passwords.py --proxy http://127.0.0.1:7890 --limit 4
"""
from __future__ import annotations

import argparse
import pathlib
import re
import sys
import time

_ROOT = pathlib.Path(__file__).resolve().parents[1]
if str(_ROOT) not in sys.path:
    sys.path.insert(0, str(_ROOT))

from src.openai_auth.auth_client import AuthHttpClient  # noqa: E402
from src.openai_auth.constants import CSRF_URL, PROVIDERS_URL, SIGNIN_URL  # noqa: E402

_LINE_RE = re.compile(r"^([^\s@]+@[^\s]+?)----(\S+?)----(\S+)$")
_AUTH_BASE = "https://auth.openai.com"
_CONTINUE_URL = f"{_AUTH_BASE}/api/accounts/authorize/continue"
_PASSWORD_VERIFY_URL = f"{_AUTH_BASE}/api/accounts/password/verify"


def _accounts() -> list[tuple[str, str, str]]:
    path = _ROOT / "data" / "test_accounts.md"
    out = []
    if path.exists():
        for line in path.read_text(encoding="utf-8").splitlines():
            m = _LINE_RE.match(line.strip())
            if m:
                out.append((m.group(1), m.group(2), m.group(3)))
    return out


def _try_password(proxy: str, email: str, password: str) -> str:
    """返回简短结果：ok / invalid / <code>。"""
    client = AuthHttpClient(proxy=proxy, timeout=30)
    try:
        client.get(PROVIDERS_URL, headers={"Accept": "application/json"})
        csrf = client.get(CSRF_URL, headers={"Accept": "application/json"}).json().get("csrfToken", "")
        signin = client.post(
            SIGNIN_URL,
            data={"callbackUrl": "/", "csrfToken": csrf, "json": "true"},
            headers={"Accept": "application/json", "Content-Type": "application/x-www-form-urlencoded"},
            allow_redirects=False,
        )
        client.get(signin.json().get("url", ""), allow_redirects=True)
        client.post(
            _CONTINUE_URL,
            json={"username": {"kind": "email", "value": email}},
            headers={"Content-Type": "application/json", "Origin": _AUTH_BASE, "Referer": f"{_AUTH_BASE}/log-in"},
            allow_redirects=False,
        )
        resp = client.post(
            _PASSWORD_VERIFY_URL,
            json={"password": password},
            headers={"Content-Type": "application/json", "Origin": _AUTH_BASE, "Referer": f"{_AUTH_BASE}/log-in/password"},
            allow_redirects=False,
        )
        # 真正成功：JSON 含 continue_url / token，且无 error
        try:
            data = resp.json()
        except Exception:  # noqa: BLE001
            data = {}
        if isinstance(data, dict) and data.get("error"):
            return f"FAIL HTTP{resp.status_code} {data['error'].get('code', '')}"
        if isinstance(data, dict) and (data.get("continue_url") or data.get("token")):
            return f"OK HTTP{resp.status_code} continue_url={str(data.get('continue_url'))[:50]}"
        loc = resp.headers.get("location", "")
        return f"? HTTP{resp.status_code} loc={loc[:50]} body={str(data)[:80]}"
    except Exception as exc:  # noqa: BLE001
        return f"异常: {exc}"
    finally:
        client.close()


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--proxy", default="http://127.0.0.1:7890")
    parser.add_argument("--limit", type=int, default=4)
    parser.add_argument("--delay", type=float, default=1.5)
    args = parser.parse_args()

    accounts = _accounts()
    print(f"共 {len(accounts)} 账号，探测前 {min(args.limit, len(accounts))} 个（字段A + 字段B）\n")
    for email, fa, fb in accounts[: args.limit]:
        ra = _try_password(args.proxy, email, fa)
        time.sleep(args.delay)
        rb = _try_password(args.proxy, email, fb)
        time.sleep(args.delay)
        print(f"[{email}]")
        print(f"   字段A {fa!r:20} -> {ra}")
        print(f"   字段B {fb!r:20} -> {rb}")


if __name__ == "__main__":
    main()
