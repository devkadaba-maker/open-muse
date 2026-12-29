"use client";

import { useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  AlertCircle,
  ArrowUpDown,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Eye,
  Globe,
  KeyRound,
  Keyboard,
  Loader2,
  MousePointerClick,
  ShieldCheck,
  Terminal,
} from "lucide-react";
import type { ChatMessage, ToolActivity } from "@/types/openMuse";

interface ChatStreamProps {
  messages: ChatMessage[];
  onSelectStarter: (prompt: string) => void;
}

const STARTER_PROMPTS = [
  {
    title: "Inspect a site quietly",
    prompt: "Go to news.ycombinator.com and summarize the top 5 stories.",
  },
  {
    title: "Sign in blindly with Vault",
    prompt: "Open github.com, sign in using my Blind Vault credentials, and check my notifications.",
  },
  {
    title: "Verify HITL checkout safety",
    prompt: "Browse to example.com and read the visible links and interactive controls.",
  },
];

function toolIcon(tool: ToolActivity) {
  if (tool.isBlindVault || tool.toolName === "blind_login" || tool.toolName === "blind_fill_2fa") {
    return <KeyRound className="h-3.5 w-3.5 text-emerald-400" />;
  }
  switch (tool.toolName) {
    case "browser_navigate":
      return <Globe className="h-3.5 w-3.5 text-gray-300" />;
    case "browser_click":
      return <MousePointerClick className="h-3.5 w-3.5 text-gray-300" />;
    case "browser_type":
      return <Keyboard className="h-3.5 w-3.5 text-gray-300" />;
    case "browser_read_page":
      return <Eye className="h-3.5 w-3.5 text-gray-300" />;
    case "browser_scroll":
      return <ArrowUpDown className="h-3.5 w-3.5 text-gray-300" />;
    default:
      return <Terminal className="h-3.5 w-3.5 text-gray-300" />;
  }
}

function ToolPill({ tool }: { tool: ToolActivity }) {
  const [expanded, setExpanded] = useState(false);
  const hasDetail = Boolean(tool.detail);

  return (
    <div
      className={`rounded-md border text-xs transition-colors ${
        tool.isBlindVault
          ? "border-emerald-500/25 bg-emerald-950/20 text-emerald-100"
          : "border-[#262930] bg-[#181a1e] text-gray-200"
      }`}
    >
      <button
        type="button"
        onClick={() => hasDetail && setExpanded((prev) => !prev)}
        className={`flex w-full items-center gap-2 px-2.5 py-1.5 text-left ${
          hasDetail ? "cursor-pointer hover:bg-white/[0.03]" : "cursor-default"
        }`}
      >
        <span className="shrink-0">{toolIcon(tool)}</span>
        <span className="min-w-0 flex-1 truncate font-medium">{tool.label}</span>
        <span className="flex shrink-0 items-center gap-1.5">
          {tool.status === "running" && (
            <Loader2 className="h-3.5 w-3.5 animate-spin text-gray-400" />
          )}
          {tool.status === "success" && (
            <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
          )}
          {tool.status === "error" && (
            <AlertCircle className="h-3.5 w-3.5 text-red-400" />
          )}
          {hasDetail &&
            (expanded ? (
              <ChevronDown className="h-3.5 w-3.5 text-gray-400" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5 text-gray-400" />
            ))}
        </span>
      </button>
      {expanded && tool.detail && (
        <div className="border-t border-[#262930] px-2.5 py-2 font-mono text-[11px] leading-relaxed text-gray-400 break-words">
          {tool.detail}
        </div>
      )}
    </div>
  );
}

export function ChatStream({ messages, onSelectStarter }: ChatStreamProps) {
  const bottomRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages]);

  if (messages.length === 0) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center px-6 py-12">
        <div className="w-full max-w-xl">
          <div className="mb-6 flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-lg border border-[#262930] bg-[#181a1e]">
              <ShieldCheck className="h-5 w-5 text-emerald-400" />
            </div>
            <div>
              <h1 className="text-lg font-semibold text-gray-100">Open Muse</h1>
              <p className="text-sm text-gray-400">
                Background Chromium browsing, blind Proton Pass login, and gated high-risk actions.
              </p>
            </div>
          </div>

          <div className="grid gap-2.5">
            {STARTER_PROMPTS.map((item) => (
              <button
                key={item.title}
                type="button"
                onClick={() => onSelectStarter(item.prompt)}
                className="group rounded-lg border border-[#262930] bg-[#181a1e] px-4 py-3 text-left transition-colors hover:border-[#363b45] hover:bg-[#1d2026]"
              >
                <div className="text-sm font-medium text-gray-200 group-hover:text-white">
                  {item.title}
                </div>
                <div className="mt-0.5 text-xs text-gray-400 line-clamp-1">{item.prompt}</div>
              </button>
            ))}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex-1 overflow-y-auto px-4 py-6 sm:px-6">
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-6">
        {messages.map((msg) => {
          if (msg.role === "user") {
            return (
              <div key={msg.id} className="flex justify-end">
                <div className="max-w-[82%] rounded-xl border border-[#2a2e37] bg-[#202329] px-4 py-2.5 text-sm leading-relaxed text-gray-100 whitespace-pre-wrap">
                  {msg.content}
                </div>
              </div>
            );
          }

          return (
            <div key={msg.id} className="flex flex-col gap-2.5">
              {msg.tools && msg.tools.length > 0 && (
                <div className="flex flex-col gap-1.5">
                  {msg.tools.map((tool) => (
                    <ToolPill key={tool.id} tool={tool} />
                  ))}
                </div>
              )}

              {msg.content ? (
                <div className="om-prose">
                  <ReactMarkdown remarkPlugins={[remarkGfm]}>{msg.content}</ReactMarkdown>
                </div>
              ) : msg.streaming ? (
                <div className="flex items-center gap-2 text-sm text-gray-400">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span>Thinking...</span>
                </div>
              ) : null}

              {msg.error && (
                <div className="flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-950/25 px-3 py-2 text-xs text-red-200">
                  <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-400" />
                  <span className="whitespace-pre-wrap break-words">{msg.error}</span>
                </div>
              )}
            </div>
          );
        })}
        <div ref={bottomRef} />
      </div>
    </div>
  );
}
