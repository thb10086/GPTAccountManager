"""性能基准（**不触发发码**，安全）：mail.com 读信链路 + OpenAI bootstrap 耗时与并发吞吐。

    python scripts/bench.py --accounts 5 --concurrency 5

测什么：
- mail_login   ：mail.com Android OAuth2+PKCE 登录（约 5-6 次请求）
- mail_search  ：latest_uid（仅取头，轮询用的单次成本）
- mail_body    ：fetch_latest（搜索 + 取正文）
- gpt_bootstrap：OpenAI providers+csrf+signin+authorize（落到 /log-in，**不发码**）

不测：OTP 投递等待（取决于 OpenAI 邮件延迟）与 validate（需真实新验证码）。
输出写入 %TEMP%/bench.log。
"""
from __future__ import annotations

import argparse
import contextlib
import pathlib
import re
import statistics
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor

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


def _bench_one(email: str, mailbox_pw: str, proxy: str) -> dict:
    from src.email_otp.mailcom_client import MailComApiClient
    from src.email_otp.providers import resolve_provider
    from src.openai_auth.auth_client import AuthHttpClient
    from src.openai_auth.auth0_flow import Auth0LoginFlow
    from src.openai_auth.constants import OTP_SENDER_HINT, OTP_SUBJECT_MATCH

    result: dict = {"email": email}
    config = resolve_provider(email)

    # 1) mail.com 登录
    client = MailComApiClient(email, mailbox_pw, config, timeout=40, proxy=proxy or None)
    t0 = time.perf_counter()
    try:
        client.connect()
        result["mail_login"] = time.perf_counter() - t0
    except Exception as exc:  # noqa: BLE001
        result["error"] = f"mail_login: {exc}"
        return result

    # 2) latest_uid（轮询单次成本，仅取头）
    t0 = time.perf_counter()
    try:
        uid = client.latest_uid(OTP_SENDER_HINT, OTP_SUBJECT_MATCH)
        result["mail_search"] = time.perf_counter() - t0
        result["found_uid"] = bool(uid)
    except Exception as exc:  # noqa: BLE001
        result["error"] = f"mail_search: {exc}"

    # 3) fetch_latest（搜索 + 正文）
    t0 = time.perf_counter()
    try:
        mail = client.fetch_latest(OTP_SENDER_HINT, OTP_SUBJECT_MATCH)
        result["mail_body"] = time.perf_counter() - t0
        result["body_len"] = len(mail.body) if mail else 0
    except Exception as exc:  # noqa: BLE001
        result["error"] = f"mail_body: {exc}"
    finally:
        with contextlib.suppress(Exception):
            client.disconnect()

    # 4) OpenAI bootstrap（不发码）
    auth = AuthHttpClient(proxy=proxy or None, timeout=40)
    t0 = time.perf_counter()
    try:
        flow = Auth0LoginFlow(auth, email, "", None)
        flow._bootstrap()
        result["gpt_bootstrap"] = time.perf_counter() - t0
    except Exception as exc:  # noqa: BLE001
        result["error"] = f"gpt_bootstrap: {exc}"
    finally:
        with contextlib.suppress(Exception):
            auth.close()
    return result


def _summary(name: str, values: list[float]) -> str:
    if not values:
        return f"  {name:<14} 无数据"
    return (
        f"  {name:<14} n={len(values):<3} "
        f"min={min(values):6.2f}s  中位={statistics.median(values):6.2f}s  max={max(values):6.2f}s"
    )


def _run(count: int, concurrency: int, proxy: str) -> None:
    accounts = _accounts()[:count]
    print(f"账号数={len(accounts)}  并发={concurrency}  proxy={proxy or '直连'}\n")

    wall0 = time.perf_counter()
    with ThreadPoolExecutor(max_workers=concurrency) as pool:
        results = list(pool.map(lambda a: _bench_one(a[0], a[1], proxy), accounts))
    wall = time.perf_counter() - wall0

    for r in results:
        parts = [f"{k}={v:.2f}s" for k, v in r.items() if isinstance(v, float)]
        flag = f"  !! {r['error']}" if r.get("error") else ""
        print(f"  {r['email'][:28]:<28} {' '.join(parts)}{flag}")

    print("\n=== 汇总（各阶段耗时）===")
    for key in ("mail_login", "mail_search", "mail_body", "gpt_bootstrap"):
        print(_summary(key, [r[key] for r in results if isinstance(r.get(key), float)]))

    ok = [r for r in results if not r.get("error")]
    print(f"\n成功 {len(ok)}/{len(results)}   总墙钟 {wall:.2f}s")
    if ok:
        per = wall / len(ok)
        print(f"并发 {concurrency} 下平均每账号 {per:.2f}s；推算吞吐 ≈ {len(ok)/wall*60:.1f} 账号/分钟")
        print("注：以上不含 OTP 邮件投递等待（真实首登还需 + 投递延迟，通常 5-30s）。")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--accounts", type=int, default=5)
    parser.add_argument("--concurrency", type=int, default=5)
    parser.add_argument("--proxy", default="http://127.0.0.1:7890")
    args = parser.parse_args()

    log_path = pathlib.Path(tempfile.gettempdir()) / "bench.log"
    with open(log_path, "w", encoding="utf-8") as f, contextlib.redirect_stdout(f), contextlib.redirect_stderr(f):
        try:
            _run(args.accounts, args.concurrency, args.proxy)
        except Exception:  # noqa: BLE001
            import traceback
            traceback.print_exc()
    print(f"LOG_WRITTEN: {log_path}")


if __name__ == "__main__":
    main()
