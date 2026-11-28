import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import type { ClientMessage } from "@zed-browser-mcp/protocol";
import { startDaemon, type DaemonHandle } from "../daemon/main.js";
import { resolveUserPath } from "../utils/paths.js";
import { ThinClient } from "./client.js";

const tempDirs: string[] = [];
const daemons: DaemonHandle[] = [];
const clients: ThinClient[] = [];
const serversToClose: Array<() => Promise<void>> = [];

function makeTempDir(prefix = "zed-mcp-thin-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (clients.length > 0) {
    const c = clients.pop()!;
    await c.close().catch(() => {});
  }
  while (daemons.length > 0) {
    const d = daemons.pop()!;
    await d.shutdown().catch(() => {});
  }
  while (serversToClose.length > 0) {
    const closeFn = serversToClose.pop()!;
    await closeFn().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("resolveUserPath", () => {
  it("expands ~, preserves absolute paths, and resolves relative paths against first MCP root or cwd", () => {
    expect(resolveUserPath("~")).toBe(os.homedir());
    expect(resolveUserPath("~/shots/page.jpg")).toBe(path.join(os.homedir(), "shots", "page.jpg"));

    const abs = path.resolve("/tmp", "zed-abs", "file.pdf");
    expect(resolveUserPath(abs, ["file:///workspace/proj"], "/other")).toBe(abs);

    expect(resolveUserPath("out/shot.jpg", ["file:///workspace/proj", "file:///workspace/other"])).toBe(
      path.resolve("/workspace/proj", "out/shot.jpg"),
    );

    expect(resolveUserPath("out/shot.jpg", ["/workspace/plain"], "/other")).toBe(
      path.resolve("/workspace/plain", "out/shot.jpg"),
    );

    expect(resolveUserPath("out/shot.jpg", [], "/fallback/cwd")).toBe(
      path.resolve("/fallback/cwd", "out/shot.jpg"),
    );
  });
});

describe("ThinClient isolation", () => {
  it("does not import playwright-core, relay/*, or commands/engine in src/index.ts or src/thin/*", () => {
    const filesToCheck = [
      path.resolve(import.meta.dirname, "../index.ts"),
      path.resolve(import.meta.dirname, "./main.ts"),
      path.resolve(import.meta.dirname, "./client.ts"),
      path.resolve(import.meta.dirname, "./files.ts"),
      path.resolve(import.meta.dirname, "../utils/paths.ts"),
    ];

    for (const filePath of filesToCheck) {
      const content = fs.readFileSync(filePath, "utf8");
      expect(content).not.toMatch(/playwright-core/);
      expect(content).not.toMatch(/['"].*\/relay\//);
      expect(content).not.toMatch(/['"].*commands\/engine/);
    }
  });
});

describe("ThinClient daemon lifecycle & forwarding", () => {
  it("starts daemon on demand with daemon.starting.json lock and forwards tools/list and tools/call", async () => {
    const homeDir = makeTempDir();
    const spawnSpy = vi.fn(async () => {
      const d = await startDaemon({
        homeDir,
        port: 0,
        idleMs: 60_000,
        stderr: false,
        exitOnShutdown: false,
      });
      daemons.push(d);
    });

    const extId = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const client1 = new ThinClient({
      homeDir,
      port: 0,
      capabilities: ["cdp"],
      extensionIds: [extId],
      roots: [`file://${homeDir}`],
      spawnDaemon: spawnSpy,
    });
    const client2 = new ThinClient({
      homeDir,
      port: 0,
      capabilities: [],
      roots: [`file://${homeDir}`],
      spawnDaemon: spawnSpy,
    });
    clients.push(client1, client2);

    // Concurrent calls should coordinate via daemon.starting.json and spawn only once
    const [tools1, tools2] = await Promise.all([client1.listTools(), client2.listTools()]);
    expect(spawnSpy).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(path.join(homeDir, "daemon.starting.json"))).toBe(false);

    expect(tools1).toHaveLength(1);
    expect(tools1[0]?.name).toBe("browser");
    expect(tools1[0]?.description).toContain("cdp <Domain.method>");
    expect(tools2[0]?.name).toBe("browser");
    expect(tools2[0]?.description).not.toContain("cdp <Domain.method>");

    const helpResult = await client1.callTool("browser", { commands: "help" });
    expect(helpResult.isError).toBe(false);
    expect(helpResult.content[0]).toMatchObject({
      type: "text",
      text: expect.stringContaining("✓ help"),
    });

    const badResult = await client1.callTool("browser", { commands: "notacommand" });
    expect(badResult.isError).toBe(true);
  });

  it("replaces an older-version daemon via POST /shutdown and spawns the current version", async () => {
    const homeDir = makeTempDir();
    const oldDaemon = await startDaemon({
      homeDir,
      port: 0,
      version: "0.0.1",
      idleMs: 60_000,
      stderr: false,
      exitOnShutdown: false,
    });
    daemons.push(oldDaemon);

    const spawnSpy = vi.fn(async () => {
      const d = await startDaemon({
        homeDir,
        port: 0,
        version: "0.2.0",
        idleMs: 60_000,
        stderr: false,
        exitOnShutdown: false,
      });
      daemons.push(d);
    });

    const client = new ThinClient({
      homeDir,
      port: 0,
      version: "0.2.0",
      spawnDaemon: spawnSpy,
    });
    clients.push(client);

    const tools = await client.listTools();
    expect(spawnSpy).toHaveBeenCalledTimes(1);
    expect(tools[0]?.name).toBe("browser");

    const state = JSON.parse(fs.readFileSync(path.join(homeDir, "daemon.json"), "utf8")) as {
      version: string;
      port: number;
    };
    expect(state.version).toBe("0.2.0");
    expect(state.port).not.toBe(oldDaemon.port);
  });

  it("handles readFile and writeFile RPCs against MCP roots", async () => {
    const homeDir = makeTempDir();
    const workspaceRoot = makeTempDir("zed-mcp-root-");
    fs.writeFileSync(path.join(workspaceRoot, "sample.txt"), "hello-from-root", "utf8");

    const token = "test-file-rpc-token-1234567890";
    const wss = new WebSocketServer({ noServer: true });
    const httpServer = http.createServer((req, res) => {
      if (req.url === "/status") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            product: "zed-browser-mcp",
            protocolVersion: 1,
            version: "0.1.0",
            port,
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    httpServer.on("upgrade", (req, socket, head) => {
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit("connection", ws, req);
      });
    });

    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const port = (httpServer.address() as { port: number }).port;
    serversToClose.push(
      () =>
        new Promise<void>((resolve) => {
          wss.close(() => httpServer.close(() => resolve()));
        }),
    );

    fs.writeFileSync(
      path.join(homeDir, "daemon.json"),
      JSON.stringify({ port, pid: process.pid, version: "0.1.0", token }),
      { mode: 0o600 },
    );

    const received: ClientMessage[] = [];
    wss.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as ClientMessage;
        received.push(msg);
        if (msg.type === "hello") {
          ws.send(JSON.stringify({ type: "readFile", id: "rf-1", path: "sample.txt" }));
          ws.send(JSON.stringify({ type: "readFile", id: "rf-missing", path: "missing.txt" }));
          ws.send(
            JSON.stringify({
              type: "writeFile",
              id: "wf-1",
              path: "nested/output.bin",
              dataBase64: Buffer.from("binary-data").toString("base64"),
            }),
          );
        } else if (msg.type === "tools/list") {
          ws.send(JSON.stringify({ type: "tools/list", id: msg.id, tools: [{ name: "browser" }] }));
        }
      });
    });

    const client = new ThinClient({
      homeDir,
      port: 0,
      version: "0.1.0",
      roots: [`file://${workspaceRoot}`],
    });
    clients.push(client);

    await client.listTools();
    await vi.waitFor(() => {
      const results = received.filter((m) => m.type === "fileResult");
      expect(results).toHaveLength(3);
    });

    const rf1 = received.find((m) => m.type === "fileResult" && m.id === "rf-1");
    expect(rf1).toMatchObject({
      type: "fileResult",
      id: "rf-1",
      ok: true,
      dataBase64: Buffer.from("hello-from-root").toString("base64"),
      resolvedPath: path.join(workspaceRoot, "sample.txt"),
    });

    const rfMissing = received.find((m) => m.type === "fileResult" && m.id === "rf-missing");
    expect(rfMissing).toMatchObject({
      type: "fileResult",
      id: "rf-missing",
      ok: false,
      error: expect.stringMatching(/ENOENT/i),
    });

    const wf1 = received.find((m) => m.type === "fileResult" && m.id === "wf-1");
    const expectedOut = path.join(workspaceRoot, "nested", "output.bin");
    expect(wf1).toMatchObject({
      type: "fileResult",
      id: "wf-1",
      ok: true,
      resolvedPath: expectedOut,
    });
    expect(fs.readFileSync(expectedOut, "utf8")).toBe("binary-data");
  });

  it("handles post-open socket error events without crashing ThinClient and reconnects on next call", async () => {
    const homeDir = makeTempDir();
    const daemon = await startDaemon({
      homeDir,
      port: 0,
      idleMs: 60_000,
      stderr: false,
      exitOnShutdown: false,
    });
    daemons.push(daemon);

    const client = new ThinClient({
      homeDir,
      port: 0,
    });
    clients.push(client);

    const toolsBefore = await client.listTools();
    expect(toolsBefore[0]?.name).toBe("browser");

    const activeWs = (client as unknown as { ws: WebSocket | null }).ws;
    expect(activeWs).not.toBeNull();
    activeWs!.emit("error", new Error("ECONNRESET"));
    activeWs!.emit("error", new Error("EPIPE"));

    expect((client as unknown as { ws: WebSocket | null }).ws).toBeNull();

    const helpAfter = await client.callTool("browser", { commands: "help" });
    expect(helpAfter.isError).toBe(false);
    expect(helpAfter.content[0]).toMatchObject({
      type: "text",
      text: expect.stringContaining("✓ help"),
    });
  });
});
