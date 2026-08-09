"""邮箱提供商注册表解析测试。"""
import pytest

from src.email_otp.providers import (
    DEFAULT_IMAP_PORT,
    EmailProvider,
    ProviderConfig,
    register_provider,
    resolve_provider,
)


class TestResolveProvider:
    def test_mail_com(self):
        cfg = resolve_provider("alice@mail.com")
        assert cfg.provider == EmailProvider.MAIL_COM
        assert cfg.imap_host == "imap.mail.com"
        assert cfg.imap_port == DEFAULT_IMAP_PORT
        assert cfg.use_ssl is True

    def test_mail_com_alias_domain(self):
        cfg = resolve_provider("bob@usa.com")
        assert cfg.provider == EmailProvider.MAIL_COM
        assert cfg.imap_host == "imap.mail.com"

    def test_outlook(self):
        assert resolve_provider("x@outlook.com").imap_host == "outlook.office365.com"
        assert resolve_provider("x@hotmail.com").provider == EmailProvider.OUTLOOK

    def test_gmail(self):
        cfg = resolve_provider("x@gmail.com")
        assert cfg.provider == EmailProvider.GMAIL
        assert cfg.imap_host == "imap.gmail.com"

    def test_unknown_domain_auto_detect(self):
        cfg = resolve_provider("x@example.org")
        assert cfg.provider == EmailProvider.AUTO
        assert cfg.imap_host == "imap.example.org"

    def test_custom_override(self):
        cfg = resolve_provider("x@corp.io", imap_host="mail.corp.io", imap_port=1993, use_ssl=False)
        assert cfg.provider == EmailProvider.CUSTOM
        assert cfg.imap_host == "mail.corp.io"
        assert cfg.imap_port == 1993
        assert cfg.use_ssl is False

    def test_case_insensitive_domain(self):
        assert resolve_provider("X@MAIL.COM").imap_host == "imap.mail.com"

    def test_invalid_email_raises(self):
        with pytest.raises(ValueError):
            resolve_provider("not-an-email")


class TestRegisterProvider:
    def test_register_then_resolve(self):
        register_provider(
            ["mycompany.test"],
            ProviderConfig(provider=EmailProvider.CUSTOM, imap_host="imap.mycompany.test"),
        )
        cfg = resolve_provider("user@mycompany.test")
        assert cfg.imap_host == "imap.mycompany.test"
        assert cfg.provider == EmailProvider.CUSTOM
