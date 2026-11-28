import { describe, expect, it, vi } from "vitest";
import type { TabSnapshot } from "@zed-browser-mcp/protocol";
import { CdpBridge, type BridgeTransport, type CdpEvent } from "./bridge.js";

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeTab(id: number, url = `https://example.com/${id}`, title = `Tab ${id}`): TabSnapshot {
  return {
    id,
    windowId: 1,
    url,
    title,
    active: id === 1,
  };
}

function createMockTransport(overrides: Partial<BridgeTransport> = {}) {
  const sendCdpCalls: Array<{
    tabId: number;
    method: string;
    params?: Record<string, unknown>;
    sessionId?: string;
  }> = [];
  const attachCalls: number[] = [];
  const detachCalls: number[] = [];

  const transport: BridgeTransport = {
    attachTab: vi.fn(async (tabId: number) => {
      attachCalls.push(tabId);
      return { targetId: `target-${tabId}` };
    }),
    detachTab: vi.fn(async (tabId: number) => {
      detachCalls.push(tabId);
    }),
    sendCdp: vi.fn(async (tabId, method, params, sessionId) => {
      sendCdpCalls.push({ tabId, method, params, sessionId });
      if (method === "Target.getTargetInfo") {
        return {
          targetInfo: {
            targetId: `target-${tabId}`,
            type: "page",
            title: `Tab ${tabId}`,
            url: `https://example.com/${tabId}`,
            attached: true,
            canAccessOpener: false,
          },
        };
      }
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: {
              id: `frame-${tabId}`,
              loaderId: "loader-1",
              url: `https://example.com/${tabId}`,
              domainAndRegistry: "example.com",
              securityOrigin: "https://example.com",
              mimeType: "text/html",
            },
          },
        };
      }
      return {};
    }),
    createTab: vi.fn(async (url?: string) => makeTab(99, url ?? "about:blank")),
    closeTab: vi.fn(async () => {}),
    activateTab: vi.fn(async () => {}),
    getUserAgent: () => "Mozilla/5.0 TestChrome/131.0.0.0",
    ...overrides,
  };

  return { transport, sendCdpCalls, attachCalls, detachCalls };
}

