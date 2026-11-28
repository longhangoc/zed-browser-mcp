import type { Locator, Page } from "playwright-core";
import { hiddenTabs } from "./hidden-tabs.js";
import { errorMessage, isPageClosedError, sleep, StepError } from "./output.js";
import { describeTarget, parseTarget, toLocator, type Target } from "./targets.js";

export const ACTION_TIMEOUT_MS = 10_000;
export const FIND_TIMEOUT_MS = 5_000;
export const NAVIGATION_STEP_MS = 15_000;

export interface Point {
  x: number;
  y: number;
}

export async function resolveOne(page: Page, target: Target | string): Promise<Locator> {
  const parsed = typeof target === "string" ? parseTarget(target) : target;
  const label = describeTarget(parsed);
  const locator = toLocator(page, parsed);

  try {
    await locator.first().waitFor({ state: "attached", timeout: FIND_TIMEOUT_MS });
  } catch (err) {
    if (isPageClosedError(err)) {
      throw err;
    }
    throw new StepError(`Target not found: ${label}`, { cause: err });
  }

  const count = await locator.count();
  if (count === 0) {
    throw new StepError(`Target not found: ${label}`);
  }
  if (count > 1) {
    throw new StepError(
      `Target "${label}" matched ${count} elements; narrow the selector or append .first() / .nth(0).`,
    );
  }

  return locator;
}

export async function preparePointer(locator: Locator, source: string): Promise<Point> {
  const page = typeof locator.page === "function" ? locator.page() : undefined;
  if (page) {
    await hiddenTabs.ensureVisible(page);
  }

  let box: Awaited<ReturnType<Locator["boundingBox"]>>;
  try {
    await locator.waitFor({ state: "visible", timeout: ACTION_TIMEOUT_MS });
    await locator.scrollIntoViewIfNeeded({ timeout: ACTION_TIMEOUT_MS });
    box = await locator.boundingBox({ timeout: ACTION_TIMEOUT_MS });
  } catch (err) {
    if (err instanceof StepError || isPageClosedError(err)) {
      throw err;
    }
    throw new StepError(`Target "${source}" did not become visible: ${errorMessage(err)}`, {
      cause: err,
    });
  }

  if (!box || box.width <= 0 || box.height <= 0) {
    throw new StepError(`Target "${source}" is not visible or has zero bounding box.`);
  }

  return {
    x: box.x + box.width / 2,
    y: box.y + box.height / 2,
  };
}

export async function click(
  page: Page,
  point: Point,
  options?: Parameters<Page["mouse"]["click"]>[2],
): Promise<void> {
  await page.mouse.click(point.x, point.y, options);
}

export async function hover(page: Page, point: Point): Promise<void> {
  await page.mouse.move(point.x, point.y);
}

export async function drag(
  page: Page,
  from: Point,
  to: Point,
  steps = 10,
): Promise<void> {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps });
  await page.mouse.up();
}

export async function waitForLoad(page: Page, timeoutMs = NAVIGATION_STEP_MS): Promise<void> {
  await page.waitForLoadState("domcontentloaded", { timeout: timeoutMs });
  await page.waitForLoadState("load", { timeout: Math.min(timeoutMs, 5_000) }).catch((err) => {
    if (isPageClosedError(err)) {
      throw err;
    }
  });
}

export async function withSettle<T>(page: Page, action: () => Promise<T>): Promise<T> {
  const result = await action();
  try {
    await page.waitForLoadState("domcontentloaded", { timeout: 2_000 });
    await page.waitForLoadState("load", { timeout: 1_000 }).catch(() => {});
  } catch {
    // Action may have closed the page or left a long-lived load pending.
  }
  await sleep(50);
  return result;
}
