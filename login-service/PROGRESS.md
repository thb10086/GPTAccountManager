# 自建登录服务 — 进度与逆向要点

> 目标：替换第三方 relogin API，用「邮箱+邮箱密码+GPT密码」纯协议换取 ChatGPT
> `accessToken` + `refreshCookie`。高性能、支持高并发、无需 IMAP。

## 账号数据格式（导入用，单一事实源见 `src/lib/account-parser.ts`）
以 `----`（或制表符）分隔，支持 2/3 字段：

| 写法 | 字段 | 本地链路用途 | 第三方链路用途 |
|---|---|---|---|
| `email----邮箱密码` | email, mailbox | mailbox 读 OTP（passwordless） | password 列＝mailbox（第三方用它读 OTP 登录）|
| `email----邮箱密码----GPT密码` | email, mailbox, openai | mailbox 读 OTP；openai 作密码分支（本批走 passwordless 用不到）| **使用 mailboxPassword（第 2 列）读 OTP** |

解析后统一字段：`password`(第三方主密码：3字段取GPT/2字段取mailbox)、`mailboxPassword`、`openaiPassword`。

- ⚠️ **本批账号为 passwordless（邮箱 OTP）**，OpenAI 登录靠邮箱验证码，不靠 GPT 密码。
- ⚠️ **第三方 A/B 教训**：第三方 GPT relogin 文档签名是 `email----password----twoFA(TOTP)`。
  对本批（无 TOTP、passwordless）账号，**password 列必须填「邮箱密码」**（第三方据此读 OTP 登录）；
  填「GPT 密码」会全部 `账号或密码错误`。→ **3 字段时第三方应改用第 2 列**，与旧解析(取第3列)不同。
- 推荐：**本地链路首选 `email----邮箱密码` 两字段**即可（GPT 密码对 passwordless 无用）。

## ✅ 已跑通的 OpenAI 登录流程（passwordless，浏览器抓包对齐，2026-08 实测端到端成功）
1. `GET  chatgpt.com/api/auth/providers`（预热）
2. `GET  chatgpt.com/api/auth/csrf` → csrfToken
3. `POST chatgpt.com/api/auth/signin/openai?screen_hint=login_or_signup&login_hint=<email>`
   （form: callbackUrl,csrfToken,json）→ 返回带 `login_hint` 的 authorize URL
4. **`GET <authorize URL>`（含 login_hint，跟随重定向）→ 服务端直接发码并 302 到
   `auth.openai.com/email-verification`**。这是发码的**唯一正确方式**（浏览器真实行为）。
5. 读 OTP（见下）→ `POST /api/accounts/email-otp/validate` body `{"code":"<otp>"}`
6. 跟随返回的 `continue_url` → 回到 chatgpt.com 回调，写入 session cookie
7. `GET chatgpt.com/api/auth/session` → `accessToken`；cookie `__Secure-next-auth.session-token` = refreshCookie

- ⚠️ **发码根因（关键教训）**：旧实现 `POST authorize/continue` + `POST email-otp/resend`
  会返回 `{success:true}` 但**邮件根本不投递**。真实浏览器是把邮箱作为 `login_hint`
  传给 `GET authorize`，由服务端在重定向时发码。Playwright 抓包（走 LA 代理）逐请求对齐后确认。
- 时序要点：`GET authorize` 发码必须放在 **建立邮箱基线之后**（封装进 otp_provider 的 trigger），
  否则会漏检/误取旧码。
- 密码分支（可选）：不带 login_hint 时 `GET authorize` 落 `/log-in`，`POST authorize/continue`
  提交邮箱 → `page.type==login_password` → `POST /api/accounts/password/verify`。本批账号走 passwordless。
- 当带 `login_hint` 的 GET 仍落到 `/log-in/password` 时，二字段账号会立即提示需要 GPT 密码；
  三字段账号会自动完成密码校验，若响应继续给出 `email_otp_verification`，再在邮箱基线后取码并校验，
  避免把密码账号误报成 OTP 等待超时。
- **无 Cloudflare 拦截**（curl_cffi chrome124 指纹放行）；全流程**无需 Sentinel**（validate 实测直接通过）。
- 邮件语言：client 固定 `Accept-Language: en-US`，OTP 主题恒为英文 "...login code"，`OTP_SUBJECT_MATCH="code"` 命中。

