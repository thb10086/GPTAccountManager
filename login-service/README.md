# Login Service — Email OTP 模块

自建登录服务的第一部分：通过 **IMAP 协议**自己拉取邮箱验证码（OTP），替代第三方接码接口。

- **首要支持**：`mail.com`（`imap.mail.com:993` SSL）
- **可插拔**：内置 outlook / gmail / yahoo / gmx，未知域名自动探测 `imap.<domain>`，支持运行时注册自定义提供商
- **高并发**：`asyncio` + 线程池 + 信号量，批量并发取码
- **零额外 IMAP 依赖**：仅用 Python 标准库 `imaplib` + `email`

> 后续将新增 **OpenAI Auth0 登录模块**（邮箱密码换 accessToken），与本模块组合成完整自建登录链路。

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
│   └── email_otp/
│       ├── providers.py       # 可插拔邮箱提供商注册表
│       ├── code_extractor.py  # 验证码/链接提取（纯函数）
│       ├── imap_client.py     # IMAP 客户端（同步，标准库）
│       ├── service.py         # 异步编排（并发/批量/等待）
│       └── models.py          # Pydantic 请求/响应模型
└── tests/                     # 28 个单元测试（含 mock IMAP）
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

当前 28 个用例：验证码提取（多语言/年份规避/兜底）、提供商解析、服务编排（mock IMAP，含成功/认证失败/空收件箱/批量并发/等待）。

---

## 已知前置条件

- **mail.com 需开启 IMAP**：网页端 Settings → POP3/IMAP → 启用 IMAP（部分免费账户可能需 Premium）。
- 使用邮箱**全地址 + 密码**登录；mail.com 会自动去除密码中的空格。
