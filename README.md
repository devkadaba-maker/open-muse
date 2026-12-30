# Open Muse (v0.1 — macOS Web Edition)

**Open Muse** is a native macOS Apple Silicon desktop AI web agent built with **Electron**, **Next.js**, the **Antigravity CLI (`agy`)**, a warm **Playwright** browser daemon with **real-time CDP video streaming**, and a **Blind Credential Vault** (**macOS Keychain** or optional **Proton Pass CLI**).

Instead of calling paid LLM REST APIs or hijacking your mouse and keyboard, Open Muse keeps a pre-warmed local `agy` session running behind a minimal desktop UI, drives an isolated background browser, injects logins and 2FA codes without ever revealing them to the model, and pauses for explicit human approval before high-risk actions.

![Open Muse Workspace with Live CDP Video Stream](docs/screenshots/workspace-live-stream.png)

---

## How It Works

### Architecture Overview

```mermaid
flowchart LR
    UI["Electron + Next.js UI (Chat, Approval Modal, Live Preview)"]
    Bridge["Local HTTP Bridge (127.0.0.1:47821)"]
    Agy["Pre-Warmed Antigravity CLI (agy stream-json + eager MCP)"]
    MCP["Python FastMCP Bridge (mcp-server/server.py)"]
    Daemon["Warm Browser Daemon (browser_manager.py)"]
    Browser["Chromium / Chrome (Playwright + CDP Screencast)"]
    Vault["Blind Vault (mcp-server/vault.py)"]
    Keychain["macOS Keychain (com.openmuse.vault) or pass-cli"]

    UI <-->|"IPC + MJPEG /stream"| Bridge
    UI -->|"Chat prompt"| Agy
    Agy -->|"JSONL text + tool events"| UI
    Agy <-->|"stdio JSON-RPC (mcp_open-muse-mcp_*)"| MCP
    MCP <-->|"Loopback HTTP + token (~/.open-muse/daemon.json)"| Daemon
    Daemon <-->|"Actions + @ref DOM handles"| Browser
    Browser -->|"Page.startScreencast MJPEG frames"| Bridge
    MCP -->|"POST /request-approval (blocking HITL gate)"| Bridge
    MCP -->|"blind_login / blind_fill_2fa"| Vault
    Vault <-->|"/usr/bin/security -i stdin"| Keychain
    Vault -->|"Direct DOM fill + SecretText.wipe()"| Browser
```

### Request Lifecycle (Turn by Turn)

1. **Pre-warmed startup:** When Open Muse launches, Electron starts two persistent background components so your first prompt does not pay cold-boot latency:
   - The Python **Browser Daemon** (`browser_manager.py --daemon`), which keeps Chromium warm and binds an authenticated loopback control server (`~/.open-muse/daemon.json`).
   - A persistent **Antigravity CLI** worker (`agy --input-format stream-json --output-format stream-json`) with **eager MCP schemas** preloaded from `.agents/mcp_config.json`.
2. **Direct eager tool execution:** When you send a message, `agy` immediately invokes `mcp_open-muse-mcp_*` tools (such as `browser_navigate`, `browser_click`, `browser_type`, `browser_read_page`, `blind_login`, and `blind_fill_2fa`) without extra schema-discovery round-trips.
3. **Lightweight `@ref` targeting:** Navigation and page reads tag interactive elements with short `@1`, `@2`, `@3` handles (`data-om-ref`) and scrub sensitive values (`[REDACTED]`) before returning page summaries to the AI.
4. **Live CDP video streaming:** While the right-hand **Live Browser** drawer is open, Chromium streams live JPEG frames via **CDP `Page.startScreencast`** (`GET http://127.0.0.1:47821/stream`). Playwright tool calls skip redundant per-action screenshot encoding whenever a live viewer is attached.
5. **Isolated execution & human approval:** All web actions run quietly in your isolated background browser until a login screen requires `blind_login` / `blind_fill_2fa` or a high-risk click triggers the **Approve / Deny** modal.

---

## Core Capabilities

### 1. Live CDP Video Stream & Multi-Engine Browsing

