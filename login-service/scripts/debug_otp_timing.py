"""诊断 OpenAI OTP 发送行为：提交邮箱后是否自动发码？resend 是否必要？多久到达？

    python scripts/debug_otp_timing.py --index 0

输出写入 %TEMP%/debug_otp_timing.log。用于确定正确的触发策略，避免
「自动码 vs resend 码」相互失效的竞态。
"""
from __future__ import annotations

import argparse
import contextlib
import json
import pathlib
import re
import sys
import tempfile
import time

_ROOT = pathlib.Path(__file__).resolve().parents[1]
if str(_ROOT) not in sys.path:
    sys.path.insert(0, str(_ROOT))

_LINE_RE = re.compile(r"^([^\s@]+@[^\s]+?)----(\S+?)----(\S+)$")
_CODE_RE = re.compile(r"\b(\d{6})\b")


def _accounts() -> list[tuple[str, str, str]]:
    path = _ROOT / "data" / "test_accounts.md"
    out = []
    if path.exists():
        for line in path.read_text(encoding="utf-8").splitlines():
            m = _LINE_RE.match(line.strip())
            if m:
                out.append((m.group(1), m.group(2), m.group(3)))
    return out


def _snapshot(client, subject_hint: str):
    """返回最新一封 OTP 邮件的 (id, subject, date, code) 或 None。"""
    from src.email_otp.mailcom_client import _mail_id

    for msg in client.search("openai", amount=20):
        header = msg.get("mailHeader", {})
        subject = header.get("subject", "") or ""
        if subject_hint and subject_hint.lower() not in subject.lower():
            continue
        mid = _mail_id(msg)
        return {
            "id": mid,
            "subject": subject,
            "date": str(header.get("date", "")),
        }
    return None


def _run(index: int, proxy: str) -> None:
    from src.email_otp.mailcom_client import MailComApiClient, extract_code_from_body
    from src.email_otp.providers import resolve_provider
    from src.openai_auth.auth0_flow import Auth0LoginFlow
    from src.openai_auth.auth_client import AuthHttpClient
    from src.openai_auth.constants import (
        AUTH_BASE,
        EMAIL_OTP_RESEND_URL,
        EMAIL_OTP_SEND_URL,
        EMAIL_VERIFICATION_PAGE_URL,
    )

    email, mailbox_pw, gpt_pw = _accounts()[index]
    print(f"账号: {email}  proxy={proxy}\n")

    # 1) OpenAI：bootstrap + 提交邮箱，观察返回页
    client = AuthHttpClient(proxy=proxy or None, timeout=40)
    flow = Auth0LoginFlow(client=client, email=email, password=gpt_pw, otp_provider=None)
    flow._bootstrap()
    data = flow._submit_email()
    submit_ts = time.monotonic()
    print(f"[submit_email] page.type={flow._page_type(data)!r}")
    print(f"  continue_url={data.get('continue_url')!r} method={data.get('method')!r}\n")

    # 2) 打开邮箱，取基线（最新一封含 code 的邮件）
    config = resolve_provider(email)
    mail = MailComApiClient(email, mailbox_pw, config, timeout=40, proxy=proxy or None)
    mail.connect()
    baseline = _snapshot(mail, "code")
    print(f"[baseline] {baseline}\n")

    def poll(label: str, seconds: int):
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            cur = _snapshot(mail, "code")
            if cur and (baseline is None or cur["id"] != baseline["id"]):
                elapsed = time.monotonic() - submit_ts
                body = mail.get_body(cur["id"])
                code = extract_code_from_body(body)
                print(f"[{label}] 新邮件! +{elapsed:.1f}s subject={cur['subject']!r} code={code}")
                return cur
            time.sleep(3)
        print(f"[{label}] {seconds}s 内无新邮件")
        return None

    json_headers = {
        "Accept": "application/json",
        "Content-Type": "application/json",
        "Origin": AUTH_BASE,
        "Referer": EMAIL_VERIFICATION_PAGE_URL,
    }

    # 机制A：跟随 continue_url（GET /email-verification 页）——最可能触发首次发码
    cont = data.get("continue_url") or EMAIL_VERIFICATION_PAGE_URL
    r = client.get(cont, allow_redirects=True)
    print(f"[A GET continue_url] status={r.status_code} body={r.text[:200]!r}")
    if poll("A观察", 20):
        mail.disconnect(); client.close(); return

    # 机制B：GET /email-otp/send
    r = client.get(EMAIL_OTP_SEND_URL, headers={"Accept": "application/json", "Referer": EMAIL_VERIFICATION_PAGE_URL}, allow_redirects=False)
    print(f"\n[B GET email-otp/send] status={r.status_code} body={r.text[:200]!r}")
    if poll("B观察", 20):
        mail.disconnect(); client.close(); return

    # 机制C：POST /email-otp/resend
    r = client.post(EMAIL_OTP_RESEND_URL, json={}, headers=json_headers, allow_redirects=False)
    print(f"\n[C POST email-otp/resend] status={r.status_code} body={r.text[:200]!r}")
    poll("C观察", 25)

    mail.disconnect()
    client.close()
    print("\n=== 诊断结束 ===")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--index", type=int, default=0)
    parser.add_argument("--proxy", default="http://127.0.0.1:7890")
    args = parser.parse_args()

    log_path = pathlib.Path(tempfile.gettempdir()) / "debug_otp_timing.log"
    with open(log_path, "w", encoding="utf-8") as f, contextlib.redirect_stdout(f), contextlib.redirect_stderr(f):
        try:
            _run(args.index, args.proxy)
        except Exception:  # noqa: BLE001
            import traceback
            traceback.print_exc()
    print(f"LOG_WRITTEN: {log_path}")


if __name__ == "__main__":
    main()
