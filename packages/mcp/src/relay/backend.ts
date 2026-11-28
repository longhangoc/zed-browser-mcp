import { chromium, type Browser, type CDPSession, type Page } from "playwright-core";
import type { WebSocket } from "ws";
import { pairingRequiredMessage } from "@zed-browser-mcp/protocol";
import { StepError } from "../commands/output.js";
import type {
  BrowserBackend,
  BrowserInfo,
  BrowserSelector,
  TabContext,
  TabInfo,
} from "../contracts.js";
import type { Identity } from "../daemon/identity.js";
import { BrowserSlot, BrowserSlotManager } from "./browser-slot.js";
import { ExtensionConnection } from "./extension-connection.js";
import type { AllowedExtensionIds } from "./extension-ids.js";
import { isCdpRequest, safeJsonParse, sendJson } from "./messages.js";

const CHROME_EXT_ORIGIN_ID_RE = /^chrome-extension:\/\/([a-p]{32})$/;

export interface RelayBackendOptions {
  port: number;
  token: string;
  identity: Identity;
  allowedExtensionIds: AllowedExtensionIds;
  rpcTimeoutMs?: number;
}

export class RelayBackend implements BrowserBackend {
  private readonly port: number;
  private readonly token: string;
  private readonly identity: Identity;
  private readonly allowedExtensionIds: AllowedExtensionIds;
  private readonly rpcTimeoutMs?: number;
  private readonly slots: BrowserSlotManager;
  private readonly disconnectListeners = new Set<(browserId: string) => void>();
  private selectedBrowserId?: string;

  constructor(options: RelayBackendOptions) {
    this.port = options.port;
    this.token = options.token;
    this.identity = options.identity;
    this.allowedExtensionIds = options.allowedExtensionIds;
    this.rpcTimeoutMs = options.rpcTimeoutMs;

    this.slots = new BrowserSlotManager({
      onSlotDisconnect: (slot) => {
        if (this.selectedBrowserId === slot.id) {
          this.selectedBrowserId = undefined;
        }
        for (const listener of [...this.disconnectListeners]) {
          try {
            listener(slot.id);
          } catch {
            // Ignore listener errors.
          }
        }
      },
    });
  }

  handleExtensionSocket(ws: WebSocket, origin?: string): void {
    const match = origin ? CHROME_EXT_ORIGIN_ID_RE.exec(origin) : null;
    const expectedExtensionId = match?.[1];

    const conn = new ExtensionConnection({
      ws,
      port: this.port,
      identity: this.identity,
      allowedExtensionIds: this.allowedExtensionIds,
      expectedExtensionId,
      rpcTimeoutMs: this.rpcTimeoutMs,
    });

    conn.once("hello", () => {
      this.slots.attachConnection(conn);
    });
  }

  handleCdpSocket(ws: WebSocket, reqUrl: URL): void {
    const requestedBrowserId = reqUrl.searchParams.get("browserId");
    const slot = requestedBrowserId
      ? this.slots.activeSlots.get(requestedBrowserId)
      : this.pickActiveSlot();

    if (!slot || !slot.bridge) {
      ws.close(1008, "No matching browser slot available");
      return;
    }

    const bridge = slot.bridge;
    const detachClient = bridge.attachClient((msg) => sendJson(ws, msg));

    ws.on("message", (raw) => {
      const parsed = safeJsonParse(raw);
      if (!isCdpRequest(parsed)) {
        return;
      }
      void bridge.handleClientMessage(parsed).then((resp) => {
        sendJson(ws, resp);
      });
    });

    ws.once("close", () => {
      detachClient();
    });
  }

  private pickActiveSlot(): BrowserSlot | undefined {
    if (this.selectedBrowserId) {
      const selected = this.slots.activeSlots.get(this.selectedBrowserId);
      if (selected && selected.connected) {
        return selected;
      }
    }

    let bestReady: BrowserSlot | undefined;
    let bestAny: BrowserSlot | undefined;
    for (const slot of this.slots.activeSlots.values()) {
      if (!slot.connected) {
        continue;
      }
      if (!bestAny || (slot.lastFocusedAt ?? 0) >= (bestAny.lastFocusedAt ?? 0)) {
        bestAny = slot;
      }
      if (slot.pairing === "paired" && !slot.paused) {
        if (!bestReady || (slot.lastFocusedAt ?? 0) >= (bestReady.lastFocusedAt ?? 0)) {
          bestReady = slot;
        }
      }
    }
    return bestReady ?? bestAny;
  }

