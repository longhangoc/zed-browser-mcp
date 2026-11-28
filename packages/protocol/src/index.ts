export const RELAY_PRODUCT = "zed-browser-mcp" as const;
export const RELAY_PROTOCOL_VERSION = 1 as const;
export const RELAY_PORTS = [9210, 9211, 9212] as const;

/**
 * Deterministic 32-char (a-p) Chrome extension ID derived from the extension's
 * manifest public key. Replaced in Task 7 with the generated MV3 key ID.
 */
export const SELF_BUILT_EXTENSION_ID = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

export const RelayCloseCode = {
  PROTOCOL_ERROR: 4000,
  UNSUPPORTED_VERSION: 4001,
  UNAUTHORIZED_ORIGIN: 4002,
  INVALID_TOKEN: 4003,
  PAIRING_REJECTED: 4004,
  PAIRING_FAILED: 4005,
  SUPERSEDED: 4006,
  SERVER_SHUTDOWN: 4007,
  TOO_MANY_BROWSERS: 4008,
} as const;

export type RelayCloseCode = (typeof RelayCloseCode)[keyof typeof RelayCloseCode];

export const PAIRING_KEY_ALGORITHM = {
  name: "ECDSA",
  namedCurve: "P-256",
} as const;

export const PAIRING_SIGN_ALGORITHM = {
  name: "ECDSA",
  hash: "SHA-256",
} as const;

export type PairingStatus = "unpaired" | "pending" | "paired" | "rejected";

export interface TabSnapshot {
  id: number;
  windowId: number;
  url: string;
  title: string;
  active: boolean;
  incognito?: boolean;
  favIconUrl?: string;
  index?: number;
  status?: string;
}

export interface WindowSnapshot {
  id: number;
  focused: boolean;
  incognito?: boolean;
  type?: string;
  state?: string;
}

export interface HelloMessage {
  type: "hello";
  protocolVersion: number;
  challenge: string;
  extensionId: string;
  browserId: string;
  userAgent: string;
}

export interface WelcomeMessage {
  type: "welcome";
  protocolVersion: number;
  publicKey: string;
  pairingCommitment: string;
  signature: string;
}

export interface PairingNonceMessage {
  type: "pairingNonce";
  extensionNonce: string;
}

export interface PairingRevealMessage {
  type: "pairingReveal";
  daemonNonce: string;
}

export interface ExtensionStateMessage {
  type: "state";
  tabs: TabSnapshot[];
  windows?: WindowSnapshot[];
  pairing: PairingStatus;
  paused: boolean;
  label?: string;
  lastFocusedAt?: number;
}

export interface PingMessage {
  type: "ping";
  ts?: number;
}

export interface PongMessage {
  type: "pong";
  ts?: number;
}

export interface AttachCommandMessage {
  type: "attach";
  id: string;
  tabId: number;
}

export interface AttachResultMessage {
  type: "attach";
  id?: string;
  tabId: number;
  targetId?: string;
  error?: string;
}

export interface DetachMessage {
  type: "detach";
  id?: string;
  tabId: number;
  reason?: string;
  error?: string;
}

export interface CdpCommandMessage {
  type: "cdp";
  id: string;
  tabId: number;
  sessionId?: string;
  method: string;
  params?: Record<string, unknown>;
}

export interface CdpResultMessage {
  type: "cdp";
  id: string;
  tabId?: number;
  sessionId?: string;
  result?: unknown;
  error?: string;
}

export interface CdpEventMessage {
  type: "cdp";
  id?: undefined;
  tabId: number;
  sessionId?: string;
  method: string;
  params?: Record<string, unknown>;
}

export interface CreateTabCommandMessage {
  type: "createTab";
  id: string;
  url?: string;
  active?: boolean;
  windowId?: number;
}

export interface CreateTabResultMessage {
  type: "createTab";
  id: string;
  tab?: TabSnapshot;
  error?: string;
}

export interface CloseTabCommandMessage {
  type: "closeTab";
  id: string;
  tabId: number;
}

export interface CloseTabResultMessage {
  type: "closeTab";
  id: string;
  tabId: number;
  error?: string;
}

export interface ActivateTabCommandMessage {
  type: "activateTab";
  id: string;
  tabId: number;
}

export interface ActivateTabResultMessage {
  type: "activateTab";
  id: string;
  tabId: number;
  error?: string;
}

export interface TabOpenedMessage {
  type: "tabOpened";
  id?: string;
  tab: TabSnapshot;
  openerTabId?: number;
}

export interface RelayErrorMessage {
  type: "error";
  id?: string;
  code?: string;
  message: string;
}

/** Messages sent from the Chrome MV3 extension to the local daemon (`/extension`). */
export type ExtensionMessage =
  | HelloMessage
  | PairingNonceMessage
  | ExtensionStateMessage
  | PingMessage
  | PongMessage
  | AttachResultMessage
  | DetachMessage
  | CdpResultMessage
  | CdpEventMessage
  | CreateTabResultMessage
  | CloseTabResultMessage
  | ActivateTabResultMessage
  | TabOpenedMessage
  | RelayErrorMessage;

