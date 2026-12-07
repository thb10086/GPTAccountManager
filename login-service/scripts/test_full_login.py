"""完整端到端登录：OpenAI邮箱步骤(触发OTP) -> mail.com读新OTP -> /email-otp/validate -> 取session。

    python scripts/test_full_login.py --proxy http://127.0.0.1:7890 --index 0

验证纯协议 passwordless 登录全链路，并判定 OTP 校验是否强制 sentinel。
"""
from __future__ import annotations

import argparse
import json
import pathlib
import re
import sys
import time

_ROOT = pathlib.Path(__file__).resolve().parents[1]
_SCRIPTS = _ROOT / "scripts"
for p in (str(_ROOT), str(_SCRIPTS)):
    if p not in sys.path:
        sys.path.insert(0, p)

from curl_cffi import requests as cc  # noqa: E402

from src.openai_auth.auth_client import AuthHttpClient, parse_jwt_payload  # noqa: E402
from src.openai_auth.constants import CSRF_URL, PROVIDERS_URL, SESSION_URL, SIGNIN_URL  # noqa: E402
import test_mailcom_api as mc  # noqa: E402

_LINE_RE = re.compile(r"^([^\s@]+@[^\s]+?)----(\S+?)----(\S+)$")
_AUTH_BASE = "https://auth.openai.com"
_CONTINUE_URL = f"{_AUTH_BASE}/api/accounts/authorize/continue"
_OTP_VALIDATE_URL = f"{_AUTH_BASE}/api/accounts/email-otp/validate"


def _accounts() -> list[tuple[str, str, str]]:
    path = _ROOT / "data" / "test_accounts.md"
    out = []
    if path.exists():
        for line in path.read_text(encoding="utf-8").splitlines():
            m = _LINE_RE.match(line.strip())
            if m:
                out.append((m.group(1), m.group(2), m.group(3)))
    return out


def _show(tag: str, resp) -> dict:
    print(f"\n=== {tag} ===  status={resp.status_code} loc={resp.headers.get('location', '')[:70]}")
    try:
        data = resp.json()
        print(f"  json: {json.dumps(data, ensure_ascii=False)[:400]}")
        return data if isinstance(data, dict) else {}
    except Exception:  # noqa: BLE001
        print(f"  body: {(resp.text or '')[:200]}")
        return {}


def _otp_ids(mails: list) -> set:
    ids = set()
    for m in mails:
        subj = (m.get("mailHeader", {}).get("subject") or "").lower()
        if "code" in subj or "verification" in subj:
            ids.add(mc._mail_id(m))
    return ids


def read_fresh_otp(mail_session, access_token: str, seen: set, tries: int = 12) -> str | None:
    """轮询 mail.com（全文件夹搜索含SPAM），取一封 id 不在 seen 中的新 OpenAI 验证码。"""
    for i in range(tries):
        mails = mc.search(mail_session, access_token, "openai", amount=8)
        for m in mails:
            h = m.get("mailHeader", {})
            subj = (h.get("subject") or "").lower()
            mid = mc._mail_id(m)
            if ("code" in subj or "verification" in subj) and mid not in seen:
                body = mc.get_body(mail_session, access_token, mid)
                codes = re.findall(r"\b(\d{6})\b", body)
                if codes:
                    print(f"  [OTP] 第{i+1}次命中新码: {codes[0]} (subject={h.get('subject')})")
                    return codes[0]
        print(f"  [OTP] 第{i+1}次无新码，等待5s...")
        time.sleep(5)
    return None


