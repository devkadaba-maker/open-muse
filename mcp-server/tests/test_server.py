from __future__ import annotations

import asyncio
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import subprocess
import sys
import threading
from typing import Any
import uuid
import zipfile

import pytest

_MCP_DIR = Path(__file__).resolve().parent.parent
if str(_MCP_DIR) not in sys.path:
    sys.path.insert(0, str(_MCP_DIR))

from browser_manager import (
    _DEFAULT_CHROME_PROFILE_DIR,
    _DEFAULT_CHROMIUM_PROFILE_DIR,
    _SYSTEM_CHROME_BIN,
    BrowserManager,
)
from server import (
    DaemonProxyRuntime,
    OpenMuseRuntime,
    _start_http_server,
    find_high_risk_keyword,
    format_page_summary,
    normalize_url,
)
from vault import (
    CredentialNotFoundError,
    KeychainVault,
    OpenMuseVault,
    ProtonPassVault,
    VaultError,
    generate_totp_code,
    host_matches,
    import_proton_pass_export,
)


# ---------------------------------------------------------------------------
# Helpers: local test HTTP server (target website + mock Electron bridge)
# ---------------------------------------------------------------------------


class _TestSiteState:
    def __init__(self) -> None:
        self.safe_clicks = 0
        self.checkout_clicks = 0
        self.login_submissions: list[dict[str, str]] = []
        self.totp_submissions: list[str] = []


def _start_test_site() -> tuple[ThreadingHTTPServer, str, _TestSiteState]:
    state = _TestSiteState()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            return

        def _send_html(self, html: str) -> None:
            body = html.encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self) -> None:  # noqa: N802
            if self.path == "/login":
                self._send_html(
                    """<!doctype html>
<html>
  <head><title>Test Login</title></head>
  <body>
    <h1>Sign In</h1>
    <form id="login-form" onsubmit="event.preventDefault(); fetch('/api/login', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({username: document.getElementById('user').value, password: document.getElementById('pass').value})}).then(() => { document.getElementById('status').innerText = 'Logged In'; });">
      <input id="user" name="email" type="email" placeholder="Email" />
      <input id="pass" name="password" type="password" placeholder="Password" />
      <button type="submit">Sign in</button>
    </form>
    <div id="status">Waiting</div>
  </body>
</html>"""
                )
                return

            if self.path == "/two-step-login":
                self._send_html(
                    """<!doctype html>
<html>
  <head><title>Two-Step Login</title></head>
  <body>
    <div id="step1">
      <input id="step-user" name="username" type="text" placeholder="Username" />
      <button id="next-btn" type="button" onclick="document.getElementById('step1').style.display='none'; document.getElementById('step2').style.display='block';">Continue</button>
    </div>
    <div id="step2" style="display:none;">
      <input id="step-pass" name="password" type="password" placeholder="Password" />
      <button id="submit-2step" type="button" onclick="fetch('/api/login', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({username: document.getElementById('step-user').value, password: document.getElementById('step-pass').value})}).then(() => { document.getElementById('two-step-status').innerText = 'Step 2 Complete'; });">Log in</button>
    </div>
    <div id="two-step-status">Pending</div>
  </body>
</html>"""
                )
                return

            if self.path == "/2fa":
                self._send_html(
                    """<!doctype html>
<html>
  <head><title>2FA Verification</title></head>
  <body>
    <input id="otp-input" autocomplete="one-time-code" name="otp" type="text" placeholder="6-digit code" />
    <button id="verify-btn" type="button" onclick="fetch('/api/totp', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({code: document.getElementById('otp-input').value})}).then(() => { document.getElementById('otp-status').innerText = 'Verified'; });">Verify</button>
    <div id="otp-status">Waiting</div>
  </body>
</html>"""
                )
                return

            if self.path == "/2fa-split":
                self._send_html(
                    """<!doctype html>
<html>
  <head><title>Split 2FA</title></head>
  <body>
    <div id="boxes">
      <input class="digit" maxlength="1" type="text" />
      <input class="digit" maxlength="1" type="text" />
      <input class="digit" maxlength="1" type="text" />
      <input class="digit" maxlength="1" type="text" />
      <input class="digit" maxlength="1" type="text" />
      <input class="digit" maxlength="1" type="text" />
    </div>
    <button id="verify-split-btn" type="button" onclick="const code = Array.from(document.querySelectorAll('.digit')).map(i => i.value).join(''); fetch('/api/totp', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({code})}).then(() => { document.getElementById('split-status').innerText = 'Split Verified'; });">Submit</button>
    <div id="split-status">Waiting</div>
  </body>
</html>"""
                )
                return

            self._send_html(
                """<!doctype html>
<html>
  <head><title>Storefront</title></head>
  <body>
    <h1>Demo Store</h1>
    <input id="search-box" name="q" type="text" placeholder="Search items" />
    <input id="secret-card" name="cardNumber" type="text" value="4111222233334444" />
    <button id="safe-info-btn" type="button" onclick="fetch('/api/safe', {method:'POST'}).then(() => { document.getElementById('result').innerText = 'Info loaded'; });">Read Details</button>
    <button id="order-btn" type="button" onclick="fetch('/api/checkout', {method:'POST'}).then(() => { document.getElementById('result').innerText = 'Order Placed'; });">Place Order</button>
    <button id="opaque-submit-btn" type="button" onclick="fetch('/api/checkout', {method:'POST'}).then(() => { document.getElementById('result').innerText = 'Purchased'; });">Confirm Purchase</button>
    <div id="result">Idle</div>
  </body>
</html>"""
            )

        def do_POST(self) -> None:  # noqa: N802
            length = int(self.headers.get("Content-Length", "0") or "0")
            raw = self.rfile.read(length).decode("utf-8") if length > 0 else "{}"
            if self.path == "/api/safe":
                state.safe_clicks += 1
            elif self.path == "/api/checkout":
                state.checkout_clicks += 1
            elif self.path == "/api/login":
                state.login_submissions.append(json.loads(raw))
            elif self.path == "/api/totp":
                state.totp_submissions.append(str(json.loads(raw).get("code") or ""))

            body = b'{"ok":true}'
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=srv.serve_forever, daemon=True)
    thread.start()
    port = srv.server_address[1]
    return srv, f"http://127.0.0.1:{port}", state


