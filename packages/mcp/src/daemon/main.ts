import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { WebSocket } from "ws";
import {
  RELAY_PORTS,
  isValidRelayPort,
  type DaemonToClientMessage,
  type FileResultMessage,
} from "@zed-browser-mcp/protocol";
import { CommandEngine } from "../commands/engine.js";
import type { Capability, SessionIO } from "../contracts.js";
import { RelayBackend } from "../relay/backend.js";
import { AllowedExtensionIds } from "../relay/extension-ids.js";
import { isClientMessage, safeJsonParse, sendJson } from "../relay/messages.js";
import { RelayServer } from "../relay/server.js";
import { browserTool } from "../tools/browser.js";
import { daemonJsonPath, daemonLogPath, ensureHomeDir, getHomeDir } from "../utils/paths.js";
import { VERSION } from "../version.js";
import { loadOrCreateIdentity } from "./identity.js";

export const DEFAULT_IDLE_MS = 10 * 60 * 1000;
export const DEFAULT_LOG_MAX_BYTES = 1024 * 1024;
const FILE_RPC_TIMEOUT_MS = 30_000;
const SHUTDOWN_DRAIN_TIMEOUT_MS = 5_000;

export interface DaemonStateFile {
  port: number;
  pid: number;
  version: string;
  token: string;
}

export interface RotatingFileLoggerOptions {
  maxBytes?: number;
  mirrorStderr?: boolean;
}

export class RotatingFileLogger {
  readonly logPath: string;
  readonly maxBytes: number;
  readonly mirrorStderr: boolean;
  private currentSize = 0;
  private closed = false;

  constructor(logPath: string, options: RotatingFileLoggerOptions = {}) {
    this.logPath = logPath;
    this.maxBytes = options.maxBytes ?? DEFAULT_LOG_MAX_BYTES;
    this.mirrorStderr = options.mirrorStderr ?? false;
    fs.mkdirSync(path.dirname(this.logPath), { recursive: true, mode: 0o700 });
    try {
      const stat = fs.statSync(this.logPath);
      this.currentSize = stat.size;
    } catch {
      this.currentSize = 0;
    }
  }

  private rotateIfNeeded(incomingBytes: number): void {
    if (this.currentSize > 0 && this.currentSize + incomingBytes > this.maxBytes) {
      const rotatedPath = `${this.logPath}.1`;
      try {
        fs.unlinkSync(rotatedPath);
      } catch {
        // Ignore if backup does not exist.
      }
      try {
        fs.renameSync(this.logPath, rotatedPath);
        try {
          fs.chmodSync(rotatedPath, 0o600);
        } catch {
          // Ignore chmod errors.
        }
      } catch {
        // Ignore rename races.
      }
      this.currentSize = 0;
    }
  }

  private writeLine(level: "INFO" | "ERROR", message: string): void {
    if (this.closed) {
      return;
    }
    const line = `${new Date().toISOString()} [${level}] ${message}\n`;
    const buf = Buffer.from(line, "utf8");

    if (this.mirrorStderr) {
      try {
        process.stderr.write(buf);
      } catch {
        // Ignore stderr write errors.
      }
    }

    try {
      this.rotateIfNeeded(buf.byteLength);
      const fd = fs.openSync(
        this.logPath,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND,
        0o600,
      );
      try {
        fs.writeSync(fd, buf);
      } finally {
        fs.closeSync(fd);
      }
      try {
        fs.chmodSync(this.logPath, 0o600);
      } catch {
        // Ignore chmod errors.
      }
      this.currentSize += buf.byteLength;
    } catch {
      // Avoid crashing daemon on log write failure.
    }
  }

  log(message: string): void {
    this.writeLine("INFO", message);
  }

  error(message: string): void {
    this.writeLine("ERROR", message);
  }

  close(): void {
    this.closed = true;
  }
}

