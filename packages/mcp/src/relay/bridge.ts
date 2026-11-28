import type { TabSnapshot } from "@zed-browser-mcp/protocol";
import type { CdpEvent, CdpOutgoingMessage, CdpRequest, CdpResponse } from "./messages.js";

export type { CdpEvent, CdpOutgoingMessage, CdpRequest, CdpResponse };

export interface TargetInfo {
  targetId: string;
  type: string;
  title: string;
  url: string;
  attached: boolean;
  canAccessOpener: boolean;
  browserContextId: string;
}

export interface BridgeTransport {
  attachTab(tabId: number): Promise<{ targetId?: string }>;
  detachTab(tabId: number): Promise<void>;
  sendCdp(
    tabId: number,
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
  ): Promise<unknown>;
  createTab(url?: string): Promise<TabSnapshot>;
  closeTab(tabId: number): Promise<void>;
  activateTab(tabId: number): Promise<void>;
  getUserAgent?(): string;
  canAutoReattach?(tabId: number, reason?: string): boolean;
}

interface ClaimedTab {
  tabId: number;
  targetId: string;
  targetInfo: TargetInfo;
  windowId: number;
  bridgeSessionIds: Set<string>;
  childSessions: Set<string>;
  targetDomainCounts: Map<string, Map<string, number>>;
  announcedCreated: boolean;
  announcedAttached: boolean;
  released: boolean;
  reattachingPromise?: Promise<void>;
}

interface SessionEntry {
  sessionId: string;
  tabId: number;
  parentSessionId?: string;
  domainCounts: Map<string, number>;
}

const DOMAIN_METHOD_RE = /^([A-Za-z0-9_]+)\.(enable|disable)$/;
const TERMINAL_DETACH_REASONS = new Set([
  "canceled_by_user",
  "paused",
  "not_allowed",
  "target_closed",
  "tab_closed",
]);

function formatError(err: unknown): { code: number; message: string } {
  const message = err instanceof Error ? err.message : String(err);
  return { code: -32000, message };
}

export class CdpBridge {
  private readonly knownTabs = new Map<number, TabSnapshot>();
  private readonly claimedTabs = new Map<number, ClaimedTab>();
  private readonly pendingClaims = new Map<number, Promise<ClaimedTab>>();
  private readonly sessions = new Map<string, SessionEntry>();
  private readonly browserSessions = new Set<string>();
  private readonly inFlightFrameTree = new Map<string, Promise<unknown>>();
  private nextSessionSeq = 1;
  private discoverTargets = false;
  private autoAttach = false;
  private sendToClient: ((msg: CdpOutgoingMessage) => void) | null = null;

  constructor(private readonly transport: BridgeTransport) {}

  attachClient(sendToClient: (msg: CdpOutgoingMessage) => void): () => void {
    this.sendToClient = sendToClient;
    return () => {
      if (this.sendToClient === sendToClient) {
        this.sendToClient = null;
        this.discoverTargets = false;
        this.autoAttach = false;
      }
    };
  }

  private emit(msg: CdpOutgoingMessage): void {
    this.sendToClient?.(msg);
  }

  syncTabs(tabs: TabSnapshot[]): void {
    const seen = new Set<number>();
    for (const tab of tabs) {
      seen.add(tab.id);
      this.knownTabs.set(tab.id, tab);

      const claimed = this.claimedTabs.get(tab.id);
      if (claimed) {
        claimed.windowId = tab.windowId;
        claimed.targetInfo = {
          ...claimed.targetInfo,
          title: tab.title,
          url: tab.url,
        };
        if (this.discoverTargets && claimed.announcedCreated) {
          this.emit({
            method: "Target.targetInfoChanged",
            params: {
              targetInfo: {
                ...claimed.targetInfo,
                attached: claimed.bridgeSessionIds.size > 0,
              },
            },
          });
        }
      }
    }

    for (const tabId of [...this.knownTabs.keys()]) {
      if (!seen.has(tabId)) {
        this.knownTabs.delete(tabId);
        if (this.claimedTabs.has(tabId)) {
          this.teardownClaimedTab(tabId);
        }
      }
    }
  }

