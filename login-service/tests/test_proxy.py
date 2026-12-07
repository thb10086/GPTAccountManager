import base64

from src.proxy import describe_proxy_route, normalize_proxy_url, to_curl_proxy_url


def test_normalizes_scheme_aliases_and_bare_endpoints() -> None:
    assert normalize_proxy_url("socks://user:pass@proxy.example:1080") == (
        "socks5://user:pass@proxy.example:1080"
    )
    assert normalize_proxy_url("socks4a://proxy.example:1080") == (
        "socks4://proxy.example:1080"
    )
    assert normalize_proxy_url("127.0.0.1:10808") == "socks5://127.0.0.1:10808"
    assert normalize_proxy_url("proxy.example:8080") == "http://proxy.example:8080"
    assert normalize_proxy_url("user:pass@proxy.example:8080") == (
        "http://user:pass@proxy.example:8080"
    )


def test_decodes_combined_base64_credentials() -> None:
    token = base64.b64encode(b"user:p@ss").decode("ascii")
    assert normalize_proxy_url(f"http://{token}@proxy.example:8080") == (
        "http://user:p%40ss@proxy.example:8080"
    )


def test_accepts_vendor_four_part_format_and_default_ports() -> None:
    assert normalize_proxy_url("proxy.example:8080:user:p%40ss") == (
        "http://user:p%40ss@proxy.example:8080"
    )
    assert normalize_proxy_url("http://proxy.example") == "http://proxy.example:80"
    assert normalize_proxy_url("https://proxy.example") == "https://proxy.example:443"


def test_strips_copy_decorations_and_rule_style_values() -> None:
    assert normalize_proxy_url('Proxy: "http://proxy.example:8080"') == (
        "http://proxy.example:8080"
    )
    assert normalize_proxy_url("http=proxy.example:8080;https=proxy.example:8080") == (
        "http://proxy.example:8080"
    )


def test_curl_uses_proxy_dns_without_changing_saved_socks_url() -> None:
    saved = normalize_proxy_url("socks://user:p%40ss@proxy.example:1080")
    assert saved == "socks5://user:p%40ss@proxy.example:1080"
    assert to_curl_proxy_url(saved) == "socks5h://user:p%40ss@proxy.example:1080"
    assert to_curl_proxy_url("socks5h://proxy.example:1080") == "socks5h://proxy.example:1080"
    assert to_curl_proxy_url("http://proxy.example:8080") == "http://proxy.example:8080"
    assert to_curl_proxy_url(None) == ""


def test_proxy_route_description_never_discloses_authentication() -> None:
    route = describe_proxy_route("socks5://sensitive-user:p%40ss@proxy.example:1080")
    assert route == "SOCKS5 proxy.example:1080（代理解析域名）"
    assert "sensitive-user" not in route
    assert "p%40ss" not in route
    assert describe_proxy_route(None) == "未配置应用代理"
    assert describe_proxy_route("http://user:secret@proxy.example:bad") == "代理配置无效"
