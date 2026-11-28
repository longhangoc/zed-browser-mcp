import type { Browser, CDPSession, Page } from "playwright-core";
import {
  RelayCloseCode,
  type CdpEventMessage,
  type DetachMessage,
  type PairingStatus,
  type TabOpenedMessage,
  type TabSnapshot,
} from "@zed-browser-mcp/protocol";
import type { BrowserInfo, TabInfo } from "../contracts.js";
import { CdpBridge, type BridgeTransport } from "./bridge.js";
import type { ExtensionConnection } from "./extension-connection.js";

export const MAX_BROWSERS = 8;
export const MAX_REMEMBERED_SLOTS = 16;
export const COLLISION_TAB_ID_START = 100_001;

export interface TabMapping {
  publicTabId: number;
  url: string;
}

export interface CachedTabPage {
  page: Page;
  cdp: CDPSession;
}

export class BrowserSlot {
  readonly id: string;
  connection: ExtensionConnection | null = null;
  bridge: CdpBridge | null = null;
  connected = false;
  label?: string;
  lastFocusedAt?: number;
  pairing: PairingStatus = "unpaired";
  paused = false;

  readonly activeTabMappings = new Map<number, TabMapping>();
  readonly reconnectMappings = new Map<number, TabMapping>();
  readonly publicToNative = new Map<number, number>();
  readonly pageCache = new Map<number, CachedTabPage>();

  playwrightBrowser?: Browser;
  playwrightConnecting?: Promise<Browser>;

  constructor(id: string) {
    this.id = id;
  }

  toBrowserInfo(isActive: boolean): BrowserInfo {
    return {
      id: this.id,
      ...(this.label !== undefined ? { label: this.label } : {}),
      connected: this.connected,
      pairing: this.pairing,
      paused: this.paused,
      tabCount: this.connection?.tabs.length ?? 0,
      active: isActive,
      ...(this.lastFocusedAt !== undefined ? { lastFocusedAt: this.lastFocusedAt } : {}),
    };
  }

  listTabInfos(): TabInfo[] {
    if (!this.connection) {
      return [];
    }
    const result: TabInfo[] = [];
    for (const tab of this.connection.tabs) {
      const mapping = this.activeTabMappings.get(tab.id);
      if (!mapping) {
        continue;
      }
      result.push({
        id: mapping.publicTabId,
        browserId: this.id,
        ...(this.label !== undefined ? { browserLabel: this.label } : {}),
        windowId: tab.windowId,
        url: tab.url,
        title: tab.title,
        active: tab.active,
        ...(tab.incognito !== undefined ? { incognito: tab.incognito } : {}),
      });
    }
    return result;
  }

  getTabInfoByNativeId(nativeTabId: number): TabInfo | undefined {
    const tab = this.connection?.tabs.find((t) => t.id === nativeTabId);
    const mapping = this.activeTabMappings.get(nativeTabId);
    if (!tab || !mapping) {
      return undefined;
    }
    return {
      id: mapping.publicTabId,
      browserId: this.id,
      ...(this.label !== undefined ? { browserLabel: this.label } : {}),
      windowId: tab.windowId,
      url: tab.url,
      title: tab.title,
      active: tab.active,
      ...(tab.incognito !== undefined ? { incognito: tab.incognito } : {}),
    };
  }
}

export class BrowserSlotManager {
  readonly activeSlots = new Map<string, BrowserSlot>();
  readonly rememberedSlots = new Map<string, BrowserSlot>();
  private readonly usedPublicTabIds = new Map<number, { browserId: string; nativeTabId: number }>();
  private nextCollisionId = COLLISION_TAB_ID_START;

  constructor(
    private readonly callbacks: {
      onSlotState?: (slot: BrowserSlot) => void;
      onSlotDisconnect?: (slot: BrowserSlot) => void;
    } = {},
  ) {}

  private allocatePublicId(browserId: string, nativeTabId: number): number {
    if (
      nativeTabId > 0 &&
      nativeTabId < COLLISION_TAB_ID_START &&
      !this.usedPublicTabIds.has(nativeTabId)
    ) {
      this.usedPublicTabIds.set(nativeTabId, { browserId, nativeTabId });
      return nativeTabId;
    }
    return this.allocateCollisionId(browserId, nativeTabId);
  }

  private allocateCollisionId(browserId: string, nativeTabId: number): number {
    while (this.usedPublicTabIds.has(this.nextCollisionId)) {
      this.nextCollisionId += 1;
    }
    const assigned = this.nextCollisionId;
    this.nextCollisionId += 1;
    this.usedPublicTabIds.set(assigned, { browserId, nativeTabId });
    return assigned;
  }

  private releasePublicId(browserId: string, publicTabId: number): void {
    const owner = this.usedPublicTabIds.get(publicTabId);
    if (owner && owner.browserId === browserId) {
      this.usedPublicTabIds.delete(publicTabId);
    }
  }

