"""Unified Open Muse Python MCP server (FastMCP + Warm Browser Daemon + Proton Pass CLI)."""

from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from dataclasses import dataclass
import hmac
import json
import logging
import os
from pathlib import Path
import re
import secrets
import signal
import sys
from typing import Any, AsyncIterator
from urllib.parse import parse_qs, urlparse

import httpx
from mcp.server.fastmcp import Context, FastMCP
from playwright.async_api import Locator, Page

# Ensure MCP stdio stdout remains strictly reserved for JSON-RPC frames.
logging.basicConfig(
    level=logging.INFO,
    stream=sys.stderr,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("open_muse.server")

_MCP_DIR = Path(__file__).resolve().parent
if str(_MCP_DIR) not in sys.path:
    sys.path.insert(0, str(_MCP_DIR))

from browser_manager import BrowserManager  # noqa: E402
from vault import CredentialNotFoundError, OpenMuseVault, ProtonPassVault, VaultError  # noqa: E402

HIGH_RISK_PHRASES: tuple[str, ...] = (
    "confirm purchase",
    "place order",
    "complete order",
    "submit payment",
    "confirm payment",
    "authorize payment",
    "make payment",
    "pay now",
    "buy now",
    "send money",
    "wire transfer",
    "delete account",
    "close account",
    "remove account",
    "permanently delete",
    "check out",
    "checkout",
    "purchase",
    "transfer",
    "delete",
    "pay",
)

_HIGH_RISK_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = tuple(
    (phrase, re.compile(rf"\b{re.escape(phrase)}\b", re.IGNORECASE))
    for phrase in HIGH_RISK_PHRASES
)

_SENSITIVE_ATTR_RE = re.compile(
    r"\b(pass(word|code)?|pwd|otp|totp|2fa|mfa|one time code|cvv|cvc|pin|secret|token|card( number)?|cc)\b",
    re.IGNORECASE,
)

_REF_PATTERN = re.compile(r"^(?:@|ref:)(\d+)$", re.IGNORECASE)


def _normalize_for_risk_scan(raw: str) -> str:
    """Split camelCase, snake_case, and kebab-case tokens for reliable risk scanning."""
    if not raw:
        return ""
    step1 = re.sub(r"([a-z0-9])([A-Z])", r"\1 \2", raw)
    step2 = re.sub(r"[-_./#:]+", " ", step1)
    return re.sub(r"\s+", " ", step2).strip().lower()


def find_high_risk_keyword(*texts: str) -> str | None:
    """Return the first high-risk financial/destructive keyword matched across any text."""
    combined_raw = " ".join(t for t in texts if t).strip()
    if not combined_raw:
        return None
    normalized = _normalize_for_risk_scan(combined_raw)
    for phrase, pattern in _HIGH_RISK_PATTERNS:
        if pattern.search(combined_raw) or pattern.search(normalized):
            return phrase
    return None


def normalize_url(raw_url: str) -> str:
    """Validate and normalize an HTTP(S) navigation URL."""
    cleaned = (raw_url or "").strip()
    if not cleaned:
        raise ValueError("URL cannot be empty.")

    lower = cleaned.lower()
    blocked_schemes = ("file:", "javascript:", "data:", "vbscript:", "chrome:", "about:")
    if any(lower.startswith(scheme) for scheme in blocked_schemes):
        raise ValueError(f"Blocked unsafe URL scheme in '{cleaned}'.")

    if "://" not in cleaned:
        host_part = cleaned.split("/")[0].split(":")[0].lower()
        scheme = "http" if host_part in ("localhost", "127.0.0.1", "::1") else "https"
        cleaned = f"{scheme}://{cleaned}"

    parsed = urlparse(cleaned)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ValueError(f"Invalid HTTP(S) URL: '{raw_url}'.")
    return cleaned


def _detect_google_signin_notice(url: str, visible_text: str) -> str:
    lower_url = (url or "").lower()
    lower_text = (visible_text or "").lower()
    if (
        "accounts.google.com" in lower_url
        or "this browser or app may not be secure" in lower_text
        or "couldn't sign you in" in lower_text
        or "could not sign you in" in lower_text
    ):
        return (
            "[GOOGLE SIGN-IN NOTE] Google authentication detected. Automated Playwright browsers are "
            "often rejected by accounts.google.com; ask the user to click 'Sign in with Google' in "
            "the Live Browser drawer (or Settings) to sign in once in un-automated native Chrome, "
            "then resume so Open Muse inherits the authenticated session cookies automatically."
        )
    return ""


def format_page_summary(summary: dict[str, Any]) -> str:
    """Render a compact, token-efficient summary of the active page with @ref handles."""
    url = summary.get("url") or ""
    title = summary.get("title") or "(untitled)"
    has_login = bool(summary.get("hasLoginForm"))
    has_otp = bool(summary.get("hasOtpField"))
    elements = summary.get("interactiveElements") or []
    visible_text = (summary.get("visibleText") or "").strip()
    google_notice = _detect_google_signin_notice(str(url), visible_text)

    lines = [
        f"Title: {title}",
        f"URL: {url}",
    ]
    if google_notice:
        lines.append(google_notice)
    if has_login:
        lines.append("Notice: Login/password form detected. Use blind_login(domain, reason) to authenticate safely.")
    if has_otp:
        lines.append("Notice: 2FA/OTP verification field detected. Use blind_fill_2fa(domain, reason).")

    lines.append("")
    lines.append(f"Interactive Elements ({len(elements)}):")
    if not elements:
        lines.append("  (none visible)")
    else:
        for idx, el in enumerate(elements, start=1):
            ref = el.get("ref") or f"@{idx}"
            tag = el.get("tag") or ""
            role = el.get("role") or ""
            el_type = el.get("type") or ""
            label = el.get("text") or el.get("ariaLabel") or el.get("placeholder") or el.get("name") or ""
            selector = el.get("selector") or ""
            val = el.get("value") or ""
            descriptor_parts = [tag]
            if el_type and el_type != tag:
                descriptor_parts.append(f"type={el_type}")
            if role:
                descriptor_parts.append(f"role={role}")
            desc = " ".join(descriptor_parts)
            entry = f"  {ref} [{desc}]"
            if label:
                entry += f' "{label}"'
            if selector:
                entry += f" -> `{selector}`"
            if val:
                entry += f" (value: {val})"
            lines.append(entry)

    if visible_text:
        lines.append("")
        lines.append("Visible Text:")
        lines.append(visible_text[:2500])

    return "\n".join(lines)


async def request_human_approval(
    browser: BrowserManager,
    page: Page,
    *,
    action: str,
    target: str,
    selector: str,
    matched_keyword: str,
    timeout: float = 240.0,
) -> tuple[bool, str]:
    """Fail-closed HITL approval request sent to Electron's local approval endpoint."""
    try:
        screenshot_b64 = await browser.capture_screenshot_b64(page, quality=75)
    except Exception:
        screenshot_b64 = ""

    url = page.url
    try:
        title = await page.title()
    except Exception:
        title = ""

    payload = {
        "action": action,
        "target": target,
        "selector": selector,
        "matchedKeyword": matched_keyword,
        "url": url,
        "title": title,
        "screenshot": screenshot_b64,
    }

    try:
        async with httpx.AsyncClient(timeout=timeout) as client:
            resp = await client.post(f"{browser.bridge_url}/request-approval", json=payload)
    except Exception as exc:
        logger.warning("HITL approval bridge unavailable; failing closed: %s", exc)
        return False, "Approval server unavailable (fail-closed)"

    if resp.status_code != 200:
        return False, f"Approval server returned HTTP {resp.status_code}"

    try:
        data = resp.json()
    except ValueError:
        return False, "Invalid response from approval server"

    if data.get("approved") is True:
        return True, "Approved by user"
    return False, str(data.get("reason") or "Denied by user")


def _looks_like_selector(raw: str) -> bool:
    s = raw.strip()
    if s.startswith(("#", ".", "[", "//", "css=", "xpath=", "text=", "role=")):
        return True
    return any(tok in s for tok in (">", "=", ":nth", "["))


async def _find_first_visible(locator: Locator) -> Locator | None:
    try:
        count = await locator.count()
    except Exception:
        return None
    for idx in range(min(count, 8)):
        candidate = locator.nth(idx)
        try:
            if await candidate.is_visible():
                return candidate
        except Exception:
            continue
    return None


async def _resolve_click_target(page: Page, selector_or_text: str) -> tuple[Locator | None, dict[str, str]]:
    query = (selector_or_text or "").strip()
    if not query:
        return None, {}

    candidates: list[Locator] = []
    ref_match = _REF_PATTERN.fullmatch(query)
    if ref_match:
        candidates.append(page.locator(f'[data-om-ref="{ref_match.group(1)}"]'))
    elif _looks_like_selector(query):
        candidates.append(page.locator(query))

    candidates.extend(
        [
            page.get_by_role("button", name=query, exact=True),
            page.get_by_role("link", name=query, exact=True),
            page.get_by_role("button", name=query),
            page.get_by_role("link", name=query),
            page.get_by_text(query, exact=True),
            page.get_by_text(query),
        ]
    )
    if not ref_match and not _looks_like_selector(query):
        candidates.append(page.locator(query))

    resolved: Locator | None = None
    for cand in candidates:
        resolved = await _find_first_visible(cand)
        if resolved is not None:
            break

    if resolved is None:
        return None, {}

    try:
        meta = await resolved.evaluate(
            """(el) => {
                const form = el.closest('form');
                const formTitle = form ? (form.getAttribute('aria-label') || form.getAttribute('name') || '') : '';
                return {
                    tag: el.tagName.toLowerCase(),
                    text: (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim(),
                    ariaLabel: el.getAttribute('aria-label') || '',
                    title: el.getAttribute('title') || '',
                    value: el.getAttribute('value') || '',
                    name: el.getAttribute('name') || '',
                    id: el.id || '',
                    href: el.getAttribute('href') || '',
                    formSubmitLabel: formTitle
                };
            }"""
        )
    except Exception:
        meta = {}

    return resolved, {k: str(v or "") for k, v in meta.items()} if isinstance(meta, dict) else {}


async def _resolve_input_target(page: Page, selector: str) -> tuple[Locator | None, bool]:
    query = (selector or "").strip()
    if not query:
        return None, False

    candidates: list[Locator] = []
    ref_match = _REF_PATTERN.fullmatch(query)
    if ref_match:
        candidates.append(page.locator(f'[data-om-ref="{ref_match.group(1)}"]'))
    elif _looks_like_selector(query):
        candidates.append(page.locator(query))

    candidates.extend(
        [
            page.get_by_placeholder(query, exact=True),
            page.get_by_label(query, exact=True),
            page.get_by_placeholder(query),
            page.get_by_label(query),
            page.get_by_role("textbox", name=query),
        ]
    )
    if not ref_match and not _looks_like_selector(query):
        candidates.append(page.locator(query))

    resolved: Locator | None = None
    for cand in candidates:
        resolved = await _find_first_visible(cand)
        if resolved is not None:
            break

    if resolved is None:
        return None, False

    try:
        attrs = await resolved.evaluate(
            """(el) => [
                el.getAttribute('type') || '',
                el.getAttribute('name') || '',
                el.id || '',
                el.getAttribute('autocomplete') || '',
                el.getAttribute('aria-label') || '',
                el.getAttribute('placeholder') || ''
            ].join(' ')"""
        )
        normalized_attrs = _normalize_for_risk_scan(str(attrs))
        is_sensitive = "password" in normalized_attrs or bool(_SENSITIVE_ATTR_RE.search(normalized_attrs))
    except Exception:
        is_sensitive = False

    return resolved, is_sensitive


async def _find_visible_password_input(page: Page) -> Locator | None:
    selectors = (
        'input[type="password"]',
        'input[autocomplete="current-password"]',
        'input[autocomplete="new-password"]',
        'input[name*="pass" i]',
    )
    for sel in selectors:
        loc = await _find_first_visible(page.locator(sel))
        if loc is not None:
            return loc
    return None


async def _find_visible_identifier_input(page: Page) -> tuple[Locator | None, bool]:
    email_selectors = (
        'input[type="email"]',
        'input[autocomplete="email"]',
        'input[name*="email" i]',
        'input[id*="email" i]',
    )
    for sel in email_selectors:
        loc = await _find_first_visible(page.locator(sel))
        if loc is not None:
            return loc, True

    user_selectors = (
        'input[autocomplete="username"]',
        'input[name*="user" i]',
        'input[name*="login" i]',
        'input[id*="user" i]',
        'input[id*="login" i]',
        'input[type="text"]',
        'input:not([type])',
    )
    for sel in user_selectors:
        loc = await _find_first_visible(page.locator(sel))
        if loc is not None:
            return loc, False
    return None, False


async def _submit_login_form(page: Page, active_input: Locator | None) -> None:
    submit_selectors = (
        'button[type="submit"]',
        'input[type="submit"]',
        'button:has-text("Verify")',
        'button:has-text("Sign in")',
        'button:has-text("Log in")',
        'button:has-text("Login")',
        'button:has-text("Continue")',
        'button:has-text("Next")',
        'button:has-text("Submit")',
    )
    for sel in submit_selectors:
        btn = await _find_first_visible(page.locator(sel))
        if btn is not None:
            await btn.click(timeout=5000)
            return
    if active_input is not None:
        await active_input.press("Enter")


async def _find_otp_inputs(page: Page) -> tuple[str, list[Locator]]:
    """Locate either a single OTP input or split single-digit OTP boxes."""
    single_selectors = (
        'input[autocomplete="one-time-code"]',
        'input[name*="otp" i]',
        'input[name*="totp" i]',
        'input[name*="2fa" i]',
        'input[name*="code" i]',
        'input[id*="otp" i]',
        'input[id*="totp" i]',
        'input[id*="2fa" i]',
        'input[id*="code" i]',
        'input[placeholder*="code" i]',
        'input[aria-label*="code" i]',
        'input[aria-label*="otp" i]',
    )
    split_boxes: list[Locator] = []
    maxlength_ones = page.locator('input[maxlength="1"]')
    count = await maxlength_ones.count()
    for idx in range(min(count, 8)):
        box = maxlength_ones.nth(idx)
        try:
            if await box.is_visible():
                split_boxes.append(box)
        except Exception:
            continue
    if 4 <= len(split_boxes) <= 8:
        return "split", split_boxes

    for sel in single_selectors:
        loc = await _find_first_visible(page.locator(sel))
        if loc is not None:
            return "single", [loc]

    for fallback_sel in ('input[type="tel"]', 'input[type="number"]', 'input[type="text"]', 'input:not([type])'):
        loc = await _find_first_visible(page.locator(fallback_sel))
        if loc is not None:
            return "single", [loc]

    return "none", []


@dataclass
class OpenMuseRuntime:
    """Shared runtime owning the persistent browser session and Blind Vault."""

    browser: BrowserManager
    vault: OpenMuseVault | ProtonPassVault

    async def navigate(self, url: str) -> str:
        normalized = normalize_url(url)
        page = await self.browser.ensure_page()
        await page.goto(normalized, wait_until="domcontentloaded", timeout=25000)
        await asyncio.sleep(0.05)
        await self.browser.emit_preview_or_meta(page)
        summary = await self.browser.read_page_summary(page)
        return format_page_summary(summary)

    async def click(self, selector_or_text: str) -> str:
        page = await self.browser.ensure_page()
        locator, meta = await _resolve_click_target(page, selector_or_text)
        if locator is None:
            await self.browser.emit_preview_or_meta(page)
            return f"Element not found: '{selector_or_text}'. Call browser_read_page() to inspect visible @refs and selectors."

        target_label = (
            meta.get("text")
            or meta.get("ariaLabel")
            or meta.get("title")
            or meta.get("value")
            or selector_or_text
        )
        matched_keyword = find_high_risk_keyword(
            selector_or_text,
            meta.get("text", ""),
            meta.get("ariaLabel", ""),
            meta.get("title", ""),
            meta.get("value", ""),
            meta.get("name", ""),
            meta.get("id", ""),
            meta.get("href", ""),
            meta.get("formSubmitLabel", ""),
        )

        if matched_keyword is not None:
            approved, reason = await request_human_approval(
                self.browser,
                page,
                action="browser_click",
                target=target_label,
                selector=selector_or_text,
                matched_keyword=matched_keyword,
            )
            if not approved:
                await self.browser.emit_preview_or_meta(page)
                return (
                    f"Action blocked by Human-in-the-Loop safety gate ({reason}). "
                    f"Target '{target_label}' matched high-risk keyword '{matched_keyword}'. "
                    "Do not bypass this decision."
                )

        await locator.click(timeout=10000)
        try:
            await page.wait_for_load_state("domcontentloaded", timeout=800)
        except Exception:
            pass
        await asyncio.sleep(0.04)
        active_page = await self.browser.ensure_page()
        await self.browser.emit_preview_or_meta(active_page)
        summary = await self.browser.read_page_summary(active_page)
        return f"Clicked '{target_label}'.\n\n{format_page_summary(summary)}"

    async def type_text(self, selector: str, text: str, press_enter: bool = False) -> str:
        page = await self.browser.ensure_page()
        locator, is_sensitive = await _resolve_input_target(page, selector)
        if locator is None:
            await self.browser.emit_preview_or_meta(page)
            return f"Input field not found: '{selector}'. Call browser_read_page() to inspect visible @refs and inputs."

        await locator.click(timeout=5000)
        await locator.fill(text, timeout=5000)
        if press_enter:
            await locator.press("Enter")
            try:
                await page.wait_for_load_state("domcontentloaded", timeout=800)
            except Exception:
                pass
            await asyncio.sleep(0.04)

        await self.browser.emit_preview_or_meta(page)
        display_val = "[REDACTED]" if is_sensitive else f"'{text[:40]}'"
        enter_note = " and pressed Enter" if press_enter else ""
        return f"Typed {display_val} into '{selector}'{enter_note}."

    async def read_page(self) -> str:
        page = await self.browser.ensure_page()
        await self.browser.emit_preview_or_meta(page)
        summary = await self.browser.read_page_summary(page)
        return format_page_summary(summary)

    async def scroll(self, direction: str = "down", amount: int = 600) -> str:
        page = await self.browser.ensure_page()
        clamped = max(100, min(3000, int(amount)))
        delta_y = -clamped if (direction or "").strip().lower() == "up" else clamped
        await page.mouse.wheel(0, delta_y)
        await asyncio.sleep(0.04)
        await self.browser.emit_preview_or_meta(page)
        summary = await self.browser.read_page_summary(page)
        return f"Scrolled {direction} by {clamped}px.\n\n{format_page_summary(summary)}"

    async def back(self) -> str:
        page = await self.browser.go_back()
        summary = await self.browser.read_page_summary(page)
        return f"Navigated back.\n\n{format_page_summary(summary)}"

    async def forward(self) -> str:
        page = await self.browser.go_forward()
        summary = await self.browser.read_page_summary(page)
        return f"Navigated forward.\n\n{format_page_summary(summary)}"

    async def reload(self) -> str:
        page = await self.browser.reload()
        summary = await self.browser.read_page_summary(page)
        return f"Reloaded page.\n\n{format_page_summary(summary)}"

    async def tabs(self, action: str = "list", index: int = 0, url: str = "") -> str:
        act = (action or "list").strip().lower()
        if act == "new":
            target_url = normalize_url(url) if url.strip() else ""
            page = await self.browser.new_tab(target_url)
            summary = await self.browser.read_page_summary(page)
            return f"Opened new tab.\n\n{format_page_summary(summary)}"
        if act == "switch":
            page = await self.browser.switch_tab(index)
            summary = await self.browser.read_page_summary(page)
            return f"Switched to tab {index}.\n\n{format_page_summary(summary)}"
        if act == "close":
            page = await self.browser.close_tab(index)
            summary = await self.browser.read_page_summary(page)
            return f"Closed tab.\n\n{format_page_summary(summary)}"

        tab_list = await self.browser.list_tabs()
        lines = [f"Open Tabs ({len(tab_list)}):"]
        for t in tab_list:
            marker = "*" if t.get("active") else " "
            lines.append(f"  {marker} [{t.get('index')}] {t.get('title') or '(untitled)'} — {t.get('url')}")
        return "\n".join(lines)

    async def blind_login(self, domain: str, reason: str) -> str:
        page = await self.browser.ensure_page()
        creds = None
        try:
            creds = await self.vault.get_login_credentials(domain, reason)
            identifier_input, prefer_email = await _find_visible_identifier_input(page)
            password_input = await _find_visible_password_input(page)

            if identifier_input is None and password_input is None:
                await self.browser.emit_preview(page)
                return (
                    f"No visible login form fields found on the current page for {domain}. "
                    "Navigate to the login page first."
                )

            if identifier_input is not None and password_input is not None:
                identifier = creds.preferred_identifier(prefer_email=prefer_email)
                if not identifier.is_empty:
                    await identifier_input.fill(identifier.as_str(), timeout=5000)
                if not creds.password.is_empty:
                    await password_input.fill(creds.password.as_str(), timeout=5000)
                await _submit_login_form(page, password_input)
            elif identifier_input is not None:
                identifier = creds.preferred_identifier(prefer_email=prefer_email)
                if identifier.is_empty:
                    return f"Matched vault item for {domain} has no username or email."
                await identifier_input.fill(identifier.as_str(), timeout=5000)
                await _submit_login_form(page, identifier_input)

                for _ in range(20):
                    await asyncio.sleep(0.2)
                    password_input = await _find_visible_password_input(page)
                    if password_input is not None:
                        break
                if password_input is not None and not creds.password.is_empty:
                    await password_input.fill(creds.password.as_str(), timeout=5000)
                    await _submit_login_form(page, password_input)
            elif password_input is not None:
                if creds.password.is_empty:
                    return f"Matched vault item for {domain} has no password."
                await password_input.fill(creds.password.as_str(), timeout=5000)
                await _submit_login_form(page, password_input)

            try:
                await page.wait_for_load_state("domcontentloaded", timeout=1500)
            except Exception:
                pass
            await asyncio.sleep(0.08)
            await self.browser.emit_preview_or_meta(page)
            return f"Login attempted for {domain}. Check the page state to verify."
        except (CredentialNotFoundError, VaultError) as exc:
            await self.browser.emit_preview_or_meta(page)
            return str(exc)
        except Exception as exc:
            logger.warning("Blind login encountered page interaction error: %s", exc)
            await self.browser.emit_preview_or_meta(page)
            return f"Unable to complete blind login for {domain}: form interaction failed."
        finally:
            if creds is not None:
                creds.wipe()

    async def blind_fill_2fa(self, domain: str, reason: str) -> str:
        page = await self.browser.ensure_page()
        code = None
        try:
            code = await self.vault.get_totp_code(domain, reason)
            mode, inputs = await _find_otp_inputs(page)
            if mode == "none" or not inputs:
                await self.browser.emit_preview_or_meta(page)
                return "No visible 2FA/OTP input field found on the current page."

            code_str = code.as_str()
            if mode == "split":
                for digit, box in zip(code_str, inputs):
                    await box.fill(digit, timeout=5000)
                await _submit_login_form(page, inputs[-1])
            else:
                await inputs[0].fill(code_str, timeout=5000)
                await _submit_login_form(page, inputs[0])

            code_str = ""
            try:
                await page.wait_for_load_state("domcontentloaded", timeout=1500)
            except Exception:
                pass
            await asyncio.sleep(0.08)
            await self.browser.emit_preview_or_meta(page)
            return "2FA code submitted."
        except (CredentialNotFoundError, VaultError) as exc:
            await self.browser.emit_preview_or_meta(page)
            return str(exc)
        except Exception as exc:
            logger.warning("Blind 2FA encountered page interaction error: %s", exc)
            await self.browser.emit_preview_or_meta(page)
            return "Unable to submit 2FA code: OTP field interaction failed."
        finally:
            if code is not None:
                code.wipe()


class DaemonProxyRuntime:
    """Thin loopback proxy used by MCP subprocesses when Electron owns a warm daemon."""

    def __init__(self, daemon_url: str, daemon_token: str) -> None:
        self.daemon_url = daemon_url.rstrip("/")
        self.daemon_token = daemon_token
        self.client = httpx.AsyncClient(
            base_url=self.daemon_url,
            headers={"X-Open-Muse-Token": self.daemon_token},
            timeout=260.0,
        )

    async def _call(self, endpoint: str, payload: dict[str, Any] | None = None) -> str:
        resp = await self.client.post(endpoint, json=payload or {})
        resp.raise_for_status()
        data = resp.json()
        return str(data.get("output") or "")

    async def navigate(self, url: str) -> str:
        return await self._call("/tool/navigate", {"url": url})

    async def click(self, selector_or_text: str) -> str:
        return await self._call("/tool/click", {"selector_or_text": selector_or_text})

    async def type_text(self, selector: str, text: str, press_enter: bool = False) -> str:
        return await self._call(
            "/tool/type",
            {"selector": selector, "text": text, "press_enter": press_enter},
        )

    async def read_page(self) -> str:
        return await self._call("/tool/read_page")

    async def scroll(self, direction: str = "down", amount: int = 600) -> str:
        return await self._call("/tool/scroll", {"direction": direction, "amount": amount})

    async def back(self) -> str:
        return await self._call("/tool/back")

    async def forward(self) -> str:
        return await self._call("/tool/forward")

    async def reload(self) -> str:
        return await self._call("/tool/reload")

    async def tabs(self, action: str = "list", index: int = 0, url: str = "") -> str:
        return await self._call("/tool/tabs", {"action": action, "index": index, "url": url})

    async def blind_login(self, domain: str, reason: str) -> str:
        return await self._call("/tool/blind_login", {"domain": domain, "reason": reason})

    async def blind_fill_2fa(self, domain: str, reason: str) -> str:
        return await self._call("/tool/blind_fill_2fa", {"domain": domain, "reason": reason})

    async def close(self) -> None:
        await self.client.aclose()


async def _start_http_server(
    runtime: OpenMuseRuntime,
    token: str,
    *,
    port: int = 0,
    expose_tools: bool = False,
) -> tuple[asyncio.AbstractServer, int]:
    """Start loopback HTTP server for browser visibility control and optional warm daemon tool execution."""

    async def _write_json(writer: asyncio.StreamWriter, status: str, payload: Any) -> None:
        body = json.dumps(payload).encode("utf-8")
        writer.write(
            f"HTTP/1.1 {status}\r\nContent-Type: application/json\r\n"
            f"Content-Length: {len(body)}\r\nConnection: close\r\n\r\n".encode("ascii")
            + body
        )
        await writer.drain()

    async def handle_client(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            raw_head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), timeout=10.0)
            head_text = raw_head.decode("utf-8", errors="replace")
            lines = head_text.split("\r\n")
            parts = (lines[0] if lines else "").split(" ")
            method = parts[0].upper() if len(parts) >= 1 else ""
            raw_target = parts[1] if len(parts) >= 2 else "/"
            parsed_target = urlparse(raw_target)
            path = parsed_target.path or "/"
            query_params = parse_qs(parsed_target.query)

            headers: dict[str, str] = {}
            for line in lines[1:]:
                if ":" in line:
                    k, v = line.split(":", 1)
                    headers[k.strip().lower()] = v.strip()

            content_length = int(headers.get("content-length", "0") or "0")
            body = b""
            if content_length > 0:
                body = await asyncio.wait_for(reader.readexactly(min(content_length, 1_048_576)), timeout=10.0)

            if method == "GET" and path == "/health":
                await _write_json(writer, "200 OK", {"ok": True, "engine": runtime.browser.engine})
                return

            supplied_token = headers.get("x-open-muse-token") or (query_params.get("token") or [""])[0]
            if not hmac.compare_digest(supplied_token, token):
                await _write_json(writer, "401 Unauthorized", {"error": "Unauthorized"})
                return

            if method == "GET" and path == "/stream":
                if runtime.browser._paused:
                    await _write_json(
                        writer,
                        "503 Service Unavailable",
                        {"error": "Browser paused for native sign-in"},
                    )
                    return
                queue, seed_frame = await runtime.browser.subscribe_stream()
                try:
                    writer.write(
                        b"HTTP/1.1 200 OK\r\n"
                        b"Content-Type: multipart/x-mixed-replace; boundary=frame\r\n"
                        b"Cache-Control: no-store, no-cache\r\n"
                        b"Pragma: no-cache\r\n"
                        b"Connection: keep-alive\r\n\r\n"
                    )
                    await writer.drain()

                    async def _send_jpeg(frame_bytes: bytes) -> None:
                        header = (
                            f"--frame\r\nContent-Type: image/jpeg\r\n"
                            f"Content-Length: {len(frame_bytes)}\r\n\r\n"
                        ).encode("ascii")
                        writer.write(header + frame_bytes + b"\r\n")
                        await writer.drain()

                    if seed_frame:
                        await _send_jpeg(seed_frame)

                    while True:
                        try:
                            frame_bytes = await asyncio.wait_for(queue.get(), timeout=12.0)
                            await _send_jpeg(frame_bytes)
                        except asyncio.TimeoutError:
                            if writer.is_closing():
                                break
                            # Keep static pages alive smoothly
                            latest = runtime.browser._latest_frame_bytes
                            if latest:
                                await _send_jpeg(latest)
                except (ConnectionResetError, BrokenPipeError, OSError):
                    pass
                finally:
                    await runtime.browser.unsubscribe_stream(queue)
                return

            payload = json.loads(body.decode("utf-8") or "{}")

            if method == "POST" and path in ("/toggle-visibility", "/control/toggle-visibility"):
                headless = bool(payload.get("headless", True))
                result = await runtime.browser.toggle_visibility(headless)
                await _write_json(writer, "200 OK", result)
                return

            if method == "POST" and path == "/control/set-engine":
                result = await runtime.browser.set_engine(
                    str(payload.get("engine") or "chromium"),
                    str(payload.get("cdpUrl") or ""),
                )
                await _write_json(writer, "200 OK", result)
                return

            if method == "POST" and path == "/control/state":
                result = await runtime.browser.get_state()
                await _write_json(writer, "200 OK", result)
                return

            if method == "POST" and path == "/control/pause":
                result = await runtime.browser.pause_for_native_auth()
                await _write_json(writer, "200 OK", result)
                return

            if method == "POST" and path == "/control/resume":
                result = await runtime.browser.resume_from_native_auth(
                    engine=str(payload.get("engine") or "") or None,
                    url=str(payload.get("url") or ""),
                )
                await _write_json(writer, "200 OK", result)
                return

            if method == "POST" and path == "/input/click":
                result = await runtime.browser.click_normalized(
                    float(payload.get("xNorm", 0.5)),
                    float(payload.get("yNorm", 0.5)),
                )
                await _write_json(writer, "200 OK", result)
                return

            if method == "POST" and path == "/input/wheel":
                result = await runtime.browser.wheel(
                    float(payload.get("deltaX", 0.0)),
                    float(payload.get("deltaY", 0.0)),
                )
                await _write_json(writer, "200 OK", result)
                return

            if expose_tools and method == "POST" and path.startswith("/tool/"):
                tool_name = path[len("/tool/") :]
                if tool_name == "navigate":
                    out = await runtime.navigate(str(payload.get("url") or ""))
                elif tool_name == "click":
                    out = await runtime.click(str(payload.get("selector_or_text") or ""))
                elif tool_name == "type":
                    out = await runtime.type_text(
                        str(payload.get("selector") or ""),
                        str(payload.get("text") or ""),
                        press_enter=bool(payload.get("press_enter", False)),
                    )
                elif tool_name == "read_page":
                    out = await runtime.read_page()
                elif tool_name == "scroll":
                    out = await runtime.scroll(
                        str(payload.get("direction") or "down"),
                        int(payload.get("amount") or 600),
                    )
                elif tool_name == "back":
                    out = await runtime.back()
                elif tool_name == "forward":
                    out = await runtime.forward()
                elif tool_name == "reload":
                    out = await runtime.reload()
                elif tool_name == "tabs":
                    out = await runtime.tabs(
                        str(payload.get("action") or "list"),
                        int(payload.get("index") or 0),
                        str(payload.get("url") or ""),
                    )
                elif tool_name == "blind_login":
                    out = await runtime.blind_login(
                        str(payload.get("domain") or ""),
                        str(payload.get("reason") or ""),
                    )
                elif tool_name == "blind_fill_2fa":
                    out = await runtime.blind_fill_2fa(
                        str(payload.get("domain") or ""),
                        str(payload.get("reason") or ""),
                    )
                else:
                    await _write_json(writer, "404 Not Found", {"error": "Unknown tool"})
                    return

                await _write_json(writer, "200 OK", {"ok": True, "output": out})
                return

            await _write_json(writer, "404 Not Found", {"error": "Not found"})
        except Exception as exc:
            try:
                await _write_json(writer, "400 Bad Request", {"error": str(exc)})
            except Exception:
                pass
        finally:
            try:
                writer.close()
                await writer.wait_closed()
            except Exception:
                pass

    server = await asyncio.start_server(handle_client, "127.0.0.1", port)
    sock = server.sockets[0]
    bound_port = int(sock.getsockname()[1])
    return server, bound_port


