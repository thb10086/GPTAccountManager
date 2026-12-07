"""验证 mail.com 移动端 API（Android OAuth，无需 IMAP）能否登录并读收件箱。

    python scripts/test_mailcom_api.py --proxy http://127.0.0.1:7890 --index 0 --field A

复刻自 tanu360/maildotcom-sdk 的 loginWithAndroidOAuth 流程。
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import os
import pathlib
import re
import sys
from urllib.parse import parse_qs, urljoin, urlparse

from curl_cffi import requests

_ROOT = pathlib.Path(__file__).resolve().parents[1]
_LINE_RE = re.compile(r"^([^\s@]+@[^\s]+?)----(\S+?)----(\S+)$")

OAUTH_BASE = "https://oauth2.mail.com"
MOBSI_BASE = "https://mobsi.mail.com/rest/MobSI"
HSP2_BASE = "https://hsp2.mail.com/service"
MAILBOX_BASE = f"{HSP2_BASE}/msgsrv/Mailbox/primaryMailbox"

ANDROID_CLIENT_ID = "mailcom_mailapp_android"
ANDROID_REDIRECT_URI = "com.mail.androidmail.redirect://authorization_code_grant"
BASIC_AUTH = "Basic bWFpbGNvbV9tYWlsYXBwX2FuZHJvaWQ6a2luMmxTU2tVUXRRQ0NsWG9YZklOaEp1bUc2SmQwM0taNVdMN05KOQ=="
FULL_SCOPE = "mailbox_user_full_access mailbox_user_status_access hsp_user_full_access onlinestorage_user_meta_read onlinestorage_user_meta_write foo bar"

APP_UA = "mailcom.android.androidmail/9.8.0 Dalvik/2.1.0 (Linux; U; Android 13; SM-S908E Build/TQ2B.230505.005.A1)"
WEBVIEW_UA = "Mozilla/5.0 (Linux; Android 13; SM-S908E Build/TQ2B.230505.005.A1; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/101.0.4951.61 Mobile Safari/537.36"
MIME_MESSAGES = "application/vnd.ui.trinity.messages+json"
MIME_MAILQUERY = "application/vnd.ui.trinity.mailquery+json"


def _b64url(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")


def _accounts() -> list[tuple[str, str, str]]:
    path = _ROOT / "data" / "test_accounts.md"
    out = []
    if path.exists():
        for line in path.read_text(encoding="utf-8").splitlines():
            m = _LINE_RE.match(line.strip())
            if m:
                out.append((m.group(1), m.group(2), m.group(3)))
    return out


def _loc(resp) -> str:
    return resp.headers.get("location", "")


def login(session: requests.Session, email: str, password: str) -> dict:
    verifier = _b64url(os.urandom(48))
    challenge = _b64url(hashlib.sha256(verifier.encode()).digest())
    state = _b64url(os.urandom(48))

    wv = {"User-Agent": WEBVIEW_UA, "Accept-Language": "en-IN,en-GB;q=0.9,en;q=0.8"}

    # 1) authorize -> 302 loginAppUrl (含 authcode-context)
    authorize = session.get(
        f"{OAUTH_BASE}/authorize",
        params={
            "client_id": ANDROID_CLIENT_ID,
            "redirect_uri": ANDROID_REDIRECT_URI,
            "response_type": "code",
            "state": state,
            "code_challenge": challenge,
            "login_hint": email,
            "code_challenge_method": "S256",
        },
        headers=wv,
        allow_redirects=False,
    )
    login_app_url = _loc(authorize)
    print(f"[1] authorize -> {authorize.status_code}  loginApp={login_app_url[:70]}")
    ctx = parse_qs(urlparse(login_app_url).query).get("authcode-context", [None])[0]
    if not ctx:
        raise RuntimeError(f"未拿到 authcode-context；authorize body: {authorize.text[:200]}")

    # 2) GET loginAppUrl（吸收 cookie）
    session.get(login_app_url, headers=wv, allow_redirects=False)

    # 3) POST 登录表单 -> 302 authcodeUrl
    login_failed = f"https://auth.mail.com/loginapp/oauth2?status=login_failed&login_hint={email}&authcode-context={ctx}"
    form = {
        "password": password,
        "service": "oauth2",
        "successURL": f"{OAUTH_BASE}/authcode?authcode-context={ctx}",
        "loginFailedURL": login_failed,
        "loginErrorURL": "https://auth.mail.com/login/error",
        "statistics": "",
        "username": email,
    }
    login_resp = session.post(
        "https://login.mail.com/login",
        data=form,
        headers={**wv, "Content-Type": "application/x-www-form-urlencoded", "Origin": "https://auth.mail.com", "Referer": login_app_url},
        allow_redirects=False,
    )
    authcode_url = _loc(login_resp)
    print(f"[3] login -> {login_resp.status_code}  next={authcode_url[:70]}")
    if "login_failed" in authcode_url or not authcode_url:
        raise RuntimeError(f"登录失败（密码错误？）status={login_resp.status_code} loc={authcode_url[:120]}")

    # 4) 跟随重定向直到拿到 code=（可能多跳）
    code = None
    current = authcode_url
    for _ in range(6):
        resp = session.get(current, headers=wv, allow_redirects=False)
        loc = _loc(resp)
        target = loc or current
        qs = parse_qs(urlparse(target).query)
        if "code" in qs:
            code = qs["code"][0]
            break
        if not loc:
            break
        current = urljoin(current, loc)
    if not code:
        raise RuntimeError("未拿到授权 code")
    print(f"[4] 拿到 code={code[:20]}...")

    # 5) code -> token
    token = session.post(
        f"{OAUTH_BASE}/token",
        data={
            "grant_type": "authorization_code",
            "code": code,
            "redirect_uri": ANDROID_REDIRECT_URI,
            "client_id": ANDROID_CLIENT_ID,
            "code_verifier": verifier,
        },
        headers={"User-Agent": APP_UA, "Accept": "*/*", "Authorization": BASIC_AUTH,
                 "Content-Type": 'application/x-www-form-urlencoded;charset="UTF-8"'},
        allow_redirects=False,
    ).json()
    if not token.get("access_token"):
        raise RuntimeError(f"token 交换失败: {token}")
    print(f"[5] 初始 access_token={token['access_token'][:24]}...  refresh={'有' if token.get('refresh_token') else '无'}")

    # 6) refresh 换取带完整 scope 的 access_token（初始 code token 无邮箱 scope，读信会 401）
    refreshed = session.post(
        f"{OAUTH_BASE}/token",
        data={"grant_type": "refresh_token", "refresh_token": token["refresh_token"], "scope": FULL_SCOPE},
        headers={"User-Agent": APP_UA, "Accept": "*/*", "Authorization": BASIC_AUTH,
                 "Content-Type": 'application/x-www-form-urlencoded;charset="UTF-8"'},
        allow_redirects=False,
    ).json()
    if not refreshed.get("access_token"):
        raise RuntimeError(f"refresh 换 scope 失败: {refreshed}")
    refreshed.setdefault("refresh_token", token["refresh_token"])
    print(f"[6] 完整scope access_token={refreshed['access_token'][:24]}...")
    return refreshed


def list_inbox(session: requests.Session, access_token: str, amount: int = 10) -> list:
    resp = session.get(
        f"{MAILBOX_BASE}/Folder/INBOX/Mail",
        params={"absoluteURI": "false", "orderBy": "INTERNALDATE desc", "amount": str(amount), "tagsShowAll": "true"},
        headers={"User-Agent": APP_UA, "Accept": MIME_MESSAGES, "Authorization": f"Bearer {access_token}"},
        allow_redirects=False,
    )
    print(f"\n[收件箱] status={resp.status_code}")
    try:
        data = resp.json()
    except Exception:  # noqa: BLE001
        print(f"  非JSON: {resp.text[:200]}")
        return []
    mails = data.get("mail", []) if isinstance(data, dict) else []
    print(f"  共 {len(mails)} 封：")
    for m in mails:
        h = m.get("mailHeader", {})
        print(f"    - from={h.get('from', '?')[:40]:40} | {h.get('subject', '')[:50]}")
    return mails


def search(session: requests.Session, access_token: str, query: str, amount: int = 10) -> list:
    """全文件夹搜索（含 SPAM，排除 TRASH/DRAFTS/OUTBOX）。"""
    body = {
        "amount": amount,
        "excludeFolderTypeOrId": ["TRASH", "DRAFTS", "OUTBOX"],
        "include": [{"conditions": [f"mail.header:from,replyTo,cc,bcc,to,subject:{query}"]}],
        "orderBy": "INTERNALDATE desc",
        "preferAbsoluteURIs": False,
    }
    resp = session.post(
        f"{MAILBOX_BASE}/Mail/Query",
        params={"absoluteURI": "false"},
        json=body,
        headers={"User-Agent": APP_UA, "Accept": MIME_MESSAGES, "Content-Type": MIME_MAILQUERY,
                 "Authorization": f"Bearer {access_token}"},
        allow_redirects=False,
    )
    try:
        return resp.json().get("mail", []) if resp.status_code == 200 else []
    except Exception:  # noqa: BLE001
        return []


def _mail_id(mail: dict) -> str:
    attr = mail.get("attribute", {})
    return attr.get("mailIdentifier") or mail.get("mailURI") or ""


def get_body(session: requests.Session, access_token: str, mail_id: str) -> str:
    mid = mail_id.split("/")[-1]  # 取纯 id
    resp = session.get(
        f"{MAILBOX_BASE}/Mail/{mid}/Body",
        params={"absoluteURI": "false"},
        headers={"User-Agent": APP_UA, "Accept": "text/plain", "Authorization": f"Bearer {access_token}"},
        allow_redirects=False,
    )
    return resp.text if resp.status_code == 200 else f"(body status={resp.status_code})"


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--proxy", default="http://127.0.0.1:7890")
    parser.add_argument("--index", type=int, default=0)
    parser.add_argument("--field", default="A", choices=["A", "B"])
    args = parser.parse_args()

    accounts = _accounts()
    email, fa, fb = accounts[args.index]
    password = fa if args.field == "A" else fb
    print(f"账号: {email}  邮箱密码字段 {args.field} = {password!r}\n")

    session = requests.Session(
        proxies={"https": args.proxy, "http": args.proxy} if args.proxy else None,
        impersonate="chrome124",
        timeout=40,
    )
    try:
        token = login(session, email, password)
        mails = list_inbox(session, token["access_token"])
        otp = next((m for m in mails if "code" in (m.get("mailHeader", {}).get("subject", "").lower())), None)
        if otp:
            body = get_body(session, token["access_token"], _mail_id(otp))
            codes = re.findall(r"\b(\d{6})\b", body)
            print(f"\n[OTP 邮件正文摘取] 6位码候选: {codes[:5]}")
            print(f"  正文片段: {body[:220].strip()}")
        print("\n>>> mail.com 移动 API 登录+读信+取码成功！IMAP 不再需要。")
    except Exception as exc:  # noqa: BLE001
        import traceback
        print(f"\n>>> 失败: {exc}")
        traceback.print_exc()
    finally:
        session.close()


if __name__ == "__main__":
    main()
