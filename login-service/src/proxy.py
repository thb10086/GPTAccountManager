"""Proxy URL normalization and protocol-level tunnel helpers.

The desktop app normally sends a canonical URL, but the bundled service is also
used by diagnostics and scripts. Keep this module self-contained so HTTP,
HTTPS, SOCKS4 and SOCKS5 behave the same in every entry point.
"""
from __future__ import annotations

import base64
import ipaddress
import socket
import ssl
from typing import Optional
from urllib.parse import quote, unquote, urlsplit


DEFAULT_PORTS = {
    "http": 80,
    "https": 443,
    "socks4": 1080,
    "socks5": 1080,
    "socks5h": 1080,
}
SCHEME_ALIASES = {
    "http": "http",
    "https": "https",
    "socks": "socks5",
    "socks5": "socks5",
    "socks5h": "socks5h",
    "sk5": "socks5",
    "socks4": "socks4",
    "socks4a": "socks4",
}
LOCAL_SOCKS_PORTS = {"1080", "1081", "10808", "10809", "10810", "7891"}


class ProxyError(ConnectionError):
    """Raised when the proxy URL or tunnel handshake is invalid."""


def _strip_decoration(value: str) -> str:
    text = value.lstrip("\ufeff").strip()
    lines = [
        line.strip()
        for line in text.splitlines()
        if line.strip() and not line.strip().startswith("#")
    ]
    text = lines[0] if lines else ""
    for prefix in ("proxy:", "proxy=", "代理:", "代理：", "代理="):
        if text.lower().startswith(prefix):
            text = text[len(prefix):].strip()
            break
    if len(text) >= 2 and text[0] == text[-1] and text[0] in "`\"'":
        text = text[1:-1].strip()
    return text


def _normalize_scheme(scheme: str) -> str:
    return SCHEME_ALIASES.get(scheme.lower(), scheme.lower())


def _infer_scheme(port: str) -> str:
    return "socks5" if port in LOCAL_SOCKS_PORTS else "http"


def _encode_authority(username: str, password: str) -> str:
    if not username and not password:
        return ""
    return (
        f"{quote(username, safe='')}:{quote(password, safe='')}@"
        if password
        else f"{quote(username, safe='')}@"
    )


def _split_credentials(username: str, password: str) -> tuple[str, str]:
    username = unquote(username)
    password = unquote(password)
    if not username or password:
        return username, password

    colon = username.find(":")
    if colon > 0 and colon < len(username) - 1:
        return username[:colon], username[colon + 1:]

    try:
        token = username.replace("-", "+").replace("_", "/")
        token += "=" * (-len(token) % 4)
        decoded = base64.b64decode(token, validate=True).decode("utf-8")
    except (ValueError, UnicodeDecodeError):
        return username, password
    colon = decoded.find(":")
    if 0 < colon < len(decoded) - 1:
        return decoded[:colon], decoded[colon + 1:]
    return username, password


def normalize_proxy_url(value: object) -> str:
    """Return a canonical proxy URL or an empty string for empty input.

    Supported vendor forms include scheme aliases, bare host:port,
    user:pass@host:port, base64(user:pass)@host:port and
    host:port:user:pass.
    """
    if value is None:
        return ""
    text = _strip_decoration(str(value))
    if not text:
        return ""

    rule = text
    marker = text.find("=")
    if "://" not in text and marker > 0:
        key = text[:marker].strip().lower()
        if key in {"http", "https", "socks", "socks4", "socks4a", "socks5", "socks5h"}:
            endpoint = text[marker + 1:].split(";", 1)[0].strip()
            text = f"{_normalize_scheme(key)}://{endpoint}"
    elif rule.startswith(("http=", "https=", "socks=", "socks4=", "socks5=", "socks5h=")):
        key, endpoint = rule.split("=", 1)
        text = f"{_normalize_scheme(key)}://{endpoint.strip()}"

    if "://" not in text:
        parts = text.split(":")
        if len(parts) == 4 and parts[1].isdigit():
            host, port, username, password = parts
            text = (
                f"{_infer_scheme(port)}://"
                f"{_encode_authority(unquote(username), unquote(password))}{host}:{port}"
            )
        elif "@" in text:
            endpoint = text.rsplit("@", 1)[-1]
            port = endpoint.rsplit(":", 1)[-1] if ":" in endpoint else ""
            text = f"{_infer_scheme(port)}://{text}"
        elif len(parts) <= 2 and parts[0]:
            port = parts[1] if len(parts) == 2 else ""
            text = f"{_infer_scheme(port)}://{text}"
        else:
            return text

    original_scheme, _, rest = text.partition("://")
    scheme = _normalize_scheme(original_scheme)
    if scheme not in DEFAULT_PORTS:
        return text
    try:
        parsed = urlsplit(f"{scheme}://{rest}")
        port = parsed.port or DEFAULT_PORTS[scheme]
        hostname = parsed.hostname or ""
    except ValueError:
        return text
    if not hostname:
        return text

    username, password = _split_credentials(parsed.username or "", parsed.password or "")
    if ":" in hostname:
        hostname = f"[{hostname}]"
    path = "" if parsed.path == "/" else parsed.path
    return (
        f"{scheme}://{_encode_authority(username, password)}"
        f"{hostname}:{port}{path}"
        f"{'?' + parsed.query if parsed.query else ''}"
        f"{'#' + parsed.fragment if parsed.fragment else ''}"
    )