export interface DaemonOptions {
  homeDir?: string;
  port?: number;
  idleMs?: number;
  stderr?: boolean;
  version?: string;
  token?: string;
  maxLogBytes?: number;
  rpcTimeoutMs?: number;
  exitOnShutdown?: boolean;
  onClientSocket?: (ws: WebSocket) => void;
}

export interface DaemonHandle {
  port: number;
  token: string;
  version: string;
  homeDir: string;
  stateFilePath: string;
  shutdown: () => Promise<void>;
  waitForClosed: () => Promise<void>;
}

interface PendingFileRpc {
  resolve: (result: FileResultMessage) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface ClientSession {
  ws: WebSocket;
  sessionId: string;
  capabilities: Capability[];
  pendingFileRpcs: Map<string, PendingFileRpc>;
  io: SessionIO;
}

function writeStateFileAtomically(filePath: string, payload: DaemonStateFile): void {
  const dir = path.dirname(filePath);
  const tmpPath = path.join(dir, `.daemon.${process.pid}.${randomUUID()}.tmp`);
  try {
    const fd = fs.openSync(
      tmpPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
      0o600,
    );
    try {
      fs.writeFileSync(fd, JSON.stringify(payload, null, 2) + "\n", "utf8");
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.chmodSync(tmpPath, 0o600);
    } catch {
      // Ignore chmod errors.
    }
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup errors.
    }
    throw err;
  }
}

function removeOwnedStateFile(filePath: string, pid: number, token: string): void {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<DaemonStateFile>;
    if (parsed.pid === pid && parsed.token === token) {
      fs.unlinkSync(filePath);
    }
  } catch {
    // Already removed or unreadable.
  }
}

function createRpcError(message: string): Error {
  const err = new Error(message) as NodeJS.ErrnoException;
  if (/\bENOENT\b|no such file/i.test(message)) {
    err.code = "ENOENT";
  }
  return err;
}

function isAddrInUseError(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | undefined)?.code === "EADDRINUSE";
}

