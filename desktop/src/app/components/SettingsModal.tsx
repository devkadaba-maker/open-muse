"use client";

import { useCallback, useEffect, useState } from "react";
import {
  CheckCircle2,
  Copy,
  FileUp,
  Globe,
  KeyRound,
  Plus,
  RefreshCw,
  Smartphone,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import type {
  AddVaultItemPayload,
  CompanionInfo,
  ImportVaultResult,
  OpenMuseSettings,
  SaveSettingsPayload,
  SystemStatus,
  VaultItemMetadata,
} from "@/types/openMuse";

interface SettingsModalProps {
  open: boolean;
  settings: OpenMuseSettings | null;
  status: SystemStatus | null;
  onClose: () => void;
  onSave: (payload: SaveSettingsPayload) => Promise<{ ok: boolean; error?: string }>;
  onRefreshStatus: () => Promise<void>;
  onLaunchTerminalAuth: (kind: "gemini" | "proton-pass") => Promise<void>;
  onLaunchChromeCdp: () => Promise<{ ok: boolean; error?: string }>;
  onGoogleSignIn: () => Promise<{ ok: boolean; error?: string }>;
  onListVaultItems: () => Promise<{ items: VaultItemMetadata[] }>;
  onAddVaultItem: (
    payload: AddVaultItemPayload
  ) => Promise<{ ok: boolean; created?: boolean; error?: string }>;
  onDeleteVaultItem: (id: string) => Promise<{ ok: boolean }>;
  onImportProtonPass: () => Promise<ImportVaultResult>;
}

export function SettingsModal({
  open,
  settings,
  status,
  onClose,
  onSave,
  onRefreshStatus,
  onLaunchTerminalAuth,
  onLaunchChromeCdp,
  onGoogleSignIn,
  onListVaultItems,
  onAddVaultItem,
  onDeleteVaultItem,
  onImportProtonPass,
}: SettingsModalProps) {
  const [browserEngine, setBrowserEngine] = useState<"chromium" | "chrome" | "cdp">("chromium");
  const [cdpUrl, setCdpUrl] = useState("http://127.0.0.1:9222");
  const [vaultBackend, setVaultBackend] = useState<"keychain" | "proton-pass">("keychain");
  const [vaultName, setVaultName] = useState("OpenMuse");
  const [model, setModel] = useState("gemini-4-hydrogen-low");
  const [tokenInput, setTokenInput] = useState("");
  const [saving, setSaving] = useState(false);
  const [launchingCdp, setLaunchingCdp] = useState(false);
  const [companion, setCompanion] = useState<CompanionInfo | null>(null);
  const [companionBusy, setCompanionBusy] = useState(false);
  const [copiedField, setCopiedField] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  // macOS Keychain Blind Vault UI state
  const [vaultItems, setVaultItems] = useState<VaultItemMetadata[]>([]);
  const [importing, setImporting] = useState(false);
  const [showAddForm, setShowAddForm] = useState(false);
  const [newDomain, setNewDomain] = useState("");
  const [newUsername, setNewUsername] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [newTotp, setNewTotp] = useState("");
  const [addingItem, setAddingItem] = useState(false);

  const loadVaultItems = useCallback(async () => {
    const res = await onListVaultItems();
    setVaultItems(Array.isArray(res?.items) ? res.items : []);
  }, [onListVaultItems]);

  useEffect(() => {
    if (!open || !settings) return;
    setBrowserEngine(settings.browserEngine);
    setCdpUrl(settings.cdpUrl || "http://127.0.0.1:9222");
    setVaultBackend(settings.vaultBackend || "keychain");
    setVaultName(settings.protonPassVault || "OpenMuse");
    setModel(settings.model || "gemini-4-hydrogen-low");
    setTokenInput("");
    setNotice(null);
    void loadVaultItems();
    if (window.openMuse?.getCompanionInfo) {
      void window.openMuse.getCompanionInfo().then((info) => setCompanion(info));
    }
  }, [open, settings, loadVaultItems]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const handleSave = async () => {
    setSaving(true);
    setNotice(null);
    try {
      const res = await onSave({
        browserEngine,
        cdpUrl: cdpUrl.trim() || "http://127.0.0.1:9222",
        vaultBackend,
        protonPassVault: vaultName.trim() || "OpenMuse",
        protonPassToken: tokenInput.trim() || undefined,
        model,
      });
      await onRefreshStatus();
      if (res.ok) {
        setTokenInput("");
        setNotice({ kind: "ok", text: "Settings saved and verified." });
      } else {
        setNotice({ kind: "error", text: res.error || "Unable to apply settings." });
      }
    } finally {
      setSaving(false);
    }
  };

  const handleAddKeychainLogin = async () => {
    if (!newDomain.trim() || !newPassword) {
      setNotice({ kind: "error", text: "Enter a website domain/URL and password." });
      return;
    }
    setAddingItem(true);
    setNotice(null);
    try {
      const res = await onAddVaultItem({
        domain: newDomain.trim(),
        username: newUsername.trim(),
        password: newPassword,
        totp: newTotp.trim() || undefined,
      });
      if (res.ok) {
        setNewDomain("");
        setNewUsername("");
        setNewPassword("");
        setNewTotp("");
        setShowAddForm(false);
        await loadVaultItems();
        await onRefreshStatus();
        setNotice({ kind: "ok", text: "Login encrypted and saved in macOS Keychain." });
      } else {
        setNotice({ kind: "error", text: res.error || "Failed to store login." });
      }
    } finally {
      setAddingItem(false);
    }
  };

  const handleDeleteKeychainLogin = async (id: string) => {
    await onDeleteVaultItem(id);
    await loadVaultItems();
    await onRefreshStatus();
  };

  const handleImportProtonPass = async () => {
    setImporting(true);
    setNotice(null);
    try {
      const res = await onImportProtonPass();
      if (res.canceled) return;
      if (res.ok) {
        await loadVaultItems();
        await onRefreshStatus();
        setNotice({
          kind: "ok",
          text: `Imported ${res.imported ?? 0} new and updated ${res.updated ?? 0} login(s) into macOS Keychain. You can delete the export file now.`,
        });
      } else {
        setNotice({ kind: "error", text: res.error || "Import failed." });
      }
    } finally {
      setImporting(false);
    }
  };

  const handleLaunchCdp = async () => {
    setLaunchingCdp(true);
    setNotice(null);
    try {
      const res = await onLaunchChromeCdp();
      if (res.ok) {
        setBrowserEngine("cdp");
        setCdpUrl("http://127.0.0.1:9222");
        setNotice({ kind: "ok", text: "Connected to Google Chrome via CDP on port 9222." });
      } else {
        setNotice({ kind: "error", text: res.error || "Failed to connect Chrome CDP." });
      }
    } finally {
      setLaunchingCdp(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="settings-modal-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
    >
      <div className="flex max-h-[90vh] w-full max-w-xl flex-col overflow-hidden rounded-xl border border-[#2f343e] bg-[#16181d] shadow-2xl">
        <div className="flex items-center justify-between border-b border-[#262930] px-5 py-3.5">
          <h2 id="settings-modal-title" className="text-sm font-semibold text-gray-100">
            Open Muse Settings
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md p-1 text-gray-400 transition-colors hover:bg-[#22252d] hover:text-gray-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex flex-col gap-5 overflow-y-auto p-5 text-xs">
          {/* Antigravity CLI Section */}
          <section className="rounded-lg border border-[#262930] bg-[#111214] p-3.5">
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <Terminal className="h-4 w-4 text-gray-400" />
                <span className="font-semibold text-gray-100">Antigravity CLI (Zero API Cost)</span>
              </div>
              <span
                className={`font-medium ${
                  status?.gemini.authenticated ? "text-emerald-400" : "text-amber-300"
                }`}
              >
                {status?.gemini.authenticated ? "Ready" : status?.gemini.label || "Checking..."}
              </span>
            </div>
            <p className="mt-1.5 text-gray-400">
              Uses your local Google AI Pro account via Antigravity CLI (<code>agy</code>)—no API keys required.
            </p>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <label className="flex items-center gap-1.5 rounded-md border border-[#2c303a] bg-[#181a1e] px-2.5 py-1 text-gray-300">
                <span>Speed</span>
                <select
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                  className="bg-transparent font-medium text-gray-100 focus:outline-none"
                >
                  <option value="gemini-4-hydrogen-low" className="bg-[#181a1e]">
                    Fast (Hydrogen Low)
                  </option>
                  <option value="gemini-4-hydrogen-medium" className="bg-[#181a1e]">
                    Balanced (Hydrogen Medium)
                  </option>
                  <option value="gemini-4-neon-medium" className="bg-[#181a1e]">
                    Deep (Neon Medium)
                  </option>
                  <option value="gemini-4-neon-high" className="bg-[#181a1e]">
                    Max (Neon High)
                  </option>
                </select>
              </label>
              <button
                type="button"
                onClick={() => void onLaunchTerminalAuth("gemini")}
                className="rounded-md border border-[#323744] bg-[#1b1e25] px-3 py-1.5 font-medium text-gray-100 transition-colors hover:bg-[#242831]"
              >
                Sign in via Terminal (agy login)
              </button>
              <button
                type="button"
                onClick={() => void onRefreshStatus()}
                className="rounded-md border border-[#282c35] px-3 py-1.5 text-gray-300 transition-colors hover:bg-[#1b1e25]"
              >
                Re-check
              </button>
            </div>
          </section>

          {/* Blind Vault Section */}
          <section className="rounded-lg border border-[#262930] bg-[#111214] p-3.5">
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <KeyRound className="h-4 w-4 text-emerald-400" />
                <span className="font-semibold text-gray-100">Blind Credential Vault</span>
              </div>
              <span
                className={`font-medium ${
                  status?.protonPass.connected ? "text-emerald-400" : "text-amber-300"
                }`}
              >
                {status?.protonPass.label || "Checking..."}
              </span>
            </div>
            <p className="mt-1.5 text-gray-400">
              Passwords and 2FA codes are injected straight into the browser and wiped from memory—never shown to the AI.
            </p>

            {/* Backend selector */}
            <div className="mt-3 grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setVaultBackend("keychain")}
                className={`rounded-md border px-3 py-2 text-left transition-colors ${
                  vaultBackend === "keychain"
                    ? "border-emerald-500/40 bg-emerald-950/20 text-emerald-100"
                    : "border-[#262930] bg-[#181a1e] text-gray-300 hover:border-[#343a46]"
                }`}
              >
                <div className="font-medium">macOS Keychain</div>
                <div className="text-[11px] text-gray-400">Free, native encryption + 2FA</div>
              </button>
              <button
                type="button"
                onClick={() => setVaultBackend("proton-pass")}
                className={`rounded-md border px-3 py-2 text-left transition-colors ${
                  vaultBackend === "proton-pass"
                    ? "border-emerald-500/40 bg-emerald-950/20 text-emerald-100"
                    : "border-[#262930] bg-[#181a1e] text-gray-300 hover:border-[#343a46]"
                }`}
              >
                <div className="font-medium">Proton Pass CLI</div>
                <div className="text-[11px] text-gray-400">Requires paid Proton Pass plan</div>
              </button>
            </div>

            {vaultBackend === "keychain" ? (
              <div className="mt-3.5 flex flex-col gap-3">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={importing}
                    onClick={() => void handleImportProtonPass()}
                    className="flex items-center gap-1.5 rounded-md border border-[#323744] bg-[#1b1e25] px-3 py-1.5 font-medium text-gray-100 transition-colors hover:bg-[#242831] disabled:opacity-50"
                  >
                    <FileUp className="h-3.5 w-3.5 text-emerald-400" />
                    <span>{importing ? "Importing..." : "Import from Proton Pass (.csv / .json / .zip)"}</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => setShowAddForm((v) => !v)}
                    className="flex items-center gap-1 rounded-md border border-[#2c303a] px-3 py-1.5 text-gray-200 transition-colors hover:bg-[#1b1e25]"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    <span>Add Login</span>
                  </button>
                </div>

                <p className="text-[11px] text-gray-500">
                  In Proton Pass: Settings → Export → choose CSV or unencrypted ZIP/JSON, import here, then delete the export file.
                </p>

                {showAddForm && (
                  <div className="grid gap-2.5 rounded-md border border-[#262930] bg-[#16181d] p-3">
                    <input
                      type="text"
                      value={newDomain}
                      onChange={(e) => setNewDomain(e.target.value)}
                      placeholder="Website domain or URL (e.g. github.com)"
                      className="rounded border border-[#2c303a] bg-[#111214] px-2.5 py-1.5 text-gray-100 focus:border-[#414756] focus:outline-none"
                    />
                    <input
                      type="text"
                      value={newUsername}
                      onChange={(e) => setNewUsername(e.target.value)}
                      placeholder="Username or email"
                      className="rounded border border-[#2c303a] bg-[#111214] px-2.5 py-1.5 text-gray-100 focus:border-[#414756] focus:outline-none"
                    />
                    <input
                      type="password"
                      value={newPassword}
                      onChange={(e) => setNewPassword(e.target.value)}
                      placeholder="Password"
                      className="rounded border border-[#2c303a] bg-[#111214] px-2.5 py-1.5 text-gray-100 focus:border-[#414756] focus:outline-none"
                    />
                    <input
                      type="password"
                      value={newTotp}
                      onChange={(e) => setNewTotp(e.target.value)}
                      placeholder="Optional 2FA / TOTP secret or otpauth:// URI"
                      className="rounded border border-[#2c303a] bg-[#111214] px-2.5 py-1.5 font-mono text-gray-100 focus:border-[#414756] focus:outline-none"
                    />
                    <div className="flex justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => setShowAddForm(false)}
                        className="rounded border border-[#2c303a] px-2.5 py-1 text-gray-300 hover:bg-[#202329]"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        disabled={addingItem}
                        onClick={() => void handleAddKeychainLogin()}
                        className="rounded bg-emerald-600 px-3 py-1 font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
                      >
                        {addingItem ? "Saving..." : "Save to Keychain"}
                      </button>
                    </div>
                  </div>
                )}

                {vaultItems.length > 0 && (
                  <div className="max-h-40 divide-y divide-[#22252b] overflow-y-auto rounded-md border border-[#262930] bg-[#16181d]">
                    {vaultItems.map((item) => (
                      <div
                        key={item.id}
                        className="flex items-center justify-between gap-2 px-3 py-2"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate font-medium text-gray-100">
                              {item.domain || item.title}
                            </span>
                            {item.hasTotp && (
                              <span className="rounded border border-emerald-500/30 bg-emerald-500/10 px-1 py-0.2 text-[10px] text-emerald-300">
                                2FA
                              </span>
                            )}
                          </div>
                          {item.usernameHint && (
                            <div className="truncate font-mono text-[11px] text-gray-400">
                              {item.usernameHint}
                            </div>
                          )}
                        </div>
                        <button
                          type="button"
                          onClick={() => void handleDeleteKeychainLogin(item.id)}
                          title="Delete login from Keychain"
                          className="shrink-0 rounded p-1 text-gray-500 hover:bg-[#232730] hover:text-red-400"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ) : (
              <div className="mt-3 grid gap-3">
                <label className="flex flex-col gap-1">
                  <span className="text-gray-300">Vault Name</span>
                  <input
                    type="text"
                    value={vaultName}
                    onChange={(e) => setVaultName(e.target.value)}
                    placeholder="OpenMuse"
                    className="rounded-md border border-[#2c303a] bg-[#181a1e] px-2.5 py-1.5 text-gray-100 focus:border-[#414756] focus:outline-none"
                  />
                </label>

                <label className="flex flex-col gap-1">
                  <span className="text-gray-300">
                    Scoped Access Token (optional if using interactive Terminal login)
                  </span>
                  <input
                    type="password"
                    value={tokenInput}
                    onChange={(e) => setTokenInput(e.target.value)}
                    placeholder={
                      settings?.hasProtonPassToken
                        ? "•••••••••••••••• (token configured — leave blank to keep)"
                        : "pst_..."
                    }
                    className="rounded-md border border-[#2c303a] bg-[#181a1e] px-2.5 py-1.5 font-mono text-gray-100 focus:border-[#414756] focus:outline-none"
                  />
                </label>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void onLaunchTerminalAuth("proton-pass")}
                    className="rounded-md border border-[#323744] bg-[#1b1e25] px-3 py-1.5 font-medium text-gray-100 transition-colors hover:bg-[#242831]"
                  >
                    Sign in with Proton Pass
                  </button>
                  <button
                    type="button"
                    onClick={() => void onRefreshStatus()}
                    className="rounded-md border border-[#282c35] px-3 py-1.5 text-gray-300 transition-colors hover:bg-[#1b1e25]"
                  >
                    Test Connection
                  </button>
                </div>
              </div>
            )}
          </section>

          {/* Browser Engine Section */}
          <section className="rounded-lg border border-[#262930] bg-[#111214] p-3.5">
            <div className="flex items-center gap-2">
              <Globe className="h-4 w-4 text-gray-400" />
              <span className="font-semibold text-gray-100">Browser Engine</span>
            </div>

            <div className="mt-3 grid gap-2">
              {(
                [
                  {
                    id: "chromium" as const,
                    title: "Background Chromium",
                    desc: "Persistent headless Playwright Chromium with an isolated profile.",
                  },
                  {
                    id: "chrome" as const,
                    title: "System Google Chrome (Recommended on macOS)",
                    desc: "Runs your installed Google Chrome quietly with macOS Keychain cookies — supports Google Sign-In.",
                  },
                  {
                    id: "cdp" as const,
                    title: "Attach to Chrome via CDP",
                    desc: "Connects directly to a visible Chrome debugging window on port 9222 sharing the same Chrome profile.",
                  },
                ] as const
              ).map((opt) => (
                <label
                  key={opt.id}
                  className={`flex cursor-pointer items-start gap-2.5 rounded-md border p-2.5 transition-colors ${
                    browserEngine === opt.id
                      ? "border-emerald-500/40 bg-emerald-950/15"
                      : "border-[#262930] bg-[#181a1e] hover:border-[#343a46]"
                  }`}
                >
                  <input
                    type="radio"
                    name="browserEngine"
                    checked={browserEngine === opt.id}
                    onChange={() => setBrowserEngine(opt.id)}
                    className="mt-0.5 accent-emerald-500"
                  />
                  <div>
                    <div className="font-medium text-gray-100">{opt.title}</div>
                    <div className="text-[11px] text-gray-400">{opt.desc}</div>
                  </div>
                </label>
              ))}
            </div>

            {browserEngine !== "cdp" && (
              <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-md border border-[#22252b] bg-[#16181d] px-3 py-2">
                <span className="text-[11px] text-gray-400">
                  Sign into Google once in native Chrome so Open Muse can use authenticated Google sites.
                </span>
                <button
                  type="button"
                  onClick={async () => {
                    const res = await onGoogleSignIn();
                    if (res.ok) {
                      setBrowserEngine("chrome");
                      setNotice({
                        kind: "ok",
                        text: "Native Chrome opened — sign into Google there, then close Chrome or click Finish Sign-In.",
                      });
                    } else {
                      setNotice({
                        kind: "error",
                        text: res.error || "Unable to open Google Chrome for sign-in.",
                      });
                    }
                  }}
                  className="shrink-0 rounded-md border border-emerald-500/35 bg-emerald-500/15 px-3 py-1.5 font-medium text-emerald-200 transition-colors hover:bg-emerald-500/25"
                >
                  Sign in with Google (Native Chrome)
                </button>
              </div>
            )}

            {browserEngine === "cdp" && (
              <div className="mt-3 flex items-center gap-2">
                <input
                  type="text"
                  value={cdpUrl}
                  onChange={(e) => setCdpUrl(e.target.value)}
                  className="min-w-0 flex-1 rounded-md border border-[#2c303a] bg-[#181a1e] px-2.5 py-1.5 font-mono text-gray-100 focus:border-[#414756] focus:outline-none"
                />
                <button
                  type="button"
                  disabled={launchingCdp}
                  onClick={() => void handleLaunchCdp()}
                  className="shrink-0 rounded-md border border-[#323744] bg-[#1b1e25] px-3 py-1.5 font-medium text-gray-100 transition-colors hover:bg-[#242831] disabled:opacity-50"
                >
                  {launchingCdp ? "Launching..." : "Launch Chrome CDP"}
                </button>
              </div>
            )}
          </section>

          {/* Android Companion Section */}
          <section className="rounded-lg border border-[#262930] bg-[#111214] p-3.5">
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <Smartphone className="h-4 w-4 text-emerald-400" />
                <span className="font-semibold text-gray-100">Android Companion (LAN / Tailscale)</span>
              </div>
              <span
                className={`font-medium ${
                  companion?.running ? "text-emerald-400" : "text-gray-400"
                }`}
              >
                {companion?.running ? `Listening :${companion.port}` : "Disabled"}
              </span>
            </div>
            <p className="mt-1.5 text-gray-400">
              Control Open Muse from the Android app over Wi-Fi or Tailscale with zero API cost, live video streaming, and HITL approvals.
            </p>

            {companion && (
              <div className="mt-3 flex flex-col gap-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <button
                    type="button"
                    disabled={companionBusy}
                    onClick={async () => {
                      if (!window.openMuse?.setCompanionEnabled) return;
                      setCompanionBusy(true);
                      try {
                        const updated = await window.openMuse.setCompanionEnabled(!companion.enabled);
                        setCompanion(updated);
                      } finally {
                        setCompanionBusy(false);
                      }
                    }}
                    className={`rounded-md border px-3 py-1.5 font-medium transition-colors ${
                      companion.enabled
                        ? "border-emerald-500/35 bg-emerald-500/15 text-emerald-200 hover:bg-emerald-500/25"
                        : "border-[#2c303a] bg-[#181a1e] text-gray-300 hover:bg-[#202329]"
                    }`}
                  >
                    {companion.enabled ? "Companion Enabled" : "Enable Companion"}
                  </button>

                  <button
                    type="button"
                    disabled={companionBusy}
                    onClick={async () => {
                      if (!window.openMuse?.regenerateCompanionToken) return;
                      setCompanionBusy(true);
                      try {
                        const updated = await window.openMuse.regenerateCompanionToken();
                        setCompanion(updated);
                        setNotice({ kind: "ok", text: "Generated new Android Companion token." });
                      } finally {
                        setCompanionBusy(false);
                      }
                    }}
                    className="flex items-center gap-1.5 rounded-md border border-[#2c303a] bg-[#181a1e] px-3 py-1.5 text-gray-200 hover:bg-[#202329]"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    <span>Rotate Token</span>
                  </button>
                </div>

                {companion.enabled && (
                  <div className="grid gap-2 rounded-md border border-[#22252b] bg-[#16181d] p-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] text-gray-400">
                        {companion.urls[0] || `http://127.0.0.1:${companion.port}`}
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          void navigator.clipboard.writeText(companion.pairingUri);
                          setCopiedField("uri");
                          setTimeout(() => setCopiedField(null), 1500);
                        }}
                        className="flex items-center gap-1 rounded border border-[#2c303a] bg-[#181a1e] px-2 py-1 text-[11px] text-gray-200 hover:bg-[#222630]"
                      >
                        <Copy className="h-3 w-3" />
                        <span>{copiedField === "uri" ? "Copied Link" : "Copy Pairing Link"}</span>
                      </button>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <code className="truncate font-mono text-[11px] text-gray-400">
                        Token: {companion.token.slice(0, 8)}••••••••{companion.token.slice(-4)}
                      </code>
                      <button
                        type="button"
                        onClick={() => {
                          void navigator.clipboard.writeText(companion.token);
                          setCopiedField("token");
                          setTimeout(() => setCopiedField(null), 1500);
                        }}
                        className="flex items-center gap-1 rounded border border-[#2c303a] bg-[#181a1e] px-2 py-1 text-[11px] text-gray-200 hover:bg-[#222630]"
                      >
                        <Copy className="h-3 w-3" />
                        <span>{copiedField === "token" ? "Copied Token" : "Copy Token"}</span>
                      </button>
                    </div>
                    <div className="text-[11px] text-gray-500">
                      Android Emulator on this Mac: <code className="text-gray-400">http://10.0.2.2:{companion.port}</code>
                    </div>
                  </div>
                )}
              </div>
            )}
          </section>

          {notice && (
            <div
              className={`flex items-center gap-2 rounded-md border px-3 py-2 ${
                notice.kind === "ok"
                  ? "border-emerald-500/35 bg-emerald-950/25 text-emerald-200"
                  : "border-red-500/35 bg-red-950/25 text-red-200"
              }`}
            >
              {notice.kind === "ok" && <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />}
              <span>{notice.text}</span>
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2.5 border-t border-[#262930] px-5 py-3">
          <button
            type="button"
            onClick={onClose}
            className="rounded-md border border-[#2c303a] px-3.5 py-1.5 text-xs font-medium text-gray-300 hover:bg-[#202329]"
          >
            Close
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={() => void handleSave()}
            className="rounded-md bg-emerald-600 px-4 py-1.5 text-xs font-medium text-white transition-colors hover:bg-emerald-500 disabled:opacity-50"
          >
            {saving ? "Saving..." : "Save Settings"}
          </button>
        </div>
      </div>
    </div>
  );
}