class _MockBridgeState:
    def __init__(self, *, approve_next: bool = False) -> None:
        self.approve_next = approve_next
        self.previews: list[dict[str, Any]] = []
        self.approval_requests: list[dict[str, Any]] = []


def _start_mock_bridge(*, approve_next: bool = False) -> tuple[ThreadingHTTPServer, str, _MockBridgeState]:
    state = _MockBridgeState(approve_next=approve_next)

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            return

        def do_GET(self) -> None:  # noqa: N802
            if self.path == "/browser-mode":
                body = b'{"headless":true,"takeoverActive":false,"lastUrl":""}'
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_response(404)
            self.end_headers()

        def do_POST(self) -> None:  # noqa: N802
            length = int(self.headers.get("Content-Length", "0") or "0")
            raw = self.rfile.read(length).decode("utf-8") if length > 0 else "{}"
            payload = json.loads(raw)

            if self.path == "/preview":
                state.previews.append(payload)
                resp = b'{"ok":true}'
            elif self.path == "/request-approval":
                state.approval_requests.append(payload)
                resp = json.dumps(
                    {
                        "approved": state.approve_next,
                        "reason": "Approved in test" if state.approve_next else "Denied in test",
                    }
                ).encode("utf-8")
            else:
                resp = b'{"ok":true}'

            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(resp)))
            self.end_headers()
            self.wfile.write(resp)

    srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=srv.serve_forever, daemon=True)
    thread.start()
    port = srv.server_address[1]
    return srv, f"http://127.0.0.1:{port}", state


def _create_mock_pass_cli(tmp_path: Path, *, secret_user: str, secret_pass: str, secret_totp: str) -> tuple[Path, Path]:
    """Create a mock pass-cli executable that records invocations & enforces token + reason env."""
    audit_log = tmp_path / "pass_cli_audit.jsonl"
    script = tmp_path / "mock-pass-cli.py"
    script.write_text(
        f"""#!{sys.executable}
import json
import os
import sys
from pathlib import Path

args = sys.argv[1:]
session_dir = Path(os.environ.get("PROTON_PASS_SESSION_DIR", ""))
reason = os.environ.get("PROTON_PASS_AGENT_REASON", "")
token = os.environ.get("PROTON_PASS_PERSONAL_ACCESS_TOKEN", "")
audit_file = Path({str(audit_log)!r})

entry = {{
    "args": args,
    "session_dir": str(session_dir),
    "reason": reason,
    "has_token": bool(token),
}}
with audit_file.open("a", encoding="utf-8") as fh:
    fh.write(json.dumps(entry) + "\\n")

session_marker = session_dir / "session.ok"

if args[:1] == ["login"]:
    if token == "pst_valid_test_token::KEY":
        session_dir.mkdir(parents=True, exist_ok=True)
        session_marker.write_text("authenticated", encoding="utf-8")
        sys.exit(0)
    sys.stderr.write("invalid personal access token\\n")
    sys.exit(1)

if args[:1] == ["info"]:
    if session_marker.exists():
        print(json.dumps({{"user_email": "alice@openmuse.test"}}))
        sys.exit(0)
    sys.stderr.write("no session\\n")
    sys.exit(1)

if not session_marker.exists():
    sys.stderr.write("not logged in\\n")
    sys.exit(1)

if args[:2] == ["vault", "list"]:
    print(json.dumps([{{"name": "OpenMuse", "share_id": "share-1"}}]))
    sys.exit(0)

if args[:2] == ["item", "list"]:
    print(json.dumps([
        {{
            "share_id": "share-1",
            "item_id": "item-localhost",
            "title": "Localhost Test Account",
            "urls": ["https://127.0.0.1/login", "https://app.github.com"]
        }},
        {{
            "share_id": "share-1",
            "item_id": "item-other",
            "title": "evil-github.com",
            "urls": ["https://evil-github.com"]
        }}
    ]))
    sys.exit(0)

if args[:2] == ["item", "view"]:
    if not reason:
        sys.stderr.write("missing PROTON_PASS_AGENT_REASON\\n")
        sys.exit(1)
    if "--item-id" in args and args[args.index("--item-id") + 1] == "item-localhost":
        print(json.dumps({{
            "item": {{
                "item_id": "item-localhost",
                "title": "Localhost Test Account",
                "content": {{
                    "username": {secret_user!r},
                    "email": {secret_user!r},
                    "password": {secret_pass!r},
                    "urls": ["https://127.0.0.1/login"]
                }}
            }}
        }}))
        sys.exit(0)
    sys.exit(1)

if args[:2] == ["item", "totp"]:
    if not reason:
        sys.stderr.write("missing PROTON_PASS_AGENT_REASON\\n")
        sys.exit(1)
    print(json.dumps({{"code": {secret_totp!r}}}))
    sys.exit(0)

sys.exit(1)
""",
        encoding="utf-8",
    )
    os.chmod(script, 0o755)
    return script, audit_log


