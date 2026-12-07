"""用生产 OpenAiAuthService.login_batch 跑并发首登，验证多账号可靠性 + 并发性能。

    python scripts/run_batch.py --start 7 --count 3 --concurrency 3

输出写入 %TEMP%/run_batch.log（UTF-8）。真实发码，请按需选择账号区间。
"""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import os
import pathlib
import re
import sys
import tempfile
import time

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


def _run(start: int, count: int, concurrency: int, proxy: str) -> None:
    from src.openai_auth import OpenAiAuthService
    from src.openai_auth.models import BatchLoginRequest, LoginRequest

    rows = _accounts()[start:start + count]
    print(f"批量首登：账号 {start}..{start + len(rows) - 1}  并发={concurrency}  proxy={proxy}\n")

    requests = [
        LoginRequest(email=e, password=gpt, email_password=mb, proxy=proxy or None)
        for e, mb, gpt in rows
    ]
    service = OpenAiAuthService()

    wall0 = time.perf_counter()
    resp = asyncio.run(
        service.login_batch(BatchLoginRequest(accounts=requests, concurrency=concurrency))
    )
    wall = time.perf_counter() - wall0

    for r in resp.results:
        line = f"  {r.email[:30]:<30} {r.status:<10} {r.elapsed_ms:>7}ms"
        if r.success and r.credentials:
            line += f"  plan={r.credentials.plan_type}  refreshCookie={len(r.credentials.session_token)}c"
        elif r.error:
            line += f"  !! {r.error}"
        print(line)

    print(f"\n=== 汇总 ===")
    print(f"成功 {resp.succeeded}/{resp.total}   总墙钟 {wall:.2f}s")
    if resp.succeeded:
        print(f"并发 {concurrency} 下平均每账号 {wall / resp.succeeded:.2f}s；"
              f"吞吐 ≈ {resp.succeeded / wall * 60:.1f} 账号/分钟")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--start", type=int, default=7)
    parser.add_argument("--count", type=int, default=3)
    parser.add_argument("--concurrency", type=int, default=3)
    parser.add_argument("--proxy", default="http://127.0.0.1:7890")
    args = parser.parse_args()

    os.environ.setdefault("OTP_PROXY", args.proxy)
    os.environ.setdefault("OTP_WAIT_TIMEOUT", "90")

    log_path = pathlib.Path(tempfile.gettempdir()) / "run_batch.log"
    with open(log_path, "w", encoding="utf-8") as f, contextlib.redirect_stdout(f), contextlib.redirect_stderr(f):
        try:
            _run(args.start, args.count, args.concurrency, args.proxy)
        except Exception:  # noqa: BLE001
            import traceback
            traceback.print_exc()
    print(f"LOG_WRITTEN: {log_path}")


if __name__ == "__main__":
    main()
