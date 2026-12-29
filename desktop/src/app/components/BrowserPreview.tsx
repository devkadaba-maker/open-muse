"use client";

import { useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  Eye,
  EyeOff,
  Globe,
  Hand,
  PanelRightClose,
  Plus,
  RotateCw,
  ShieldCheck,
  X,
} from "lucide-react";
import type { BrowserModeState, BrowserPreviewFrame } from "@/types/openMuse";

interface BrowserPreviewProps {
  preview: BrowserPreviewFrame | null;
  mode: BrowserModeState;
  electronReady: boolean;
  toggling: boolean;
  googleSignInBusy: boolean;
  googleSignInError?: string | null;
  onToggleTakeover: () => void;
  onToggleGoogleSignIn: () => void;
  onNavigate: (url: string) => void;
  onBack: () => void;
  onForward: () => void;
  onReload: () => void;
  onNewTab: () => void;
  onSwitchTab: (index: number) => void;
  onCloseTab: (index: number) => void;
  onClickStream: (xNorm: number, yNorm: number) => void;
  onWheelStream: (deltaX: number, deltaY: number) => void;
  onClose: () => void;
}

const BRIDGE_STREAM_BASE = "http://127.0.0.1:47821/stream";

function tabLabel(url: string, index: number): string {
  if (!url || url === "about:blank") return `Tab ${index + 1}`;
  try {
    return new URL(url).hostname.replace(/^www\./, "") || `Tab ${index + 1}`;
  } catch {
    return `Tab ${index + 1}`;
  }
}

