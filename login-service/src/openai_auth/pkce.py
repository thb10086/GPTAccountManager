"""PKCE（Proof Key for Code Exchange）工具。

用于 OAuth2 Authorization Code + PKCE 流程：
- code_verifier：随机高熵字符串
- code_challenge：base64url(sha256(code_verifier))，去除 padding
"""
from __future__ import annotations

import base64
import hashlib
import secrets
from dataclasses import dataclass


@dataclass(frozen=True)
class PkcePair:
    """PKCE 校验对。"""

    verifier: str
    challenge: str
    method: str = "S256"


def _b64url_no_pad(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def generate_code_verifier(n_bytes: int = 32) -> str:
    """生成 code_verifier（RFC 7636 建议 43-128 字符）。"""
    return _b64url_no_pad(secrets.token_bytes(n_bytes))


def code_challenge_of(verifier: str) -> str:
    """由 code_verifier 计算 S256 code_challenge。"""
    digest = hashlib.sha256(verifier.encode("ascii")).digest()
    return _b64url_no_pad(digest)


def generate_pkce(n_bytes: int = 32) -> PkcePair:
    """一次性生成 PKCE 校验对。"""
    verifier = generate_code_verifier(n_bytes)
    return PkcePair(verifier=verifier, challenge=code_challenge_of(verifier))


def generate_state(n_bytes: int = 32) -> str:
    """生成 OAuth state 随机值。"""
    return _b64url_no_pad(secrets.token_bytes(n_bytes))
