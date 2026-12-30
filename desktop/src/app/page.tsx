"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  KeyRound,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightOpen,
  Plus,
  RefreshCw,
  Settings,
  ShieldCheck,
  Square,
  Terminal,
  Trash2,
} from "lucide-react";
import { ApprovalModal } from "./components/ApprovalModal";
import { BrowserPreview } from "./components/BrowserPreview";
import { ChatStream } from "./components/ChatStream";
import { SettingsModal } from "./components/SettingsModal";
import type {
  ApprovalRequest,
  BrowserModeState,
  BrowserPreviewFrame,
  ChatMessage,
  ChatSession,
  ChatStreamEvent,
  OpenMuseSettings,
  SaveSettingsPayload,
  SystemStatus,
  ToolActivity,
} from "@/types/openMuse";

const SPEED_PRESETS = [
  { id: "gemini-4-hydrogen-low", label: "Fast" },
  { id: "gemini-4-hydrogen-medium", label: "Balanced" },
  { id: "gemini-4-neon-medium", label: "Deep" },
  { id: "gemini-4-neon-high", label: "Max" },
] as const;

function createId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `id-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function createEmptySession(): ChatSession {
  return {
    id: createId(),
    title: "New chat",
    geminiSessionId: null,
    messages: [],
    updatedAt: new Date().toISOString(),
  };
}

function deriveTitle(prompt: string): string {
  const clean = prompt.replace(/\s+/g, " ").trim();
  return clean.length > 42 ? `${clean.slice(0, 42)}...` : clean || "New chat";
}

export default function OpenMusePage() {
  const [sessions, setSessions] = useState<ChatSession[]>(() => [createEmptySession()]);
  const [activeChatId, setActiveChatId] = useState<string>("");
  const [input, setInput] = useState("");
  const [sendingChatId, setSendingChatId] = useState<string | null>(null);

  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [previewOpen, setPreviewOpen] = useState(true);
  const [settingsOpen, setSettingsOpen] = useState(false);

  const [preview, setPreview] = useState<BrowserPreviewFrame | null>(null);
  const [browserMode, setBrowserMode] = useState<BrowserModeState>({
    headless: true,
    takeoverActive: false,
    lastUrl: "",
    engine: "chromium",
  });
  const [togglingTakeover, setTogglingTakeover] = useState(false);
  const [googleSignInBusy, setGoogleSignInBusy] = useState(false);
  const [googleSignInError, setGoogleSignInError] = useState<string | null>(null);

  const [pendingApproval, setPendingApproval] = useState<ApprovalRequest | null>(null);
  const [approvalSubmitting, setApprovalSubmitting] = useState(false);

  const [status, setStatus] = useState<SystemStatus | null>(null);
  const [settings, setSettings] = useState<OpenMuseSettings | null>(null);
  const [selectedModel, setSelectedModel] = useState<string>("gemini-4-hydrogen-low");
  const [statusLoading, setStatusLoading] = useState(false);
  const [electronReady, setElectronReady] = useState(false);

  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const sendingRef = useRef(sendingChatId);
  sendingRef.current = sendingChatId;
  const takeoverRef = useRef(browserMode.takeoverActive);
  takeoverRef.current = browserMode.takeoverActive;
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const activeSession = useMemo(() => {
    return sessions.find((s) => s.id === activeChatId) ?? sessions[0];
  }, [sessions, activeChatId]);

  const persistSessions = useCallback((nextSessions: ChatSession[]) => {
    if (typeof window !== "undefined" && window.openMuse) {
      void window.openMuse.saveSessions(nextSessions);
    }
  }, []);

  const refreshStatus = useCallback(async () => {
    if (typeof window === "undefined" || !window.openMuse) return;
    setStatusLoading(true);
    try {
      const [report, cfg] = await Promise.all([
        window.openMuse.getStatus(),
        window.openMuse.getSettings(),
      ]);
      setStatus(report);
      setSettings(cfg);
      if (cfg?.model) {
        setSelectedModel(cfg.model);
      }
    } finally {
      setStatusLoading(false);
    }
  }, []);

  const handleNewChat = useCallback(() => {
    if (sendingRef.current) return;
    const fresh = createEmptySession();
    const next = [fresh, ...sessionsRef.current];
    setSessions(next);
    setActiveChatId(fresh.id);
    persistSessions(next);
    void window.openMuse?.prepareChat(null);
  }, [persistSessions]);

  const handleToggleTakeover = useCallback(async () => {
    if (!window.openMuse || togglingTakeover) return;
    setTogglingTakeover(true);
    try {
      const nextTakeover = !takeoverRef.current;
      const result = await window.openMuse.toggleBrowserTakeover(nextTakeover);
      if (result?.mode) {
        setBrowserMode(result.mode);
      }
    } finally {
      setTogglingTakeover(false);
    }
  }, [togglingTakeover]);

  const handleToggleGoogleSignIn = useCallback(async (): Promise<{
    ok: boolean;
    error?: string;
  }> => {
    if (!window.openMuse || googleSignInBusy) {
      return { ok: false, error: "Desktop bridge unavailable" };
    }
    setGoogleSignInBusy(true);
    setGoogleSignInError(null);
    try {
      const start = !Boolean(browserMode.nativeSignInActive);
      const result = await window.openMuse.googleSignIn(start, preview?.url);
      if (result?.mode) {
        setBrowserMode(result.mode);
      }
      if (!result?.ok && result?.error) {
        setGoogleSignInError(result.error);
      }
      return { ok: Boolean(result?.ok), error: result?.error };
    } finally {
      setGoogleSignInBusy(false);
    }
  }, [browserMode.nativeSignInActive, googleSignInBusy, preview?.url]);

  useEffect(() => {
    if (typeof window === "undefined" || !window.openMuse) {
      setActiveChatId((prev) => prev || sessionsRef.current[0]?.id || "");
      return;
    }

    const bridge = window.openMuse;
    setElectronReady(true);

    void (async () => {
      const saved = await bridge.listSessions();
      if (Array.isArray(saved) && saved.length > 0) {
        const normalized = saved.map((s) => ({
          ...s,
          messages: (s.messages ?? []).map((m) => ({ ...m, streaming: false })),
        }));
        setSessions(normalized);
        setActiveChatId(normalized[0].id);
      } else {
        setActiveChatId(sessionsRef.current[0]?.id || "");
      }

      const browserState = await bridge.getBrowserState();
      if (browserState?.mode) {
        setBrowserMode(browserState.mode);
      }
      if (browserState?.preview) {
        setPreview(browserState.preview);
      }
      await refreshStatus();
    })();

    const unsubChat = bridge.onChatEvent((event: ChatStreamEvent) => {
      setSessions((prev) => {
        const idx = prev.findIndex((s) => s.id === event.chatId);
        if (idx === -1) return prev;

        const target = prev[idx];
        const msgs = [...target.messages];
        let nextGeminiSessionId = target.geminiSessionId;

        if (event.kind === "init" && event.sessionId) {
          nextGeminiSessionId = event.sessionId;
        }

        const lastIdx = msgs.length - 1;
        const lastMsg = lastIdx >= 0 && msgs[lastIdx].role === "assistant" ? msgs[lastIdx] : null;

        if (event.kind === "text" && lastMsg) {
          const updatedContent = event.delta
            ? `${lastMsg.content}${event.content ?? ""}`
            : event.content ?? lastMsg.content;
          msgs[lastIdx] = { ...lastMsg, content: updatedContent };
        } else if (event.kind === "tool_use" && event.tool && lastMsg) {
          const existingTools = lastMsg.tools ?? [];
          const alreadyExists = existingTools.some((t) => t.id === event.tool?.id);
          const nextTools: ToolActivity[] = alreadyExists
            ? existingTools
            : [...existingTools, event.tool];
          msgs[lastIdx] = { ...lastMsg, tools: nextTools };
        } else if (event.kind === "tool_result" && lastMsg) {
          const updatedTools = (lastMsg.tools ?? []).map((t) => {
            if (event.toolId ? t.id === event.toolId : t.status === "running") {
              return {
                ...t,
                status: event.toolStatus ?? "success",
                detail: event.detail ?? t.detail,
              };
            }
            return t;
          });
          msgs[lastIdx] = { ...lastMsg, tools: updatedTools };
        } else if (event.kind === "error" && lastMsg) {
          const nextError = lastMsg.error
            ? `${lastMsg.error}\n${event.message ?? "Unknown error"}`
            : event.message ?? "Unknown error";
          msgs[lastIdx] = { ...lastMsg, error: nextError };
        } else if (event.kind === "done") {
          if (event.sessionId) {
            nextGeminiSessionId = event.sessionId;
          }
          if (lastMsg) {
            const finalizedTools = (lastMsg.tools ?? []).map((t) =>
              t.status === "running"
                ? { ...t, status: (event.exitCode === 0 ? "success" : "error") as "success" | "error" }
                : t
            );
            msgs[lastIdx] = { ...lastMsg, streaming: false, tools: finalizedTools };
          }
        }

        const nextSession: ChatSession = {
          ...target,
          geminiSessionId: nextGeminiSessionId,
          messages: msgs,
          updatedAt: new Date().toISOString(),
        };
        const nextSessions = [...prev];
        nextSessions[idx] = nextSession;

        if (event.kind === "done") {
          setSendingChatId((cur) => (cur === event.chatId ? null : cur));
          persistSessions(nextSessions);
        }
        return nextSessions;
      });
    });

    const unsubPreview = bridge.onBrowserPreview((frame) => {
      setPreview(frame);
      setBrowserMode((prev) => ({
        ...prev,
        headless: frame.headless,
        engine: frame.engine ?? prev.engine,
        lastUrl: frame.url || prev.lastUrl,
      }));
    });

    const unsubApproval = bridge.onApprovalRequest((req) => {
      setPendingApproval(req);
      setApprovalSubmitting(false);
    });

    const unsubApprovalResolved = bridge.onApprovalResolved
      ? bridge.onApprovalResolved((resolved) => {
          setPendingApproval((cur) =>
            cur && cur.requestId === resolved.requestId ? null : cur
          );
          setApprovalSubmitting(false);
        })
      : () => {};

    const unsubSessions = bridge.onSessionsUpdated
      ? bridge.onSessionsUpdated(() => {
          void bridge.listSessions().then((saved) => {
            if (Array.isArray(saved) && saved.length > 0 && !sendingRef.current) {
              setSessions(saved);
            }
          });
        })
      : () => {};

    const unsubMode = bridge.onBrowserModeChanged((mode) => {
      setBrowserMode(mode);
      setTogglingTakeover(false);
    });

    const unsubMenu = bridge.onMenuAction((action) => {
      if (action === "new-chat") {
        handleNewChat();
      } else if (action === "open-settings") {
        setSettingsOpen(true);
      } else if (action === "toggle-preview") {
        setPreviewOpen((v) => !v);
      } else if (action === "toggle-takeover") {
        void handleToggleTakeover();
      }
    });

    return () => {
      unsubChat();
      unsubPreview();
      unsubApproval();
      unsubApprovalResolved();
      unsubSessions();
      unsubMode();
      unsubMenu();
    };
  }, [handleNewChat, handleToggleTakeover, persistSessions, refreshStatus]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [input]);

  const handleDeleteSession = (chatId: string) => {
    if (sendingChatId === chatId) return;
    const remaining = sessions.filter((s) => s.id !== chatId);
    const next = remaining.length > 0 ? remaining : [createEmptySession()];
    setSessions(next);
    if (activeSession?.id === chatId) {
      setActiveChatId(next[0].id);
    }
    if (window.openMuse) {
      void window.openMuse.deleteSession(chatId);
      persistSessions(next);
    }
  };

  const sendPrompt = async (rawPrompt: string) => {
    const prompt = rawPrompt.trim();
    if (!prompt || sendingChatId || !activeSession) return;

    const userMsg: ChatMessage = {
      id: createId(),
      role: "user",
      content: prompt,
      createdAt: new Date().toISOString(),
    };
    const assistantMsg: ChatMessage = {
      id: createId(),
      role: "assistant",
      content: "",
      tools: [],
      createdAt: new Date().toISOString(),
      streaming: true,
    };

    const priorHistory = activeSession.messages.map((m) => ({
      role: m.role,
      content: m.content,
    }));

    const nextTitle =
      activeSession.messages.length === 0 ? deriveTitle(prompt) : activeSession.title;

    const updatedSessions = sessions.map((s) =>
      s.id === activeSession.id
        ? {
            ...s,
            title: nextTitle,
            messages: [...s.messages, userMsg, assistantMsg],
            updatedAt: new Date().toISOString(),
          }
        : s
    );

    setSessions(updatedSessions);
    setInput("");
    setSendingChatId(activeSession.id);
    persistSessions(updatedSessions);

    if (!window.openMuse) {
      setSessions((prev) =>
        prev.map((s) =>
          s.id === activeSession.id
            ? {
                ...s,
                messages: s.messages.map((m) =>
                  m.id === assistantMsg.id
                    ? {
                        ...m,
                        streaming: false,
                        error:
                          "Electron preload bridge is unavailable. Launch Open Muse.app or run `npm run dev`.",
                      }
                    : m
                ),
              }
            : s
        )
      );
      setSendingChatId(null);
      return;
    }

    const res = await window.openMuse.sendMessage({
      chatId: activeSession.id,
      prompt,
      geminiSessionId: activeSession.geminiSessionId,
      history: priorHistory,
    });

    if (!res.started) {
      setSessions((prev) =>
        prev.map((s) =>
          s.id === activeSession.id
            ? {
                ...s,
                messages: s.messages.map((m) =>
                  m.id === assistantMsg.id
                    ? {
                        ...m,
                        streaming: false,
                        error: res.error || "Unable to start Gemini CLI turn.",
                      }
                    : m
                ),
              }
            : s
        )
      );
      setSendingChatId(null);
    }
  };

  const handleAbort = async () => {
    if (!sendingChatId || !window.openMuse) return;
    await window.openMuse.abortMessage(sendingChatId);
  };

  const handleApprovalDecision = async (requestId: string, approved: boolean) => {
    if (!window.openMuse || approvalSubmitting) return;
    setApprovalSubmitting(true);
    try {
      await window.openMuse.respondApproval(requestId, approved);
      setPendingApproval(null);
    } finally {
      setApprovalSubmitting(false);
    }
  };

  const handleSaveSettings = async (payload: SaveSettingsPayload) => {
    if (!window.openMuse) return { ok: false, error: "Desktop bridge unavailable" };
    const res = await window.openMuse.saveSettings(payload);
    if (res.settings) {
      setSettings(res.settings);
      if (res.settings.model) {
        setSelectedModel(res.settings.model);
      }
    }
    return { ok: res.ok, error: res.error };
  };

  const handleChangeModel = async (model: string) => {
    setSelectedModel(model);
    if (!window.openMuse) return;
    const res = await window.openMuse.setModel(model);
    if (res.settings) {
      setSettings(res.settings);
    }
  };

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-[#111214] text-[#f3f4f6]">
      {sidebarOpen && (
        <aside className="flex h-full w-[256px] shrink-0 flex-col border-r border-[#22252b] bg-[#0c0d0f]">
          <div className="flex h-12 items-center justify-between border-b border-[#1c1f25] px-3.5">
            <div className="flex items-center gap-2">
              <ShieldCheck className="h-4 w-4 text-emerald-400" />
              <span className="text-sm font-semibold tracking-tight text-gray-100">Open Muse</span>
            </div>
            <button
              type="button"
              onClick={() => setSidebarOpen(false)}
              title="Collapse sidebar"
              className="rounded-md p-1.5 text-gray-400 transition-colors hover:bg-[#1a1c21] hover:text-gray-200"
            >
              <PanelLeftClose className="h-4 w-4" />
            </button>
          </div>

          <div className="p-3">
            <button
              type="button"
              disabled={Boolean(sendingChatId)}
              onClick={handleNewChat}
              className="flex w-full items-center gap-2 rounded-lg border border-[#262930] bg-[#16181d] px-3 py-2 text-xs font-medium text-gray-100 transition-colors hover:border-[#363b45] hover:bg-[#1c1f26] disabled:opacity-50"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>New chat</span>
            </button>
          </div>

          <div className="flex-1 overflow-y-auto px-2.5 pb-3">
            <div className="mb-1.5 px-2 text-[11px] font-medium text-gray-500">Recent sessions</div>
            <div className="flex flex-col gap-1">
              {sessions.map((session) => {
                const isActive = session.id === activeSession?.id;
                return (
                  <div
                    key={session.id}
                    className={`group flex items-center gap-2 rounded-lg px-2.5 py-2 text-xs transition-colors ${
                      isActive
                        ? "bg-[#1d2026] text-gray-100"
                        : "text-gray-400 hover:bg-[#15171c] hover:text-gray-200"
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        setActiveChatId(session.id);
                        void window.openMuse?.prepareChat(session.geminiSessionId);
                      }}
                      className="flex min-w-0 flex-1 items-center gap-2 text-left"
                    >
                      <MessageSquare className="h-3.5 w-3.5 shrink-0 opacity-70" />
                      <span className="truncate">{session.title}</span>
                    </button>
                    {sessions.length > 1 && (
                      <button
                        type="button"
                        onClick={() => handleDeleteSession(session.id)}
                        title="Delete chat"
                        className="hidden shrink-0 rounded p-1 text-gray-500 hover:bg-[#262a33] hover:text-red-400 group-hover:block"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          <div className="border-t border-[#1c1f25] p-3">
            <div className="mb-2 flex items-center justify-between">
              <span className="text-[11px] font-medium text-gray-500">Runtime status</span>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => setSettingsOpen(true)}
                  title="Open Settings"
                  className="rounded p-1 text-gray-500 transition-colors hover:bg-[#1a1c21] hover:text-gray-200"
                >
                  <Settings className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => void refreshStatus()}
                  disabled={statusLoading}
                  title="Refresh system status"
                  className="rounded p-1 text-gray-500 transition-colors hover:bg-[#1a1c21] hover:text-gray-300 disabled:opacity-50"
                >
                  <RefreshCw className={`h-3 w-3 ${statusLoading ? "animate-spin" : ""}`} />
                </button>
              </div>
            </div>

            <div className="flex flex-col gap-2 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 text-gray-400">
                  <Terminal className="h-3.5 w-3.5 text-gray-500" />
                  <span>Antigravity CLI</span>
                </span>
                <button
                  type="button"
                  onClick={() => setSettingsOpen(true)}
                  className={`truncate font-medium ${
                    status?.gemini.installed && status?.gemini.authenticated
                      ? "text-emerald-400"
                      : status?.gemini.installed
                        ? "text-amber-300"
                        : "text-gray-400"
                  }`}
                  title={status?.gemini.label}
                >
                  {status
                    ? status.gemini.authenticated
                      ? "Ready"
                      : status.gemini.label
                    : electronReady
                      ? "Checking..."
                      : "Electron only"}
                </button>
              </div>

              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 text-gray-400">
                  <KeyRound className="h-3.5 w-3.5 text-gray-500" />
                  <span>Blind Vault</span>
                </span>
                <button
                  type="button"
                  onClick={() => setSettingsOpen(true)}
                  className={`truncate font-medium ${
                    status?.protonPass.connected
                      ? status.protonPass.backend === "keychain" &&
                        (status.protonPass.itemCount ?? 0) === 0
                        ? "text-amber-300"
                        : "text-emerald-400"
                      : status?.protonPass.installed
                        ? "text-amber-300"
                        : "text-gray-400"
                  }`}
                  title={status?.protonPass.label}
                >
                  {status
                    ? status.protonPass.label
                    : electronReady
                      ? "Checking..."
                      : "Electron only"}
                </button>
              </div>
            </div>
          </div>
        </aside>
      )}

      <main className="flex min-w-0 flex-1 flex-col bg-[#111214]">
        <header className="flex h-12 shrink-0 items-center justify-between border-b border-[#22252b] px-4">
          <div className="flex min-w-0 items-center gap-2.5">
            {!sidebarOpen && (
              <button
                type="button"
                onClick={() => setSidebarOpen(true)}
                title="Expand sidebar"
                className="rounded-md p-1.5 text-gray-400 transition-colors hover:bg-[#1a1c21] hover:text-gray-200"
              >
                <PanelLeftOpen className="h-4 w-4" />
              </button>
            )}
            <span className="truncate text-sm font-medium text-gray-200">
              {activeSession?.title || "New chat"}
            </span>
            {!electronReady && (
              <span className="rounded border border-[#2b303a] bg-[#181a1e] px-2 py-0.5 text-[11px] text-gray-400">
                UI Preview
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            <label className="flex items-center gap-1.5 rounded-md border border-[#262930] bg-[#181a1e] px-2 py-1 text-xs text-gray-300">
              <span className="text-[11px] text-gray-500">Speed</span>
              <select
                value={selectedModel}
                disabled={Boolean(sendingChatId)}
                onChange={(e) => void handleChangeModel(e.target.value)}
                aria-label="Agent speed preset"
                className="bg-transparent text-xs font-medium text-gray-100 focus:outline-none disabled:opacity-50"
              >
                {SPEED_PRESETS.map((preset) => (
                  <option key={preset.id} value={preset.id} className="bg-[#181a1e] text-gray-100">
                    {preset.label}
                  </option>
                ))}
              </select>
            </label>

            {!previewOpen && (
              <button
                type="button"
                onClick={() => setPreviewOpen(true)}
                className="flex items-center gap-1.5 rounded-md border border-[#262930] bg-[#181a1e] px-2.5 py-1.5 text-xs font-medium text-gray-200 transition-colors hover:bg-[#202329]"
              >
                <PanelRightOpen className="h-3.5 w-3.5" />
                <span>Live Preview</span>
              </button>
            )}
          </div>
        </header>

        <ChatStream
          messages={activeSession?.messages ?? []}
          onSelectStarter={(starter) => {
            void sendPrompt(starter);
          }}
        />

        <div className="shrink-0 border-t border-[#1e2026] bg-[#111214] px-4 py-3.5 sm:px-6">
          <div className="mx-auto flex w-full max-w-3xl flex-col gap-2">
            <div className="flex items-end gap-2 rounded-xl border border-[#2a2e37] bg-[#181a1e] p-2 focus-within:border-[#3c424f]">
              <textarea
                ref={textareaRef}
                rows={1}
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void sendPrompt(input);
                  }
                }}
                placeholder="Ask Open Muse to browse, sign in safely, or complete a web task..."
                className="max-h-40 min-h-[24px] flex-1 resize-none bg-transparent px-2 py-1.5 text-sm text-gray-100 placeholder:text-gray-500 focus:outline-none"
              />
              {sendingChatId ? (
                <button
                  type="button"
                  onClick={() => void handleAbort()}
                  title="Stop generation"
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-red-500/35 bg-red-500/15 text-red-200 transition-colors hover:bg-red-500/25"
                >
                  <Square className="h-3.5 w-3.5 fill-current" />
                </button>
              ) : (
                <button
                  type="button"
                  disabled={!input.trim()}
                  onClick={() => void sendPrompt(input)}
                  title="Send prompt"
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[#f3f4f6] text-[#111214] transition-colors hover:bg-white disabled:bg-[#262930] disabled:text-gray-500"
                >
                  <ArrowUp className="h-4 w-4" />
                </button>
              )}
            </div>
            <div className="flex items-center justify-between px-1 text-[11px] text-gray-500">
              <span>Zero API cost via Antigravity CLI</span>
              <span>Passwords stay encrypted in Blind Vault &amp; Playwright</span>
            </div>
          </div>
        </div>
      </main>

      {previewOpen && (
        <BrowserPreview
          preview={preview}
          mode={browserMode}
          electronReady={electronReady}
          toggling={togglingTakeover}
          googleSignInBusy={googleSignInBusy}
          googleSignInError={googleSignInError}
          onToggleTakeover={() => void handleToggleTakeover()}
          onToggleGoogleSignIn={() => void handleToggleGoogleSignIn()}
          onNavigate={(url) => void window.openMuse?.browserNavigate(url)}
          onBack={() => void window.openMuse?.browserBack()}
          onForward={() => void window.openMuse?.browserForward()}
          onReload={() => void window.openMuse?.browserReload()}
          onNewTab={() => void window.openMuse?.browserTabs("new")}
          onSwitchTab={(idx) => void window.openMuse?.browserTabs("switch", idx)}
          onCloseTab={(idx) => void window.openMuse?.browserTabs("close", idx)}
          onClickStream={(xNorm, yNorm) => void window.openMuse?.browserClickStream(xNorm, yNorm)}
          onWheelStream={(deltaX, deltaY) =>
            void window.openMuse?.browserWheelStream(deltaX, deltaY)
          }
          onClose={() => setPreviewOpen(false)}
        />
      )}

      <ApprovalModal
        request={pendingApproval}
        submitting={approvalSubmitting}
        onApprove={(id) => void handleApprovalDecision(id, true)}
        onDeny={(id) => void handleApprovalDecision(id, false)}
      />

      <SettingsModal
        open={settingsOpen}
        settings={settings}
        status={status}
        onClose={() => setSettingsOpen(false)}
        onSave={handleSaveSettings}
        onRefreshStatus={refreshStatus}
        onLaunchTerminalAuth={async (kind) => {
          await window.openMuse?.launchTerminalAuth(kind);
        }}
        onLaunchChromeCdp={async () => {
          return (
            (await window.openMuse?.launchChromeCdp()) ?? {
              ok: false,
              error: "Desktop bridge unavailable",
            }
          );
        }}
        onGoogleSignIn={async () => {
          return await handleToggleGoogleSignIn();
        }}
        onListVaultItems={async () => {
          return (await window.openMuse?.listVaultItems()) ?? { items: [] };
        }}
        onAddVaultItem={async (payload) => {
          return (
            (await window.openMuse?.addVaultItem(payload)) ?? {
              ok: false,
              error: "Desktop bridge unavailable",
            }
          );
        }}
        onDeleteVaultItem={async (id) => {
          return (await window.openMuse?.deleteVaultItem(id)) ?? { ok: false };
        }}
        onImportProtonPass={async () => {
          return (
            (await window.openMuse?.importProtonPassExport()) ?? {
              ok: false,
              error: "Desktop bridge unavailable",
            }
          );
        }}
      />
    </div>
  );
}
