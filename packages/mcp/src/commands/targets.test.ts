import type { Locator, Page } from "playwright-core";
import { describe, expect, it, vi } from "vitest";
import { StepError } from "./output.js";
import { parseTarget, toLocator } from "./targets.js";

function createMockLocator(calls: string[]): Locator {
  const loc = {
    first: vi.fn(() => {
      calls.push("first()");
      return loc;
    }),
    last: vi.fn(() => {
      calls.push("last()");
      return loc;
    }),
    nth: vi.fn((index: number) => {
      calls.push(`nth(${index})`);
      return loc;
    }),
    filter: vi.fn((options?: Record<string, unknown>) => {
      calls.push(`filter(${JSON.stringify(options)})`);
      return loc;
    }),
    locator: vi.fn((selector: string) => {
      calls.push(`locator(${selector})`);
      return loc;
    }),
    getByRole: vi.fn((role: string, options?: Record<string, unknown>) => {
      calls.push(`getByRole(${role},${JSON.stringify(options ?? {})})`);
      return loc;
    }),
    getByLabel: vi.fn((text: string | RegExp, options?: Record<string, unknown>) => {
      calls.push(`getByLabel(${String(text)},${JSON.stringify(options ?? {})})`);
      return loc;
    }),
    getByText: vi.fn((text: string | RegExp, options?: Record<string, unknown>) => {
      calls.push(`getByText(${String(text)},${JSON.stringify(options ?? {})})`);
      return loc;
    }),
    getByPlaceholder: vi.fn((text: string | RegExp, options?: Record<string, unknown>) => {
      calls.push(`getByPlaceholder(${String(text)},${JSON.stringify(options ?? {})})`);
      return loc;
    }),
    getByTestId: vi.fn((testId: string | RegExp) => {
      calls.push(`getByTestId(${String(testId)})`);
      return loc;
    }),
  };
  return loc as unknown as Locator;
}

function createMockPage() {
  const calls: string[] = [];
  const page = {
    getByRef: vi.fn((ref: string) => {
      calls.push(`page.getByRef(${ref})`);
      return createMockLocator(calls);
    }),
    locator: vi.fn((selector: string) => {
      calls.push(`page.locator(${selector})`);
      return createMockLocator(calls);
    }),
    getByRole: vi.fn((role: string, options?: Record<string, unknown>) => {
      calls.push(`page.getByRole(${role},${JSON.stringify(options ?? {})})`);
      return createMockLocator(calls);
    }),
    getByLabel: vi.fn((text: string | RegExp, options?: Record<string, unknown>) => {
      calls.push(`page.getByLabel(${String(text)},${JSON.stringify(options ?? {})})`);
      return createMockLocator(calls);
    }),
    getByText: vi.fn((text: string | RegExp, options?: Record<string, unknown>) => {
      calls.push(`page.getByText(${String(text)},${JSON.stringify(options ?? {})})`);
      return createMockLocator(calls);
    }),
    getByPlaceholder: vi.fn((text: string | RegExp, options?: Record<string, unknown>) => {
      calls.push(`page.getByPlaceholder(${String(text)},${JSON.stringify(options ?? {})})`);
      return createMockLocator(calls);
    }),
    getByTestId: vi.fn((testId: string | RegExp) => {
      calls.push(`page.getByTestId(${String(testId)})`);
      return createMockLocator(calls);
    }),
  } as unknown as Page;

  return { page, calls };
}

describe("parseTarget", () => {
  it("parses main-frame and iframe aria refs", () => {
    expect(parseTarget("e12")).toEqual({ kind: "ref", ref: "e12" });
    expect(parseTarget("  f1e3  ")).toEqual({ kind: "ref", ref: "f1e3" });
  });

  it("parses chained Playwright locator expressions", () => {
    expect(parseTarget("getByRole('button', { name: 'Save' }).first()")).toEqual({
      kind: "locator",
      steps: [
        { method: "getByRole", args: ["button", { name: "Save" }] },
        { method: "first", args: [] },
      ],
    });

    expect(parseTarget('getByLabel("Email")')).toEqual({
      kind: "locator",
      steps: [{ method: "getByLabel", args: ["Email"] }],
    });

    expect(parseTarget("locator('div.card').nth(1)")).toEqual({
      kind: "locator",
      steps: [
        { method: "locator", args: ["div.card"] },
        { method: "nth", args: [1] },
      ],
    });
  });

  it("supports regexes, booleans, numbers, and filter({ has }) without eval", () => {
    const parsed = parseTarget(
      "getByRole('heading', { name: /welcome/i, level: 2 }).filter({ hasText: 'Home' }).last()",
    );
    expect(parsed.kind).toBe("locator");
    if (parsed.kind === "locator") {
      expect(parsed.steps).toHaveLength(3);
      expect(parsed.steps[0]?.method).toBe("getByRole");
      expect((parsed.steps[0]?.args[1] as { name: RegExp; level: number }).name).toBeInstanceOf(
        RegExp,
      );
      expect((parsed.steps[0]?.args[1] as { level: number }).level).toBe(2);
      expect(parsed.steps[1]).toEqual({ method: "filter", args: [{ hasText: "Home" }] });
      expect(parsed.steps[2]).toEqual({ method: "last", args: [] });
    }
  });

  it("parses bare CSS selectors", () => {
    expect(parseTarget("#login input")).toEqual({
      kind: "css",
      selector: "#login input",
    });
    expect(parseTarget('div[data-card="a"] > button.primary')).toEqual({
      kind: "css",
      selector: 'div[data-card="a"] > button.primary',
    });
  });

  it("rejects empty targets, unsafe methods, and malformed locator syntax", () => {
    expect(() => parseTarget("")).toThrow(StepError);
    expect(() => parseTarget("   ")).toThrow(StepError);
    expect(() => parseTarget("getByRole('button').evaluate('1+1')")).toThrow(StepError);
    expect(() => parseTarget("getByRole('button'")).toThrow(StepError);
    expect(() => parseTarget("locator('div').nth('one')")).toThrow(StepError);
    expect(() => parseTarget("getByRole('button') trailing")).toThrow(StepError);
  });
});

describe("toLocator", () => {
  it("resolves refs, chained Playwright locators, and CSS selectors", () => {
    const refMock = createMockPage();
    toLocator(refMock.page, parseTarget("e12"));
    toLocator(refMock.page, parseTarget("f1e3"));
    expect(refMock.calls).toEqual(["page.getByRef(e12)", "page.getByRef(f1e3)"]);

    const roleMock = createMockPage();
    toLocator(roleMock.page, parseTarget("getByRole('button', { name: 'Save' }).first()"));
    expect(roleMock.calls).toEqual([
      'page.getByRole(button,{"name":"Save"})',
      "first()",
    ]);

    const nthMock = createMockPage();
    toLocator(nthMock.page, parseTarget("locator('div.card').nth(1)"));
    expect(nthMock.calls).toEqual(["page.locator(div.card)", "nth(1)"]);

    const cssMock = createMockPage();
    toLocator(cssMock.page, parseTarget("#login input"));
    expect(cssMock.calls).toEqual(["page.locator(#login input)"]);
  });

  it("resolves nested filter({ has }) locators cleanly", () => {
    const { page, calls } = createMockPage();
    toLocator(page, parseTarget("locator('section').filter({ has: getByLabel(\"Email\") })"));
    expect(calls[0]).toBe("page.locator(section)");
    expect(calls[1]).toBe('page.getByLabel(Email,{})');
    expect(calls[2]).toMatch(/^filter\(/);
  });
});
