import { contextBridge, ipcRenderer } from "electron";
import type {
  ApprovalRequestEvent,
  BrowserModeState,
  BrowserPreviewPayload,
} from "./bridge";

export interface SendMessagePayload {
  chatId: string;
  prompt: string;
  geminiSessionId?: string | null;
  history?: Array<{ role: "user" | "assistant"; content: string }>;
}

export interface ChatIpcEvent {
  chatId: string;
  kind: "init" | "text" | "tool_use" | "tool_result" | "error" | "done";
  sessionId?: string;
  content?: string;
  delta?: boolean;
  tool?: {
    id: string;
    toolName: string;
    label: string;
    detail?: string;
    status: "running" | "success" | "error";
    isBlindVault?: boolean;
  };
  toolId?: string;
  toolStatus?: "success" | "error";
  detail?: string;
  message?: string;
  exitCode?: number | null;
}

export interface SystemStatusReport {
  gemini: {
    installed: boolean;
    authenticated: boolean;
    version: string;
    label: string;
  };
  protonPass: {
    backend?: "keychain" | "proton-pass";
    installed: boolean;
    cliVersion?: string;
    tokenConfigured: boolean;
    authMode?: string;
    connected: boolean;
    vaultName: string;
    vaults?: string[];
    itemCount?: number;
    label: string;
  };
}

export interface OpenMuseSettings {
  browserEngine: "chromium" | "chrome" | "cdp";
  cdpUrl: string;
  vaultBackend: "keychain" | "proton-pass";
  protonPassVault: string;
  hasProtonPassToken: boolean;
  model: string;
}

export interface SaveSettingsPayload {
  browserEngine: "chromium" | "chrome" | "cdp";
  cdpUrl: string;
  vaultBackend: "keychain" | "proton-pass";
  protonPassVault: string;
  protonPassToken?: string;
  model?: string;
}

export interface VaultItemMetadata {
  id: string;
  title: string;
  domain: string;
  urls: string[];
  usernameHint: string;
  hasTotp: boolean;
  updatedAt: string;
}

export interface AddVaultItemPayload {
  title?: string;
  domain: string;
  url?: string;
  username?: string;
  email?: string;
  password: string;
  totp?: string;
}

export interface ImportVaultResult {
  ok: boolean;
  canceled?: boolean;
  imported?: number;
  updated?: number;
  skipped?: number;
  vaultsFound?: string[];
  error?: string;
}

export type MenuActionKind =
  | "new-chat"
  | "open-settings"
  | "toggle-preview"
  | "toggle-takeover";

export interface CompanionInfo {
  enabled: boolean;
  running: boolean;
  port: number;
  urls: string[];
  token: string;
  pairingUri: string;
}

function subscribe<T>(channel: string, handler: (payload: T) => void): () => void {
  const listener = (_event: Electron.IpcRendererEvent, payload: T) => {
    handler(payload);
  };
  ipcRenderer.on(channel, listener);
  return () => {
    ipcRenderer.removeListener(channel, listener);
  };
}