  isTabClaimed(tabId: number): boolean {
    return this.claimedTabs.has(tabId);
  }

  getTargetId(tabId: number): string | undefined {
    return this.claimedTabs.get(tabId)?.targetId;
  }

  async claimTab(tabId: number): Promise<{ targetId: string; sessionId?: string }> {
    const claimed = await this.claimTabInternal(tabId);
    const primarySession = claimed.bridgeSessionIds.values().next().value;
    return { targetId: claimed.targetId, sessionId: primarySession };
  }

  private async claimTabInternal(tabId: number): Promise<ClaimedTab> {
    const existing = this.claimedTabs.get(tabId);
    if (existing) {
      this.announceClaimedTab(existing);
      return existing;
    }

    const pending = this.pendingClaims.get(tabId);
    if (pending) {
      return await pending;
    }

    const promise = (async (): Promise<ClaimedTab> => {
      const attachRes = await this.transport.attachTab(tabId);
      let targetInfo: TargetInfo | undefined;
      try {
        const infoRes = (await this.transport.sendCdp(tabId, "Target.getTargetInfo")) as
          | { targetInfo?: Partial<TargetInfo> }
          | undefined;
        if (infoRes?.targetInfo?.targetId) {
          const snap = this.knownTabs.get(tabId);
          targetInfo = {
            targetId: infoRes.targetInfo.targetId,
            type: infoRes.targetInfo.type ?? "page",
            title: infoRes.targetInfo.title ?? snap?.title ?? "",
            url: infoRes.targetInfo.url ?? snap?.url ?? "",
            attached: false,
            canAccessOpener: infoRes.targetInfo.canAccessOpener ?? false,
            browserContextId: infoRes.targetInfo.browserContextId ?? "default",
          };
        }
      } catch {
        // Fall back to known tab metadata below if Target.getTargetInfo is unavailable.
      }

      const snap = this.knownTabs.get(tabId);
      const targetId = attachRes.targetId ?? targetInfo?.targetId ?? `tab-${tabId}`;
      const finalInfo: TargetInfo = targetInfo ?? {
        targetId,
        type: "page",
        title: snap?.title ?? "",
        url: snap?.url ?? "",
        attached: false,
        canAccessOpener: false,
        browserContextId: "default",
      };

      const claimed: ClaimedTab = {
        tabId,
        targetId: finalInfo.targetId,
        targetInfo: finalInfo,
        windowId: snap?.windowId ?? 1,
        bridgeSessionIds: new Set(),
        childSessions: new Set(),
        targetDomainCounts: new Map(),
        announcedCreated: false,
        announcedAttached: false,
        released: false,
      };

      this.claimedTabs.set(tabId, claimed);
      this.announceClaimedTab(claimed);
      return claimed;
    })();

    this.pendingClaims.set(tabId, promise);
    try {
      return await promise;
    } finally {
      if (this.pendingClaims.get(tabId) === promise) {
        this.pendingClaims.delete(tabId);
      }
    }
  }

  private announceClaimedTab(claimed: ClaimedTab): void {
    if (this.discoverTargets && !claimed.announcedCreated) {
      claimed.announcedCreated = true;
      this.emit({
        method: "Target.targetCreated",
        params: {
          targetInfo: {
            ...claimed.targetInfo,
            attached: claimed.bridgeSessionIds.size > 0,
          },
        },
      });
    }

    if (this.autoAttach && !claimed.announcedAttached) {
      claimed.announcedAttached = true;
      const sessionId = this.createBridgeSession(claimed);
      this.emit({
        method: "Target.attachedToTarget",
        params: {
          sessionId,
          targetInfo: {
            ...claimed.targetInfo,
            attached: true,
          },
          waitingForDebugger: false,
        },
      });
    }
  }

  private createBridgeSession(claimed: ClaimedTab, parentSessionId?: string): string {
    const sessionId = `pw-tab-${this.nextSessionSeq++}`;
    claimed.bridgeSessionIds.add(sessionId);
    this.sessions.set(sessionId, {
      sessionId,
      tabId: claimed.tabId,
      parentSessionId,
      domainCounts: new Map(),
    });
    return sessionId;
  }

