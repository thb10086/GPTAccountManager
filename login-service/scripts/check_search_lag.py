"""只读诊断（不发码）：对比 mail.com 的 list_inbox(实时) 与 search(索引)，
判断此前的发码是否其实已投递（只是延迟/索引滞后），还是被硬限流未投递。

    python scripts/check_search_lag.py --index 0

输出写入 %TEMP%/check_search_lag.log。
"""
from __future__ import annotations

import argparse
import contextlib
import pathlib
import re
import sys
import tempfile
from datetime import datetime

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


def _fmt(ms: str) -> str:
    try:
        return datetime.fromtimestamp(int(ms) / 1000).strftime("%m-%d %H:%M:%S")
    except Exception:  # noqa: BLE001
        return str(ms)


def _rows(mails: list, label: str):
    from src.email_otp.mailcom_client import _mail_id

    print(f"\n[{label}] 共 {len(mails)} 封（openai 相关，最新在前）：")
    shown = []
    for m in mails:
        h = m.get("mailHeader", {})
        subject = h.get("subject", "") or ""
        sender = h.get("from", "") or ""
        if "openai" not in (subject + sender).lower():
            continue
        mid = _mail_id(m)
        date = str(h.get("date", ""))
        is_code = "code" in subject.lower()
        shown.append((mid, date, subject, is_code))
        flag = " <CODE>" if is_code else ""
        print(f"    {_fmt(date)}  id={mid[-16:]:>16}  {subject[:48]}{flag}")
    return shown


def _run(index: int, proxy: str) -> None:
    from src.email_otp.mailcom_client import MailComApiClient
    from src.email_otp.providers import resolve_provider

    email, mailbox_pw, _ = _accounts()[index]
    print(f"账号: {email}  proxy={proxy}")

    config = resolve_provider(email)
    mail = MailComApiClient(email, mailbox_pw, config, timeout=40, proxy=proxy or None)
    mail.connect()

    inbox = mail.list_inbox(amount=20)
    searched = mail.search("openai", amount=20)

    inbox_rows = _rows(inbox, "list_inbox 实时")
    search_rows = _rows(searched, "search 索引")

    def newest_code(rows):
        codes = [r for r in rows if r[3]]
        return codes[0] if codes else None

    ni = newest_code(inbox_rows)
    ns = newest_code(search_rows)
    print("\n=== 结论 ===")
    print(f"list_inbox 最新验证码: {(_fmt(ni[1]) + ' id=' + ni[0][-16:]) if ni else '无'}")
    print(f"search    最新验证码: {(_fmt(ns[1]) + ' id=' + ns[0][-16:]) if ns else '无'}")
    if ni and ns and ni[0] != ns[0]:
        print(">>> list_inbox 比 search 更新 → 存在索引滞后！收码应改用/兜底 list_inbox。")
    elif ni and ns and ni[0] == ns[0]:
        print(">>> 两者一致 → 无索引滞后。若此仍是旧码，则此前发码确实未投递（限流）。")

    mail.disconnect()


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--index", type=int, default=0)
    parser.add_argument("--proxy", default="http://127.0.0.1:7890")
    args = parser.parse_args()

    log_path = pathlib.Path(tempfile.gettempdir()) / "check_search_lag.log"
    with open(log_path, "w", encoding="utf-8") as f, contextlib.redirect_stdout(f), contextlib.redirect_stderr(f):
        try:
            _run(args.index, args.proxy)
        except Exception:  # noqa: BLE001
            import traceback
            traceback.print_exc()
    print(f"LOG_WRITTEN: {log_path}")


if __name__ == "__main__":
    main()
