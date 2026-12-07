# 内嵌纯协议登录引擎

这是 GPT Account Manager 的内部运行组件，不是需要用户单独安装或启动的服务。开发环境由 Electron 启动 Python，正式安装包由 Electron 启动随包分发的 PyInstaller 程序；端口、访问密钥、健康检查、重启和退出清理由桌面端统一管理。

## 能力

- OpenAI passwordless 纯协议登录，生成 Web `accessToken` 与 NextAuth Session Cookie。
- mail.com 使用移动 OAuth2 + PKCE API 读取 OTP，无需开启 IMAP。
- 其他邮箱 Provider 可使用标准 IMAP 实现。
- `curl_cffi` 模拟 Chrome TLS 指纹。
- 单账户与批量聚合登录；批量账户级并发可配置，服务端上限 12，产品推荐 5–8。
- 任务级取消：Electron 传入 `task_id`，取消会停止待执行账户，并让正在运行的协议/OTP 线程在安全点退出。
- 托管模式安全：设置 `GPT_LOGIN_SERVICE_TOKEN` 后，所有 HTTP 路由都要求对应 Bearer Token。

## 登录流程

1. 获取 NextAuth providers 与 CSRF。
2. signin 请求携带 `login_hint` 与 `screen_hint`。
3. 邮箱客户端先建立最新邮件基线。
4. GET authorize URL，由 OpenAI 服务端触发本次 OTP 邮件。
5. 轮询新邮件并提交 `/api/accounts/email-otp/validate`。
6. 跟随 `continue_url` 回到 ChatGPT 回调。
7. 请求 `/api/auth/session` 得到 Access Token，并读取 Session Cookie。

OpenAI bootstrap 与邮箱连接会并行进行。实时收件箱是轮询热路径，每 5 轮做一次包含 SPAM 的深搜兜底。

## API

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/health` | 健康检查 |
| POST | `/auth/login` | 单账户协议登录 |
| POST | `/auth/batch` | 多账户聚合登录 |
| POST | `/auth/tasks/{task_id}/cancel` | 取消一个导入任务 |
| POST | `/otp/latest` | 获取最新匹配邮件/验证码 |
| POST | `/otp/wait` | 等待本次新 OTP |
| POST | `/otp/batch` | 批量取码 |

批量请求核心字段：

```json
{
  "accounts": [
    {
      "email": "user@mail.com",
      "password": "可选 GPT 密码",
      "email_password": "邮箱密码",
      "proxy": "http://127.0.0.1:7890"
    }
  ],
  "concurrency": 5,
  "task_id": "account-import-uuid"
}
```

## 开发与测试

```powershell
python -m venv .venv
.venv/Scripts/python.exe -m pip install -r requirements-build.txt
.venv/Scripts/python.exe -m pytest -q
```

当前回归套件为 56 个用例，不访问真实账号网络。真实链路诊断脚本位于 `scripts/`，账号凭证不得提交到仓库。

独立调试（仅开发人员需要）：

```powershell
$env:GPT_LOGIN_SERVICE_TOKEN = "debug-token"
.venv/Scripts/python.exe app.py
```

## 构建

项目根目录运行：

```powershell
npm run build:login-service
npm run test:login-service-smoke
```

PyInstaller one-folder 产物输出到 `login-service/dist/gpt-login-service/`。`electron-builder` 会把整个目录复制到安装资源的 `login-service/`，运行时入口为 `gpt-login-service.exe`。

## 环境变量

| 变量 | 默认值 | 说明 |
|---|---:|---|
| `OTP_HOST` | `127.0.0.1` | 仅允许回环监听 |
| `OTP_PORT` | `8100` | 独立调试端口；托管模式动态覆盖 |
| `OTP_MAX_CONCURRENCY` | `5` | 未由请求指定时的账户并发 |
| `OTP_MAILCOM_TIMEOUT` | `40` | mail.com/HTTP 操作超时 |
| `OTP_POLL_INTERVAL` | `1.5` | OTP 轮询间隔 |
| `OTP_WAIT_TIMEOUT` | `90` | OTP 总等待时间 |
| `OTP_PROXY` | 空 | 默认出网代理，请求字段可覆盖 |
| `OTP_MAILCOM_TOKEN_CACHE` | `login-service/data/mailcom-tokens.json` | mail.com OAuth Token 持久化文件；安装版应指向用户数据目录 |
| `GPT_LOGIN_SERVICE_TOKEN` | 空 | 托管访问密钥；生产由 Electron 随机生成 |

更完整的逆向结论、性能数据与历史踩坑见 [PROGRESS.md](./PROGRESS.md)。产品全业务见根目录 [BUSINESS.md](../BUSINESS.md)。
