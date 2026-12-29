import { ChildProcess, spawn } from "node:child_process";
import * as path from "node:path";

export interface ToolActivityEvent {
  id: string;
  toolName: string;
  label: string;
  detail?: string;
  status: "running" | "success" | "error";
  isBlindVault?: boolean;
}

export type GeminiStreamEvent =
  | { type: "init"; sessionId?: string; model?: string }
  | { type: "text"; content: string; delta: boolean }
  | { type: "tool_use"; tool: ToolActivityEvent }
  | { type: "tool_result"; id: string; status: "success" | "error"; detail?: string }
  | { type: "error"; message: string }
  | { type: "result"; sessionId?: string; status?: string; response?: string };

export interface HistoryTurn {
  role: "user" | "assistant";
  content: string;
}

export interface GeminiTurnOptions {
  prompt: string;
  projectRoot: string;
  sessionId?: string | null;
  model?: string;
  history?: HistoryTurn[];
  geminiBin?: string;
  bridgeUrl?: string;
  env?: NodeJS.ProcessEnv;
  onEvent: (event: GeminiStreamEvent) => void;
  onDone: (result: { exitCode: number | null; sessionId?: string; stderr: string }) => void;
}

export interface GeminiTurnHandle {
  abort: () => void;
}

export const DEFAULT_AGY_MODEL = "gemini-4-hydrogen-low";

function stripMcpPrefix(toolName: string): string {
  if (!toolName) return "tool";
  if (toolName.startsWith("mcp_open-muse-mcp_")) {
    return toolName.slice("mcp_open-muse-mcp_".length);
  }
  const eagerMatch = /^mcp_[a-z0-9-]+_((?:browser|blind)_[a-z0-9_]+)$/i.exec(toolName);
  if (eagerMatch) {
    return eagerMatch[1];
  }
  const doubleUnder = toolName.split("__");
  const afterUnder = doubleUnder.length > 1 ? doubleUnder[doubleUnder.length - 1] : toolName;
  const slashParts = afterUnder.split("/");
  const afterSlash = slashParts.length > 1 ? slashParts[slashParts.length - 1] : afterUnder;
  const colonParts = afterSlash.split(":");
  return colonParts.length > 1 ? colonParts[colonParts.length - 1] : afterSlash;
}

function unwrapMcpCall(
  rawToolName: string,
  rawParams?: Record<string, unknown>
): { toolName: string; params: Record<string, unknown> } {
  const base = stripMcpPrefix(rawToolName || "tool");
  const params = rawParams ?? {};
  if (base === "call_mcp_tool" && typeof params.ToolName === "string") {
    const nestedArgs =
      params.Arguments && typeof params.Arguments === "object" && !Array.isArray(params.Arguments)
        ? (params.Arguments as Record<string, unknown>)
        : {};
    return {
      toolName: stripMcpPrefix(params.ToolName),
      params: nestedArgs,
    };
  }
  return { toolName: base, params };
}

function isInternalMcpSchemaRead(toolName: string, params?: Record<string, unknown>): boolean {
  if (toolName !== "read_file" || !params) {
    return false;
  }
  const filePath = typeof params.Path === "string" ? params.Path : "";
  return filePath.includes("/mcp/open-muse-mcp/");
}

function safeHostname(rawUrl: unknown): string {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    return "";
  }
  const trimmed = rawUrl.trim();
  try {
    const withScheme = trimmed.includes("://") ? trimmed : `https://${trimmed}`;
    return new URL(withScheme).hostname || trimmed;
  } catch {
    return trimmed.slice(0, 60);
  }
}

