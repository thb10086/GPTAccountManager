"""Transport regressions: SOCKS DNS on the wire and safe failure reporting."""
from concurrent.futures import ThreadPoolExecutor
import socket
from unittest.mock import Mock

from curl_cffi import CurlError, requests
import pytest

from src.email_otp.mailcom_client import MailComApiClient
from src.openai_auth.auth_client import AuthHttpClient, AuthNetworkError


def _read_exact(connection, count):
    data = b""
    while len(data) < count:
        part = connection.recv(count - len(data))
        if not part:
            raise AssertionError("SOCKS connection closed before request")
        data += part
    return data


@pytest.mark.parametrize("kind", ["openai", "mailbox"])
def test_socks5_sends_hostname_to_proxy_even_when_local_dns_cannot_resolve(kind, monkeypatch):
    # A .invalid name cannot resolve locally. This succeeds through the SOCKS
    # greeting only if curl sends the domain to the proxy (ATYP=3), not an IP.
    monkeypatch.setenv("NO_PROXY", "")
    monkeypatch.setenv("no_proxy", "")
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen(1)
        listener.settimeout(5)
        proxy = f"socks5://127.0.0.1:{listener.getsockname()[1]}"

        def capture_destination():
            connection, _ = listener.accept()
            with connection:
                connection.settimeout(5)
                greeting = _read_exact(connection, 2)
                _read_exact(connection, greeting[1])
                connection.sendall(b"\x05\x00")
                header = _read_exact(connection, 4)
                assert header == b"\x05\x01\x00\x03"
                host = _read_exact(connection, _read_exact(connection, 1)[0]).decode()
                port = int.from_bytes(_read_exact(connection, 2), "big")
                # No external connection is made. Reject after recording the target.
                connection.sendall(b"\x05\x05\x00\x01\x00\x00\x00\x00\x00\x00")
                return host, port

        with ThreadPoolExecutor(max_workers=1) as pool:
            destination = pool.submit(capture_destination)
            url = "https://unresolvable-login.invalid/"
            if kind == "openai":
                with AuthHttpClient(proxy, timeout=3) as client:
                    with pytest.raises(AuthNetworkError):
                        client.get(url)
            else:
                client = MailComApiClient.__new__(MailComApiClient)
                client.proxy, client.timeout = proxy, 3
                with requests.Session() as session:
                    client._session = session
                    with pytest.raises(CurlError):
                        client._get(url, headers={})
            assert destination.result(timeout=5) == ("unresolvable-login.invalid", 443)


@pytest.mark.parametrize("method", ["GET", "POST"])
@pytest.mark.parametrize("code,reason", [(35, "TLS 握手"), (60, "证书校验"), (28, "超时")])
def test_transport_error_is_actionable_redacted_and_not_replayed(method, code, reason):
    with AuthHttpClient("socks5://private-user:secret@proxy.example:1080") as client:
        client._session.request = Mock(side_effect=CurlError("raw secret /?token=private-token", code))
        with pytest.raises(AuthNetworkError) as caught:
            if method == "GET":
                client.get("https://chatgpt.com/api/auth/providers?token=private-token")
            else:
                client.post("https://chatgpt.com/api/auth/signin/openai", data={"password": "secret"})
        message = str(caught.value)
        assert reason in message
        assert "chatgpt.com" in message
        assert "proxy.example:1080" in message
        assert f"curl {code}" in message
        assert all(secret not in message for secret in ("private-user", "private-token", "secret"))
        assert client._session.request.call_count == 1
        assert client._session.request.call_args.kwargs["proxies"]["https"].startswith("socks5h://")
