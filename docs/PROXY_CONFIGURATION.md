# 网络代理配置

设置页的“网络代理”统一适用于应用内 OpenAI 协议登录、ChatGPT 资料与额度请求、Checkout/Stripe 请求、ChatGPT 浏览器窗口、OAuth 授权、第三方登录接口、mail.com/GMX 移动 API 和普通 IMAP 取码。留空表示直连；本地登录服务、localhost 和 PostgreSQL 回环地址不会经过代理。

## 支持的格式

客户端会在保存前统一规范化地址，以下写法均可直接粘贴：

```text
http://host:port
https://host:port
socks://host:port
socks5://host:port
socks5h://host:port
socks4://host:port
sk5://host:port
user:password@host:port
host:port:username:password
host:port
```

支持的主要自动识别规则：

- `socks://`、`sk5://` 和 `socks5://` 统一为 SOCKS5；`socks4a://` 统一为 SOCKS4。
- 没有协议时，常见 SOCKS 端口 `1080/1081/10808/10809/10810/7891` 按 SOCKS5 处理，其余端口按 HTTP 处理。
- `http://base64(username:password)@host:port` 会自动解码为普通的认证 URL，并重新编码账号密码中的特殊字符。
- 支持 `base64url`、无尾部 `=` 的凭证和百分号编码凭证。
- 支持 Chromium 规则格式，例如 `http=127.0.0.1:7890;https=127.0.0.1:7890`。
- 可以识别代理标签、引号和首行粘贴内容。
- 未填写端口时，HTTP、HTTPS、SOCKS4/5 分别使用 `80/443/1080`。

## 自动识别本机代理

设置页的“自动识别”会依次检查：

1. 操作系统/Chromium 当前代理和 PAC 解析结果。
2. `HTTPS_PROXY`、`HTTP_PROXY`、`ALL_PROXY` 及其小写环境变量。
3. 当前输入值。
4. 常见本机代理端口：Clash/Mihomo、Clash Verge、v2rayN、Privoxy、Surge 和通用 HTTP/SOCKS5 端口。

找到候选后会实际访问 ChatGPT 登录端点，只有认证和连接都正常的代理才会被填入并保存。“测试连接”失败时也会自动尝试本机代理。

## 认证与协议说明

ChatGPT/OpenAI 使用 HTTPS。HTTP/HTTPS 代理必须支持 `CONNECT` 隧道。Chromium 请求会把认证信息从代理规则中拆出，通过代理认证回调提交；Python 请求和 IMAP 隧道也使用同一套规范化凭证。

SOCKS4/5 在 Chromium 侧会通过仅监听本机回环地址的临时适配器连接。适配器只转发到用户配置的 SOCKS 节点，解决 Chromium 不传递 SOCKS 用户名密码的问题；不会把节点暴露到局域网。

代理测试检查 ChatGPT Session 和登录端点；第三方登录模式还会检查第三方服务地址。节点出口 IP、地区和上游风控由供应商决定，客户端不会自动轮换远程节点。
