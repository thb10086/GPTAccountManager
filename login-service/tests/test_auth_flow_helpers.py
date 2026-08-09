"""Auth0 流程中确定性辅助逻辑的单元测试（无网络）。"""
import base64
import json

from src.openai_auth.auth0_flow import Auth0LoginFlow
from src.openai_auth.auth_client import parse_jwt_payload


def _make_jwt(payload: dict) -> str:
    def b64(data: dict) -> str:
        raw = json.dumps(data).encode("utf-8")
        return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")

    return f"{b64({'alg': 'HS256', 'typ': 'JWT'})}.{b64(payload)}.signature"


class TestExtractState:
    def test_extract_state(self):
        url = "https://auth.openai.com/u/login/identifier?state=abc123XYZ"
        assert Auth0LoginFlow._extract_state(url) == "abc123XYZ"

    def test_extract_state_with_other_params(self):
        url = "https://auth.openai.com/authorize?client_id=x&state=s-9_8&scope=openid"
        assert Auth0LoginFlow._extract_state(url) == "s-9_8"

    def test_no_state_returns_empty(self):
        assert Auth0LoginFlow._extract_state("https://auth.openai.com/u/login") == ""


class TestCaptchaDetection:
    def test_detects_arkose(self):
        assert Auth0LoginFlow._looks_like_captcha("Please complete the arkose challenge") is True

    def test_detects_funcaptcha(self):
        assert Auth0LoginFlow._looks_like_captcha("FUNCAPTCHA required") is True

    def test_normal_body(self):
        assert Auth0LoginFlow._looks_like_captcha("Welcome back, please sign in") is False


class TestParseJwtPayload:
    def test_parses_payload(self):
        token = _make_jwt({"sub": "u-1", "https://api.openai.com/auth": {"chatgpt_account_id": "acc-9"}})
        payload = parse_jwt_payload(token)
        assert payload["sub"] == "u-1"
        assert payload["https://api.openai.com/auth"]["chatgpt_account_id"] == "acc-9"

    def test_invalid_token(self):
        assert parse_jwt_payload("not-a-jwt") == {}
        assert parse_jwt_payload("a.b") == {}
        assert parse_jwt_payload("") == {}
