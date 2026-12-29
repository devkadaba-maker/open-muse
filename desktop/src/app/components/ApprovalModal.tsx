"use client";

import { useEffect } from "react";
import { Check, Globe, ShieldAlert, X } from "lucide-react";
import type { ApprovalRequest } from "@/types/openMuse";

interface ApprovalModalProps {
  request: ApprovalRequest | null;
  submitting: boolean;
  onApprove: (requestId: string) => void;
  onDeny: (requestId: string) => void;
}

export function ApprovalModal({
  request,
  submitting,
  onApprove,
  onDeny,
}: ApprovalModalProps) {
  useEffect(() => {
    if (!request) return;
    const onKeyDown = (evt: KeyboardEvent) => {
      if (evt.key === "Escape" && !submitting) {
        onDeny(request.requestId);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [request, submitting, onDeny]);

  if (!request) {
    return null;
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="approval-modal-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 sm:p-6"
    >
      <div className="flex w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-[#343842] bg-[#16181d] shadow-2xl">
        <div className="flex items-start justify-between gap-3 border-b border-[#262930] bg-[#1b1d23] px-5 py-4">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-amber-500/30 bg-amber-500/15">
              <ShieldAlert className="h-5 w-5 text-amber-400" />
            </div>
            <div>
              <h2 id="approval-modal-title" className="text-base font-semibold text-gray-100">
                Approve High-Risk Action?
              </h2>
              <p className="text-xs text-gray-400">
                Execution is paused until you approve or deny this action.
              </p>
            </div>
          </div>

          {request.matchedKeyword && (
            <span className="shrink-0 rounded border border-amber-500/35 bg-amber-500/15 px-2 py-0.5 font-mono text-[11px] font-medium text-amber-300">
              trigger: {request.matchedKeyword}
            </span>
          )}
        </div>

        <div className="flex flex-col gap-4 p-5">
          <div className="grid gap-2 rounded-lg border border-[#262930] bg-[#111214] p-3 text-xs">
            <div className="flex items-center justify-between gap-3">
              <span className="text-gray-400">Target control</span>
              <span className="font-medium text-gray-100 break-all">
                {request.target || request.selector}
              </span>
            </div>
            {request.selector && request.selector !== request.target && (
              <div className="flex items-center justify-between gap-3">
                <span className="text-gray-400">Selector</span>
                <code className="font-mono text-[11px] text-gray-300 break-all">
                  {request.selector}
                </code>
              </div>
            )}
            <div className="flex items-center justify-between gap-3">
              <span className="text-gray-400">Page URL</span>
              <span className="flex items-center gap-1.5 font-mono text-[11px] text-gray-300 truncate max-w-[72%]">
                <Globe className="h-3 w-3 shrink-0 text-gray-500" />
                <span className="truncate">{request.url || "unknown"}</span>
              </span>
            </div>
          </div>

          <div className="overflow-hidden rounded-lg border border-[#262930] bg-[#0c0d0f]">
            {request.screenshot ? (
              <img
                src={`data:image/jpeg;base64,${request.screenshot}`}
                alt="Current browser viewport awaiting approval"
                className="max-h-[340px] w-full object-contain"
              />
            ) : (
              <div className="flex h-40 items-center justify-center text-xs text-gray-500">
                No page screenshot captured.
              </div>
            )}
          </div>
        </div>

        <div className="flex items-center justify-end gap-3 border-t border-[#262930] bg-[#1b1d23] px-5 py-3.5">
          <button
            type="button"
            disabled={submitting}
            onClick={() => onDeny(request.requestId)}
            className="flex items-center gap-1.5 rounded-lg border border-red-500/35 bg-red-500/10 px-4 py-2 text-sm font-medium text-red-200 transition-colors hover:bg-red-500/20 disabled:opacity-50"
          >
            <X className="h-4 w-4" />
            <span>Deny</span>
          </button>

          <button
            type="button"
            disabled={submitting}
            onClick={() => onApprove(request.requestId)}
            className="flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-emerald-500 disabled:opacity-50"
          >
            <Check className="h-4 w-4" />
            <span>Approve &amp; Continue</span>
          </button>
        </div>
      </div>
    </div>
  );
}
