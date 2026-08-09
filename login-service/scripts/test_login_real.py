"""真实账号端到端测试脚本（手动运行，会发起真实网络请求）。

用途：
- imap  : 用字段A/字段B分别尝试登录 imap.mail.com，判定哪个是邮箱密码
- otp   : 取最新一封邮件并提取验证码
- login : 完整 OpenAI Auth0 登录（邮箱密码 + OpenAI 密码 [+ 自动取 OTP]）

账号来源：默认解析 data/test_accounts.md 中形如 `email----字段A----字段B` 的行。
（该文件含明文凭证、已被 .gitignore 忽略，请勿提交。）

示例：
    python scripts/test_login_real.py imap --limit 3
    python scripts/test_login_real.py otp  --limit 1 --mailbox-field A
    python scripts/test_login_real.py login --limit 1 --mailbox-field A --openai-field B --proxy http://127.0.0.1:7890
"""
from __future__ import annotations

import argparse
import asyncio
import pathlib
import re
import sys
from dataclasses import dataclass

_ROOT = pathlib.Path(__file__).resolve().parents[1]
if str(_ROOT) not in sys.path:
    sys.path.insert(0, str(_ROOT))

from src.email_otp import FetchLatestRequest, OtpAccount, resolve_provider  # noqa: E402
from src.email_otp.imap_client import ImapEmailClient  # noqa: E402
from src.email_otp.service import EmailOtpService  # noqa: E402
from src.openai_auth import OpenAiAuthService  # noqa: E402
from src.openai_auth.models import LoginRequest  # noqa: E402

_LINE_RE = re.compile(r"^([^\s@]+@[^\s]+?)----(\S+?)----(\S+)$")
_DEFAULT_FILE = _ROOT / "data" / "test_accounts.md"


@dataclass
class Account:
    email: str
    field_a: str
    field_b: str


def parse_accounts(path: pathlib.Path) -> list[Account]:
    if not path.exists():
        print(f"[!] 账号文件不存在：{path}")
        return []
    accounts: list[Account] = []
    for line in path.read_text(encoding="utf-8").splitlines():
        match = _LINE_RE.match(line.strip())
        if match:
            accounts.append(Account(match.group(1), match.group(2), match.group(3)))
    return accounts


def _pick(account: Account, field: str) -> str:
    return account.field_a if field.upper() == "A" else account.field_b


def cmd_imap(accounts: list[Account], args: argparse.Namespace) -> None:
    print(f"== IMAP 判定（尝试字段A与字段B，能登录 imap.mail.com 的即邮箱密码）==")
    for acc in accounts[: args.limit]:
        cfg = resolve_provider(acc.email, imap_host=args.imap_host)
        print(f"\n[{acc.email}] -> {cfg.imap_host}:{cfg.imap_port}")
        for label, pwd in (("A", acc.field_a), ("B", acc.field_b)):
            ok, detail = _try_imap(acc.email, pwd, cfg)
            state = "成功" if ok else "失败"
            print(f"  字段{label} {pwd!r}: {state} - {detail}")


def _try_imap(email: str, password: str, cfg) -> tuple[bool, str]:
    try:
        with ImapEmailClient(email, password, cfg, timeout=30) as client:
            count = client.count_messages()
        return True, f"收件箱 {count} 封邮件"
    except Exception as exc:  # noqa: BLE001
        return False, str(exc)


async def cmd_otp(accounts: list[Account], args: argparse.Namespace) -> None:
    svc = EmailOtpService()
    print("== 取最新验证码 ==")
    for acc in accounts[: args.limit]:
        mailbox_pw = _pick(acc, args.mailbox_field)
        req = FetchLatestRequest(
            account=OtpAccount(email=acc.email, password=mailbox_pw, imap_host=args.imap_host),
            extract_code=True,
            from_sender=args.from_sender,
        )
        result = await svc.fetch_latest(req)
        print(f"\n[{acc.email}] success={result.success} code={result.code} "
              f"provider={result.provider} elapsed={result.elapsed_ms}ms")
        if result.error:
            print(f"  error: {result.error}")
        if result.email_preview:
            print(f"  subject: {result.email_preview.subject}")


async def cmd_login(accounts: list[Account], args: argparse.Namespace) -> None:
    svc = OpenAiAuthService()
    print("== OpenAI Auth0 登录 ==")
    for acc in accounts[: args.limit]:
        req = LoginRequest(
            email=acc.email,
            password=_pick(acc, args.openai_field),
            email_password=_pick(acc, args.mailbox_field),
            imap_host=args.imap_host,
            proxy=args.proxy,
        )
        result = await svc.login(req)
        print(f"\n[{acc.email}] status={result.status} success={result.success} "
              f"elapsed={result.elapsed_ms}ms")
        if result.error:
            print(f"  error: {result.error}")
        if result.credentials:
            cred = result.credentials
            print(f"  accessToken: {cred.access_token[:32]}...")
            print(f"  sessionToken: {'有' if cred.session_token else '无'}")
            print(f"  plan={cred.plan_type} accountId={cred.account_id}")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="真实账号端到端测试")
    parser.add_argument("mode", choices=["imap", "otp", "login"], help="测试模式")
    parser.add_argument("--file", type=pathlib.Path, default=_DEFAULT_FILE, help="账号文件路径")
    parser.add_argument("--limit", type=int, default=1, help="测试账号数量")
    parser.add_argument("--mailbox-field", default="A", choices=["A", "B"], help="邮箱密码字段")
    parser.add_argument("--openai-field", default="B", choices=["A", "B"], help="OpenAI 密码字段")
    parser.add_argument("--imap-host", default=None, help="覆盖 IMAP 主机（自定义域名）")
    parser.add_argument("--from-sender", default="openai.com", help="按发件人过滤（otp 模式）")
    parser.add_argument("--proxy", default=None, help="出网代理，如 http://127.0.0.1:7890")
    return parser


def main() -> None:
    args = build_parser().parse_args()
    accounts = parse_accounts(args.file)
    if not accounts:
        print("[!] 未解析到账号，退出。")
        return
    print(f"共解析到 {len(accounts)} 个账号，测试前 {min(args.limit, len(accounts))} 个。")

    if args.mode == "imap":
        cmd_imap(accounts, args)
    elif args.mode == "otp":
        asyncio.run(cmd_otp(accounts, args))
    else:
        asyncio.run(cmd_login(accounts, args))


if __name__ == "__main__":
    main()