export function formatToolLabel(
  toolName: string,
  params?: Record<string, unknown>
): { label: string; detail?: string; isBlindVault: boolean } {
  const unwrapped = unwrapMcpCall(toolName, params);
  const base = unwrapped.toolName;
  const safeParams = unwrapped.params;

  switch (base) {
    case "browser_navigate": {
      const host = safeHostname(safeParams.url);
      return {
        label: host ? `Navigated to ${host}` : "Navigated browser",
        detail: typeof safeParams.url === "string" ? safeParams.url : undefined,
        isBlindVault: false,
      };
    }
    case "browser_click": {
      const target =
        typeof safeParams.selector_or_text === "string"
          ? safeParams.selector_or_text.slice(0, 50)
          : "element";
      return {
        label: `Clicked "${target}"`,
        isBlindVault: false,
      };
    }
    case "browser_type": {
      const selector =
        typeof safeParams.selector === "string" ? safeParams.selector.slice(0, 50) : "field";
      return {
        label: `Typed into ${selector}`,
        isBlindVault: false,
      };
    }
    case "browser_read_page":
      return {
        label: "Read page state",
        isBlindVault: false,
      };
    case "browser_scroll": {
      const direction =
        typeof safeParams.direction === "string" ? safeParams.direction : "down";
      return {
        label: `Scrolled ${direction}`,
        isBlindVault: false,
      };
    }
    case "browser_back":
      return {
        label: "Navigated back",
        isBlindVault: false,
      };
    case "browser_forward":
      return {
        label: "Navigated forward",
        isBlindVault: false,
      };
    case "browser_tabs": {
      const action = typeof safeParams.action === "string" ? safeParams.action : "list";
      return {
        label: `Browser tabs (${action})`,
        isBlindVault: false,
      };
    }
    case "blind_login": {
      const domain = typeof safeParams.domain === "string" ? safeParams.domain : "site";
      const reason =
        typeof safeParams.reason === "string" ? safeParams.reason.slice(0, 140) : undefined;
      return {
        label: `Blind login via Vault (${domain})`,
        detail: reason ? `Audit reason: ${reason}` : undefined,
        isBlindVault: true,
      };
    }
    case "blind_fill_2fa": {
      const domain = typeof safeParams.domain === "string" ? safeParams.domain : "site";
      const reason =
        typeof safeParams.reason === "string" ? safeParams.reason.slice(0, 140) : undefined;
      return {
        label: `Filled 2FA via Vault (${domain})`,
        detail: reason ? `Audit reason: ${reason}` : undefined,
        isBlindVault: true,
      };
    }
    default:
      return {
        label: `Ran ${base}`,
        isBlindVault: false,
      };
  }
}

