import type { CDPSession, Page } from "playwright-core";
import { StepError } from "./output.js";

export const HIDDEN_TAB_MESSAGE =
  'This tab is hidden/backgrounded (document.visibilityState is "hidden") and cannot reliably render or receive focus. Activate it with `tab select` before running this command.';

const byTabId = new Map<number, CDPSession>();
const pageByTabId = new Map<number, Page>();
let byPage = new WeakMap<Page, CDPSession>();

export const hiddenTabs = {
  track(tabId: number, cdp: CDPSession, page?: Page): void {
    byTabId.set(tabId, cdp);
    const prevPage = pageByTabId.get(tabId);
    if (prevPage && prevPage !== page) {
      byPage.delete(prevPage);
      pageByTabId.delete(tabId);
    }
    if (page) {
      byPage.set(page, cdp);
      pageByTabId.set(tabId, page);
    }
  },

  bindPage(tabId: number, page: Page): void {
    const cdp = byTabId.get(tabId);
    if (!cdp) {
      return;
    }
    const prevPage = pageByTabId.get(tabId);
    if (prevPage && prevPage !== page) {
      byPage.delete(prevPage);
    }
    byPage.set(page, cdp);
    pageByTabId.set(tabId, page);
  },

  untrack(tabId: number): void {
    byTabId.delete(tabId);
    const page = pageByTabId.get(tabId);
    if (page) {
      byPage.delete(page);
      pageByTabId.delete(tabId);
    }
  },

  clear(): void {
    byTabId.clear();
    pageByTabId.clear();
    byPage = new WeakMap<Page, CDPSession>();
  },

  async ensureVisible(page: Page, tabId?: number): Promise<void> {
    const sessions: CDPSession[] = [];
    if (tabId !== undefined) {
      const session = byTabId.get(tabId);
      if (session) {
        sessions.push(session);
      }
    } else {
      const session = byPage.get(page);
      if (session) {
        sessions.push(session);
      } else {
        sessions.push(...byTabId.values());
      }
    }

    for (const cdp of sessions) {
      await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {});
    }

    const visibilityState = await page.evaluate(() => document.visibilityState);
    if (visibilityState === "hidden") {
      throw new StepError(HIDDEN_TAB_MESSAGE);
    }
  },
};
