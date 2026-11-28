import type { Locator, Page } from "playwright-core";
import { describe, expect, it, vi } from "vitest";
import { preparePointer } from "./actions.js";
import { StepError } from "./output.js";

describe("preparePointer", () => {
  it("returns the element center coordinates when visible and measurable", async () => {
    const page = {
      evaluate: vi.fn().mockResolvedValue("visible"),
    } as unknown as Page;
    const locator = {
      page: vi.fn(() => page),
      waitFor: vi.fn().mockResolvedValue(undefined),
      scrollIntoViewIfNeeded: vi.fn().mockResolvedValue(undefined),
      boundingBox: vi.fn().mockResolvedValue({ x: 10, y: 20, width: 100, height: 40 }),
    } as unknown as Locator;

    await expect(preparePointer(locator, "#submit")).resolves.toEqual({
      x: 60,
      y: 40,
    });
  });

  it("wraps Playwright boundingBox failures into StepError without Call log noise", async () => {
    const page = {
      evaluate: vi.fn().mockResolvedValue("visible"),
    } as unknown as Page;
    const timeoutErr = new Error(
      "locator.boundingBox: Timeout 10000ms exceeded.\nCall log:\n  - waiting for locator('#detached')",
    );
    const locator = {
      page: vi.fn(() => page),
      waitFor: vi.fn().mockResolvedValue(undefined),
      scrollIntoViewIfNeeded: vi.fn().mockResolvedValue(undefined),
      boundingBox: vi.fn().mockRejectedValue(timeoutErr),
    } as unknown as Locator;

    const promise = preparePointer(locator, "#detached");
    await expect(promise).rejects.toThrow(StepError);
    await expect(promise).rejects.toThrow('Target "#detached" did not become visible');
    await expect(promise).rejects.not.toThrow(/Call log:/);
  });

  it("rethrows page-closed errors from boundingBox without wrapping", async () => {
    const page = {
      evaluate: vi.fn().mockResolvedValue("visible"),
    } as unknown as Page;
    const closedErr = new Error("Target page, context or browser has been closed");
    const locator = {
      page: vi.fn(() => page),
      waitFor: vi.fn().mockResolvedValue(undefined),
      scrollIntoViewIfNeeded: vi.fn().mockResolvedValue(undefined),
      boundingBox: vi.fn().mockRejectedValue(closedErr),
    } as unknown as Locator;

    await expect(preparePointer(locator, "#btn")).rejects.toBe(closedErr);
  });
});