export function parseStreamEvents(line: string): GeminiStreamEvent[] {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith("{")) {
    return [];
  }

  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return [];
  }

  // Antigravity CLI (`agy`) NDJSON schema: { event: "init" | "step_update" | "result", ... }
  if (typeof raw.event === "string") {
    switch (raw.event) {
      case "init": {
        const initObj =
          raw.init && typeof raw.init === "object" && !Array.isArray(raw.init)
            ? (raw.init as Record<string, unknown>)
            : {};
        const sessionId =
          typeof raw.conversation_id === "string" ? raw.conversation_id : undefined;
        return [
          {
            type: "init",
            sessionId,
            model: typeof initObj.model === "string" ? initObj.model : undefined,
          },
        ];
      }

      case "step_update": {
        const su =
          raw.step_update &&
          typeof raw.step_update === "object" &&
          !Array.isArray(raw.step_update)
            ? (raw.step_update as Record<string, unknown>)
            : null;
        if (!su) {
          return [];
        }

        const stepType = typeof su.step_type === "string" ? su.step_type : "";
        if (stepType === "agent_response") {
          const textDelta = typeof su.text_delta === "string" ? su.text_delta : "";
          return textDelta ? [{ type: "text", content: textDelta, delta: true }] : [];
        }

        if (stepType === "tool") {
          const toolInfo =
            su.tool_info && typeof su.tool_info === "object" && !Array.isArray(su.tool_info)
              ? (su.tool_info as Record<string, unknown>)
              : {};
          const rawToolName =
            typeof su.tool_name === "string"
              ? su.tool_name
              : typeof toolInfo.name === "string"
                ? toolInfo.name
                : "tool";
          const rawParams =
            toolInfo.parameters &&
            typeof toolInfo.parameters === "object" &&
            !Array.isArray(toolInfo.parameters)
              ? (toolInfo.parameters as Record<string, unknown>)
              : undefined;

          if (isInternalMcpSchemaRead(rawToolName, rawParams)) {
            return [];
          }

          const unwrapped = unwrapMcpCall(rawToolName, rawParams);
          const formatted = formatToolLabel(rawToolName, rawParams);
          const stepIndex =
            typeof su.step_index === "number" ? String(su.step_index) : String(Date.now());
          const toolId = `step-${stepIndex}`;
          const state = typeof su.state === "string" ? su.state.toUpperCase() : "ACTIVE";

          const useEvent: GeminiStreamEvent = {
            type: "tool_use",
            tool: {
              id: toolId,
              toolName: unwrapped.toolName,
              label: formatted.label,
              detail: formatted.detail,
              status: "running",
              isBlindVault: formatted.isBlindVault,
            },
          };

          if (state !== "DONE") {
            return [useEvent];
          }

          const errObj =
            toolInfo.error && typeof toolInfo.error === "object" && !Array.isArray(toolInfo.error)
              ? (toolInfo.error as Record<string, unknown>)
              : null;
          const errMsg = errObj && typeof errObj.message === "string" ? errObj.message : "";
          const outText = typeof toolInfo.output === "string" ? toolInfo.output.trim() : "";

          const resultEvent: GeminiStreamEvent = {
            type: "tool_result",
            id: toolId,
            status: errObj ? "error" : "success",
            detail: errMsg ? errMsg.slice(0, 200) : outText ? outText.slice(0, 200) : undefined,
          };
          return [useEvent, resultEvent];
        }

        return [];
      }

      case "result": {
        const resObj =
          raw.result && typeof raw.result === "object" && !Array.isArray(raw.result)
            ? (raw.result as Record<string, unknown>)
            : {};
        const events: GeminiStreamEvent[] = [];
        const status = typeof resObj.status === "string" ? resObj.status : undefined;
        const errText = typeof resObj.error === "string" ? resObj.error : "";
        if (status && status !== "SUCCESS" && errText) {
          events.push({ type: "error", message: errText });
        }
        events.push({
          type: "result",
          sessionId:
            typeof resObj.conversation_id === "string"
              ? resObj.conversation_id
              : typeof raw.conversation_id === "string"
                ? raw.conversation_id
                : undefined,
          status,
          response: typeof resObj.response === "string" ? resObj.response : undefined,
        });
        return events;
      }

      default:
        return [];
    }
  }

  // Legacy Gemini CLI stream-json schema
  const type = typeof raw.type === "string" ? raw.type : "";
  switch (type) {
    case "init":
      return [
        {
          type: "init",
          sessionId: typeof raw.session_id === "string" ? raw.session_id : undefined,
          model: typeof raw.model === "string" ? raw.model : undefined,
        },
      ];

    case "message": {
      const role = typeof raw.role === "string" ? raw.role : "assistant";
      if (role !== "assistant") {
        return [];
      }
      const content = typeof raw.content === "string" ? raw.content : "";
      return content ? [{ type: "text", content, delta: raw.delta === true }] : [];
    }

    case "tool_use": {
      const toolName =
        typeof raw.tool_name === "string"
          ? raw.tool_name
          : typeof raw.name === "string"
            ? raw.name
            : "tool";
      const toolId =
        typeof raw.tool_id === "string"
          ? raw.tool_id
          : typeof raw.id === "string"
            ? raw.id
            : `${toolName}-${Date.now()}`;
      const params =
        raw.parameters && typeof raw.parameters === "object" && !Array.isArray(raw.parameters)
          ? (raw.parameters as Record<string, unknown>)
          : undefined;
      const unwrapped = unwrapMcpCall(toolName, params);
      const formatted = formatToolLabel(toolName, params);
      return [
        {
          type: "tool_use",
          tool: {
            id: toolId,
            toolName: unwrapped.toolName,
            label: formatted.label,
            detail: formatted.detail,
            status: "running",
            isBlindVault: formatted.isBlindVault,
          },
        },
      ];
    }

    case "tool_result": {
      const toolId =
        typeof raw.tool_id === "string"
          ? raw.tool_id
          : typeof raw.id === "string"
            ? raw.id
            : "";
      const rawStatus = typeof raw.status === "string" ? raw.status.toLowerCase() : "success";
      const isErr = rawStatus === "error" || rawStatus === "failed" || raw.is_error === true;
      const output = typeof raw.output === "string" ? raw.output.trim() : "";
      return [
        {
          type: "tool_result",
          id: toolId,
          status: isErr ? "error" : "success",
          detail: output ? output.slice(0, 200) : undefined,
        },
      ];
    }

    case "error": {
      const msg =
        typeof raw.message === "string"
          ? raw.message
          : typeof raw.error === "string"
            ? raw.error
            : "CLI reported an error.";
      return [{ type: "error", message: msg }];
    }

    case "result":
      return [
        {
          type: "result",
          sessionId: typeof raw.session_id === "string" ? raw.session_id : undefined,
          status: typeof raw.status === "string" ? raw.status : undefined,
        },
      ];

    default:
      return [];
  }
}

