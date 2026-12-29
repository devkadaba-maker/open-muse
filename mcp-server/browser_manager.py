"""Persistent Playwright browser manager with CDP MJPEG video streaming, @ref indexing, and multi-engine control."""

from __future__ import annotations

import argparse
import asyncio
import base64
from datetime import datetime, timezone
import json
import logging
import os
from pathlib import Path
import signal
import sys
import time
from typing import Any

import httpx
from playwright.async_api import Browser, BrowserContext, CDPSession, Page, Playwright, async_playwright

logger = logging.getLogger("open_muse.browser")

_DEFAULT_BRIDGE_URL = "http://127.0.0.1:47821"
_DEFAULT_CHROME_PROFILE_DIR = Path.home() / ".open-muse" / "chrome-profile"
_DEFAULT_CHROMIUM_PROFILE_DIR = Path.home() / ".open-muse" / "chromium-profile"
_DEFAULT_PROFILE_DIR = _DEFAULT_CHROME_PROFILE_DIR
_DEFAULT_STATE_FILE = Path.home() / ".open-muse" / "browser-state.json"
_DEFAULT_CONFIG_FILE = Path.home() / ".open-muse" / "config.json"
_SYSTEM_CHROME_BIN = Path("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")

_INTERACTIVE_EXTRACTOR_JS = """
() => {
  document.querySelectorAll('[data-om-ref]').forEach((el) => {
    el.removeAttribute('data-om-ref');
  });

  const isVisible = (el) => {
    if (!el || !(el instanceof Element)) return false;
    const style = window.getComputedStyle(el);
    if (!style || style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };

  const isSensitiveField = (el) => {
    const tag = el.tagName.toLowerCase();
    if (tag !== 'input' && tag !== 'textarea') return false;
    const type = (el.getAttribute('type') || 'text').toLowerCase();
    if (type === 'password') return true;
    if (type === 'button' || type === 'submit' || type === 'reset') return false;
    const rawCombined = [
      el.getAttribute('name') || '',
      el.id || '',
      el.getAttribute('autocomplete') || '',
      el.getAttribute('aria-label') || '',
      el.getAttribute('placeholder') || ''
    ].join(' ');
    const normalized = rawCombined
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/[-_./]+/g, ' ')
      .toLowerCase();
    return /\\b(pass(word|code)?|pwd|otp|totp|2fa|mfa|one time code|cvv|cvc|pin|secret|token|card( number)?|cc)\\b/.test(normalized);
  };

  const cssEscape = (val) => {
    if (window.CSS && typeof window.CSS.escape === 'function') {
      return window.CSS.escape(val);
    }
    return String(val).replace(/([^a-zA-Z0-9_-])/g, '\\\\$1');
  };

  const buildSelector = (el) => {
    if (el.id) return '#' + cssEscape(el.id);
    const testId = el.getAttribute('data-testid');
    if (testId) return `${el.tagName.toLowerCase()}[data-testid="${testId.replace(/"/g, '\\\\"')}"]`;
    const name = el.getAttribute('name');
    if (name) return `${el.tagName.toLowerCase()}[name="${name.replace(/"/g, '\\\\"')}"]`;
    const aria = el.getAttribute('aria-label');
    if (aria) return `${el.tagName.toLowerCase()}[aria-label="${aria.replace(/"/g, '\\\\"')}"]`;
    const placeholder = el.getAttribute('placeholder');
    if (placeholder) return `${el.tagName.toLowerCase()}[placeholder="${placeholder.replace(/"/g, '\\\\"')}"]`;
    const tag = el.tagName.toLowerCase();
    const parent = el.parentElement;
    if (!parent) return tag;
    const siblings = Array.from(parent.children).filter((c) => c.tagName === el.tagName);
    const idx = siblings.indexOf(el) + 1;
    return siblings.length > 1 ? `${tag}:nth-of-type(${idx})` : tag;
  };

  const selectorQuery = [
    'a[href]',
    'button',
    'input',
    'textarea',
    'select',
    '[role="button"]',
    '[role="link"]',
    '[role="textbox"]',
    '[role="combobox"]',
    '[contenteditable="true"]'
  ].join(', ');

  const elements = [];
  let hasLoginForm = false;
  let hasOtpField = false;

  for (const el of document.querySelectorAll(selectorQuery)) {
    if (!isVisible(el)) continue;
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute('type') || (tag === 'input' ? 'text' : '')).toLowerCase();
    const sensitive = isSensitiveField(el);
    const combinedHints = [
      el.getAttribute('name') || '',
      el.id || '',
      el.getAttribute('autocomplete') || '',
      el.getAttribute('aria-label') || '',
      el.getAttribute('placeholder') || ''
    ].join(' ').toLowerCase();

    if (type === 'password') hasLoginForm = true;
    if (/\\b(otp|totp|2fa|mfa|one-time-code|verification|authenticator)\\b/.test(combinedHints)) {
      hasOtpField = true;
    }

    if (elements.length >= 70) continue;

    const refIndex = elements.length + 1;
    el.setAttribute('data-om-ref', String(refIndex));

    let rawValue = '';
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
      rawValue = el.value ? String(el.value) : '';
    }
    const safeValue = sensitive && rawValue ? '[REDACTED]' : rawValue.slice(0, 80);

    const isActionInput = tag === 'input' && (type === 'button' || type === 'submit' || type === 'reset');
    const rawTextSource =
      tag === 'input' || tag === 'textarea' || tag === 'select'
        ? (isActionInput ? (el.getAttribute('value') || '') : '')
        : (el.innerText || el.textContent || '');
    const text = rawTextSource
      .replace(/\\s+/g, ' ')
      .trim()
      .slice(0, 80);

    elements.push({
      ref: `@${refIndex}`,
      tag,
      role: el.getAttribute('role') || '',
      type,
      text,
      ariaLabel: (el.getAttribute('aria-label') || '').slice(0, 80),
      placeholder: (el.getAttribute('placeholder') || '').slice(0, 80),
      name: (el.getAttribute('name') || '').slice(0, 60),
      selector: buildSelector(el),
      value: safeValue,
      sensitive
    });
  }

  const bodyText = ((document.body && document.body.innerText) || '')
    .replace(/\\n{3,}/g, '\\n\\n')
    .trim()
    .slice(0, 4000);

  return {
    url: window.location.href,
    title: document.title || '',
    visibleText: bodyText,
    interactiveElements: elements,
    hasLoginForm,
    hasOtpField
  };
}
"""


