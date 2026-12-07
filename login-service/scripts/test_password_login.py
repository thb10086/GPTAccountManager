"""端到端测试：纯协议密码登录（email -> password validate -> callback -> session）。

    python scripts/test_password_login.py --proxy http://127.0.0.1:7890 --field B
字段 B = 含特殊字符的密码（推测为 OpenAI 密码）；可用 --field A 测另一个。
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

from src.openai_auth.auth_client import AuthHttpClient, parse_jwt_payload  # noqa: E402
from src.openai_auth.constants import CSRF_URL, PROVIDERS_URL, SESSION_URL, SIGNIN_URL  # noqa: E402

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


def _decode_error(location: str) -> str:
    """解码 /error?payload=<base64> 的错误内容。"""
    import base64
    from urllib.parse import parse_qs, urlparse

    payload = parse_qs(urlparse(location).query).get("payload", [])
    if not payload:
        return ""
    try:
        raw = payload[0]
        raw += "=" * (-len(raw) % 4)
        return base64.urlsafe_b64decode(raw).decode("utf-8", "ignore")
    except Exception as exc:  # noqa: BLE001
        return f"(解码失败: {exc})"


def _show(tag: str, resp) -> dict:
    print(f"\n=== {tag} ===")
    location = resp.headers.get("location", "")
    print(f"status={resp.status_code}  location={location[:90]}")
    if "/error?payload=" in location:
        print(f"  [error 解码]: {_decode_error(location)[:300]}")
    try:
        data = resp.json()
        print(f"json: {json.dumps(data, ensure_ascii=False)[:600]}")
        return data if isinstance(data, dict) else {}
    except Exception:  # noqa: BLE001
        print(f"body: {(resp.text or '')[:300]}")
        return {}


def _headers(referer: str) -> dict:
    return {
        "Accept": "application/json",
        "Content-Type": "application/json",
        "Origin": _AUTH_BASE,
        "Referer": referer,
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--proxy", default="http://127.0.0.1:7890")
    parser.add_argument("--index", type=int, default=0, help="账号序号")
    parser.add_argument("--field", default="B", choices=["A", "B"], help="用作 OpenAI 密码的字段")
    args = parser.parse_args()

    accounts = _accounts()
    if not accounts:
        print("[!] 无账号")
        return
    email, field_a, field_b = accounts[args.index]
    password = field_a if args.field == "A" else field_b
    print(f"账号: {email}  密码字段: {args.field} = {password!r}")

    client = AuthHttpClient(proxy=args.proxy, timeout=30)

    # 建立会话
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
    print(f"落地: {page.url}")

    # 步骤 A：提交邮箱
    r_email = client.post(
        _CONTINUE_URL,
        json={"username": {"kind": "email", "value": email}},
        headers=_headers(f"{_AUTH_BASE}/log-in"),
        allow_redirects=False,
    )
    _show("A) authorize/continue [email]", r_email)

    # 步骤 B：验证密码（/password/verify，body 仅 password，username 已在 session）
    r_pwd = client.post(
        _PASSWORD_VERIFY_URL,
        json={"password": password},
        headers=_headers(f"{_AUTH_BASE}/log-in/password"),
        allow_redirects=False,
    )
    data = _show("B) password/verify", r_pwd)

    # 步骤 C：跟随 continue_url（若有）回到 chatgpt.com
    cont = data.get("continue_url") if isinstance(data, dict) else None
    if cont:
        follow = client.get(cont, allow_redirects=True)
        print(f"\n=== C) 跟随 continue_url ===\nfinal={follow.url} status={follow.status_code}")

    # 步骤 D：取 session
    sess = client.get(SESSION_URL, headers={"Accept": "application/json"})
    sdata = _show("D) /api/auth/session", sess)
    token = sdata.get("accessToken") if isinstance(sdata, dict) else None
    if token:
        claims = parse_jwt_payload(token)
        auth = claims.get("https://api.openai.com/auth", {}) if isinstance(claims, dict) else {}
        print(f"\n>>> 登录成功！accessToken={token[:30]}...")
        print(f"    plan={auth.get('chatgpt_plan_type')} account_id={auth.get('chatgpt_account_id')}")
    else:
        print("\n>>> 尚未取得 accessToken，看上面各步响应定位卡点")

    client.close()


if __name__ == "__main__":
    main()