async def run_daemon(port: int, token: str) -> int:
    """Run the persistent warm browser + Blind Vault daemon owned by Electron."""
    auth_token = token.strip() or secrets.token_urlsafe(24)
    browser = BrowserManager()
    vault = OpenMuseVault()
    runtime = OpenMuseRuntime(browser=browser, vault=vault)

    server, bound_port = await _start_http_server(
        runtime,
        auth_token,
        port=port,
        expose_tools=True,
    )
    stop_event = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, stop_event.set)
        except NotImplementedError:
            pass

    async def _prewarm() -> None:
        try:
            await browser.ensure_page()
            await browser.emit_preview()
        except Exception as exc:
            logger.warning("Prewarm skipped: %s", exc)

    prewarm_task = asyncio.create_task(_prewarm())

    try:
        sys.stdout.write(json.dumps({"ok": True, "port": bound_port}) + "\n")
        sys.stdout.flush()
    except Exception:
        pass

    try:
        await stop_event.wait()
    finally:
        prewarm_task.cancel()
        server.close()
        try:
            await server.wait_closed()
        except Exception:
            pass
        await browser.close()
    return 0


@asynccontextmanager
async def app_lifespan(_app: FastMCP) -> AsyncIterator[OpenMuseRuntime | DaemonProxyRuntime]:
    daemon_url = (os.environ.get("OPEN_MUSE_DAEMON_URL") or "").strip()
    daemon_token = (os.environ.get("OPEN_MUSE_DAEMON_TOKEN") or "").strip()

    if (not daemon_url or not daemon_token) and not os.environ.get("OPEN_MUSE_NO_DAEMON"):
        daemon_file = Path.home() / ".open-muse" / "daemon.json"
        try:
            if daemon_file.exists():
                info = json.loads(daemon_file.read_text(encoding="utf-8"))
                cand_url = str(info.get("url") or "").strip()
                cand_tok = str(info.get("token") or "").strip()
                if cand_url and cand_tok:
                    async with httpx.AsyncClient(timeout=0.6) as probe:
                        r = await probe.get(f"{cand_url.rstrip('/')}/health")
                        if r.status_code == 200:
                            daemon_url, daemon_token = cand_url, cand_tok
        except Exception:
            pass

    if daemon_url and daemon_token:
        proxy = DaemonProxyRuntime(daemon_url, daemon_token)
        try:
            yield proxy
        finally:
            await proxy.close()
        return

    browser = BrowserManager()
    vault = OpenMuseVault()
    runtime = OpenMuseRuntime(browser=browser, vault=vault)
    control_token = secrets.token_urlsafe(24)
    control_server, control_port = await _start_http_server(runtime, control_token)
    control_url = f"http://127.0.0.1:{control_port}"

    try:
        async with httpx.AsyncClient(timeout=1.5) as client:
            await client.post(
                f"{browser.bridge_url}/mcp-register",
                json={"controlUrl": control_url, "token": control_token},
            )
    except Exception:
        pass

    try:
        yield runtime
    finally:
        try:
            async with httpx.AsyncClient(timeout=1.5) as client:
                await client.post(
                    f"{browser.bridge_url}/mcp-unregister",
                    json={"controlUrl": control_url},
                )
        except Exception:
            pass
        control_server.close()
        try:
            await control_server.wait_closed()
        except Exception:
            pass
        await browser.close()