- **Demand-driven MJPEG stream (`GET /stream`):** Frames stream straight from Chromium's `Page.startScreencast` through Electron's authenticated loopback proxy (`127.0.0.1:47821`) to `<img>` in the sidebar, with automatic reconnects and interactive click (`POST /input/click`) and wheel (`POST /input/wheel`) forwarding.
- **Zero cursor/keyboard hijacking:** Persistent background browsing runs with an isolated Chrome/Chromium profile (`~/.open-muse/chrome-profile` for System Chrome / CDP, `~/.open-muse/chromium-profile` for bundled Chromium) so cookies and sessions stay warm between launches without interfering with each other. Click **Take Over (`⌘⇧B`)** to show the window temporarily for CAPTCHAs, then hand control back.
- **Native Google Sign-In Handoff:** Because Google (`accounts.google.com`) blocks automated Chromium flags (`--enable-automation`, `--remote-debugging-pipe`) and Playwright's default `--use-mock-keychain` cannot read real Chrome's macOS Keychain (`v11`) cookies, clicking **Sign in with Google** pauses Playwright cleanly, opens un-automated `/Applications/Google Chrome.app` on `~/.open-muse/chrome-profile`, and resumes headless System Chrome using macOS Keychain cookies once you finish signing in.
- **Three selectable browser engines** in **Settings (`⌘,`)**:
  1. **System Google Chrome (Recommended on macOS):** Launches `/Applications/Google Chrome.app` quietly with macOS Keychain cookie support for Google Sign-In compatibility.
  2. **Background Chromium:** Bundled headless Playwright Chromium with its own isolated persistent state (`~/.open-muse/chromium-profile`).
  3. **Attach to Chrome via CDP:** Connects to a live Chrome remote-debugging session on `http://127.0.0.1:9222` sharing the same `~/.open-muse/chrome-profile`.

---

### 2. Blind Credential Vault & Security Model

![Open Muse Settings — Blind Credential Vault & Browser Engine](docs/screenshots/settings-blind-vault.png)

Open Muse prevents passwords, TOTP 2FA secrets, and sensitive field values from ever appearing in AI context, logs, or process arguments:

- **macOS Keychain Backend (Free, Default):**
  - Stores `{ username, email, password, totp }` encrypted inside macOS Keychain under service `com.openmuse.vault`.
  - Secrets are written through `/usr/bin/security -i` over **`stdin`** (never passed as CLI flags that could appear in `ps` output or shell history).
  - Non-secret lookup metadata (`id`, `title`, `domain`, `urls`, a masked `usernameHint` like `a***@example.com`, a truncated SHA-256 `identHash`, and `hasTotp`) lives in `~/.open-muse/keychain-index.json` with `0600` permissions.
  - Supports **RFC 6238 TOTP** code generation (`totp` secret or `otpauth://` URI) inside Python for `blind_fill_2fa`.
  - Every lookup records a secret-free audit entry (timestamp, normalized domain, item title, and agent reason) in `~/.open-muse/vault-audit.jsonl` (`0600`).
- **Proton Pass CSV / JSON / ZIP Importer — Important Security Note:**
  - An exported `.csv` (or unencrypted `.json` / `.zip`) from Proton Pass is **unencrypted plaintext on disk** until you remove it. Open Muse reads it once into macOS Keychain (`import_proton_pass_export`), clears the secret strings in memory, and never retains a copy of the CSV—so **delete the export file and empty Trash immediately after importing**.
  - To avoid creating plaintext exports on disk altogether, add only the specific accounts you want Open Muse to use individually via **Settings → Blind Vault → Add Login**.
- **Proton Pass CLI Backend (Optional, Paid Proton Pass Plans):**
  - Wraps `pass-cli` using an isolated `PROTON_PASS_SESSION_DIR` and attaches `PROTON_PASS_AGENT_REASON` to lookups.
- **Blind Injection & Redaction:**
  - When `blind_login(domain, reason)` or `blind_fill_2fa(domain, reason)` runs, Python retrieves the secret, fills the DOM directly inside Playwright, calls `SecretText.wipe()`, and returns only `"Login attempted for <domain>..."` or `"2FA code submitted."` to `agy`.
  - `browser_read_page` replaces values of `password`, `otp`, `totp`, `pin`, and credit-card inputs with `[REDACTED]`.

