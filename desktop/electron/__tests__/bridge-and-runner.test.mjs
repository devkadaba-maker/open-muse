import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const { LocalBridgeServer } = require("../../dist-electron/bridge.js");
const { CompanionServer } = require("../../dist-electron/companionServer.js");
const {
  AgyPersistentSession,
  formatToolLabel,
  parseGeminiStreamLine,
  parseStreamEvents,
  spawnGeminiTurn,
} = require("../../dist-electron/geminiRunner.js");

test("parseStreamEvents parses Antigravity CLI (agy) NDJSON, unwraps call_mcp_tool, and strips prefixes", () => {
  const initEvents = parseStreamEvents(
    JSON.stringify({
      event: "init",
      conversation_id: "agy-conv-99",
      init: { cwd: "/tmp", model: "gemini-4-hydrogen-medium" },
    })
  );
  assert.deepEqual(initEvents, [
    { type: "init", sessionId: "agy-conv-99", model: "gemini-4-hydrogen-medium" },
  ]);

  // Internal MCP schema read_file calls are suppressed cleanly
  const schemaRead = parseStreamEvents(
    JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 2,
        state: "DONE",
        step_type: "tool",
        tool_name: "read_file",
        tool_info: {
          name: "read_file",
          parameters: { Path: "/Users/dev/.gemini/antigravity-cli/mcp/open-muse-mcp/browser_navigate.json" },
        },
      },
    })
  );
  assert.deepEqual(schemaRead, []);

  // call_mcp_tool wrapping blind_login unwraps cleanly
  const activeTool = parseStreamEvents(
    JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 4,
        state: "ACTIVE",
        step_type: "tool",
        tool_name: "call_mcp_tool",
        tool_info: {
          name: "call_mcp_tool",
          parameters: {
            ServerName: "open-muse-mcp",
            ToolName: "blind_login",
            Arguments: { domain: "github.com", reason: "Check notifications" },
          },
        },
      },
    })
  );
  assert.equal(activeTool.length, 1);
  assert.equal(activeTool[0].type, "tool_use");
  assert.equal(activeTool[0].tool.toolName, "blind_login");
  assert.equal(activeTool[0].tool.label, "Blind login via Vault (github.com)");
  assert.equal(activeTool[0].tool.isBlindVault, true);

  const doneTool = parseStreamEvents(
    JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 4,
        state: "DONE",
        step_type: "tool",
        tool_name: "call_mcp_tool",
        tool_info: {
          name: "call_mcp_tool",
          parameters: { ServerName: "open-muse-mcp", ToolName: "blind_login", Arguments: { domain: "github.com" } },
          output: "Login attempted for github.com. Check the page state to verify.",
        },
      },
    })
  );
  assert.equal(doneTool.length, 2);
  assert.equal(doneTool[1].type, "tool_result");
  assert.equal(doneTool[1].status, "success");

  const delta = parseStreamEvents(
    JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 5,
        state: "ACTIVE",
        step_type: "agent_response",
        text_delta: "Signed in.",
      },
    })
  );
  assert.deepEqual(delta, [{ type: "text", content: "Signed in.", delta: true }]);

  // Eager MCP tool format (mcp_open-muse-mcp_<tool>)
  const eagerNav = parseStreamEvents(
    JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 6,
        state: "ACTIVE",
        step_type: "tool",
        tool_name: "mcp_open-muse-mcp_browser_navigate",
        tool_info: {
          name: "mcp_open-muse-mcp_browser_navigate",
          parameters: { url: "https://news.ycombinator.com" },
        },
      },
    })
  );
  assert.equal(eagerNav[0].tool.toolName, "browser_navigate");
  assert.equal(eagerNav[0].tool.label, "Navigated to news.ycombinator.com");

  const eagerVault = formatToolLabel("mcp_open-muse-mcp_blind_login", {
    domain: "github.com",
    reason: "Sign in",
  });
  assert.equal(eagerVault.label, "Blind login via Vault (github.com)");
  assert.equal(eagerVault.isBlindVault, true);
});