mcp = FastMCP("open-muse-mcp", lifespan=app_lifespan)


def _runtime(ctx: Context) -> OpenMuseRuntime | DaemonProxyRuntime:
    return ctx.request_context.lifespan_context


@mcp.tool()
async def browser_navigate(url: str, ctx: Context) -> str:
    """Navigate the persistent browser to an HTTP(S) URL and summarize interactive elements with @ref handles."""
    return await _runtime(ctx).navigate(url)


@mcp.tool()
async def browser_click(selector_or_text: str, ctx: Context) -> str:
    """Click an element by @ref (e.g. '@4'), CSS selector, or visible text. High-risk actions require approval."""
    return await _runtime(ctx).click(selector_or_text)


@mcp.tool()
async def browser_type(selector: str, text: str, ctx: Context, press_enter: bool = False) -> str:
    """Type text into an input element identified by @ref (e.g. '@2'), CSS selector, label, or placeholder."""
    return await _runtime(ctx).type_text(selector, text, press_enter=press_enter)


@mcp.tool()
async def browser_read_page(ctx: Context) -> str:
    """Read visible text and redacted interactive @ref elements from the active page."""
    return await _runtime(ctx).read_page()


@mcp.tool()
async def browser_scroll(ctx: Context, direction: str = "down", amount: int = 600) -> str:
    """Scroll the active page up or down by a pixel offset."""
    return await _runtime(ctx).scroll(direction=direction, amount=amount)


@mcp.tool()
async def browser_back(ctx: Context) -> str:
    """Navigate back one step in browser history."""
    return await _runtime(ctx).back()


@mcp.tool()
async def browser_forward(ctx: Context) -> str:
    """Navigate forward one step in browser history."""
    return await _runtime(ctx).forward()


@mcp.tool()
async def browser_tabs(ctx: Context, action: str = "list", index: int = 0, url: str = "") -> str:
    """Manage open browser tabs: action can be 'list', 'new', 'switch', or 'close'."""
    return await _runtime(ctx).tabs(action=action, index=index, url=url)


@mcp.tool()
async def blind_login(domain: str, reason: str, ctx: Context) -> str:
    """Inject username and password from Proton Pass directly into the page without exposing secrets."""
    return await _runtime(ctx).blind_login(domain, reason)


@mcp.tool()
async def blind_fill_2fa(domain: str, reason: str, ctx: Context) -> str:
    """Inject the live Proton Pass TOTP 2FA code directly into the page without exposing the code."""
    return await _runtime(ctx).blind_fill_2fa(domain, reason)


if __name__ == "__main__":
    mcp.run(transport="stdio")