def to_curl_proxy_url(value: object) -> str:
    """Match the desktop/IMAP SOCKS5 policy: resolve target names at the proxy.

    curl's socks5:// resolves locally, unlike Chromium and our SOCKS bridge.
    With a Fake-IP DNS client that can send 198.18.x.x to a remote proxy.
    Keep the saved URL stable; adapt only the curl transport representation.
    """
    proxy = normalize_proxy_url(value)
    if proxy.startswith("socks5://"):
        return "socks5h://" + proxy[len("socks5://"):]
    return proxy


def describe_proxy_route(value: object) -> str:
    """Describe the selected route without disclosing proxy credentials."""
    proxy = to_curl_proxy_url(value)
    if not proxy:
        return "未配置应用代理"
    try:
        parsed = urlsplit(proxy)
        if not parsed.hostname or parsed.scheme not in DEFAULT_PORTS:
            return "代理配置无效"
        host = parsed.hostname
        if ":" in host:
            host = f"[{host}]"
        label = "SOCKS5" if parsed.scheme == "socks5h" else parsed.scheme.upper()
        dns = "（代理解析域名）" if parsed.scheme == "socks5h" else ""
        return f"{label} {host}:{parsed.port or DEFAULT_PORTS[parsed.scheme]}{dns}"
    except ValueError:
        return "代理配置无效"


def _recv_exact(sock: socket.socket, size: int) -> bytes:
    data = bytearray()
    while len(data) < size:
        chunk = sock.recv(size - len(data))
        if not chunk:
            raise ProxyError("代理服务器提前关闭了连接")
        data.extend(chunk)
    return bytes(data)


def _target_authority(host: str, port: int) -> str:
    return f"[{host}]:{port}" if ":" in host and not host.startswith("[") else f"{host}:{port}"


def _open_http_tunnel(
    parsed,
    target_host: str,
    target_port: int,
    timeout: float,
) -> socket.socket:
    proxy_host = parsed.hostname or ""
    proxy_port = parsed.port or DEFAULT_PORTS[parsed.scheme]
    raw = socket.create_connection((proxy_host, proxy_port), timeout=timeout)
    try:
        sock = raw
        if parsed.scheme == "https":
            sock = ssl.create_default_context().wrap_socket(raw, server_hostname=proxy_host)
        authority = _target_authority(target_host, target_port)
        headers = [
            f"CONNECT {authority} HTTP/1.1",
            f"Host: {authority}",
            "Proxy-Connection: Keep-Alive",
        ]
        username = unquote(parsed.username or "")
        password = unquote(parsed.password or "")
        if username or password:
            token = base64.b64encode(f"{username}:{password}".encode("utf-8")).decode("ascii")
            headers.append(f"Proxy-Authorization: Basic {token}")
        sock.sendall(("\r\n".join(headers) + "\r\n\r\n").encode("ascii"))

        response = bytearray()
        while b"\r\n\r\n" not in response and len(response) < 32_768:
            chunk = sock.recv(4096)
            if not chunk:
                break
            response.extend(chunk)
        first_line = bytes(response).split(b"\r\n", 1)[0].decode("iso-8859-1", "replace")
        parts = first_line.split()
        if len(parts) < 2 or parts[1] != "200":
            raise ProxyError(f"HTTP 代理 CONNECT 失败：{first_line or '没有响应'}")
        return sock
    except Exception:
        raw.close()
        raise


