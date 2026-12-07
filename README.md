# GPT Account Manager

面向 ChatGPT 账户运营的 Electron 桌面工作台。系统遵循“导入时获取一次、后续本地读取”的缓存优先原则，统一完成账户导入、信息查看、充值 Token 生成与独立浏览器登录。

## 业务闭环

1. 批量粘贴 `email----password`。
2. 系统调用登录服务获取 `accessToken`、`refreshCookie` 与平台 API Key。
3. 导入过程中并行获取 ChatGPT 基础信息和套餐信息，并解析 JWT 作为降级数据源。
4. 系统立即生成充值工具可直接使用的 Session JSON。
5. 账户、凭证与任务数据拆表保存到随客户端启动的本机 PostgreSQL，升级安装包后继续沿用原数据目录。
6. 后续查看账户、复制充值 Token 均读取本地缓存，不再调用信息接口。
7. 用户可以显式点击“重新获取”刷新缓存，或打开账户隔离且已经写入登录 Cookie 的 ChatGPT 窗口。

## 已实现功能

- 批量导入、导入时创建/选择分组、格式校验、进度、失败原因和完整重复账户跳过
- 应用内批量导入使用后台任务队列：默认 3 个 OpenAI 发码槽、8 个邮箱等待槽；单个账号完成后立即返回并写入 PostgreSQL，不等待整批最慢账号
- 第三方批量导入继续按账号数分片并受控并发；两种链路都支持实时阶段、耗时、失败重试与立即取消
- 取消导入会从渲染进程传到 Electron，再调用内嵌引擎任务取消接口；邮箱轮询和协议登录线程会协作停止，未完成账户明确标记为已取消
- 仅对超时、限流、5xx 和网络中断等临时错误做批量重试；密码错误等明确失败不重复请求，整批异常也不会放大为数百个单账户请求
- 导入结果按 500ms 合并加密落盘，减少大批量导入时的磁盘等待；结束时强制提交最终快照
- 账户搜索、分组筛选以及可用/待处理状态筛选
- 编辑账户别名、所属分组、运营备注、主密码、邮箱密码与可选 GPT 密码
- 套餐、邮箱验证、用户 ID、账户 ID、Token 有效期等缓存信息
- Access Token、Session Cookie、API Key 的掩码查看和复制
- 本地生成并复制充值 Session JSON
- 每个账户独立的 Electron 持久化浏览器分区
- Token 过期识别、显式刷新、删除账户并清理对应浏览器数据
- 自动识别历史不完整缓存，避免将缺少账户快照或 Session Token 的记录误报为可用
- Windows 系统安全存储加密持久化
- 复制操作统一使用系统剪贴板，不受账户刷新、删除确认框或页面焦点影响
- 刷新、浏览器登录、支付链接生成和凭证显示状态按账户隔离，切换账户不会互相锁定或泄露显示状态
- 删除账户采用应用内确认与乐观更新，立即恢复页面操作；导入检查点始终读取最新账户状态，避免删除记录被旧快照写回
- 第三方登录、账户信息与支付请求使用 Electron Chromium 网络栈；内嵌纯协议引擎由桌面端自动管理并可单独设置出网代理
- 支持全局导出全部账户、当前可用账户或归档账户，不受当前 Tab、搜索和分组筛选影响；UTF-8 TXT 每行固定为 `email----password----accessToken`
- 支持单账户归档/恢复与一键归档全部活跃账户；归档仅改变本地状态，不删除凭证、缓存和支付链接
- 归档列表支持单个永久删除、勾选/全选当前结果后批量永久删除，并同步清理本地凭证、缓存和独立浏览器会话
- 一级功能模块支持账户管理、凭证转换、系统诊断与设置，后续能力可以继续按模块扩展
- 账户详情与独立转换模块共用同一转换引擎，支持当前账户、账户库范围、分组、归档、多选与手动批量输入
- 严格区分 OpenAI Access Token 与 Session Token，支持 JSON 数组、完整 sub2api、逐行 Access Token、CPA 与 Codex auth.json
- 支持单独输入一个或多个 GPT Session Token 在线补全完整 Session，并可选择保存到本地账户库
- 转换前逐账户校验过期时间、Account ID、真实 ID Token 与 OAuth Refresh Token，明确区分可用、有限可用与阻止导出
- sub2api 多账户合并为单一 JSON；CPA 与 Codex 多账户以独立 auth.json 文件打包为 ZIP
- 新增网络与本机环境诊断，显示登录服务、ChatGPT Session/主站连通性、延迟、HTTP 状态及系统安全存储状态
- 系统安全存储不可用时拒绝明文落盘，避免账户凭证在用户无感知的情况下以明文持久化
- 导入统一调用结构化 `accounts` 批量聚合接口，大批账号会自动切片；部分失败时只把可重试账户合并进入下一轮，不切换到高频单账号接口