const api = {
  sendMessage: (payload: SendMessagePayload): Promise<{ started: boolean; error?: string }> =>
    ipcRenderer.invoke("chat:send", payload),

  abortMessage: (chatId: string): Promise<{ aborted: boolean }> =>
    ipcRenderer.invoke("chat:abort", { chatId }),

  prepareChat: (geminiSessionId?: string | null): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke("chat:prepare", { geminiSessionId: geminiSessionId ?? null }),

  setModel: (model: string): Promise<{ ok: boolean; settings: OpenMuseSettings }> =>
    ipcRenderer.invoke("settings:set-model", { model }),

  browserClickStream: (
    xNorm: number,
    yNorm: number
  ): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke("browser:click-stream", { xNorm, yNorm }),

  browserWheelStream: (
    deltaX: number,
    deltaY: number
  ): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke("browser:wheel-stream", { deltaX, deltaY }),

  respondApproval: (requestId: string, approved: boolean): Promise<{ resolved: boolean }> =>
    ipcRenderer.invoke("approval:respond", { requestId, approved }),

  toggleBrowserTakeover: (
    takeover: boolean
  ): Promise<{ ok: boolean; mode: BrowserModeState; error?: string }> =>
    ipcRenderer.invoke("browser:takeover", { takeover }),

  googleSignIn: (
    start: boolean,
    url?: string
  ): Promise<{ ok: boolean; mode: BrowserModeState; error?: string }> =>
    ipcRenderer.invoke("browser:google-signin", { start, url }),

  browserNavigate: (url: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke("browser:navigate", { url }),

  browserBack: (): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke("browser:back"),

  browserForward: (): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke("browser:forward"),

  browserReload: (): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke("browser:reload"),

  browserTabs: (
    action: "list" | "new" | "switch" | "close",
    index = 0,
    url = ""
  ): Promise<{ ok: boolean; output?: string; error?: string }> =>
    ipcRenderer.invoke("browser:tabs", { action, index, url }),

  getBrowserState: (): Promise<{
    mode: BrowserModeState;
    preview: BrowserPreviewPayload | null;
  }> => ipcRenderer.invoke("browser:state"),

  getStatus: (): Promise<SystemStatusReport> => ipcRenderer.invoke("status:check"),

  getSettings: (): Promise<OpenMuseSettings> => ipcRenderer.invoke("settings:get"),

  saveSettings: (
    payload: SaveSettingsPayload
  ): Promise<{ ok: boolean; settings: OpenMuseSettings; error?: string }> =>
    ipcRenderer.invoke("settings:save", payload),

  getCompanionInfo: (): Promise<CompanionInfo> =>
    ipcRenderer.invoke("companion:info"),

  setCompanionEnabled: (enabled: boolean): Promise<CompanionInfo> =>
    ipcRenderer.invoke("companion:set-enabled", { enabled }),

  regenerateCompanionToken: (): Promise<CompanionInfo> =>
    ipcRenderer.invoke("companion:regenerate-token"),

  listVaultItems: (): Promise<{ items: VaultItemMetadata[] }> =>
    ipcRenderer.invoke("vault:list-items"),

  addVaultItem: (
    payload: AddVaultItemPayload
  ): Promise<{ ok: boolean; created?: boolean; item?: VaultItemMetadata; error?: string }> =>
    ipcRenderer.invoke("vault:add-item", payload),

  deleteVaultItem: (id: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke("vault:delete-item", { id }),

  importProtonPassExport: (): Promise<ImportVaultResult> =>
    ipcRenderer.invoke("vault:import-proton-pass"),

  launchTerminalAuth: (
    kind: "gemini" | "proton-pass"
  ): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke("setup:launch-terminal-auth", { kind }),

  launchChromeCdp: (): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke("setup:launch-chrome-cdp"),

  listSessions: (): Promise<unknown[]> => ipcRenderer.invoke("sessions:list"),

  saveSessions: (sessions: unknown[]): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke("sessions:save", sessions),

  deleteSession: (chatId: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke("sessions:delete", { chatId }),

  onChatEvent: (handler: (event: ChatIpcEvent) => void): (() => void) =>
    subscribe<ChatIpcEvent>("chat:event", handler),

  onBrowserPreview: (handler: (preview: BrowserPreviewPayload) => void): (() => void) =>
    subscribe<BrowserPreviewPayload>("browser:preview", handler),

  onApprovalRequest: (handler: (req: ApprovalRequestEvent) => void): (() => void) =>
    subscribe<ApprovalRequestEvent>("approval:request", handler),

  onApprovalResolved: (
    handler: (payload: { requestId: string; approved: boolean }) => void
  ): (() => void) =>
    subscribe<{ requestId: string; approved: boolean }>("approval:resolved", handler),

  onBrowserModeChanged: (handler: (mode: BrowserModeState) => void): (() => void) =>
    subscribe<BrowserModeState>("browser:mode-changed", handler),

  onSessionsUpdated: (handler: () => void): (() => void) =>
    subscribe<void>("sessions:updated", handler),

  onMenuAction: (handler: (action: MenuActionKind) => void): (() => void) =>
    subscribe<MenuActionKind>("menu:action", handler),
};

contextBridge.exposeInMainWorld("openMuse", api);
