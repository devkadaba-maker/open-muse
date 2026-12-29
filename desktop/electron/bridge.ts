import { randomUUID } from "node:crypto";
import * as http from "node:http";

export interface BrowserTabInfo {
  index: number;
  url: string;
  active: boolean;
}

export interface BrowserPreviewPayload {
  screenshot: string;
  url: string;
  title: string;
  headless: boolean;
  engine?: string;
  streamActive?: boolean;
  tabs?: BrowserTabInfo[];
  timestamp: string;
}

export interface ApprovalRequestPayload {
  action: string;
  target: string;
  selector: string;
  matchedKeyword: string;
  url: string;
  title: string;
  screenshot: string;
}

export interface ApprovalRequestEvent extends ApprovalRequestPayload {
  requestId: string;
  createdAt: string;
}

export interface BrowserModeState {
  headless: boolean;
  takeoverActive: boolean;
  lastUrl: string;
  engine?: string;
  nativeSignInActive?: boolean;
}

interface PendingApproval {
  resolve: (result: { approved: boolean; reason?: string }) => void;
  timer: NodeJS.Timeout;
}

interface McpControlRegistration {
  controlUrl: string;
  token: string;
}

export interface LocalBridgeOptions {
  port?: number;
  approvalTimeoutMs?: number;
  onPreview?: (payload: BrowserPreviewPayload) => void;
  onApprovalRequest?: (event: ApprovalRequestEvent) => void;
}

const MAX_BODY_BYTES = 15 * 1024 * 1024;
const DEFAULT_APPROVAL_TIMEOUT_MS = 240_000;

export class LocalBridgeServer {
  private readonly port: number;
  private readonly approvalTimeoutMs: number;
  private readonly onPreview?: (payload: BrowserPreviewPayload) => void;
  private readonly onApprovalRequest?: (event: ApprovalRequestEvent) => void;

  private server: http.Server | null = null;
  private boundPort = 0;
  private headless = true;
  private takeoverActive = false;
  private nativeSignInActive = false;
  private lastUrl = "";
  private engine = "chromium";
  private latestPreview: BrowserPreviewPayload | null = null;
  private mcpControl: McpControlRegistration | null = null;
  private readonly pendingApprovals = new Map<string, PendingApproval>();

  constructor(options: LocalBridgeOptions = {}) {
    this.port = options.port ?? 47821;
    this.approvalTimeoutMs = options.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS;
    this.onPreview = options.onPreview;
    this.onApprovalRequest = options.onApprovalRequest;
  }

  public getPort(): number {
    return this.boundPort || this.port;
  }

  public getLatestPreview(): BrowserPreviewPayload | null {
    return this.latestPreview;
  }

  public getBrowserMode(): BrowserModeState {
    return {
      headless: this.headless,
      takeoverActive: this.takeoverActive,
      lastUrl: this.lastUrl,
      engine: this.engine,
      nativeSignInActive: this.nativeSignInActive,
    };
  }

  public setBrowserMode(
    headless: boolean,
    takeoverActive: boolean,
    engine?: string,
    nativeSignInActive?: boolean
  ): BrowserModeState {
    this.headless = headless;
    this.takeoverActive = takeoverActive;
    if (engine) {
      this.engine = engine;
    }
    if (typeof nativeSignInActive === "boolean") {
      this.nativeSignInActive = nativeSignInActive;
    }
    return this.getBrowserMode();
  }

  public setMcpControl(controlUrl: string, token: string): void {
    this.mcpControl = { controlUrl, token };
  }

  public clearMcpControl(): void {
    this.mcpControl = null;
  }

  public hasActiveMcp(): boolean {
    return this.mcpControl !== null;
  }

