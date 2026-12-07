"""诊断：同一账号在「直连 vs 代理」下的本地协议登录对比。

用于定位「单独测试可以、集成到 Electron 后不行」的根因：
- 独立脚本 run_login.py 默认走 --proxy http://127.0.0.1:7890；
- Electron 集成路径发送的 proxy = 设置里的 settings.proxy，默认空 → 直连。
本脚本用生产级 OpenAiAuthService（与服务端同一套代码），并完全复刻集成路径
LocalLoginProvider.toRequest 的参数映射：
    password       = OpenAI 密码（字段B）
    email_password = mail.com 邮箱密码（字段A，读 OTP 用）
    proxy          = 本次变体（None=直连 / http://127.0.0.1:7890=代理）

用法：
    python scripts/diag_login_proxy.py --email devin.jackson537@mail.com --mode both
    python scripts/diag_login_proxy.py --email <邮箱> --mode direct   # 只测直连（复刻集成失败）
    python scripts/diag_login_proxy.py --email <邮箱> --mode proxy    # 只测代理（复刻独立成功）

注意：会向真实账号触发 OpenAI 邮箱验证码（真实外部请求），仅本地诊断用。
"""
from __future__ import annotations

import argparse
import asyncio
import pathlib
import re
import sys

_ROOT = pathlib.Path(__file__).resolve().parents[1]
if str(_ROOT) not in sys.path:
    sys.path.insert(0, str(_ROOT))

from src.logging_setup import configure_logging  # noqa: E402

# 解析 test_accounts.md 的表格行：| N | email | 字段A(邮箱密码) | 字段B(OpenAI密码) |
_TABLE_RE = re.compile(
    r"^\|\s*\d+\s*\|\s*([^\s|@]+@[^\s|]+)\s*\|\s*(\S+)\s*\|\s*(\S+)\s*\|\s*$"
)


def _load_account(email: str) -> tuple[str, str, str]:
    """从 data/test_accounts.md 表格按邮箱取 (email, 邮箱密码, OpenAI密码)。"""
    path = _ROOT / "data" / "test_accounts.md"
    if not path.exists():
        raise SystemExit(f"未找到账号文件：{path}")
    for line in path.read_text(encoding="utf-8").splitlines():
        m = _TABLE_RE.match(line.strip())
        if m and m.group(1).lower() == email.lower():
            return m.group(1), m.group(2), m.group(3)
    raise SystemExit(f"在 {path} 的表格中未找到账号：{email}")


async def _run_once(email: str, mailbox_pw: str, openai_pw: str, proxy: str | None, timeout: int) -> None:
    from src.config import Settings
    from src.openai_auth import OpenAiAuthService
    from src.openai_auth.models import LoginRequest

    label = f"代理({proxy})" if proxy else "直连(无代理)"
    print(f"\n================ 变体：{label} ================")
    # 每个变体用独立 Settings，保证 wait_timeout 生效、settings.proxy 不串味
    settings = Settings(wait_timeout=timeout)
    service = OpenAiAuthService(settings=settings)
    # 复刻集成映射：password=OpenAI密码，email_password=邮箱密码，proxy=本次变体
    request = LoginRequest(
        email=email,
        password=openai_pw,
        email_password=mailbox_pw,
        proxy=proxy or None,
    )
    result = await service.login(request)
    print(
        f"---- 结果：status={result.status} success={result.success} "
        f"otp={'有' if result.otp_code else '无'} elapsed={result.elapsed_ms}ms"
    )
    if result.error:
        print(f"---- error：{result.error}")
    if result.credentials:
        c = result.credentials
        print(
            f"---- accessToken={'有' if c.access_token else '无'} "
            f"refreshCookie={'有' if c.session_token else '无'} plan={c.plan_type}"
        )


async def _main_async(args: argparse.Namespace) -> None:
    email, mailbox_pw, openai_pw = _load_account(args.email)
    print(f"账号：{email}（邮箱密码 {len(mailbox_pw)} 位 / OpenAI 密码 {len(openai_pw)} 位）")
    print(f"模式：{args.mode}  代理：{args.proxy}  超时：{args.timeout}s")

    variants: list[str | None] = []
    if args.mode in ("direct", "both"):
        variants.append(None)
    if args.mode in ("proxy", "both"):
        variants.append(args.proxy)

    for proxy in variants:
        await _run_once(email, mailbox_pw, openai_pw, proxy, args.timeout)


def main() -> None:
    parser = argparse.ArgumentParser(description="直连 vs 代理 登录对比诊断")
    parser.add_argument("--email", required=True, help="test_accounts.md 表格中的邮箱")
    parser.add_argument("--mode", choices=["direct", "proxy", "both"], default="both")
    parser.add_argument("--proxy", default="http://127.0.0.1:7890")
    parser.add_argument("--timeout", type=int, default=90, help="等待 OTP 超时（秒）")
    args = parser.parse_args()

    configure_logging()
    asyncio.run(_main_async(args))


if __name__ == "__main__":
    main()
