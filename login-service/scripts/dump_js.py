"""下载 auth.openai.com/log-in 的全部 JS bundle 到 data/js/，供本地离线检索。

    python scripts/dump_js.py --proxy http://127.0.0.1:7890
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
_JS_DIR = _ROOT / "data" / "js"


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--proxy", default="http://127.0.0.1:7890")
    args = parser.parse_args()

    client = AuthHttpClient(proxy=args.proxy, timeout=30)
    client.get(PROVIDERS_URL, headers={"Accept": "application/json"})
    csrf = client.get(CSRF_URL, headers={"Accept": "application/json"}).json().get("csrfToken", "")
    signin = client.post(
        SIGNIN_URL,
        data={"callbackUrl": "/", "csrfToken": csrf, "json": "true"},
        headers={"Accept": "application/json", "Content-Type": "application/x-www-form-urlencoded"},
        allow_redirects=False,
    )
    authorize_url = signin.json().get("url", "")
    page = client.get(authorize_url, allow_redirects=True)
    html = page.text or ""

    js_urls = sorted({urljoin(str(page.url), s) for s in _SCRIPT_SRC_RE.findall(html)})
    _JS_DIR.mkdir(parents=True, exist_ok=True)
    print(f"下载 {len(js_urls)} 个 JS 到 {_JS_DIR} ...")
    for url in js_urls:
        name = url.rsplit("/", 1)[-1].split("?")[0]
        try:
            js = client.get(url).text or ""
            (_JS_DIR / name).write_text(js, encoding="utf-8")
            print(f"  {name}  ({len(js)} 字节)")
        except Exception as exc:  # noqa: BLE001
            print(f"  [!] {name} 失败: {exc}")
    client.close()
    print("完成。可用 grep_search / Select-String 离线检索 data/js/。")


if __name__ == "__main__":
    main()