test("parseGeminiStreamLine parses legacy stream-json events and strips MCP prefix", () => {
  const initEvt = parseGeminiStreamLine(
    JSON.stringify({ type: "init", session_id: "sess-123", model: "gemini-2.5-pro" })
  );
  assert.deepEqual(initEvt, {
    type: "init",
    sessionId: "sess-123",
    model: "gemini-2.5-pro",
  });

  const userEcho = parseGeminiStreamLine(
    JSON.stringify({ type: "message", role: "user", content: "ignored" })
  );
  assert.equal(userEcho, null);

  const deltaMsg = parseGeminiStreamLine(
    JSON.stringify({ type: "message", role: "assistant", content: "Hello ", delta: true })
  );
  assert.deepEqual(deltaMsg, { type: "text", content: "Hello ", delta: true });

  const blindLoginEvt = parseGeminiStreamLine(
    JSON.stringify({
      type: "tool_use",
      tool_name: "open-muse-mcp__blind_login",
      tool_id: "call-1",
      parameters: {
        domain: "github.com",
        reason: "Access repository issues",
      },
    })
  );
  assert.equal(blindLoginEvt.type, "tool_use");
  assert.equal(blindLoginEvt.tool.toolName, "blind_login");
  assert.equal(blindLoginEvt.tool.label, "Blind login via Vault (github.com)");
  assert.equal(blindLoginEvt.tool.detail, "Audit reason: Access repository issues");
  assert.equal(blindLoginEvt.tool.isBlindVault, true);

  // browser_type must never echo typed value into the UI activity label
  const typeSummary = formatToolLabel("browser_type", {
    selector: "#search",
    text: "super-sensitive-value",
  });
  assert.equal(typeSummary.label, "Typed into #search");
  assert.equal(typeSummary.detail, undefined);

  assert.equal(parseGeminiStreamLine("not json"), null);
});

test("LocalBridgeServer handles preview, loopback MCP registration, and fail-closed approvals", async () => {
  const receivedPreviews = [];
  const bridge = new LocalBridgeServer({
    port: 0,
    approvalTimeoutMs: 250,
    onPreview: (p) => receivedPreviews.push(p),
    onApprovalRequest: (req) => {
      if (req.target === "ApproveMe") {
        setTimeout(() => bridge.resolveApproval(req.requestId, true), 20);
      } else if (req.target === "DenyMe") {
        setTimeout(() => bridge.resolveApproval(req.requestId, false), 20);
      }
      // "TimeoutMe" is intentionally left unresolved to test fail-closed timeout
    },
  });

  const port = await bridge.start();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const health = await fetch(`${baseUrl}/health`);
    assert.equal(health.status, 200);

    const previewRes = await fetch(`${baseUrl}/preview`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        screenshot: "ZmFrZQ==",
        url: "https://example.com/cart",
        title: "Cart",
        headless: true,
      }),
    });
    assert.equal(previewRes.status, 200);
    assert.equal(receivedPreviews.length, 1);
    assert.equal(bridge.getBrowserMode().lastUrl, "https://example.com/cart");

    // SSRF guard: reject non-loopback controlUrl
    const badRegister = await fetch(`${baseUrl}/mcp-register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ controlUrl: "https://evil.example.com", token: "abc" }),
    });
    assert.equal(badRegister.status, 400);

    const goodRegister = await fetch(`${baseUrl}/mcp-register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ controlUrl: "http://127.0.0.1:59999", token: "secret-tok" }),
    });
    assert.equal(goodRegister.status, 200);
    assert.equal(bridge.hasActiveMcp(), true);

    const approvedRes = await fetch(`${baseUrl}/request-approval`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target: "ApproveMe", matchedKeyword: "place order" }),
    });
    const approvedJson = await approvedRes.json();
    assert.equal(approvedJson.approved, true);

    const deniedRes = await fetch(`${baseUrl}/request-approval`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target: "DenyMe", matchedKeyword: "pay" }),
    });
    const deniedJson = await deniedRes.json();
    assert.equal(deniedJson.approved, false);

    const timeoutRes = await fetch(`${baseUrl}/request-approval`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target: "TimeoutMe", matchedKeyword: "delete" }),
    });
    const timeoutJson = await timeoutRes.json();
    assert.equal(timeoutJson.approved, false);
  } finally {
    await bridge.close();
  }
});