## 已验证的 mail.com 移动 API 读信（无需 IMAP）
Android OAuth2 + PKCE，源自 tanu360/maildotcom-sdk：
- `GET  oauth2.mail.com/authorize`（PKCE, login_hint）→ 302 取 `authcode-context`
- `POST login.mail.com/login`（form: username/password/service=oauth2/successURL...）→ 302
- 跟随重定向取 `code` → `POST oauth2.mail.com/token`（Basic 内置凭证）→ token
- **必须再 refresh 一次带 FULL_SCOPE**，否则读信 401
- 读信：`POST hsp2.mail.com/.../Mailbox/primaryMailbox/Mail/Query`（全文件夹含SPAM搜索 "openai"）
- 读正文：`GET .../Mail/<id>/Body`（Accept text/plain）→ 正则 `\b\d{6}\b` 取码
- 实测成功提取到验证码（如 101945）。

## 高性能架构（两级）
- 首次登录（每账号1次）：完整流程（含 OTP），产出 accessToken + refreshCookie。
- relogin（高频）：用 refreshCookie 直接 `GET /api/auth/session` 刷新 accessToken，
  **无需邮箱/OTP/密码**，毫秒级、可高并发。

## 代码落点（login-service/）
- `src/email_otp/mailcom_client.py`：mail.com 移动 API 客户端（与 ImapEmailClient 同构）
- `src/email_otp/service.py`：按 provider 路由（mail.com→移动API，其余→IMAP）；`wait_for_code_blocking(trigger=)`
- `src/openai_auth/auth0_flow.py`：真实流程状态机（email→OTP/password→validate→session）
- `src/openai_auth/service.py`：编排 + OTP 回调（baseline→trigger→poll）
- `src/openai_auth/constants.py`：全部端点
- `app.py`：FastAPI `/auth/login`,`/auth/batch`,`/otp/*`
- 端到端脚本：`scripts/run_login.py`(单账号) / `scripts/run_batch.py`(并发批量)
- 对比/诊断脚本：`scripts/ab_compare.py`(本地vs第三方 A/B) / `scripts/measure_phases.py`(阶段耗时)
- 单元测试 56 全绿：`python -m pytest tests/ -q`（含任务取消和并发上限回归）

## ✅ 已解决：端到端首登跑通 + 本地 vs 第三方 A/B（2026-08 实测）

**根因是发码方式不对（协议 bug），既不是 IP 限流、也不是账号被标记。**
修复：signin 带 `login_hint`+`screen_hint` → `GET authorize` 由服务端发码。

### A/B 对比（同一批 10 账号，`scripts/ab_compare.py`，LA 代理）
| 链路 | 成功 | 10 账号墙钟 | 单账号 | 计费 | 一致性 |
|---|---|---|---|---|---|
| **本地协议** | 10/10（干净环境） | **18.5s** | 11.4–18.5s | 免费 | — |
| **第三方聚合** | 10/10 | **97.88s** | ~10–18s | 1 积分(0.1/账号) | — |
| 交叉验证 | 两边都成功 6 个 | — | — | — | **account_id 6/6 完全一致 ✅ 全 pro** |

结论：**本地约 5.3× 快、免费、产出与第三方等价**（accessToken+refreshCookie→同一 account_id）。
第三方 `platform.apiKey` 本地为空，仅 DetailPanel 展示、无功能影响。

### 性能优化（`scripts/measure_phases.py` 定位瓶颈后针对性优化）
阶段实测：mail.com OAuth 连接 3.3s / 索引 search 0.84s / 实时 list_inbox 0.33s / OpenAI bootstrap ~1.8s。
- **轮询改用实时 `list_inbox`（deep 标志）**：检测无索引延迟且更轻；`search` 仅每 5 轮兜底 SPAM，
  避免每轮双请求放大 mail.com 负载（`_DEEP_EVERY`）。
- **`poll_interval` 3→1.5s**：缩短检测粒度。
- **bootstrap 与 mail.com 连接并行**（`_login_with_otp` 后台线程 + trigger 内 join）：
  重叠掉 ~1.8s 固定开销。