def _run(args) -> None:
    email, mailbox_pw, gpt_pw = _accounts()[args.index]
    print(f"账号: {email}\n")

    # === mail.com 端登录（提前建好，便于随后取码）===
    mail_session = cc.Session(
        proxies={"https": args.proxy, "http": args.proxy} if args.proxy else None,
        impersonate="chrome124", timeout=40,
    )
    mail_token = mc.login(mail_session, email, mailbox_pw)

    # === OpenAI 端登录 ===
    client = AuthHttpClient(proxy=args.proxy, timeout=30)
    client.get(PROVIDERS_URL, headers={"Accept": "application/json"})
    csrf = client.get(CSRF_URL, headers={"Accept": "application/json"}).json().get("csrfToken", "")
    signin = client.post(
        SIGNIN_URL,
        data={"callbackUrl": "/", "csrfToken": csrf, "json": "true"},
        headers={"Accept": "application/json", "Content-Type": "application/x-www-form-urlencoded"},
        allow_redirects=False,
    )
    client.get(signin.json().get("url", ""), allow_redirects=True)

    # 记录发码前已有的 OTP 邮件 id（全文件夹搜索）
    seen = _otp_ids(mc.search(mail_session, mail_token["access_token"], "openai", amount=8))
    print(f"发码前已有 OTP 邮件 {len(seen)} 封")

    r_email = client.post(
        _CONTINUE_URL,
        json={"username": {"kind": "email", "value": email}},
        headers={"Content-Type": "application/json", "Origin": _AUTH_BASE, "Referer": f"{_AUTH_BASE}/log-in"},
        allow_redirects=False,
    )
    _show("A) email 步骤", r_email)

    # A2) 显式触发发码：GET /email-otp/send
    r_send = client.get(
        f"{_AUTH_BASE}/api/accounts/email-otp/send",
        headers={"Accept": "application/json", "Referer": f"{_AUTH_BASE}/email-verification"},
        allow_redirects=False,
    )
    _show("A2) email-otp/send", r_send)

    # A3) 再用 resend 兜底（登录 OTP 的规范重发）
    r_resend = client.post(
        f"{_AUTH_BASE}/api/accounts/email-otp/resend",
        json={},
        headers={"Content-Type": "application/json", "Origin": _AUTH_BASE, "Referer": f"{_AUTH_BASE}/email-verification"},
        allow_redirects=False,
    )
    _show("A3) email-otp/resend", r_resend)

    # === 读新 OTP ===
    print("\n=== B) mail.com 读取新 OTP ===")
    otp = read_fresh_otp(mail_session, mail_token["access_token"], seen)
    if not otp:
        print(">>> 未取到新 OTP，终止")
        return

    # === 提交 OTP 校验（先不带 sentinel）===
    r_otp = client.post(
        _OTP_VALIDATE_URL,
        json={"code": otp},
        headers={"Content-Type": "application/json", "Origin": _AUTH_BASE, "Referer": f"{_AUTH_BASE}/email-verification"},
        allow_redirects=False,
    )
    data = _show("C) email-otp/validate", r_otp)

    cont = data.get("continue_url") if isinstance(data, dict) else None
    if cont:
        follow = client.get(cont, allow_redirects=True)
        print(f"\n=== D) 跟随 continue_url -> {follow.url} ({follow.status_code}) ===")

    # === 取 session ===
    sess = client.get(SESSION_URL, headers={"Accept": "application/json"})
    sdata = _show("E) /api/auth/session", sess)
    token = sdata.get("accessToken") if isinstance(sdata, dict) else None
    if token:
        claims = parse_jwt_payload(token)
        auth = claims.get("https://api.openai.com/auth", {}) if isinstance(claims, dict) else {}
        cookie = client.get_cookie("__Secure-next-auth.session-token") or client.get_cookie("__Secure-next-auth.session-token.0")
        print(f"\n>>> 登录成功！")
        print(f"    accessToken={token[:40]}...")
        print(f"    plan={auth.get('chatgpt_plan_type')}  account_id={auth.get('chatgpt_account_id')}")
        print(f"    refreshCookie={'有' if cookie else '(需从cookie jar确认)'}")
    else:
        print("\n>>> 未取得 accessToken，看上面各步定位")

    client.close()
    mail_session.close()


def main() -> None:
    import contextlib
    import tempfile

    parser = argparse.ArgumentParser()
    parser.add_argument("--proxy", default="http://127.0.0.1:7890")
    parser.add_argument("--index", type=int, default=0)
    parser.add_argument("--sentinel", action="store_true", help="预留：附带 sentinel（当前未实现）")
    args = parser.parse_args()

    # 直接写文件，避开后台监控进程对控制台的污染
    log_path = pathlib.Path(tempfile.gettempdir()) / "fl_result.log"
    with open(log_path, "w", encoding="utf-8") as f, contextlib.redirect_stdout(f), contextlib.redirect_stderr(f):
        try:
            _run(args)
        except Exception:  # noqa: BLE001
            import traceback
            traceback.print_exc()
    print(f"LOG_WRITTEN: {log_path}")


if __name__ == "__main__":
    main()
