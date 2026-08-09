"""基于标准库 imaplib 的 IMAP 客户端（同步）。

由异步服务通过线程池并发调用，实现高并发取码。
仅依赖 Python 标准库，稳定可控、零额外依赖。
"""
from __future__ import annotations

import email as email_lib
import imaplib
import re
import time
from dataclasses import dataclass
from email.header import decode_header
from typing import Optional

from .providers import ProviderConfig

_INBOX = "INBOX"
_DEFAULT_RECENT_LIMIT = 10
_BODY_PREVIEW_LIMIT = 4000


@dataclass
class FetchedEmail:
    """从 IMAP 拉取到的单封邮件（已解码）。"""

    sender: str = ""
    subject: str = ""
    date: str = ""
    body: str = ""


class ImapError(Exception):
    """IMAP 相关错误（认证失败、连接失败等）。"""


class ImapEmailClient:
    """单账户 IMAP 会话。

    用法：
        with ImapEmailClient(email, password, config, timeout) as client:
            mail = client.fetch_latest()
    """

    def __init__(
        self,
        email_addr: str,
        password: str,
        config: ProviderConfig,
        timeout: int = 30,
    ) -> None:
        self.email_addr = email_addr
        self.password = password
        self.config = config
        self.timeout = timeout
        self._conn: Optional[imaplib.IMAP4] = None

    # ── 连接管理 ─────────────────────────────────────────────
    def connect(self) -> None:
        try:
            if self.config.use_ssl:
                conn: imaplib.IMAP4 = imaplib.IMAP4_SSL(
                    self.config.imap_host, self.config.imap_port, timeout=self.timeout
                )
            else:
                conn = imaplib.IMAP4(
                    self.config.imap_host, self.config.imap_port, timeout=self.timeout
                )
            self._conn = conn
        except Exception as exc:  # noqa: BLE001 - 归一化为 ImapError
            raise ImapError(f"IMAP 连接失败（{self.config.imap_host}:{self.config.imap_port}）：{exc}") from exc

        try:
            # mail.com 密码通常去除空格；一般邮箱直接登录
            self._conn.login(self.email_addr, self.password.replace(" ", ""))
        except imaplib.IMAP4.error as exc:
            self._safe_logout()
            raise ImapError(f"IMAP 认证失败：{exc}") from exc

    def disconnect(self) -> None:
        self._safe_logout()

    def _safe_logout(self) -> None:
        if self._conn is not None:
            try:
                self._conn.logout()
            except Exception:  # noqa: BLE001 - 关闭失败无需上报
                pass
            self._conn = None

    def __enter__(self) -> "ImapEmailClient":
        self.connect()
        return self

    def __exit__(self, *_exc: object) -> None:
        self.disconnect()

    # ── 邮件读取 ─────────────────────────────────────────────
    def count_messages(self) -> int:
        """INBOX 邮件总数（用于等待新邮件的基线）。"""
        conn = self._require_conn()
        conn.select(_INBOX)
        status, data = conn.search(None, "ALL")
        if status != "OK" or not data or not data[0]:
            return 0
        return len(data[0].split())

    def fetch_recent(self, limit: int = _DEFAULT_RECENT_LIMIT) -> list[FetchedEmail]:
        """获取最近 limit 封邮件，最新在前。"""
        conn = self._require_conn()
        conn.select(_INBOX)
        status, data = conn.search(None, "ALL")
        if status != "OK" or not data or not data[0]:
            return []

        mail_ids = data[0].split()
        recent = mail_ids[-limit:] if len(mail_ids) > limit else mail_ids
        recent = list(reversed(recent))  # 最新在前

        results: list[FetchedEmail] = []
        for mail_id in recent:
            fetched = self._fetch_one(mail_id)
            if fetched is not None:
                results.append(fetched)
        return results

    def fetch_latest(
        self,
        from_sender: Optional[str] = None,
        subject_contains: Optional[str] = None,
        limit: int = _DEFAULT_RECENT_LIMIT,
    ) -> Optional[FetchedEmail]:
        """返回最近一封（可选按发件人/主题过滤）匹配邮件。"""
        for mail in self.fetch_recent(limit):
            if self._matches(mail, from_sender, subject_contains):
                return mail
        return None

    def _fetch_one(self, mail_id: bytes) -> Optional[FetchedEmail]:
        conn = self._require_conn()
        status, msg_data = conn.fetch(mail_id, "(RFC822)")
        if status != "OK" or not msg_data or not msg_data[0]:
            return None
        raw = msg_data[0][1]
        if not isinstance(raw, (bytes, bytearray)):
            return None
        msg = email_lib.message_from_bytes(raw)
        return FetchedEmail(
            sender=self._decode_header(msg.get("From")),
            subject=self._decode_header(msg.get("Subject")),
            date=str(msg.get("Date") or ""),
            body=self._get_body(msg)[:_BODY_PREVIEW_LIMIT],
        )

    @staticmethod
    def _matches(
        mail: FetchedEmail,
        from_sender: Optional[str],
        subject_contains: Optional[str],
    ) -> bool:
        if from_sender and from_sender.lower() not in mail.sender.lower():
            return False
        if subject_contains and subject_contains.lower() not in mail.subject.lower():
            return False
        return True

    def _require_conn(self) -> imaplib.IMAP4:
        if self._conn is None:
            raise ImapError("IMAP 未连接，请先 connect()")
        return self._conn

    # ── 解码工具 ─────────────────────────────────────────────
    @staticmethod
    def _decode_header(value: Optional[str]) -> str:
        if not value:
            return ""
        parts = decode_header(value)
        out: list[str] = []
        for chunk, charset in parts:
            if isinstance(chunk, bytes):
                out.append(chunk.decode(charset or "utf-8", errors="replace"))
            else:
                out.append(str(chunk))
        return " ".join(out).strip()

    @classmethod
    def _get_body(cls, msg: email_lib.message.Message) -> str:
        if msg.is_multipart():
            plain = ""
            html = ""
            for part in msg.walk():
                content_type = part.get_content_type()
                disposition = str(part.get("Content-Disposition") or "")
                if "attachment" in disposition:
                    continue
                payload = part.get_payload(decode=True)
                if not payload:
                    continue
                charset = part.get_content_charset() or "utf-8"
                text = payload.decode(charset, errors="replace")
                if content_type == "text/plain" and not plain:
                    plain = text
                elif content_type == "text/html" and not html:
                    html = cls._html_to_text(text)
            return (plain or html).strip()

        payload = msg.get_payload(decode=True)
        if not payload:
            return ""
        charset = msg.get_content_charset() or "utf-8"
        text = payload.decode(charset, errors="replace")
        if msg.get_content_type() == "text/html":
            return cls._html_to_text(text).strip()
        return text.strip()

    @staticmethod
    def _html_to_text(html: str) -> str:
        text = re.sub(r"<style[^>]*>.*?</style>", "", html, flags=re.DOTALL | re.IGNORECASE)
        text = re.sub(r"<script[^>]*>.*?</script>", "", text, flags=re.DOTALL | re.IGNORECASE)
        text = re.sub(r"<br\s*/?>", "\n", text, flags=re.IGNORECASE)
        text = re.sub(r"</?(p|div|tr|li)[^>]*>", "\n", text, flags=re.IGNORECASE)
        text = re.sub(r"<[^>]+>", "", text)
        replacements = {
            "&nbsp;": " ",
            "&amp;": "&",
            "&lt;": "<",
            "&gt;": ">",
            "&#8203;": "",
            "&zwnj;": "",
        }
        for entity, char in replacements.items():
            text = text.replace(entity, char)
        text = re.sub(r"\n\s*\n", "\n\n", text)
        return text.strip()
