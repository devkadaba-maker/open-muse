import { app, BrowserWindow, dialog, ipcMain, Menu, shell } from "electron";
import { ChildProcess, execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { ApprovalRequestEvent, LocalBridgeServer } from "./bridge";
import { CompanionServer, getLocalLanUrls } from "./companionServer";
import {
  AgyPersistentSession,
  DEFAULT_AGY_MODEL,
  GeminiTurnHandle,
  isLegacyGeminiBin,
  spawnGeminiTurn,
} from "./geminiRunner";

const execFileAsync = promisify(execFile);

const DEV_PROJECT_ROOT = path.resolve(__dirname, "../..");
const OPEN_MUSE_DATA_DIR = path.join(os.homedir(), ".open-muse");
const SESSIONS_FILE = path.join(OPEN_MUSE_DATA_DIR, "sessions.json");
const CONFIG_FILE = path.join(OPEN_MUSE_DATA_DIR, "config.json");
const USER_ENV_FILE = path.join(OPEN_MUSE_DATA_DIR, ".env");
const DAEMON_FILE = path.join(OPEN_MUSE_DATA_DIR, "daemon.json");
const PACKAGED_WORKSPACE_DIR = path.join(OPEN_MUSE_DATA_DIR, "workspace");
const BRIDGE_PORT = Number(process.env.OPEN_MUSE_BRIDGE_PORT || 47821);
const BRIDGE_URL = `http://127.0.0.1:${BRIDGE_PORT}`;
const COMPANION_PORT = Number(process.env.OPEN_MUSE_COMPANION_PORT || 47822);
const PLACEHOLDER_TOKEN_PREFIX = "pst_replace_with_";
const CHROME_APP_BIN = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

interface PersistedConfig {
  browserEngine: "chromium" | "chrome" | "cdp";
  cdpUrl: string;
  vaultBackend: "keychain" | "proton-pass";
  protonPassVault: string;
  model: string;
  companionEnabled: boolean;
  companionPort: number;
  companionToken: string;
}

const EAGER_MCP_TOOLS = {
  browser_navigate: { eager: true },
  browser_click: { eager: true },
  browser_type: { eager: true },
  browser_read_page: { eager: true },
  browser_scroll: { eager: true },
  browser_back: { eager: true },
  browser_forward: { eager: true },
  browser_tabs: { eager: true },
  blind_login: { eager: true },
  blind_fill_2fa: { eager: true },
};

interface DaemonHandle {
  proc: ChildProcess;
  url: string;
  token: string;
}

let mainWindow: BrowserWindow | null = null;
let bridge: LocalBridgeServer | null = null;
let companionServer: CompanionServer | null = null;
let latestPendingApproval: ApprovalRequestEvent | null = null;
let staticServer: import("node:http").Server | null = null;
let activeTurn: { chatId: string; handle: GeminiTurnHandle } | null = null;
let daemonHandle: DaemonHandle | null = null;
let daemonStartPromise: Promise<DaemonHandle | null> | null = null;
let nativeSignInProc: ChildProcess | null = null;
let nativeSignInResumeUrl = "";
let nativeSignInResuming = false;
const agySession = new AgyPersistentSession();

function getMcpServerDir(): string {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, "mcp-server");
  }
  return path.join(DEV_PROJECT_ROOT, "mcp-server");
}

function getGeminiWorkspaceDir(): string {
  if (app.isPackaged) {
    return PACKAGED_WORKSPACE_DIR;
  }
  return DEV_PROJECT_ROOT;
}

function parseDotEnvFile(envPath: string): Record<string, string> {
  const parsed: Record<string, string> = {};
  try {
    if (!fs.existsSync(envPath)) {
      return parsed;
    }
    const content = fs.readFileSync(envPath, "utf-8");
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) {
        continue;
      }
      const eqIdx = line.indexOf("=");
      if (eqIdx <= 0) {
        continue;
      }
      const key = line.slice(0, eqIdx).trim();
      let val = line.slice(eqIdx + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      parsed[key] = val;
    }
  } catch {
    // Ignore unreadable .env files
  }
  return parsed;
}

