"""用生产 OpenAiAuthService 跑单账户端到端登录（验证全链路 + 拿凭证）。

    python scripts/run_login.py --index 0
输出写入 %TEMP%/run_login.log，避免后台进程污染控制台。
"""
from __future__ import annotations

import argparse
import contextlib
import os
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


def _run(index: int, proxy: str) -> None:
    import asyncio

    from src.openai_auth import OpenAiAuthService
    from src.openai_auth.models import LoginRequest

    email, mailbox_pw, gpt_pw = _accounts()[index]
    print(f"账号: {email}")
    print(f"  代理={proxy or '直连'}")

    service = OpenAiAuthService()
    request = LoginRequest(
        email=email,
        password=gpt_pw,
        email_password=mailbox_pw,
        proxy=proxy or None,
    )
    result = asyncio.run(service.login(request))

    print(f"\n=== 结果 ===")
    print(f"status={result.status}  success={result.success}  elapsed={result.elapsed_ms}ms")
    if result.otp_code:
        print("otp_code=已自动获取")
    if result.error:
        print(f"error={result.error}")
    if result.credentials:
        c = result.credentials
        print("accessToken=已获取")
        print(f"refreshCookie={'有(%d字符)' % len(c.session_token) if c.session_token else '无'}")
        print(f"plan={c.plan_type} account_id={c.account_id} expires={c.expires}")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--index", type=int, default=0)
    parser.add_argument("--proxy", default="http://127.0.0.1:7890")
    args = parser.parse_args()

    # mail.com 客户端读 settings.proxy，这里通过环境变量注入
    os.environ.setdefault("OTP_PROXY", args.proxy)
    os.environ.setdefault("OTP_WAIT_TIMEOUT", "90")

    log_path = pathlib.Path(tempfile.gettempdir()) / "run_login.log"
    with open(log_path, "w", encoding="utf-8") as f, contextlib.redirect_stdout(f), contextlib.redirect_stderr(f):
        try:
            _run(args.index, args.proxy)
        except Exception:  # noqa: BLE001
            import traceback
            traceback.print_exc()
    print(f"LOG_WRITTEN: {log_path}")


if __name__ == "__main__":
    main()
