import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  RELAY_PORTS,
  RELAY_PRODUCT,
  RELAY_PROTOCOL_VERSION,
  type DaemonToClientMessage,
} from "@zed-browser-mcp/protocol";
import { DEFAULT_LOG_MAX_BYTES, RotatingFileLogger, startDaemon, type DaemonHandle } from "./main.js";
import { VERSION } from "../version.js";

const tempDirs: string[] = [];
const runningDaemons: DaemonHandle[] = [];
const openSockets: WebSocket[] = [];

function makeTempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zed-mcp-daemon-test-"));
  tempDirs.push(dir);
  return dir;
}

async function allocateFreePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Failed to allocate ephemeral port")));
        return;
      }
      const { port } = addr;
      srv.close((err) => {
        if (err) {
          reject(err);
        } else {
          resolve(port);
        }
      });
    });
  });
}

function connectClientWs(port: number, token: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/client?token=${encodeURIComponent(token)}`);
    openSockets.push(ws);
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
}

function waitForClientMessage(
  ws: WebSocket,
  predicate: (msg: DaemonToClientMessage) => boolean,
): Promise<DaemonToClientMessage> {
  return new Promise((resolve, reject) => {
    const onMessage = (raw: WebSocket.RawData) => {
      const parsed = JSON.parse(raw.toString()) as DaemonToClientMessage;
      if (predicate(parsed)) {
        cleanup();
        resolve(parsed);
      }
    };
    const onClose = () => {
      cleanup();
      reject(new Error("WebSocket closed before expected message"));
    };
    const cleanup = () => {
      ws.off("message", onMessage);
      ws.off("close", onClose);
    };
    ws.on("message", onMessage);
    ws.once("close", onClose);
  });
}

afterEach(async () => {
  while (openSockets.length > 0) {
    const ws = openSockets.pop()!;
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      ws.terminate();
    }
  }
  while (runningDaemons.length > 0) {
    const daemon = runningDaemons.pop()!;
    await daemon.shutdown().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Daemon lifecycle", () => {
  it("creates homeDir (0700), daemon.json (0600), and identity.json (0600) on ephemeral port", async () => {
    const homeDir = path.join(makeTempHome(), "nested-home");
    const daemon = await startDaemon({
      homeDir,
      port: 0,
      idleMs: 60_000,
      stderr: false,
      exitOnShutdown: false,
    });
    runningDaemons.push(daemon);

    expect(daemon.port).toBeGreaterThan(0);
    expect(RELAY_PORTS as readonly number[]).not.toContain(daemon.port);

    const homeStat = fs.statSync(homeDir);
    expect(homeStat.mode & 0o777).toBe(0o700);

    const daemonJsonFile = path.join(homeDir, "daemon.json");
    const identityJsonFile = path.join(homeDir, "identity.json");
    expect(fs.existsSync(daemonJsonFile)).toBe(true);
    expect(fs.existsSync(identityJsonFile)).toBe(true);

    expect(fs.statSync(daemonJsonFile).mode & 0o777).toBe(0o600);
    expect(fs.statSync(identityJsonFile).mode & 0o777).toBe(0o600);

    const state = JSON.parse(fs.readFileSync(daemonJsonFile, "utf8")) as {
      port: number;
      pid: number;
      version: string;
      token: string;
    };
    expect(state.port).toBe(daemon.port);
    expect(state.pid).toBe(process.pid);
    expect(state.version).toBe(VERSION);
    expect(typeof state.token).toBe("string");
    expect(state.token.length).toBeGreaterThanOrEqual(32);

    const res = await fetch(`http://127.0.0.1:${daemon.port}/status`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({
      ok: true,
      product: RELAY_PRODUCT,
      protocolVersion: RELAY_PROTOCOL_VERSION,
      version: VERSION,
      port: daemon.port,
    });
  });

  it("writes daemon-<port>.json (0600) when an explicit port is requested and rejects reserved ports", async () => {
    const homeDir = makeTempHome();
    await expect(
      startDaemon({
        homeDir,
        port: 9009,
        idleMs: 60_000,
        stderr: false,
        exitOnShutdown: false,
      }),
    ).rejects.toThrow(/port/i);

    const explicitPort = await allocateFreePort();
    const daemon = await startDaemon({
      homeDir,
      port: explicitPort,
      idleMs: 60_000,
      stderr: false,
      exitOnShutdown: false,
    });
    runningDaemons.push(daemon);

    expect(daemon.port).toBe(explicitPort);
    const portFile = path.join(homeDir, `daemon-${explicitPort}.json`);
    expect(fs.existsSync(portFile)).toBe(true);
    expect(fs.statSync(portFile).mode & 0o777).toBe(0o600);
  });

  it("rotates daemon.log at 1 MB default limit", () => {
    expect(DEFAULT_LOG_MAX_BYTES).toBe(1024 * 1024);

    const homeDir = makeTempHome();
    const logPath = path.join(homeDir, "daemon.log");
    const logger = new RotatingFileLogger(logPath, { maxBytes: 1024 });

    const chunk = "x".repeat(600);
    logger.log(chunk);
    expect(fs.existsSync(logPath)).toBe(true);
    expect(fs.statSync(logPath).mode & 0o777).toBe(0o600);
    expect(fs.existsSync(`${logPath}.1`)).toBe(false);

    logger.log(chunk);
    expect(fs.existsSync(`${logPath}.1`)).toBe(true);
    expect(fs.statSync(logPath).size).toBeLessThan(1024);
    expect(fs.readFileSync(`${logPath}.1`, "utf8")).toContain(chunk);
    expect(fs.readFileSync(logPath, "utf8")).toContain(chunk);

    logger.close();
  });

  it("shuts down after idle timeout when no /client sessions are connected", async () => {
    const homeDir = makeTempHome();
    const daemon = await startDaemon({
      homeDir,
      port: 0,
      idleMs: 120,
      stderr: false,
      exitOnShutdown: false,
    });
    runningDaemons.push(daemon);

    const ws = await connectClientWs(daemon.port, daemon.token);
    ws.send(
      JSON.stringify({
        type: "hello",
        sessionId: "sess-idle-test",
        capabilities: [],
      }),
    );

    // Stay connected longer than idleMs to verify active session prevents idle shutdown
    await new Promise((r) => setTimeout(r, 200));
    const statusWhileActive = await fetch(`http://127.0.0.1:${daemon.port}/status`);
    expect(statusWhileActive.status).toBe(200);

    // Disconnect client and wait for idle shutdown
    ws.close();
    await daemon.waitForClosed();

    expect(fs.existsSync(path.join(homeDir, "daemon.json"))).toBe(false);
    await expect(fetch(`http://127.0.0.1:${daemon.port}/status`)).rejects.toThrow();
  });

  it("handles POST /shutdown for version replacement and serves /client tools/list & tools/call", async () => {
    const homeDir = makeTempHome();
    const oldDaemon = await startDaemon({
      homeDir,
      port: 0,
      version: "0.0.1",
      idleMs: 60_000,
      stderr: false,
      exitOnShutdown: false,
    });
    runningDaemons.push(oldDaemon);

    const ws = await connectClientWs(oldDaemon.port, oldDaemon.token);
    ws.send(
      JSON.stringify({
        type: "hello",
        sessionId: "sess-1",
        capabilities: ["cdp"],
      }),
    );

    const listPromise = waitForClientMessage(ws, (m) => m.type === "tools/list" && m.id === "req-1");
    ws.send(JSON.stringify({ type: "tools/list", id: "req-1" }));
    const listResp = await listPromise;
    expect(listResp.type).toBe("tools/list");
    if (listResp.type === "tools/list") {
      expect(listResp.tools).toHaveLength(1);
      const tool = listResp.tools[0] as { name: string; description: string };
      expect(tool.name).toBe("browser");
      expect(tool.description).toContain("cdp <Domain.method>");
    }

    const callPromise = waitForClientMessage(ws, (m) => m.type === "toolResult" && m.id === "req-2");
    ws.send(
      JSON.stringify({
        type: "tools/call",
        id: "req-2",
        name: "browser",
        arguments: { commands: "help" },
      }),
    );
    const callResp = await callPromise;
    expect(callResp.type).toBe("toolResult");
    if (callResp.type === "toolResult") {
      expect(callResp.isError).toBe(false);
      const result = callResp.result as { content: Array<{ type: string; text?: string }> };
      expect(result.content[0]?.text).toContain("✓ help");
      expect(result.content[0]?.text).toContain("goto <url>");
    }

    const shutdownRes = await fetch(`http://127.0.0.1:${oldDaemon.port}/shutdown`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${oldDaemon.token}`,
      },
    });
    expect(shutdownRes.status).toBe(200);
    await oldDaemon.waitForClosed();

    expect(fs.existsSync(path.join(homeDir, "daemon.json"))).toBe(false);

    const newDaemon = await startDaemon({
      homeDir,
      port: 0,
      version: "0.1.0",
      idleMs: 60_000,
      stderr: false,
      exitOnShutdown: false,
    });
    runningDaemons.push(newDaemon);
    const statusRes = await fetch(`http://127.0.0.1:${newDaemon.port}/status`);
    const body = (await statusRes.json()) as { version: string };
    expect(body.version).toBe("0.1.0");
  });

  it("handles emitted socket error events on /client without crashing the daemon", async () => {
    const homeDir = makeTempHome();
    const serverClientSockets: WebSocket[] = [];
    const daemon = await startDaemon({
      homeDir,
      port: 0,
      idleMs: 60_000,
      stderr: false,
      exitOnShutdown: false,
      onClientSocket: (ws) => {
        serverClientSockets.push(ws);
      },
    });
    runningDaemons.push(daemon);

    const ws1 = await connectClientWs(daemon.port, daemon.token);
    ws1.send(JSON.stringify({ type: "hello", sessionId: "sess-err-1", capabilities: [] }));

    await new Promise<void>((resolve) => {
      const poll = () => (serverClientSockets.length >= 1 ? resolve() : setTimeout(poll, 10));
      poll();
    });

    const serverWs = serverClientSockets[0]!;
    serverWs.emit("error", new Error("ECONNRESET"));
    serverWs.emit("error", new Error("EPIPE"));

    const statusRes = await fetch(`http://127.0.0.1:${daemon.port}/status`);
    expect(statusRes.status).toBe(200);

    const logText = fs.readFileSync(path.join(homeDir, "daemon.log"), "utf8");
    expect(logText).toContain("Client WebSocket error");
    expect(logText).toContain("ECONNRESET");

    const ws2 = await connectClientWs(daemon.port, daemon.token);
    ws2.send(JSON.stringify({ type: "hello", sessionId: "sess-err-2", capabilities: [] }));
    const listPromise = waitForClientMessage(ws2, (m) => m.type === "tools/list" && m.id === "after-err");
    ws2.send(JSON.stringify({ type: "tools/list", id: "after-err" }));
    const listResp = await listPromise;
    expect(listResp.type).toBe("tools/list");
  });
});
