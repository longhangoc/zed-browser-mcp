import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import {
  RELAY_PROTOCOL_VERSION,
  RelayCloseCode,
  SELF_BUILT_EXTENSION_ID,
  createPairingNonce,
  pairingCode,
  pairingCommitment,
  verifyWelcome,
  type DaemonMessage,
  type ExtensionMessage,
  type TabSnapshot,
  type WelcomeMessage,
} from "@zed-browser-mcp/protocol";
import { CommandEngine } from "../commands/engine.js";
import type { SessionIO } from "../contracts.js";
import { loadOrCreateIdentity } from "../daemon/identity.js";
import { AllowedExtensionIds } from "./extension-ids.js";
import { RelayServer } from "./server.js";
import { RelayBackend } from "./backend.js";
import { BrowserSlotManager, MAX_BROWSERS, MAX_REMEMBERED_SLOTS } from "./browser-slot.js";
import type { ExtensionConnection } from "./extension-connection.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zed-mcp-backend-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface MockExtensionHandle {
  ws: WebSocket;
  welcome: WelcomeMessage;
  pairingCodeValue?: string;
  cdpCalls: Array<{ method: string; params?: Record<string, unknown> }>;
  attachCalls: number[];
  closedTabIds: number[];
  sendState(
    tabs: TabSnapshot[],
    opts?: { pairing?: "unpaired" | "pending" | "paired" | "rejected"; paused?: boolean; label?: string },
  ): void;
  close(): Promise<void>;
  waitForClose(): Promise<number>;
}

