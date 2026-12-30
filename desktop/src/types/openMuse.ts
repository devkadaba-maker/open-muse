export interface ToolActivity {
  id: string;
  toolName: string;
  label: string;
  detail?: string;
  status: "running" | "success" | "error";
  isBlindVault?: boolean;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  tools?: ToolActivity[];
  error?: string;
  createdAt: string;
  streaming?: boolean;
}

export interface ChatSession {
  id: string;
  title: string;
  geminiSessionId: string | null;
  messages: ChatMessage[];
  updatedAt: string;
}

export interface BrowserTabInfo {
  index: number;
  url: string;
  active: boolean;
}

export interface BrowserPreviewFrame {
  screenshot: string;
  url: string;
  title: string;
  headless: boolean;
  engine?: string;
  streamActive?: boolean;
  tabs?: BrowserTabInfo[];
  timestamp: string;
}

export interface BrowserModeState {
  headless: boolean;
  takeoverActive: boolean;
  lastUrl: string;
  engine?: string;
  nativeSignInActive?: boolean;
}

export interface ApprovalRequest {
  requestId: string;
  action: string;
  target: string;
  selector: string;
  matchedKeyword: string;
  url: string;
  title: string;
  screenshot: string;
  createdAt: string;
}

export interface SystemStatus {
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

export interface CompanionInfo {
  enabled: boolean;
  running: boolean;
  port: number;
  urls: string[];
  token: string;
  pairingUri: string;
}

export type MenuActionKind =
  | "new-chat"
  | "open-settings"
  | "toggle-preview"
  | "toggle-takeover";

export interface ChatStreamEvent {
  chatId: string;
  kind: "init" | "text" | "tool_use" | "tool_result" | "error" | "done";
  sessionId?: string;
  content?: string;
  delta?: boolean;
  tool?: ToolActivity;
  toolId?: string;
  toolStatus?: "success" | "error";
  detail?: string;
  message?: string;
  exitCode?: number | null;
}