  private ensureSlotReady(slot: BrowserSlot): void {
    if (!slot.connected || !slot.connection) {
      throw new StepError(`Browser "${slot.label ?? slot.id}" is disconnected.`);
    }
    if (slot.pairing === "rejected") {
      throw new StepError(
        "Browser extension pairing was rejected. Open the Zed Browser MCP extension popup in Chrome and click Allow.",
      );
    }
    if (slot.pairing !== "paired") {
      throw new StepError(pairingRequiredMessage(slot.connection.pairingCodeValue));
    }
    if (slot.paused) {
      throw new StepError(
        "Browser extension is paused. Open the Zed Browser MCP extension popup in Chrome and click Resume.",
      );
    }
  }

  unavailableReason(): string | undefined {
    const active = [...this.slots.activeSlots.values()].filter((s) => s.connected);
    if (active.length === 0) {
      return "No Chrome extension connected. Ensure the Zed Browser MCP extension is installed and enabled in Chrome.";
    }

    const slot = this.pickActiveSlot();
    if (!slot) {
      return "No Chrome extension connected. Ensure the Zed Browser MCP extension is installed and enabled in Chrome.";
    }
    if (slot.pairing === "rejected") {
      return "Browser extension pairing was rejected. Open the Zed Browser MCP extension popup in Chrome and click Allow.";
    }
    if (slot.pairing !== "paired") {
      return pairingRequiredMessage(slot.connection?.pairingCodeValue);
    }
    if (slot.paused) {
      return "Browser extension is paused. Open the Zed Browser MCP extension popup in Chrome and click Resume.";
    }
    return undefined;
  }

  browsers(): BrowserSelector {
    const activeSlot = this.pickActiveSlot();
    const list = (): BrowserInfo[] =>
      [...this.slots.activeSlots.values()].map((slot) =>
        slot.toBrowserInfo(slot.id === activeSlot?.id),
      );

    return {
      several: () => this.slots.activeSlots.size > 1,
      list,
      use: (target: string): BrowserInfo => {
        const chosen = this.slots.findSlotByTarget(target);
        if (!chosen) {
          throw new StepError(`Browser "${target}" not found.`);
        }
        this.selectedBrowserId = chosen.id;
        return chosen.toBrowserInfo(true);
      },
    };
  }

  async listTabs(): Promise<TabInfo[]> {
    const tabs: TabInfo[] = [];
    for (const slot of this.slots.activeSlots.values()) {
      if (!slot.connected || slot.pairing !== "paired" || slot.paused) {
        continue;
      }
      tabs.push(...slot.listTabInfos());
    }
    return tabs;
  }

  async currentTabId(): Promise<number | undefined> {
    const slot = this.pickActiveSlot();
    if (!slot || slot.pairing !== "paired" || slot.paused) {
      return undefined;
    }
    const tabs = slot.listTabInfos();
    if (tabs.length === 0) {
      return undefined;
    }
    return (tabs.find((t) => t.active) ?? tabs[0])?.id;
  }

  async createTab(url?: string, browserTarget?: string): Promise<TabInfo> {
    const slot = browserTarget
      ? this.slots.findSlotByTarget(browserTarget)
      : this.pickActiveSlot();
    if (!slot) {
      throw new StepError(
        browserTarget
          ? `Browser "${browserTarget}" not found.`
          : "No Chrome browser connected.",
      );
    }
    this.ensureSlotReady(slot);
    const snap = await slot.connection!.createTab(url, true);
    const info = this.slots.upsertSingleTab(slot, snap);
    slot.bridge?.syncTabs(slot.connection!.tabs);
    return info;
  }

  async selectTab(publicTabId: number): Promise<TabInfo> {
    const found = this.slots.findByPublicTabId(publicTabId);
    if (!found) {
      throw new StepError(`Tab ${publicTabId} not found.`);
    }
    const { slot, nativeTabId } = found;
    this.ensureSlotReady(slot);
    await slot.connection!.activateTab(nativeTabId);
    this.selectedBrowserId = slot.id;
    const info = slot.getTabInfoByNativeId(nativeTabId);
    if (!info) {
      throw new StepError(`Tab ${publicTabId} is no longer open.`);
    }
    return { ...info, active: true };
  }

  async closeTab(publicTabId?: number): Promise<void> {
    const targetId = publicTabId ?? (await this.currentTabId());
    if (targetId === undefined) {
      throw new StepError("No active browser tab to close.");
    }
    const found = this.slots.findByPublicTabId(targetId);
    if (!found) {
      throw new StepError(`Tab ${targetId} not found.`);
    }
    const { slot, nativeTabId } = found;
    this.ensureSlotReady(slot);
    await this.release(targetId);
    await slot.connection!.closeTab(nativeTabId);
    this.slots.removeSingleTab(slot, nativeTabId);
    if (slot.connection) {
      slot.bridge?.syncTabs(slot.connection.tabs);
    }
  }

