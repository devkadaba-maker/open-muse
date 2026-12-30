import { timingSafeEqual } from "node:crypto";
import * as http from "node:http";
import * as os from "node:os";
import type {
  ApprovalRequestEvent,
  BrowserModeState,
  BrowserPreviewPayload,
} from "./bridge";

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const SSE_HEARTBEAT_MS = 15_000;

export interface CompanionHandlerDeps {
  port?: number;
  host?: string;
  getToken: () => string;
  getBridgePort: () => number;
  getStatus: () => Promise<Record<string, unknown>>;
  getBrowserMode: () => BrowserModeState;
  getLatestPreview: () => BrowserPreviewPayload | null;
  getPendingApproval: () => ApprovalRequestEvent | null;
  listSessions: () => unknown[];
  saveSessions: (sessions: unknown[]) => void;
  deleteSession: (chatId: string) => void;
  sendChat: (payload: {
    chatId: string;
    prompt: string;
    geminiSessionId?: string | null;
    history?: Array<{ role: "user" | "assistant"; content: string }>;
  }) => Promise<{ started: boolean; error?: string }>;
  abortChat: (chatId?: string) => { aborted: boolean };
  setModel: (model: string) => { ok: boolean; settings: Record<string, unknown> };
  respondApproval: (requestId: string, approved: boolean) => { resolved: boolean };
  callDaemon: (
    endpoint: string,
    payload?: Record<string, unknown>
  ) => Promise<{ ok: boolean; output?: string; error?: string; data?: Record<string, unknown> }>;
  setTakeover: (
    takeover: boolean
  ) => Promise<{ ok: boolean; mode: BrowserModeState; error?: string }>;
}

function tokensEqual(supplied: string, expected: string): boolean {
  if (!supplied || !expected) {
    return false;
  }
  const a = Buffer.from(supplied, "utf-8");
  const b = Buffer.from(expected, "utf-8");
  if (a.length !== b.length) {
    return false;
  }
  return timingSafeEqual(a, b);
}

function isTailscaleIp(ip: string): boolean {
  const parts = ip.split(".").map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) {
    return false;
  }
  // CGNAT 100.64.0.0/10 used by Tailscale
  return parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

export function getLocalLanUrls(port: number): string[] {
  const interfaces = os.networkInterfaces();
  const tailscale: string[] = [];
  const lan: string[] = [];
  const other: string[] = [];

  for (const [ifaceName, addrs] of Object.entries(interfaces)) {
    if (!addrs) continue;
    for (const addr of addrs) {
      if (addr.family !== "IPv4" || addr.internal) continue;
      if (addr.address.startsWith("169.254.")) continue;
      const url = `http://${addr.address}:${port}`;
      if (isTailscaleIp(addr.address)) {
        tailscale.push(url);
      } else if (
        ifaceName.startsWith("en") ||
        addr.address.startsWith("192.168.") ||
        addr.address.startsWith("10.")
      ) {
        lan.push(url);
      } else {
        other.push(url);
      }
    }
  }

  return Array.from(new Set([...lan, ...tailscale, ...other]));
}

export class CompanionServer {
  private readonly port: number;
  private readonly host: string;
  private readonly deps: CompanionHandlerDeps;

  private server: http.Server | null = null;
  private boundPort = 0;
  private readonly sseClients = new Set<http.ServerResponse>();
  private heartbeatTimer: NodeJS.Timeout | null = null;

  constructor(deps: CompanionHandlerDeps) {
    this.port = deps.port ?? 47822;
    this.host = deps.host ?? "0.0.0.0";
    this.deps = deps;
  }

  public getPort(): number {
    return this.boundPort || this.port;
  }

  public isRunning(): boolean {
    return this.server !== null;
  }