  async releaseTab(tabId: number): Promise<void> {
    const claimed = this.claimedTabs.get(tabId);
    if (!claimed) {
      return;
    }
    claimed.released = true;
    this.teardownClaimedTab(tabId);
    await this.transport.detachTab(tabId).catch(() => {});
  }

  private teardownClaimedTab(tabId: number): void {
    const claimed = this.claimedTabs.get(tabId);
    if (!claimed) {
      return;
    }
    this.claimedTabs.delete(tabId);

    for (const childSessionId of claimed.childSessions) {
      this.emit({
        method: "Target.detachedFromTarget",
        params: { sessionId: childSessionId },
      });
    }
    claimed.childSessions.clear();

    for (const sessionId of claimed.bridgeSessionIds) {
      const entry = this.sessions.get(sessionId);
      this.sessions.delete(sessionId);
      this.inFlightFrameTree.delete(sessionId);
      this.emit({
        ...(entry?.parentSessionId ? { sessionId: entry.parentSessionId } : {}),
        method: "Target.detachedFromTarget",
        params: {
          sessionId,
          targetId: claimed.targetId,
        },
      });
    }
    claimed.bridgeSessionIds.clear();

    if (this.discoverTargets && claimed.announcedCreated) {
      this.emit({
        method: "Target.targetDestroyed",
        params: { targetId: claimed.targetId },
      });
    }
  }

  handleExtensionCdpEvent(
    tabId: number,
    method: string,
    params?: Record<string, unknown>,
    cdpSessionId?: string,
  ): void {
    const claimed = this.claimedTabs.get(tabId);
    if (!claimed) {
      return;
    }

    if (cdpSessionId) {
      if (method === "Target.detachedFromTarget" && typeof params?.sessionId === "string") {
        claimed.childSessions.delete(params.sessionId);
      }
      this.emit({ sessionId: cdpSessionId, method, params });
      return;
    }

    if (method === "Target.attachedToTarget" && typeof params?.sessionId === "string") {
      claimed.childSessions.add(params.sessionId);
    } else if (method === "Target.detachedFromTarget" && typeof params?.sessionId === "string") {
      claimed.childSessions.delete(params.sessionId);
    }

    for (const bridgeSessionId of claimed.bridgeSessionIds) {
      this.emit({ sessionId: bridgeSessionId, method, params });
    }
  }

  async handleExtensionDetach(tabId: number, reason?: string): Promise<void> {
    const claimed = this.claimedTabs.get(tabId);
    if (!claimed) {
      return;
    }

    const terminal =
      claimed.released ||
      (reason !== undefined && TERMINAL_DETACH_REASONS.has(reason)) ||
      this.transport.canAutoReattach?.(tabId, reason) === false;

    if (terminal) {
      this.teardownClaimedTab(tabId);
      return;
    }

    if (claimed.reattachingPromise) {
      await claimed.reattachingPromise;
      return;
    }

    const reattachPromise = (async () => {
      try {
        await this.transport.attachTab(tabId);
        const mainDomains = claimed.targetDomainCounts.get("");
        if (mainDomains) {
          for (const [domain, count] of mainDomains) {
            if (count > 0) {
              await this.transport.sendCdp(tabId, `${domain}.enable`, undefined, undefined);
            }
          }
        }
      } catch {
        this.teardownClaimedTab(tabId);
      }
    })();

    claimed.reattachingPromise = reattachPromise;
    try {
      await reattachPromise;
    } finally {
      if (claimed.reattachingPromise === reattachPromise) {
        claimed.reattachingPromise = undefined;
      }
    }
  }

  private findClaimedByTargetId(targetId: string): ClaimedTab | undefined {
    for (const claimed of this.claimedTabs.values()) {
      if (claimed.targetId === targetId) {
        return claimed;
      }
    }
    return undefined;
  }