async function connectMockExtension(
  port: number,
  browserId: string,
  options: {
    needPairing?: boolean;
    tabs?: TabSnapshot[];
    pairing?: "unpaired" | "pending" | "paired" | "rejected";
    paused?: boolean;
    label?: string;
    handleCommands?: boolean;
  } = {},
): Promise<MockExtensionHandle> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/extension`, {
    headers: { Origin: `chrome-extension://${SELF_BUILT_EXTENSION_ID}` },
  });

  const queue: DaemonMessage[] = [];
  const waiters: Array<(msg: DaemonMessage) => void> = [];
  let closedCode: number | undefined;
  const closeWaiters: Array<(code: number) => void> = [];
  const cdpCalls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const attachCalls: number[] = [];
  const closedTabIds: number[] = [];
  let handshakeComplete = false;

  ws.on("message", (raw) => {
    const msg = JSON.parse(raw.toString()) as DaemonMessage;
    if (!handshakeComplete) {
      const waiter = waiters.shift();
      if (waiter) {
        waiter(msg);
      } else {
        queue.push(msg);
      }
      return;
    }

    if (options.handleCommands) {
      if (msg.type === "attach") {
        attachCalls.push(msg.tabId);
        if (closedTabIds.includes(msg.tabId)) {
          ws.send(
            JSON.stringify({
              type: "attach",
              id: msg.id,
              tabId: msg.tabId,
              error: `No tab with given id ${msg.tabId}.`,
            } satisfies ExtensionMessage),
          );
          return;
        }
        ws.send(
          JSON.stringify({
            type: "attach",
            id: msg.id,
            tabId: msg.tabId,
            targetId: `target-${browserId}-${msg.tabId}`,
          } satisfies ExtensionMessage),
        );
      } else if (msg.type === "detach") {
        ws.send(
          JSON.stringify({
            type: "detach",
            id: msg.id,
            tabId: msg.tabId,
          } satisfies ExtensionMessage),
        );
      } else if (msg.type === "activateTab") {
        ws.send(
          JSON.stringify({
            type: "activateTab",
            id: msg.id,
            tabId: msg.tabId,
          } satisfies ExtensionMessage),
        );
      } else if (msg.type === "closeTab") {
        // Deliberately omit pushing a `state` message to simulate the 25 ms
        // STATE_DEBOUNCE_MS window in packages/extension/src/background.ts.
        closedTabIds.push(msg.tabId);
        ws.send(
          JSON.stringify({
            type: "closeTab",
            id: msg.id,
            tabId: msg.tabId,
          } satisfies ExtensionMessage),
        );
      } else if (msg.type === "cdp") {
        cdpCalls.push({ method: msg.method, params: msg.params });
        let result: unknown = {};
        if (msg.method === "Target.getTargetInfo") {
          result = {
            targetInfo: {
              targetId: `target-${browserId}-${msg.tabId}`,
              type: "page",
              title: "Mock Page",
              url: "https://example.com/",
              attached: true,
              canAccessOpener: false,
            },
          };
        } else if (msg.method === "Page.getFrameTree") {
          result = {
            frameTree: {
              frame: {
                id: `frame-${msg.tabId}`,
                loaderId: "loader-1",
                url: "https://example.com/",
                domainAndRegistry: "example.com",
                securityOrigin: "https://example.com",
                mimeType: "text/html",
              },
            },
          };
        } else if (msg.method === "Page.createIsolatedWorld") {
          result = { executionContextId: 2 };
        }
        ws.send(
          JSON.stringify({
            type: "cdp",
            id: msg.id,
            tabId: msg.tabId,
            result,
          } satisfies ExtensionMessage),
        );
      }
    }
  });

  ws.on("close", (code) => {
    closedCode = code;
    while (closeWaiters.length > 0) {
      closeWaiters.shift()!(code);
    }
  });

  function nextMessage(): Promise<DaemonMessage> {
    if (queue.length > 0) {
      return Promise.resolve(queue.shift()!);
    }
    return new Promise((resolve, reject) => {
      const onClose = (code: number) => reject(new Error(`WebSocket closed (${code})`));
      ws.once("close", onClose);
      waiters.push((msg) => {
        ws.off("close", onClose);
        resolve(msg);
      });
    });
  }

  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });

  const challenge = createPairingNonce();
  const hello: ExtensionMessage = {
    type: "hello",
    protocolVersion: RELAY_PROTOCOL_VERSION,
    challenge,
    extensionId: SELF_BUILT_EXTENSION_ID,
    browserId,
    userAgent: `Chrome/131 (${browserId})`,
  };
  ws.send(JSON.stringify(hello));

  const welcomeMsg = await nextMessage();
  if (welcomeMsg.type !== "welcome") {
    throw new Error(`Expected welcome, got ${welcomeMsg.type}`);
  }
  const verified = await verifyWelcome(welcomeMsg, challenge, port);
  if (!verified) {
    throw new Error("Welcome signature failed verification");
  }

  let derivedCode: string | undefined;
  if (options.needPairing) {
    const extNonce = createPairingNonce();
    ws.send(JSON.stringify({ type: "pairingNonce", extensionNonce: extNonce } satisfies ExtensionMessage));
    const reveal = await nextMessage();
    if (reveal.type !== "pairingReveal") {
      throw new Error(`Expected pairingReveal, got ${reveal.type}`);
    }
    const expectedCommitment = await pairingCommitment(reveal.daemonNonce);
    if (expectedCommitment !== welcomeMsg.pairingCommitment) {
      throw new Error("Commitment mismatch");
    }
    derivedCode = await pairingCode(welcomeMsg.publicKey, extNonce, reveal.daemonNonce);
  }

  handshakeComplete = true;

  const sendState = (
    tabs: TabSnapshot[],
    opts: { pairing?: "unpaired" | "pending" | "paired" | "rejected"; paused?: boolean; label?: string } = {},
  ) => {
    const stateMsg: ExtensionMessage = {
      type: "state",
      tabs,
      pairing: opts.pairing ?? options.pairing ?? (options.needPairing ? "pending" : "paired"),
      paused: opts.paused ?? options.paused ?? false,
      label: opts.label ?? options.label,
    };
    ws.send(JSON.stringify(stateMsg));
  };

  if (options.tabs !== undefined || options.needPairing) {
    sendState(options.tabs ?? []);
  }

  return {
    ws,
    welcome: welcomeMsg,
    pairingCodeValue: derivedCode,
    cdpCalls,
    attachCalls,
    closedTabIds,
    sendState,
    close: () =>
      new Promise((resolve) => {
        if (ws.readyState === WebSocket.CLOSED) {
          resolve();
          return;
        }
        ws.once("close", () => resolve());
        ws.close();
      }),
    waitForClose: () => {
      if (closedCode !== undefined) {
        return Promise.resolve(closedCode);
      }
      return new Promise((resolve) => closeWaiters.push(resolve));
    },
  };
}

