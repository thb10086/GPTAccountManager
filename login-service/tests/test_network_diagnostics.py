import json

from curl_cffi import CurlError
from fastapi.testclient import TestClient

import app as app_module
from src import network_diagnostics as diagnostics
from src.openai_auth.auth_client import AuthNetworkError
from src.openai_auth.constants import AUTH_PROVIDER, CSRF_URL, LOGIN_PAGE_URL, PROVIDERS_URL


class Response:
    def __init__(self, status, payload=None):
        self.status_code = status
        self.payload = payload

    def json(self):
        if self.payload is None:
            raise ValueError("not JSON")
        return self.payload


def install_client(monkeypatch, responses):
    calls = []

    class Client:
        def __init__(self, proxy, timeout):
            self.proxy = proxy
            assert timeout == 10

        def __enter__(self):
            return self

        def __exit__(self, *_):
            pass

        def get(self, url, **kwargs):
            calls.append((self.proxy, url, kwargs))
            response = responses[url]
            if isinstance(response, Exception):
                raise response
            return response

    monkeypatch.setattr(diagnostics, "AuthHttpClient", Client)
    return calls


def valid_responses():
    return {
        PROVIDERS_URL: Response(200, {AUTH_PROVIDER: {"id": AUTH_PROVIDER}}),
        CSRF_URL: Response(200, {"csrfToken": "private-csrf-value"}),
        LOGIN_PAGE_URL: Response(200),
    }


def test_probe_checks_both_domains_with_login_transport_and_no_secrets(monkeypatch):
    calls = install_client(monkeypatch, valid_responses())
    proxy = "socks5://private-user:private-password@proxy.example:1080"
    result = diagnostics.check_login_network(proxy)
    assert len(result["checks"]) == 3
    assert all(check["ok"] for check in result["checks"])
    assert {url for _, url, _ in calls} == {PROVIDERS_URL, CSRF_URL, LOGIN_PAGE_URL}
    assert all(p == proxy and not kwargs["allow_redirects"] for p, _, kwargs in calls)
    serialized = json.dumps(result)
    assert all(secret not in serialized for secret in ("private-user", "private-password", "private-csrf-value"))


def test_chatgpt_success_cannot_hide_auth_domain_rejection(monkeypatch):
    responses = valid_responses()
    responses[LOGIN_PAGE_URL] = Response(403)
    install_client(monkeypatch, responses)
    checks = diagnostics.check_login_network(None)["checks"]
    assert [check["ok"] for check in checks] == [True, True, False]
    assert checks[2]["status"] == 403
    assert "TLS 已连通" in checks[2]["detail"]


def test_http_200_interception_page_is_not_reported_as_healthy(monkeypatch):
    responses = valid_responses()
    responses[CSRF_URL] = Response(200)
    install_client(monkeypatch, responses)
    check = diagnostics.check_login_network(None)["checks"][1]
    assert not check["ok"]
    assert "响应格式不正确" in check["detail"]


def test_tls_failure_retains_target_and_curl_code(monkeypatch):
    responses = valid_responses()
    responses[PROVIDERS_URL] = AuthNetworkError(CurlError("sensitive", 35), "GET", PROVIDERS_URL, None)
    install_client(monkeypatch, responses)
    check = diagnostics.check_login_network(None)["checks"][0]
    assert not check["ok"]
    assert "curl 35" in check["detail"]
    assert "chatgpt.com" in check["detail"]
    assert "sensitive" not in check["detail"]


def test_diagnostics_api_is_authenticated_and_passes_selected_proxy(monkeypatch):
    calls = []
    monkeypatch.setattr(app_module, "_service_token", "local-service-test-token")
    monkeypatch.setattr(app_module, "check_login_network", lambda proxy: calls.append(proxy) or {"checks": []})
    client = TestClient(app_module.app)
    assert client.post("/diagnostics/network", json={}).status_code == 401
    assert not calls
    response = client.post(
        "/diagnostics/network",
        headers={"Authorization": "Bearer local-service-test-token"},
        json={"proxy": "socks5://proxy.example:1080"},
    )
    assert response.status_code == 200
    assert calls == ["socks5://proxy.example:1080"]
    assert response.json() == {"checks": []}
