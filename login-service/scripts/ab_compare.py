"""本地协议 vs 第三方聚合 —— 同批账号 A/B 对比（速度/成功率/凭证一致性）。

忠实还原 Electron 工具的两条链路：
- 本地：OpenAiAuthService.login_batch（= /auth/batch 内部实现）
- 第三方：完全复刻 main.ts reloginBatch 的 HTTP 调用（endpoint/headers/body/字段）

    python scripts/ab_compare.py --count 10 --proxy http://127.0.0.1:7890

⚠️ 第三方为付费服务，会按账号扣积分。日志写入 %TEMP%/ab_compare.log。
"""
from __future__ import annotations

import argparse
import asyncio
import base64
import contextlib
import json
import os
import pathlib
import re
import sys
import tempfile
import time
import urllib.request
import uuid

_ROOT = pathlib.Path(__file__).resolve().parents[1]
if str(_ROOT) not in sys.path:
    sys.path.insert(0, str(_ROOT))

_LINE_RE = re.compile(r"^([^\s@]+@[^\s]+?)----(\S+?)----(\S+)$")


def _accounts() -> list[tuple[str, str, str]]:
    """返回 [(email, mailboxPassword, openaiPassword), ...]。"""
    path = _ROOT / "data" / "test_accounts.md"
    out = []
    if path.exists():
        for line in path.read_text(encoding="utf-8").splitlines():
            m = _LINE_RE.match(line.strip())
            if m:
                out.append((m.group(1), m.group(2), m.group(3)))
    return out


def _load_env() -> dict[str, str]:
    """解析 GPTAccountManager/.env（KEY=VALUE），取第三方 endpoint + key。"""
    env: dict[str, str] = {}
    env_path = _ROOT.parent / ".env"
    if env_path.exists():
        for line in env_path.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, _, v = line.partition("=")
            env[k.strip()] = v.strip()
    return env


def _jwt_claims(token: str) -> dict:
    try:
        payload = token.split(".")[1]
        payload += "=" * (-len(payload) % 4)
        return json.loads(base64.urlsafe_b64decode(payload).decode("utf-8"))
    except Exception:
        return {}


def _identity(token: str) -> tuple[str, str, int]:
    """从 accessToken 提取 (account_id, plan_type, exp) 用于一致性比对。"""
    claims = _jwt_claims(token)
    auth = claims.get("https://api.openai.com/auth", {}) if isinstance(claims, dict) else {}
    return (
        str(auth.get("chatgpt_account_id") or ""),
        str(auth.get("chatgpt_plan_type") or "free"),
        int(claims.get("exp") or 0),
    )


# ── 本地链路 ────────────────────────────────────────────────
def run_local(rows, proxy: str, concurrency: int) -> tuple[dict, float, int]:
    from src.config import get_settings
    from src.openai_auth import OpenAiAuthService
    from src.openai_auth.models import BatchLoginRequest, LoginRequest

    settings = get_settings()
    service = OpenAiAuthService()
    requests = [
        LoginRequest(email=e, password=gpt, email_password=mb, proxy=proxy or None)
        for e, mb, gpt in rows
    ]
    t0 = time.perf_counter()
    resp = asyncio.run(
        service.login_batch(BatchLoginRequest(accounts=requests, concurrency=concurrency))
    )
    wall = time.perf_counter() - t0

    creds, errors = {}, {}
    for r in resp.results:
        if r.success and r.credentials and r.credentials.access_token:
            creds[r.email.lower()] = {
                "accessToken": r.credentials.access_token,
                "refreshCookie": r.credentials.session_token,
                "elapsed_ms": r.elapsed_ms,
            }
        else:
            errors[r.email.lower()] = f"[{r.status}] {r.error or ''} ({r.elapsed_ms}ms)"
    return creds, wall, settings.max_concurrency, errors