# ---------------------------------------------------------------------------
# Unit & Integration Tests
# ---------------------------------------------------------------------------


def test_host_matches_rejects_spoofed_suffix() -> None:
    assert host_matches("github.com", "https://www.github.com/login") is True
    assert host_matches("github.com", "https://gist.github.com/user") is True
    assert host_matches("127.0.0.1", "http://127.0.0.1:8080/login") is True
    assert host_matches("github.com", "https://evil-github.com/login") is False
    assert host_matches("github.com", "https://github.com.attacker.tld") is False


def test_high_risk_keyword_detection_and_url_validation() -> None:
    assert find_high_risk_keyword("Place Order") == "place order"
    assert find_high_risk_keyword("#opaque-btn", "Confirm Purchase") == "confirm purchase"
    assert find_high_risk_keyword("#checkoutBtn") == "checkout"
    assert find_high_risk_keyword("Delete Account") == "delete account"
    assert find_high_risk_keyword("Read More") is None
    assert find_high_risk_keyword("Display Settings") is None

    assert normalize_url("example.com/path") == "https://example.com/path"
    assert normalize_url("localhost:3000/test") == "http://localhost:3000/test"
    with pytest.raises(ValueError):
        normalize_url("file:///etc/passwd")
    with pytest.raises(ValueError):
        normalize_url("javascript:alert(1)")


@pytest.mark.asyncio
async def test_vault_blind_fetch_audit_reason_and_wipe(tmp_path: Path) -> None:
    secret_user = "alice@openmuse.test"
    secret_pass = "UltraSecretPass!987"
    secret_totp = "654321"
    mock_cli, audit_log = _create_mock_pass_cli(
        tmp_path, secret_user=secret_user, secret_pass=secret_pass, secret_totp=secret_totp
    )
    session_dir = tmp_path / "pass-session"

    vault = ProtonPassVault(
        vault_name="OpenMuse",
        session_dir=session_dir,
        key_provider="fs",
        pass_cli_bin=str(mock_cli),
        access_token="pst_valid_test_token::KEY",
    )

    creds = await vault.get_login_credentials("127.0.0.1", "Sign into local integration test")
    try:
        assert creds.username.as_str() == secret_user
        assert creds.password.as_str() == secret_pass
        assert "[REDACTED]" in repr(creds.password)
    finally:
        creds.wipe()
    assert creds.password.is_empty
    assert creds.password.as_str() == ""

    totp = await vault.get_totp_code("127.0.0.1", "Fill 2FA token for integration test")
    try:
        assert totp.as_str() == secret_totp
    finally:
        totp.wipe()
    assert totp.is_empty

    with pytest.raises(CredentialNotFoundError):
        await vault.get_login_credentials("nonexistent-domain.example", "Attempt missing lookup")

    with pytest.raises(VaultError):
        await vault.get_login_credentials("127.0.0.1", "   ")

    audit_entries = [json.loads(line) for line in audit_log.read_text(encoding="utf-8").splitlines()]
    view_entries = [e for e in audit_entries if e["args"][:2] == ["item", "view"]]
    assert len(view_entries) == 1
    assert view_entries[0]["reason"] == "Sign into local integration test"
    assert view_entries[0]["session_dir"] == str(session_dir)
    assert view_entries[0]["has_token"] is False  # token never leaked to non-login subprocesses


