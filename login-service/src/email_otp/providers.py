"""邮箱提供商注册表（可插拔）。

- 以域名映射到 IMAP 配置；mail.com 为首要支持目标。
- 未知域名回退到自动探测 imap.<domain>:993 (SSL)。
- 通过 register_provider 在运行时扩展新的提供商/域名。
"""
from __future__ import annotations

from dataclasses import dataclass, field
from enum import Enum
from typing import Iterable


DEFAULT_IMAP_PORT = 993


class EmailProvider(str, Enum):
    """已知邮箱提供商标识（避免散落的魔法字符串）。"""

    MAIL_COM = "mail.com"
    OUTLOOK = "outlook"
    GMAIL = "gmail"
    YAHOO = "yahoo"
    GMX = "gmx"
    CUSTOM = "custom"
    AUTO = "auto"


@dataclass(frozen=True)
class ProviderConfig:
    """单个提供商的接入配置。"""

    provider: EmailProvider
    imap_host: str
    imap_port: int = DEFAULT_IMAP_PORT
    use_ssl: bool = True
    # 该提供商验证码/安全邮件的常见发件人域名（用于精准过滤，可选）
    sender_hints: tuple[str, ...] = field(default_factory=tuple)
    # 为 True 时走该提供商的移动/HTTP API（绕开 IMAP 开关），如 mail.com
    use_mobile_api: bool = False


# mail.com 及其旗下大量马甲域名：默认走移动端 API（IMAP 常年关闭）
_MAIL_COM_CONFIG = ProviderConfig(
    provider=EmailProvider.MAIL_COM,
    imap_host="imap.mail.com",
    use_mobile_api=True,
)

# mail.com（1&1）体系常见免费域名，全部走 imap.mail.com
_MAIL_COM_DOMAINS: tuple[str, ...] = (
    "mail.com",
    "email.com",
    "usa.com",
    "myself.com",
    "consultant.com",
    "dr.com",
    "engineer.com",
    "iname.com",
    "post.com",
    "techie.com",
    "cheerful.com",
    "europe.com",
    "writeme.com",
    "accountant.com",
    "programmer.net",
)

_OUTLOOK_CONFIG = ProviderConfig(
    provider=EmailProvider.OUTLOOK,
    imap_host="outlook.office365.com",
)
_OUTLOOK_DOMAINS: tuple[str, ...] = (
    "outlook.com",
    "hotmail.com",
    "live.com",
    "msn.com",
    "hotmail.co.uk",
    "hotmail.fr",
    "hotmail.de",
    "hotmail.es",
    "hotmail.it",
    "hotmail.jp",
    "outlook.co.uk",
    "outlook.jp",
    "outlook.de",
    "outlook.fr",
    "outlook.es",
    "outlook.cn",
    "outlook.sa",
    "outlook.kr",
    "live.cn",
    "live.co.uk",
    "live.fr",
    "live.de",
)

_GMAIL_CONFIG = ProviderConfig(
    provider=EmailProvider.GMAIL,
    imap_host="imap.gmail.com",
)
_GMAIL_DOMAINS: tuple[str, ...] = ("gmail.com", "googlemail.com")

_YAHOO_CONFIG = ProviderConfig(
    provider=EmailProvider.YAHOO,
    imap_host="imap.mail.yahoo.com",
)
_YAHOO_DOMAINS: tuple[str, ...] = ("yahoo.com", "yahoo.co.uk", "ymail.com", "rocketmail.com")

_GMX_CONFIG = ProviderConfig(
    provider=EmailProvider.GMX,
    imap_host="imap.gmx.com",
    use_mobile_api=True,
)
_GMX_DOMAINS: tuple[str, ...] = ("gmx.com", "gmx.net", "gmx.de", "gmx.us")


# 域名 -> 配置 的全局注册表
_DOMAIN_REGISTRY: dict[str, ProviderConfig] = {}


def _seed_registry() -> None:
    for domains, config in (
        (_MAIL_COM_DOMAINS, _MAIL_COM_CONFIG),
        (_OUTLOOK_DOMAINS, _OUTLOOK_CONFIG),
        (_GMAIL_DOMAINS, _GMAIL_CONFIG),
        (_YAHOO_DOMAINS, _YAHOO_CONFIG),
        (_GMX_DOMAINS, _GMX_CONFIG),
    ):
        for domain in domains:
            _DOMAIN_REGISTRY[domain.lower()] = config


_seed_registry()


def register_provider(domains: Iterable[str], config: ProviderConfig) -> None:
    """注册/覆盖自定义提供商域名映射（运行时可扩展）。"""
    for domain in domains:
        _DOMAIN_REGISTRY[domain.strip().lower()] = config


def _domain_of(email: str) -> str:
    if "@" not in email:
        raise ValueError(f"非法邮箱地址：{email!r}")
    return email.rsplit("@", 1)[1].strip().lower()


def resolve_provider(
    email: str,
    *,
    imap_host: str | None = None,
    imap_port: int | None = None,
    use_ssl: bool | None = None,
) -> ProviderConfig:
    """根据邮箱地址解析 IMAP 配置。

    优先级：
    1. 显式传入 imap_host（自定义覆盖）
    2. 注册表命中已知提供商
    3. 自动探测 imap.<domain>:993 (SSL)
    """
    domain = _domain_of(email)

    if imap_host:
        return ProviderConfig(
            provider=EmailProvider.CUSTOM,
            imap_host=imap_host,
            imap_port=imap_port or DEFAULT_IMAP_PORT,
            use_ssl=True if use_ssl is None else use_ssl,
        )

    known = _DOMAIN_REGISTRY.get(domain)
    if known is not None:
        if imap_port is not None or use_ssl is not None:
            return ProviderConfig(
                provider=known.provider,
                imap_host=known.imap_host,
                imap_port=imap_port or known.imap_port,
                use_ssl=known.use_ssl if use_ssl is None else use_ssl,
                sender_hints=known.sender_hints,
            )
        return known

    # 回退：自动探测常见 IMAP 主机名
    return ProviderConfig(
        provider=EmailProvider.AUTO,
        imap_host=f"imap.{domain}",
        imap_port=imap_port or DEFAULT_IMAP_PORT,
        use_ssl=True if use_ssl is None else use_ssl,
    )
