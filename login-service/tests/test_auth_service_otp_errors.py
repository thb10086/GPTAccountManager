"""OpenAI 登录编排必须保留邮箱取码服务返回的具体失败原因。"""

import pytest

from src.email_otp import OtpResult
from src.openai_auth.auth0_flow import FlowError
from src.openai_auth.models import LoginRequest, LoginStatus
from src.openai_auth.service import OpenAiAuthService


class _FailingOtpService:
    def __init__(self, error: str):
        self.error = error

    def wait_for_code_blocking(self, request, trigger=None, should_cancel=None):
        return OtpResult(
            email=request.account.email,
            success=False,
            error=self.error,
        )


def _provider_for(error: str):
    service = OpenAiAuthService(otp_service=_FailingOtpService(error))
    return service._make_otp_provider(
        LoginRequest(
            email="u@mail.com",
            password="openai-password",
            email_password="mailbox-password",
        )
    )


def test_otp_provider_preserves_mailbox_failure():
    provider = _provider_for("mail.com 登录失败（邮箱密码错误或账号异常）")
    assert provider is not None

    with pytest.raises(FlowError) as caught:
        provider(lambda: None)

    assert caught.value.status == LoginStatus.OTP_FAILED
    assert caught.value.message == "mail.com 登录失败（邮箱密码错误或账号异常）"


def test_otp_provider_maps_cancellation():
    provider = _provider_for("任务已取消")
    assert provider is not None

    with pytest.raises(FlowError) as caught:
        provider(lambda: None)

    assert caught.value.status == LoginStatus.CANCELED
    assert caught.value.message == "任务已取消"


def test_otp_provider_does_not_mislabel_openai_network_failure_as_otp_failure():
    provider = _provider_for(
        "等待 OTP 异常：连接 OpenAI 失败（请检查网络或代理配置）：curl (35) TLS connect error"
    )
    assert provider is not None

    with pytest.raises(FlowError) as caught:
        provider(lambda: None)

    assert caught.value.status == LoginStatus.ERROR
    assert "连接 OpenAI 失败" in caught.value.message


def test_otp_provider_preserves_cloudflare_status_from_openai_trigger():
    provider = _provider_for(
        "等待 OTP 异常：OpenAI 暂时要求浏览器验证：当前代理出口触发 Cloudflare 挑战"
    )
    assert provider is not None

    with pytest.raises(FlowError) as caught:
        provider(lambda: None)

    assert caught.value.status == LoginStatus.CLOUDFLARE_BLOCKED
    assert "Cloudflare" in caught.value.message
