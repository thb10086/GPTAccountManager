# GPT Account Manager

面向 ChatGPT 账户运营的 Electron 桌面工作台。系统遵循“导入时获取一次、后续本地读取”的缓存优先原则，统一完成账户导入、信息查看、充值 Token 生成与独立浏览器登录。

## 业务闭环

1. 批量粘贴 `email----password`。
2. 系统调用登录服务获取 `accessToken`、`refreshCookie` 与平台 API Key。
3. 导入过程中并行获取 ChatGPT 基础信息和套餐信息，并解析 JWT 作为降级数据源。
4. 系统立即生成充值工具可直接使用的 Session JSON。
5. 完整账户快照通过 Electron `safeStorage` 加密并保存到本机用户数据目录。
6. 后续查看账户、复制充值 Token 均读取本地缓存，不再调用信息接口。
7. 用户可以显式点击“重新获取”刷新缓存，或打开账户隔离且已经写入登录 Cookie 的 ChatGPT 窗口。

## 已实现功能

- 批量导入、导入时创建/选择分组、格式校验、进度、失败原因和完整重复账户跳过
- 大批量导入按账号数分片并受控并发，默认每批 25 个、2 批并发；可在“设置”中调整并发批次、每批数量和重试次数
- 取消导入会通过 IPC AbortController 真正中断主进程中的登录与信息请求，未完成账户会明确标记为已取消
- 仅对超时、限流、5xx 和网络中断等临时错误做批量重试；密码错误等明确失败不重复请求，整批异常也不会放大为数百个单账户请求
- 导入结果按 500ms 合并加密落盘，减少大批量导入时的磁盘等待；结束时强制提交最终快照
- 账户搜索、分组筛选以及可用/待处理状态筛选
- 编辑账户别名、所属分组、运营备注和本地保存的密码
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
- 登录、账户信息与支付请求统一使用 Electron Chromium 网络栈，兼容安装环境的系统代理、DNS 和证书配置，并提供可操作的网络错误分类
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

- 当前导入目标是 ChatGPT Web 会话，接口输出 `web.accessToken` 与 `web.refreshCookie`；`platform.apiKey` 是可能附带的凭证，不代表当前登录目标是 Platform。
- 桌面客户端通过 HTTP 调用 Relogin 服务，但服务端内部是纯协议还是浏览器自动化并未对客户端公开。
- 已有 OAuth Refresh Token 时可通过纯协议换取 Access Token；只有邮箱密码时通常还涉及 OTP、Sentinel 与风控，不应把两类流程视为等价。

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
npm run electron:dev
```

`npm run electron:dev` 会同时启动 Vite 和 Electron。开发窗口支持热更新。

```bash
npm run typecheck
npm run build
npm run package
```

- `build`：类型检查并生成前端和 Electron 主进程产物
- `package`：在 build 基础上生成 Windows 安装包

## 接口配置

默认沿用项目原有登录服务。也可以在启动前通过环境变量覆盖：

```powershell
$env:GPT_RELOGIN_ENDPOINT = "https://your-service.example/api/relogin"
$env:GPT_RELOGIN_API_KEY = "your-api-key"
npm run electron:dev
```

账户数据保存在 Electron 的 `app.getPath('userData')/accounts.secure`。支持系统安全存储时，文件内容由操作系统用户级密钥加密。

## 菲律宾区支付链接

- 在账户详情中打开“菲区支付”，为该账户创建 ChatGPT Plus、PH 地区、PHP 币种的 Checkout Session。
- 优先保存 Stripe 托管支付页；上游未返回托管页时降级保存 ChatGPT Checkout 地址。
- 每个账户保留最近 10 条支付链接及创建时间、有效期和来源，应用重启后仍可查看，无需重新请求。
- 支持一键复制链接和使用系统默认浏览器打开；应用只允许打开 HTTPS 的 ChatGPT / Stripe 支付域名。
- 生成链接只创建结账会话，不会自动提交付款。
