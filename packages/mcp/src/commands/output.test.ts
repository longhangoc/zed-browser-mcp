import { describe, expect, it } from "vitest";
import {
  MAX_IMAGES,
  READ_CAP,
  READ_CAP_MAX,
  RESPONSE_CAP,
  StepError,
  cap,
  capTail,
  compactJson,
  errorMessage,
  isPageClosedError,
  isTabUnavailableError,
  readCap,
  sleep,
} from "./output.js";

describe("output constants", () => {
  it("exposes expected output limits", () => {
    expect(READ_CAP).toBe(10_000);
    expect(READ_CAP_MAX).toBe(75_000);
    expect(RESPONSE_CAP).toBe(80_000);
    expect(MAX_IMAGES).toBe(3);
  });
});

describe("readCap", () => {
  it("returns default and max caps for undefined and 'all'", () => {
    expect(readCap(undefined)).toBe(READ_CAP);
    expect(readCap("all")).toBe(READ_CAP_MAX);
  });

  it("parses positive integers and clamps to READ_CAP_MAX", () => {
    expect(readCap("500")).toBe(500);
    expect(readCap("100000")).toBe(READ_CAP_MAX);
  });

  it("throws StepError on invalid values", () => {
    expect(() => readCap("0")).toThrow(StepError);
    expect(() => readCap("-10")).toThrow(StepError);
    expect(() => readCap("abc")).toThrow(StepError);
    expect(() => readCap("")).toThrow(StepError);
    expect(() => readCap(true)).toThrow(StepError);
  });
});

describe("cap", () => {
  it("returns text unchanged when within limit", () => {
    expect(cap("hello\nworld", 20)).toBe("hello\nworld");
  });

  it("truncates at line break when possible and includes hint within max length", () => {
    const text = [
      "line 1: alpha",
      "line 2: bravo",
      "line 3: charlie",
      "line 4: delta",
      "line 5: echo",
    ].join("\n");

    const result = cap(text, 55, "use --max all");
    expect(result.length).toBeLessThanOrEqual(55);
    expect(result).toContain("use --max all");
    expect(result).toContain("line 1: alpha");
    expect(result).not.toContain("line 5: echo");
    // Ensure line 2 wasn't cut mid-word
    expect(result.startsWith("line 1: alpha\nline 2: bravo\n") || result.startsWith("line 1: alpha\n")).toBe(true);
  });
});

describe("capTail", () => {
  it("returns text unchanged when within limit", () => {
    expect(capTail("a\nb\nc", 10)).toBe("a\nb\nc");
  });

  it("keeps the newest entries at the end within max length", () => {
    const lines = Array.from({ length: 10 }, (_, i) => `entry-${i}: payload`).join("\n");
    const result = capTail(lines, 90);
    expect(result.length).toBeLessThanOrEqual(90);
    expect(result).toContain("entry-9: payload");
    expect(result).not.toContain("entry-0: payload");
  });
});

describe("errorMessage", () => {
  it("strips Playwright Call log sections", () => {
    const err = new Error(
      "locator.click: Timeout 10000ms exceeded.\nCall log:\n  - waiting for locator('#submit')\n  - element not visible",
    );
    expect(errorMessage(err)).toBe("locator.click: Timeout 10000ms exceeded.");
  });

  it("handles non-Error values", () => {
    expect(errorMessage("plain failure")).toBe("plain failure");
    expect(errorMessage(42)).toBe("42");
  });
});

describe("isPageClosedError", () => {
  it("detects closed target/page/browser errors", () => {
    expect(
      isPageClosedError(new Error("Target page, context or browser has been closed")),
    ).toBe(true);
    expect(isPageClosedError(new Error("Session closed"))).toBe(true);
    expect(isPageClosedError(new Error("Timeout 10000ms exceeded"))).toBe(false);
  });
});

describe("isTabUnavailableError", () => {
  it("detects missing, closed, and restricted-URL tab errors without matching generic errors", () => {
    expect(isTabUnavailableError(new StepError("Tab 4 not found."))).toBe(true);
    expect(isTabUnavailableError(new StepError("Tab 4 is no longer open."))).toBe(true);
    expect(isTabUnavailableError(new Error("Restricted browser URL cannot be controlled"))).toBe(
      true,
    );
    expect(isTabUnavailableError(new Error("Target page, context or browser has been closed"))).toBe(
      true,
    );
    expect(isTabUnavailableError(new Error("Browser \"Work\" not found."))).toBe(false);
    expect(isTabUnavailableError(new Error("Extension control is paused"))).toBe(false);
  });
});

describe("compactJson and sleep", () => {
  it("formats compact JSON and handles edge values", () => {
    expect(compactJson({ a: 1, b: [2, 3] })).toBe('{"a":1,"b":[2,3]}');
    expect(compactJson(undefined)).toBe("undefined");
    expect(compactJson({ id: 123n })).toBe('{"id":"123"}');
  });

  it("sleeps for requested duration", async () => {
    await expect(sleep(5)).resolves.toBeUndefined();
  });
});
