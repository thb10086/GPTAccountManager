"""Auth0 流程中确定性辅助逻辑的单元测试（无网络）。"""
import base64
import json

import pytest

from src.openai_auth.auth0_flow import Auth0LoginFlow, FlowError
from src.openai_auth.auth_client import parse_jwt_payload
from src.openai_auth.models import LoginStatus


def _make_jwt(payload: dict) -> str:
    def b64(data: dict) -> str:
        raw = json.dumps(data).encode("utf-8")
        return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")

    return f"{b64({'alg': 'HS256', 'typ': 'JWT'})}.{b64(payload)}.signature"


class TestPageType:
    def test_extracts_page_type(self):
        data = {"continue_url": "x", "page": {"type": "email_otp_verification"}}
        assert Auth0LoginFlow._page_type(data) == "email_otp_verification"

    def test_missing_page_returns_none(self):
        assert Auth0LoginFlow._page_type({"continue_url": "x"}) is None
        assert Auth0LoginFlow._page_type({}) is None


class TestRaiseOnError:
    @staticmethod
    def _flow() -> Auth0LoginFlow:
        return Auth0LoginFlow(client=None, email="e@x.com", password="pw")

    def test_no_error_passes(self):
        # 无 error 字段不应抛异常
        self._flow()._raise_on_error({"continue_url": "x"}, LoginStatus.ERROR, "msg")

    def test_invalid_password(self):
        with pytest.raises(FlowError) as exc:
            self._flow()._raise_on_error(
                {"error": {"code": "invalid_username_or_password", "message": "Login failed"}},
                LoginStatus.OTP_FAILED,
                "默认",
            )
        assert exc.value.status == LoginStatus.INVALID_CREDENTIALS

    def test_rate_limited(self):
        with pytest.raises(FlowError) as exc:
            self._flow()._raise_on_error(
                {"error": {"code": "rate_limit_exceeded", "message": "Too many requests"}},
                LoginStatus.ERROR,
                "默认",
            )
        assert exc.value.status == LoginStatus.RATE_LIMITED

    def test_default_status(self):
        with pytest.raises(FlowError) as exc:
            self._flow()._raise_on_error(
                {"error": {"code": "something_else", "message": "boom"}},
                LoginStatus.OTP_FAILED,
                "默认",
            )
        assert exc.value.status == LoginStatus.OTP_FAILED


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
