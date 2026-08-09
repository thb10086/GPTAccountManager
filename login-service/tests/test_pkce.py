"""PKCE 工具单元测试（含 RFC 7636 官方测试向量）。"""
from src.openai_auth.pkce import (
    PkcePair,
    code_challenge_of,
    generate_code_verifier,
    generate_pkce,
    generate_state,
)

# RFC 7636 Appendix B 官方测试向量
_RFC_VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"
_RFC_CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"


class TestCodeChallenge:
    def test_rfc_vector(self):
        assert code_challenge_of(_RFC_VERIFIER) == _RFC_CHALLENGE

    def test_no_padding(self):
        challenge = code_challenge_of("some-random-verifier-value")
        assert "=" not in challenge

    def test_url_safe(self):
        challenge = code_challenge_of("x" * 40)
        assert "+" not in challenge and "/" not in challenge


class TestGenerate:
    def test_generate_pkce_consistent(self):
        pair = generate_pkce()
        assert isinstance(pair, PkcePair)
        assert pair.method == "S256"
        assert code_challenge_of(pair.verifier) == pair.challenge

    def test_verifier_length_in_range(self):
        # RFC 建议 43-128 字符；32 字节 base64url 约 43 字符
        verifier = generate_code_verifier()
        assert 43 <= len(verifier) <= 128

    def test_unique(self):
        assert generate_code_verifier() != generate_code_verifier()
        assert generate_state() != generate_state()