export function BrowserPreview({
  preview,
  mode,
  electronReady,
  toggling,
  googleSignInBusy,
  googleSignInError,
  onToggleTakeover,
  onToggleGoogleSignIn,
  onNavigate,
  onBack,
  onForward,
  onReload,
  onNewTab,
  onSwitchTab,
  onCloseTab,
  onClickStream,
  onWheelStream,
  onClose,
}: BrowserPreviewProps) {
  const displayUrl = preview?.url || mode.lastUrl || "about:blank";
  const displayTitle = preview?.title || "Background browser idle";
  const engineName = preview?.engine || mode.engine || "chromium";
  const tabs = preview?.tabs ?? [];

  const [address, setAddress] = useState(displayUrl === "about:blank" ? "" : displayUrl);
  const [editingAddress, setEditingAddress] = useState(false);
  const [streamKey, setStreamKey] = useState(1);
  const [streamConnected, setStreamConnected] = useState(false);

  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wheelLastRef = useRef(0);

  useEffect(() => {
    if (!editingAddress) {
      setAddress(displayUrl === "about:blank" ? "" : displayUrl);
    }
  }, [displayUrl, editingAddress]);

  useEffect(() => {
    return () => {
      if (retryTimerRef.current) {
        clearTimeout(retryTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!mode.nativeSignInActive && electronReady) {
      setStreamKey((k) => k + 1);
    }
  }, [mode.nativeSignInActive, electronReady]);

  const badgeLabel = mode.nativeSignInActive
    ? "Google Sign-In"
    : mode.takeoverActive
      ? engineName === "cdp"
        ? "Chrome CDP"
        : "Interactive"
      : engineName === "chrome"
        ? "Chrome"
        : "Headless";

  const isGoogleAuthPage = displayUrl.toLowerCase().includes("accounts.google.com");

  const scheduleReconnect = () => {
    setStreamConnected(false);
    if (retryTimerRef.current) {
      clearTimeout(retryTimerRef.current);
    }
    retryTimerRef.current = setTimeout(() => {
      setStreamKey((k) => k + 1);
    }, 600);
  };

  const handleVideoClick = (e: React.MouseEvent<HTMLImageElement>) => {
    const img = e.currentTarget;
    const rect = img.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const natW = img.naturalWidth || 960;
    const natH = img.naturalHeight || 600;
    const scale = Math.min(rect.width / natW, rect.height / natH);
    const renderedW = natW * scale;
    const renderedH = natH * scale;
    const offsetX = (rect.width - renderedW) / 2;
    const offsetY = (rect.height - renderedH) / 2;

    const relX = (e.clientX - rect.left - offsetX) / renderedW;
    const relY = (e.clientY - rect.top - offsetY) / renderedH;
    if (relX < 0 || relX > 1 || relY < 0 || relY > 1) return;
    onClickStream(relX, relY);
  };

  const handleVideoWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (!electronReady || !streamConnected) return;
    const now = performance.now();
    if (now - wheelLastRef.current < 50) return;
    wheelLastRef.current = now;
    onWheelStream(e.deltaX, e.deltaY);
  };

  return (
    <aside className="flex h-full w-[380px] shrink-0 flex-col border-l border-[#22252b] bg-[#141518]">
      <div className="flex h-12 items-center justify-between border-b border-[#22252b] px-3.5">
        <div className="flex items-center gap-2">
          {mode.takeoverActive ? (
            <Eye className="h-4 w-4 text-amber-400" />
          ) : (
            <EyeOff className="h-4 w-4 text-gray-400" />
          )}
          <span className="text-xs font-semibold uppercase tracking-wide text-gray-300">
            Live Browser
          </span>
          <span
            className={`rounded border px-1.5 py-0.5 text-[11px] font-medium ${
              mode.nativeSignInActive
                ? "border-emerald-500/35 bg-emerald-500/15 text-emerald-300"
                : mode.takeoverActive
                  ? "border-amber-500/30 bg-amber-500/15 text-amber-300"
                  : "border-[#2a2e37] bg-[#1e2128] text-gray-400"
            }`}
          >
            {badgeLabel}
          </span>
          {streamConnected && !mode.nativeSignInActive && (
            <span className="rounded border border-emerald-500/30 bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-semibold tracking-wider text-emerald-300">
              LIVE
            </span>
          )}
        </div>

        <button
          type="button"
          onClick={onClose}
          title="Collapse browser preview"
          className="rounded-md p-1.5 text-gray-400 transition-colors hover:bg-[#1f2229] hover:text-gray-200"
        >
          <PanelRightClose className="h-4 w-4" />
        </button>
      </div>

      <div className="flex flex-1 flex-col gap-3 overflow-y-auto p-3.5">
        {/* Compact navigation bar */}
        <div className="flex flex-col gap-1.5 rounded-lg border border-[#262930] bg-[#181a1e] p-2">
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={onBack}
              title="Back"
              className="rounded p-1 text-gray-400 transition-colors hover:bg-[#232730] hover:text-gray-100"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={onForward}
              title="Forward"
              className="rounded p-1 text-gray-400 transition-colors hover:bg-[#232730] hover:text-gray-100"
            >
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={onReload}
              title="Reload page"
              className="rounded p-1 text-gray-400 transition-colors hover:bg-[#232730] hover:text-gray-100"
            >
              <RotateCw className="h-3.5 w-3.5" />
            </button>

            <form
              className="flex min-w-0 flex-1 items-center gap-1.5 rounded border border-[#2a2e37] bg-[#111214] px-2 py-1 focus-within:border-[#3e4452]"
              onSubmit={(e) => {
                e.preventDefault();
                const target = address.trim();
                if (target) {
                  setEditingAddress(false);
                  onNavigate(target);
                }
              }}
            >
              <Globe className="h-3 w-3 shrink-0 text-gray-500" />
              <input
                type="text"
                value={address}
                onFocus={() => setEditingAddress(true)}
                onBlur={() => setEditingAddress(false)}
                onChange={(e) => setAddress(e.target.value)}
                placeholder="Enter URL and press Enter..."
                aria-label="Browser URL"
                className="min-w-0 flex-1 bg-transparent font-mono text-[11px] text-gray-200 placeholder:text-gray-500 focus:outline-none"
              />
            </form>
          </div>

          <div className="truncate px-1 text-[11px] text-gray-500" title={displayTitle}>
            {displayTitle}
          </div>
        </div>

        {/* Tab strip */}
        {tabs.length > 0 && (
          <div className="flex items-center gap-1 overflow-x-auto pb-0.5">
            {tabs.map((tab) => (
              <div
                key={tab.index}
                className={`group flex max-w-[130px] shrink-0 items-center gap-1 rounded border px-2 py-1 text-[11px] ${
                  tab.active
                    ? "border-[#363c48] bg-[#202329] text-gray-100"
                    : "border-[#22252b] bg-[#16181d] text-gray-400 hover:text-gray-200"
                }`}
              >
                <button
                  type="button"
                  onClick={() => onSwitchTab(tab.index)}
                  className="truncate text-left"
                  title={tab.url}
                >
                  {tabLabel(tab.url, tab.index)}
                </button>
                {tabs.length > 1 && (
                  <button
                    type="button"
                    onClick={() => onCloseTab(tab.index)}
                    title="Close tab"
                    className="rounded p-0.5 text-gray-500 hover:text-gray-200"
                  >
                    <X className="h-2.5 w-2.5" />
                  </button>
                )}
              </div>
            ))}
            <button
              type="button"
              onClick={onNewTab}
              title="Open new tab"
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded border border-[#262930] bg-[#181a1e] text-gray-400 transition-colors hover:bg-[#202329] hover:text-gray-100"
            >
              <Plus className="h-3 w-3" />
            </button>
          </div>
        )}

        {/* Live MJPEG video viewport */}
        <div
          onWheel={handleVideoWheel}
          className="relative overflow-hidden rounded-lg border border-[#262930] bg-[#0c0d0f]"
        >
          {mode.nativeSignInActive ? (
            <div className="flex aspect-[16/10] flex-col items-center justify-center px-5 text-center">
              <ShieldCheck className="mb-2 h-6 w-6 text-emerald-400" />
              <p className="text-xs font-medium text-gray-200">
                Native Chrome open for Google Sign-In
              </p>
              <p className="mt-1 text-[11px] leading-relaxed text-gray-400">
                Complete sign-in in the Chrome window, then close Chrome or click Finish Sign-In &amp; Resume below.
              </p>
            </div>
          ) : electronReady ? (
            <>
              <img
                key={streamKey}
                src={`${BRIDGE_STREAM_BASE}?v=${streamKey}`}
                alt={displayTitle || "Live browser stream"}
                onLoad={() => setStreamConnected(true)}
                onError={scheduleReconnect}
                onClick={handleVideoClick}
                className={`aspect-[16/10] w-full cursor-pointer bg-[#0c0d0f] object-contain ${
                  streamConnected ? "block" : "hidden"
                }`}
              />
              {!streamConnected &&
                (preview?.screenshot ? (
                  <img
                    src={`data:image/jpeg;base64,${preview.screenshot}`}
                    alt={displayTitle || "Live browser preview"}
                    className="aspect-[16/10] w-full bg-[#0c0d0f] object-contain"
                  />
                ) : (
                  <div className="flex aspect-[16/10] flex-col items-center justify-center px-4 text-center">
                    <Globe className="mb-2 h-6 w-6 text-gray-600" />
                    <p className="text-xs font-medium text-gray-400">Connecting live stream...</p>
                    <p className="mt-1 text-[11px] text-gray-500">
                      Enter a URL above or ask Open Muse to surf a site.
                    </p>
                  </div>
                ))}
            </>
          ) : preview?.screenshot ? (
            <img
              src={`data:image/jpeg;base64,${preview.screenshot}`}
              alt={displayTitle || "Live browser preview"}
              className="aspect-[16/10] w-full bg-[#0c0d0f] object-contain"
            />
          ) : (
            <div className="flex aspect-[16/10] flex-col items-center justify-center px-4 text-center">
              <Globe className="mb-2 h-6 w-6 text-gray-600" />
              <p className="text-xs font-medium text-gray-400">Warm browser ready</p>
              <p className="mt-1 text-[11px] text-gray-500">
                Enter a URL above or ask Open Muse to surf a site.
              </p>
            </div>
          )}
        </div>

        <div className="text-[11px] text-gray-500">
          {mode.nativeSignInActive
            ? "Paused while you authenticate cleanly in un-automated Chrome."
            : streamConnected
              ? "Live CDP video stream active — click or scroll directly on the preview."
              : preview?.timestamp
                ? `Updated ${new Date(preview.timestamp).toLocaleTimeString()}`
                : "Background Chromium pre-warmed"}
        </div>

        <div className="mt-auto rounded-lg border border-[#262930] bg-[#181a1e] p-3">
          <p className="text-xs leading-relaxed text-gray-400">
            {mode.nativeSignInActive
              ? "Google cookies saved in Chrome will carry straight back into Open Muse once you resume."
              : engineName === "cdp"
                ? "Attached directly to Google Chrome via CDP. All clicks and cookies share your live browser."
                : mode.takeoverActive
                  ? "The browser window is visible on your screen. Complete any CAPTCHA or check, then click Hand Back."
                  : "Browsing runs silently in the background. Take over temporarily if a site needs full keyboard control."}
          </p>
          {googleSignInError && (
            <p className="mt-2 rounded border border-red-500/35 bg-red-950/25 px-2.5 py-1.5 text-[11px] text-red-200">
              {googleSignInError}
            </p>
          )}
          {engineName !== "cdp" && !mode.nativeSignInActive && (
            <button
              type="button"
              disabled={toggling || googleSignInBusy}
              onClick={onToggleTakeover}
              className={`mt-3 flex w-full items-center justify-center gap-2 rounded-md border px-3 py-2 text-xs font-medium transition-colors disabled:opacity-50 ${
                mode.takeoverActive
                  ? "border-amber-500/40 bg-amber-500/15 text-amber-200 hover:bg-amber-500/25"
                  : "border-[#303540] bg-[#202329] text-gray-100 hover:bg-[#282c34]"
              }`}
            >
              <Hand className="h-3.5 w-3.5" />
              <span>
                {toggling
                  ? "Switching browser mode..."
                  : mode.takeoverActive
                    ? "Hand Back to Agent"
                    : "Take Over Browser"}
              </span>
            </button>
          )}
          {engineName !== "cdp" && (
            <button
              type="button"
              disabled={toggling || googleSignInBusy}
              onClick={onToggleGoogleSignIn}
              className={`mt-2 flex w-full items-center justify-center gap-2 rounded-md border px-3 py-2 text-xs font-medium transition-colors disabled:opacity-50 ${
                mode.nativeSignInActive || isGoogleAuthPage
                  ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-200 hover:bg-emerald-500/25"
                  : "border-[#2a2e37] bg-[#16181d] text-gray-300 hover:bg-[#202329] hover:text-gray-100"
              }`}
            >
              <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" />
              <span>
                {googleSignInBusy
                  ? "Updating browser..."
                  : mode.nativeSignInActive
                    ? "Finish Sign-In & Resume"
                    : "Sign in with Google"}
              </span>
            </button>
          )}
        </div>
      </div>
    </aside>
  );
}
