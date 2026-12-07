"""mail.com 客户端匹配 / 实时检测逻辑单测（不触网）。

锁定 2026-08 性能优化契约：
- 检测优先用实时收件箱 list_inbox（更快、无索引延迟），未命中再全文搜索（覆盖 SPAM）；
- list_inbox 偶发异常时回退搜索，不致命；
- _match 按发件人(从 from 或 subject) + 主题关键词大小写不敏感过滤。
"""
from src.email_otp.mailcom_client import MailComApiClient, MailComError


def _msg(mail_id: str, frm: str, subject: str) -> dict:
    return {
        "attribute": {"mailIdentifier": mail_id},
        "mailHeader": {"from": frm, "subject": subject},
    }


def _client() -> MailComApiClient:
    # __init__ 不触网，可直接实例化用于纯逻辑测试
    return MailComApiClient("user@mail.com", "pw")


_OTP = _msg("101", "noreply@tm.openai.com", "Your ChatGPT login code")
_OTHER = _msg("102", "noreply@tm.openai.com", "New sign-in to your OpenAI account")
_SPAM = _msg("103", "promo@shop.com", "Big sale")


def test_match_by_sender_and_subject():
    assert MailComApiClient._match(_OTP, "openai", "code") is True
    # 主题不含 code → 拒绝
    assert MailComApiClient._match(_OTHER, "openai", "code") is False
    # 发件人不含 openai → 拒绝
    assert MailComApiClient._match(_SPAM, "openai", "code") is False
    # 大小写不敏感
    assert MailComApiClient._match(_OTP, "OPENAI", "CODE") is True


def test_latest_msg_prefers_realtime_inbox():
    c = _client()
    c.list_inbox = lambda amount=20: [_OTHER, _OTP, _SPAM]  # type: ignore[assignment]
    c.search = lambda q, amount=20: (_ for _ in ()).throw(AssertionError("不应回退搜索"))  # type: ignore[assignment]
    assert c._latest_msg("openai", "code") is _OTP
    assert c.latest_uid("openai", "code") == "101"


def test_latest_msg_falls_back_to_search_when_inbox_misses():
    c = _client()
    c.list_inbox = lambda amount=20: [_OTHER, _SPAM]  # 收件箱无验证码  # type: ignore[assignment]
    c.search = lambda q, amount=20: [_OTP]  # SPAM 兜底命中（deep=True 默认）  # type: ignore[assignment]
    assert c._latest_msg("openai", "code") is _OTP


def test_latest_msg_shallow_skips_search():
    """轮询热路径 deep=False：收件箱未命中即返回 None，绝不打搜索（防负载放大）。"""
    c = _client()
    c.list_inbox = lambda amount=20: [_OTHER, _SPAM]  # type: ignore[assignment]
    c.search = lambda q, amount=20: (_ for _ in ()).throw(AssertionError("deep=False 不应打搜索"))  # type: ignore[assignment]
    assert c._latest_msg("openai", "code", deep=False) is None
    assert c.latest_uid("openai", "code", deep=False) is None


def test_latest_msg_falls_back_when_inbox_errors():
    c = _client()

    def _boom(amount=20):
        raise MailComError("inbox 500")

    c.list_inbox = _boom  # type: ignore[assignment]
    c.search = lambda q, amount=20: [_OTP]  # type: ignore[assignment]
    assert c._latest_msg("openai", "code") is _OTP


def test_latest_msg_none_when_no_match():
    c = _client()
    c.list_inbox = lambda amount=20: [_OTHER, _SPAM]  # type: ignore[assignment]
    c.search = lambda q, amount=20: [_OTHER, _SPAM]  # type: ignore[assignment]
    assert c._latest_msg("openai", "code") is None
    assert c.latest_uid("openai", "code") is None