- 剩余耗时由 **OTP 邮件投递（5–15s，外部不可控）** 主导；单账号已接近投递下限。

### 可靠性说明
干净环境单登/批量均 10/10。**同一批账号短时间反复登录**会被 OpenAI 限流发码（表现为 91s 超时）
+ mail.com 偶发瞬时错误——这是压测假象，正常「每账号登一次」可靠；工具层 `failedRetries` 兜底掉队账号。
建议批量并发 **5–8**（10 并发偶有 1 个掉队，重试即成）。

验证覆盖：`python -m pytest tests/ -q` **56 全绿**（协议流程、mail.com 实时检测/兜底、任务取消与并发上限回归）。

### 代理排查结论（备查，避免重复踩坑）
- **LA 数据中心 `AS153371`**：能过 Cloudflare，`chatgpt.com` 返回 **200**（可用）。
- **IPRoyal 美国住宅**：三种客户端（curl_cffi 带/不带指纹、urllib）**全部连接层 RST**；
  同代理访问 ipinfo.io 三者全 200 → 是 OpenAI 按 IP 信誉拉黑，改指纹/粘性均无效。
- **cliproxy 流量代理**：`forbidden ip=<本机IP> not supported`，与凭证格式无关
  （4 种用户名格式 × 带/不带账密 × 高级设置开关前后，报错完全相同）→ 供应商侧配置问题。
- 判据小结：**403** = 连上了、被指纹风控拒（可用 chrome124 指纹绕过）；
  **RST/reset** = 按 IP 信誉在连接层掐断（绕不过，只能换出口）。
- 诊断工具：`scripts/probe_tls.py`（3 客户端 × 2 目标对比）、`scripts/bench.py`（性能基准）。

## Electron 集成（已完成，typecheck+build 通过，解析单测全绿）
- **策略模式**：`electron/main.ts` 抽 `LoginProvider` 接口 + `ThirdPartyLoginProvider`（现有聚合 API）
  + `LocalLoginProvider`（HTTP 调本地 `/auth/login`、`/auth/batch`），`createLoginProvider` 按设置选择。
- **多格式导入**：`src/lib/account-parser.ts` 单一事实源，支持 `email----邮箱密码` 与
  `email----邮箱密码----GPT密码`；`account.ts` 与 `AccountPanel.tsx` 复用，消除重复。
- **设置面板**：`SettingsPanel.tsx` 提供登录方式、出网代理、账户级并发、引擎状态与一键重启；
  本地端口和 Bearer 密钥由 Electron 随机管理，不再要求用户配置或启动独立服务。
- **本地凭证映射**：`access_token→accessToken`、`session_token→refreshCookie`、`apiKey=''`。
- **应用内托管**：`electron/login-service.ts` 负责开发 Python/安装包 EXE 的启动、健康检查、崩溃重启与退出清理；PyInstaller one-folder 产物由 electron-builder `extraResources` 随安装包分发。
- **端到端取消**：批量请求携带 `task_id`，Electron 取消时调用 `/auth/tasks/{task_id}/cancel`，FastAPI 线程事件贯穿协议阶段与 OTP 轮询。
- **并发消除放大**：本地模式只并发一个聚合 HTTP 请求，FastAPI 按用户设置控制账户并发，避免“批次并发 × 20”的隐性放大。
- **刷新优化**：已有 Session Cookie 先直取 `/api/auth/session`；临时网络错误不触发 OTP，只有明确 401/403/会话失效才完整重登。

## 待办
- [ ] 换干净出口后跑通 run_login 全链路（确认 OTP validate 是否需 sentinel）
- [x] 集成到 Electron：LoginProvider 策略（本地/第三方）+ 多格式导入 + 设置面板
- [x] 本地链路的 relogin 优化：refresh 走 refreshCookie（复用 `resolveSessionToken`）而非重登，避免重复 OTP
- [x] Electron 自动拉起/管理本地 login-service 进程，并纳入安装包
- [x] 批量账户级并发控制与任务取消
- [ ] 用新的大批量真实账号集做 100/300 账号长时稳定性回归（避免对同一账号短时间重复发 OTP）
