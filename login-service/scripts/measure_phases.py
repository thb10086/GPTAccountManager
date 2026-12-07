"""测量单账号登录各阶段耗时，为优化定位瓶颈（证据优先）。

    python scripts/measure_phases.py --index 0
测量：mail.com OAuth 连接、一次 search、一次 list_inbox、OpenAI bootstrap。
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

_LINE_RE = re.compile(r"^([^\s@]+@[^\s]+?)----(\S+?)----(\S+)$")


def _accounts():
    path = _ROOT / "data" / "test_accounts.md"
    out = []
    for line in path.read_text(encoding="utf-8").splitlines():
        m = _LINE_RE.match(line.strip())
        if m:
            out.append((m.group(1), m.group(2), m.group(3)))
    return out


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--index", type=int, default=0)
    parser.add_argument("--proxy", default="http://127.0.0.1:7890")
    args = parser.parse_args()

    from src.email_otp.mailcom_client import MailComApiClient
    from src.email_otp.providers import resolve_provider
    from src.openai_auth.auth_client import AuthHttpClient
    from src.openai_auth.constants import CSRF_URL, PROVIDERS_URL, OTP_SENDER_HINT, OTP_SUBJECT_MATCH

    email, mb, _gpt = _accounts()[args.index]
    print(f"账号: {email}  proxy={args.proxy}")

    # ── mail.com 阶段 ──
    config = resolve_provider(email)
    t = time.perf_counter()
    client = MailComApiClient(email, mb, config, timeout=40, proxy=args.proxy)
    client.connect()
    t_connect = time.perf_counter() - t

    t = time.perf_counter()
    uid = client.latest_uid(OTP_SENDER_HINT, OTP_SUBJECT_MATCH)
    t_search = time.perf_counter() - t

    t = time.perf_counter()
    inbox = client.list_inbox()
    t_inbox = time.perf_counter() - t
    client.disconnect()

    # ── OpenAI bootstrap 阶段 ──
    with AuthHttpClient(proxy=args.proxy, timeout=40) as ac:
        t = time.perf_counter()
        ac.get(PROVIDERS_URL, headers={"Accept": "application/json"})
        t_providers = time.perf_counter() - t
        t = time.perf_counter()
        ac.get(CSRF_URL, headers={"Accept": "application/json"})
        t_csrf = time.perf_counter() - t

    print("\n=== 阶段耗时 (s) ===")
    print(f"  mail.com OAuth 连接(8-11跳)   : {t_connect:.2f}")
    print(f"  mail.com search(索引)         : {t_search:.2f}   (latest_uid={str(uid)[:24]})")
    print(f"  mail.com list_inbox(实时)     : {t_inbox:.2f}   (inbox={len(inbox)}封)")
    print(f"  OpenAI GET providers          : {t_providers:.2f}")
    print(f"  OpenAI GET csrf               : {t_csrf:.2f}")
    print(f"\n  固定开销(mail连接+bootstrap)约 : {t_connect + t_providers + t_csrf:.2f}s（trigger 前，串行）")


if __name__ == "__main__":
    main()