export async function startDaemon(options: DaemonOptions = {}): Promise<DaemonHandle> {
  const homeDir = ensureHomeDir(options.homeDir ? path.resolve(options.homeDir) : getHomeDir());
  const version = options.version ?? VERSION;
  const idleMs =
    options.idleMs ??
    (Number.isFinite(Number(process.env.ZED_BROWSER_MCP_IDLE_MS)) &&
    Number(process.env.ZED_BROWSER_MCP_IDLE_MS) > 0
      ? Number(process.env.ZED_BROWSER_MCP_IDLE_MS)
      : DEFAULT_IDLE_MS);
  const exitOnShutdown = options.exitOnShutdown ?? false;

  if (options.port !== undefined && options.port !== 0 && !isValidRelayPort(options.port)) {
    throw new Error(
      `Invalid relay port ${options.port}. Must be 0 or an integer in 1024..65535 excluding 9009..9012.`,
    );
  }

  const logger = new RotatingFileLogger(daemonLogPath(homeDir), {
    maxBytes: options.maxLogBytes,
    mirrorStderr: options.stderr ?? false,
  });

  const identity = await loadOrCreateIdentity(homeDir);
  const allowedExtensionIds = new AllowedExtensionIds({ homeDir });
  const token = options.token ?? randomBytes(32).toString("hex");

  let server: RelayServer | undefined;
  let backend: RelayBackend | undefined;
  let engine: CommandEngine | undefined;
  let shutdownPromise: Promise<void> | undefined;
  let idleTimer: NodeJS.Timeout | undefined;
  let closedResolve!: () => void;
  const closedPromise = new Promise<void>((resolve) => {
    closedResolve = resolve;
  });

  const sessions = new Set<ClientSession>();
  const inFlightPromises = new Set<Promise<unknown>>();

  const explicitPortFile = options.port !== undefined && options.port > 0 ? options.port : undefined;
  const stateFilePath = daemonJsonPath(homeDir, explicitPortFile);

  const clearIdleTimer = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };

  const scheduleIdleTimer = () => {
    clearIdleTimer();
    if (shutdownPromise || idleMs <= 0) {
      return;
    }
    if (sessions.size > 0 || inFlightPromises.size > 0) {
      return;
    }
    idleTimer = setTimeout(() => {
      logger.log(`Idle timeout (${idleMs} ms) reached with 0 active clients; shutting down.`);
      void shutdown();
    }, idleMs);
  };

  const shutdown = async (): Promise<void> => {
    if (shutdownPromise) {
      return shutdownPromise;
    }
    shutdownPromise = (async () => {
      clearIdleTimer();
      logger.log("Daemon shutting down...");

      if (inFlightPromises.size > 0) {
        const drainPromise = Promise.allSettled([...inFlightPromises]);
        const timeoutPromise = new Promise<void>((resolve) => {
          const t = setTimeout(resolve, SHUTDOWN_DRAIN_TIMEOUT_MS);
          t.unref();
        });
        await Promise.race([drainPromise, timeoutPromise]);
      }

      for (const session of [...sessions]) {
        for (const [id, pending] of session.pendingFileRpcs) {
          clearTimeout(pending.timer);
          pending.reject(new Error("Daemon is shutting down."));
          session.pendingFileRpcs.delete(id);
        }
      }
      sessions.clear();

      if (server) {
        await server.close().catch(() => {});
      }
      if (engine) {
        await engine.dispose().catch(() => {});
      }
      if (backend) {
        await backend.dispose().catch(() => {});
      }

      removeOwnedStateFile(stateFilePath, process.pid, token);
      logger.log("Daemon stopped.");
      logger.close();
      closedResolve();

      if (exitOnShutdown) {
        process.exit(0);
      }
    })();
    return shutdownPromise;
  };

  const sendClientMsg = (ws: WebSocket, msg: DaemonToClientMessage) => {
    sendJson(ws, msg);
  };

  const handleClientConnection = (ws: WebSocket) => {
    clearIdleTimer();

    const session: ClientSession = {
      ws,
      sessionId: `client-${randomUUID()}`,
      capabilities: [],
      pendingFileRpcs: new Map(),
      io: {
        readFile: (filePath: string): Promise<Buffer> => {
          const reqId = randomUUID();
          return new Promise<Buffer>((resolve, reject) => {
            if (ws.readyState !== ws.OPEN) {
              reject(new Error("Client WebSocket is closed."));
              return;
            }
            const timer = setTimeout(() => {
              session.pendingFileRpcs.delete(reqId);
              reject(new Error(`Timed out reading file "${filePath}" from MCP client.`));
            }, FILE_RPC_TIMEOUT_MS);
            session.pendingFileRpcs.set(reqId, {
              timer,
              resolve: (res) => {
                if (!res.ok) {
                  reject(createRpcError(res.error ?? `Failed to read file "${filePath}"`));
                  return;
                }
                resolve(Buffer.from(res.dataBase64 ?? "", "base64"));
              },
              reject,
            });
            sendClientMsg(ws, { type: "readFile", id: reqId, path: filePath });
          });
        },
        writeFile: (filePath: string, data: Uint8Array): Promise<string> => {
          const reqId = randomUUID();
          return new Promise<string>((resolve, reject) => {
            if (ws.readyState !== ws.OPEN) {
              reject(new Error("Client WebSocket is closed."));
              return;
            }
            const timer = setTimeout(() => {
              session.pendingFileRpcs.delete(reqId);
              reject(new Error(`Timed out writing file "${filePath}" via MCP client.`));
            }, FILE_RPC_TIMEOUT_MS);
            session.pendingFileRpcs.set(reqId, {
              timer,
              resolve: (res) => {
                if (!res.ok) {
                  reject(createRpcError(res.error ?? `Failed to write file "${filePath}"`));
                  return;
                }
                resolve(res.resolvedPath ?? filePath);
              },
              reject,
            });
            sendClientMsg(ws, {
              type: "writeFile",
              id: reqId,
              path: filePath,
              dataBase64: Buffer.from(data).toString("base64"),
            });
          });
        },
      },
    };

    sessions.add(session);

    ws.on("message", (raw) => {
      const parsed = safeJsonParse(raw);
      if (!isClientMessage(parsed)) {
        return;
      }

      if (parsed.type === "hello") {
        const previousId = session.sessionId;
        allowedExtensionIds.removeSessionIds(previousId);
        session.sessionId = parsed.sessionId || previousId;
        session.capabilities = Array.isArray(parsed.capabilities)
          ? parsed.capabilities.filter((c): c is Capability => c === "cdp")
          : [];
        if (Array.isArray(parsed.extensionIds) && parsed.extensionIds.length > 0) {
          allowedExtensionIds.addSessionIds(session.sessionId, parsed.extensionIds);
        }
        return;
      }

      if (parsed.type === "fileResult") {
        const pending = session.pendingFileRpcs.get(parsed.id);
        if (pending) {
          session.pendingFileRpcs.delete(parsed.id);
          clearTimeout(pending.timer);
          pending.resolve(parsed);
        }
        return;
      }

      if (parsed.type === "tools/list") {
        sendClientMsg(ws, {
          type: "tools/list",
          id: parsed.id,
          tools: [browserTool(session.capabilities)],
        });
        return;
      }

      if (parsed.type === "tools/call") {
        clearIdleTimer();
        const runCall = (async () => {
          if (parsed.name !== "browser") {
            const msg = `Unknown tool "${parsed.name}".`;
            sendClientMsg(ws, {
              type: "toolResult",
              id: parsed.id,
              isError: true,
              error: msg,
              result: {
                content: [{ type: "text", text: msg }],
                isError: true,
              },
            });
            return;
          }

          const commands = parsed.arguments?.commands;
          if (typeof commands !== "string") {
            const msg = 'Invalid arguments for "browser": "commands" must be a string.';
            sendClientMsg(ws, {
              type: "toolResult",
              id: parsed.id,
              isError: true,
              error: msg,
              result: {
                content: [{ type: "text", text: msg }],
                isError: true,
              },
            });
            return;
          }

          try {
            const result = await engine!.execute(
              session.sessionId,
              session.io,
              session.capabilities,
              commands,
            );
            sendClientMsg(ws, {
              type: "toolResult",
              id: parsed.id,
              result,
              isError: Boolean(result.isError),
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            logger.error(`tools/call failed: ${msg}`);
            sendClientMsg(ws, {
              type: "toolResult",
              id: parsed.id,
              isError: true,
              error: msg,
              result: {
                content: [{ type: "text", text: msg }],
                isError: true,
              },
            });
          }
        })();

        inFlightPromises.add(runCall);
        void runCall.finally(() => {
          inFlightPromises.delete(runCall);
          scheduleIdleTimer();
        });
      }
    });

    let cleanedUp = false;
    const cleanupSession = (reason: string) => {
      if (cleanedUp) {
        return;
      }
      cleanedUp = true;
      sessions.delete(session);
      allowedExtensionIds.removeSessionIds(session.sessionId);
      for (const [id, pending] of session.pendingFileRpcs) {
        clearTimeout(pending.timer);
        pending.reject(new Error(reason));
        session.pendingFileRpcs.delete(id);
      }
      scheduleIdleTimer();
    };

    ws.on("error", (err) => {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error(`Client WebSocket error (${session.sessionId}): ${msg}`);
      cleanupSession(`Client WebSocket error: ${msg}`);
      try {
        ws.terminate();
      } catch {
        // Ignore terminate errors.
      }
    });

    ws.once("close", () => {
      cleanupSession("Client WebSocket disconnected.");
    });

    options.onClientSocket?.(ws);
  };

  const portsToTry: number[] =
    options.port !== undefined ? [options.port] : [...RELAY_PORTS];

  let lastBindError: unknown;
  for (const candidatePort of portsToTry) {
    const candidateServer = new RelayServer({
      port: candidatePort,
      token,
      version,
      allowedExtensionIds,
      onExtensionConnection: (ws, origin) => {
        backend?.handleExtensionSocket(ws, origin);
      },
      onCdpConnection: (ws, reqUrl) => {
        backend?.handleCdpSocket(ws, reqUrl);
      },
      onClientConnection: (ws) => {
        handleClientConnection(ws);
      },
      onShutdown: () => {
        logger.log("Received POST /shutdown; initiating graceful shutdown.");
        void shutdown();
      },
    });

    try {
      await candidateServer.start();
      server = candidateServer;
      break;
    } catch (err) {
      lastBindError = err;
      await candidateServer.close().catch(() => {});
      if (!isAddrInUseError(err) || options.port !== undefined) {
        logger.error(`Failed to bind relay server on port ${candidatePort}: ${String(err)}`);
        logger.close();
        throw err;
      }
    }
  }

  if (!server) {
    logger.error(`All candidate relay ports (${portsToTry.join(", ")}) are in use.`);
    logger.close();
    throw lastBindError instanceof Error
      ? lastBindError
      : new Error(`Failed to bind any relay port: ${portsToTry.join(", ")}`);
  }

  backend = new RelayBackend({
    port: server.port,
    token,
    identity,
    allowedExtensionIds,
    rpcTimeoutMs: options.rpcTimeoutMs,
  });
  engine = new CommandEngine(backend);

  const statePayload: DaemonStateFile = {
    port: server.port,
    pid: process.pid,
    version,
    token,
  };
  writeStateFileAtomically(stateFilePath, statePayload);

  logger.log(
    `Daemon listening on 127.0.0.1:${server.port} (pid=${process.pid}, version=${version})`,
  );
  scheduleIdleTimer();

  return {
    port: server.port,
    token,
    version,
    homeDir,
    stateFilePath,
    shutdown,
    waitForClosed: () => closedPromise,
  };
}

export function parseDaemonArgs(argv: string[]): DaemonOptions {
  const opts: DaemonOptions = {
    exitOnShutdown: true,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--stderr") {
      opts.stderr = true;
      continue;
    }
    if (arg === "--port" || arg.startsWith("--port=")) {
      const raw = arg === "--port" ? argv[++i] : arg.slice("--port=".length);
      if (raw === undefined || !/^\d+$/.test(raw)) {
        throw new Error(`Invalid --port value: "${raw ?? ""}"`);
      }
      opts.port = Number.parseInt(raw, 10);
      continue;
    }
    if (arg === "--idle-ms" || arg.startsWith("--idle-ms=")) {
      const raw = arg === "--idle-ms" ? argv[++i] : arg.slice("--idle-ms=".length);
      if (raw === undefined || !/^\d+$/.test(raw)) {
        throw new Error(`Invalid --idle-ms value: "${raw ?? ""}"`);
      }
      const parsed = Number.parseInt(raw, 10);
      if (parsed <= 0) {
        throw new Error(`--idle-ms must be a positive integer, got ${parsed}`);
      }
      opts.idleMs = parsed;
      continue;
    }
    if (arg === "--home" || arg.startsWith("--home=")) {
      const raw = arg === "--home" ? argv[++i] : arg.slice("--home=".length);
      if (!raw) {
        throw new Error("Missing --home directory path");
      }
      opts.homeDir = raw;
      continue;
    }
    if (arg === "--version" || arg.startsWith("--version=")) {
      const raw = arg === "--version" ? argv[++i] : arg.slice("--version=".length);
      if (!raw) {
        throw new Error("Missing --version value");
      }
      opts.version = raw;
      continue;
    }
    throw new Error(`Unknown daemon flag: ${arg}`);
  }

  return opts;
}

function isDirectCliRun(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  try {
    return fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

export async function runDaemonCli(argv: string[] = process.argv.slice(2)): Promise<void> {
  const opts = parseDaemonArgs(argv);
  const handle = await startDaemon(opts);

  const onSignal = () => {
    void handle.shutdown();
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  await handle.waitForClosed();
}

if (isDirectCliRun()) {
  runDaemonCli().catch((err) => {
    process.stderr.write(`zed-browser-mcp daemon error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
