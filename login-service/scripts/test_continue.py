"""决定性实验：测试 authorize/continue 是否强制要求 Sentinel token。

若不带 sentinel token 也能推进（返回下一步），则纯协议可行；
若返回 sentinel/challenge 相关错误，则需处理 PoW。
    python scripts/test_continue.py --proxy http://127.0.0.1:7890
"""
from __future__ import annotations

import argparse
import json
import pathlib
import re
import sys

_ROOT = pathlib.Path(__file__).resolve().parents[1]
if str(_ROOT) not in sys.path:
    sys.path.insert(0, str(_ROOT))

from src.openai_auth.auth_client import AuthHttpClient  # noqa: E402
from src.openai_auth.constants import CSRF_URL, PROVIDERS_URL, SIGNIN_URL  # noqa: E402

_LINE_RE = re.compile(r"^([^\s@]+@[^\s]+?)----(\S+?)----(\S+)$")
_AUTH_BASE = "https://auth.openai.com"
_CONTINUE_URL = f"{_AUTH_BASE}/api/accounts/authorize/continue"


def _first_email() -> str:
    path = _ROOT / "data" / "test_accounts.md"
    if path.exists():
        for line in path.read_text(encoding="utf-8").splitlines():
            m = _LINE_RE.match(line.strip())
            if m:
                return m.group(1)
    return "test@mail.com"


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--proxy", default="http://127.0.0.1:7890")
    parser.add_argument("--email", default=None)
    args = parser.parse_args()
    email = args.email or _first_email()

    client = AuthHttpClient(proxy=args.proxy, timeout=30)

    # 建立会话：providers -> csrf -> signin -> authorize -> /log-in
    client.get(PROVIDERS_URL, headers={"Accept": "application/json"})
    csrf = client.get(CSRF_URL, headers={"Accept": "application/json"}).json().get("csrfToken", "")
    signin = client.post(
        SIGNIN_URL,
        data={"callbackUrl": "/", "csrfToken": csrf, "json": "true"},
        headers={"Accept": "application/json", "Content-Type": "application/x-www-form-urlencoded"},
        allow_redirects=False,
    )
    authorize_url = signin.json().get("url", "")
    page = client.get(authorize_url, allow_redirects=True)
    print(f"落地: {page.url}  status={page.status_code}")

    # 关键实验：POST authorize/continue，仅带邮箱，不带 sentinel token
    body = {"username": {"kind": "email", "value": email}}
    resp = client.post(
        _CONTINUE_URL,
        json=body,
        headers={
            "Accept": "application/json",
            "Content-Type": "application/json",
            "Origin": _AUTH_BASE,
            "Referer": f"{_AUTH_BASE}/log-in",
        },
        allow_redirects=False,
    )
    print(f"\n=== POST authorize/continue (email={email}) ===")
    print(f"status: {resp.status_code}")
    print(f"location: {resp.headers.get('location', '(无)')}")
    try:
        data = resp.json()
        print(f"json: {json.dumps(data, ensure_ascii=False)[:800]}")
    except Exception:  # noqa: BLE001
        print(f"body: {(resp.text or '')[:800]}")

    low = (resp.text or "").lower()
    if resp.status_code in (200, 302) and "sentinel" not in low and "challenge" not in low:
        print("\n>>> 判定: 无需 sentinel 也能推进，纯协议可行！")
    elif "sentinel" in low or "challenge" in low or "proof" in low:
        print("\n>>> 判定: 需要 Sentinel/挑战 token，需处理 PoW")
    else:
        print(f"\n>>> 判定: 未知（HTTP {resp.status_code}），看上面响应")

    client.close()


if __name__ == "__main__":
    main()
