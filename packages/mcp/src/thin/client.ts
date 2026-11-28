import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import WebSocket from "ws";
import {
  RELAY_PRODUCT,
  RELAY_PROTOCOL_VERSION,
  isValidRelayPort,
  type ClientMessage,
  type DaemonToClientMessage,
} from "@zed-browser-mcp/protocol";
import type { Capability } from "../contracts.js";
import {
  daemonJsonPath,
  daemonStartingPath,
  ensureHomeDir,
  getHomeDir,
  parseExtensionIdsEnv,
} from "../utils/paths.js";
import { VERSION } from "../version.js";
import { formatFileError, readUserFile, writeUserFile } from "./files.js";

const DEFAULT_STARTUP_TIMEOUT_MS = 10_000;
const STARTING_LOCK_STALE_MS = 15_000;
const SHUTDOWN_WAIT_TIMEOUT_MS = 5_000;
const STATUS_TIMEOUT_MS = 1_500;
const REQUEST_TIMEOUT_MS = 120_000;

interface DaemonStateInfo {
  port: number;
  pid: number;
  version: string;
  token: string;
}

interface StartingLockInfo {
  pid: number;
  startedAt: number;
}

interface StatusPayload {
  ok?: boolean;
  product?: string;
  protocolVersion?: number;
  version?: string;
  port?: number;
}

export interface ThinClientOptions {
  homeDir?: string;
  port?: number;
  version?: string;
  capabilities?: readonly Capability[];
  extensionIds?: readonly string[];
  roots?: readonly string[];
  cwd?: string;
  sessionId?: string;
  startupTimeoutMs?: number;
  spawnDaemon?: (opts: { homeDir: string; port?: number }) => Promise<void> | void;
}

interface PendingRpc<T> {
  resolve: (value: T) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | undefined)?.code === "EPERM";
  }
}

function readDaemonState(statePath: string): DaemonStateInfo | undefined {
  try {
    const raw = fs.readFileSync(statePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<DaemonStateInfo>;
    if (
      typeof parsed.port === "number" &&
      Number.isInteger(parsed.port) &&
      parsed.port > 0 &&
      typeof parsed.pid === "number" &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0 &&
      typeof parsed.version === "string" &&
      parsed.version.length > 0 &&
      typeof parsed.token === "string" &&
      parsed.token.length > 0
    ) {
      return parsed as DaemonStateInfo;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function removeStateIfMatches(statePath: string, target: DaemonStateInfo): void {
  const current = readDaemonState(statePath);
  if (current && current.pid === target.pid && current.token === target.token) {
    try {
      fs.unlinkSync(statePath);
    } catch {
      // Ignore unlink errors.
    }
  }
}

async function fetchStatus(port: number): Promise<StatusPayload | undefined> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/status`, {
      signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
    });
    if (!res.ok) {
      return undefined;
    }
    const body = (await res.json()) as StatusPayload;
    if (
      body.ok !== true ||
      body.product !== RELAY_PRODUCT ||
      body.protocolVersion !== RELAY_PROTOCOL_VERSION ||
      body.port !== port
    ) {
      return undefined;
    }
    return body;
  } catch {
    return undefined;
  }
}

async function requestDaemonShutdown(port: number, token: string): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/shutdown`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
      },
      signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
    });
    return res.ok;
  } catch {
    return false;
  }
}

function resolveDefaultDaemonEntry(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "daemon.js"),
    path.resolve(here, "../../dist/daemon.js"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    `Cannot locate built daemon entrypoint (tried: ${candidates.join(", ")}). Run build first.`,
  );
}

function defaultSpawnDaemon(opts: { homeDir: string; port?: number }): void {
  const daemonEntry = resolveDefaultDaemonEntry();
  const args = opts.port !== undefined ? ["--port", String(opts.port)] : [];
  const child = spawn(process.execPath, [daemonEntry, ...args], {
    env: {
      ...process.env,
      ZED_BROWSER_MCP_HOME: opts.homeDir,
    },
    detached: true,
    stdio: "ignore",
  });
  child.unref();
}

export class ThinClient {
  readonly homeDir: string;
  readonly port?: number;
  readonly version: string;
  readonly capabilities: readonly Capability[];
  readonly extensionIds: readonly string[];
  readonly cwd: string;
  readonly sessionId: string;
  readonly startupTimeoutMs: number;
  private readonly spawnDaemonFn: (opts: { homeDir: string; port?: number }) => Promise<void> | void;

  private roots: string[];
  private ws: WebSocket | null = null;
  private connectPromise: Promise<WebSocket> | null = null;
  private closed = false;

