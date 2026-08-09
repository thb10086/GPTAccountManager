"""验证码/链接提取的单元测试（纯函数，无网络）。"""
from src.email_otp.code_extractor import extract_links, extract_verification_code


class TestExtractVerificationCode:
    def test_openai_english_labeled(self):
        text = "Your ChatGPT verification code is 739216. It expires in 10 minutes."
        assert extract_verification_code(text) == "739216"

    def test_code_before_label(self):
        text = "739216 is your OpenAI verification code."
        assert extract_verification_code(text) == "739216"

    def test_chinese_labeled(self):
        text = "【OpenAI】您的验证码是 486804，10分钟内有效。"
        assert extract_verification_code(text) == "486804"

    def test_colon_label(self):
        text = "Verification code: 987654"
        assert extract_verification_code(text) == "987654"

    def test_one_time_passcode_four_digits(self):
        text = "Your one-time passcode is 5566."
        assert extract_verification_code(text) == "5566"

    def test_skip_year_in_fallback(self):
        text = "© 2024 OpenAI. If you did not request this, ignore it. 640813 confirms it."
        assert extract_verification_code(text) == "640813"

    def test_pure_year_returns_none(self):
        text = "Copyright 2024 OpenAI, Inc. All rights reserved."
        assert extract_verification_code(text) is None

    def test_no_code_returns_none(self):
        assert extract_verification_code("Welcome to OpenAI!") is None

    def test_none_input(self):
        assert extract_verification_code(None) is None
        assert extract_verification_code("", None) is None

    def test_fallback_from_subject(self):
        assert extract_verification_code(None, "Your code is 314159") == "314159"

    def test_prefers_six_digits_in_fallback(self):
        # 无标签、无关键词：兜底扫描应优先 6 位
        text = "Ticket 4821 opened. Reference number 903214 attached."
        assert extract_verification_code(text) == "903214"


class TestExtractLinks:
    def test_verify_link_first(self):
        body = (
            "Please verify: https://auth.openai.com/verify?token=abc123 "
            "or visit https://openai.com/home for more."
        )
        links = extract_links(body)
        assert links[0] == "https://auth.openai.com/verify?token=abc123"
        assert "https://openai.com/home" in links

    def test_dedup_and_trailing_punctuation(self):
        body = "Link https://x.com/a. Again https://x.com/a"
        links = extract_links(body)
        assert links == ["https://x.com/a"]

    def test_empty(self):
        assert extract_links(None) == []
        assert extract_links("no links here") == []