  private findClaimedByChildSession(childSessionId: string): ClaimedTab | undefined {
    for (const claimed of this.claimedTabs.values()) {
      if (claimed.childSessions.has(childSessionId)) {
        return claimed;
      }
    }
    return undefined;
  }

  private async detachBridgeSession(
    sessionId: string,
    callerSessionId?: string,
  ): Promise<void> {
    if (this.browserSessions.delete(sessionId)) {
      return;
    }

    const entry = this.sessions.get(sessionId);
    if (!entry) {
      return;
    }
    this.sessions.delete(sessionId);
    this.inFlightFrameTree.delete(sessionId);

    const claimed = this.claimedTabs.get(entry.tabId);
    if (!claimed) {
      return;
    }
    claimed.bridgeSessionIds.delete(sessionId);

    const mainCounts = claimed.targetDomainCounts.get("");
    if (mainCounts) {
      for (const [domain, count] of entry.domainCounts) {
        if (count <= 0) {
          continue;
        }
        const currentTotal = mainCounts.get(domain) ?? 0;
        const nextTotal = Math.max(0, currentTotal - count);
        if (nextTotal === 0) {
          mainCounts.delete(domain);
          await this.transport.sendCdp(claimed.tabId, `${domain}.disable`).catch(() => {});
        } else {
          mainCounts.set(domain, nextTotal);
        }
      }
    }

    const eventParent = callerSessionId ?? entry.parentSessionId;
    this.emit({
      ...(eventParent ? { sessionId: eventParent } : {}),
      method: "Target.detachedFromTarget",
      params: {
        sessionId,
        targetId: claimed.targetId,
      },
    });
  }

  async handleClientMessage(msg: CdpRequest): Promise<CdpResponse> {
    try {
      const result = msg.sessionId
        ? await this.handleSessionCommand(msg.sessionId, msg.method, msg.params)
        : await this.handleRootCommand(msg.method, msg.params);
      return {
        id: msg.id,
        ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
        result,
      };
    } catch (err) {
      return {
        id: msg.id,
        ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
        error: formatError(err),
      };
    }
  }