  async release(publicTabId: number): Promise<void> {
    const found = this.slots.findByPublicTabId(publicTabId);
    if (!found) {
      return;
    }
    const { slot, nativeTabId } = found;
    const cached = slot.pageCache.get(nativeTabId);
    if (cached) {
      slot.pageCache.delete(nativeTabId);
      await cached.cdp.detach().catch(() => {});
    }
    await slot.bridge?.releaseTab(nativeTabId).catch(() => {});
  }

  private async ensurePlaywrightBrowser(slot: BrowserSlot): Promise<Browser> {
    if (slot.playwrightBrowser && slot.playwrightBrowser.isConnected()) {
      return slot.playwrightBrowser;
    }
    if (slot.playwrightConnecting) {
      return await slot.playwrightConnecting;
    }

    const endpoint = `ws://127.0.0.1:${this.port}/cdp?token=${encodeURIComponent(this.token)}&browserId=${encodeURIComponent(slot.id)}`;
    const connectPromise = chromium
      .connectOverCDP(endpoint, {
        isLocal: true,
        noDefaults: true,
      })
      .then((browser) => {
        slot.playwrightBrowser = browser;
        browser.once("disconnected", () => {
          if (slot.playwrightBrowser === browser) {
            slot.playwrightBrowser = undefined;
            slot.pageCache.clear();
          }
        });
        return browser;
      })
      .finally(() => {
        if (slot.playwrightConnecting === connectPromise) {
          slot.playwrightConnecting = undefined;
        }
      });

    slot.playwrightConnecting = connectPromise;
    return await connectPromise;
  }

  private async findPageForTargetId(
    browser: Browser,
    targetId: string,
    timeoutMs = 5000,
  ): Promise<{ page: Page; cdp: CDPSession }> {
    const context = browser.contexts()[0];
    if (!context) {
      throw new StepError("Playwright browser context is unavailable.");
    }

    const matchExisting = async (): Promise<{ page: Page; cdp: CDPSession } | undefined> => {
      for (const page of context.pages()) {
        if (page.isClosed()) {
          continue;
        }
        let session: CDPSession | undefined;
        try {
          session = await context.newCDPSession(page);
          const info = (await session.send("Target.getTargetInfo")) as {
            targetInfo?: { targetId?: string };
          };
          if (info?.targetInfo?.targetId === targetId) {
            return { page, cdp: session };
          }
          await session.detach().catch(() => {});
        } catch {
          await session?.detach().catch(() => {});
        }
      }
      return undefined;
    };

    const immediate = await matchExisting();
    if (immediate) {
      return immediate;
    }

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const remaining = Math.max(50, deadline - Date.now());
      await Promise.race([
        context.waitForEvent("page", { timeout: remaining }).catch(() => undefined),
        new Promise((r) => setTimeout(r, Math.min(50, remaining))),
      ]);
      const matched = await matchExisting();
      if (matched) {
        return matched;
      }
    }

    throw new StepError(`Timed out waiting for Playwright page for target ${targetId}.`);
  }

  async tab(publicTabId: number): Promise<TabContext> {
    const found = this.slots.findByPublicTabId(publicTabId);
    if (!found) {
      throw new StepError(`Tab ${publicTabId} not found.`);
    }
    const { slot, nativeTabId } = found;
    this.ensureSlotReady(slot);

    const info = slot.getTabInfoByNativeId(nativeTabId);
    if (!info) {
      throw new StepError(`Tab ${publicTabId} is no longer open.`);
    }

    const cached = slot.pageCache.get(nativeTabId);
    if (cached && !cached.page.isClosed() && slot.bridge?.isTabClaimed(nativeTabId)) {
      return { info, page: cached.page, cdp: cached.cdp };
    }

    const browser = await this.ensurePlaywrightBrowser(slot);
    if (!slot.bridge) {
      throw new StepError(`Bridge is unavailable for browser "${slot.label ?? slot.id}".`);
    }

    const { targetId } = await slot.bridge.claimTab(nativeTabId);
    const { page, cdp } = await this.findPageForTargetId(browser, targetId);

    slot.pageCache.set(nativeTabId, { page, cdp });
    page.once("close", () => {
      const current = slot.pageCache.get(nativeTabId);
      if (current?.page === page) {
        slot.pageCache.delete(nativeTabId);
      }
    });

    return { info, page, cdp };
  }

  async page(publicTabId: number): Promise<Page> {
    return (await this.tab(publicTabId)).page;
  }

  async cdp(publicTabId: number): Promise<CDPSession> {
    return (await this.tab(publicTabId)).cdp;
  }

  onBrowserDisconnect(listener: (browserId: string) => void): () => void {
    this.disconnectListeners.add(listener);
    return () => {
      this.disconnectListeners.delete(listener);
    };
  }

  async dispose(): Promise<void> {
    this.disconnectListeners.clear();
    await this.slots.dispose();
  }
}