def _open_socks5_tunnel(
    parsed,
    target_host: str,
    target_port: int,
    timeout: float,
) -> socket.socket:
    proxy_host = parsed.hostname or ""
    proxy_port = parsed.port or DEFAULT_PORTS[parsed.scheme]
    sock = socket.create_connection((proxy_host, proxy_port), timeout=timeout)
    username = unquote(parsed.username or "")
    password = unquote(parsed.password or "")
    try:
        methods = b"\x00\x02" if username or password else b"\x00"
        sock.sendall(b"\x05" + bytes([len(methods)]) + methods)
        version, method = _recv_exact(sock, 2)
        if version != 5 or method == 0xFF:
            raise ProxyError("SOCKS5 代理不接受当前认证方式")
        if method == 2:
            user_bytes = username.encode("utf-8")
            pass_bytes = password.encode("utf-8")
            if len(user_bytes) > 255 or len(pass_bytes) > 255:
                raise ProxyError("SOCKS5 用户名或密码过长")
            sock.sendall(b"\x01" + bytes([len(user_bytes)]) + user_bytes + bytes([len(pass_bytes)]) + pass_bytes)
            _, status = _recv_exact(sock, 2)
            if status != 0:
                raise ProxyError("SOCKS5 用户名或密码被拒绝")

        try:
            address = ipaddress.ip_address(target_host)
        except ValueError:
            encoded_host = target_host.encode("idna")
            if len(encoded_host) > 255:
                raise ProxyError("SOCKS5 目标主机名过长")
            destination = b"\x03" + bytes([len(encoded_host)]) + encoded_host
        else:
            destination = (b"\x01" if address.version == 4 else b"\x04") + address.packed
        sock.sendall(b"\x05\x01\x00" + destination + target_port.to_bytes(2, "big"))
        version, reply, _, address_type = _recv_exact(sock, 4)
        if version != 5 or reply != 0:
            raise ProxyError(f"SOCKS5 连接目标失败（状态 {reply}）")
        if address_type == 1:
            _recv_exact(sock, 4)
        elif address_type == 4:
            _recv_exact(sock, 16)
        elif address_type == 3:
            _recv_exact(sock, _recv_exact(sock, 1)[0])
        else:
            raise ProxyError("SOCKS5 返回了未知地址类型")
        _recv_exact(sock, 2)
        return sock
    except Exception:
        sock.close()
        raise


def _open_socks4_tunnel(
    parsed,
    target_host: str,
    target_port: int,
    timeout: float,
) -> socket.socket:
    proxy_host = parsed.hostname or ""
    proxy_port = parsed.port or DEFAULT_PORTS[parsed.scheme]
    sock = socket.create_connection((proxy_host, proxy_port), timeout=timeout)
    try:
        target_ip = socket.gethostbyname(target_host)
        user_id = unquote(parsed.username or "").encode("utf-8")
        request = b"\x04\x01" + target_port.to_bytes(2, "big") + socket.inet_aton(target_ip) + user_id + b"\x00"
        sock.sendall(request)
        reply = _recv_exact(sock, 8)
        if reply[1] != 90:
            raise ProxyError(f"SOCKS4 连接目标失败（状态 {reply[1]}）")
        return sock
    except Exception:
        sock.close()
        raise


def open_proxy_tunnel(
    proxy_url: str,
    target_host: str,
    target_port: int,
    timeout: float = 30,
) -> socket.socket:
    """Open a tunnel to target_host:target_port through any supported proxy."""
    normalized = normalize_proxy_url(proxy_url)
    if not normalized:
        raise ProxyError("代理地址为空")
    parsed = urlsplit(normalized)
    if parsed.scheme not in DEFAULT_PORTS or not parsed.hostname:
        raise ProxyError("代理地址格式不正确")
    if parsed.scheme in {"http", "https"}:
        return _open_http_tunnel(parsed, target_host, target_port, timeout)
    if parsed.scheme in {"socks5", "socks5h"}:
        return _open_socks5_tunnel(parsed, target_host, target_port, timeout)
    return _open_socks4_tunnel(parsed, target_host, target_port, timeout)