  public async toggleActiveMcpVisibility(
    headless: boolean
  ): Promise<{ ok: boolean; url?: string; error?: string }> {
    this.setBrowserMode(headless, !headless);
    if (!this.mcpControl) {
      return { ok: false, error: "No active MCP browser session" };
    }
    try {
      const response = await fetch(`${this.mcpControl.controlUrl}/toggle-visibility`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Open-Muse-Token": this.mcpControl.token,
        },
        body: JSON.stringify({ headless }),
      });
      if (!response.ok) {
        return { ok: false, error: `MCP control returned HTTP ${response.status}` };
      }
      const data = (await response.json()) as {
        headless?: boolean;
        url?: string;
        engine?: string;
      };
      if (typeof data.url === "string" && data.url.startsWith("http")) {
        this.lastUrl = data.url;
      }
      if (typeof data.headless === "boolean") {
        this.setBrowserMode(data.headless, !data.headless, data.engine);
      }
      return { ok: true, url: data.url };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  public resolveApproval(requestId: string, approved: boolean, reason?: string): boolean {
    const entry = this.pendingApprovals.get(requestId);
    if (!entry) {
      return false;
    }
    clearTimeout(entry.timer);
    this.pendingApprovals.delete(requestId);
    entry.resolve({
      approved,
      reason: reason ?? (approved ? "Approved by user" : "Denied by user"),
    });
    return true;
  }

  public denyAllPending(reason = "Session closed before approval"): void {
    for (const [requestId, entry] of this.pendingApprovals.entries()) {
      clearTimeout(entry.timer);
      entry.resolve({ approved: false, reason });
      this.pendingApprovals.delete(requestId);
    }
  }

