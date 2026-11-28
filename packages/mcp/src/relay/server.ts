import { randomBytes, timingSafeEqual } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import {
  RELAY_PRODUCT,
  RELAY_PROTOCOL_VERSION,
  RelayCloseCode,
} from "@zed-browser-mcp/protocol";
import type { AllowedExtensionIds } from "./extension-ids.js";

const CHROME_EXT_ORIGIN_RE = /^chrome-extension:\/\/[a-p]{32}$/;

export interface RelayServerOptions {
  port?: number;
  token?: string;
  version?: string;
  allowedExtensionIds: AllowedExtensionIds;
  onExtensionConnection?: (ws: WebSocket, origin: string) => void;
  onCdpConnection?: (ws: WebSocket, reqUrl: URL) => void;
  onClientConnection?: (ws: WebSocket, reqUrl: URL) => void;
  onShutdown?: () => void;
}

function safeTokenEquals(actual: string | null | undefined, expected: string): boolean {
  if (!actual) {
    return false;
  }
  const a = Buffer.from(actual, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) {
    return false;
  }
  return timingSafeEqual(a, b);
}

function extractBearerToken(header: string | undefined): string | undefined {
  if (!header) {
    return undefined;
  }
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim();
}

function rejectUpgrade(socket: Duplex, statusCode: number, reason: string): void {
  try {
    socket.write(
      `HTTP/1.1 ${statusCode} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
    );
  } catch {
    // Ignore socket write errors.
  }
  socket.destroy();
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > 16 * 1024) {
      return undefined;
    }
    chunks.push(buf);
  }
  if (chunks.length === 0) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export class RelayServer {
  readonly token: string;
  private readonly requestedPort: number;
  private readonly version: string;
  private readonly allowedExtensionIds: AllowedExtensionIds;
  private readonly callbacks: Omit<
    RelayServerOptions,
    "port" | "token" | "version" | "allowedExtensionIds"
  >;

  private httpServer: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private boundPort = 0;
  private closed = false;
  private readonly sockets = new Set<WebSocket>();

  constructor(options: RelayServerOptions) {
    this.requestedPort = options.port ?? 0;
    this.token = options.token ?? randomBytes(32).toString("hex");
    this.version = options.version ?? "0.1.0";
    this.allowedExtensionIds = options.allowedExtensionIds;
    this.callbacks = {
      onExtensionConnection: options.onExtensionConnection,
      onCdpConnection: options.onCdpConnection,
      onClientConnection: options.onClientConnection,
      onShutdown: options.onShutdown,
    };
  }

  get port(): number {
    return this.boundPort;
  }

  private isAllowedHost(hostHeader: string | undefined): boolean {
    if (!hostHeader || this.boundPort <= 0) {
      return false;
    }
    const normalized = hostHeader.trim().toLowerCase();
    return (
      normalized === `127.0.0.1:${this.boundPort}` ||
      normalized === `localhost:${this.boundPort}`
    );
  }

  private writeJson(res: ServerResponse, statusCode: number, body: unknown): void {
    const payload = JSON.stringify(body);
    res.writeHead(statusCode, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Length": Buffer.byteLength(payload),
    });
    res.end(payload);
  }

  async start(): Promise<void> {
    if (this.httpServer) {
      return;
    }
    this.closed = false;

    const wss = new WebSocketServer({ noServer: true });
    this.wss = wss;

    const httpServer = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });
    this.httpServer = httpServer;

    httpServer.on("upgrade", (req, socket, head) => {
      this.handleUpgrade(req, socket, head);
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        httpServer.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        httpServer.off("error", onError);
        const addr = httpServer.address();
        if (!addr || typeof addr === "string") {
          reject(new Error("Unexpected server address"));
          return;
        }
        this.boundPort = addr.port;
        resolve();
      };
      httpServer.once("error", onError);
      httpServer.once("listening", onListening);
      httpServer.listen(this.requestedPort, "127.0.0.1");
    });
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.isAllowedHost(req.headers.host)) {
      this.writeJson(res, 403, { error: "Forbidden host" });
      return;
    }

    const reqUrl = new URL(req.url ?? "/", `http://127.0.0.1:${this.boundPort}`);
    const origin = req.headers.origin;

    if (reqUrl.pathname === "/status" && (req.method === "GET" || req.method === "OPTIONS")) {
      if (origin && CHROME_EXT_ORIGIN_RE.test(origin)) {
        res.setHeader("Access-Control-Allow-Origin", origin);
        res.setHeader("Vary", "Origin");
        res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
      }
      if (req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
      }
      this.writeJson(res, 200, {
        ok: true,
        product: RELAY_PRODUCT,
        protocolVersion: RELAY_PROTOCOL_VERSION,
        version: this.version,
        port: this.boundPort,
      });
      return;
    }

    if (reqUrl.pathname === "/shutdown" && req.method === "POST") {
      if (origin !== undefined) {
        this.writeJson(res, 403, { error: "Browser Origin not allowed on /shutdown" });
        return;
      }

      const queryToken = reqUrl.searchParams.get("token");
      const headerToken = extractBearerToken(req.headers.authorization);
      let bodyToken: string | undefined;
      if (!queryToken && !headerToken) {
        const body = await readJsonBody(req);
        if (body && typeof body.token === "string") {
          bodyToken = body.token;
        }
      }

      const candidate = queryToken ?? headerToken ?? bodyToken;
      if (!safeTokenEquals(candidate, this.token)) {
        this.writeJson(res, 401, { error: "Invalid token" });
        return;
      }

      this.writeJson(res, 200, { ok: true });
      this.callbacks.onShutdown?.();
      void this.close();
      return;
    }

    this.writeJson(res, 404, { error: "Not found" });
  }

  private handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (!this.isAllowedHost(req.headers.host)) {
      rejectUpgrade(socket, 403, "Forbidden");
      return;
    }

    const wss = this.wss;
    if (!wss || this.closed) {
      rejectUpgrade(socket, 503, "Service Unavailable");
      return;
    }

    const reqUrl = new URL(req.url ?? "/", `http://127.0.0.1:${this.boundPort}`);
    const origin = req.headers.origin;

    if (reqUrl.pathname === "/extension") {
      if (!this.allowedExtensionIds.isOriginAllowed(origin)) {
        rejectUpgrade(socket, 403, "Forbidden");
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        this.trackSocket(ws);
        this.callbacks.onExtensionConnection?.(ws, origin!);
      });
      return;
    }

    if (reqUrl.pathname === "/cdp" || reqUrl.pathname === "/client") {
      if (origin !== undefined) {
        rejectUpgrade(socket, 403, "Forbidden");
        return;
      }
      const token =
        reqUrl.searchParams.get("token") ?? extractBearerToken(req.headers.authorization);
      if (!safeTokenEquals(token, this.token)) {
        rejectUpgrade(socket, 401, "Unauthorized");
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        this.trackSocket(ws);
        if (reqUrl.pathname === "/cdp") {
          this.callbacks.onCdpConnection?.(ws, reqUrl);
        } else {
          this.callbacks.onClientConnection?.(ws, reqUrl);
        }
      });
      return;
    }

    rejectUpgrade(socket, 404, "Not Found");
  }

  private trackSocket(ws: WebSocket): void {
    this.sockets.add(ws);
    ws.once("close", () => {
      this.sockets.delete(ws);
    });
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;

    for (const ws of [...this.sockets]) {
      try {
        ws.close(RelayCloseCode.SERVER_SHUTDOWN, "Server shutting down");
      } catch {
        // Ignore close errors.
      }
    }
    this.sockets.clear();

    const wss = this.wss;
    this.wss = null;
    if (wss) {
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }

    const httpServer = this.httpServer;
    this.httpServer = null;
    if (httpServer) {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  }
}