  private async handleRootCommand(
    method: string,
    params?: Record<string, unknown>,
    callerSessionId?: string,
  ): Promise<unknown> {
    switch (method) {
      case "Browser.getVersion":
        return {
          protocolVersion: "1.3",
          product: "Chrome/131.0.0.0",
          revision: "@0",
          userAgent: this.transport.getUserAgent?.() ?? "Mozilla/5.0 Chrome/131.0.0.0",
          jsVersion: "13.1",
        };

      case "Browser.getWindowForTarget": {
        const targetId = typeof params?.targetId === "string" ? params.targetId : undefined;
        const claimed = targetId
          ? this.findClaimedByTargetId(targetId)
          : this.claimedTabs.values().next().value;
        return {
          windowId: claimed?.windowId ?? 1,
          bounds: { windowState: "normal" },
        };
      }

      case "Browser.getWindowBounds":
        return { bounds: { windowState: "normal" } };

      case "Browser.setWindowBounds":
      case "Browser.setDownloadBehavior":
      case "Browser.grantPermissions":
      case "Browser.resetPermissions":
      case "Browser.cancelDownload": {
        const first = this.claimedTabs.values().next().value;
        if (first) {
          try {
            return await this.transport.sendCdp(first.tabId, method, params);
          } catch {
            return {};
          }
        }
        return {};
      }

      case "Target.attachToBrowserTarget": {
        const sessionId = `pw-browser-${this.nextSessionSeq++}`;
        this.browserSessions.add(sessionId);
        return { sessionId };
      }

      case "Target.setDiscoverTargets": {
        this.discoverTargets = Boolean(params?.discover);
        if (this.discoverTargets) {
          for (const claimed of this.claimedTabs.values()) {
            if (!claimed.announcedCreated) {
              claimed.announcedCreated = true;
              this.emit({
                method: "Target.targetCreated",
                params: {
                  targetInfo: {
                    ...claimed.targetInfo,
                    attached: claimed.bridgeSessionIds.size > 0,
                  },
                },
              });
            }
          }
        }
        return {};
      }

      case "Target.setAutoAttach": {
        this.autoAttach = Boolean(params?.autoAttach);
        if (this.autoAttach) {
          for (const claimed of this.claimedTabs.values()) {
            if (!claimed.announcedAttached) {
              claimed.announcedAttached = true;
              const sessionId = this.createBridgeSession(claimed);
              this.emit({
                method: "Target.attachedToTarget",
                params: {
                  sessionId,
                  targetInfo: {
                    ...claimed.targetInfo,
                    attached: true,
                  },
                  waitingForDebugger: false,
                },
              });
            }
          }
        }
        return {};
      }

      case "Target.getTargets": {
        const targetInfos = [...this.claimedTabs.values()].map((claimed) => ({
          ...claimed.targetInfo,
          attached: claimed.bridgeSessionIds.size > 0,
        }));
        return { targetInfos };
      }

      case "Target.getTargetInfo": {
        if (typeof params?.targetId === "string") {
          const claimed = this.findClaimedByTargetId(params.targetId);
          if (!claimed) {
            throw new Error(`No target with id ${params.targetId}`);
          }
          return {
            targetInfo: {
              ...claimed.targetInfo,
              attached: claimed.bridgeSessionIds.size > 0,
            },
          };
        }
        return {
          targetInfo: {
            targetId: "browser",
            type: "browser",
            title: "",
            url: "",
            attached: true,
            canAccessOpener: false,
          },
        };
      }

      case "Target.attachToTarget": {
        const targetId = typeof params?.targetId === "string" ? params.targetId : "";
        const claimed = this.findClaimedByTargetId(targetId);
        if (!claimed) {
          throw new Error(`No claimed target with id ${targetId}`);
        }
        const sessionId = this.createBridgeSession(claimed, callerSessionId);
        this.emit({
          ...(callerSessionId ? { sessionId: callerSessionId } : {}),
          method: "Target.attachedToTarget",
          params: {
            sessionId,
            targetInfo: {
              ...claimed.targetInfo,
              attached: true,
            },
            waitingForDebugger: false,
          },
        });
        return { sessionId };
      }

      case "Target.detachFromTarget": {
        if (typeof params?.sessionId === "string") {
          await this.detachBridgeSession(params.sessionId, callerSessionId);
        }
        return {};
      }

      case "Target.createTarget": {
        const url = typeof params?.url === "string" ? params.url : undefined;
        const tab = await this.transport.createTab(url);
        this.knownTabs.set(tab.id, tab);
        const claimed = await this.claimTabInternal(tab.id);
        return { targetId: claimed.targetId };
      }

      case "Target.closeTarget": {
        const targetId = typeof params?.targetId === "string" ? params.targetId : "";
        const claimed = this.findClaimedByTargetId(targetId);
        if (!claimed) {
          return { success: false };
        }
        await this.transport.closeTab(claimed.tabId);
        this.teardownClaimedTab(claimed.tabId);
        return { success: true };
      }

      case "Target.activateTarget": {
        const targetId = typeof params?.targetId === "string" ? params.targetId : "";
        const claimed = this.findClaimedByTargetId(targetId);
        if (!claimed) {
          throw new Error(`No claimed target with id ${targetId}`);
        }
        await this.transport.activateTab(claimed.tabId);
        return {};
      }

      case "Target.getBrowserContexts":
        return { browserContextIds: [] };

      case "Target.createBrowserContext":
        return { browserContextId: `browser-context-${this.nextSessionSeq++}` };

      case "Target.disposeBrowserContext":
        return {};

      default: {
        const first = this.claimedTabs.values().next().value;
        if (!first) {
          throw new Error(`No attached tab to forward root CDP command: ${method}`);
        }
        return await this.transport.sendCdp(first.tabId, method, params);
      }
    }
  }