  attachConnection(connection: ExtensionConnection): BrowserSlot | null {
    const browserId = connection.browserId;
    if (!browserId) {
      connection.closeWith(RelayCloseCode.PROTOCOL_ERROR, "Missing browserId");
      return null;
    }

    let slot = this.activeSlots.get(browserId);
    if (slot) {
      const previous = slot.connection;
      this.moveActiveToReconnect(slot);
      void this.cleanupLiveResources(slot);
      slot.connection = null;
      if (previous && previous !== connection) {
        previous.closeWith(RelayCloseCode.SUPERSEDED, "Superseded by newer extension connection");
      }
    } else {
      const remembered = this.rememberedSlots.get(browserId);
      if (this.activeSlots.size >= MAX_BROWSERS) {
        connection.closeWith(
          RelayCloseCode.TOO_MANY_BROWSERS,
          `Maximum of ${MAX_BROWSERS} concurrent browsers reached`,
        );
        return null;
      }
      if (remembered) {
        this.rememberedSlots.delete(browserId);
        slot = remembered;
      } else {
        slot = new BrowserSlot(browserId);
      }
      this.activeSlots.set(browserId, slot);
    }

    slot.connection = connection;
    slot.connected = true;
    slot.pairing = connection.pairing;
    slot.paused = connection.paused;
    slot.label = connection.label;
    slot.lastFocusedAt = connection.lastFocusedAt;

    const transport: BridgeTransport = {
      attachTab: (tabId) => connection.attach(tabId),
      detachTab: (tabId) => connection.detach(tabId),
      sendCdp: (tabId, method, params, sessionId) =>
        connection.sendCdp(tabId, method, params, sessionId),
      createTab: (url) => connection.createTab(url, true),
      closeTab: (tabId) => connection.closeTab(tabId),
      activateTab: (tabId) => connection.activateTab(tabId),
      getUserAgent: () => connection.userAgent,
      canAutoReattach: () =>
        connection.isOpen && connection.pairing === "paired" && !connection.paused,
    };

    const bridge = new CdpBridge(transport);
    slot.bridge = bridge;

    connection.on("state", () => {
      if (slot.connection !== connection) {
        return;
      }
      slot.pairing = connection.pairing;
      slot.paused = connection.paused;
      if (connection.label !== undefined) {
        slot.label = connection.label;
      }
      if (connection.lastFocusedAt !== undefined) {
        slot.lastFocusedAt = connection.lastFocusedAt;
      }
      this.syncSlotTabs(slot, connection.tabs, connection.pairing === "paired");
      bridge.syncTabs(connection.tabs);
      this.callbacks.onSlotState?.(slot);
    });

    connection.on("cdpEvent", (msg: CdpEventMessage) => {
      if (slot.connection !== connection) {
        return;
      }
      bridge.handleExtensionCdpEvent(msg.tabId, msg.method, msg.params, msg.sessionId);
    });

    connection.on("detach", (msg: DetachMessage) => {
      if (slot.connection !== connection) {
        return;
      }
      void bridge.handleExtensionDetach(msg.tabId, msg.reason);
    });

    connection.on("tabOpened", (msg: TabOpenedMessage) => {
      if (slot.connection !== connection) {
        return;
      }
      this.upsertSingleTab(slot, msg.tab);
      bridge.syncTabs(connection.tabs);
    });

    connection.on("close", () => {
      if (slot.connection !== connection) {
        return;
      }
      this.disconnectSlot(slot);
    });

    return slot;
  }

  upsertSingleTab(slot: BrowserSlot, tab: TabSnapshot): TabInfo {
    if (slot.connection) {
      const existingIdx = slot.connection.tabs.findIndex((t) => t.id === tab.id);
      if (existingIdx >= 0) {
        slot.connection.tabs[existingIdx] = tab;
      } else {
        slot.connection.tabs.push(tab);
      }
    }
    this.syncSlotTabs(slot, slot.connection?.tabs ?? [tab], slot.pairing === "paired");
    return slot.getTabInfoByNativeId(tab.id)!;
  }

  removeSingleTab(slot: BrowserSlot, nativeTabId: number): void {
    if (!slot.connection) {
      return;
    }
    slot.connection.tabs = slot.connection.tabs.filter((t) => t.id !== nativeTabId);
    this.syncSlotTabs(slot, slot.connection.tabs, slot.pairing === "paired");
  }