describe("CdpBridge", () => {
  it("fires Target.targetCreated only for claimed tabs", async () => {
    const { transport, attachCalls } = createMockTransport();
    const bridge = new CdpBridge(transport);
    const events: CdpEvent[] = [];
    bridge.attachClient((msg) => {
      if ("method" in msg) {
        events.push(msg);
      }
    });

    // Sync two unclaimed tabs
    bridge.syncTabs([makeTab(1), makeTab(2)]);

    // Enabling target discovery must NOT emit Target.targetCreated for unclaimed tabs
    await bridge.handleClientMessage({
      id: 1,
      method: "Target.setDiscoverTargets",
      params: { discover: true },
    });

    const createdBeforeClaim = events.filter((e) => e.method === "Target.targetCreated");
    expect(createdBeforeClaim).toHaveLength(0);
    expect(attachCalls).toHaveLength(0);

    const targetsBefore = await bridge.handleClientMessage({
      id: 2,
      method: "Target.getTargets",
    });
    expect(targetsBefore.result).toEqual({ targetInfos: [] });

    // Claim only tab 1
    await bridge.claimTab(1);
    expect(attachCalls).toEqual([1]);

    const createdAfterClaim = events.filter((e) => e.method === "Target.targetCreated");
    expect(createdAfterClaim).toHaveLength(1);
    expect((createdAfterClaim[0]?.params as { targetInfo?: { targetId?: string } })?.targetInfo?.targetId).toBe(
      "target-1",
    );

    const targetsAfter = await bridge.handleClientMessage({
      id: 3,
      method: "Target.getTargets",
    });
    expect((targetsAfter.result as { targetInfos: Array<{ targetId: string }> }).targetInfos).toHaveLength(1);
  });

  it("holds Runtime.enable until Page.getFrameTree finishes on the same session", async () => {
    const frameTreeGate = createDeferred<unknown>();
    const order: string[] = [];

    const { transport } = createMockTransport({
      sendCdp: vi.fn(async (_tabId, method) => {
        order.push(`start:${method}`);
        if (method === "Page.getFrameTree") {
          return await frameTreeGate.promise;
        }
        return {};
      }),
    });

    const bridge = new CdpBridge(transport);
    const events: CdpEvent[] = [];
    bridge.attachClient((msg) => {
      if ("method" in msg) {
        events.push(msg);
      }
    });

    await bridge.handleClientMessage({
      id: 1,
      method: "Target.setAutoAttach",
      params: { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
    });
    bridge.syncTabs([makeTab(1)]);
    await bridge.claimTab(1);

    const attachEvent = events.find((e) => e.method === "Target.attachedToTarget");
    const sessionId = (attachEvent?.params as { sessionId: string }).sessionId;
    expect(sessionId).toBeTruthy();

    // Clear order recorded during claim
    order.length = 0;

    // Playwright fires Page.getFrameTree and Runtime.enable concurrently
    const frameTreePromise = bridge.handleClientMessage({
      id: 10,
      sessionId,
      method: "Page.getFrameTree",
    });
    const runtimePromise = bridge.handleClientMessage({
      id: 11,
      sessionId,
      method: "Runtime.enable",
    });

    // Give microtasks a turn: Runtime.enable must NOT have started yet
    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual(["start:Page.getFrameTree"]);

    // Resolve Page.getFrameTree -> Runtime.enable now runs
    frameTreeGate.resolve({
      frameTree: {
        frame: { id: "frame-1", url: "https://example.com/1" },
      },
    });

    const [frameRes, runtimeRes] = await Promise.all([frameTreePromise, runtimePromise]);
    expect(frameRes.error).toBeUndefined();
    expect(runtimeRes.error).toBeUndefined();
    expect(order).toEqual(["start:Page.getFrameTree", "start:Runtime.enable"]);
  });

  it("refuses Runtime.enable without calling transport if tab/session tears down while awaiting Page.getFrameTree", async () => {
    const frameTreeGate = createDeferred<unknown>();
    const sentMethods: string[] = [];

    const { transport } = createMockTransport({
      sendCdp: vi.fn(async (_tabId, method) => {
        sentMethods.push(method);
        if (method === "Page.getFrameTree") {
          return await frameTreeGate.promise;
        }
        return {};
      }),
    });

    const bridge = new CdpBridge(transport);
    const events: CdpEvent[] = [];
    bridge.attachClient((msg) => {
      if ("method" in msg) {
        events.push(msg);
      }
    });

    await bridge.handleClientMessage({
      id: 1,
      method: "Target.setAutoAttach",
      params: { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
    });
    bridge.syncTabs([makeTab(1)]);
    await bridge.claimTab(1);

    const sessionId = (
      events.find((e) => e.method === "Target.attachedToTarget")?.params as { sessionId: string }
    ).sessionId;

    sentMethods.length = 0;

    const frameTreePromise = bridge.handleClientMessage({
      id: 10,
      sessionId,
      method: "Page.getFrameTree",
    });
    const runtimePromise = bridge.handleClientMessage({
      id: 11,
      sessionId,
      method: "Runtime.enable",
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(sentMethods).toEqual(["Page.getFrameTree"]);

    // Tear down tab while Page.getFrameTree is still in-flight
    await bridge.releaseTab(1);

    frameTreeGate.resolve({
      frameTree: { frame: { id: "frame-1", url: "https://example.com/1" } },
    });

    const [, runtimeRes] = await Promise.all([frameTreePromise, runtimePromise]);
    expect(runtimeRes.error?.message).toMatch(/Session not found/);
    expect(sentMethods).toEqual(["Page.getFrameTree"]);
  });

  it("refcounts CDP domain enables per session so raw cdp session cannot disable Playwright domains", async () => {
    const { transport, sendCdpCalls } = createMockTransport();
    const bridge = new CdpBridge(transport);
    const events: CdpEvent[] = [];
    bridge.attachClient((msg) => {
      if ("method" in msg) {
        events.push(msg);
      }
    });

    await bridge.handleClientMessage({
      id: 1,
      method: "Target.setAutoAttach",
      params: { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
    });
    bridge.syncTabs([makeTab(1)]);
    const { targetId } = await bridge.claimTab(1);

    const pwSessionId = (
      events.find((e) => e.method === "Target.attachedToTarget")?.params as { sessionId: string }
    ).sessionId;

    // Raw CDP session attaches to the same claimed target (like context.newCDPSession(page))
    const attachRaw = await bridge.handleClientMessage({
      id: 2,
      method: "Target.attachToTarget",
      params: { targetId, flatten: true },
    });
    const rawSessionId = (attachRaw.result as { sessionId: string }).sessionId;
    expect(rawSessionId).not.toBe(pwSessionId);

    sendCdpCalls.length = 0;

    // Playwright enables DOM and Page
    await bridge.handleClientMessage({ id: 3, sessionId: pwSessionId, method: "DOM.enable" });
    await bridge.handleClientMessage({ id: 4, sessionId: pwSessionId, method: "Page.enable" });
    expect(sendCdpCalls.map((c) => c.method)).toEqual(["DOM.enable", "Page.enable"]);

    // Raw CDP session also enables DOM and Page, then disables both on release
    await bridge.handleClientMessage({ id: 5, sessionId: rawSessionId, method: "DOM.enable" });
    await bridge.handleClientMessage({ id: 6, sessionId: rawSessionId, method: "Page.enable" });
    await bridge.handleClientMessage({ id: 7, sessionId: rawSessionId, method: "DOM.disable" });
    await bridge.handleClientMessage({ id: 8, sessionId: rawSessionId, method: "Page.disable" });
    // Also a stray disable without prior enable should not disable Playwright's domain
    await bridge.handleClientMessage({ id: 9, sessionId: rawSessionId, method: "DOM.disable" });

    expect(sendCdpCalls.filter((c) => c.method.endsWith(".disable"))).toHaveLength(0);

    // Only when Playwright itself disables DOM/Page should the disable reach the extension
    await bridge.handleClientMessage({ id: 10, sessionId: pwSessionId, method: "DOM.disable" });
    await bridge.handleClientMessage({ id: 11, sessionId: pwSessionId, method: "Page.disable" });
    expect(sendCdpCalls.filter((c) => c.method.endsWith(".disable")).map((c) => c.method)).toEqual([
      "DOM.disable",
      "Page.disable",
    ]);
  });

  it("auto-reattaches on transient detach and re-enables active domains, but does not reattach on canceled_by_user/paused/not_allowed", async () => {
    const { transport, attachCalls, sendCdpCalls } = createMockTransport();
    const bridge = new CdpBridge(transport);
    const events: CdpEvent[] = [];
    bridge.attachClient((msg) => {
      if ("method" in msg) {
        events.push(msg);
      }
    });

    await bridge.handleClientMessage({
      id: 1,
      method: "Target.setAutoAttach",
      params: { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
    });
    bridge.syncTabs([makeTab(1), makeTab(2), makeTab(3), makeTab(4)]);

    await bridge.claimTab(1);
    const session1 = (
      events.find((e) => e.method === "Target.attachedToTarget")?.params as { sessionId: string }
    ).sessionId;
    await bridge.handleClientMessage({ id: 2, sessionId: session1, method: "DOM.enable" });

    attachCalls.length = 0;
    sendCdpCalls.length = 0;

    // Transient detach (e.g. renderer swap / unknown reason) -> auto-reattach + re-enable DOM
    await bridge.handleExtensionDetach(1, "target_crash");
    expect(attachCalls).toEqual([1]);
    expect(sendCdpCalls.map((c) => c.method)).toContain("DOM.enable");
    expect(bridge.isTabClaimed(1)).toBe(true);
    expect(events.filter((e) => e.method === "Target.detachedFromTarget")).toHaveLength(0);

    // Terminal detaches must NOT auto-reattach
    for (const [tabId, reason] of [
      [2, "canceled_by_user"],
      [3, "paused"],
      [4, "not_allowed"],
    ] as const) {
      await bridge.claimTab(tabId);
      attachCalls.length = 0;
      const detachedBefore = events.filter((e) => e.method === "Target.detachedFromTarget").length;

      await bridge.handleExtensionDetach(tabId, reason);

      expect(attachCalls).toEqual([]);
      expect(bridge.isTabClaimed(tabId)).toBe(false);
      const detachedAfter = events.filter((e) => e.method === "Target.detachedFromTarget").length;
      expect(detachedAfter).toBe(detachedBefore + 1);
    }
  });
});