  public async start(): Promise<number> {
    if (this.server) {
      return this.getPort();
    }

    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      if (!this.server) {
        reject(new Error("Bridge server was not created"));
        return;
      }
      this.server.once("error", reject);
      this.server.listen(this.port, "127.0.0.1", () => {
        const addr = this.server?.address();
        if (addr && typeof addr === "object") {
          this.boundPort = addr.port;
        }
        resolve();
      });
    });

    return this.getPort();
  }

  public async close(): Promise<void> {
    this.denyAllPending("Bridge server shutting down");
    if (!this.server) {
      return;
    }
    const srv = this.server;
    this.server = null;
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
    });
  }

  private async readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
    return await new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let totalBytes = 0;

      req.on("data", (chunk: Buffer) => {
        totalBytes += chunk.length;
        if (totalBytes > MAX_BODY_BYTES) {
          req.destroy();
          reject(new Error("Payload too large"));
          return;
        }
        chunks.push(chunk);
      });

      req.on("end", () => {
        try {
          const text = Buffer.concat(chunks).toString("utf-8").trim();
          const parsed = text ? (JSON.parse(text) as unknown) : {};
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            reject(new Error("JSON body must be an object"));
            return;
          }
          resolve(parsed as Record<string, unknown>);
        } catch (err) {
          reject(err);
        }
      });

      req.on("error", reject);
    });
  }

  private sendJson(res: http.ServerResponse, statusCode: number, body: unknown): void {
    if (res.writableEnded) {
      return;
    }
    const json = JSON.stringify(body);
    res.writeHead(statusCode, {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(json),
    });
    res.end(json);
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const method = (req.method ?? "GET").toUpperCase();
    const urlPath = (req.url ?? "/").split("?")[0];

    try {
      if (method === "GET" && urlPath === "/health") {
        this.sendJson(res, 200, { ok: true, port: this.getPort() });
        return;
      }

      if (method === "GET" && urlPath === "/stream") {
        if (!this.mcpControl) {
          this.sendJson(res, 503, { error: "Browser daemon not connected" });
          return;
        }
        const upstreamUrl = new URL("/stream", this.mcpControl.controlUrl);
        const upstreamReq = http.request(
          upstreamUrl,
          {
            method: "GET",
            headers: {
              "X-Open-Muse-Token": this.mcpControl.token,
            },
          },
          (upstreamRes) => {
            if ((upstreamRes.statusCode ?? 500) !== 200) {
              res.writeHead(upstreamRes.statusCode ?? 502, {
                "Content-Type": "application/json",
                "Cache-Control": "no-store",
                "Access-Control-Allow-Origin": "*",
              });
              upstreamRes.pipe(res);
              return;
            }
            res.writeHead(200, {
              "Content-Type":
                upstreamRes.headers["content-type"] ||
                "multipart/x-mixed-replace; boundary=frame",
              "Cache-Control": "no-store, no-cache, must-revalidate",
              Pragma: "no-cache",
              Connection: "keep-alive",
              "Access-Control-Allow-Origin": "*",
            });
            upstreamRes.pipe(res);
          }
        );

        const cleanup = () => {
          upstreamReq.destroy();
        };
        req.once("close", cleanup);
        res.once("close", cleanup);
        upstreamReq.once("error", () => {
          if (!res.headersSent) {
            this.sendJson(res, 502, { error: "Unable to connect to browser stream" });
          } else {
            res.end();
          }
        });
        upstreamReq.end();
        return;
      }

      if (method === "GET" && urlPath === "/browser-mode") {
        this.sendJson(res, 200, this.getBrowserMode());
        return;
      }

      if (method === "POST" && urlPath === "/mcp-register") {
        const body = await this.readJsonBody(req);
        const controlUrl = typeof body.controlUrl === "string" ? body.controlUrl.trim() : "";
        const token = typeof body.token === "string" ? body.token.trim() : "";
        let parsed: URL;
        try {
          parsed = new URL(controlUrl);
        } catch {
          this.sendJson(res, 400, { error: "Invalid controlUrl" });
          return;
        }
        if (parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1" || !token) {
          this.sendJson(res, 400, { error: "controlUrl must be loopback HTTP with token" });
          return;
        }
        this.mcpControl = { controlUrl: parsed.origin, token };
        this.sendJson(res, 200, { ok: true });
        return;
      }

      if (method === "POST" && urlPath === "/mcp-unregister") {
        const body = await this.readJsonBody(req);
        const controlUrl = typeof body.controlUrl === "string" ? body.controlUrl.trim() : "";
        if (!controlUrl || this.mcpControl?.controlUrl === controlUrl) {
          this.mcpControl = null;
        }
        this.sendJson(res, 200, { ok: true });
        return;
      }

      if (method === "POST" && urlPath === "/preview") {
        const body = await this.readJsonBody(req);
        const incomingShot =
          typeof body.screenshot === "string" && body.screenshot.length > 0
            ? body.screenshot
            : this.latestPreview?.screenshot ?? "";
        const payload: BrowserPreviewPayload = {
          screenshot: incomingShot,
          url: typeof body.url === "string" ? body.url : "",
          title: typeof body.title === "string" ? body.title : "",
          headless: typeof body.headless === "boolean" ? body.headless : this.headless,
          engine: typeof body.engine === "string" ? body.engine : this.engine,
          streamActive: typeof body.streamActive === "boolean" ? body.streamActive : undefined,
          tabs: Array.isArray(body.tabs) ? (body.tabs as BrowserTabInfo[]) : undefined,
          timestamp:
            typeof body.timestamp === "string" ? body.timestamp : new Date().toISOString(),
        };
        if (payload.url.startsWith("http://") || payload.url.startsWith("https://")) {
          this.lastUrl = payload.url;
        }
        if (payload.engine) {
          this.engine = payload.engine;
        }
        this.latestPreview = payload;
        this.onPreview?.(payload);
        this.sendJson(res, 200, { ok: true });
        return;
      }

      if (method === "POST" && urlPath === "/request-approval") {
        const body = await this.readJsonBody(req);
        const requestId = randomUUID();
        const event: ApprovalRequestEvent = {
          requestId,
          action: typeof body.action === "string" ? body.action : "browser_click",
          target: typeof body.target === "string" ? body.target : "",
          selector: typeof body.selector === "string" ? body.selector : "",
          matchedKeyword: typeof body.matchedKeyword === "string" ? body.matchedKeyword : "",
          url: typeof body.url === "string" ? body.url : "",
          title: typeof body.title === "string" ? body.title : "",
          screenshot: typeof body.screenshot === "string" ? body.screenshot : "",
          createdAt: new Date().toISOString(),
        };

        const decision = await new Promise<{ approved: boolean; reason?: string }>((resolve) => {
          const timer = setTimeout(() => {
            this.pendingApprovals.delete(requestId);
            resolve({ approved: false, reason: "Approval timed out (fail-closed)" });
          }, this.approvalTimeoutMs);

          this.pendingApprovals.set(requestId, { resolve, timer });
          req.on("close", () => {
            if (!res.writableEnded && this.pendingApprovals.has(requestId)) {
              const pending = this.pendingApprovals.get(requestId);
              if (pending) {
                clearTimeout(pending.timer);
                this.pendingApprovals.delete(requestId);
                pending.resolve({ approved: false, reason: "Caller disconnected" });
              }
            }
          });

          this.onApprovalRequest?.(event);
        });

        this.sendJson(res, 200, decision);
        return;
      }

      this.sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Bad request";
      const code = message === "Payload too large" ? 413 : 400;
      this.sendJson(res, code, { error: message });
    }
  }
}
