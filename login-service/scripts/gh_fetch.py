"""经代理拉取 URL：列 GitHub 目录 / 下载文件到 data/ref/。

    python scripts/gh_fetch.py list  hiddenexee/Mail.com-Full-Api
    python scripts/gh_fetch.py list  hiddenexee/Mail.com-Full-Api  src
    python scripts/gh_fetch.py get   https://raw.githubusercontent.com/xxx/main/main.py  main.py
"""
from __future__ import annotations

import pathlib
import sys

from curl_cffi import requests as r

_PROXY = {"https": "http://127.0.0.1:7890", "http": "http://127.0.0.1:7890"}
_REF = pathlib.Path(__file__).resolve().parents[1] / "data" / "ref"


def _client_get(url: str):
    return r.get(url, proxies=_PROXY, impersonate="chrome124", timeout=40)


def cmd_list(repo: str, path: str = "") -> None:
    url = f"https://api.github.com/repos/{repo}/contents/{path}"
    data = _client_get(url).json()
    if not isinstance(data, list):
        print(f"[非列表响应] {data}")
        return
    for x in data:
        print(f"{x['type']:5} {x.get('size', 0):>8} {x['path']}")


def cmd_get(url: str, name: str) -> None:
    _REF.mkdir(parents=True, exist_ok=True)
    text = _client_get(url).text
    dest = _REF / name
    dest.write_text(text, encoding="utf-8")
    print(f"saved {dest} ({len(text)} bytes)")


def main() -> None:
    args = sys.argv[1:]
    if not args:
        print(__doc__)
        return
    if args[0] == "list":
        cmd_list(args[1], args[2] if len(args) > 2 else "")
    elif args[0] == "get":
        cmd_get(args[1], args[2])


if __name__ == "__main__":
    main()
