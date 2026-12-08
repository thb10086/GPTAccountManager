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
# NextAuth provider id 现为 "openai"（历史上曾是 "auth0"）
AUTH_PROVIDER = "openai"
SIGNIN_URL = f"{CHATGPT_BASE}/api/auth/signin/{AUTH_PROVIDER}"
CALLBACK_URL = f"{CHATGPT_BASE}/api/auth/callback/{AUTH_PROVIDER}"
SESSION_URL = f"{CHATGPT_BASE}/api/auth/session"

# ── OpenAI 新版账号 API（auth.openai.com/api/accounts，2024+）──
# 逆向自 auth.openai.com 的 Remix 前端 bundle，逐端点实测确认。
ACCOUNTS_BASE = f"{AUTH_BASE}/api/accounts"
AUTHORIZE_URL = f"{ACCOUNTS_BASE}/authorize"
# 提交邮箱：POST body {"username":{"kind":"email","value":<email>}}
AUTHORIZE_CONTINUE_URL = f"{ACCOUNTS_BASE}/authorize/continue"
# 校验密码：POST body {"password":<pw>}（username 由前序步骤存入会话）
PASSWORD_VERIFY_URL = f"{ACCOUNTS_BASE}/password/verify"
# 新账号注册：设置密码 POST {"username":<email>,"password":<pw>}
USER_REGISTER_URL = f"{ACCOUNTS_BASE}/user/register"
# 新账号资料补全：POST {"name":<name>,"birthdate":"YYYY-MM-DD"}
CREATE_ACCOUNT_URL = f"{ACCOUNTS_BASE}/create_account"
# 触发/重发邮箱验证码
EMAIL_OTP_SEND_URL = f"{ACCOUNTS_BASE}/email-otp/send"  # GET
EMAIL_OTP_RESEND_URL = f"{ACCOUNTS_BASE}/email-otp/resend"  # POST
# 校验邮箱验证码：POST body {"code":<otp>}
EMAIL_OTP_VALIDATE_URL = f"{ACCOUNTS_BASE}/email-otp/validate"

# 登录/注册页地址（用作 Referer）
LOGIN_PAGE_URL = f"{AUTH_BASE}/log-in"
LOGIN_PASSWORD_PAGE_URL = f"{AUTH_BASE}/log-in/password"
CREATE_ACCOUNT_PAGE_URL = f"{AUTH_BASE}/create-account"
CREATE_ACCOUNT_PASSWORD_PAGE_URL = f"{AUTH_BASE}/create-account/password"
EMAIL_VERIFICATION_PAGE_URL = f"{AUTH_BASE}/email-verification"
ABOUT_YOU_PAGE_URL = f"{AUTH_BASE}/about-you"

# ── GET authorize 跟随重定向后的落地页判定（URL 路径片段）──────────
# 免密账户：authorize(含 login_hint) 会直接发码并落到 /email-verification；
# 密码主账户：落到 /log-in/password（不会发邮箱验证码）；
# 未注册账户：可能落到 /create-account/password、/create-account、/about-you 或 /email-verification；
# 错误/风控落到 /error。
LANDING_EMAIL_VERIFICATION = "/email-verification"
LANDING_PASSWORD = "/log-in/password"
LANDING_CREATE_ACCOUNT_PASSWORD = "/create-account/password"
LANDING_CREATE_ACCOUNT = "/create-account"
LANDING_ABOUT_YOU = "/about-you"
LANDING_LOGIN = "/log-in"
LANDING_ERROR = "/error"

# 登录场景提示：与浏览器一致，把 screen_hint + login_hint(邮箱) 作为 signin 查询参数，
# NextAuth 会将其带入 authorize URL。GET 该 authorize URL 时，服务端会直接发码并
# 302 到 email-verification（这是浏览器真实行为，实测抓包确认）。
SCREEN_HINT_LOGIN = "login_or_signup"

# ── 服务端返回的 page.type 枚举 ─────────────────────────────
PAGE_EMAIL_OTP = "email_otp_verification"
PAGE_LOGIN_PASSWORD = "login_password"
PAGE_CREATE_ACCOUNT_PASSWORD = "create_account_password"
PAGE_ABOUT_YOU = "about_you"
PAGE_ADD_PHONE = "add_phone"

# ── NextAuth 会话 Cookie 名（即 refreshCookie）──────────────
SESSION_COOKIE_NAME = "__Secure-next-auth.session-token"
SESSION_COOKIE_NAMES = (
    SESSION_COOKIE_NAME,
    "__Secure-authjs.session-token",
)

# ── curl_cffi 指纹目标（保持与当前 Chrome 主流版本对齐，避免 auth.openai.com 拒旧指纹）──
IMPERSONATE = "chrome136"

USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36"
)

# ── OTP 邮件识别提示 ─────────────────────────────────────────
# 用 "openai"（而非 "openai.com"）：发件人实为 noreply@tm.openai.com，
# 单 token "openai" 同时匹配 IMAP FROM 搜索与 mail.com 全文搜索。
OTP_SENDER_HINT = "openai"
# OTP 邮件主题共有子串（"...login code" / "...verification code"）。
# 同样来自 openai 的 "New sign-in to your OpenAI account"、账单等邮件主题不含 "code"，
# 用它过滤后，fetch_latest/latest_uid 只会锁定验证码邮件，避免被非验证码新邮件干扰。
# 英文账号可靠；未来支持其他语言时在此扩展匹配策略。
OTP_SUBJECT_MATCH = "code"

# ── 超时与重试 ───────────────────────────────────────────────
DEFAULT_TIMEOUT = 60
MAX_RATE_LIMIT_RETRIES = 3
RATE_LIMIT_BACKOFF_SECONDS = 30