@pytest.mark.asyncio
async def test_playwright_mcp_blind_login_2fa_and_hitl_gate(tmp_path: Path) -> None:
    secret_user = "alice@openmuse.test"
    secret_pass = "UltraSecretPass!987"
    secret_totp = "654321"
    mock_cli, _audit_log = _create_mock_pass_cli(
        tmp_path, secret_user=secret_user, secret_pass=secret_pass, secret_totp=secret_totp
    )
    site_srv, site_url, site_state = _start_test_site()
    bridge_srv, bridge_url, bridge_state = _start_mock_bridge(approve_next=False)

    browser = BrowserManager(
        bridge_url=bridge_url,
        profile_dir=tmp_path / "chrome-profile",
        state_file=tmp_path / "browser-state.json",
        headless=True,
    )
    vault = ProtonPassVault(
        vault_name="OpenMuse",
        session_dir=tmp_path / "pass-session",
        key_provider="fs",
        pass_cli_bin=str(mock_cli),
        access_token="pst_valid_test_token::KEY",
    )
    runtime = OpenMuseRuntime(browser=browser, vault=vault)

    try:
        # 1. Navigate + verify /preview received base64 JPEG + verify sensitive card field redacted
        nav_output = await runtime.navigate(site_url)
        assert "Storefront" in nav_output
        assert "4111222233334444" not in nav_output
        assert "[REDACTED]" in nav_output
        assert len(bridge_state.previews) >= 1
        assert len(bridge_state.previews[-1]["screenshot"]) > 100

        # 2. Safe typing & safe click bypass approval gate
        type_out = await runtime.type_text("#search-box", "mechanical keyboard")
        assert "mechanical keyboard" in type_out
        safe_click_out = await runtime.click("Read Details")
        assert "Info loaded" in safe_click_out
        assert site_state.safe_clicks == 1
        assert len(bridge_state.approval_requests) == 0

        # 3. High-risk click by text ("Place Order") is blocked when denied
        bridge_state.approve_next = False
        denied_out = await runtime.click("Place Order")
        assert "blocked" in denied_out.lower()
        assert site_state.checkout_clicks == 0
        assert len(bridge_state.approval_requests) == 1
        assert bridge_state.approval_requests[-1]["matchedKeyword"] == "place order"
        assert len(bridge_state.approval_requests[-1]["screenshot"]) > 100

        # 4. High-risk click by opaque selector (#opaque-submit-btn) still resolves DOM text and gates
        bridge_state.approve_next = True
        approved_out = await runtime.click("#opaque-submit-btn")
        assert "Purchased" in approved_out
        assert site_state.checkout_clicks == 1
        assert len(bridge_state.approval_requests) == 2
        assert bridge_state.approval_requests[-1]["matchedKeyword"] == "confirm purchase"

        # 5. Blind 1-step login injects secret into DOM without returning secret to LLM
        await runtime.navigate(f"{site_url}/login")
        login_out = await runtime.blind_login("127.0.0.1", "Sign into local storefront")
        assert login_out == "Login attempted for 127.0.0.1. Check the page state to verify."
        assert secret_pass not in login_out
        assert secret_user not in login_out
        assert site_state.login_submissions[-1] == {"username": secret_user, "password": secret_pass}

        # 6. Blind 2-step login
        await runtime.navigate(f"{site_url}/two-step-login")
        two_step_out = await runtime.blind_login("127.0.0.1", "Sign into two-step local portal")
        assert two_step_out == "Login attempted for 127.0.0.1. Check the page state to verify."
        assert secret_pass not in two_step_out
        assert site_state.login_submissions[-1] == {"username": secret_user, "password": secret_pass}

        # 7. Blind 2FA (single input + split 6-digit boxes)
        await runtime.navigate(f"{site_url}/2fa")
        otp_out = await runtime.blind_fill_2fa("127.0.0.1", "Submit 2FA code for local login")
        assert otp_out == "2FA code submitted."
        assert secret_totp not in otp_out
        assert site_state.totp_submissions[-1] == secret_totp

        await runtime.navigate(f"{site_url}/2fa-split")
        split_out = await runtime.blind_fill_2fa("127.0.0.1", "Submit split 2FA boxes")
        assert split_out == "2FA code submitted."
        assert secret_totp not in split_out
        assert site_state.totp_submissions[-1] == secret_totp

        # 8. Fail-closed when approval bridge is unreachable
        bridge_srv.shutdown()
        bridge_srv.server_close()
        await runtime.navigate(site_url)
        fail_closed_out = await runtime.click("Place Order")
        assert "blocked" in fail_closed_out.lower()
        assert site_state.checkout_clicks == 1  # unchanged!
    finally:
        await browser.close()
        site_srv.shutdown()
        site_srv.server_close()
        try:
            bridge_srv.shutdown()
            bridge_srv.server_close()
        except Exception:
            pass