---

### 3. Hard-Coded Human-in-the-Loop (HITL) Safety Gate

![Open Muse HITL Approval Modal](docs/screenshots/hitl-approval-modal.png)

Prompt instructions can be misunderstood or overridden, so high-risk actions are enforced in Python inside `browser_click`:

- Before clicking any target (`selector` or `@ref`), `server.py` inspects both the locator string and the live DOM element's visible text, `aria-label`, `title`, and attributes against `HIGH_RISK_PHRASES` (`confirm purchase`, `place order`, `complete order`, `submit payment`, `confirm payment`, `authorize payment`, `pay now`, `buy now`, `send money`, `wire transfer`, `delete account`, `close account`, `checkout`, `purchase`, `transfer`, `delete`, `pay`).
- When any phrase matches, Python freezes execution, captures a current page screenshot + target metadata, and blocks on `POST http://127.0.0.1:47821/request-approval`.
- Electron pops open the **Approve High-Risk Action?** modal with the matched trigger badge, target control, page URL, and live viewport screenshot. If you click **Deny**, press **Escape**, close the window, or let it time out, execution fails closed and never clicks the button.

---

### 4. Zero API Cost & Speed Controls

- **Zero API keys required:** Spawns local `agy` (`Antigravity CLI`) invisibly (`windowsHide: true`) authenticated with your existing Google account—never `@google/genai` or paid API keys.
- **Persistent CLI session:** `AgyPersistentSession` keeps one warm `agy` subprocess open across turns in a chat rather than paying full CLI startup per message.
- **Live Speed presets** in the header and Settings:
  - **Fast** (`gemini-4-hydrogen-low`, default)
  - **Balanced** (`gemini-4-hydrogen-medium`)
  - **Deep** (`gemini-4-neon-medium`)
  - **Max** (`gemini-4-neon-high`)

---

## Repository Structure

```text
open-muse/
├── .agents/
│   └── mcp_config.json          # Eager MCP server definition for Antigravity CLI (agy)
├── .gemini/
│   └── settings.json            # Project-level MCP configuration
├── docs/
│   └── screenshots/             # UI & safety gate documentation screenshots
├── GEMINI.md                    # System instructions for @ref navigation, blind auth, & HITL rules
├── .env.example                 # Template for optional CLI/vault environment overrides
├── package.json                 # Monorepo scripts (dev, build, package:mac, open:mac, test)
├── mcp-server/                  # Unified Python MCP server + warm browser daemon + blind vault
│   ├── server.py                # FastMCP tools, daemon proxy/server, HITL keyword gate, /stream HTTP
│   ├── browser_manager.py       # Persistent Playwright manager, CDP Page.startScreencast, @ref tagger
│   ├── vault.py                 # macOS Keychain blind store, RFC 6238 TOTP, Proton Pass importer/CLI
│   ├── requirements.txt
│   └── tests/
│       └── test_server.py       # Pytest suite covering vault, CDP MJPEG stream, @ref, & HITL gates
└── desktop/                     # Electron + Next.js desktop shell
    ├── electron/
    │   ├── main.ts              # Window lifecycle, daemon & agy pre-warming, Keychain IPC bridge
    │   ├── preload.ts           # Safe contextBridge API for the Next.js renderer
    │   ├── bridge.ts            # Local loopback HTTP server (:47821) + /stream MJPEG proxy
    │   ├── companionServer.ts   # Token-authenticated LAN/Tailscale HTTP + SSE + MJPEG server (:47822)
    │   ├── geminiRunner.ts      # Persistent agy stream-json runner + MCP activity parser
    │   └── __tests__/
    │       └── bridge-and-runner.test.mjs
    ├── src/
    │   ├── app/
    │   │   ├── page.tsx         # Workspace shell, session list, Speed selector, live preview host
    │   │   └── components/
    │   │       ├── ChatStream.tsx      # Markdown replies + collapsible tool/vault pills
    │   │       ├── BrowserPreview.tsx  # Live MJPEG stream, interactive click/wheel, tabs, Take Over
    │   │       ├── ApprovalModal.tsx   # Blocking HITL approval modal with screenshot preview
    │   │       └── SettingsModal.tsx   # Speed, Blind Vault, Browser Engine, & Android Companion UI
    │   └── types/
    │       ├── openMuse.ts
    │       └── window.d.ts
    └── scripts/
        └── generate-icon.py     # Generates macOS .icns app icon
└── android/                     # Native Kotlin + Jetpack Compose Android Companion app
    └── app/src/main/kotlin/com/openmuse/android/
        ├── MainActivity.kt      # Dark UI shell + openmuse://pair deep link handling
        ├── model/OpenMuseModels.kt
        ├── data/ConnectionPrefs.kt
        ├── network/
        │   ├── MjpegStreamReader.kt
        │   └── OpenMuseApiClient.kt
        └── ui/
            ├── OpenMuseViewModel.kt
            ├── ConnectScreen.kt
            ├── MainScreen.kt
            ├── ChatTab.kt
            ├── LiveBrowserTab.kt
            └── ApprovalDialog.kt
```