# ── 第三方链路（复刻 main.ts reloginBatch）──────────
def run_thirdparty(rows, endpoint: str, api_key: str, pass_field: str = "mailbox") -> tuple[dict, float, dict]:
    # pass_field: mailbox=第2列邮箱密码（用户确认可登）；gpt=第3列 GPT 密码
    def pw(mb: str, gpt: str) -> str:
        return mb if pass_field == "mailbox" else gpt
    accounts = [{"email": e, "password": pw(mb, gpt)} for e, mb, gpt in rows]
    body = json.dumps({
        "accounts": accounts,
        "outputDelimiter": "----",
        "outputFields": ["email", "web.accessToken", "web.refreshCookie", "platform.apiKey"],
        "outputTemplate": "",
        "taskId": f"ab-compare-{uuid.uuid4()}",
    }).encode("utf-8")
    req = urllib.request.Request(
        endpoint,
        data=body,
        headers={"Content-Type": "application/json", "Authorization": f"Bearer {api_key}"},
        method="POST",
    )
    t0 = time.perf_counter()
    with urllib.request.urlopen(req, timeout=240) as resp:  # noqa: S310
        payload = json.loads(resp.read().decode("utf-8"))
    wall = time.perf_counter() - t0

    if payload.get("code") != 0:
        raise RuntimeError(f"第三方返回 code={payload.get('code')} msg={payload.get('msg')}")

    data = payload.get("data") or {}
    known = {e.lower() for e, _mb, _gpt in rows}
    creds = {}
    for line in str(data.get("output") or "").splitlines():
        if not line.strip():
            continue
        parts = line.split("----")
        email = (parts[0] if parts else "").strip().lower()
        access = parts[1] if len(parts) > 1 else ""
        refresh = parts[2] if len(parts) > 2 else ""
        api = parts[3] if len(parts) > 3 else ""
        if email in known and access:
            creds[email] = {"accessToken": access, "refreshCookie": refresh, "apiKey": api}
    billing = {
        "chargedCredits": data.get("chargedCredits"),
        "creditsBalance": data.get("creditsBalance"),
        "unitPrice": data.get("unitPrice"),
        "pendingCount": data.get("pendingCount"),
        "errorOutput": str(data.get("errorOutput") or "").strip(),
    }
    return creds, wall, billing