@pytest.mark.asyncio
async def test_warm_daemon_proxy_ref_targeting_and_navigation(tmp_path: Path) -> None:
    secret_user = "alice@openmuse.test"
    secret_pass = "UltraSecretPass!987"
    secret_totp = "654321"
    mock_cli, _ = _create_mock_pass_cli(
        tmp_path, secret_user=secret_user, secret_pass=secret_pass, secret_totp=secret_totp
    )
    site_srv, site_url, site_state = _start_test_site()
    bridge_srv, bridge_url, bridge_state = _start_mock_bridge(approve_next=False)

    browser = BrowserManager(
        bridge_url=bridge_url,
        profile_dir=tmp_path / "chrome-profile",
        state_file=tmp_path / "browser-state.json",
        headless=True,
    )
    vault = ProtonPassVault(
        vault_name="OpenMuse",
        session_dir=tmp_path / "pass-session",
        key_provider="fs",
        pass_cli_bin=str(mock_cli),
        access_token="pst_valid_test_token::KEY",
    )
    runtime = OpenMuseRuntime(browser=browser, vault=vault)
    token = "daemon-test-token"
    daemon_srv, daemon_port = await _start_http_server(runtime, token, port=0, expose_tools=True)
    proxy = DaemonProxyRuntime(f"http://127.0.0.1:{daemon_port}", token)

    try:
        nav_out = await proxy.navigate(site_url)
        assert "@1" in nav_out
        assert "Storefront" in nav_out

        # Parse @ref numbers dynamically from summary lines
        import re

        search_ref = None
        safe_btn_ref = None
        order_btn_ref = None
        for line in nav_out.splitlines():
            m = re.match(r"^\s*(@\d+)\s+\[", line)
            if not m:
                continue
            ref = m.group(1)
            if "Search items" in line:
                search_ref = ref
            elif "Read Details" in line:
                safe_btn_ref = ref
            elif "Place Order" in line:
                order_btn_ref = ref

        assert search_ref and safe_btn_ref and order_btn_ref

        typed = await proxy.type_text(search_ref, "fast mac browser")
        assert "fast mac browser" in typed

        safe_clicked = await proxy.click(safe_btn_ref)
        assert "Info loaded" in safe_clicked
        assert site_state.safe_clicks == 1

        # Clicking @ref of high-risk button still enforces HITL approval gate!
        bridge_state.approve_next = False
        blocked = await proxy.click(order_btn_ref)
        assert "blocked" in blocked.lower()
        assert site_state.checkout_clicks == 0

        # Navigate to login via proxy, then back/forward/tabs
        await proxy.navigate(f"{site_url}/login")
        back_out = await proxy.back()
        assert "Storefront" in back_out
        fwd_out = await proxy.forward()
        assert "Test Login" in fwd_out

        tabs_out = await proxy.tabs("new", url=f"{site_url}/2fa")
        assert "2FA Verification" in tabs_out
        tabs_list = await proxy.tabs("list")
        assert "Open Tabs (2):" in tabs_list

        # Blind login & 2FA through proxy keep secrets strictly inside daemon
        await proxy.tabs("switch", index=0)
        login_res = await proxy.blind_login("127.0.0.1", "Daemon proxy blind login")
        assert login_res == "Login attempted for 127.0.0.1. Check the page state to verify."
        assert secret_pass not in login_res
        assert site_state.login_submissions[-1] == {"username": secret_user, "password": secret_pass}
    finally:
        await proxy.close()
        daemon_srv.close()
        await daemon_srv.wait_closed()
        await browser.close()
        site_srv.shutdown()
        site_srv.server_close()
        bridge_srv.shutdown()
        bridge_srv.server_close()


def test_rfc6238_totp_generation() -> None:
    # Official RFC 6238 Appendix B SHA1 test secret for t=59 (counter=1) -> 94287082 -> 6 digits: 287082
    secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"
    assert generate_totp_code(secret, for_time=59) == "287082"
    uri = f"otpauth://totp/OpenMuse:alice@example.com?secret={secret}&issuer=OpenMuse&digits=6&period=30"
    assert generate_totp_code(uri, for_time=59) == "287082"