test("spawnGeminiTurn streams agy NDJSON, passes inline MCP allow settings, and resumes with --conversation", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "open-muse-agy-test-"));
  const mockAgy = path.join(tmpDir, "agy");
  const argsCapturePath = path.join(tmpDir, "args.json");

  fs.writeFileSync(
    mockAgy,
    `#!/usr/bin/env node
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(argsCapturePath)}, JSON.stringify({
  argv: process.argv.slice(2),
  bridge: process.env.OPEN_MUSE_BRIDGE_URL
}));
process.stdout.write('{"event":"init","conversation_id":"agy-sess-42","init":{"cwd":"/tmp"}}\\n');
setTimeout(() => {
  process.stdout.write('{"event":"step_update","step_update":{"step_index":1,"state":"ACTIVE","step_type":"tool","tool_name":"call_mcp_tool","tool_info":{"name":"call_mcp_tool","parameters":{"ServerName":"open-muse-mcp","ToolName":"browser_navigate","Arguments":{"url":"https://docs.google.com"}}}}}\\n');
}, 15);
setTimeout(() => {
  process.stdout.write('{"event":"step_update","step_update":{"step_index":1,"state":"DONE","step_type":"tool","tool_name":"call_mcp_tool","tool_info":{"name":"call_mcp_tool","parameters":{"ServerName":"open-muse-mcp","ToolName":"browser_navigate","Arguments":{"url":"https://docs.google.com"}},"output":"Title: Docs"}}}\\n');
  process.stdout.write('{"event":"step_update","step_update":{"step_index":2,"state":"ACTIVE","step_type":"agent_response","text_delta":"Opened "}}\\n');
  process.stdout.write('{"event":"step_update","step_update":{"step_index":2,"state":"DONE","step_type":"agent_response","text_delta":"Docs."}}\\n');
  process.stdout.write('{"event":"result","result":{"conversation_id":"agy-sess-42","status":"SUCCESS","response":"Opened Docs."}}\\n');
}, 35);
`,
    { mode: 0o755 }
  );

  try {
    const events1 = [];
    const done1 = await new Promise((resolve) => {
      spawnGeminiTurn({
        prompt: "Check docs",
        projectRoot: tmpDir,
        geminiBin: mockAgy,
        bridgeUrl: "http://127.0.0.1:47821",
        onEvent: (e) => events1.push(e),
        onDone: resolve,
      });
    });

    assert.equal(done1.exitCode, 0);
    assert.equal(done1.sessionId, "agy-sess-42");
    assert.equal(
      events1.filter((e) => e.type === "text").map((e) => e.content).join(""),
      "Opened Docs."
    );
    // Tool use emitted once (deduplicated across ACTIVE & DONE)
    assert.equal(events1.filter((e) => e.type === "tool_use").length, 1);
    assert.equal(events1.filter((e) => e.type === "tool_result").length, 1);

    const captured1 = JSON.parse(fs.readFileSync(argsCapturePath, "utf-8"));
    assert.equal(captured1.bridge, "http://127.0.0.1:47821");
    assert.equal(captured1.argv[0], "--settings");
    assert.deepEqual(JSON.parse(captured1.argv[1]), {
      permissions: { allow: ["mcp(open-muse-mcp/*)"] },
    });
    assert.deepEqual(captured1.argv.slice(2), [
      "-p",
      "Check docs",
      "--output-format",
      "stream-json",
    ]);

    // Turn 2 passes --conversation
    await new Promise((resolve) => {
      spawnGeminiTurn({
        prompt: "Next step",
        projectRoot: tmpDir,
        sessionId: "agy-sess-42",
        geminiBin: mockAgy,
        onEvent: () => {},
        onDone: resolve,
      });
    });

    const captured2 = JSON.parse(fs.readFileSync(argsCapturePath, "utf-8"));
    assert.deepEqual(captured2.argv.slice(0, 2), ["--conversation", "agy-sess-42"]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("spawnGeminiTurn still supports legacy gemini CLI flags", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "open-muse-gemini-test-"));
  const mockGemini = path.join(tmpDir, "mock-gemini");
  const argsCapturePath = path.join(tmpDir, "args.json");

  fs.writeFileSync(
    mockGemini,
    `#!/usr/bin/env node
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(argsCapturePath)}, JSON.stringify({
  argv: process.argv.slice(2),
  trust: process.env.GEMINI_CLI_TRUST_WORKSPACE,
  bridge: process.env.OPEN_MUSE_BRIDGE_URL
}));
process.stdout.write('{"type":"init","session_id":"gem-sess-42"}\\n{"type":"message","role":"assistant","content":"Hel');
setTimeout(() => {
  process.stdout.write('lo ","delta":true}\\n{"type":"tool_use","tool_name":"browser_navigate","tool_id":"t1","parameters":{"url":"https://docs.google.com"}}\\n');
}, 20);
setTimeout(() => {
  process.stdout.write('{"type":"tool_result","tool_id":"t1","status":"success"}\\n{"type":"message","role":"assistant","content":"world!","delta":true}\\n{"type":"result","status":"success","session_id":"gem-sess-42"}\\n');
}, 40);
`,
    { mode: 0o755 }
  );

  try {
    const events1 = [];
    const done1 = await new Promise((resolve) => {
      spawnGeminiTurn({
        prompt: "Check docs",
        projectRoot: tmpDir,
        geminiBin: mockGemini,
        bridgeUrl: "http://127.0.0.1:47821",
        onEvent: (e) => events1.push(e),
        onDone: resolve,
      });
    });

    assert.equal(done1.exitCode, 0);
    assert.equal(done1.sessionId, "gem-sess-42");
    const textChunks = events1.filter((e) => e.type === "text").map((e) => e.content).join("");
    assert.equal(textChunks, "Hello world!");

    const captured1 = JSON.parse(fs.readFileSync(argsCapturePath, "utf-8"));
    assert.equal(captured1.trust, "true");
    assert.equal(captured1.bridge, "http://127.0.0.1:47821");
    assert.deepEqual(captured1.argv, [
      "--skip-trust",
      "-p",
      "Check docs",
      "--output-format",
      "stream-json",
    ]);

    // Turn 2 with sessionId uses --resume
    await new Promise((resolve) => {
      spawnGeminiTurn({
        prompt: "Next step",
        projectRoot: tmpDir,
        sessionId: "gem-sess-42",
        geminiBin: mockGemini,
        onEvent: () => {},
        onDone: resolve,
      });
    });

    const captured2 = JSON.parse(fs.readFileSync(argsCapturePath, "utf-8"));
    assert.deepEqual(captured2.argv, [
      "--resume",
      "gem-sess-42",
      "--skip-trust",
      "-p",
      "Next step",
      "--output-format",
      "stream-json",
    ]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("AgyPersistentSession reuses one warm agy process across multiple turns", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "open-muse-persist-test-"));
  const mockAgy = path.join(tmpDir, "agy");

  fs.writeFileSync(
    mockAgy,
    `#!/usr/bin/env node
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let turn = 0;
process.stdout.write(JSON.stringify({ event: "init", conversation_id: "persist-conv-1", init: { cwd: process.cwd() } }) + "\\n");
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  turn += 1;
  const reply = "PID:" + process.pid + " TURN:" + turn + " ARGS:" + process.argv.slice(2).join(" ") + " Q:" + msg.message.content;
  process.stdout.write(JSON.stringify({ event: "step_update", step_update: { step_index: turn, state: "ACTIVE", step_type: "agent_response", text_delta: reply } }) + "\\n");
  process.stdout.write(JSON.stringify({ event: "result", result: { conversation_id: "persist-conv-1", status: "SUCCESS", response: reply } }) + "\\n");
});
`,
    { mode: 0o755 }
  );

  const session = new AgyPersistentSession();
  try {
    session.warm({
      projectRoot: tmpDir,
      model: "gemini-4-hydrogen-low",
      geminiBin: mockAgy,
    });

    const runOne = (prompt, sid = null) =>
      new Promise((resolve) => {
        let text = "";
        session.sendTurn({
          prompt,
          projectRoot: tmpDir,
          model: "gemini-4-hydrogen-low",
          sessionId: sid,
          geminiBin: mockAgy,
          onEvent: (e) => {
            if (e.type === "text") text += e.content;
          },
          onDone: (res) => resolve({ ...res, text }),
        });
      });

    const t1 = await runOne("hello", null);
    assert.equal(t1.exitCode, 0);
    assert.equal(t1.sessionId, "persist-conv-1");
    assert.match(t1.text, /TURN:1/);
    assert.match(t1.text, /--model gemini-4-hydrogen-low/);
    assert.match(t1.text, /--input-format stream-json/);
    assert.doesNotMatch(t1.text, /\s-p\s/);

    const t2 = await runOne("second", "persist-conv-1");
    assert.equal(t2.exitCode, 0);
    assert.match(t2.text, /TURN:2/);

    const pid1 = t1.text.match(/PID:(\d+)/)[1];
    const pid2 = t2.text.match(/PID:(\d+)/)[1];
    assert.equal(pid1, pid2);
  } finally {
    session.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("LocalBridgeServer proxies GET /stream MJPEG frames with daemon token", async () => {
  const mockDaemon = http.createServer((req, res) => {
    if (req.url === "/stream" && req.headers["x-open-muse-token"] === "secret-stream-tok") {
      res.writeHead(200, { "Content-Type": "multipart/x-mixed-replace; boundary=frame" });
      res.write(
        Buffer.concat([
          Buffer.from("--frame\r\nContent-Type: image/jpeg\r\nContent-Length: 4\r\n\r\n"),
          Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
          Buffer.from("\r\n"),
        ])
      );
      setTimeout(() => res.end(), 30);
      return;
    }
    res.writeHead(401);
    res.end();
  });
  await new Promise((r) => mockDaemon.listen(0, "127.0.0.1", r));
  const daemonPort = mockDaemon.address().port;

  const bridge = new LocalBridgeServer({ port: 0 });
  const bridgePort = await bridge.start();
  try {
    bridge.setMcpControl(`http://127.0.0.1:${daemonPort}`, "secret-stream-tok");
    const streamRes = await fetch(`http://127.0.0.1:${bridgePort}/stream`);
    assert.equal(streamRes.status, 200);
    assert.match(streamRes.headers.get("content-type") || "", /multipart\/x-mixed-replace/);
    const buf = Buffer.from(await streamRes.arrayBuffer());
    assert.ok(buf.includes(Buffer.from("--frame")));
    assert.ok(buf.includes(Buffer.from([0xff, 0xd8, 0xff, 0xd9])));
  } finally {
    await bridge.close();
    await new Promise((r) => mockDaemon.close(r));
  }
});

test("CompanionServer enforces bearer token, proxies /api/stream, broadcasts SSE events, and handles approvals", async () => {
  const mockDaemon = http.createServer((req, res) => {
    if (req.url === "/stream" && req.headers["x-open-muse-token"] === "daemon-tok") {
      res.writeHead(200, { "Content-Type": "multipart/x-mixed-replace; boundary=frame" });
      res.write(
        Buffer.concat([
          Buffer.from("--frame\r\nContent-Type: image/jpeg\r\nContent-Length: 4\r\n\r\n"),
          Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
          Buffer.from("\r\n"),
        ])
      );
      setTimeout(() => res.end(), 40);
      return;
    }
    res.writeHead(401);
    res.end();
  });
  await new Promise((r) => mockDaemon.listen(0, "127.0.0.1", r));
  const daemonPort = mockDaemon.address().port;

  const bridge = new LocalBridgeServer({ port: 0 });
  const bridgePort = await bridge.start();
  bridge.setMcpControl(`http://127.0.0.1:${daemonPort}`, "daemon-tok");

  const token = "companion-secret-token-xyz";
  let approvedRecord = null;
  const companion = new CompanionServer({
    port: 0,
    host: "127.0.0.1",
    getToken: () => token,
    getBridgePort: () => bridgePort,
    getStatus: async () => ({
      gemini: { installed: true, authenticated: true, label: "Ready" },
      protonPass: { connected: true, vaultName: "macOS Keychain", label: "Keychain" },
    }),
    getBrowserMode: () => bridge.getBrowserMode(),
    getLatestPreview: () => ({
      screenshot: "SHOULD_NOT_BE_SENT_IN_STATUS",
      url: "https://example.com",
      title: "Example",
      headless: true,
      engine: "chrome",
      timestamp: "2026-12-30T00:00:00Z",
    }),
    getPendingApproval: () => null,
    listSessions: () => [{ id: "c1", title: "Demo" }],
    saveSessions: () => {},
    deleteSession: () => {},
    sendChat: async () => ({ started: true }),
    abortChat: () => ({ aborted: true }),
    setModel: (model) => ({ ok: true, settings: { model } }),
    respondApproval: (requestId, approved) => {
      approvedRecord = { requestId, approved };
      return { resolved: true };
    },
    callDaemon: async () => ({ ok: true, output: "OK" }),
    setTakeover: async (takeover) => ({
      ok: true,
      mode: bridge.setBrowserMode(!takeover, takeover, "chrome"),
    }),
  });
  const cPort = await companion.start();
  const baseUrl = `http://127.0.0.1:${cPort}`;

  try {
    const ping = await fetch(`${baseUrl}/api/ping`);
    assert.equal(ping.status, 200);
    const pingJson = await ping.json();
    assert.equal(pingJson.ok, true);

    const unauth = await fetch(`${baseUrl}/api/status`);
    assert.equal(unauth.status, 401);

    const statusRes = await fetch(`${baseUrl}/api/status`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(statusRes.status, 200);
    const statusJson = await statusRes.json();
    assert.equal(statusJson.previewMeta.url, "https://example.com");
    assert.equal("screenshot" in statusJson.previewMeta, false);

    // Connect SSE and assert broadcast event arrives
    const sseRes = await fetch(`${baseUrl}/api/events?token=${encodeURIComponent(token)}`);
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    companion.broadcastEvent("chat_event", { chatId: "c1", kind: "text", content: "hi" });
    let sseText = "";
    const dec = new TextDecoder();
    for (let i = 0; i < 6; i += 1) {
      const { value, done } = await reader.read();
      if (value) sseText += dec.decode(value, { stream: true });
      if (sseText.includes('"kind":"text"')) break;
      if (done) break;
    }
    assert.match(sseText, /event: chat_event/);
    assert.match(sseText, /"content":"hi"/);
    await reader.cancel();

    const streamRes = await fetch(`${baseUrl}/api/stream?token=${encodeURIComponent(token)}`);
    assert.equal(streamRes.status, 200);
    const buf = Buffer.from(await streamRes.arrayBuffer());
    assert.ok(buf.includes(Buffer.from([0xff, 0xd8, 0xff, 0xd9])));

    const approveRes = await fetch(`${baseUrl}/api/approval/respond`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ requestId: "req-1", approved: true }),
    });
    assert.equal(approveRes.status, 200);
    assert.deepEqual(approvedRecord, { requestId: "req-1", approved: true });
  } finally {
    await companion.close();
    await bridge.close();
    await new Promise((r) => mockDaemon.close(r));
  }
});