export function parseGeminiStreamLine(line: string): GeminiStreamEvent | null {
  return parseStreamEvents(line)[0] ?? null;
}

export function buildFallbackPrompt(history: HistoryTurn[], latestPrompt: string): string {
  const cleanHistory = history
    .filter((item) => item.content.trim().length > 0)
    .slice(-6);
  if (cleanHistory.length === 0) {
    return latestPrompt;
  }
  const transcript = cleanHistory
    .map((turn) => {
      const speaker = turn.role === "user" ? "User" : "Assistant";
      const compact = turn.content.trim().slice(0, 800);
      return `${speaker}: ${compact}`;
    })
    .join("\n\n");
  return `Previous conversation context:\n${transcript}\n\nCurrent user request:\n${latestPrompt}`;
}

export function isLegacyGeminiBin(bin: string): boolean {
  const baseBin = path.basename(bin).toLowerCase();
  return (
    baseBin === "gemini" ||
    baseBin.startsWith("gemini.") ||
    baseBin.startsWith("gemini-") ||
    baseBin.endsWith("-gemini")
  );
}

interface ActivePersistentTurn {
  emittedText: boolean;
  seenToolIds: Set<string>;
  onEvent: (event: GeminiStreamEvent) => void;
  onDone: (result: { exitCode: number | null; sessionId?: string; stderr: string }) => void;
}

export class AgyPersistentSession {
  private child: ChildProcess | null = null;
  private boundSessionId: string | null = null;
  private boundModel: string = DEFAULT_AGY_MODEL;
  private boundBin = "agy";
  private boundProjectRoot = "";
  private boundBridgeUrl = "http://127.0.0.1:47821";
  private boundEnv: NodeJS.ProcessEnv | undefined;
  private capturedSessionId: string | undefined;
  private stdoutBuffer = "";
  private stderrBuffer = "";
  private turnCount = 0;
  private activeTurn: ActivePersistentTurn | null = null;

  public isRunningTurn(): boolean {
    return this.activeTurn !== null;
  }

  public isAlive(): boolean {
    return this.child !== null && this.child.exitCode === null && !this.child.killed;
  }

  public warm(options: {
    projectRoot: string;
    sessionId?: string | null;
    model?: string;
    geminiBin?: string;
    bridgeUrl?: string;
    env?: NodeJS.ProcessEnv;
  }): void {
    if (this.activeTurn) {
      return;
    }
    const targetBin =
      (options.geminiBin || process.env.OPEN_MUSE_CLI_BIN || process.env.GEMINI_CLI_BIN || "agy").trim() ||
      "agy";
    if (isLegacyGeminiBin(targetBin)) {
      return;
    }
    const targetModel = (options.model || DEFAULT_AGY_MODEL).trim() || DEFAULT_AGY_MODEL;
    const targetSessionId = options.sessionId ?? null;

    if (
      this.isAlive() &&
      this.boundBin === targetBin &&
      this.boundModel === targetModel &&
      this.boundProjectRoot === options.projectRoot &&
      (this.capturedSessionId ?? this.boundSessionId) === targetSessionId
    ) {
      return;
    }

    this.close();
    this.spawnProcess({
      bin: targetBin,
      model: targetModel,
      sessionId: targetSessionId,
      projectRoot: options.projectRoot,
      bridgeUrl: options.bridgeUrl ?? "http://127.0.0.1:47821",
      env: options.env,
    });
  }

