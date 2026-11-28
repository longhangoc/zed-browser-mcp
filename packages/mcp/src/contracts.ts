import type { PairingStatus } from "@zed-browser-mcp/protocol";
import type { CDPSession, Page } from "playwright-core";

export type Capability = "cdp";

export interface SessionIO {
  readFile(path: string): Promise<Buffer>;
  writeFile(path: string, data: Uint8Array): Promise<string>;
}

export interface TabInfo {
  id: number;
  browserId: string;
  browserLabel?: string;
  windowId: number;
  url: string;
  title: string;
  active: boolean;
  incognito?: boolean;
}

export interface BrowserInfo {
  id: string;
  label?: string;
  connected: boolean;
  pairing: PairingStatus;
  paused: boolean;
  tabCount: number;
  active: boolean;
  lastFocusedAt?: number;
}

export interface TabContext {
  info: TabInfo;
  page: Page;
  cdp: CDPSession;
}

export interface BrowserSelector {
  several(): boolean;
  list(): BrowserInfo[];
  use(target: string): BrowserInfo;
}

export interface BrowserBackend {
  page(tabId: number): Promise<Page>;
  tab(tabId: number): Promise<TabContext>;
  cdp(tabId: number): Promise<CDPSession>;
  currentTabId(): Promise<number | undefined>;
  listTabs(): Promise<TabInfo[]>;
  createTab(url?: string, browser?: string): Promise<TabInfo>;
  selectTab(tabId: number): Promise<TabInfo>;
  closeTab(tabId?: number): Promise<void>;
  release(tabId: number): Promise<void>;
  browsers(): BrowserSelector;
  unavailableReason(): string | undefined;
  onBrowserDisconnect(listener: (browserId: string) => void): () => void;
}