  private async handleSessionCommand(
    sessionId: string,
    method: string,
    params?: Record<string, unknown>,
  ): Promise<unknown> {
    if (this.browserSessions.has(sessionId)) {
      return await this.handleRootCommand(method, params, sessionId);
    }

    const entry = this.sessions.get(sessionId);
    let claimed: ClaimedTab | undefined;
    let childCdpSessionId: string | undefined;

    if (entry) {
      claimed = this.claimedTabs.get(entry.tabId);
    } else {
      claimed = this.findClaimedByChildSession(sessionId);
      childCdpSessionId = sessionId;
    }

    if (!claimed) {
      throw new Error(`Session not found: ${sessionId}`);
    }

    if (method === "Target.getTargetInfo" && !childCdpSessionId) {
      return {
        targetInfo: {
          ...claimed.targetInfo,
          attached: claimed.bridgeSessionIds.size > 0,
        },
      };
    }

    if (method === "Page.getFrameTree") {
      const promise = this.transport.sendCdp(claimed.tabId, method, params, childCdpSessionId);
      this.inFlightFrameTree.set(sessionId, promise);
      try {
        return await promise;
      } finally {
        if (this.inFlightFrameTree.get(sessionId) === promise) {
          this.inFlightFrameTree.delete(sessionId);
        }
      }
    }

    if (method === "Runtime.enable") {
      const pendingFrameTree = this.inFlightFrameTree.get(sessionId);
      if (pendingFrameTree) {
        await pendingFrameTree.catch(() => {});
        const stillValid =
          this.claimedTabs.get(claimed.tabId) === claimed &&
          (entry ? this.sessions.has(sessionId) : claimed.childSessions.has(sessionId));
        if (!stillValid) {
          throw new Error(`Session not found: ${sessionId}`);
        }
      }
    }

    const domainMatch = DOMAIN_METHOD_RE.exec(method);
    if (domainMatch && entry && !childCdpSessionId) {
      const domain = domainMatch[1]!;
      const action = domainMatch[2]!;
      const scopeKey = "";
      let targetCounts = claimed.targetDomainCounts.get(scopeKey);
      if (!targetCounts) {
        targetCounts = new Map();
        claimed.targetDomainCounts.set(scopeKey, targetCounts);
      }

      if (action === "enable") {
        const prevSessionCount = entry.domainCounts.get(domain) ?? 0;
        const prevTargetCount = targetCounts.get(domain) ?? 0;
        entry.domainCounts.set(domain, prevSessionCount + 1);
        targetCounts.set(domain, prevTargetCount + 1);

        try {
          if (prevTargetCount === 0 || (params && Object.keys(params).length > 0)) {
            return await this.transport.sendCdp(claimed.tabId, method, params);
          }
          return {};
        } catch (err) {
          if (prevSessionCount === 0) {
            entry.domainCounts.delete(domain);
          } else {
            entry.domainCounts.set(domain, prevSessionCount);
          }
          if (prevTargetCount === 0) {
            targetCounts.delete(domain);
          } else {
            targetCounts.set(domain, prevTargetCount);
          }
          throw err;
        }
      }

      // action === "disable"
      const currentSessionCount = entry.domainCounts.get(domain) ?? 0;
      if (currentSessionCount <= 0) {
        return {};
      }

      const nextSessionCount = currentSessionCount - 1;
      if (nextSessionCount === 0) {
        entry.domainCounts.delete(domain);
      } else {
        entry.domainCounts.set(domain, nextSessionCount);
      }

      const currentTargetCount = targetCounts.get(domain) ?? 0;
      const nextTargetCount = Math.max(0, currentTargetCount - 1);
      if (nextTargetCount === 0) {
        targetCounts.delete(domain);
        return await this.transport.sendCdp(claimed.tabId, method, params);
      }
      targetCounts.set(domain, nextTargetCount);
      return {};
    }

    return await this.transport.sendCdp(claimed.tabId, method, params, childCdpSessionId);
  }

  dispose(): void {
    for (const tabId of [...this.claimedTabs.keys()]) {
      const claimed = this.claimedTabs.get(tabId);
      if (claimed) {
        claimed.released = true;
      }
      this.teardownClaimedTab(tabId);
    }
    this.knownTabs.clear();
    this.sessions.clear();
    this.browserSessions.clear();
    this.inFlightFrameTree.clear();
  }
}
