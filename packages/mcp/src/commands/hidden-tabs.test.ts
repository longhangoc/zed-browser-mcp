import type { CDPSession, Page } from "playwright-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HIDDEN_TAB_MESSAGE, hiddenTabs } from "./hidden-tabs.js";
import { StepError } from "./output.js";

afterEach(() => {
  hiddenTabs.clear();
});

describe("hiddenTabs", () => {
  it("enables focus emulation via tracked CDP and throws HIDDEN_TAB_MESSAGE if still hidden", async () => {
    const send = vi.fn().mockResolvedValue({});
    const cdp = { send } as unknown as CDPSession;
    const page = {
      evaluate: vi.fn().mockResolvedValue("hidden"),
    } as unknown as Page;

    hiddenTabs.track(101, cdp);

    await expect(hiddenTabs.ensureVisible(page)).rejects.toThrow(StepError);
    await expect(hiddenTabs.ensureVisible(page)).rejects.toThrow(HIDDEN_TAB_MESSAGE);
    expect(send).toHaveBeenCalledWith("Emulation.setFocusEmulationEnabled", {
      enabled: true,
    });
  });

  it("succeeds when focus emulation restores visible state", async () => {
    let visibilityState: DocumentVisibilityState = "hidden";
    const send = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "Emulation.setFocusEmulationEnabled" && params?.enabled === true) {
        visibilityState = "visible";
      }
      return {};
    });
    const cdp = { send } as unknown as CDPSession;
    const page = {
      evaluate: vi.fn(async () => visibilityState),
    } as unknown as Page;

    hiddenTabs.track(102, cdp);

    await expect(hiddenTabs.ensureVisible(page)).resolves.toBeUndefined();
    expect(send).toHaveBeenCalledWith("Emulation.setFocusEmulationEnabled", {
      enabled: true,
    });
  });

  it("checks visibilityState even when no tracked CDP session matches", async () => {
    const visiblePage = {
      evaluate: vi.fn().mockResolvedValue("visible"),
    } as unknown as Page;
    await expect(hiddenTabs.ensureVisible(visiblePage)).resolves.toBeUndefined();

    const hiddenPage = {
      evaluate: vi.fn().mockResolvedValue("hidden"),
    } as unknown as Page;
    await expect(hiddenTabs.ensureVisible(hiddenPage)).rejects.toThrow(HIDDEN_TAB_MESSAGE);
  });

  it("removes page-to-CDP association on untrack(tabId) and clear()", async () => {
    const send1 = vi.fn().mockResolvedValue({});
    const cdp1 = { send: send1 } as unknown as CDPSession;
    const page1 = {
      evaluate: vi.fn().mockResolvedValue("visible"),
    } as unknown as Page;

    hiddenTabs.track(201, cdp1, page1);
    hiddenTabs.untrack(201);

    await hiddenTabs.ensureVisible(page1);
    expect(send1).not.toHaveBeenCalled();

    const send2 = vi.fn().mockResolvedValue({});
    const cdp2 = { send: send2 } as unknown as CDPSession;
    const page2 = {
      evaluate: vi.fn().mockResolvedValue("visible"),
    } as unknown as Page;

    hiddenTabs.track(202, cdp2);
    hiddenTabs.bindPage(202, page2);
    hiddenTabs.clear();

    await hiddenTabs.ensureVisible(page2);
    expect(send2).not.toHaveBeenCalled();
  });
});
