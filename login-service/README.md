# Login Service

自建登录服务，替代第三方接口，含两个模块：

1. **Email OTP 模块**：通过 **IMAP 协议**自己拉取邮箱验证码（OTP）。
2. **OpenAI Auth0 登录模块**：用邮箱+密码走 OpenAI Auth0/NextAuth 流程换取 `accessToken` 与会话 Cookie，必要时自动调用 OTP 模块取码。

### Email OTP 模块

- **首要支持**：`mail.com`（`imap.mail.com:993` SSL）
- **可插拔**：内置 outlook / gmail / yahoo / gmx，未知域名自动探测 `imap.<domain>`，支持运行时注册自定义提供商
- **高并发**：`asyncio` + 线程池 + 信号量，批量并发取码
- **零额外 IMAP 依赖**：仅用 Python 标准库 `imaplib` + `email`

### OpenAI Auth0 登录模块

- **TLS 指纹**：`curl_cffi` 模拟 Chrome，规避基础风控
- **多步流程**：csrf → signin → authorize → identifier → password →（OTP 挑战）→ resume → session
- **OTP 自动化**：登录触发邮箱验证码时，自动复用 Email OTP 模块取码
- **状态归一化**：成功 / 凭证错误 / 需 OTP / 限流 / Captcha / Cloudflare / 异常

---

## 目录结构

```
login-service/
├── app.py                     # FastAPI 入口
├── requirements.txt
├── pytest.ini
├── .env.example
├── src/
│   ├── config.py              # 配置（pydantic-settings）
│   ├── email_otp/
│   │   ├── providers.py       # 可插拔邮箱提供商注册表
│   │   ├── code_extractor.py  # 验证码/链接提取（纯函数）
│   │   ├── imap_client.py     # IMAP 客户端（同步，标准库）
│   │   ├── service.py         # 异步编排（并发/批量/等待）
│   │   └── models.py          # Pydantic 请求/响应模型
│   └── openai_auth/
│       ├── constants.py       # 端点/指纹/超时等常量
│       ├── pkce.py            # PKCE 校验对生成
│       ├── auth_client.py     # curl_cffi 会话封装
│       ├── auth0_flow.py      # 多步登录流程 + OTP 钩子
│       ├── service.py         # 登录编排（集成 OTP，批量）
│       └── models.py          # 登录请求/结果模型
├── scripts/
│   └── test_login_real.py     # 真实账号端到端测试（手动运行）
└── tests/                     # 42 个单元测试（mock IMAP + PKCE + 流程辅助）
```

---

## 快速开始

```powershell
# 1. 安装依赖
pip install -r requirements.txt

# 2. （可选）复制配置
copy .env.example .env

# 3. 启动服务
uvicorn app:app --host 127.0.0.1 --port 8100
# 或： python app.py

# 4. 打开接口文档
# http://127.0.0.1:8100/docs
```

---

## API 接口

| 接口 | 方法 | 说明 |
|------|------|------|
| `/otp/latest` | POST | 取最新一封邮件并提取验证码 |
| `/otp/wait` | POST | 触发 OTP 后调用，轮询等待新邮件直到取到码或超时 |
| `/otp/batch` | POST | 批量并发取码 |
| `/auth/login` | POST | OpenAI Auth0 登录：邮箱+密码换 accessToken 与会话 |
| `/auth/batch` | POST | 批量并发登录 |
| `/health` | GET | 健康检查 |

### 示例：取最新验证码

```bash
curl -X POST http://127.0.0.1:8100/otp/latest \
  -H "Content-Type: application/json" \
  -d '{
    "account": {"email": "user@mail.com", "password": "your-password"},
    "extract_code": true,
    "from_sender": "openai.com"
  }'
```

响应：

```json
{
  "email": "user@mail.com",
  "success": true,
  "code": "246810",
  "provider": "mail.com",
  "email_preview": {"sender": "OpenAI", "subject": "Your verification code", "body": "..."},
  "links": [],
  "elapsed_ms": 1234
}
```

### 示例：等待新到 OTP（配合登录流程）

