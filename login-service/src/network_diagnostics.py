"""Credential-free probes using the same transport as the login flow."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import time
from typing import Optional

from pydantic import BaseModel

from .openai_auth.auth_client import AuthHttpClient, AuthNetworkError
from .openai_auth.constants import AUTH_PROVIDER, CSRF_URL, LOGIN_PAGE_URL, PROVIDERS_URL
from .proxy import describe_proxy_route


class NetworkDiagnosticRequest(BaseModel):
    proxy: Optional[str] = None


# Fixed, read-only endpoints. Never follow an authorize URL or send an OTP.
TARGETS = (
    ("login-providers", "登录前置接口", PROVIDERS_URL),
    ("login-csrf", "登录会话初始化", CSRF_URL),
    ("openai-auth", "OpenAI 登录页面", LOGIN_PAGE_URL),
)


def _probe(target: tuple[str, str, str], proxy: Optional[str]) -> dict:
    check_id, name, url = target
    started = time.monotonic()
    check = {"id": check_id, "name": name, "ok": False}
    route = describe_proxy_route(proxy)
    try:
        with AuthHttpClient(proxy=proxy, timeout=10) as client:
            response = client.get(
                url,
                headers={"Accept": "application/json"} if check_id != "openai-auth" else None,
                allow_redirects=False,
            )
        check["status"] = response.status_code
        if 200 <= response.status_code < 400:
            if check_id != "openai-auth":
                try:
                    payload = response.json()
                    valid = isinstance(payload, dict) and (
                        isinstance(payload.get(AUTH_PROVIDER), dict) if check_id == "login-providers"
                        else isinstance(payload.get("csrfToken"), str) and bool(payload["csrfToken"])
                    )
                except (ValueError, TypeError):
                    valid = False
                if not valid:
                    check["detail"] = f"登录引擎收到的响应格式不正确，可能是代理返回了中间页；{route}"
                    return check
            check["ok"] = True
            check["detail"] = f"登录引擎探测可达；{route}。此检查不验证账户密码或完整登录"
        elif response.status_code == 403:
            check["detail"] = f"TLS 已连通，但匿名探测收到 HTTP 403；可能需要浏览器验证或当前出口被拒绝，请切换节点后复测；{route}"
        elif response.status_code == 407:
            check["detail"] = f"代理认证失败（HTTP 407），请检查代理用户名和密码；{route}"
        else:
            check["detail"] = f"登录引擎收到 HTTP {response.status_code}；{route}"
    except AuthNetworkError as exc:
        check["detail"] = str(exc)
    except Exception:  # Never return exception strings that may contain credentials.
        check["detail"] = f"登录引擎网络探测失败，请检查服务日志和代理配置；{route}"
    finally:
        check["latencyMs"] = int((time.monotonic() - started) * 1000)
    return check


def check_login_network(proxy: Optional[str]) -> dict:
    with ThreadPoolExecutor(max_workers=len(TARGETS), thread_name_prefix="network-probe") as pool:
        checks = list(pool.map(lambda target: _probe(target, proxy), TARGETS))
    return {"checks": checks}