---

## Setup & Prerequisites (macOS Apple Silicon)

### 1. Install Python Dependencies & Playwright Chromium

```bash
uv venv --python 3.12 mcp-server/.venv
uv pip install --python mcp-server/.venv/bin/python -r mcp-server/requirements.txt
mcp-server/.venv/bin/playwright install chromium
```

### 2. Install & Sign Into Antigravity CLI (`agy`)

```bash
curl -fsSL https://antigravity.google/cli/install.sh | bash
agy login
agy login --status
```

### 3. Configure Blind Credential Vault

1. Launch **Open Muse** and open **Settings (`⌘,`)** (or the gear icon in the bottom-left footer).
2. Under **Blind Credential Vault → macOS Keychain**:
   - Click **Add Login** to save credentials and optional TOTP secrets directly inside macOS Keychain; **or**
   - Export from Proton Pass (**Settings → Export → CSV** or **unencrypted ZIP/JSON**), click **Import from Proton Pass (.csv / .json / .zip)**, then **delete the temporary export file and empty Trash**.
3. *(Optional, for paid Proton Pass Plus/Unlimited plans)* Switch the backend selector to **Proton Pass CLI** and authenticate `pass-cli`.

### 4. Build & Launch Open Muse

**Development mode:**

```bash
npm --prefix desktop install
npm run dev
```

**Native macOS App (`.app` & `.dmg`):**

```bash
npm run package:mac
npm run open:mac
```

Build outputs are placed in `desktop/release/`:
- `desktop/release/mac-arm64/Open Muse.app`
- `desktop/release/Open Muse-0.1.0-arm64.dmg`

---

## Android Companion App

Control Open Muse from your Android phone over **Wi-Fi**, **Tailscale** (recommended for remote access), or **Android Emulator (`10.0.2.2:47822`)** while keeping **zero API cost (`agy`)**, **macOS Keychain Blind Vault**, **Google Sign-In Chrome cookies**, **live MJPEG video streaming**, and **HITL approval modals** running safely on your Mac.

### Build & Install the APK

```bash
cd android
./gradlew assembleDebug
# Sideload onto a USB-debugging Android phone:
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

The debug APK is generated at `android/app/build/outputs/apk/debug/app-debug.apk`.

### Pair Android with Your Mac

1. Launch **Open Muse** on your Mac and open **Settings (`⌘,`) → Android Companion (LAN / Tailscale)** (enabled by default on port `47822`).
2. Click **Copy Pairing Link** (`openmuse://pair?url=...&token=...`) or **Copy Token**.
3. Open **Open Muse** on Android:
   - Tap **Paste Link** (or enter your Mac's Wi-Fi / Tailscale URL and token manually), then tap **Connect to Mac**.
   - On an Android Emulator running on the same Mac, tap **Emulator (`10.0.2.2`)** + paste the token.

---

## Verification & Tests

Run the Python, TypeScript/Electron, and Android test suites:

```bash
mcp-server/.venv/bin/pytest -v mcp-server/tests/test_server.py
npm run typecheck
npm run test
npm run build
cd android && ./gradlew testDebugUnitTest assembleDebug
```