function writeUserDotEnvUpdates(updates: Record<string, string | undefined>): void {
  fs.mkdirSync(OPEN_MUSE_DATA_DIR, { recursive: true });
  const existing = parseDotEnvFile(USER_ENV_FILE);
  for (const [k, v] of Object.entries(updates)) {
    if (typeof v === "string") {
      existing[k] = v;
    }
  }
  const lines = Object.entries(existing)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}=${v}`);
  fs.writeFileSync(USER_ENV_FILE, lines.join("\n") + (lines.length ? "\n" : ""), {
    encoding: "utf-8",
    mode: 0o600,
  });
  try {
    fs.chmodSync(USER_ENV_FILE, 0o600);
  } catch {
    // Ignore
  }
}

function readPersistedConfig(): PersistedConfig {
  const envMerged = {
    ...parseDotEnvFile(path.join(DEV_PROJECT_ROOT, ".env")),
    ...parseDotEnvFile(USER_ENV_FILE),
  };
  const defaultVaultBackend: "keychain" | "proton-pass" =
    process.platform === "darwin" ? "keychain" : "proton-pass";
  const defaultBrowserEngine: "chromium" | "chrome" =
    process.platform === "darwin" && fs.existsSync(CHROME_APP_BIN) ? "chrome" : "chromium";
  const defaults: PersistedConfig = {
    browserEngine: defaultBrowserEngine,
    cdpUrl: "http://127.0.0.1:9222",
    vaultBackend: defaultVaultBackend,
    protonPassVault: envMerged.PROTON_PASS_VAULT || "OpenMuse",
    model: DEFAULT_AGY_MODEL,
    companionEnabled: true,
    companionPort: COMPANION_PORT,
    companionToken: "",
  };
  try {
    if (!fs.existsSync(CONFIG_FILE)) {
      const created: PersistedConfig = {
        ...defaults,
        companionToken: randomBytes(32).toString("hex"),
      };
      writePersistedConfig(created);
      return created;
    }
    const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf-8")) as Partial<PersistedConfig>;
    const engine =
      raw.browserEngine === "chrome" ||
      raw.browserEngine === "cdp" ||
      raw.browserEngine === "chromium"
        ? raw.browserEngine
        : defaultBrowserEngine;
    const vaultBackend =
      raw.vaultBackend === "proton-pass" || raw.vaultBackend === "keychain"
        ? raw.vaultBackend
        : defaultVaultBackend;
    const rawToken =
      typeof raw.companionToken === "string" && raw.companionToken.trim()
        ? raw.companionToken.trim()
        : "";
    const companionToken = rawToken || randomBytes(32).toString("hex");
    const parsedCfg: PersistedConfig = {
      browserEngine: engine,
      cdpUrl: typeof raw.cdpUrl === "string" && raw.cdpUrl.trim() ? raw.cdpUrl.trim() : defaults.cdpUrl,
      vaultBackend,
      protonPassVault:
        typeof raw.protonPassVault === "string" && raw.protonPassVault.trim()
          ? raw.protonPassVault.trim()
          : defaults.protonPassVault,
      model:
        typeof raw.model === "string" && raw.model.trim()
          ? raw.model.trim()
          : defaults.model,
      companionEnabled:
        typeof raw.companionEnabled === "boolean" ? raw.companionEnabled : defaults.companionEnabled,
      companionPort:
        typeof raw.companionPort === "number" && raw.companionPort > 0
          ? raw.companionPort
          : defaults.companionPort,
      companionToken,
    };
    if (!rawToken) {
      writePersistedConfig(parsedCfg);
    }
    return parsedCfg;
  } catch {
    return {
      ...defaults,
      companionToken: randomBytes(32).toString("hex"),
    };
  }
}

function writePersistedConfig(cfg: PersistedConfig): void {
  fs.mkdirSync(OPEN_MUSE_DATA_DIR, { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), { encoding: "utf-8", mode: 0o600 });
  try {
    fs.chmodSync(CONFIG_FILE, 0o600);
  } catch {
    // Ignore permission update failure
  }
}

function resolvePythonBin(): string {
  const explicit = (process.env.OPEN_MUSE_PYTHON_BIN || "").trim();
  if (explicit && fs.existsSync(explicit)) {
    return explicit;
  }
  const userVenv = path.join(OPEN_MUSE_DATA_DIR, "venv", "bin", "python");
  const devVenv = path.join(DEV_PROJECT_ROOT, "mcp-server", ".venv", "bin", "python");
  const candidates = app.isPackaged ? [userVenv, devVenv] : [devVenv, userVenv];
  for (const cand of candidates) {
    if (fs.existsSync(cand)) {
      return cand;
    }
  }
  return process.platform === "win32" ? "python" : "python3";
}

function findNvmBinDirs(): string[] {
  const nvmVersionsDir = path.join(os.homedir(), ".nvm", "versions", "node");
  try {
    if (!fs.existsSync(nvmVersionsDir)) {
      return [];
    }
    const entries = fs
      .readdirSync(nvmVersionsDir)
      .sort()
      .reverse()
      .map((dir) => path.join(nvmVersionsDir, dir, "bin"))
      .filter((binDir) => fs.existsSync(binDir));
    return entries;
  } catch {
    return [];
  }
}

function getAugmentedEnv(): NodeJS.ProcessEnv {
  const repoEnv = app.isPackaged ? {} : parseDotEnvFile(path.join(DEV_PROJECT_ROOT, ".env"));
  const userEnv = parseDotEnvFile(USER_ENV_FILE);
  const cfg = readPersistedConfig();
  const merged: NodeJS.ProcessEnv = {
    ...repoEnv,
    ...userEnv,
    ...process.env,
    OPEN_MUSE_VAULT_BACKEND: cfg.vaultBackend,
    PROTON_PASS_VAULT: cfg.protonPassVault,
    OPEN_MUSE_BROWSER_ENGINE: cfg.browserEngine,
    OPEN_MUSE_CDP_URL: cfg.cdpUrl,
    OPEN_MUSE_BRIDGE_URL: BRIDGE_URL,
  };
  const extraPaths = [
    path.dirname(resolvePythonBin()),
    ...findNvmBinDirs(),
    path.join(os.homedir(), ".local", "bin"),
    path.join(os.homedir(), ".npm-global", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
  ];
  const currentPath = merged.PATH || "";
  merged.PATH = Array.from(new Set([...extraPaths, ...currentPath.split(path.delimiter)]))
    .filter(Boolean)
    .join(path.delimiter);
  return merged;
}

function hasProtonPassToken(env: NodeJS.ProcessEnv): boolean {
  const tok = (env.PROTON_PASS_PERSONAL_ACCESS_TOKEN || env.PROTON_PASS_AGENT_TOKEN || "").trim();
  return Boolean(tok) && !tok.startsWith(PLACEHOLDER_TOKEN_PREFIX);
}

function ensureAntigravityMcpRegistered(): void {
  try {
    const configDir = path.join(os.homedir(), ".gemini", "config");
    const mcpConfigPath = path.join(configDir, "mcp_config.json");
    fs.mkdirSync(configDir, { recursive: true });

    let existing: { mcpServers?: Record<string, unknown>; [key: string]: unknown } = {};
    if (fs.existsSync(mcpConfigPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(mcpConfigPath, "utf-8")) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          existing = parsed as typeof existing;
        }
      } catch {
        existing = {};
      }
    }

    const servers =
      existing.mcpServers && typeof existing.mcpServers === "object" && !Array.isArray(existing.mcpServers)
        ? { ...existing.mcpServers }
        : {};

    servers["open-muse-mcp"] = {
      command: resolvePythonBin(),
      args: [path.join(getMcpServerDir(), "server.py")],
      env: {
        PYTHONUNBUFFERED: "1",
        OPEN_MUSE_BRIDGE_URL: BRIDGE_URL,
      },
      tools: EAGER_MCP_TOOLS,
    };

    fs.writeFileSync(
      mcpConfigPath,
      JSON.stringify({ ...existing, mcpServers: servers }, null, 2),
      "utf-8"
    );
  } catch {
    // Non-fatal if home config cannot be updated
  }
}

function ensurePackagedWorkspace(): void {
  ensureAntigravityMcpRegistered();
  if (!app.isPackaged) {
    return;
  }
  const geminiDir = path.join(PACKAGED_WORKSPACE_DIR, ".gemini");
  const agentsDir = path.join(PACKAGED_WORKSPACE_DIR, ".agents");
  fs.mkdirSync(geminiDir, { recursive: true });
  fs.mkdirSync(agentsDir, { recursive: true });

  const templateGeminiMd = path.join(process.resourcesPath, "workspace", "GEMINI.md");
  const destGeminiMd = path.join(PACKAGED_WORKSPACE_DIR, "GEMINI.md");
  if (fs.existsSync(templateGeminiMd)) {
    fs.copyFileSync(templateGeminiMd, destGeminiMd);
  }

  const mcpServerEntry = {
    command: resolvePythonBin(),
    args: [path.join(getMcpServerDir(), "server.py")],
    env: {
      PYTHONUNBUFFERED: "1",
      OPEN_MUSE_BRIDGE_URL: BRIDGE_URL,
    },
    tools: EAGER_MCP_TOOLS,
  };

  fs.writeFileSync(
    path.join(agentsDir, "mcp_config.json"),
    JSON.stringify({ mcpServers: { "open-muse-mcp": mcpServerEntry } }, null, 2),
    "utf-8"
  );

  const settingsPayload = {
    mcpServers: {
      "open-muse-mcp": {
        ...mcpServerEntry,
        cwd: PACKAGED_WORKSPACE_DIR,
        trust: true,
        timeout: 300000,
      },
    },
  };
  fs.writeFileSync(
    path.join(geminiDir, "settings.json"),
    JSON.stringify(settingsPayload, null, 2),
    "utf-8"
  );
}

function sendToRenderer(channel: string, payload: unknown): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function removeDaemonFile(): void {
  try {
    if (fs.existsSync(DAEMON_FILE)) {
      fs.unlinkSync(DAEMON_FILE);
    }
  } catch {
    // Ignore
  }
}

async function stopBrowserDaemon(): Promise<void> {
  removeDaemonFile();
  const current = daemonHandle;
  daemonHandle = null;
  if (!current) {
    return;
  }
  const proc = current.proc;
  if (proc.exitCode !== null || proc.killed) {
    return;
  }
  await new Promise<void>((resolve) => {
    const forceTimer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        // Ignore
      }
      resolve();
    }, 3000);

    proc.once("exit", () => {
      clearTimeout(forceTimer);
      resolve();
    });

    try {
      proc.kill("SIGTERM");
    } catch {
      clearTimeout(forceTimer);
      resolve();
    }
  });
}

async function startBrowserDaemon(): Promise<DaemonHandle | null> {
  if (daemonHandle && daemonHandle.proc.exitCode === null) {
    return daemonHandle;
  }
  if (daemonStartPromise) {
    return daemonStartPromise;
  }

  daemonStartPromise = (async () => {
    const pythonBin = resolvePythonBin();
    const scriptPath = path.join(getMcpServerDir(), "browser_manager.py");
    if (!fs.existsSync(scriptPath)) {
      return null;
    }
    const token = randomBytes(24).toString("hex");
    const env = getAugmentedEnv();

    return await new Promise<DaemonHandle | null>((resolve) => {
      const proc = spawn(
        pythonBin,
        [scriptPath, "--daemon", "--port", "0", "--token", token],
        {
          cwd: getMcpServerDir(),
          env,
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        }
      );

      let settled = false;
      let stdoutBuf = "";

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve(null);
        }
      }, 10_000);

      proc.stdout?.setEncoding("utf-8");
      proc.stdout?.on("data", (chunk: string) => {
        if (settled) return;
        stdoutBuf += chunk;
        const idx = stdoutBuf.indexOf("\n");
        if (idx === -1) return;
        const line = stdoutBuf.slice(0, idx).trim();
        try {
          const parsed = JSON.parse(line) as { ok?: boolean; port?: number };
          if (parsed.ok && typeof parsed.port === "number") {
            settled = true;
            clearTimeout(timer);
            const url = `http://127.0.0.1:${parsed.port}`;
            const handle: DaemonHandle = { proc, url, token };
            daemonHandle = handle;
            fs.mkdirSync(OPEN_MUSE_DATA_DIR, { recursive: true });
            fs.writeFileSync(
              DAEMON_FILE,
              JSON.stringify({ url, token, pid: proc.pid }),
              { encoding: "utf-8", mode: 0o600 }
            );
            bridge?.setMcpControl(url, token);
            resolve(handle);
          }
        } catch {
          // Wait for valid JSON handshake line
        }
      });

      proc.once("error", () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(null);
        }
      });

      proc.once("exit", () => {
        if (daemonHandle?.proc === proc) {
          daemonHandle = null;
          removeDaemonFile();
          bridge?.clearMcpControl();
        }
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(null);
        }
      });
    });
  })();

  try {
    return await daemonStartPromise;
  } finally {
    daemonStartPromise = null;
  }
}