async function setupHarness() {
  const home = makeTempDir();
  const identity = await loadOrCreateIdentity(home);
  const allowedExtensionIds = new AllowedExtensionIds();

  let backend!: RelayBackend;
  const server = new RelayServer({
    port: 0,
    allowedExtensionIds,
    onExtensionConnection: (ws, origin) => backend.handleExtensionSocket(ws, origin),
    onCdpConnection: (ws, url) => backend.handleCdpSocket(ws, url),
  });
  await server.start();

  backend = new RelayBackend({
    port: server.port,
    token: server.token,
    identity,
    allowedExtensionIds,
  });

  cleanups.push(async () => {
    await backend.dispose();
    await server.close();
  });

  return { server, backend };
}

describe("RelayBackend", () => {
  it("reports pairing required message with matching 6-digit code before Allow, then clears after paired", async () => {
    const { server, backend } = await setupHarness();

    expect(backend.unavailableReason()).toMatch(/extension/i);

    const ext = await connectMockExtension(server.port, "browser-pair-1", {
      needPairing: true,
      pairing: "pending",
      tabs: [{ id: 1, windowId: 1, url: "https://example.com", title: "Example", active: true }],
    });

    await new Promise((r) => setTimeout(r, 30));

    const reason = backend.unavailableReason();
    expect(reason).toBeDefined();
    expect(ext.pairingCodeValue).toMatch(/^\d{3} \d{3}$/);
    expect(reason).toContain(ext.pairingCodeValue!);

    ext.sendState(
      [{ id: 1, windowId: 1, url: "https://example.com", title: "Example", active: true }],
      { pairing: "paired" },
    );
    await new Promise((r) => setTimeout(r, 30));

    expect(backend.unavailableReason()).toBeUndefined();
    const tabs = await backend.listTabs();
    expect(tabs).toHaveLength(1);
    expect(tabs[0]?.id).toBe(1);
    await ext.close();
  });

  it("enforces MAX_BROWSERS = 8 active slots, rejects 9th with TOO_MANY_BROWSERS, and remembers up to 16 slots", async () => {
    const { server, backend } = await setupHarness();
    expect(MAX_BROWSERS).toBe(8);
    expect(MAX_REMEMBERED_SLOTS).toBe(16);

    const exts: MockExtensionHandle[] = [];
    for (let i = 1; i <= 8; i += 1) {
      const ext = await connectMockExtension(server.port, `browser-${i}`, {
        pairing: "paired",
        label: `Profile ${i}`,
        tabs: [{ id: 1, windowId: 1, url: `https://p${i}.example`, title: `P${i}`, active: true }],
      });
      exts.push(ext);
    }

    await new Promise((r) => setTimeout(r, 40));
    expect(backend.browsers().list()).toHaveLength(8);
    expect(backend.browsers().several()).toBe(true);

    const ninth = await connectMockExtension(server.port, "browser-9", { pairing: "paired" });
    const closeCode = await ninth.waitForClose();
    expect(closeCode).toBe(RelayCloseCode.TOO_MANY_BROWSERS);
    expect(backend.browsers().list()).toHaveLength(8);

    await exts[0]!.close();
    await new Promise((r) => setTimeout(r, 30));

    const ninthRetry = await connectMockExtension(server.port, "browser-9", {
      pairing: "paired",
      tabs: [{ id: 1, windowId: 1, url: "https://p9.example", title: "P9", active: true }],
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(backend.browsers().list()).toHaveLength(8);

    await ninthRetry.close();
    for (const e of exts.slice(1)) {
      await e.close();
    }
    await new Promise((r) => setTimeout(r, 30));

    // Connect and disconnect 17 more distinct browsers -> remembered LRU holds at most 16
    for (let i = 10; i <= 26; i += 1) {
      const e = await connectMockExtension(server.port, `browser-${i}`, {
        pairing: "paired",
        tabs: [{ id: 1, windowId: 1, url: `https://p${i}.example`, title: `P${i}`, active: true }],
      });
      await new Promise((r) => setTimeout(r, 15));
      await e.close();
      await new Promise((r) => setTimeout(r, 15));
    }

    // browser-10 was evicted (17th oldest), so reconnecting it with tab 1 gets native ID 1 if free
    // whereas browser-26 is remembered and keeps its mapped ID when URL matches.
    const reconnectRecent = await connectMockExtension(server.port, "browser-26", {
      pairing: "paired",
      tabs: [{ id: 1, windowId: 1, url: "https://p26.example", title: "P26", active: true }],
    });
    await new Promise((r) => setTimeout(r, 20));
    const recentTabs = await backend.listTabs();
    expect(recentTabs).toHaveLength(1);
    expect(recentTabs[0]?.id).toBeGreaterThanOrEqual(100_001);
    await reconnectRecent.close();
  });

  it("assigns collision-free public tab IDs (>= 100001) and preserves them across reconnects unless URL changed", async () => {
    const { server, backend } = await setupHarness();

    const ext1 = await connectMockExtension(server.port, "profile-a", {
      pairing: "paired",
      label: "Work",
      tabs: [{ id: 1, windowId: 1, url: "https://work.example", title: "Work", active: true }],
    });
    await new Promise((r) => setTimeout(r, 30));

    const ext2 = await connectMockExtension(server.port, "profile-b", {
      pairing: "paired",
      label: "Personal",
      tabs: [{ id: 1, windowId: 1, url: "https://personal.example", title: "Personal", active: true }],
    });
    await new Promise((r) => setTimeout(r, 30));

    const tabs = await backend.listTabs();
    const tabA = tabs.find((t) => t.browserId === "profile-a");
    const tabB = tabs.find((t) => t.browserId === "profile-b");

    expect(tabA?.id).toBe(1);
    expect(tabB?.id).toBeGreaterThanOrEqual(100_001);
    const assignedBId = tabB!.id;

    // Reconnect profile-b with the SAME URL -> preserves assigned public ID
    await ext2.close();
    await new Promise((r) => setTimeout(r, 30));

    const ext2SameUrl = await connectMockExtension(server.port, "profile-b", {
      pairing: "paired",
      label: "Personal",
      tabs: [{ id: 1, windowId: 1, url: "https://personal.example", title: "Personal", active: true }],
    });
    await new Promise((r) => setTimeout(r, 30));

    const tabsAfterSame = await backend.listTabs();
    const tabBSame = tabsAfterSame.find((t) => t.browserId === "profile-b");
    expect(tabBSame?.id).toBe(assignedBId);

    // Reconnect profile-b with a DIFFERENT URL -> allocates a fresh public ID
    await ext2SameUrl.close();
    await new Promise((r) => setTimeout(r, 30));

    const ext2ChangedUrl = await connectMockExtension(server.port, "profile-b", {
      pairing: "paired",
      label: "Personal",
      tabs: [{ id: 1, windowId: 1, url: "https://changed.example", title: "Changed", active: true }],
    });
    await new Promise((r) => setTimeout(r, 30));

    const tabsAfterChanged = await backend.listTabs();
    const tabBChanged = tabsAfterChanged.find((t) => t.browserId === "profile-b");
    expect(tabBChanged?.id).toBeGreaterThanOrEqual(100_001);
    expect(tabBChanged?.id).not.toBe(assignedBId);

    await ext1.close();
    await ext2ChangedUrl.close();
  });

  it("connects Playwright connectOverCDP (noDefaults: true) lazily to a claimed tab", async () => {
    const { server, backend } = await setupHarness();

    const ext = await connectMockExtension(server.port, "profile-pw", {
      pairing: "paired",
      handleCommands: true,
      tabs: [{ id: 1, windowId: 1, url: "https://example.com/", title: "Mock Page", active: true }],
    });
    await new Promise((r) => setTimeout(r, 30));

    // Before backend.tab(), no CDP commands have been sent (lazy tab claiming)
    expect(ext.cdpCalls).toHaveLength(0);

    const ctx = await backend.tab(1);
    expect(ctx.info.id).toBe(1);
    expect(ctx.page).toBeDefined();
    expect(ctx.cdp).toBeDefined();

    // Verify noDefaults: true did NOT send Emulation.setFocusEmulationEnabled during connectOverCDP
    expect(ext.cdpCalls.some((c) => c.method === "Emulation.setFocusEmulationEnabled")).toBe(false);
    expect(ext.cdpCalls.some((c) => c.method === "Page.getFrameTree")).toBe(true);

    await backend.release(1);
    await ext.close();
  });

  it("superseding or reconnecting a slot with active cached page/CDP session does not clobber the new bridge", async () => {
    // Part 1: Deterministic unit test for async detach race in BrowserSlotManager.cleanupLiveResources
    const manager = new BrowserSlotManager();
    let resolveDetach!: () => void;
    const detachPending = new Promise<void>((r) => {
      resolveDetach = r;
    });

    const makeFakeConn = (browserId: string) => {
      const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
      return {
        browserId,
        userAgent: "Chrome/131",
        pairing: "paired" as const,
        paused: false,
        label: "Test",
        tabs: [{ id: 1, windowId: 1, url: "https://example.com", title: "Example", active: true }],
        isOpen: true,
        closeWith: vi.fn(),
        on(ev: string, fn: (...args: unknown[]) => void) {
          const list = listeners.get(ev) ?? [];
          list.push(fn);
          listeners.set(ev, list);
          return this;
        },
        emit(ev: string, ...args: unknown[]) {
          for (const fn of listeners.get(ev) ?? []) {
            fn(...args);
          }
        },
      } as unknown as ExtensionConnection;
    };

    const conn1 = makeFakeConn("slot-race");
    const slot = manager.attachConnection(conn1)!;
    const oldBridge = slot.bridge!;
    const oldBrowserClose = vi.fn(async () => {});
    slot.playwrightBrowser = { close: oldBrowserClose } as never;
    slot.pageCache.set(1, {
      page: {} as never,
      cdp: { detach: vi.fn(() => detachPending) } as never,
    });

    // Supersede with conn2 while old cdp.detach() will remain pending across microtasks
    const conn2 = makeFakeConn("slot-race");
    manager.attachConnection(conn2);
    const newBridge = slot.bridge;
    expect(newBridge).not.toBeNull();
    expect(newBridge).not.toBe(oldBridge);

    // Put a new cached page onto the superseded slot and resolve old cdp.detach()
    slot.pageCache.set(1, {
      page: {} as never,
      cdp: { detach: vi.fn(async () => {}) } as never,
    });
    resolveDetach();
    await new Promise((r) => setTimeout(r, 20));

    // New bridge, new pageCache, and old browser cleanup must not interfere with the new connection
    expect(slot.bridge).toBe(newBridge);
    expect(slot.pageCache.size).toBe(1);
    expect(oldBrowserClose).toHaveBeenCalledTimes(1);

    // Part 2: End-to-end RelayBackend supersede with active Playwright page/CDP session
    const { server, backend } = await setupHarness();
    const ext1 = await connectMockExtension(server.port, "profile-supersede", {
      pairing: "paired",
      handleCommands: true,
      tabs: [{ id: 1, windowId: 1, url: "https://example.com/", title: "Mock Page", active: true }],
    });
    await new Promise((r) => setTimeout(r, 30));

    const ctx1 = await backend.tab(1);
    expect(ctx1.info.id).toBe(1);

    const ext2 = await connectMockExtension(server.port, "profile-supersede", {
      pairing: "paired",
      handleCommands: true,
      tabs: [{ id: 1, windowId: 1, url: "https://example.com/", title: "Mock Page", active: true }],
    });
    expect(await ext1.waitForClose()).toBe(RelayCloseCode.SUPERSEDED);
    await new Promise((r) => setTimeout(r, 30));

    const ctx2 = await backend.tab(1);
    expect(ctx2.info.id).toBe(1);
    expect(ctx2.page).not.toBe(ctx1.page);

    await ext2.close();
  });

  it("optimistically removes closed tabs in RelayBackend.closeTab so `tab close\\ntab list` and `tab close\\nsnapshot` batches see fresh state", async () => {
    const { server, backend } = await setupHarness();

    const ext = await connectMockExtension(server.port, "profile-close-batch", {
      pairing: "paired",
      handleCommands: true,
      tabs: [
        { id: 1, windowId: 1, url: "https://one.example/", title: "One", active: false },
        { id: 2, windowId: 1, url: "https://two.example/", title: "Two", active: true },
        { id: 3, windowId: 1, url: "https://three.example/", title: "Three", active: false },
      ],
    });
    await new Promise((r) => setTimeout(r, 30));

    const io: SessionIO = {
      readFile: async () => {
        throw new Error("ENOENT");
      },
      writeFile: async (p) => p,
    };

    const realTab = backend.tab.bind(backend);
    vi.spyOn(backend, "tab").mockImplementation(async (tabId: number) => {
      const ctx = await realTab(tabId);
      vi.spyOn(ctx.page, "ariaSnapshot").mockResolvedValue('- button "Ready" [ref=e1]');
      return ctx;
    });

    const engine = new CommandEngine(backend);

    // Batch 1: `snapshot` (claims active tab 2), then `tab close`, then `tab list`
    const listBatchRes = await engine.execute(
      "sess-close",
      io,
      [],
      ["snapshot", "tab close", "tab list"].join("\n"),
    );
    expect(listBatchRes.isError).not.toBe(true);
    const listText = listBatchRes.content[0]?.type === "text" ? listBatchRes.content[0].text : "";
    expect(ext.closedTabIds).toEqual([2]);
    expect(listText).toContain("[1]");
    expect(listText).toContain("[3]");
    expect(listText).not.toContain("[2]");
    expect(backend.browsers().list()[0]?.tabCount).toBe(2);

    // Batch 2: `tab close` (tab 1, now first fallback active) followed immediately by `snapshot` on remaining tab 3
    const snapBatchRes = await engine.execute(
      "sess-close",
      io,
      [],
      ["tab close", "snapshot"].join("\n"),
    );
    expect(snapBatchRes.isError).not.toBe(true);
    const snapText = snapBatchRes.content[0]?.type === "text" ? snapBatchRes.content[0].text : "";
    expect(snapText).toContain('button "Ready" [ref=e1]');
    expect(ext.closedTabIds).toEqual([2, 1]);
    expect(ext.attachCalls).toEqual([2, 3]);
    expect(await backend.currentTabId()).toBe(3);

    // Closing the final tab leaves no tabs and `tab close\nsnapshot` fails cleanly without attaching closed tab 3
    const emptyBatchRes = await engine.execute(
      "sess-close",
      io,
      [],
      ["tab close", "snapshot"].join("\n"),
    );
    expect(emptyBatchRes.isError).toBe(true);
    const emptyText = emptyBatchRes.content[0]?.type === "text" ? emptyBatchRes.content[0].text : "";
    expect(emptyText).toContain("No active browser tab");
    expect(ext.attachCalls).toEqual([2, 3]);

    await engine.dispose();
    await ext.close();
  });
});
