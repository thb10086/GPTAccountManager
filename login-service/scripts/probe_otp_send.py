"""逐步打印发码链路的真实响应，定位「返回 success 但不投递」的原因。

    python scripts/probe_otp_send.py --index 4

打印：authorize / continue(提交邮箱) / email-verification / email-otp/send / resend
的状态码、响应头要点与响应体，便于对比浏览器行为。
输出写入 %TEMP%/probe_otp_send.log（UTF-8）。
"""
from __future__ import annotations

import argparse
import contextlib
import json
import pathlib
import re
import sys
import tempfile

_ROOT = pathlib.Path(__file__).resolve().parents[1]
if str(_ROOT) not in sys.path:
    sys.path.insert(0, str(_ROOT))

_LINE_RE = re.compile(r"^([^\s@]+@[^\s]+?)----(\S+?)----(\S+)$")


def _accounts() -> list[tuple[str, str, str]]:
    path = _ROOT / "data" / "test_accounts.md"
    out = []
    if path.exists():
        for line in path.read_text(encoding="utf-8").splitlines():
            m = _LINE_RE.match(line.strip())
            if m:
                out.append((m.group(1), m.group(2), m.group(3)))
    return out


def _show(label: str, resp) -> dict:
    body_text = ""
    with contextlib.suppress(Exception):
        body_text = resp.text or ""
    print(f"\n### {label}")
    print(f"  status = {resp.status_code}")
    for key in ("location", "content-type", "set-cookie", "x-ratelimit-remaining", "retry-after"):
        val = resp.headers.get(key)
        if val:
            print(f"  {key}: {str(val)[:160]}")
    print(f"  body[:600] = {body_text[:600]}")
    with contextlib.suppress(Exception):
        return json.loads(body_text)
    return {}


def _run(index: int, proxy: str) -> None:
    from src.openai_auth.auth_client import AuthHttpClient
    from src.openai_auth.auth0_flow import Auth0LoginFlow
    from src.openai_auth.constants import (
        EMAIL_OTP_RESEND_URL,
        EMAIL_OTP_SEND_URL,
        EMAIL_VERIFICATION_PAGE_URL,
    )

    accounts = _accounts()
    email, mailbox_pw, gpt_pw = accounts[index]
    print(f"账号: {email}  proxy={proxy or '直连'}")

    client = AuthHttpClient(proxy=proxy or None, timeout=40)
    try:
        flow = Auth0LoginFlow(client, email, gpt_pw, None)

        flow._bootstrap()
        print("\n### bootstrap 完成")

        page = flow._submit_email()
        print(f"\n### submit_email -> page.type = {page.get('page', {}).get('type')!r}")
        print(f"  continue_url = {page.get('continue_url')!r}")
        print(f"  完整响应[:800] = {json.dumps(page, ensure_ascii=False)[:800]}")

        url = str(page.get("continue_url") or EMAIL_VERIFICATION_PAGE_URL)
        resp = client.get(url, allow_redirects=True)
        _show(f"GET {url}（验证页）", resp)

        resp = client.get(
            EMAIL_OTP_SEND_URL,
            headers=flow._json_headers(EMAIL_VERIFICATION_PAGE_URL),
            allow_redirects=False,
        )
        _show("GET /email-otp/send（首发）", resp)

        resp = client.post(
            EMAIL_OTP_RESEND_URL,
            json={},
            headers=flow._json_headers(EMAIL_VERIFICATION_PAGE_URL),
            allow_redirects=False,
        )
        _show("POST /email-otp/resend（重发）", resp)
    finally:
        with contextlib.suppress(Exception):
            client.close()


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--index", type=int, default=4)
    parser.add_argument("--proxy", default="http://127.0.0.1:7890")
    args = parser.parse_args()

    log_path = pathlib.Path(tempfile.gettempdir()) / "probe_otp_send.log"
    with open(log_path, "w", encoding="utf-8") as f, contextlib.redirect_stdout(f), contextlib.redirect_stderr(f):
        try:
            _run(args.index, args.proxy)
        except Exception:  # noqa: BLE001
            import traceback
            traceback.print_exc()
    print(f"LOG_WRITTEN: {log_path}")


if __name__ == "__main__":
    main()
