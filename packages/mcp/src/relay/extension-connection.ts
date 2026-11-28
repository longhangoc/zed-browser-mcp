import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { WebSocket } from "ws";
import {
  RELAY_PROTOCOL_VERSION,
  RelayCloseCode,
  createPairingNonce,
  pairingCode,
  pairingCommitment,
  type ActivateTabResultMessage,
  type AttachResultMessage,
  type CdpEventMessage,
  type CdpResultMessage,
  type CloseTabResultMessage,
  type CreateTabResultMessage,
  type DaemonMessage,
  type DetachMessage,
  type ExtensionMessage,
  type ExtensionStateMessage,
  type HelloMessage,
  type PairingStatus,
  type TabSnapshot,
  type WindowSnapshot,
} from "@zed-browser-mcp/protocol";
import { signPairingPayload, type Identity } from "../daemon/identity.js";
import type { AllowedExtensionIds } from "./extension-ids.js";
import { isExtensionMessage, safeJsonParse, sendJson } from "./messages.js";

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface ExtensionConnectionOptions {
  ws: WebSocket;
  port: number;
  identity: Identity;
  allowedExtensionIds: AllowedExtensionIds;
  expectedExtensionId?: string;
  rpcTimeoutMs?: number;
}

export class ExtensionConnection extends EventEmitter {
  readonly ws: WebSocket;
  private readonly port: number;
  private readonly identity: Identity;
  private readonly allowedExtensionIds: AllowedExtensionIds;
  private readonly expectedExtensionId?: string;
  private readonly rpcTimeoutMs: number;
  private readonly pendingRpcs = new Map<string, PendingRpc>();

  private daemonNonce?: string;
  private incomingChain: Promise<void> = Promise.resolve();
  private closed = false;

  helloDone = false;
  browserId?: string;
  extensionId?: string;
  userAgent = "Mozilla/5.0 Chrome/131.0.0.0";
  pairing: PairingStatus = "unpaired";
  paused = false;
  label?: string;
  lastFocusedAt?: number;
  pairingCodeValue?: string;
  tabs: TabSnapshot[] = [];
  windows: WindowSnapshot[] = [];

  constructor(options: ExtensionConnectionOptions) {
    super();
    this.ws = options.ws;
    this.port = options.port;
    this.identity = options.identity;
    this.allowedExtensionIds = options.allowedExtensionIds;
    this.expectedExtensionId = options.expectedExtensionId;
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? 30_000;

    this.ws.on("message", (raw) => {
      const parsed = safeJsonParse(raw);
      if (!isExtensionMessage(parsed)) {
        this.closeWith(RelayCloseCode.PROTOCOL_ERROR, "Invalid message frame");
        return;
      }
      this.incomingChain = this.incomingChain
        .then(() => this.handleMessage(parsed))
        .catch((err) => {
          this.closeWith(
            RelayCloseCode.PROTOCOL_ERROR,
            err instanceof Error ? err.message : "Protocol error",
          );
        });
    });

    this.ws.on("close", (code, reason) => {
      this.handleDisconnect(new Error(`Extension disconnected (${code}${reason.length ? `: ${reason.toString()}` : ""})`));
    });

    this.ws.on("error", (err) => {
      this.handleDisconnect(err instanceof Error ? err : new Error(String(err)));
    });
  }

  get isOpen(): boolean {
    return !this.closed && this.ws.readyState === this.ws.OPEN;
  }