@pytest.mark.asyncio
async def test_macos_keychain_vault_import_and_blind_playwright_login(tmp_path: Path) -> None:
    if sys.platform != "darwin":
        pytest.skip("macOS Keychain test requires Darwin")

    service = f"com.openmuse.vault.test.{uuid.uuid4().hex[:10]}"
    index_file = tmp_path / "keychain-index.json"
    audit_file = tmp_path / "vault-audit.jsonl"
    keychain = KeychainVault(service=service, index_file=index_file, audit_file=audit_file)

    totp_secret = "JBSWY3DPEHPK3PXP"
    secret_user = "alice@openmuse.test"
    secret_pass = "KeychainSecret!456"

    site_srv, site_url, site_state = _start_test_site()
    bridge_srv, bridge_url, _bridge_state = _start_mock_bridge(approve_next=False)
    browser = BrowserManager(
        bridge_url=bridge_url,
        profile_dir=tmp_path / "chrome-profile",
        state_file=tmp_path / "browser-state.json",
        headless=True,
    )

    try:
        # 1. Add item directly to macOS Keychain & verify zero plaintext secrets in index file
        meta, created = await keychain.add_or_update_item(
            title="Localhost Storefront",
            domain="127.0.0.1",
            urls=[site_url],
            username=secret_user,
            password=secret_pass,
            totp=f"otpauth://totp/Test:{secret_user}?secret={totp_secret}",
        )
        assert created is True
        assert meta["hasTotp"] is True
        index_raw = index_file.read_text(encoding="utf-8")
        assert secret_pass not in index_raw
        assert totp_secret not in index_raw
        assert secret_user not in index_raw  # masked hint only

        # 2. Import Proton Pass CSV, JSON, and ZIP exports with deduplication
        csv_file = tmp_path / "proton_export.csv"
        csv_file.write_text(
            "name,url,email,username,password,note,totp,vault\n"
            "GitHub,https://github.com/login,dev@example.com,devuser,CsvPass!123,,JBSWY3DPEHPK3PXP,OpenMuse\n"
            "SecureNote,,, , ,ignore me,,Personal\n",
            encoding="utf-8",
        )
        csv_res = await import_proton_pass_export(keychain, csv_file)
        assert csv_res["imported"] == 1
        assert csv_res["updated"] == 0

        # Re-importing same GitHub entry via ZIP/JSON updates instead of duplicating
        export_json_obj = {
            "vaults": {
                "v1": {
                    "name": "OpenMuse",
                    "items": [
                        {
                            "state": 1,
                            "data": {
                                "type": "login",
                                "metadata": {"name": "GitHub"},
                                "content": {
                                    "itemEmail": "dev@example.com",
                                    "itemUsername": "devuser",
                                    "password": "ZipUpdatedPass!789",
                                    "urls": ["https://github.com/login"],
                                    "totpUri": f"otpauth://totp/GitHub:devuser?secret={totp_secret}",
                                },
                            },
                        }
                    ],
                }
            }
        }
        zip_file = tmp_path / "proton_export.zip"
        with zipfile.ZipFile(zip_file, "w") as zf:
            zf.writestr("Proton Pass/data.json", json.dumps(export_json_obj))

        zip_res = await import_proton_pass_export(keychain, zip_file)
        assert zip_res["imported"] == 0
        assert zip_res["updated"] == 1

        gh_creds = await keychain.get_login_credentials("github.com", "Verify ZIP update")
        try:
            assert gh_creds.password.as_str() == "ZipUpdatedPass!789"
        finally:
            gh_creds.wipe()

        # 3. Blind Playwright login + 2FA backed by Keychain via OpenMuseVault facade
        facade = OpenMuseVault(backend="keychain", keychain=keychain)
        runtime = OpenMuseRuntime(browser=browser, vault=facade)

        await runtime.navigate(f"{site_url}/login")
        login_out = await runtime.blind_login("127.0.0.1", "Keychain blind login test")
        assert login_out == "Login attempted for 127.0.0.1. Check the page state to verify."
        assert secret_pass not in login_out
        assert site_state.login_submissions[-1] == {"username": secret_user, "password": secret_pass}

        await runtime.navigate(f"{site_url}/2fa")
        otp_out = await runtime.blind_fill_2fa("127.0.0.1", "Keychain blind 2FA test")
        assert otp_out == "2FA code submitted."
        assert len(site_state.totp_submissions[-1]) == 6
        assert site_state.totp_submissions[-1].isdigit()

        audit_text = audit_file.read_text(encoding="utf-8")
        assert "Keychain blind login test" in audit_text
        assert secret_pass not in audit_text
    finally:
        for entry in await keychain.list_items():
            await keychain.delete_item(str(entry["id"]))
        await browser.close()
        site_srv.shutdown()
        site_srv.server_close()
        bridge_srv.shutdown()
        bridge_srv.server_close()