  public sendTurn(options: GeminiTurnOptions): GeminiTurnHandle {
    const targetBin =
      (options.geminiBin || process.env.OPEN_MUSE_CLI_BIN || process.env.GEMINI_CLI_BIN || "agy").trim() ||
      "agy";
    const targetModel = (options.model || DEFAULT_AGY_MODEL).trim() || DEFAULT_AGY_MODEL;
    const targetSessionId = options.sessionId ?? null;

    if (this.activeTurn) {
      options.onEvent({ type: "error", message: "An agent run is already in progress." });
      options.onDone({ exitCode: 1, sessionId: this.capturedSessionId, stderr: "Busy" });
      return { abort: () => {} };
    }

    const canReuseProcess =
      this.isAlive() &&
      this.boundBin === targetBin &&
      this.boundModel === targetModel &&
      this.boundProjectRoot === options.projectRoot &&
      ((targetSessionId !== null &&
        (this.capturedSessionId === targetSessionId || this.boundSessionId === targetSessionId)) ||
        (targetSessionId === null && this.turnCount === 0 && this.boundSessionId === null));

    const effectivePrompt =
      canReuseProcess || targetSessionId !== null
        ? options.prompt
        : buildFallbackPrompt(options.history ?? [], options.prompt);

    if (!canReuseProcess) {
      this.close();
      this.spawnProcess({
        bin: targetBin,
        model: targetModel,
        sessionId: targetSessionId,
        projectRoot: options.projectRoot,
        bridgeUrl: options.bridgeUrl ?? "http://127.0.0.1:47821",
        env: options.env,
      });
    }

    const turn: ActivePersistentTurn = {
      emittedText: false,
      seenToolIds: new Set<string>(),
      onEvent: options.onEvent,
      onDone: options.onDone,
    };
    this.activeTurn = turn;
    this.turnCount += 1;

    const child = this.child;
    if (!child || !child.stdin || child.stdin.destroyed) {
      this.activeTurn = null;
      const errMsg = "Failed to open Antigravity CLI stream stdin.";
      options.onEvent({ type: "error", message: errMsg });
      options.onDone({ exitCode: 1, sessionId: this.capturedSessionId, stderr: errMsg });
      return { abort: () => {} };
    }

    const payload = JSON.stringify({
      event: "user",
      message: { content: effectivePrompt },
    });
    child.stdin.write(`${payload}\n`);

    return {
      abort: () => {
        if (this.activeTurn !== turn) {
          return;
        }
        const savedSid = this.capturedSessionId ?? this.boundSessionId ?? undefined;
        this.activeTurn = null;
        this.close();
        options.onDone({ exitCode: 130, sessionId: savedSid, stderr: "Aborted by user" });
        // Re-warm cleanly in background for instant next message
        this.warm({
          projectRoot: this.boundProjectRoot,
          sessionId: savedSid ?? null,
          model: this.boundModel,
          geminiBin: this.boundBin,
          bridgeUrl: this.boundBridgeUrl,
          env: this.boundEnv,
        });
      },
    };
  }

  public close(): void {
    const proc = this.child;
    this.child = null;
    this.boundSessionId = null;
    this.capturedSessionId = undefined;
    this.stdoutBuffer = "";
    this.stderrBuffer = "";
    this.turnCount = 0;

    if (!proc) {
      return;
    }
    try {
      proc.stdin?.end();
    } catch {
      // Ignore
    }
    if (proc.exitCode === null && !proc.killed) {
      try {
        proc.kill("SIGTERM");
      } catch {
        // Ignore
      }
    }
  }