  private readonly pendingToolLists = new Map<string, PendingRpc<Tool[]>>();
  private readonly pendingToolCalls = new Map<string, PendingRpc<CallToolResult>>();

  constructor(options: ThinClientOptions = {}) {
    if (options.port !== undefined && options.port !== 0 && !isValidRelayPort(options.port)) {
      throw new Error(
        `Invalid relay port ${options.port}. Must be 0 or an integer in 1024..65535 excluding 9009..9012.`,
      );
    }

    this.homeDir = options.homeDir ? path.resolve(options.homeDir) : getHomeDir();
    this.port = options.port;
    this.version = options.version ?? VERSION;
    this.capabilities = [...(options.capabilities ?? [])];
    const envExtIds = parseExtensionIdsEnv();
    const combinedExtIds = new Set<string>([...envExtIds, ...(options.extensionIds ?? [])]);
    this.extensionIds = [...combinedExtIds];
    this.roots = [...(options.roots ?? [])];
    this.cwd = options.cwd ?? process.cwd();
    this.sessionId = options.sessionId ?? randomUUID();
    this.startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    this.spawnDaemonFn = options.spawnDaemon ?? defaultSpawnDaemon;
  }

  setRoots(roots: readonly string[]): void {
    this.roots = [...roots];
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.sendHello(this.ws);
    }
  }

  private getStatePath(): string {
    return daemonJsonPath(this.homeDir, this.port !== undefined && this.port > 0 ? this.port : undefined);
  }

  private getStartingPath(): string {
    return daemonStartingPath(
      this.homeDir,
      this.port !== undefined && this.port > 0 ? this.port : undefined,
    );
  }

  private sendClientMessage(ws: WebSocket, msg: ClientMessage): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  }

  private sendHello(ws: WebSocket): void {
    this.sendClientMessage(ws, {
      type: "hello",
      sessionId: this.sessionId,
      roots: [...this.roots],
      extensionIds: [...this.extensionIds],
      capabilities: [...this.capabilities],
    });
  }

  private async tryValidateRunningDaemon(): Promise<
    | { kind: "ready"; state: DaemonStateInfo }
    | { kind: "version_mismatch"; state: DaemonStateInfo }
    | { kind: "missing" }
  > {
    const statePath = this.getStatePath();
    const state = readDaemonState(statePath);
    if (!state) {
      return { kind: "missing" };
    }
    if (!isPidAlive(state.pid)) {
      removeStateIfMatches(statePath, state);
      return { kind: "missing" };
    }
    const status = await fetchStatus(state.port);
    if (!status) {
      return { kind: "missing" };
    }
    if (state.version !== this.version || status.version !== this.version) {
      return { kind: "version_mismatch", state };
    }
    return { kind: "ready", state };
  }

  private async acquireStartingLock(deadline: number): Promise<(() => void) | "other_finished"> {
    const startingPath = this.getStartingPath();

    while (Date.now() < deadline) {
      ensureHomeDir(this.homeDir);
      try {
        const fd = fs.openSync(
          startingPath,
          fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
          0o600,
        );
        try {
          const lockData: StartingLockInfo = {
            pid: process.pid,
            startedAt: Date.now(),
          };
          fs.writeFileSync(fd, JSON.stringify(lockData), "utf8");
        } finally {
          fs.closeSync(fd);
        }

        return () => {
          try {
            const raw = fs.readFileSync(startingPath, "utf8");
            const parsed = JSON.parse(raw) as Partial<StartingLockInfo>;
            if (parsed.pid === process.pid) {
              fs.unlinkSync(startingPath);
            }
          } catch {
            // Ignore cleanup errors.
          }
        };
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code !== "EEXIST") {
          throw err;
        }

        let stale = false;
        try {
          const raw = fs.readFileSync(startingPath, "utf8");
          const parsed = JSON.parse(raw) as Partial<StartingLockInfo>;
          const lockPid = typeof parsed.pid === "number" ? parsed.pid : -1;
          const startedAt = typeof parsed.startedAt === "number" ? parsed.startedAt : 0;
          if (!isPidAlive(lockPid) || Date.now() - startedAt > STARTING_LOCK_STALE_MS) {
            stale = true;
          }
        } catch {
          stale = true;
        }

        if (stale) {
          try {
            fs.unlinkSync(startingPath);
          } catch {
            // Ignore race on stale lock removal.
          }
          continue;
        }

        await sleep(50);
        if (!fs.existsSync(startingPath)) {
          return "other_finished";
        }
      }
    }

    throw new Error(`Timed out waiting for daemon startup lock at ${startingPath}`);
  }

  private async waitForOldDaemonStop(state: DaemonStateInfo): Promise<void> {
    const statePath = this.getStatePath();
    const deadline = Date.now() + SHUTDOWN_WAIT_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const status = await fetchStatus(state.port);
      const pidGone = state.pid === process.pid ? true : !isPidAlive(state.pid);
      if (!status && pidGone) {
        removeStateIfMatches(statePath, state);
        return;
      }
      await sleep(50);
    }
    removeStateIfMatches(statePath, state);
  }

  private async waitForDaemonReady(deadline: number): Promise<DaemonStateInfo> {
    const statePath = this.getStatePath();
    while (Date.now() < deadline) {
      const state = readDaemonState(statePath);
      if (state && state.version === this.version && isPidAlive(state.pid)) {
        const status = await fetchStatus(state.port);
        if (status && status.version === this.version) {
          return state;
        }
      }
      await sleep(50);
    }
    throw new Error(`Timed out waiting for Zed Browser MCP daemon to start in ${this.homeDir}`);
  }

  private async discoverOrStartDaemon(): Promise<DaemonStateInfo> {
    ensureHomeDir(this.homeDir);
    const deadline = Date.now() + this.startupTimeoutMs;

    while (Date.now() < deadline) {
      const check = await this.tryValidateRunningDaemon();
      if (check.kind === "ready") {
        return check.state;
      }

      const lockResult = await this.acquireStartingLock(deadline);
      if (lockResult === "other_finished") {
        continue;
      }

      try {
        const recheck = await this.tryValidateRunningDaemon();
        if (recheck.kind === "ready") {
          return recheck.state;
        }

        if (recheck.kind === "version_mismatch") {
          await requestDaemonShutdown(recheck.state.port, recheck.state.token);
          await this.waitForOldDaemonStop(recheck.state);
        }

        await this.spawnDaemonFn({ homeDir: this.homeDir, port: this.port });
        return await this.waitForDaemonReady(deadline);
      } finally {
        lockResult();
      }
    }

    throw new Error(`Timed out connecting to Zed Browser MCP daemon in ${this.homeDir}`);
  }

  private async openClientWebSocket(state: DaemonStateInfo): Promise<WebSocket> {
    const wsUrl = `ws://127.0.0.1:${state.port}/client?token=${encodeURIComponent(state.token)}`;
    return await new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      let settled = false;

      const fail = (err: Error) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      };

      ws.once("unexpected-response", (_req, res) => {
        res.resume();
        const err = new Error(`Daemon rejected /client WebSocket with HTTP ${res.statusCode ?? 0}`);
        (err as Error & { statusCode?: number }).statusCode = res.statusCode;
        fail(err);
      });

      const onHandshakeError = (err: Error) => {
        fail(err);
      };

      ws.once("error", onHandshakeError);

      ws.once("open", () => {
        if (!settled) {
          settled = true;
          ws.off("error", onHandshakeError);
          this.attachSocketHandlers(ws);
          this.sendHello(ws);
          resolve(ws);
        }
      });
    });
  }

  private attachSocketHandlers(ws: WebSocket): void {
    ws.on("message", (raw) => {
      let parsed: DaemonToClientMessage;
      try {
        parsed = JSON.parse(raw.toString()) as DaemonToClientMessage;
      } catch {
        return;
      }
      if (!parsed || typeof parsed !== "object") {
        return;
      }

      if (parsed.type === "tools/list") {
        const pending = this.pendingToolLists.get(parsed.id);
        if (pending) {
          this.pendingToolLists.delete(parsed.id);
          clearTimeout(pending.timer);
          if (parsed.error) {
            pending.reject(new Error(parsed.error));
          } else {
            pending.resolve(parsed.tools as Tool[]);
          }
        }
        return;
      }

      if (parsed.type === "toolResult") {
        const pending = this.pendingToolCalls.get(parsed.id);
        if (pending) {
          this.pendingToolCalls.delete(parsed.id);
          clearTimeout(pending.timer);
          if (parsed.result) {
            pending.resolve(parsed.result as CallToolResult);
          } else {
            pending.resolve({
              content: [{ type: "text", text: parsed.error ?? "Tool execution failed." }],
              isError: parsed.isError ?? true,
            });
          }
        }
        return;
      }

      if (parsed.type === "readFile") {
        void readUserFile(parsed.path, this.roots, this.cwd)
          .then(({ data, resolvedPath }) => {
            this.sendClientMessage(ws, {
              type: "fileResult",
              id: parsed.id,
              ok: true,
              dataBase64: data.toString("base64"),
              resolvedPath,
            });
          })
          .catch((err) => {
            this.sendClientMessage(ws, {
              type: "fileResult",
              id: parsed.id,
              ok: false,
              error: formatFileError(err),
            });
          });
        return;
      }

      if (parsed.type === "writeFile") {
        const data = Buffer.from(parsed.dataBase64, "base64");
        void writeUserFile(parsed.path, data, this.roots, this.cwd)
          .then(({ resolvedPath }) => {
            this.sendClientMessage(ws, {
              type: "fileResult",
              id: parsed.id,
              ok: true,
              resolvedPath,
            });
          })
          .catch((err) => {
            this.sendClientMessage(ws, {
              type: "fileResult",
              id: parsed.id,
              ok: false,
              error: formatFileError(err),
            });
          });
        return;
      }

      if (parsed.type === "error" && parsed.id) {
        const listPending = this.pendingToolLists.get(parsed.id);
        if (listPending) {
          this.pendingToolLists.delete(parsed.id);
          clearTimeout(listPending.timer);
          listPending.reject(new Error(parsed.message));
        }
        const callPending = this.pendingToolCalls.get(parsed.id);
        if (callPending) {
          this.pendingToolCalls.delete(parsed.id);
          clearTimeout(callPending.timer);
          callPending.reject(new Error(parsed.message));
        }
      }
    });

    ws.on("error", (err) => {
      const msg = err instanceof Error ? err.message : String(err);
      if (this.ws === ws) {
        this.ws = null;
      }
      this.rejectAllPending(`Connection to Zed Browser MCP daemon error: ${msg}`);
      try {
        ws.terminate();
      } catch {
        // Ignore terminate errors.
      }
    });

    ws.once("close", () => {
      if (this.ws === ws) {
        this.ws = null;
      }
      this.rejectAllPending("Connection to Zed Browser MCP daemon closed.");
    });
  }

  private rejectAllPending(reason: string): void {
    for (const [id, pending] of this.pendingToolLists) {
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
      this.pendingToolLists.delete(id);
    }
    for (const [id, pending] of this.pendingToolCalls) {
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
      this.pendingToolCalls.delete(id);
    }
  }

  private async ensureConnected(): Promise<WebSocket> {
    if (this.closed) {
      throw new Error("ThinClient is closed.");
    }
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      return this.ws;
    }
    if (this.connectPromise) {
      return await this.connectPromise;
    }

    const promise = (async () => {
      let lastError: unknown;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const state = await this.discoverOrStartDaemon();
        try {
          const ws = await this.openClientWebSocket(state);
          this.ws = ws;
          return ws;
        } catch (err) {
          lastError = err;
          const statusCode = (err as { statusCode?: number }).statusCode;
          if (statusCode === 401 || attempt === 0) {
            removeStateIfMatches(this.getStatePath(), state);
            continue;
          }
          throw err;
        }
      }
      throw lastError instanceof Error ? lastError : new Error("Failed to connect to daemon");
    })().finally(() => {
      if (this.connectPromise === promise) {
        this.connectPromise = null;
      }
    });

    this.connectPromise = promise;
    return await promise;
  }

  async listTools(): Promise<Tool[]> {
    const ws = await this.ensureConnected();
    const id = randomUUID();
    return await new Promise<Tool[]>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingToolLists.delete(id);
        reject(new Error("Timed out waiting for tools/list from daemon."));
      }, REQUEST_TIMEOUT_MS);
      this.pendingToolLists.set(id, { resolve, reject, timer });
      this.sendClientMessage(ws, { type: "tools/list", id });
    });
  }

  async callTool(
    name: string,
    args?: Record<string, unknown>,
  ): Promise<CallToolResult> {
    const ws = await this.ensureConnected();
    const id = randomUUID();
    return await new Promise<CallToolResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingToolCalls.delete(id);
        reject(new Error(`Timed out waiting for tool "${name}" result from daemon.`));
      }, REQUEST_TIMEOUT_MS);
      this.pendingToolCalls.set(id, { resolve, reject, timer });
      this.sendClientMessage(ws, {
        type: "tools/call",
        id,
        name,
        arguments: args,
      });
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    this.rejectAllPending("ThinClient closed.");
    const ws = this.ws;
    this.ws = null;
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      await new Promise<void>((resolve) => {
        ws.once("close", () => resolve());
        ws.close();
      });
    }
  }
}