@pytest.mark.asyncio
async def test_cdp_mjpeg_stream_and_direct_click(tmp_path: Path) -> None:
    import httpx

    clicked_flag = {"count": 0}

    class AnimHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            return

        def do_GET(self) -> None:  # noqa: N802
            html = b"""<!doctype html>
<html>
  <body style="margin:0;width:100vw;height:100vh;display:flex;align-items:center;justify-content:center;background:#111;color:#fff;">
    <button id="big-btn" style="width:100vw;height:100vh;font-size:32px;" onclick="fetch('/clicked',{method:'POST'}).then(()=>{document.getElementById('big-btn').innerText='CLICKED';});">Tick <span id="t">0</span></button>
    <script>let n=0; setInterval(()=>{document.getElementById('t').innerText = String(++n);}, 40);</script>
  </body>
</html>"""
            self.send_response(200)
            self.send_header("Content-Type", "text/html")
            self.send_header("Content-Length", str(len(html)))
            self.end_headers()
            self.wfile.write(html)

        def do_POST(self) -> None:  # noqa: N802
            if self.path == "/clicked":
                clicked_flag["count"] += 1
            self.send_response(200)
            self.send_header("Content-Length", "2")
            self.end_headers()
            self.wfile.write(b"ok")

    anim_srv = ThreadingHTTPServer(("127.0.0.1", 0), AnimHandler)
    threading.Thread(target=anim_srv.serve_forever, daemon=True).start()
    anim_url = f"http://127.0.0.1:{anim_srv.server_address[1]}/"

    bridge_srv, bridge_url, _ = _start_mock_bridge(approve_next=False)
    browser = BrowserManager(
        bridge_url=bridge_url,
        profile_dir=tmp_path / "chrome-profile",
        state_file=tmp_path / "browser-state.json",
        headless=True,
    )
    vault = ProtonPassVault(vault_name="OpenMuse", session_dir=tmp_path / "pass-session")
    runtime = OpenMuseRuntime(browser=browser, vault=vault)
    token = "stream-test-tok"
    daemon_srv, daemon_port = await _start_http_server(runtime, token, port=0, expose_tools=True)

    try:
        await runtime.navigate(anim_url)

        received_bytes = bytearray()
        async with httpx.AsyncClient(timeout=10.0) as client:
            async with client.stream(
                "GET",
                f"http://127.0.0.1:{daemon_port}/stream",
                headers={"X-Open-Muse-Token": token},
            ) as resp:
                assert resp.status_code == 200
                assert "multipart/x-mixed-replace" in resp.headers.get("content-type", "")
                async for chunk in resp.aiter_bytes():
                    received_bytes.extend(chunk)
                    # Check for at least 2 JPEG SOI markers (\xff\xd8) and 2 EOI markers (\xff\xd9)
                    if received_bytes.count(b"\xff\xd8") >= 2 and received_bytes.count(b"\xff\xd9") >= 2:
                        break

        assert received_bytes.count(b"\xff\xd8") >= 2
        assert received_bytes.count(b"\xff\xd9") >= 2

        # Allow unsubscribe task to finalize and verify screencast stopped cleanly
        await asyncio.sleep(0.1)
        assert not browser.has_active_stream()
        assert browser._screencast_active is False

        # Test direct normalized click on the full-viewport button
        async with httpx.AsyncClient(timeout=5.0) as client:
            click_resp = await client.post(
                f"http://127.0.0.1:{daemon_port}/input/click",
                headers={"X-Open-Muse-Token": token},
                json={"xNorm": 0.5, "yNorm": 0.5},
            )
            assert click_resp.status_code == 200
        await asyncio.sleep(0.15)
        assert clicked_flag["count"] == 1
    finally:
        daemon_srv.close()
        await daemon_srv.wait_closed()
        await browser.close()
        anim_srv.shutdown()
        anim_srv.server_close()
        bridge_srv.shutdown()
        bridge_srv.server_close()