/** Messages sent from the local daemon to the Chrome MV3 extension (`/extension`). */
export type DaemonMessage =
  | WelcomeMessage
  | PairingRevealMessage
  | PingMessage
  | PongMessage
  | AttachCommandMessage
  | DetachMessage
  | CdpCommandMessage
  | CreateTabCommandMessage
  | CloseTabCommandMessage
  | ActivateTabCommandMessage
  | RelayErrorMessage;

export interface ClientHelloMessage {
  type: "hello";
  sessionId: string;
  roots?: string[];
  extensionIds?: string[];
  capabilities?: string[];
}

export interface ToolsListRequestMessage {
  type: "tools/list";
  id: string;
}

export interface ToolsCallRequestMessage {
  type: "tools/call";
  id: string;
  name: string;
  arguments?: Record<string, unknown>;
}

export interface FileResultMessage {
  type: "fileResult";
  id: string;
  ok: boolean;
  dataBase64?: string;
  resolvedPath?: string;
  error?: string;
}

/** Messages sent from the thin stdio MCP client to the daemon (`/client`). */
export type ClientMessage =
  | ClientHelloMessage
  | ToolsListRequestMessage
  | ToolsCallRequestMessage
  | FileResultMessage;

export interface ToolsListResultMessage {
  type: "tools/list";
  id: string;
  tools: unknown[];
  error?: string;
}

export interface ToolResultMessage {
  type: "toolResult";
  id: string;
  result?: unknown;
  isError?: boolean;
  error?: string;
}

export interface ReadFileRequestMessage {
  type: "readFile";
  id: string;
  path: string;
}

export interface WriteFileRequestMessage {
  type: "writeFile";
  id: string;
  path: string;
  dataBase64: string;
}

/** Messages sent from the daemon to the thin stdio MCP client (`/client`). */
export type DaemonToClientMessage =
  | ToolsListResultMessage
  | ToolResultMessage
  | ReadFileRequestMessage
  | WriteFileRequestMessage
  | RelayErrorMessage;

const textEncoder = new TextEncoder();

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function encodeUtf8(value: string): Uint8Array<ArrayBuffer> {
  const encoded = textEncoder.encode(value);
  const buffer = new ArrayBuffer(encoded.byteLength);
  const bytes = new Uint8Array(buffer);
  bytes.set(encoded);
  return bytes;
}

/**
 * Validates that a relay port is an integer user port (1024..65535) and
 * never overlaps with the official BrowserMCP relay ports (9009..9012).
 */
export function isValidRelayPort(port: number): boolean {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    return false;
  }
  if (port >= 9009 && port <= 9012) {
    return false;
  }
  return true;
}

export function pairingPayload(
  challenge: string,
  port: number,
  pairingCommitmentValue: string,
): string {
  return `${RELAY_PRODUCT}-pair-v1:${port}:${challenge}:${pairingCommitmentValue}`;
}

export function createPairingNonce(): string {
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  return bytesToBase64(bytes);
}

export async function pairingCommitment(daemonNonce: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    encodeUtf8(daemonNonce),
  );
  return bytesToBase64(new Uint8Array(digest));
}

export async function pairingCode(
  publicKey: string,
  extensionNonce: string,
  daemonNonce: string,
): Promise<string> {
  const input = `${RELAY_PRODUCT}-pair-code-v1:${publicKey}:${extensionNonce}:${daemonNonce}`;
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    encodeUtf8(input),
  );
  const value = new DataView(digest).getUint32(0, false) % 1_000_000;
  const digits = String(value).padStart(6, "0");
  return `${digits.slice(0, 3)} ${digits.slice(3, 6)}`;
}

export async function verifyWelcome(
  welcome: WelcomeMessage,
  challenge: string,
  port: number,
): Promise<boolean> {
  if (
    !welcome ||
    welcome.type !== "welcome" ||
    welcome.protocolVersion !== RELAY_PROTOCOL_VERSION ||
    !isValidRelayPort(port) ||
    typeof welcome.publicKey !== "string" ||
    welcome.publicKey.length === 0 ||
    typeof welcome.pairingCommitment !== "string" ||
    welcome.pairingCommitment.length === 0 ||
    typeof welcome.signature !== "string" ||
    welcome.signature.length === 0 ||
    typeof challenge !== "string" ||
    challenge.length === 0
  ) {
    return false;
  }

  try {
    const keyBytes = base64ToBytes(welcome.publicKey);
    const sigBytes = base64ToBytes(welcome.signature);
    const key = await globalThis.crypto.subtle.importKey(
      "spki",
      keyBytes,
      PAIRING_KEY_ALGORITHM,
      false,
      ["verify"],
    );
    const payload = pairingPayload(challenge, port, welcome.pairingCommitment);
    return await globalThis.crypto.subtle.verify(
      PAIRING_SIGN_ALGORITHM,
      key,
      sigBytes,
      encodeUtf8(payload),
    );
  } catch {
    return false;
  }
}

export function pairingRequiredMessage(code?: string): string {
  if (code) {
    return `Browser extension pairing required. Open the Zed Browser MCP extension popup in Chrome, verify the 6-digit pairing code (${code}), and click Allow.`;
  }
  return "Browser extension pairing required. Open the Zed Browser MCP extension popup in Chrome, verify the 6-digit pairing code, and click Allow.";
}
