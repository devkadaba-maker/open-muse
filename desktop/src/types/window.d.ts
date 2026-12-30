import type {
  AddVaultItemPayload,
  ApprovalRequest,
  BrowserModeState,
  BrowserPreviewFrame,
  ChatSession,
  ChatStreamEvent,
  CompanionInfo,
  ImportVaultResult,
  MenuActionKind,
  OpenMuseSettings,
  SaveSettingsPayload,
  SystemStatus,
  VaultItemMetadata,
} from "./openMuse";

export interface OpenMuseBridgeApi {
  sendMessage: (payload: {
    chatId: string;
    prompt: string;
    geminiSessionId?: string | null;
    history?: Array<{ role: "user" | "assistant"; content: string }>;
  }) => Promise<{ started: boolean; error?: string }>;
  abortMessage: (chatId: string) => Promise<{ aborted: boolean }>;
  prepareChat: (geminiSessionId?: string | null) => Promise<{ ok: boolean }>;
  setModel: (model: string) => Promise<{ ok: boolean; settings: OpenMuseSettings }>;
  respondApproval: (requestId: string, approved: boolean) => Promise<{ resolved: boolean }>;
  toggleBrowserTakeover: (
    takeover: boolean
  ) => Promise<{ ok: boolean; mode: BrowserModeState; error?: string }>;
  googleSignIn: (
    start: boolean,
    url?: string
  ) => Promise<{ ok: boolean; mode: BrowserModeState; error?: string }>;
  browserNavigate: (url: string) => Promise<{ ok: boolean; error?: string }>;
  browserBack: () => Promise<{ ok: boolean; error?: string }>;
  browserForward: () => Promise<{ ok: boolean; error?: string }>;
  browserReload: () => Promise<{ ok: boolean; error?: string }>;
  browserClickStream: (
    xNorm: number,
    yNorm: number
  ) => Promise<{ ok: boolean; error?: string }>;
  browserWheelStream: (
    deltaX: number,
    deltaY: number
  ) => Promise<{ ok: boolean; error?: string }>;
  browserTabs: (
    action: "list" | "new" | "switch" | "close",
    index?: number,
    url?: string
  ) => Promise<{ ok: boolean; output?: string; error?: string }>;
  getBrowserState: () => Promise<{
    mode: BrowserModeState;
    preview: BrowserPreviewFrame | null;
  }>;
  getStatus: () => Promise<SystemStatus>;
  getSettings: () => Promise<OpenMuseSettings>;
  saveSettings: (
    payload: SaveSettingsPayload
  ) => Promise<{ ok: boolean; settings: OpenMuseSettings; error?: string }>;
  getCompanionInfo: () => Promise<CompanionInfo>;
  setCompanionEnabled: (enabled: boolean) => Promise<CompanionInfo>;
  regenerateCompanionToken: () => Promise<CompanionInfo>;
  listVaultItems: () => Promise<{ items: VaultItemMetadata[] }>;
  addVaultItem: (
    payload: AddVaultItemPayload
  ) => Promise<{ ok: boolean; created?: boolean; item?: VaultItemMetadata; error?: string }>;
  deleteVaultItem: (id: string) => Promise<{ ok: boolean }>;
  importProtonPassExport: () => Promise<ImportVaultResult>;
  launchTerminalAuth: (
    kind: "gemini" | "proton-pass"
  ) => Promise<{ ok: boolean; error?: string }>;
  launchChromeCdp: () => Promise<{ ok: boolean; error?: string }>;
  listSessions: () => Promise<ChatSession[]>;
  saveSessions: (sessions: ChatSession[]) => Promise<{ ok: boolean }>;
  deleteSession: (chatId: string) => Promise<{ ok: boolean }>;
  onChatEvent: (handler: (event: ChatStreamEvent) => void) => () => void;
  onBrowserPreview: (handler: (preview: BrowserPreviewFrame) => void) => () => void;
  onApprovalRequest: (handler: (req: ApprovalRequest) => void) => () => void;
  onApprovalResolved: (
    handler: (payload: { requestId: string; approved: boolean }) => void
  ) => () => void;
  onBrowserModeChanged: (handler: (mode: BrowserModeState) => void) => () => void;
  onSessionsUpdated: (handler: () => void) => () => void;
  onMenuAction: (handler: (action: MenuActionKind) => void) => () => void;
}

declare global {
  interface Window {
    openMuse?: OpenMuseBridgeApi;
  }
}

export {};
