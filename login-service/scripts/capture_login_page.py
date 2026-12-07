"""抓取 auth.openai.com/log-in 页面及其 JS bundle，检索真实登录提交端点。

用于发现新版 accounts 登录流程的 API 路径（identifier/password/credential 等）。
    python scripts/capture_login_page.py --proxy http://127.0.0.1:7890
"""
from __future__ import annotations

import argparse
import pathlib
import re
import sys
from urllib.parse import urljoin

_ROOT = pathlib.Path(__file__).resolve().parents[1]
if str(_ROOT) not in sys.path:
    sys.path.insert(0, str(_ROOT))

from src.openai_auth.auth_client import AuthHttpClient  # noqa: E402
from src.openai_auth.constants import CSRF_URL, PROVIDERS_URL, SIGNIN_URL  # noqa: E402

_SCRIPT_SRC_RE = re.compile(r'(?:src|href)="([^"]+\.js[^"]*)"', re.IGNORECASE)
_ENDPOINT_RES = [
    re.compile(r'["\'`](/api/accounts/[A-Za-z0-9/_\-{}$:]+)'),
    re.compile(r'["\'`](/[A-Za-z0-9/_\-{}$:]*(?:identifier|password|credential|login|authorize|otp|mfa|verify|challenge)[A-Za-z0-9/_\-{}$:]*)'),
]
_DATA_DIR = _ROOT / "data"


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--proxy", default="http://127.0.0.1:7890")
    parser.add_argument("--max-js", type=int, default=25)
    args = parser.parse_args()

    client = AuthHttpClient(proxy=args.proxy, timeout=30)

    # 走到 authorize URL
    client.get(PROVIDERS_URL, headers={"Accept": "application/json"})
    csrf = client.get(CSRF_URL, headers={"Accept": "application/json"}).json().get("csrfToken", "")
    signin = client.post(
        SIGNIN_URL,
        data={"callbackUrl": "/", "csrfToken": csrf, "json": "true"},
        headers={"Accept": "application/json", "Content-Type": "application/x-www-form-urlencoded"},
        allow_redirects=False,
    )
    authorize_url = signin.json().get("url", "")
    print(f"authorize_url: {authorize_url[:100]}...")
    if not authorize_url:
        print("[!] 未取得 authorize_url")
        return

    # 跟随到 /log-in
    page = client.get(authorize_url, allow_redirects=True)
    print(f"landed: {page.url}  status={page.status_code}")
    html = page.text or ""
    _DATA_DIR.mkdir(parents=True, exist_ok=True)
    (_DATA_DIR / "log-in.html").write_text(html, encoding="utf-8")
    print(f"已保存 HTML: data/log-in.html ({len(html)} 字节)")

    # 收集 script 源
    scripts = _SCRIPT_SRC_RE.findall(html)
    base = str(page.url)
    js_urls = [urljoin(base, s) for s in scripts if s.endswith(".js") or "/_next/" in s or "assets" in s]
    print(f"发现 {len(js_urls)} 个脚本，抓取前 {min(args.max_js, len(js_urls))} 个检索端点...")

    endpoints: set[str] = set()
    contexts: list[str] = []
    _scan(html, endpoints)  # 先扫 HTML 内联
    for url in js_urls[: args.max_js]:
        try:
            js = client.get(url).text or ""
            _scan(js, endpoints)
            _collect_context(js, contexts, url.rsplit("/", 1)[-1])
        except Exception as exc:  # noqa: BLE001
            print(f"  [!] 抓取失败 {url[:60]}: {exc}")

    print("\n=== 命中的候选端点 ===")
    for ep in sorted(endpoints):
        print(f"  {ep}")

    print("\n=== api/accounts 上下文（看端点如何拼接）===")
    for ctx in contexts[:40]:
        print(f"  {ctx}")

    client.close()


_CONTEXT_RE = re.compile(r".{0,45}(?:api/accounts|/authorize|/login|/password|/identifier|/credential).{0,55}")


def _scan(text: str, out: set[str]) -> None:
    for rx in _ENDPOINT_RES:
        for m in rx.findall(text):
            if 3 < len(m) < 80:
                out.add(m)


def _collect_context(text: str, out: list[str], fname: str) -> None:
    seen: set[str] = set()
    for m in _CONTEXT_RE.findall(text):
        snippet = m.strip()
        if "api/accounts" in snippet and snippet not in seen:
            seen.add(snippet)
            out.append(f"[{fname}] ...{snippet}...")


if __name__ == "__main__":
    main()