def _run(count: int, start: int, proxy: str, concurrency: int,
         tp_pass: str = "mailbox", tp_only: bool = False, local_only: bool = False) -> None:
    rows = _accounts()[start:start + count]
    if not rows:
        print("未找到测试账号 data/test_accounts.md")
        return
    emails = [e for e, _m, _g in rows]
    print(f"A/B 对比：{len(rows)} 个账号（{start}..{start + len(rows) - 1}）  proxy={proxy}\n")

    env = _load_env()
    endpoint = env.get("GPT_RELOGIN_ENDPOINT", "")
    api_key = env.get("GPT_RELOGIN_API_KEY", "")

    # 1) 第三方（付费）——先跑，避免本地新建会话干扰
    tp_creds, tp_wall, billing = {}, 0.0, {}
    if local_only:
        print("── 第三方聚合链路（local-only 模式，已跳过）──")
    else:
        print(f"── 第三方聚合链路（付费，password=第{'2列邮箱密码' if tp_pass == 'mailbox' else '3列GPT密码'}）──")
        if not endpoint or not api_key:
            print("  跳过：未在 .env 找到 GPT_RELOGIN_ENDPOINT / GPT_RELOGIN_API_KEY")
        else:
            try:
                tp_creds, tp_wall, billing = run_thirdparty(rows, endpoint, api_key, tp_pass)
                print(f"  成功 {len(tp_creds)}/{len(rows)}   墙钟 {tp_wall:.2f}s")
                print(f"  计费：chargedCredits={billing.get('chargedCredits')} "
                      f"balance={billing.get('creditsBalance')} unitPrice={billing.get('unitPrice')} "
                      f"pending={billing.get('pendingCount')}")
                if billing.get("errorOutput"):
                    print(f"  errorOutput: {billing['errorOutput'][:300]}")
            except Exception as exc:  # noqa: BLE001
                print(f"  第三方调用失败：{exc}")

    if tp_only:
        print("\n(tp-only 模式，跳过本地链路)")
        return

    # 2) 本地协议（免费）
    print("\n── 本地协议链路（免费）──")
    os.environ.setdefault("OTP_PROXY", proxy)
    os.environ.setdefault("OTP_WAIT_TIMEOUT", "90")
    local_creds, local_wall, max_conc, local_errors = run_local(rows, proxy, concurrency)
    print(f"  成功 {len(local_creds)}/{len(rows)}   墙钟 {local_wall:.2f}s   (concurrency={concurrency}, 服务上限={max_conc})")
    if local_creds:
        times = [c["elapsed_ms"] for c in local_creds.values()]
        print(f"  单账号 min/avg/max = {min(times)}/{sum(times) // len(times)}/{max(times)} ms")
    for em, er in local_errors.items():
        print(f"  失败 {em}: {er}")

    # 3) 逐账号对比 + 一致性
    print("\n── 逐账号结果 ──")
    print(f"  {'email':<34}{'第三方':<10}{'本地':<10}{'一致性(account_id/plan)'}")
    consistent = both = 0
    for email in emails:
        e = email.lower()
        tp = tp_creds.get(e)
        lo = local_creds.get(e)
        tp_mark = "✅" if tp else "❌"
        lo_mark = "✅" if lo else "❌"
        note = ""
        if tp and lo:
            both += 1
            tp_id, tp_plan, _ = _identity(tp["accessToken"])
            lo_id, lo_plan, _ = _identity(lo["accessToken"])
            same = (tp_id == lo_id and tp_id != "")
            if same:
                consistent += 1
            note = f"{'一致' if same else '不一致'}  id={lo_id[:8] or '?'} plan={lo_plan}"
            if tp_plan != lo_plan:
                note += f" (第三方plan={tp_plan})"
        print(f"  {email[:32]:<34}{tp_mark:<10}{lo_mark:<10}{note}")

    # 4) 汇总
    print("\n=== 汇总 ===")
    print(f"第三方：{len(tp_creds)}/{len(rows)} 成功，墙钟 {tp_wall:.2f}s")
    print(f"本地  ：{len(local_creds)}/{len(rows)} 成功，墙钟 {local_wall:.2f}s")
    if both:
        print(f"一致性：两边都成功 {both} 个，其中 account_id 一致 {consistent}/{both}"
              f"（{'完全一致 ✅' if consistent == both else '存在差异 ⚠️'}）")
    if tp_wall and local_wall:
        faster = "本地" if local_wall < tp_wall else "第三方"
        ratio = max(tp_wall, local_wall) / max(0.01, min(tp_wall, local_wall))
        print(f"速度  ：{faster} 更快，约 {ratio:.2f}×")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--count", type=int, default=10)
    parser.add_argument("--start", type=int, default=0)
    parser.add_argument("--proxy", default="http://127.0.0.1:7890")
    parser.add_argument("--concurrency", type=int, default=10)
    parser.add_argument("--tp-pass", choices=["mailbox", "gpt"], default="mailbox",
                        help="第三方 password 列用哪个密码：mailbox=第2列，gpt=第3列")
    parser.add_argument("--tp-only", action="store_true", help="只跑第三方（验证格式用，不跑本地）")
    parser.add_argument("--local-only", action="store_true", help="只跑本地（不调第三方、不花钱）")
    args = parser.parse_args()

    log_path = pathlib.Path(tempfile.gettempdir()) / "ab_compare.log"
    with open(log_path, "w", encoding="utf-8") as f, contextlib.redirect_stdout(f), contextlib.redirect_stderr(f):
        try:
            _run(args.count, args.start, args.proxy, args.concurrency,
                 args.tp_pass, args.tp_only, args.local_only)
        except Exception:  # noqa: BLE001
            import traceback
            traceback.print_exc()
    print(f"LOG_WRITTEN: {log_path}")


if __name__ == "__main__":
    main()