## 登录链路说明

- 当前导入目标是 ChatGPT Web 会话，输出 `accessToken` 与 NextAuth Session Cookie；第三方链路可能额外返回 `platform.apiKey`。
- “内嵌纯协议引擎”会随 Electron 自动启动/退出，采用随机回环端口和随机 Bearer 密钥，不需要用户另开 FastAPI 服务，也不暴露固定端口。
- 首次登录走 OpenAI passwordless 协议并通过 mail.com 移动 API 读取 OTP；后续刷新优先用 Session Cookie 换取新 Access Token，不会重复触发 OTP。
- 本地批量导入由内嵌引擎创建任务队列，使用游标增量返回阶段/结果事件，避免重复传输全量账号与 Token；任务结束后立即释放内存中的凭证事件。
- OpenAI 发码和邮箱等待使用两层并发：等待邮件不会占用发码槽；没有落到邮箱验证页时快速失败，不再空等 90 秒。
- mail.com OAuth Refresh Token 会在本机应用数据目录持久化，后续优先刷新复用，失效时自动回退完整 OAuth。
- 第三方链路保留作为可选兼容方案；三字段输入会使用第二列邮箱密码完成 passwordless OTP 登录。

## 充值 Token 格式

生成结果兼容同级 `ChatGPTAutoCharge` 项目接受的完整 Session JSON，核心字段如下：

```json
{
  "accessToken": "...",
  "sessionToken": "...",
  "user": { "id": "...", "email": "..." },
  "account": { "id": "...", "planType": "free" },
  "expires": "..."
}
```

充值项目也接受裸 Access Token，但完整 JSON 额外包含 NextAuth Session Token，可用于需要 Cookie 认证态的后续流程。

## 开发

```bash
npm install
npm run build:login-service
npm run electron:dev
```

`npm run electron:dev` 会同时启动 Vite 和 Electron。开发窗口支持热更新。

```bash
npm run typecheck
npm run build
npm run package
```

- `build`：类型检查并生成前端和 Electron 主进程产物
- `build:login-service`：用 PyInstaller 生成随应用分发的内嵌协议引擎
- `package`：先构建内嵌引擎和桌面端，再生成包含二者的 Windows 安装包

网络代理支持格式、系统/本机自动发现和协议差异见 [docs/PROXY_CONFIGURATION.md](docs/PROXY_CONFIGURATION.md)。

首次打包需准备 Python 环境：

```powershell
python -m venv login-service/.venv
login-service/.venv/Scripts/python.exe -m pip install -r login-service/requirements-build.txt
```

## 接口配置

默认沿用项目原有登录服务。也可以在启动前通过环境变量覆盖：

```powershell
$env:GPT_RELOGIN_ENDPOINT = "https://your-service.example/api/relogin"
$env:GPT_RELOGIN_API_KEY = "your-api-key"
npm run electron:dev
```

账户数据保存在 Electron 的 `app.getPath('userData')/postgresql/data`。旧版本的 `accounts.secure` 会在首次启动时自动迁移并保留带时间戳的备份；PostgreSQL 仅监听本机地址并随客户端启动和停止。

## 菲律宾区支付链接

- 在账户详情中打开“菲区支付”，为该账户创建 ChatGPT Plus、PH 地区、PHP 币种的 Checkout Session。
- 优先保存 Stripe 托管支付页；上游未返回托管页时降级保存 ChatGPT Checkout 地址。
- 每个账户保留最近 10 条支付链接及创建时间、有效期和来源，应用重启后仍可查看，无需重新请求。
- 支持一键复制链接和使用系统默认浏览器打开；应用只允许打开 HTTPS 的 ChatGPT / Stripe 支付域名。
- 生成链接只创建结账会话，不会自动提交付款。