  closeWith(code: number, reason = ""): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    try {
      this.ws.close(code, reason);
    } catch {
      // Ignore close errors.
    }
    this.rejectAllPending(new Error(reason || `Connection closed (${code})`));
    this.emit("close");
  }

  private handleDisconnect(err: Error): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.rejectAllPending(err);
    this.emit("close");
  }

  private rejectAllPending(err: Error): void {
    for (const [id, pending] of this.pendingRpcs) {
      clearTimeout(pending.timer);
      pending.reject(err);
      this.pendingRpcs.delete(id);
    }
  }

  private send(msg: DaemonMessage): void {
    sendJson(this.ws, msg);
  }

  private async handleMessage(msg: ExtensionMessage): Promise<void> {
    if (this.closed) {
      return;
    }

    if (!this.helloDone) {
      if (msg.type !== "hello") {
        this.closeWith(RelayCloseCode.PROTOCOL_ERROR, "Expected hello message");
        return;
      }
      await this.handleHello(msg);
      return;
    }

    switch (msg.type) {
      case "hello":
        this.closeWith(RelayCloseCode.PROTOCOL_ERROR, "Duplicate hello");
        return;

      case "pairingNonce": {
        if (!this.daemonNonce || typeof msg.extensionNonce !== "string" || !msg.extensionNonce) {
          this.closeWith(RelayCloseCode.PAIRING_FAILED, "Invalid pairingNonce");
          return;
        }
        this.pairingCodeValue = await pairingCode(
          this.identity.publicKey,
          msg.extensionNonce,
          this.daemonNonce,
        );
        if (this.pairing === "unpaired") {
          this.pairing = "pending";
        }
        this.send({ type: "pairingReveal", daemonNonce: this.daemonNonce });
        this.emit("state");
        return;
      }

      case "state":
        this.handleState(msg);
        return;

      case "ping":
        this.send({ type: "pong", ts: msg.ts });
        return;

      case "pong":
        return;

      case "attach":
        this.resolveAttach(msg);
        return;

      case "detach":
        this.handleDetachMessage(msg);
        return;

      case "cdp":
        if (typeof msg.id === "string") {
          this.resolveCdpResult(msg);
        } else {
          this.handleCdpEvent(msg);
        }
        return;

      case "createTab":
        this.resolveCreateTab(msg);
        return;

      case "closeTab":
        this.resolveSimpleTabResult(msg);
        return;

      case "activateTab":
        this.resolveSimpleTabResult(msg);
        return;

      case "tabOpened":
        this.emit("tabOpened", msg);
        return;

      case "error":
        if (msg.id && this.pendingRpcs.has(msg.id)) {
          const pending = this.pendingRpcs.get(msg.id)!;
          clearTimeout(pending.timer);
          this.pendingRpcs.delete(msg.id);
          pending.reject(new Error(msg.message));
        } else {
          this.emit("protocolError", msg);
        }
        return;
    }
  }

  private async handleHello(msg: HelloMessage): Promise<void> {
    if (msg.protocolVersion !== RELAY_PROTOCOL_VERSION) {
      this.closeWith(
        RelayCloseCode.UNSUPPORTED_VERSION,
        `Unsupported protocolVersion: ${String(msg.protocolVersion)}`,
      );
      return;
    }

    if (
      typeof msg.challenge !== "string" ||
      msg.challenge.length === 0 ||
      typeof msg.extensionId !== "string" ||
      msg.extensionId.length === 0 ||
      typeof msg.browserId !== "string" ||
      msg.browserId.length === 0
    ) {
      this.closeWith(RelayCloseCode.PROTOCOL_ERROR, "Incomplete hello message");
      return;
    }

    if (
      !this.allowedExtensionIds.isAllowed(msg.extensionId) ||
      (this.expectedExtensionId && msg.extensionId !== this.expectedExtensionId)
    ) {
      this.closeWith(RelayCloseCode.UNAUTHORIZED_ORIGIN, "Extension ID is not allowlisted");
      return;
    }

    this.browserId = msg.browserId;
    this.extensionId = msg.extensionId;
    this.userAgent = typeof msg.userAgent === "string" && msg.userAgent ? msg.userAgent : this.userAgent;

    const daemonNonce = createPairingNonce();
    this.daemonNonce = daemonNonce;
    const commitment = await pairingCommitment(daemonNonce);
    const signature = await signPairingPayload(this.identity, msg.challenge, this.port, commitment);

    if (this.closed) {
      return;
    }

    this.helloDone = true;
    this.send({
      type: "welcome",
      protocolVersion: RELAY_PROTOCOL_VERSION,
      publicKey: this.identity.publicKey,
      pairingCommitment: commitment,
      signature,
    });
    this.emit("hello", {
      browserId: this.browserId,
      extensionId: this.extensionId,
      userAgent: this.userAgent,
    });
  }

  private handleState(msg: ExtensionStateMessage): void {
    this.tabs = Array.isArray(msg.tabs) ? msg.tabs : [];
    this.windows = Array.isArray(msg.windows) ? msg.windows : [];
    this.pairing = msg.pairing;
    this.paused = Boolean(msg.paused);
    if (msg.label !== undefined) {
      this.label = msg.label;
    }
    if (msg.lastFocusedAt !== undefined) {
      this.lastFocusedAt = msg.lastFocusedAt;
    }
    if (this.pairing === "paired" || this.pairing === "rejected") {
      this.pairingCodeValue = undefined;
    }
    this.emit("state", msg);
  }

  private resolveRpc<T>(id: string, msg: DaemonMessage): Promise<T> {
    if (!this.isOpen) {
      return Promise.reject(new Error("Extension connection is not open"));
    }
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingRpcs.delete(id)) {
          reject(new Error(`Extension RPC timed out for ${msg.type}`));
        }
      }, this.rpcTimeoutMs);
      this.pendingRpcs.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });
      this.send(msg);
    });
  }

  private settleRpc(id: string | undefined, value: unknown, error?: string): boolean {
    if (!id) {
      return false;
    }
    const pending = this.pendingRpcs.get(id);
    if (!pending) {
      return false;
    }
    clearTimeout(pending.timer);
    this.pendingRpcs.delete(id);
    if (error) {
      pending.reject(new Error(error));
    } else {
      pending.resolve(value);
    }
    return true;
  }

  private resolveAttach(msg: AttachResultMessage): void {
    this.settleRpc(msg.id, { targetId: msg.targetId }, msg.error);
  }

  private handleDetachMessage(msg: DetachMessage): void {
    if (this.settleRpc(msg.id, undefined, msg.error)) {
      return;
    }
    this.emit("detach", msg);
  }

  private resolveCdpResult(msg: CdpResultMessage): void {
    this.settleRpc(msg.id, msg.result ?? {}, msg.error);
  }

  private handleCdpEvent(msg: CdpEventMessage): void {
    this.emit("cdpEvent", msg);
  }

  private resolveCreateTab(msg: CreateTabResultMessage): void {
    if (msg.error) {
      this.settleRpc(msg.id, undefined, msg.error);
      return;
    }
    if (!msg.tab) {
      this.settleRpc(msg.id, undefined, "Extension returned empty createTab result");
      return;
    }
    this.settleRpc(msg.id, msg.tab);
  }

  private resolveSimpleTabResult(msg: CloseTabResultMessage | ActivateTabResultMessage): void {
    this.settleRpc(msg.id, undefined, msg.error);
  }

  attach(tabId: number): Promise<{ targetId?: string }> {
    const id = randomUUID();
    return this.resolveRpc<{ targetId?: string }>(id, { type: "attach", id, tabId });
  }

  detach(tabId: number): Promise<void> {
    const id = randomUUID();
    return this.resolveRpc<void>(id, { type: "detach", id, tabId });
  }

  sendCdp(
    tabId: number,
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
  ): Promise<unknown> {
    const id = randomUUID();
    return this.resolveRpc<unknown>(id, {
      type: "cdp",
      id,
      tabId,
      ...(sessionId ? { sessionId } : {}),
      method,
      ...(params ? { params } : {}),
    });
  }

  createTab(url?: string, active = true, windowId?: number): Promise<TabSnapshot> {
    const id = randomUUID();
    return this.resolveRpc<TabSnapshot>(id, {
      type: "createTab",
      id,
      ...(url !== undefined ? { url } : {}),
      active,
      ...(windowId !== undefined ? { windowId } : {}),
    });
  }

  closeTab(tabId: number): Promise<void> {
    const id = randomUUID();
    return this.resolveRpc<void>(id, { type: "closeTab", id, tabId });
  }

  activateTab(tabId: number): Promise<void> {
    const id = randomUUID();
    return this.resolveRpc<void>(id, { type: "activateTab", id, tabId });
  }
}