```bash
curl -X POST http://127.0.0.1:8100/otp/wait \
  -H "Content-Type: application/json" \
  -d '{
    "account": {"email": "user@mail.com", "password": "your-password"},
    "from_sender": "openai.com",
    "timeout": 90,
    "since_now": true
  }'
```

### 示例：批量取码

```bash
curl -X POST http://127.0.0.1:8100/otp/batch \
  -H "Content-Type: application/json" \
  -d '{
    "accounts": [
      {"email": "u1@mail.com", "password": "p1"},
      {"email": "u2@mail.com", "password": "p2"}
    ],
    "concurrency": 20
  }'
```

### 示例：OpenAI Auth0 登录

```bash
curl -X POST http://127.0.0.1:8100/auth/login \
  -H "Content-Type: application/json" \
  -d '{
    "email": "user@mail.com",
    "password": "openai-密码",
    "email_password": "邮箱-密码",
    "proxy": "http://127.0.0.1:7890"
  }'
```

其中 `password` 为 OpenAI 账号密码，`email_password` 为邮箱/IMAP 密码（留空则复用 `password`），登录触发 OTP 时用于自动取码。

### 真实账号端到端测试脚本

```powershell
# 判定哪个字段是邮箱密码（尝试登录 imap.mail.com）
python scripts/test_login_real.py imap --limit 3

# 取最新验证码
python scripts/test_login_real.py otp --limit 1 --mailbox-field A

# 完整 OpenAI 登录
python scripts/test_login_real.py login --limit 1 --mailbox-field A --openai-field B --proxy http://127.0.0.1:7890
```

账号从 `data/test_accounts.md`（已 gitignore）解析 `email----字段A----字段B` 格式的行。

---

## 配置项（环境变量，前缀 `OTP_`）

| 变量 | 默认 | 说明 |
|------|------|------|
| `OTP_HOST` | `127.0.0.1` | 监听地址 |
| `OTP_PORT` | `8100` | 监听端口 |
| `OTP_MAX_CONCURRENCY` | `20` | 批量最大并发 IMAP 连接数 |
| `OTP_IMAP_TIMEOUT` | `30` | 单账户 IMAP 操作超时（秒） |
| `OTP_POLL_INTERVAL` | `3` | 等待新邮件的轮询间隔（秒） |
| `OTP_WAIT_TIMEOUT` | `90` | 等待新邮件的默认总超时（秒） |

---

## 扩展新的邮箱提供商

```python
from src.email_otp.providers import register_provider, ProviderConfig, EmailProvider

register_provider(
    ["mycompany.com"],
    ProviderConfig(provider=EmailProvider.CUSTOM, imap_host="imap.mycompany.com"),
)
```

或在请求中直接覆盖：`account.imap_host` / `account.imap_port` / `account.use_ssl`。

---

## 测试

```powershell
python -m pytest -q
```

当前 42 个用例：

- **Email OTP**：验证码提取（多语言/年份规避/兜底）、提供商解析、服务编排（mock IMAP）
- **OpenAI Auth0**：PKCE（含 RFC 7636 向量）、state 提取、JWT 解析、Captcha 检测

> 单元测试不走真实网络；登录链路的端到端验证需用 `scripts/test_login_real.py` 配真实账号。

---

## 已知前置条件

- **mail.com 需开启 IMAP**：网页端 Settings → POP3/IMAP → 启用 IMAP（部分免费账户可能需 Premium）。
- 使用邮箱**全地址 + 密码**登录；mail.com 会自动去除密码中的空格。

---

## OpenAI Auth0 模块：待实测校准

Auth0 模块已实现稳定基线（csrf/signin/identifier/password/session），以下环节需用真实账号抓包校准：

- **OTP 挑战端点**：`auth0_flow._handle_challenge` 中的邮箱验证码提交端点/字段名为推测值，需按实测确认。
- **Cloudflare**：`auth.openai.com` 可能对非浏览器客户端发起 JS 挑战；如命中需接入打码或浏览器降级方案。
- **Arkose/FunCaptcha**：部分登录会触发，当前仅检测并上报状态，尚未集成打码。
- **OTP 时序**：v1 取“最新的 OpenAI 邮件”；生产建议在提交密码前先取邮箱基线，避免旧码干扰。
