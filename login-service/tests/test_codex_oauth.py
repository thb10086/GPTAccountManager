import threading
import time

from src.openai_auth.auth0_flow import Auth0LoginFlow


class Response:
    def __init__(self, status_code=200, data=None, url="", headers=None, text=""):
        self.status_code = status_code
        self._data = data or {}
        self.url = url
        self.headers = headers or {}
        self.text = text

    def json(self):
        return self._data


class Client:
    def __init__(self):
        self.calls = []

    def get(self, url, **_kwargs):
        self.calls.append(("GET", url))
        return Response(302, headers={"location": "http://localhost:1455/auth/callback?code=auth-code&state=returned"})

    def post(self, url, data=None, **_kwargs):
        self.calls.append(("POST", url, data))
        return Response(200, {
            "access_token": "oauth-access",
            "refresh_token": "rt.rotating",
            "id_token": "signed.id.token",
            "expires_in": 3600,
        })

    def get_cookie(self, _name):
        return ""


def test_codex_oauth_exchanges_authorization_code(monkeypatch):
    client = Client()
    flow = Auth0LoginFlow(client, "u@mail.com", "pw", include_oauth=True)
    # Deterministic state makes the callback assertion explicit.
    monkeypatch.setattr("src.openai_auth.auth0_flow.generate_state", lambda _size: "returned")

    tokens, error = flow._get_codex_oauth_tokens()

    assert error == ""
    assert tokens["refresh_token"] == "rt.rotating"
    exchange = next(call for call in client.calls if call[0] == "POST")
    assert exchange[2]["grant_type"] == "authorization_code"
    assert exchange[2]["code_verifier"]


def test_codex_oauth_does_not_fabricate_tokens_on_missing_callback():
    class NoCallbackClient(Client):
        def get(self, url, **_kwargs):
            return Response(200, url="https://auth.openai.com/add-phone")

    flow = Auth0LoginFlow(NoCallbackClient(), "u@mail.com", "pw", include_oauth=True)
    tokens, error = flow._get_codex_oauth_tokens()

    assert tokens == {}
    assert "绑定手机号" in error
    assert "邮箱验证码不能替代手机号验证" in error


def test_codex_oauth_rejects_token_response_without_id_token(monkeypatch):
    class MissingIdTokenClient(Client):
        def post(self, url, data=None, **_kwargs):
            return Response(200, {
                "access_token": "oauth-access",
                "refresh_token": "rt.rotating",
                "expires_in": 3600,
            })

    flow = Auth0LoginFlow(MissingIdTokenClient(), "u@mail.com", "pw", include_oauth=True)
    monkeypatch.setattr("src.openai_auth.auth0_flow.generate_state", lambda _size: "returned")

    tokens, error = flow._get_codex_oauth_tokens()

    assert tokens == {}
    assert "ID Token" in error


def test_choose_account_form_is_submitted_before_callback():
    class ChooseAccountClient(Client):
        def get(self, url, **_kwargs):
            self.calls.append(("GET", url))
            if "/oauth/authorize" in url:
                return Response(302, headers={"location": "/choose-an-account"})
            if "/choose-an-account" in url:
                return Response(200, text='<form action="/choose-an-account"><input name="intent" value="select"><button name="session_id" value="session-1">Account</button></form>')
            return Response(200)

        def post(self, url, data=None, **_kwargs):
            self.calls.append(("POST", url, data))
            if "/choose-an-account" in url:
                return Response(302, headers={"location": "http://localhost:1455/auth/callback?code=chosen&state=state-1"})
            return Response(200, {"access_token": "at", "refresh_token": "rt", "id_token": "id"})

    client = ChooseAccountClient()
    flow = Auth0LoginFlow(client, "u@mail.com", "pw", include_oauth=True)
    callback, _ = flow._follow_codex_authorize("https://auth.openai.com/oauth/authorize?state=state-1")

    assert "code=chosen" in callback
    selection = next(call for call in client.calls if call[0] == "POST")
    assert selection[2] == {"intent": "select", "session_id": "session-1"}


def test_codex_oauth_gate_bounds_optional_enrichment():
    """OAuth enrichment must not fan out one authorize flow per login worker."""
    gate = threading.Semaphore(2)
    flow = Auth0LoginFlow(Client(), "u@mail.com", "pw", oauth_gate=gate)
    active = 0
    peak = 0
    lock = threading.Lock()
    start = threading.Barrier(3)

    def worker() -> None:
        nonlocal active, peak
        start.wait()
        with flow._oauth_slot():  # private helper is the contract under test
            with lock:
                active += 1
                peak = max(peak, active)
            time.sleep(0.02)
            with lock:
                active -= 1

    threads = [threading.Thread(target=worker) for _ in range(3)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=1)

    assert all(not thread.is_alive() for thread in threads)
    assert peak == 2