async function callDaemon(
  endpoint: string,
  payload: Record<string, unknown> = {}
): Promise<{ ok: boolean; output?: string; error?: string; data?: Record<string, unknown> }> {
  const handle = await startBrowserDaemon();
  if (!handle) {
    return { ok: false, error: "Warm browser daemon unavailable. Check Python environment." };
  }
  try {
    const resp = await fetch(`${handle.url}${endpoint}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Open-Muse-Token": handle.token,
      },
      body: JSON.stringify(payload),
    });
    const data = (await resp.json()) as Record<string, unknown>;
    if (!resp.ok) {
      return {
        ok: false,
        error: typeof data.error === "string" ? data.error : `Daemon HTTP ${resp.status}`,
      };
    }
    return {
      ok: true,
      output: typeof data.output === "string" ? data.output : undefined,
      data,
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function readSessions(): unknown[] {
  try {
    if (!fs.existsSync(SESSIONS_FILE)) {
      return [];
    }
    const raw = fs.readFileSync(SESSIONS_FILE, "utf-8");
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeSessions(sessions: unknown[]): void {
  fs.mkdirSync(OPEN_MUSE_DATA_DIR, { recursive: true });
  const tempPath = `${SESSIONS_FILE}.tmp`;
  fs.writeFileSync(tempPath, JSON.stringify(sessions, null, 2), "utf-8");
  fs.renameSync(tempPath, SESSIONS_FILE);
}

async function checkGeminiStatus(env: NodeJS.ProcessEnv) {
  const bin = (env.OPEN_MUSE_CLI_BIN || env.GEMINI_CLI_BIN || "agy").trim() || "agy";
  const isLegacy = path.basename(bin).toLowerCase().startsWith("gemini");
  try {
    const { stdout } = await execFileAsync(bin, ["--version"], {
      env,
      timeout: 5000,
      windowsHide: true,
    });
    const version = stdout.trim().split(/\r?\n/)[0] || "installed";
    if (!isLegacy) {
      let authenticated = false;
      try {
        await execFileAsync(bin, ["login", "--status"], {
          env,
          timeout: 5000,
          windowsHide: true,
        });
        authenticated = true;
      } catch {
        authenticated = false;
      }
      return {
        installed: true,
        authenticated,
        version,
        label: authenticated ? `Ready (agy ${version})` : "Sign-in needed",
      };
    }

    const geminiDir = path.join(os.homedir(), ".gemini");
    const hasOAuthCreds =
      fs.existsSync(path.join(geminiDir, "oauth_creds.json")) ||
      fs.existsSync(path.join(geminiDir, "google_accounts.json"));
    return {
      installed: true,
      authenticated: hasOAuthCreds,
      version,
      label: hasOAuthCreds ? `Ready (${version})` : "Sign-in needed",
    };
  } catch {
    return {
      installed: false,
      authenticated: false,
      version: "",
      label: "Not installed",
    };
  }
}

async function checkProtonPassStatus(env: NodeJS.ProcessEnv) {
  const pythonBin = resolvePythonBin();
  const vaultScript = path.join(getMcpServerDir(), "vault.py");
  try {
    const { stdout } = await execFileAsync(pythonBin, [vaultScript, "--status"], {
      cwd: getMcpServerDir(),
      env,
      timeout: 12000,
      windowsHide: true,
    });
    const data = JSON.parse(stdout) as {
      backend?: string;
      installed?: boolean;
      cliVersion?: string;
      tokenConfigured?: boolean;
      authMode?: string;
      connected?: boolean;
      vaultName?: string;
      vaults?: string[];
      itemCount?: number;
      message?: string;
    };
    const vaultName = data.vaultName || "OpenMuse";
    const backend = data.backend === "proton-pass" ? "proton-pass" : "keychain";
    return {
      backend,
      installed: Boolean(data.installed),
      cliVersion: data.cliVersion || "",
      tokenConfigured: Boolean(data.tokenConfigured),
      authMode: data.authMode || "none",
      connected: Boolean(data.connected),
      vaultName,
      vaults: Array.isArray(data.vaults) ? data.vaults : [],
      itemCount: typeof data.itemCount === "number" ? data.itemCount : 0,
      label:
        data.message ||
        (data.connected ? `Connected (${vaultName})` : "Disconnected"),
    };
  } catch {
    return {
      backend: "keychain",
      installed: false,
      tokenConfigured: false,
      connected: false,
      vaultName: env.PROTON_PASS_VAULT || "OpenMuse",
      vaults: [],
      itemCount: 0,
      label: "Check failed",
    };
  }
}

function getSettingsSnapshot() {
  const cfg = readPersistedConfig();
  const env = getAugmentedEnv();
  return {
    browserEngine: cfg.browserEngine,
    cdpUrl: cfg.cdpUrl,
    vaultBackend: cfg.vaultBackend,
    protonPassVault: cfg.protonPassVault,
    hasProtonPassToken: hasProtonPassToken(env),
    model: cfg.model,
  };
}

function warmAgyIfReady(sessionId: string | null = null): void {
  if (activeTurn || agySession.isRunningTurn()) {
    return;
  }
  const cfg = readPersistedConfig();
  const env = getAugmentedEnv();
  const cliBin = (env.OPEN_MUSE_CLI_BIN || env.GEMINI_CLI_BIN || "agy").trim() || "agy";
  if (daemonHandle) {
    env.OPEN_MUSE_DAEMON_URL = daemonHandle.url;
    env.OPEN_MUSE_DAEMON_TOKEN = daemonHandle.token;
  }
  agySession.warm({
    projectRoot: getGeminiWorkspaceDir(),
    sessionId,
    model: cfg.model,
    geminiBin: cliBin,
    bridgeUrl: BRIDGE_URL,
    env,
  });
}

async function buildStatusReport() {
  const env = getAugmentedEnv();
  const [gemini, protonPass] = await Promise.all([
    checkGeminiStatus(env),
    checkProtonPassStatus(env),
  ]);
  return {
    gemini,
    protonPass,
    settings: getSettingsSnapshot(),
  };
}

function setModelPreset(model: string) {
  const prev = readPersistedConfig();
  const nextModel = (model || "").trim() || DEFAULT_AGY_MODEL;
  if (nextModel !== prev.model) {
    writePersistedConfig({ ...prev, model: nextModel });
    warmAgyIfReady(null);
  }
  return { ok: true, settings: getSettingsSnapshot() };
}

function deleteSessionById(chatId: string): void {
  const sessions = readSessions().filter(
    (item) =>
      !item ||
      typeof item !== "object" ||
      (item as { id?: unknown }).id !== chatId
  );
  writeSessions(sessions);
  companionServer?.broadcastEvent("sessions_updated", { count: sessions.length });
}

function resolveApprovalDecision(requestId: string, approved: boolean): boolean {
  const resolved = bridge?.resolveApproval(requestId, Boolean(approved)) ?? false;
  if (latestPendingApproval?.requestId === requestId) {
    latestPendingApproval = null;
  }
  if (resolved) {
    const payload = { requestId, approved: Boolean(approved) };
    sendToRenderer("approval:resolved", payload);
    companionServer?.broadcastEvent("approval_resolved", payload);
  }
  return resolved;
}

async function toggleBrowserTakeover(takeover: boolean) {
  if (!bridge) {
    return {
      ok: false,
      mode: { headless: true, takeoverActive: false, lastUrl: "", nativeSignInActive: false },
      error: "Bridge not initialized",
    };
  }
  await startBrowserDaemon();
  const res = await callDaemon("/control/toggle-visibility", { headless: !takeover });
  const headless = typeof res.data?.headless === "boolean" ? res.data.headless : !takeover;
  const engine = typeof res.data?.engine === "string" ? res.data.engine : undefined;
  const mode = bridge.setBrowserMode(headless, !headless, engine, false);
  sendToRenderer("browser:mode-changed", mode);
  companionServer?.broadcastEvent("browser_mode", mode);
  return { ok: res.ok, mode, error: res.error };
}

async function startChatTurn(payload: {
  chatId: string;
  prompt: string;
  geminiSessionId?: string | null;
  history?: Array<{ role: "user" | "assistant"; content: string }>;
}): Promise<{ started: boolean; error?: string }> {
  if (activeTurn) {
    return { started: false, error: "An agent run is already in progress." };
  }
  const prompt = (payload?.prompt || "").trim();
  if (!prompt) {
    return { started: false, error: "Prompt cannot be empty." };
  }

  ensurePackagedWorkspace();
  const daemon = await startBrowserDaemon();
  const cfg = readPersistedConfig();
  const env = getAugmentedEnv();
  const cliBin = (env.OPEN_MUSE_CLI_BIN || env.GEMINI_CLI_BIN || "agy").trim() || "agy";
  if (daemon) {
    env.OPEN_MUSE_DAEMON_URL = daemon.url;
    env.OPEN_MUSE_DAEMON_TOKEN = daemon.token;
  }

  const emitChatEvent = (chatEvt: Record<string, unknown>) => {
    sendToRenderer("chat:event", chatEvt);
    companionServer?.broadcastEvent("chat_event", chatEvt);
  };

  const turnCallbacks = {
    prompt,
    projectRoot: getGeminiWorkspaceDir(),
    sessionId: payload.geminiSessionId,
    model: cfg.model,
    history: payload.history,
    geminiBin: cliBin,
    bridgeUrl: BRIDGE_URL,
    env,
    onEvent: (event: import("./geminiRunner").GeminiStreamEvent) => {
      switch (event.type) {
        case "init":
          emitChatEvent({
            chatId: payload.chatId,
            kind: "init",
            sessionId: event.sessionId,
          });
          break;
        case "text":
          emitChatEvent({
            chatId: payload.chatId,
            kind: "text",
            content: event.content,
            delta: event.delta,
          });
          break;
        case "tool_use":
          emitChatEvent({
            chatId: payload.chatId,
            kind: "tool_use",
            tool: event.tool,
          });
          break;
        case "tool_result":
          emitChatEvent({
            chatId: payload.chatId,
            kind: "tool_result",
            toolId: event.id,
            toolStatus: event.status,
            detail: event.detail,
          });
          break;
        case "error":
          emitChatEvent({
            chatId: payload.chatId,
            kind: "error",
            message: event.message,
          });
          break;
        case "result":
          if (event.sessionId) {
            emitChatEvent({
              chatId: payload.chatId,
              kind: "init",
              sessionId: event.sessionId,
            });
          }
          break;
      }
    },
    onDone: ({
      exitCode,
      sessionId,
      stderr,
    }: {
      exitCode: number | null;
      sessionId?: string;
      stderr: string;
    }) => {
      if (activeTurn?.handle === handle) {
        activeTurn = null;
      }
      if (exitCode !== 0 && stderr) {
        emitChatEvent({
          chatId: payload.chatId,
          kind: "error",
          message: stderr.slice(0, 600),
        });
      }
      emitChatEvent({
        chatId: payload.chatId,
        kind: "done",
        exitCode,
        sessionId,
      });
    },
  };

  const handle = isLegacyGeminiBin(cliBin)
    ? spawnGeminiTurn(turnCallbacks)
    : agySession.sendTurn(turnCallbacks);

  activeTurn = { chatId: payload.chatId, handle };
  return { started: true };
}

function abortActiveChatTurn(chatId?: string): { aborted: boolean } {
  if (activeTurn && (!chatId || activeTurn.chatId === chatId)) {
    activeTurn.handle.abort();
    bridge?.denyAllPending("Run aborted by user");
    if (latestPendingApproval) {
      const reqId = latestPendingApproval.requestId;
      latestPendingApproval = null;
      sendToRenderer("approval:resolved", { requestId: reqId, approved: false });
      companionServer?.broadcastEvent("approval_resolved", {
        requestId: reqId,
        approved: false,
      });
    }
    return { aborted: true };
  }
  return { aborted: false };
}

function getCompanionSnapshot() {
  const cfg = readPersistedConfig();
  const activePort = companionServer?.isRunning() ? companionServer.getPort() : cfg.companionPort;
  const urls = getLocalLanUrls(activePort);
  const primaryUrl = urls[0] || `http://127.0.0.1:${activePort}`;
  const pairingUri = `openmuse://pair?url=${encodeURIComponent(primaryUrl)}&token=${encodeURIComponent(cfg.companionToken)}`;
  return {
    enabled: cfg.companionEnabled,
    running: Boolean(companionServer?.isRunning()),
    port: activePort,
    urls,
    token: cfg.companionToken,
    pairingUri,
  };
}

async function syncCompanionServerLifecycle(): Promise<void> {
  const cfg = readPersistedConfig();
  if (!cfg.companionEnabled) {
    if (companionServer) {
      await companionServer.close();
      companionServer = null;
    }
    return;
  }
  if (companionServer?.isRunning()) {
    return;
  }
  const srv = new CompanionServer({
    port: cfg.companionPort || COMPANION_PORT,
    getToken: () => readPersistedConfig().companionToken,
    getBridgePort: () => bridge?.getPort() || BRIDGE_PORT,
    getStatus: async () => await buildStatusReport(),
    getBrowserMode: () =>
      bridge?.getBrowserMode() ?? {
        headless: true,
        takeoverActive: false,
        lastUrl: "",
        engine: readPersistedConfig().browserEngine,
        nativeSignInActive: false,
      },
    getLatestPreview: () => bridge?.getLatestPreview() ?? null,
    getPendingApproval: () => latestPendingApproval,
    listSessions: () => readSessions(),
    saveSessions: (sessions) => {
      writeSessions(sessions);
      sendToRenderer("sessions:updated", null);
      companionServer?.broadcastEvent("sessions_updated", { count: sessions.length });
    },
    deleteSession: (chatId) => {
      deleteSessionById(chatId);
      sendToRenderer("sessions:updated", null);
    },
    sendChat: async (payload) => await startChatTurn(payload),
    abortChat: (chatId) => abortActiveChatTurn(chatId),
    setModel: (model) => setModelPreset(model),
    respondApproval: (requestId, approved) => ({
      resolved: resolveApprovalDecision(requestId, approved),
    }),
    callDaemon: async (endpoint, body) => {
      await startBrowserDaemon();
      return await callDaemon(endpoint, body);
    },
    setTakeover: async (takeover) => await toggleBrowserTakeover(takeover),
  });
  await srv.start();
  companionServer = srv;
}

function registerIpcHandlers(): void {
  ipcMain.handle("status:check", async () => {
    const report = await buildStatusReport();
    return { gemini: report.gemini, protonPass: report.protonPass };
  });

  ipcMain.handle("companion:info", () => getCompanionSnapshot());

  ipcMain.handle("companion:set-enabled", async (_evt, payload: { enabled: boolean }) => {
    const prev = readPersistedConfig();
    writePersistedConfig({ ...prev, companionEnabled: Boolean(payload?.enabled) });
    await syncCompanionServerLifecycle();
    return getCompanionSnapshot();
  });

  ipcMain.handle("companion:regenerate-token", () => {
    const prev = readPersistedConfig();
    writePersistedConfig({
      ...prev,
      companionToken: randomBytes(32).toString("hex"),
    });
    return getCompanionSnapshot();
  });

  ipcMain.handle("settings:get", () => getSettingsSnapshot());

  ipcMain.handle(
    "settings:save",
    async (
      _evt,
      payload: {
        browserEngine?: string;
        cdpUrl?: string;
        vaultBackend?: string;
        protonPassVault?: string;
        protonPassToken?: string;
      }
    ) => {
      const prev = readPersistedConfig();
      const nextEngine =
        payload.browserEngine === "chrome" || payload.browserEngine === "cdp"
          ? payload.browserEngine
          : "chromium";
      const nextBackend =
        payload.vaultBackend === "proton-pass" || payload.vaultBackend === "keychain"
          ? payload.vaultBackend
          : prev.vaultBackend;
      const nextModel =
        typeof (payload as { model?: unknown }).model === "string" &&
        String((payload as { model?: unknown }).model).trim()
          ? String((payload as { model?: unknown }).model).trim()
          : prev.model;
      const nextCfg: PersistedConfig = {
        ...prev,
        browserEngine: nextEngine,
        cdpUrl: (payload.cdpUrl || prev.cdpUrl || "http://127.0.0.1:9222").trim(),
        vaultBackend: nextBackend,
        protonPassVault: (payload.protonPassVault || prev.protonPassVault || "OpenMuse").trim(),
        model: nextModel,
      };
      writePersistedConfig(nextCfg);

      if (nextCfg.model !== prev.model) {
        warmAgyIfReady(null);
      }

      const envUpdates: Record<string, string | undefined> = {
        OPEN_MUSE_VAULT_BACKEND: nextCfg.vaultBackend,
        PROTON_PASS_VAULT: nextCfg.protonPassVault,
      };
      if (typeof payload.protonPassToken === "string" && payload.protonPassToken.trim()) {
        envUpdates.PROTON_PASS_PERSONAL_ACCESS_TOKEN = payload.protonPassToken.trim();
      }
      writeUserDotEnvUpdates(envUpdates);

      if (nextCfg.browserEngine !== prev.browserEngine || nextCfg.cdpUrl !== prev.cdpUrl) {
        const res = await callDaemon("/control/set-engine", {
          engine: nextCfg.browserEngine,
          cdpUrl: nextCfg.cdpUrl,
        });
        const isHeadless =
          typeof res.data?.headless === "boolean"
            ? res.data.headless
            : nextCfg.browserEngine !== "cdp";
        const mode = bridge?.setBrowserMode(isHeadless, !isHeadless, nextCfg.browserEngine);
        if (mode) {
          sendToRenderer("browser:mode-changed", mode);
        }
        if (!res.ok) {
          return { ok: false, settings: getSettingsSnapshot(), error: res.error };
        }
      }

      return { ok: true, settings: getSettingsSnapshot() };
    }
  );

  ipcMain.handle("vault:list-items", async () => {
    const pythonBin = resolvePythonBin();
    const vaultScript = path.join(getMcpServerDir(), "vault.py");
    try {
      const { stdout } = await execFileAsync(pythonBin, [vaultScript, "--list-items"], {
        cwd: getMcpServerDir(),
        env: getAugmentedEnv(),
        timeout: 10000,
        windowsHide: true,
      });
      return JSON.parse(stdout) as { items: unknown[] };
    } catch {
      return { items: [] };
    }
  });

  ipcMain.handle(
    "vault:add-item",
    async (
      _evt,
      payload: {
        title?: string;
        domain?: string;
        url?: string;
        username?: string;
        email?: string;
        password?: string;
        totp?: string;
      }
    ) => {
      const pythonBin = resolvePythonBin();
      const vaultScript = path.join(getMcpServerDir(), "vault.py");
      return await new Promise((resolve) => {
        const proc = spawn(pythonBin, [vaultScript, "--add-stdin"], {
          cwd: getMcpServerDir(),
          env: getAugmentedEnv(),
          windowsHide: true,
          stdio: ["pipe", "pipe", "pipe"],
        });
        let out = "";
        let err = "";
        proc.stdout?.setEncoding("utf-8");
        proc.stdout?.on("data", (d: string) => {
          out += d;
        });
        proc.stderr?.setEncoding("utf-8");
        proc.stderr?.on("data", (d: string) => {
          err += d;
        });
        proc.once("close", () => {
          try {
            resolve(JSON.parse(out));
          } catch {
            resolve({ ok: false, error: err || "Failed to store login in macOS Keychain." });
          }
        });
        proc.stdin?.write(JSON.stringify(payload ?? {}));
        proc.stdin?.end();
      });
    }
  );

  ipcMain.handle("vault:delete-item", async (_evt, payload: { id: string }) => {
    const pythonBin = resolvePythonBin();
    const vaultScript = path.join(getMcpServerDir(), "vault.py");
    try {
      const { stdout } = await execFileAsync(
        pythonBin,
        [vaultScript, "--delete-id", String(payload?.id || "")],
        {
          cwd: getMcpServerDir(),
          env: getAugmentedEnv(),
          timeout: 10000,
          windowsHide: true,
        }
      );
      return JSON.parse(stdout) as { ok: boolean };
    } catch {
      return { ok: false };
    }
  });

  ipcMain.handle("vault:import-proton-pass", async () => {
    const openOpts: Electron.OpenDialogOptions = {
      title: "Import Proton Pass Export (.csv, .json, or .zip)",
      properties: ["openFile"],
      filters: [{ name: "Proton Pass Export", extensions: ["csv", "json", "zip"] }],
    };
    const picked = mainWindow
      ? await dialog.showOpenDialog(mainWindow, openOpts)
      : await dialog.showOpenDialog(openOpts);
    if (picked.canceled || picked.filePaths.length === 0) {
      return { ok: false, canceled: true };
    }

    const pythonBin = resolvePythonBin();
    const vaultScript = path.join(getMcpServerDir(), "vault.py");
    try {
      const { stdout } = await execFileAsync(
        pythonBin,
        [vaultScript, "--import-file", picked.filePaths[0]],
        {
          cwd: getMcpServerDir(),
          env: getAugmentedEnv(),
          timeout: 30000,
          windowsHide: true,
        }
      );
      return JSON.parse(stdout) as Record<string, unknown>;
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : "Failed to import Proton Pass export.",
      };
    }
  });

  ipcMain.handle(
    "setup:launch-terminal-auth",
    async (_evt, payload: { kind: "gemini" | "proton-pass" }) => {
      const env = getAugmentedEnv();
      const pathExport = `export PATH="${(env.PATH || "").replace(/"/g, '\\"')}"`;
      const cmd =
        payload.kind === "gemini"
          ? `${pathExport}; echo "Sign into Google inside Antigravity CLI:"; agy login`
          : `${pathExport}; export PROTON_PASS_SESSION_DIR="$HOME/.open-muse/pass-session"; mkdir -p "$PROTON_PASS_SESSION_DIR" && chmod 700 "$PROTON_PASS_SESSION_DIR"; echo "Sign into Proton Pass CLI (Open Muse session):"; pass-cli login`;

      const appleScript = `tell application "Terminal"\nactivate\ndo script "${cmd.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"\nend tell`;
      try {
        await execFileAsync("osascript", ["-e", appleScript], { timeout: 8000 });
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
  );

  ipcMain.handle("setup:launch-chrome-cdp", async () => {
    if (!fs.existsSync(CHROME_APP_BIN)) {
      return { ok: false, error: "Google Chrome is not installed in /Applications." };
    }
    const cdpProfile = path.join(OPEN_MUSE_DATA_DIR, "chrome-profile");
    fs.mkdirSync(cdpProfile, { recursive: true });
    await startBrowserDaemon();
    await callDaemon("/control/pause");
    const lockPath = path.join(cdpProfile, "SingletonLock");
    for (let w = 0; w < 25; w += 1) {
      if (!fs.existsSync(lockPath)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    try {
      const proc = spawn(
        CHROME_APP_BIN,
        [
          "--remote-debugging-port=9222",
          `--user-data-dir=${cdpProfile}`,
          "--no-first-run",
          "--no-default-browser-check",
        ],
        { detached: true, stdio: "ignore" }
      );
      proc.unref();

      // Poll up to 4s for Chrome's debugging port
      for (let i = 0; i < 16; i += 1) {
        await new Promise((r) => setTimeout(r, 250));
        try {
          const probe = await fetch("http://127.0.0.1:9222/json/version");
          if (probe.ok) {
            const cfg = readPersistedConfig();
            cfg.browserEngine = "cdp";
            cfg.cdpUrl = "http://127.0.0.1:9222";
            writePersistedConfig(cfg);
            await callDaemon("/control/set-engine", {
              engine: "cdp",
              cdpUrl: "http://127.0.0.1:9222",
            });
            const mode = bridge?.setBrowserMode(false, true, "cdp", false);
            if (mode) sendToRenderer("browser:mode-changed", mode);
            return { ok: true };
          }
        } catch {
          // Wait for Chrome CDP socket
        }
      }
      await callDaemon("/control/resume", { engine: readPersistedConfig().browserEngine });
      return { ok: false, error: "Chrome launched, but CDP port 9222 did not respond in time." };
    } catch (err) {
      await callDaemon("/control/resume", { engine: readPersistedConfig().browserEngine });
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle("sessions:list", () => readSessions());

  ipcMain.handle("sessions:save", (_evt, sessions: unknown[]) => {
    if (!Array.isArray(sessions)) {
      return { ok: false };
    }
    writeSessions(sessions);
    companionServer?.broadcastEvent("sessions_updated", { count: sessions.length });
    return { ok: true };
  });

  ipcMain.handle("sessions:delete", (_evt, payload: { chatId: string }) => {
    deleteSessionById(payload.chatId);
    return { ok: true };
  });

  ipcMain.handle("approval:respond", (_evt, payload: { requestId: string; approved: boolean }) => {
    const resolved = resolveApprovalDecision(payload.requestId, Boolean(payload.approved));
    return { resolved };
  });

  ipcMain.handle("browser:state", () => {
    return {
      mode: bridge?.getBrowserMode() ?? {
        headless: true,
        takeoverActive: false,
        lastUrl: "",
        engine: readPersistedConfig().browserEngine,
      },
      preview: bridge?.getLatestPreview() ?? null,
    };
  });

  ipcMain.handle("browser:takeover", async (_evt, payload: { takeover: boolean }) => {
    return await toggleBrowserTakeover(Boolean(payload?.takeover));
  });

  const waitForChromeUnlock = async (profileDir: string, timeoutMs = 2500): Promise<void> => {
    const lockPath = path.join(profileDir, "SingletonLock");
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!fs.existsSync(lockPath)) {
        return;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  };

  const resumeFromNativeSignIn = async () => {
    const fallbackMode = bridge?.getBrowserMode() ?? {
      headless: true,
      takeoverActive: false,
      lastUrl: "",
      engine: "chrome",
      nativeSignInActive: false,
    };
    if (nativeSignInResuming) {
      return fallbackMode;
    }
    nativeSignInResuming = true;
    try {
      nativeSignInProc = null;
      const cfg = readPersistedConfig();
      if (cfg.browserEngine !== "chrome") {
        writePersistedConfig({ ...cfg, browserEngine: "chrome" });
      }
      const chromeProfileDir = path.join(OPEN_MUSE_DATA_DIR, "chrome-profile");
      await waitForChromeUnlock(chromeProfileDir, 2500);
      await startBrowserDaemon();
      const res = await callDaemon("/control/resume", {
        engine: "chrome",
        url: nativeSignInResumeUrl,
      });
      const headless = typeof res.data?.headless === "boolean" ? res.data.headless : true;
      const engine = typeof res.data?.engine === "string" ? res.data.engine : "chrome";
      const mode = bridge?.setBrowserMode(headless, !headless, engine, false) ?? {
        headless,
        takeoverActive: !headless,
        lastUrl: nativeSignInResumeUrl,
        engine,
        nativeSignInActive: false,
      };
      sendToRenderer("browser:mode-changed", mode);
      return mode;
    } finally {
      nativeSignInResuming = false;
    }
  };

  ipcMain.handle(
    "browser:google-signin",
    async (_evt, payload: { start: boolean; url?: string }) => {
      const currentMode = bridge?.getBrowserMode() ?? {
        headless: true,
        takeoverActive: false,
        lastUrl: "",
        engine: readPersistedConfig().browserEngine,
        nativeSignInActive: false,
      };

      if (payload?.start) {
        if (process.platform !== "darwin" || !fs.existsSync(CHROME_APP_BIN)) {
          return {
            ok: false,
            mode: currentMode,
            error:
              "Google Chrome is required for native Google Sign-In. Install Google Chrome in /Applications first.",
          };
        }
        if (nativeSignInProc && nativeSignInProc.exitCode === null) {
          return { ok: true, mode: currentMode };
        }

        await startBrowserDaemon();
        const pauseRes = await callDaemon("/control/pause");
        const chromeProfileDir = path.join(OPEN_MUSE_DATA_DIR, "chrome-profile");
        fs.mkdirSync(chromeProfileDir, { recursive: true });
        await waitForChromeUnlock(chromeProfileDir, 2500);

        const pausedUrl =
          typeof pauseRes.data?.lastUrl === "string" ? pauseRes.data.lastUrl : "";
        nativeSignInResumeUrl =
          pausedUrl.startsWith("http://") || pausedUrl.startsWith("https://")
            ? pausedUrl
            : typeof payload.url === "string" && payload.url.startsWith("http")
              ? payload.url
              : "";

        const rawCandidate = (payload.url || pausedUrl || "").trim();
        const lowerCandidate = rawCandidate.toLowerCase();
        const targetUrl =
          lowerCandidate.includes("accounts.google.com") || lowerCandidate.includes("oauth")
            ? rawCandidate
            : "https://accounts.google.com";

        const cfg = readPersistedConfig();
        if (cfg.browserEngine !== "chrome") {
          writePersistedConfig({ ...cfg, browserEngine: "chrome" });
        }

        const proc = spawn(
          CHROME_APP_BIN,
          [
            `--user-data-dir=${chromeProfileDir}`,
            "--no-first-run",
            "--no-default-browser-check",
            targetUrl,
          ],
          { stdio: "ignore" }
        );
        nativeSignInProc = proc;

        const mode = bridge?.setBrowserMode(false, false, "chrome", true) ?? {
          headless: false,
          takeoverActive: false,
          lastUrl: nativeSignInResumeUrl,
          engine: "chrome",
          nativeSignInActive: true,
        };
        sendToRenderer("browser:mode-changed", mode);

        proc.once("exit", () => {
          if (nativeSignInProc === proc) {
            void resumeFromNativeSignIn();
          }
        });
        proc.once("error", () => {
          if (nativeSignInProc === proc) {
            void resumeFromNativeSignIn();
          }
        });
        return { ok: true, mode };
      }

      if (nativeSignInProc && nativeSignInProc.exitCode === null) {
        const procToStop = nativeSignInProc;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            try {
              procToStop.kill("SIGKILL");
            } catch {
              // ignore
            }
            resolve();
          }, 4000);
          procToStop.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
          try {
            procToStop.kill("SIGTERM");
          } catch {
            clearTimeout(timer);
            resolve();
          }
        });
      }
      const mode = await resumeFromNativeSignIn();
      return { ok: true, mode };
    }
  );

  ipcMain.handle("browser:navigate", async (_evt, payload: { url: string }) => {
    return await callDaemon("/tool/navigate", { url: payload.url });
  });

  ipcMain.handle("browser:back", async () => {
    return await callDaemon("/tool/back");
  });

  ipcMain.handle("browser:forward", async () => {
    return await callDaemon("/tool/forward");
  });

  ipcMain.handle("browser:reload", async () => {
    return await callDaemon("/tool/reload");
  });

  ipcMain.handle("settings:set-model", (_evt, payload: { model: string }) => {
    return setModelPreset(payload?.model || "");
  });

  ipcMain.handle("chat:prepare", (_evt, payload: { geminiSessionId?: string | null }) => {
    warmAgyIfReady(payload?.geminiSessionId ?? null);
    return { ok: true };
  });

  ipcMain.handle("browser:click-stream", async (_evt, payload: { xNorm: number; yNorm: number }) => {
    return await callDaemon("/input/click", {
      xNorm: Number(payload?.xNorm ?? 0.5),
      yNorm: Number(payload?.yNorm ?? 0.5),
    });
  });

  ipcMain.handle(
    "browser:wheel-stream",
    async (_evt, payload: { deltaX: number; deltaY: number }) => {
      return await callDaemon("/input/wheel", {
        deltaX: Number(payload?.deltaX ?? 0),
        deltaY: Number(payload?.deltaY ?? 0),
      });
    }
  );

  ipcMain.handle(
    "browser:tabs",
    async (_evt, payload: { action: string; index?: number; url?: string }) => {
      return await callDaemon("/tool/tabs", {
        action: payload.action,
        index: payload.index ?? 0,
        url: payload.url ?? "",
      });
    }
  );

  ipcMain.handle(
    "chat:send",
    async (
      _evt,
      payload: {
        chatId: string;
        prompt: string;
        geminiSessionId?: string | null;
        history?: Array<{ role: "user" | "assistant"; content: string }>;
      }
    ) => {
      return await startChatTurn(payload);
    }
  );

  ipcMain.handle("chat:abort", (_evt, payload: { chatId: string }) => {
    return abortActiveChatTurn(payload?.chatId);
  });
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".woff2": "font/woff2",
  ".ico": "image/x-icon",
};

async function startStaticOutServer(outDir: string): Promise<string> {
  const http = await import("node:http");
  const resolvedRoot = path.resolve(outDir);
  const srv = http.createServer((req, res) => {
    const reqPath = (req.url || "/").split("?")[0];
    const relPath = reqPath === "/" ? "index.html" : reqPath.replace(/^\/+/, "");
    const candidate = path.resolve(resolvedRoot, relPath);
    if (!candidate.startsWith(resolvedRoot)) {
      res.writeHead(403);
      res.end("Forbidden");
      return;
    }
    const targetFile =
      fs.existsSync(candidate) && fs.statSync(candidate).isFile()
        ? candidate
        : path.join(resolvedRoot, "index.html");
    const ext = path.extname(targetFile).toLowerCase();
    res.writeHead(200, { "Content-Type": MIME_TYPES[ext] || "application/octet-stream" });
    fs.createReadStream(targetFile).pipe(res);
  });

  await new Promise<void>((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => resolve());
  });
  staticServer = srv;
  const addr = srv.address();
  const port = addr && typeof addr === "object" ? addr.port : 3000;
  return `http://127.0.0.1:${port}`;
}

function buildAppMenu(): void {
  const isMac = process.platform === "darwin";
  const template: Electron.MenuItemConstructorOptions[] = [
    ...(isMac
      ? [
          {
            label: app.name,
            submenu: [
              { role: "about" as const },
              { type: "separator" as const },
              {
                label: "Settings...",
                accelerator: "CmdOrCtrl+,",
                click: () => sendToRenderer("menu:action", "open-settings"),
              },
              { type: "separator" as const },
              { role: "services" as const },
              { type: "separator" as const },
              { role: "hide" as const },
              { role: "hideOthers" as const },
              { role: "unhide" as const },
              { type: "separator" as const },
              { role: "quit" as const },
            ],
          },
        ]
      : []),
    {
      label: "File",
      submenu: [
        {
          label: "New Chat",
          accelerator: "CmdOrCtrl+N",
          click: () => sendToRenderer("menu:action", "new-chat"),
        },
        ...(!isMac
          ? [
              {
                label: "Settings...",
                accelerator: "CmdOrCtrl+,",
                click: () => sendToRenderer("menu:action", "open-settings"),
              },
            ]
          : []),
        { type: "separator" as const },
        isMac ? { role: "close" as const } : { role: "quit" as const },
      ],
    },
    {
      label: "Edit",
      submenu: [
        { role: "undo" as const },
        { role: "redo" as const },
        { type: "separator" as const },
        { role: "cut" as const },
        { role: "copy" as const },
        { role: "paste" as const },
        { role: "selectAll" as const },
      ],
    },
    {
      label: "Browser",
      submenu: [
        {
          label: "Toggle Live Preview",
          accelerator: "CmdOrCtrl+\\",
          click: () => sendToRenderer("menu:action", "toggle-preview"),
        },
        {
          label: "Toggle Browser Take Over",
          accelerator: "CmdOrCtrl+Shift+B",
          click: () => sendToRenderer("menu:action", "toggle-takeover"),
        },
      ],
    },
    {
      label: "View",
      submenu: [
        { role: "reload" as const },
        { role: "toggleDevTools" as const },
        { type: "separator" as const },
        { role: "resetZoom" as const },
        { role: "zoomIn" as const },
        { role: "zoomOut" as const },
        { type: "separator" as const },
        { role: "togglefullscreen" as const },
      ],
    },
    {
      label: "Window",
      submenu: [
        { role: "minimize" as const },
        { role: "zoom" as const },
        ...(isMac ? [{ type: "separator" as const }, { role: "front" as const }] : []),
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

async function createWindow(): Promise<void> {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 860,
    minWidth: 1024,
    minHeight: 680,
    backgroundColor: "#111214",
    title: "Open Muse",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://") || url.startsWith("http://")) {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });

  const devUrl = process.env.OPEN_MUSE_DEV_URL;
  if (devUrl) {
    void mainWindow.loadURL(devUrl);
  } else {
    const outDir = path.join(__dirname, "..", "out");
    const localUrl = await startStaticOutServer(outDir);
    void mainWindow.loadURL(localUrl);
  }

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

app.whenReady().then(async () => {
  ensurePackagedWorkspace();
  buildAppMenu();

  const initialCfg = readPersistedConfig();
  bridge = new LocalBridgeServer({
    port: BRIDGE_PORT,
    onPreview: (preview) => {
      sendToRenderer("browser:preview", preview);
      companionServer?.broadcastEvent("preview_meta", {
        url: preview.url,
        title: preview.title,
        headless: preview.headless,
        engine: preview.engine,
        streamActive: preview.streamActive,
        tabs: preview.tabs ?? [],
        timestamp: preview.timestamp,
      });
    },
    onApprovalRequest: (req) => {
      latestPendingApproval = req;
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isMinimized()) {
          mainWindow.restore();
        }
        mainWindow.focus();
      }
      sendToRenderer("approval:request", req);
      companionServer?.broadcastEvent("approval_request", req);
    },
  });
  bridge.setBrowserMode(initialCfg.browserEngine !== "cdp", initialCfg.browserEngine === "cdp", initialCfg.browserEngine);

  await bridge.start();
  await syncCompanionServerLifecycle().catch(() => {});
  registerIpcHandlers();
  await createWindow();

  // Pre-warm the persistent Python browser + Blind Vault daemon, then pre-warm agy
  void (async () => {
    await startBrowserDaemon();
    warmAgyIfReady(null);
  })();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      void createWindow();
    }
  });
});

app.on("before-quit", () => {
  activeTurn?.handle.abort();
  activeTurn = null;
  if (nativeSignInProc && nativeSignInProc.exitCode === null) {
    try {
      nativeSignInProc.kill("SIGTERM");
    } catch {
      // ignore
    }
    nativeSignInProc = null;
  }
  agySession.close();
  latestPendingApproval = null;
  bridge?.denyAllPending("Application closing");
  void stopBrowserDaemon();
  void companionServer?.close();
  void bridge?.close();
  if (staticServer) {
    staticServer.close();
    staticServer = null;
  }
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