  private spawnProcess(cfg: {
    bin: string;
    model: string;
    sessionId: string | null;
    projectRoot: string;
    bridgeUrl: string;
    env?: NodeJS.ProcessEnv;
  }): void {
    const inlineSettings = JSON.stringify({
      permissions: {
        allow: ["mcp(open-muse-mcp/*)"],
      },
    });
    const args: string[] = [];
    if (cfg.sessionId) {
      args.push("--conversation", cfg.sessionId);
    }
    if (cfg.model) {
      args.push("--model", cfg.model);
    }
    args.push(
      "--settings",
      inlineSettings,
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json"
    );

    const env: NodeJS.ProcessEnv = {
      ...(cfg.env ?? process.env),
      GEMINI_CLI_TRUST_WORKSPACE: "true",
      OPEN_MUSE_BRIDGE_URL: cfg.bridgeUrl,
    };

    const proc = spawn(cfg.bin, args, {
      cwd: cfg.projectRoot,
      env,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.child = proc;
    this.boundBin = cfg.bin;
    this.boundModel = cfg.model;
    this.boundSessionId = cfg.sessionId;
    this.capturedSessionId = cfg.sessionId ?? undefined;
    this.boundProjectRoot = cfg.projectRoot;
    this.boundBridgeUrl = cfg.bridgeUrl;
    this.boundEnv = cfg.env;
    this.stdoutBuffer = "";
    this.stderrBuffer = "";
    this.turnCount = 0;

    const handleLine = (line: string) => {
      if (this.child !== proc) return;
      const events = parseStreamEvents(line);
      for (const evt of events) {
        if ((evt.type === "init" || evt.type === "result") && evt.sessionId) {
          this.capturedSessionId = evt.sessionId;
        }
        const turn = this.activeTurn;
        if (!turn) continue;

        if (evt.type === "text" && evt.content) {
          turn.emittedText = true;
        }
        if (evt.type === "tool_use") {
          if (turn.seenToolIds.has(evt.tool.id)) {
            continue;
          }
          turn.seenToolIds.add(evt.tool.id);
        }
        if (evt.type === "result") {
          if (!turn.emittedText && evt.response) {
            turn.emittedText = true;
            turn.onEvent({ type: "text", content: evt.response, delta: false });
          }
          turn.onEvent(evt);
          this.activeTurn = null;
          const exitCode = evt.status && evt.status !== "SUCCESS" ? 1 : 0;
          turn.onDone({
            exitCode,
            sessionId: this.capturedSessionId,
            stderr: "",
          });
          continue;
        }
        turn.onEvent(evt);
      }
    };

    proc.stdout?.setEncoding("utf-8");
    proc.stdout?.on("data", (chunk: string) => {
      if (this.child !== proc) return;
      this.stdoutBuffer += chunk;
      const lines = this.stdoutBuffer.split(/\r?\n/);
      this.stdoutBuffer = lines.pop() ?? "";
      for (const line of lines) {
        handleLine(line);
      }
    });

    proc.stderr?.setEncoding("utf-8");
    proc.stderr?.on("data", (chunk: string) => {
      if (this.child !== proc) return;
      if (this.stderrBuffer.length < 16_000) {
        this.stderrBuffer += chunk;
      }
    });

    proc.once("error", (err: NodeJS.ErrnoException) => {
      if (this.child !== proc) return;
      this.child = null;
      const message =
        err.code === "ENOENT"
          ? `Antigravity CLI ('${cfg.bin}') not found. Install it with: curl -fsSL https://antigravity.google/cli/install.sh | bash`
          : `Failed to spawn Antigravity CLI: ${err.message}`;
      const turn = this.activeTurn;
      this.activeTurn = null;
      if (turn) {
        turn.onEvent({ type: "error", message });
        turn.onDone({ exitCode: 1, sessionId: this.capturedSessionId, stderr: message });
      }
    });

    proc.once("close", (code) => {
      if (this.child !== proc) return;
      if (this.stdoutBuffer.trim()) {
        handleLine(this.stdoutBuffer);
        this.stdoutBuffer = "";
      }
      this.child = null;
      const turn = this.activeTurn;
      this.activeTurn = null;
      if (turn) {
        turn.onDone({
          exitCode: code,
          sessionId: this.capturedSessionId,
          stderr: this.stderrBuffer.trim(),
        });
      }
    });
  }
}

export function spawnGeminiTurn(options: GeminiTurnOptions): GeminiTurnHandle {
  const bin =
    (
      options.geminiBin ||
      process.env.OPEN_MUSE_CLI_BIN ||
      process.env.GEMINI_CLI_BIN ||
      "agy"
    ).trim() || "agy";

  const isLegacyGemini = isLegacyGeminiBin(bin);
  const effectivePrompt = options.sessionId
    ? options.prompt
    : buildFallbackPrompt(options.history ?? [], options.prompt);

  const args: string[] = [];
  if (isLegacyGemini) {
    if (options.sessionId) {
      args.push("--resume", options.sessionId);
    }
    args.push("--skip-trust", "-p", effectivePrompt, "--output-format", "stream-json");
  } else {
    if (options.sessionId) {
      args.push("--conversation", options.sessionId);
    }
    if (options.model) {
      args.push("--model", options.model);
    }
    const inlineSettings = JSON.stringify({
      permissions: {
        allow: ["mcp(open-muse-mcp/*)"],
      },
    });
    args.push("--settings", inlineSettings, "-p", effectivePrompt, "--output-format", "stream-json");
  }

  const env: NodeJS.ProcessEnv = {
    ...(options.env ?? process.env),
    GEMINI_CLI_TRUST_WORKSPACE: "true",
    OPEN_MUSE_BRIDGE_URL: options.bridgeUrl ?? "http://127.0.0.1:47821",
  };

  let capturedSessionId = options.sessionId ?? undefined;
  let stdoutBuffer = "";
  let stderrBuffer = "";
  let finished = false;
  let emittedText = false;
  const seenToolIds = new Set<string>();

  const child: ChildProcess = spawn(bin, args, {
    cwd: options.projectRoot,
    env,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const processLine = (line: string) => {
    const events = parseStreamEvents(line);
    for (const evt of events) {
      if ((evt.type === "init" || evt.type === "result") && evt.sessionId) {
        capturedSessionId = evt.sessionId;
      }
      if (evt.type === "text" && evt.content) {
        emittedText = true;
      }
      if (evt.type === "tool_use") {
        if (seenToolIds.has(evt.tool.id)) {
          continue;
        }
        seenToolIds.add(evt.tool.id);
      }
      if (evt.type === "result" && !emittedText && evt.response) {
        emittedText = true;
        options.onEvent({ type: "text", content: evt.response, delta: false });
      }
      options.onEvent(evt);
    }
  };

  child.stdout?.setEncoding("utf-8");
  child.stdout?.on("data", (chunk: string) => {
    stdoutBuffer += chunk;
    const lines = stdoutBuffer.split(/\r?\n/);
    stdoutBuffer = lines.pop() ?? "";
    for (const line of lines) {
      processLine(line);
    }
  });

  child.stderr?.setEncoding("utf-8");
  child.stderr?.on("data", (chunk: string) => {
    if (stderrBuffer.length < 16_000) {
      stderrBuffer += chunk;
    }
  });

  child.once("error", (err: NodeJS.ErrnoException) => {
    if (finished) {
      return;
    }
    finished = true;
    const message =
      err.code === "ENOENT"
        ? `Antigravity CLI ('${bin}') not found. Install it with: curl -fsSL https://antigravity.google/cli/install.sh | bash`
        : `Failed to spawn Antigravity CLI: ${err.message}`;
    options.onEvent({ type: "error", message });
    options.onDone({ exitCode: 1, sessionId: capturedSessionId, stderr: message });
  });

  child.once("close", (code) => {
    if (finished) {
      return;
    }
    finished = true;
    if (stdoutBuffer.trim()) {
      processLine(stdoutBuffer);
      stdoutBuffer = "";
    }
    options.onDone({
      exitCode: code,
      sessionId: capturedSessionId,
      stderr: stderrBuffer.trim(),
    });
  });

  return {
    abort: () => {
      if (!finished && !child.killed) {
        child.kill("SIGTERM");
      }
    },
  };
}