@pytest.mark.asyncio
async def test_native_chrome_keychain_cookie_handoff_and_pause_resume(tmp_path: Path) -> None:
    import httpx

    # 1. Verify profile isolation and macOS Keychain flags by engine
    chrome_mgr = BrowserManager(engine="chrome", state_file=tmp_path / "s1.json")
    assert chrome_mgr._resolve_profile_dir() == _DEFAULT_CHROME_PROFILE_DIR
    chromium_mgr = BrowserManager(engine="chromium", state_file=tmp_path / "s2.json")
    assert chromium_mgr._resolve_profile_dir() == _DEFAULT_CHROMIUM_PROFILE_DIR
    assert "--use-mock-keychain" not in chromium_mgr._build_launch_kwargs()["ignore_default_args"] if sys.platform != "darwin" else True
    if sys.platform == "darwin":
        chrome_ignored = chrome_mgr._build_launch_kwargs()["ignore_default_args"]
        assert "--enable-automation" in chrome_ignored
        assert "--use-mock-keychain" in chrome_ignored
        assert "--password-store=basic" in chrome_ignored
        chromium_ignored = chromium_mgr._build_launch_kwargs()["ignore_default_args"]
        assert "--enable-automation" in chromium_ignored
        assert "--use-mock-keychain" not in chromium_ignored

    # 2. Verify Google Sign-In detection guidance
    formatted = format_page_summary(
        {
            "url": "https://accounts.google.com/v3/signin/identifier",
            "title": "Sign in - Google Accounts",
            "visibleText": "Couldn't sign you in. This browser or app may not be secure.",
            "interactiveElements": [],
        }
    )
    assert "[GOOGLE SIGN-IN NOTE]" in formatted
    assert "Sign in with Google" in formatted

    # 3. Verify pause -> un-automated native Chrome v11 Keychain cookie -> resume handoff & live /stream
    class CookieSiteHandler(BaseHTTPRequestHandler):
        def log_message(self, *args: object) -> None:
            return

        def do_GET(self) -> None:  # noqa: N802
            if self.path == "/set-auth":
                self.send_response(200)
                self.send_header("Set-Cookie", "google_session=verified_987; Path=/; Max-Age=3600; HttpOnly")
                self.send_header("Content-Type", "text/html")
                self.end_headers()
                self.wfile.write(b"<h1>Google Session Ready</h1>")
            else:
                cookie_val = self.headers.get("Cookie", "")
                self.send_response(200)
                self.send_header("Content-Type", "text/plain")
                self.end_headers()
                self.wfile.write(f"COOKIE:{cookie_val}".encode())

    site_srv = ThreadingHTTPServer(("127.0.0.1", 0), CookieSiteHandler)
    threading.Thread(target=site_srv.serve_forever, daemon=True).start()
    site_url = f"http://127.0.0.1:{site_srv.server_address[1]}"

    profile_dir = tmp_path / "shared-chrome-profile"
    bridge_srv, bridge_url, _ = _start_mock_bridge(approve_next=False)
    browser = BrowserManager(
        bridge_url=bridge_url,
        profile_dir=profile_dir,
        state_file=tmp_path / "browser-state.json",
        headless=True,
        engine="chrome" if sys.platform == "darwin" and _SYSTEM_CHROME_BIN.exists() else "chromium",
    )
    vault = ProtonPassVault(vault_name="OpenMuse", session_dir=tmp_path / "pass-session")
    runtime = OpenMuseRuntime(browser=browser, vault=vault)
    token = "handoff-test-tok"
    daemon_srv, daemon_port = await _start_http_server(runtime, token, port=0, expose_tools=True)

    try:
        await runtime.navigate(f"{site_url}/check")

        async with httpx.AsyncClient(timeout=10.0) as client:
            pause_resp = await client.post(
                f"http://127.0.0.1:{daemon_port}/control/pause",
                headers={"X-Open-Muse-Token": token},
                json={},
            )
            assert pause_resp.status_code == 200
            assert pause_resp.json()["paused"] is True

            # Stream must report 503 while paused so it doesn't relaunch Chrome behind the user's back
            paused_stream = await client.get(
                f"http://127.0.0.1:{daemon_port}/stream",
                headers={"X-Open-Muse-Token": token},
            )
            assert paused_stream.status_code == 503

            if sys.platform == "darwin" and _SYSTEM_CHROME_BIN.exists():
                proc = subprocess.run(
                    [
                        str(_SYSTEM_CHROME_BIN),
                        "--headless=new",
                        "--dump-dom",
                        f"--user-data-dir={profile_dir}",
                        "--no-first-run",
                        "--no-default-browser-check",
                        f"{site_url}/set-auth",
                    ],
                    capture_output=True,
                    timeout=15,
                    check=True,
                )
                assert b"Google Session Ready" in proc.stdout

            resume_resp = await client.post(
                f"http://127.0.0.1:{daemon_port}/control/resume",
                headers={"X-Open-Muse-Token": token},
                json={
                    "engine": "chrome" if sys.platform == "darwin" and _SYSTEM_CHROME_BIN.exists() else "chromium",
                    "url": f"{site_url}/check",
                },
            )
            assert resume_resp.status_code == 200

            page_text = await runtime.read_page()
            if sys.platform == "darwin" and _SYSTEM_CHROME_BIN.exists():
                assert "COOKIE:google_session=verified_987" in page_text

            # Confirm live stream recovers cleanly after resume
            chunks = bytearray()
            async with client.stream(
                "GET",
                f"http://127.0.0.1:{daemon_port}/stream",
                headers={"X-Open-Muse-Token": token},
            ) as stream_resp:
                assert stream_resp.status_code == 200
                async for chunk in stream_resp.aiter_bytes():
                    chunks.extend(chunk)
                    if b"\xff\xd8" in chunks and b"\xff\xd9" in chunks:
                        break
            assert b"\xff\xd8" in chunks and b"\xff\xd9" in chunks
    finally:
        daemon_srv.close()
        await daemon_srv.wait_closed()
        await browser.close()
        site_srv.shutdown()
        site_srv.server_close()
        bridge_srv.shutdown()
        bridge_srv.server_close()