  private syncSlotTabs(slot: BrowserSlot, tabs: TabSnapshot[], pruneReconnect: boolean): void {
    const seenNative = new Set<number>();

    for (const tab of tabs) {
      seenNative.add(tab.id);
      const active = slot.activeTabMappings.get(tab.id);
      if (active) {
        active.url = tab.url;
        continue;
      }

      const prev = slot.reconnectMappings.get(tab.id);
      if (prev) {
        slot.reconnectMappings.delete(tab.id);
        const owner = this.usedPublicTabIds.get(prev.publicTabId);
        const canReuseId =
          prev.url === tab.url && (!owner || owner.browserId === slot.id);
        if (canReuseId) {
          this.usedPublicTabIds.set(prev.publicTabId, {
            browserId: slot.id,
            nativeTabId: tab.id,
          });
          slot.activeTabMappings.set(tab.id, {
            publicTabId: prev.publicTabId,
            url: tab.url,
          });
          slot.publicToNative.set(prev.publicTabId, tab.id);
          continue;
        }
        this.releasePublicId(slot.id, prev.publicTabId);
        const freshId = this.allocateCollisionId(slot.id, tab.id);
        slot.activeTabMappings.set(tab.id, {
          publicTabId: freshId,
          url: tab.url,
        });
        slot.publicToNative.set(freshId, tab.id);
        continue;
      }

      const publicTabId = this.allocatePublicId(slot.id, tab.id);
      slot.activeTabMappings.set(tab.id, {
        publicTabId,
        url: tab.url,
      });
      slot.publicToNative.set(publicTabId, tab.id);
    }

    for (const [nativeTabId, mapping] of [...slot.activeTabMappings.entries()]) {
      if (!seenNative.has(nativeTabId)) {
        slot.activeTabMappings.delete(nativeTabId);
        slot.publicToNative.delete(mapping.publicTabId);
        this.releasePublicId(slot.id, mapping.publicTabId);
        slot.pageCache.delete(nativeTabId);
      }
    }

    if (pruneReconnect || tabs.length > 0) {
      for (const [nativeTabId, mapping] of [...slot.reconnectMappings.entries()]) {
        if (!seenNative.has(nativeTabId)) {
          slot.reconnectMappings.delete(nativeTabId);
          this.releasePublicId(slot.id, mapping.publicTabId);
        }
      }
    }
  }

  private moveActiveToReconnect(slot: BrowserSlot): void {
    for (const [nativeTabId, mapping] of slot.activeTabMappings) {
      slot.reconnectMappings.set(nativeTabId, { ...mapping });
    }
    slot.activeTabMappings.clear();
    slot.publicToNative.clear();
  }

  private async cleanupLiveResources(slot: BrowserSlot): Promise<void> {
    const cachedPages = [...slot.pageCache.values()];
    slot.pageCache.clear();

    const bridge = slot.bridge;
    slot.bridge = null;

    const browser = slot.playwrightBrowser;
    slot.playwrightBrowser = undefined;
    slot.playwrightConnecting = undefined;

    if (bridge) {
      bridge.dispose();
    }
    for (const cached of cachedPages) {
      await cached.cdp.detach().catch(() => {});
    }
    if (browser) {
      await browser.close().catch(() => {});
    }
  }

  private disconnectSlot(slot: BrowserSlot): void {
    this.activeSlots.delete(slot.id);
    slot.connected = false;
    slot.connection = null;
    this.moveActiveToReconnect(slot);
    void this.cleanupLiveResources(slot);

    this.rememberedSlots.delete(slot.id);
    this.rememberedSlots.set(slot.id, slot);

    while (this.rememberedSlots.size > MAX_REMEMBERED_SLOTS) {
      const oldestKey = this.rememberedSlots.keys().next().value;
      if (!oldestKey) {
        break;
      }
      const evicted = this.rememberedSlots.get(oldestKey);
      this.rememberedSlots.delete(oldestKey);
      if (evicted) {
        for (const mapping of evicted.reconnectMappings.values()) {
          this.releasePublicId(evicted.id, mapping.publicTabId);
        }
        evicted.reconnectMappings.clear();
      }
    }

    this.callbacks.onSlotDisconnect?.(slot);
  }

  findByPublicTabId(publicTabId: number): { slot: BrowserSlot; nativeTabId: number } | undefined {
    for (const slot of this.activeSlots.values()) {
      const nativeTabId = slot.publicToNative.get(publicTabId);
      if (nativeTabId !== undefined) {
        return { slot, nativeTabId };
      }
    }
    return undefined;
  }

  findSlotByTarget(target: string): BrowserSlot | undefined {
    const exactId = this.activeSlots.get(target);
    if (exactId) {
      return exactId;
    }
    const lower = target.toLowerCase();
    for (const slot of this.activeSlots.values()) {
      if (slot.label && slot.label.toLowerCase() === lower) {
        return slot;
      }
    }
    for (const slot of this.activeSlots.values()) {
      if (slot.id.toLowerCase() === lower || slot.id.toLowerCase().startsWith(lower)) {
        return slot;
      }
    }
    return undefined;
  }

  async dispose(): Promise<void> {
    for (const slot of [...this.activeSlots.values()]) {
      const conn = slot.connection;
      slot.connection = null;
      slot.connected = false;
      this.activeSlots.delete(slot.id);
      await this.cleanupLiveResources(slot);
      if (conn) {
        conn.closeWith(RelayCloseCode.SERVER_SHUTDOWN, "Server shutting down");
      }
    }
    this.rememberedSlots.clear();
    this.usedPublicTabIds.clear();
  }
}
