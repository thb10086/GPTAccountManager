"""OpenAI 登录流程相关常量（集中管理，避免魔法值散落）。

注意：OpenAI 会不定期调整域名/端点/风控。以下取自公开逆向资料与观测，
需在真实测试中校准（尤其是 auth 域名与 OTP 挑战端点）。
"""
from __future__ import annotations

# ── 站点与端点 ───────────────────────────────────────────────
CHATGPT_BASE = "https://chatgpt.com"
# OpenAI 已从 auth0.openai.com 迁移到 auth.openai.com
AUTH_BASE = "https://auth.openai.com"

CSRF_URL = f"{CHATGPT_BASE}/api/auth/csrf"
PROVIDERS_URL = f"{CHATGPT_BASE}/api/auth/providers"
SIGNIN_AUTH0_URL = f"{CHATGPT_BASE}/api/auth/signin/auth0"
SESSION_URL = f"{CHATGPT_BASE}/api/auth/session"

LOGIN_IDENTIFIER_PATH = "/u/login/identifier"
LOGIN_PASSWORD_PATH = "/u/login/password"

# ── NextAuth 会话 Cookie 名（即 refreshCookie）──────────────
SESSION_COOKIE_NAME = "__Secure-next-auth.session-token"

# ── curl_cffi 指纹目标（可按需调整为更新的 Chrome 版本）──────
IMPERSONATE = "chrome124"

USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
)

# ── OTP 邮件识别提示 ─────────────────────────────────────────
OTP_SENDER_HINT = "openai.com"
OTP_SUBJECT_HINTS = (
    "code",
    "verify",
    "verification",
    "验证码",
    "ChatGPT",
    "OpenAI",
)

# ── 超时与重试 ───────────────────────────────────────────────
DEFAULT_TIMEOUT = 60
MAX_RATE_LIMIT_RETRIES = 3
RATE_LIMIT_BACKOFF_SECONDS = 30