  public broadcastEvent(event: string, data: unknown): void {
    if (this.sseClients.size === 0) {
      return;
    }
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of Array.from(this.sseClients)) {
      if (client.writableEnded || client.destroyed) {
        this.sseClients.delete(client);
        continue;
      }
      try {
        client.write(payload);
      } catch {
        this.sseClients.delete(client);
      }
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
        reject(new Error("Companion server was not created"));
        return;
      }
      this.server.once("error", reject);
      this.server.listen(this.port, this.host, () => {
        const addr = this.server?.address();
        if (addr && typeof addr === "object") {
          this.boundPort = addr.port;
        }
        resolve();
      });
    });

    this.heartbeatTimer = setInterval(() => {
      for (const client of Array.from(this.sseClients)) {
        if (client.writableEnded || client.destroyed) {
          this.sseClients.delete(client);
          continue;
        }
        try {
          client.write(": ping\n\n");
        } catch {
          this.sseClients.delete(client);
        }
      }
    }, SSE_HEARTBEAT_MS);

    return this.getPort();
  }

  public async close(): Promise<void> {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const client of Array.from(this.sseClients)) {
      try {
        client.end();
      } catch {
        // ignore
      }
    }
    this.sseClients.clear();

    if (!this.server) {
      return;
    }
    const srv = this.server;
    this.server = null;
    this.boundPort = 0;
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
    });
  }

  private extractSuppliedToken(req: http.IncomingMessage, query: URLSearchParams): string {
    const auth = req.headers.authorization;
    if (typeof auth === "string" && auth.toLowerCase().startsWith("bearer ")) {
      return auth.slice(7).trim();
    }
    const queryToken = query.get("token");
    return queryToken ? queryToken.trim() : "";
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
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Authorization, Content-Type",
      "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    });
    res.end(json);
  }

  private sanitizePreviewMeta(preview: BrowserPreviewPayload | null): Record<string, unknown> | null {
    if (!preview) {
      return null;
    }
    return {
      url: preview.url,
      title: preview.title,
      headless: preview.headless,
      engine: preview.engine,
      streamActive: preview.streamActive,
      tabs: preview.tabs ?? [],
      timestamp: preview.timestamp,
    };
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const method = (req.method ?? "GET").toUpperCase();
    const rawUrl = req.url ?? "/";
    const parsedUrl = new URL(rawUrl, "http://127.0.0.1");
    const urlPath = parsedUrl.pathname;

    if (method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "Authorization, Content-Type",
        "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
      });
      res.end();
      return;
    }

    try {
      if (method === "GET" && urlPath === "/api/ping") {
        this.sendJson(res, 200, { ok: true, app: "Open Muse", version: "0.1.0" });
        return;
      }

      const suppliedToken = this.extractSuppliedToken(req, parsedUrl.searchParams);
      if (!tokensEqual(suppliedToken, this.deps.getToken())) {
        this.sendJson(res, 401, { error: "Unauthorized" });
        return;
      }

      if (method === "GET" && urlPath === "/api/status") {
        const status = await this.deps.getStatus();
        this.sendJson(res, 200, {
          ...status,
          browserMode: this.deps.getBrowserMode(),
          previewMeta: this.sanitizePreviewMeta(this.deps.getLatestPreview()),
          pendingApproval: this.deps.getPendingApproval(),
        });
        return;
      }

      if (method === "GET" && urlPath === "/api/sessions") {
        this.sendJson(res, 200, { sessions: this.deps.listSessions() });
        return;
      }

      if (method === "POST" && urlPath === "/api/sessions/save") {
        const body = await this.readJsonBody(req);
        if (!Array.isArray(body.sessions)) {
          this.sendJson(res, 400, { error: "sessions array is required" });
          return;
        }
        this.deps.saveSessions(body.sessions);
        this.sendJson(res, 200, { ok: true });
        return;
      }

      if (method === "DELETE" && urlPath.startsWith("/api/sessions/")) {
        const chatId = decodeURIComponent(urlPath.slice("/api/sessions/".length)).trim();
        if (!chatId) {
          this.sendJson(res, 400, { error: "chatId is required" });
          return;
        }
        this.deps.deleteSession(chatId);
        this.sendJson(res, 200, { ok: true });
        return;
      }

      if (method === "POST" && urlPath === "/api/chat/send") {
        const body = await this.readJsonBody(req);
        const chatId = typeof body.chatId === "string" ? body.chatId.trim() : "";
        const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
        if (!chatId || !prompt) {
          this.sendJson(res, 400, { started: false, error: "chatId and prompt are required" });
          return;
        }
        const result = await this.deps.sendChat({
          chatId,
          prompt,
          geminiSessionId: typeof body.geminiSessionId === "string" ? body.geminiSessionId : null,
          history: Array.isArray(body.history)
            ? (body.history as Array<{ role: "user" | "assistant"; content: string }>)
            : undefined,
        });
        this.sendJson(res, result.started ? 200 : 409, result);
        return;
      }

      if (method === "POST" && urlPath === "/api/chat/abort") {
        const body = await this.readJsonBody(req);
        const chatId = typeof body.chatId === "string" ? body.chatId : undefined;
        this.sendJson(res, 200, this.deps.abortChat(chatId));
        return;
      }

      if (method === "POST" && urlPath === "/api/settings/model") {
        const body = await this.readJsonBody(req);
        const model = typeof body.model === "string" ? body.model.trim() : "";
        if (!model) {
          this.sendJson(res, 400, { ok: false, error: "model is required" });
          return;
        }
        this.sendJson(res, 200, this.deps.setModel(model));
        return;
      }

      if (method === "POST" && urlPath === "/api/approval/respond") {
        const body = await this.readJsonBody(req);
        const requestId = typeof body.requestId === "string" ? body.requestId : "";
        if (!requestId) {
          this.sendJson(res, 400, { resolved: false, error: "requestId is required" });
          return;
        }
        const result = this.deps.respondApproval(requestId, Boolean(body.approved));
        this.sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && urlPath === "/api/browser/navigate") {
        const body = await this.readJsonBody(req);
        const resDaemon = await this.deps.callDaemon("/tool/navigate", {
          url: String(body.url || ""),
        });
        this.sendJson(res, resDaemon.ok ? 200 : 502, resDaemon);
        return;
      }

      if (method === "POST" && urlPath === "/api/browser/back") {
        const resDaemon = await this.deps.callDaemon("/tool/back");
        this.sendJson(res, resDaemon.ok ? 200 : 502, resDaemon);
        return;
      }

      if (method === "POST" && urlPath === "/api/browser/forward") {
        const resDaemon = await this.deps.callDaemon("/tool/forward");
        this.sendJson(res, resDaemon.ok ? 200 : 502, resDaemon);
        return;
      }

      if (method === "POST" && urlPath === "/api/browser/reload") {
        const resDaemon = await this.deps.callDaemon("/tool/reload");
        this.sendJson(res, resDaemon.ok ? 200 : 502, resDaemon);
        return;
      }

      if (method === "POST" && urlPath === "/api/browser/click") {
        const body = await this.readJsonBody(req);
        const resDaemon = await this.deps.callDaemon("/input/click", {
          xNorm: Number(body.xNorm ?? 0.5),
          yNorm: Number(body.yNorm ?? 0.5),
        });
        this.sendJson(res, resDaemon.ok ? 200 : 502, resDaemon);
        return;
      }

      if (method === "POST" && urlPath === "/api/browser/wheel") {
        const body = await this.readJsonBody(req);
        const resDaemon = await this.deps.callDaemon("/input/wheel", {
          deltaX: Number(body.deltaX ?? 0),
          deltaY: Number(body.deltaY ?? 0),
        });
        this.sendJson(res, resDaemon.ok ? 200 : 502, resDaemon);
        return;
      }

      if (method === "POST" && urlPath === "/api/browser/tabs") {
        const body = await this.readJsonBody(req);
        const resDaemon = await this.deps.callDaemon("/tool/tabs", {
          action: String(body.action || "list"),
          index: Number(body.index ?? 0),
          url: String(body.url || ""),
        });
        this.sendJson(res, resDaemon.ok ? 200 : 502, resDaemon);
        return;
      }

      if (method === "POST" && urlPath === "/api/browser/takeover") {
        const body = await this.readJsonBody(req);
        const result = await this.deps.setTakeover(Boolean(body.takeover));
        this.sendJson(res, result.ok ? 200 : 502, result);
        return;
      }

      if (method === "GET" && urlPath === "/api/events") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-store",
          Connection: "keep-alive",
          "Access-Control-Allow-Origin": "*",
        });
        res.write(": connected\n\n");
        this.sseClients.add(res);
        req.once("close", () => {
          this.sseClients.delete(res);
        });
        res.once("close", () => {
          this.sseClients.delete(res);
        });
        return;
      }

      if (method === "GET" && urlPath === "/api/stream") {
        const bridgePort = this.deps.getBridgePort();
        const upstreamReq = http.request(
          `http://127.0.0.1:${bridgePort}/stream`,
          { method: "GET" },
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
                upstreamRes.headers["content-type"] ??
                "multipart/x-mixed-replace; boundary=frame",
              "Cache-Control": "no-store, no-cache",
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

      this.sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      this.sendJson(res, 400, {
        error: err instanceof Error ? err.message : "Bad request",
      });
    }
  }
}
