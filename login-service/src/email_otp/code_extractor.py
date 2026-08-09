"""验证码（OTP）与验证链接提取。

纯函数实现，无 I/O、无副作用，便于单元测试。
提取策略（按置信度从高到低）：
1. 带标签的验证码（"verification code: 123456"、"验证码 123456" 等）
2. 邻近关键词（code/pin/otp/验证码...）的数字
3. 独立的 6 位数字（最常见 OTP 长度，OpenAI 使用 6 位）
4. 独立的 4-8 位数字（兜底）

误判规避：
- 跳过形如年份的 4 位数字（1900-2099）
- 优先靠近关键词、优先 6 位
"""
from __future__ import annotations

import re
from typing import Optional


CODE_MIN_LENGTH = 4
CODE_MAX_LENGTH = 8
PREFERRED_CODE_LENGTH = 6

# 触发关键词（多语言）：用于定位验证码上下文
_KEYWORDS = (
    "verification code",
    "verification pin",
    "security code",
    "confirmation code",
    "one-time",
    "one time",
    "passcode",
    "otp",
    "code",
    "pin",
    "验证码",
    "校验码",
    "安全代码",
    "动态码",
    "код",  # 俄语：code
    "подтверждения",  # 俄语：confirmation
)

# 带标签的高置信度模式（捕获组为验证码）
_LABELED_PATTERNS: tuple[re.Pattern[str], ...] = tuple(
    re.compile(pattern, re.IGNORECASE)
    for pattern in (
        r"验证码[^\d]{0,8}(\d{4,8})",
        r"校验码[^\d]{0,8}(\d{4,8})",
        r"安全代码[^\d]{0,8}(\d{4,8})",
        r"动态码[^\d]{0,8}(\d{4,8})",
        r"(?:verification|security|confirmation|access)\s*(?:code|pin)[^\d]{0,12}(\d{4,8})",
        r"(?:one[\s-]?time\s*(?:code|passcode|password))[^\d]{0,12}(\d{4,8})",
        r"(?:your|the)\s+(?:openai|chatgpt)?\s*code\s+is[^\d]{0,6}(\d{4,8})",
        r"(?:code|pin|otp|passcode)[^\d]{0,6}[:：]\s*(\d{4,8})",
        r"(\d{4,8})\s+is\s+your\s+(?:[a-z]+\s+)*?(?:verification|security|one[\s-]?time)?\s*code",
        r"(?:код|код подтверждения)[^\d]{0,12}(\d{4,8})",
    )
)

# 独立数字（含边界），用于兜底扫描
_STANDALONE_DIGITS = re.compile(r"(?<![\d])(\d{4,8})(?![\d])")

# 验证/确认链接
_LINK_PATTERN = re.compile(r"https?://[^\s\"'<>)]+", re.IGNORECASE)
_VERIFY_LINK_HINTS = ("verify", "confirm", "activation", "activate", "verification", "auth")


def _valid_length(code: str) -> bool:
    return CODE_MIN_LENGTH <= len(code) <= CODE_MAX_LENGTH


def _looks_like_year(code: str) -> bool:
    """4 位且落在 1900-2099，视为年份，跳过。"""
    if len(code) != 4:
        return False
    value = int(code)
    return 1900 <= value <= 2099


def _is_plausible_code(code: str) -> bool:
    """兜底扫描用：长度合规且不像年份。

    注意：不做"全同数字"过滤，避免误杀 000000 之类的真实 OTP。
    """
    return _valid_length(code) and not _looks_like_year(code)


def extract_verification_code(text: Optional[str], subject: Optional[str] = None) -> Optional[str]:
    """从正文（可结合主题）提取验证码，取不到返回 None。"""
    for source in (text, subject):
        if not source:
            continue
        for pattern in _LABELED_PATTERNS:
            match = pattern.search(source)
            if match:
                code = match.group(1)
                if _valid_length(code):  # 标签强信号：只校验长度，不做年份规避
                    return code

    # 关键词邻近扫描：在关键词附近的窗口里找数字
    for source in (text, subject):
        if not source:
            continue
        code = _search_near_keywords(source)
        if code:
            return code

    # 独立数字兜底：优先 6 位
    for source in (text, subject):
        if not source:
            continue
        code = _search_standalone(source)
        if code:
            return code

    return None


def _search_near_keywords(source: str) -> Optional[str]:
    lowered = source.lower()
    for keyword in _KEYWORDS:
        start = 0
        while True:
            idx = lowered.find(keyword, start)
            if idx == -1:
                break
            start = idx + len(keyword)
            window = source[idx : idx + len(keyword) + 24]
            candidates = _STANDALONE_DIGITS.findall(window)
            preferred = _pick_best(candidates)
            if preferred:
                return preferred
    return None


def _search_standalone(source: str) -> Optional[str]:
    candidates = _STANDALONE_DIGITS.findall(source)
    return _pick_best(candidates)


def _pick_best(candidates: list[str]) -> Optional[str]:
    plausible = [c for c in candidates if _is_plausible_code(c)]
    if not plausible:
        return None
    # 优先 6 位，其次按出现顺序
    for code in plausible:
        if len(code) == PREFERRED_CODE_LENGTH:
            return code
    return plausible[0]


def extract_links(text: Optional[str]) -> list[str]:
    """提取正文中的所有链接，验证/确认类链接排在前面。"""
    if not text:
        return []
    links = _LINK_PATTERN.findall(text)
    # 去重且保序
    seen: set[str] = set()
    unique: list[str] = []
    for link in links:
        cleaned = link.rstrip(".,;)")
        if cleaned not in seen:
            seen.add(cleaned)
            unique.append(cleaned)

    def _is_verify(link: str) -> bool:
        low = link.lower()
        return any(hint in low for hint in _VERIFY_LINK_HINTS)

    verify_links = [l for l in unique if _is_verify(l)]
    other_links = [l for l in unique if not _is_verify(l)]
    return verify_links + other_links