def _read_user_config() -> dict[str, Any]:
    try:
        if _DEFAULT_CONFIG_FILE.exists():
            data = json.loads(_DEFAULT_CONFIG_FILE.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                return data
    except Exception:
        pass
    return {}


class BrowserManager:
    """Manages a persistent Playwright browser context and streams CDP MJPEG video to Electron."""

    def __init__(
        self,
        *,
        bridge_url: str | None = None,
        profile_dir: Path | str | None = None,
        state_file: Path | str | None = None,
        headless: bool | None = None,
        engine: str | None = None,
        cdp_url: str | None = None,
    ) -> None:
        self.bridge_url = (bridge_url or os.environ.get("OPEN_MUSE_BRIDGE_URL") or _DEFAULT_BRIDGE_URL).rstrip("/")
        raw_profile = profile_dir or os.environ.get("OPEN_MUSE_PROFILE_DIR")
        self._explicit_profile_dir: Path | None = Path(raw_profile).expanduser() if raw_profile else None
        raw_state = state_file or os.environ.get("OPEN_MUSE_STATE_FILE")
        self.state_file = Path(raw_state).expanduser() if raw_state else _DEFAULT_STATE_FILE

        user_cfg = _read_user_config()
        default_engine = (
            "chrome" if sys.platform == "darwin" and _SYSTEM_CHROME_BIN.exists() else "chromium"
        )
        raw_engine = (
            engine
            or os.environ.get("OPEN_MUSE_BROWSER_ENGINE")
            or str(user_cfg.get("browserEngine") or default_engine)
        ).strip().lower()
        self.engine = raw_engine if raw_engine in ("chromium", "chrome", "cdp") else default_engine
        self.cdp_url = (
            cdp_url
            or os.environ.get("OPEN_MUSE_CDP_URL")
            or str(user_cfg.get("cdpUrl") or "http://127.0.0.1:9222")
        ).strip()
        self.profile_dir = self._resolve_profile_dir()

        self._explicit_headless = headless
        self.headless = True if headless is None else headless
        if self.engine == "cdp":
            self.headless = False

        self._playwright: Playwright | None = None
        self._cdp_browser: Browser | None = None
        self._context: BrowserContext | None = None
        self._active_page: Page | None = None
        self._paused: bool = False
        self._lock = asyncio.Lock()
        self._http_client: httpx.AsyncClient | None = None
        self._last_url: str = self._load_saved_url()

        # Real-time CDP MJPEG screencast state
        self._screencast_lock = asyncio.Lock()
        self._stream_subscribers: set[asyncio.Queue[bytes]] = set()
        self._cdp_session: CDPSession | None = None
        self._cdp_page: Page | None = None
        self._screencast_active = False
        self._latest_frame_bytes: bytes | None = None
        self._latest_frame_ts = 0.0
        self._meta_task: asyncio.Task[None] | None = None
        self._tracked_pages: set[int] = set()

    def _get_http_client(self) -> httpx.AsyncClient:
        if self._http_client is None or self._http_client.is_closed:
            self._http_client = httpx.AsyncClient(timeout=1.5)
        return self._http_client

    def has_active_stream(self) -> bool:
        return bool(self._stream_subscribers)

    def _load_saved_url(self) -> str:
        try:
            if self.state_file.exists():
                data = json.loads(self.state_file.read_text(encoding="utf-8"))
                url = str(data.get("lastUrl") or "").strip()
                if url.startswith(("http://", "https://")):
                    return url
        except Exception:
            pass
        return ""

    def _save_last_url(self, url: str) -> None:
        if not url or not url.startswith(("http://", "https://")):
            return
        self._last_url = url
        try:
            self.state_file.parent.mkdir(parents=True, exist_ok=True)
            self.state_file.write_text(
                json.dumps({"lastUrl": url, "updatedAt": datetime.now(timezone.utc).isoformat()}),
                encoding="utf-8",
            )
        except Exception:
            pass

    async def _sync_initial_headless_mode(self) -> None:
        if self._explicit_headless is not None or self.engine == "cdp":
            return
        try:
            resp = await self._get_http_client().get(f"{self.bridge_url}/browser-mode")
            if resp.status_code == 200:
                data = resp.json()
                if isinstance(data.get("headless"), bool):
                    self.headless = data["headless"]
                saved_url = str(data.get("lastUrl") or "").strip()
                if not self._last_url and saved_url.startswith(("http://", "https://")):
                    self._last_url = saved_url
        except Exception:
            pass

    def _attach_page_listeners(self, page: Page) -> None:
        pid = id(page)
        if pid in self._tracked_pages:
            return
        self._tracked_pages.add(pid)

        def _on_nav(frame: Any) -> None:
            try:
                if frame == page.main_frame:
                    self.emit_meta_background(page)
            except Exception:
                pass

        def _on_load(_p: Page) -> None:
            self.emit_meta_background(page)

        try:
            page.on("framenavigated", _on_nav)
            page.on("load", _on_load)
        except Exception:
            pass

    def _attach_context_listeners(self, context: BrowserContext) -> None:
        def _on_page(page: Page) -> None:
            self._active_page = page
            self._attach_page_listeners(page)
            if self._stream_subscribers:
                asyncio.create_task(self.sync_screencast())

        try:
            context.on("page", _on_page)
        except Exception:
            pass

    def _resolve_profile_dir(self) -> Path:
        if self._explicit_profile_dir is not None:
            return self._explicit_profile_dir
        if self.engine == "chromium":
            return _DEFAULT_CHROMIUM_PROFILE_DIR
        return _DEFAULT_CHROME_PROFILE_DIR

    def _build_launch_kwargs(self) -> dict[str, Any]:
        self.profile_dir = self._resolve_profile_dir()
        self.profile_dir.mkdir(parents=True, exist_ok=True)
        ignore_default_args = ["--enable-automation"]
        launch_kwargs: dict[str, Any] = {
            "user_data_dir": str(self.profile_dir),
            "headless": self.headless,
            "viewport": {"width": 1280, "height": 800},
            "args": [
                "--disable-blink-features=AutomationControlled",
                "--no-default-browser-check",
            ],
        }
        if self.engine == "chrome":
            launch_kwargs["channel"] = "chrome"
            if sys.platform == "darwin":
                # Keep real Chrome Keychain encryption so native Google Sign-In cookies survive handoff.
                ignore_default_args.extend(["--use-mock-keychain", "--password-store=basic"])
        elif self.headless:
            # Full Chromium new headless mode provides standard window.chrome APIs.
            launch_kwargs["channel"] = "chromium"
        launch_kwargs["ignore_default_args"] = ignore_default_args
        return launch_kwargs

    async def _launch_context_locked(self) -> BrowserContext:
        if self._paused:
            raise RuntimeError(
                "Browser is paused for native Google Sign-In. Close the Chrome sign-in window or click Finish Sign-In to resume."
            )
        if self._playwright is None:
            self._playwright = await async_playwright().start()

        if self.engine == "cdp":
            self._cdp_browser = await self._playwright.chromium.connect_over_cdp(self.cdp_url)
            contexts = self._cdp_browser.contexts
            self._context = contexts[0] if contexts else await self._cdp_browser.new_context(
                viewport={"width": 1280, "height": 800}
            )
            self.headless = False
            self._attach_context_listeners(self._context)
            return self._context

        launch_kwargs = self._build_launch_kwargs()
        try:
            self._context = await self._playwright.chromium.launch_persistent_context(**launch_kwargs)
        except Exception:
            if self.engine == "chrome":
                logger.warning("System Google Chrome channel failed; falling back to bundled Chromium.")
                self.engine = "chromium"
                launch_kwargs = self._build_launch_kwargs()
                try:
                    self._context = await self._playwright.chromium.launch_persistent_context(**launch_kwargs)
                except Exception:
                    if launch_kwargs.pop("channel", None) is not None:
                        self._context = await self._playwright.chromium.launch_persistent_context(**launch_kwargs)
                    else:
                        raise
            elif launch_kwargs.pop("channel", None) is not None:
                logger.warning("Chromium channel fallback to headless shell.")
                self._context = await self._playwright.chromium.launch_persistent_context(**launch_kwargs)
            else:
                raise

        self._attach_context_listeners(self._context)
        return self._context

    async def _close_context_locked(self) -> None:
        self._active_page = None
        self._tracked_pages.clear()
        if self._cdp_browser is not None:
            try:
                await self._cdp_browser.close()
            except Exception:
                pass
            self._cdp_browser = None
            self._context = None
            return

        if self._context is not None:
            try:
                pages = [p for p in self._context.pages if not p.is_closed()]
                if pages and pages[0].url.startswith(("http://", "https://")):
                    self._save_last_url(pages[0].url)
            except Exception:
                pass
            try:
                await self._context.close()
            except Exception:
                pass
            self._context = None

    async def _get_active_page_locked(self) -> Page:
        if self._context is None:
            await self._sync_initial_headless_mode()
            await self._launch_context_locked()
        assert self._context is not None

        if self._active_page is not None and not self._active_page.is_closed():
            if self._active_page in self._context.pages:
                self._attach_page_listeners(self._active_page)
                return self._active_page

        pages = [p for p in self._context.pages if not p.is_closed()]
        if pages:
            self._active_page = pages[-1]
            self._attach_page_listeners(self._active_page)
            return self._active_page

        self._active_page = await self._context.new_page()
        self._attach_page_listeners(self._active_page)
        return self._active_page

    async def ensure_page(self) -> Page:
        """Return the active persistent browser page, launching the browser if needed."""
        async with self._lock:
            page = await self._get_active_page_locked()
        if self._stream_subscribers:
            await self.sync_screencast(page)
        return page

    # -----------------------------------------------------------------------
    # Real-time CDP Page.startScreencast MJPEG video stream
    # -----------------------------------------------------------------------

    def _broadcast_frame(self, frame_bytes: bytes) -> None:
        self._latest_frame_bytes = frame_bytes
        self._latest_frame_ts = time.monotonic()
        for q in list(self._stream_subscribers):
            if q.full():
                try:
                    q.get_nowait()
                except asyncio.QueueEmpty:
                    pass
            try:
                q.put_nowait(frame_bytes)
            except asyncio.QueueFull:
                pass

    async def _stop_screencast_locked(self) -> None:
        session = self._cdp_session
        self._cdp_session = None
        self._cdp_page = None
        self._screencast_active = False
        if session is not None:
            try:
                await session.send("Page.stopScreencast")
            except Exception:
                pass
            try:
                await session.detach()
            except Exception:
                pass

    async def _start_screencast_on_page_locked(self, page: Page) -> None:
        if self._context is None or page.is_closed():
            return
        if self._screencast_active and self._cdp_page == page and self._cdp_session is not None:
            return

        await self._stop_screencast_locked()
        try:
            cdp = await self._context.new_cdp_session(page)
        except Exception as exc:
            logger.debug("Unable to open CDP session for screencast: %s", exc)
            return

        async def _ack(session_id: int) -> None:
            try:
                await cdp.send("Page.screencastFrameAck", {"sessionId": session_id})
            except Exception:
                pass

        def _on_frame(event: dict[str, Any]) -> None:
            session_id = event.get("sessionId")
            if isinstance(session_id, int):
                try:
                    asyncio.create_task(_ack(session_id))
                except RuntimeError:
                    pass
            data_b64 = event.get("data")
            if isinstance(data_b64, str) and data_b64:
                try:
                    self._broadcast_frame(base64.b64decode(data_b64))
                except Exception:
                    pass

        cdp.on("Page.screencastFrame", _on_frame)
        try:
            await cdp.send(
                "Page.startScreencast",
                {
                    "format": "jpeg",
                    "quality": 65,
                    "maxWidth": 960,
                    "maxHeight": 600,
                    "everyNthFrame": 1,
                },
            )
            self._cdp_session = cdp
            self._cdp_page = page
            self._screencast_active = True
        except Exception as exc:
            logger.debug("Page.startScreencast failed: %s", exc)
            try:
                await cdp.detach()
            except Exception:
                pass

    async def sync_screencast(self, page: Page | None = None) -> None:
        """Ensure CDP screencast is attached to the active page iff subscribers exist."""
        if not self._stream_subscribers:
            async with self._screencast_lock:
                if self._screencast_active:
                    await self._stop_screencast_locked()
            return

        target = page
        if target is None:
            async with self._lock:
                target = await self._get_active_page_locked()

        async with self._screencast_lock:
            if self._stream_subscribers and target is not None:
                await self._start_screencast_on_page_locked(target)

    async def subscribe_stream(self) -> tuple[asyncio.Queue[bytes], bytes | None]:
        """Register an MJPEG stream subscriber, starting CDP screencast on demand."""
        if self._paused:
            raise RuntimeError("Browser paused for native sign-in")
        async with self._lock:
            page = await self._get_active_page_locked()

        q: asyncio.Queue[bytes] = asyncio.Queue(maxsize=2)
        self._stream_subscribers.add(q)

        async with self._screencast_lock:
            await self._start_screencast_on_page_locked(page)

        # Ensure an immediate initial frame even if the page is static
        seed = self._latest_frame_bytes
        if seed is None or (time.monotonic() - self._latest_frame_ts) > 2.0:
            try:
                seed = await page.screenshot(type="jpeg", quality=60, full_page=False)
                self._latest_frame_bytes = seed
                self._latest_frame_ts = time.monotonic()
            except Exception:
                seed = self._latest_frame_bytes

        self.emit_meta_background(page)
        return q, seed

    async def unsubscribe_stream(self, q: asyncio.Queue[bytes]) -> None:
        """Unregister an MJPEG stream subscriber and stop screencast if none remain."""
        self._stream_subscribers.discard(q)
        if not self._stream_subscribers:
            async with self._screencast_lock:
                if not self._stream_subscribers:
                    await self._stop_screencast_locked()

    async def click_normalized(self, x_norm: float, y_norm: float) -> dict[str, Any]:
        """Click the active page at normalized [0..1] viewport coordinates."""
        page = await self.ensure_page()
        vp = page.viewport_size or {"width": 1280, "height": 800}
        nx = max(0.0, min(1.0, float(x_norm)))
        ny = max(0.0, min(1.0, float(y_norm)))
        x = nx * float(vp.get("width") or 1280)
        y = ny * float(vp.get("height") or 800)
        await page.mouse.click(x, y)
        await asyncio.sleep(0.04)
        self.emit_meta_background(page)
        return {"ok": True, "x": x, "y": y}

    async def wheel(self, delta_x: float, delta_y: float) -> dict[str, Any]:
        """Scroll the active page using mouse wheel deltas."""
        page = await self.ensure_page()
        await page.mouse.wheel(float(delta_x), float(delta_y))
        return {"ok": True}

    async def toggle_visibility(self, headless: bool) -> dict[str, Any]:
        """Switch between headless and visible browser mode while preserving URL & cookies."""
        async with self._screencast_lock:
            await self._stop_screencast_locked()

        async with self._lock:
            if self.engine == "cdp":
                page = await self._get_active_page_locked()
            else:
                current_url = self._last_url
                if self._context is not None:
                    active = self._active_page
                    if active and not active.is_closed() and active.url.startswith(("http://", "https://")):
                        current_url = active.url
                    else:
                        pages = [p for p in self._context.pages if not p.is_closed()]
                        if pages and pages[0].url.startswith(("http://", "https://")):
                            current_url = pages[0].url
                    self._save_last_url(current_url)
                    await self._close_context_locked()

                self.headless = headless
                await self._launch_context_locked()
                page = await self._get_active_page_locked()
                if current_url.startswith(("http://", "https://")):
                    try:
                        await page.goto(current_url, wait_until="domcontentloaded", timeout=20000)
                    except Exception as exc:
                        logger.warning("Failed to restore URL after visibility toggle: %s", exc)

        if self._stream_subscribers:
            await self.sync_screencast(page)
            self.emit_meta_background(page)
        else:
            await self.emit_preview(page)
        return {
            "headless": self.headless,
            "engine": self.engine,
            "url": page.url,
        }

    async def set_engine(self, engine: str, cdp_url: str = "") -> dict[str, Any]:
        """Switch browser engine ('chromium', 'chrome', 'cdp') cleanly."""
        normalized = engine.strip().lower()
        if normalized not in ("chromium", "chrome", "cdp"):
            raise ValueError(f"Unsupported browser engine: {engine}")

        async with self._screencast_lock:
            await self._stop_screencast_locked()

        async with self._lock:
            current_url = self._last_url
            if self._context is not None:
                active = self._active_page
                if active and not active.is_closed() and active.url.startswith(("http://", "https://")):
                    current_url = active.url
                await self._close_context_locked()

            self._paused = False
            self.engine = normalized
            self.profile_dir = self._resolve_profile_dir()
            if cdp_url.strip():
                self.cdp_url = cdp_url.strip()
            self.headless = False if self.engine == "cdp" else True

            await self._launch_context_locked()
            page = await self._get_active_page_locked()
            if self.engine != "cdp" and current_url.startswith(("http://", "https://")):
                try:
                    await page.goto(current_url, wait_until="domcontentloaded", timeout=20000)
                except Exception:
                    pass
            state = await self._collect_state_locked(page)

        if self._stream_subscribers:
            await self.sync_screencast(page)
            self.emit_meta_background(page)
        else:
            await self.emit_preview(page)
        return state

    async def pause_for_native_auth(self) -> dict[str, Any]:
        """Release the Chrome profile lock so un-automated Google Chrome can perform Google Sign-In."""
        async with self._screencast_lock:
            self._stream_subscribers.clear()
            await self._stop_screencast_locked()

        async with self._lock:
            current_url = self._last_url
            if self._context is not None:
                active = self._active_page
                if active and not active.is_closed() and active.url.startswith(("http://", "https://")):
                    current_url = active.url
                else:
                    pages = [p for p in self._context.pages if not p.is_closed()]
                    if pages and pages[0].url.startswith(("http://", "https://")):
                        current_url = pages[0].url
                if current_url.startswith(("http://", "https://")):
                    self._save_last_url(current_url)
                await self._close_context_locked()
            self._paused = True
            self.profile_dir = self._resolve_profile_dir()

        return {
            "paused": True,
            "lastUrl": current_url,
            "profileDir": str(self.profile_dir),
            "engine": self.engine,
        }

    async def resume_from_native_auth(self, engine: str | None = None, url: str = "") -> dict[str, Any]:
        """Resume managed browser control after native Google Sign-In completes."""
        async with self._lock:
            self._paused = False
            if engine and engine.strip().lower() in ("chromium", "chrome", "cdp"):
                self.engine = engine.strip().lower()
                self.headless = False if self.engine == "cdp" else True
            self.profile_dir = self._resolve_profile_dir()
            if self._context is not None:
                await self._close_context_locked()
            await self._launch_context_locked()
            page = await self._get_active_page_locked()
            target_url = (url or self._last_url or "").strip()
            if self.engine != "cdp" and target_url.startswith(("http://", "https://")):
                try:
                    await page.goto(target_url, wait_until="domcontentloaded", timeout=20000)
                except Exception as exc:
                    logger.warning("Failed to navigate to resume URL: %s", exc)
            state = await self._collect_state_locked(page)

        if self._stream_subscribers:
            await self.sync_screencast(page)
            self.emit_meta_background(page)
        else:
            await self.emit_preview(page)
        return state

    async def _collect_state_locked(self, page: Page) -> dict[str, Any]:
        tabs = []
        if self._context is not None:
            for idx, p in enumerate([pg for pg in self._context.pages if not pg.is_closed()]):
                try:
                    t_title = await p.title()
                except Exception:
                    t_title = ""
                tabs.append(
                    {
                        "index": idx,
                        "url": p.url,
                        "title": t_title,
                        "active": p == page,
                    }
                )
        try:
            title = await page.title()
        except Exception:
            title = ""
        return {
            "url": page.url,
            "title": title,
            "headless": self.headless,
            "engine": self.engine,
            "cdpUrl": self.cdp_url,
            "tabs": tabs,
        }

    async def get_state(self) -> dict[str, Any]:
        async with self._lock:
            page = await self._get_active_page_locked()
            return await self._collect_state_locked(page)

    async def list_tabs(self) -> list[dict[str, Any]]:
        state = await self.get_state()
        return list(state.get("tabs") or [])

    async def new_tab(self, url: str = "") -> Page:
        async with self._lock:
            if self._context is None:
                await self._sync_initial_headless_mode()
                await self._launch_context_locked()
            assert self._context is not None
            page = await self._context.new_page()
            self._active_page = page
            self._attach_page_listeners(page)
        if self._stream_subscribers:
            await self.sync_screencast(page)
        if url.startswith(("http://", "https://")):
            await page.goto(url, wait_until="domcontentloaded", timeout=25000)
        await self.emit_preview_or_meta(page)
        return page

    async def switch_tab(self, index: int) -> Page:
        async with self._lock:
            if self._context is None:
                await self._get_active_page_locked()
            assert self._context is not None
            pages = [p for p in self._context.pages if not p.is_closed()]
            if not pages:
                self._active_page = await self._context.new_page()
                target = self._active_page
            else:
                clamped = max(0, min(len(pages) - 1, int(index)))
                target = pages[clamped]
                self._active_page = target
                try:
                    await target.bring_to_front()
                except Exception:
                    pass
            self._attach_page_listeners(target)
        if self._stream_subscribers:
            await self.sync_screencast(target)
        await self.emit_preview_or_meta(target)
        return target

    async def close_tab(self, index: int | None = None) -> Page:
        async with self._lock:
            if self._context is None:
                return await self._get_active_page_locked()
            pages = [p for p in self._context.pages if not p.is_closed()]
            if len(pages) <= 1:
                page = pages[0] if pages else await self._context.new_page()
                self._active_page = page
                return page
            target_idx = (
                pages.index(self._active_page)
                if index is None and self._active_page in pages
                else max(0, min(len(pages) - 1, int(index or 0)))
            )
            victim = pages[target_idx]
            try:
                await victim.close()
            except Exception:
                pass
            remaining = [p for p in self._context.pages if not p.is_closed()]
            self._active_page = remaining[min(target_idx, len(remaining) - 1)] if remaining else await self._context.new_page()
            page = self._active_page
            self._attach_page_listeners(page)
        if self._stream_subscribers:
            await self.sync_screencast(page)
        await self.emit_preview_or_meta(page)
        return page

    async def go_back(self) -> Page:
        page = await self.ensure_page()
        try:
            await page.go_back(wait_until="domcontentloaded", timeout=15000)
        except Exception:
            pass
        await asyncio.sleep(0.05)
        await self.emit_preview_or_meta(page)
        return page

    async def go_forward(self) -> Page:
        page = await self.ensure_page()
        try:
            await page.go_forward(wait_until="domcontentloaded", timeout=15000)
        except Exception:
            pass
        await asyncio.sleep(0.05)
        await self.emit_preview_or_meta(page)
        return page

    async def reload(self) -> Page:
        page = await self.ensure_page()
        try:
            await page.reload(wait_until="domcontentloaded", timeout=20000)
        except Exception:
            pass
        await asyncio.sleep(0.05)
        await self.emit_preview_or_meta(page)
        return page

    async def capture_screenshot_b64(
        self,
        page: Page | None = None,
        *,
        quality: int = 75,
        allow_cached: bool = False,
    ) -> str:
        """Capture a JPEG screenshot of the current viewport encoded as base64."""
        if (
            allow_cached
            and self._latest_frame_bytes is not None
            and (time.monotonic() - self._latest_frame_ts) < 0.5
        ):
            return base64.b64encode(self._latest_frame_bytes).decode("ascii")
        target = page or await self.ensure_page()
        raw_bytes = await target.screenshot(type="jpeg", quality=quality, full_page=False)
        self._latest_frame_bytes = raw_bytes
        self._latest_frame_ts = time.monotonic()
        return base64.b64encode(raw_bytes).decode("ascii")

    async def emit_meta(self, page: Page | None = None) -> None:
        """Push lightweight URL/title/tab metadata without encoding a screenshot."""
        try:
            target = page or await self.ensure_page()
            if target.is_closed():
                return
            url = target.url
            if url.startswith(("http://", "https://")):
                self._save_last_url(url)
            try:
                title = await target.title()
            except Exception:
                title = ""
            tabs = []
            if self._context is not None:
                for idx, pg in enumerate([p for p in self._context.pages if not p.is_closed()]):
                    tabs.append({"index": idx, "url": pg.url, "active": pg == target})
            payload = {
                "url": url,
                "title": title,
                "headless": self.headless,
                "engine": self.engine,
                "tabs": tabs,
                "streamActive": bool(self._stream_subscribers),
                "timestamp": datetime.now(timezone.utc).isoformat(),
            }
            try:
                await self._get_http_client().post(f"{self.bridge_url}/preview", json=payload)
            except Exception:
                pass
        except Exception:
            pass

    def emit_meta_background(self, page: Page | None = None) -> None:
        """Coalesced non-blocking metadata push so tool calls return immediately."""
        if self._meta_task is not None and not self._meta_task.done():
            return
        try:
            self._meta_task = asyncio.create_task(self.emit_meta(page))
        except RuntimeError:
            pass

    async def emit_preview_or_meta(self, page: Page | None = None) -> str | None:
        """Skip per-action screenshots when live CDP video streaming is active."""
        if self._stream_subscribers:
            self.emit_meta_background(page)
            return None
        return await self.emit_preview(page)

    async def emit_preview(self, page: Page | None = None) -> str | None:
        """Capture a preview screenshot (reusing fresh stream frame if available) and post to Electron."""
        try:
            target = page or await self.ensure_page()
            if target.is_closed():
                return None
            url = target.url
            if url.startswith(("http://", "https://")):
                self._save_last_url(url)
            try:
                title = await target.title()
            except Exception:
                title = ""
            screenshot_b64 = await self.capture_screenshot_b64(
                target,
                quality=55,
                allow_cached=True,
            )
            tabs = []
            if self._context is not None:
                for idx, pg in enumerate([p for p in self._context.pages if not p.is_closed()]):
                    tabs.append({"index": idx, "url": pg.url, "active": pg == target})
            payload = {
                "screenshot": screenshot_b64,
                "url": url,
                "title": title,
                "headless": self.headless,
                "engine": self.engine,
                "tabs": tabs,
                "streamActive": bool(self._stream_subscribers),
                "timestamp": datetime.now(timezone.utc).isoformat(),
            }
            try:
                await self._get_http_client().post(f"{self.bridge_url}/preview", json=payload)
            except Exception:
                pass
            return screenshot_b64
        except Exception as exc:
            logger.debug("emit_preview skipped: %s", exc)
            return None

    async def read_page_summary(self, page: Page | None = None) -> dict[str, Any]:
        """Extract visible text and redacted interactive elements with @ref indices."""
        target = page or await self.ensure_page()
        try:
            summary = await target.evaluate(_INTERACTIVE_EXTRACTOR_JS)
        except Exception as exc:
            logger.warning("Page summary extraction failed: %s", exc)
            summary = {
                "url": target.url,
                "title": "",
                "visibleText": "",
                "interactiveElements": [],
                "hasLoginForm": False,
                "hasOtpField": False,
            }
        if isinstance(summary, dict):
            url = str(summary.get("url") or target.url)
            if url.startswith(("http://", "https://")):
                self._save_last_url(url)
        return summary

    async def close(self) -> None:
        """Stop screencast, flush browser state to disk, and release Playwright resources."""
        if self._meta_task is not None and not self._meta_task.done():
            self._meta_task.cancel()
        async with self._screencast_lock:
            self._stream_subscribers.clear()
            await self._stop_screencast_locked()
        async with self._lock:
            await self._close_context_locked()
            if self._playwright is not None:
                try:
                    await self._playwright.stop()
                except Exception:
                    pass
                self._playwright = None
        if self._http_client is not None and not self._http_client.is_closed:
            try:
                await self._http_client.aclose()
            except Exception:
                pass
            self._http_client = None


async def run_takeover_session(initial_url: str | None = None) -> int:
    """Open headed persistent browser for manual takeover between agent turns."""
    manager = BrowserManager(headless=False)
    stop_event = asyncio.Event()
    loop = asyncio.get_running_loop()

    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, stop_event.set)
        except NotImplementedError:
            pass

    page = await manager.ensure_page()
    target_url = (initial_url or manager._last_url or "").strip()
    if target_url.startswith(("http://", "https://")):
        try:
            await page.goto(target_url, wait_until="domcontentloaded", timeout=20000)
        except Exception:
            pass

    if manager._context is not None:
        manager._context.on("close", lambda *_: stop_event.set())
    page.on("close", lambda *_: stop_event.set())

    await manager.emit_preview(page)
    try:
        while not stop_event.is_set():
            try:
                await asyncio.wait_for(stop_event.wait(), timeout=1.2)
                break
            except asyncio.TimeoutError:
                if page.is_closed():
                    break
                await manager.emit_preview(page)
    finally:
        await manager.close()
    return 0


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Open Muse persistent browser helper & daemon")
    parser.add_argument("--takeover", action="store_true", help="Launch headed browser for manual takeover")
    parser.add_argument("--url", default="", help="Optional initial URL to open in takeover mode")
    parser.add_argument("--daemon", action="store_true", help="Run persistent warm browser+vault daemon")
    parser.add_argument("--port", type=int, default=47822, help="Loopback daemon TCP port")
    parser.add_argument("--token", default="", help="Shared daemon auth token")
    args = parser.parse_args()

    if args.daemon:
        import server as _server_mod

        raise SystemExit(asyncio.run(_server_mod.run_daemon(args.port, args.token)))
    if args.takeover:
        raise SystemExit(asyncio.run(run_takeover_session(args.url or None)))
