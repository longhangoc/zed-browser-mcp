import { WebSocket, type RawData } from "ws";
import type { ClientMessage, ExtensionMessage } from "@zed-browser-mcp/protocol";

export interface CdpRequest {
  id: number;
  method: string;
  params?: Record<string, unknown>;
  sessionId?: string;
}

export interface CdpResponse {
  id: number;
  sessionId?: string;
  result?: unknown;
  error?: { code: number; message: string };
}

export interface CdpEvent {
  sessionId?: string;
  method: string;
  params?: Record<string, unknown>;
}

export type CdpOutgoingMessage = CdpResponse | CdpEvent;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function rawDataToString(data: RawData): string {
  if (typeof data === "string") {
    return data;
  }
  if (Buffer.isBuffer(data)) {
    return data.toString("utf8");
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString("utf8");
  }
  return Buffer.from(data).toString("utf8");
}

export function safeJsonParse(data: RawData | string): unknown {
  const text = typeof data === "string" ? data : rawDataToString(data);
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function sendJson(ws: WebSocket, payload: unknown): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

const EXTENSION_TYPES = new Set([
  "hello",
  "pairingNonce",
  "state",
  "ping",
  "pong",
  "attach",
  "detach",
  "cdp",
  "createTab",
  "closeTab",
  "activateTab",
  "tabOpened",
  "error",
]);

export function isExtensionMessage(value: unknown): value is ExtensionMessage {
  return isRecord(value) && typeof value.type === "string" && EXTENSION_TYPES.has(value.type);
}

const CLIENT_TYPES = new Set(["hello", "tools/list", "tools/call", "fileResult"]);

export function isClientMessage(value: unknown): value is ClientMessage {
  return isRecord(value) && typeof value.type === "string" && CLIENT_TYPES.has(value.type);
}

export function isCdpRequest(value: unknown): value is CdpRequest {
  return (
    isRecord(value) &&
    typeof value.id === "number" &&
    Number.isFinite(value.id) &&
    typeof value.method === "string" &&
    value.method.length > 0 &&
    (value.params === undefined || isRecord(value.params)) &&
    (value.sessionId === undefined || typeof value.sessionId === "string")
  );
}
