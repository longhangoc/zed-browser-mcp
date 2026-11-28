import { EventEmitter } from "node:events";
import type { CDPSession, Dialog, Locator, Page } from "playwright-core";
import { describe, expect, it, vi } from "vitest";
import type { BrowserBackend, BrowserInfo, SessionIO, TabInfo } from "../contracts.js";
import { releaseAgentCdp, waitForCdpEvent } from "./cdp.js";
import { CommandEngine } from "./engine.js";
import { MAX_IMAGES, RESPONSE_CAP, StepError } from "./output.js";
import { createTabState } from "./tab-state.js";

function makeTinyJpeg(): Buffer {
  return Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00,
    0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x64, 0x00, 0x64, 0x01,
    0x01, 0x11, 0x00, 0xff, 0xd9,
  ]);
}

function createMockPage(overrides: Record<string, unknown> = {}) {
  const emitter = new EventEmitter();
  const locators = new Map<string, Locator>();

  const makeLocator = (selector: string): Locator => {
    const existing = locators.get(selector);
    if (existing) {
      return existing;
    }
    const loc = {
      first: vi.fn(() => loc),
      last: vi.fn(() => loc),
      nth: vi.fn(() => loc),
      filter: vi.fn(() => loc),
      waitFor: vi.fn().mockResolvedValue(undefined),
      count: vi.fn().mockResolvedValue(1),
      scrollIntoViewIfNeeded: vi.fn().mockResolvedValue(undefined),
      boundingBox: vi.fn().mockResolvedValue({ x: 10, y: 10, width: 40, height: 20 }),
      fill: vi.fn().mockResolvedValue(undefined),
      press: vi.fn().mockResolvedValue(undefined),
      check: vi.fn().mockResolvedValue(undefined),
      uncheck: vi.fn().mockResolvedValue(undefined),
      selectOption: vi.fn().mockResolvedValue([]),
      innerText: vi.fn().mockResolvedValue("body text"),
      inputValue: vi.fn().mockResolvedValue("input-val"),
      getAttribute: vi.fn().mockResolvedValue("attr-val"),
      setInputFiles: vi.fn().mockResolvedValue(undefined),
      screenshot: vi.fn().mockResolvedValue(makeTinyJpeg()),
      ariaSnapshot: vi.fn().mockResolvedValue('- button "OK" [ref=e1]'),
      evaluate: vi.fn().mockResolvedValue("el-eval-result"),
      page: vi.fn(),
    } as unknown as Locator;
    (loc.page as ReturnType<typeof vi.fn>).mockReturnValue(page);
    locators.set(selector, loc);
    return loc;
  };

  const page = Object.assign(emitter, {
    goto: vi.fn().mockResolvedValue(null),
    goBack: vi.fn().mockResolvedValue(null),
    goForward: vi.fn().mockResolvedValue(null),
    reload: vi.fn().mockResolvedValue(null),
    waitForLoadState: vi.fn().mockResolvedValue(undefined),
    waitForURL: vi.fn().mockResolvedValue(undefined),
    url: vi.fn(() => "https://example.com/"),
    title: vi.fn().mockResolvedValue("Example Page"),
    ariaSnapshot: vi
      .fn()
      .mockResolvedValue(
        '- document:\n  - generic:\n    - paragraph: Welcome\n  - button "Submit" [ref=e1]',
      ),
    screenshot: vi.fn().mockResolvedValue(makeTinyJpeg()),
    pdf: vi.fn().mockResolvedValue(Buffer.from("%PDF-1.4\n")),
    evaluate: vi.fn(async (fn: unknown) => {
      if (typeof fn === "function" && String(fn).includes("visibilityState")) {
        return "visible";
      }
      return "eval-result";
    }),
    locator: vi.fn((sel: string) => makeLocator(sel)),
    getByRef: vi.fn((ref: string) => makeLocator(`ref:${ref}`)),
    getByRole: vi.fn((role: string) => makeLocator(`role:${role}`)),
    getByLabel: vi.fn((label: string) => makeLocator(`label:${label}`)),
    getByText: vi.fn((text: string) => makeLocator(`text:${text}`)),
    getByPlaceholder: vi.fn((p: string) => makeLocator(`placeholder:${p}`)),
    getByTestId: vi.fn((id: string) => makeLocator(`testid:${id}`)),
    mouse: {
      click: vi.fn().mockResolvedValue(undefined),
      move: vi.fn().mockResolvedValue(undefined),
      down: vi.fn().mockResolvedValue(undefined),
      up: vi.fn().mockResolvedValue(undefined),
    },
    keyboard: {
      type: vi.fn().mockResolvedValue(undefined),
      press: vi.fn().mockResolvedValue(undefined),
    },
    ...overrides,
  }) as unknown as Page & EventEmitter & { locatorMap: Map<string, Locator> };

  page.locatorMap = locators;
  return page;
}

function createMockCdp() {
  const emitter = new EventEmitter();
  return Object.assign(emitter, {
    send: vi.fn().mockResolvedValue({}),
    detach: vi.fn().mockResolvedValue(undefined),
  }) as unknown as CDPSession & EventEmitter;
}

function createMockIO(files: Record<string, Buffer> = {}): SessionIO {
  return {
    readFile: vi.fn(async (p: string) => {
      if (p in files) {
        return files[p]!;
      }
      throw new Error("ENOENT");
    }),
    writeFile: vi.fn(async (p: string) => p),
  };
}

function createStubBackend(page: Page, cdp: CDPSession): BrowserBackend {
  const tabs: TabInfo[] = [
    {
      id: 1,
      browserId: "b1",
      windowId: 1,
      url: "https://example.com/",
      title: "Example Page",
      active: true,
    },
  ];
  const browsers: BrowserInfo[] = [
    {
      id: "b1",
      label: "Personal",
      connected: true,
      pairing: "paired",
      paused: false,
      tabCount: 1,
      active: true,
    },
  ];
  let activeTabId: number | undefined = 1;

  return {
    page: vi.fn(async () => page),
    tab: vi.fn(async (tabId: number) => ({
      info: tabs.find((t) => t.id === tabId) ?? tabs[0]!,
      page,
      cdp,
    })),
    cdp: vi.fn(async () => cdp),
    currentTabId: vi.fn(async () => activeTabId),
    listTabs: vi.fn(async () => tabs),
    createTab: vi.fn(async (url?: string) => {
      const newTab: TabInfo = {
        id: 2,
        browserId: "b1",
        windowId: 1,
        url: url ?? "about:blank",
        title: "New Tab",
        active: true,
      };
      tabs.push(newTab);
      activeTabId = 2;
      return newTab;
    }),
    selectTab: vi.fn(async (tabId: number) => {
      activeTabId = tabId;
      return tabs.find((t) => t.id === tabId) ?? tabs[0]!;
    }),
    closeTab: vi.fn(async () => {}),
    release: vi.fn(async () => {}),
    browsers: vi.fn(() => ({
      several: () => false,
      list: () => browsers,
      use: vi.fn(() => browsers[0]!),
    })),
    unavailableReason: vi.fn(() => undefined),
    onBrowserDisconnect: vi.fn(() => () => {}),
  };
}

describe("CommandEngine", () => {
  it("executes batch commands sequentially with ✓ lines and redacts secrets in fill/type", async () => {
    const page = createMockPage();
    const cdp = createMockCdp();
    const backend = createStubBackend(page, cdp);
    const engine = new CommandEngine(backend);
    const io = createMockIO();

    const res = await engine.execute(
      "sess-1",
      io,
      [],
      [
        "goto https://example.com",
        'fill #pw "super-secret"',
        'type "another-secret"',
        "click #login",
      ].join("\n"),
    );

    expect(res.isError).not.toBe(true);
    const text = res.content[0]?.type === "text" ? res.content[0].text : "";
    expect(text).toContain("✓ goto https://example.com");
    expect(text).toContain("✓ fill #pw");
    expect(text).toContain("✓ type");
    expect(text).toContain("✓ click #login");
    expect(text).not.toContain("super-secret");
    expect(text).not.toContain("another-secret");
    expect(page.locator("#pw").fill).toHaveBeenCalledWith("super-secret", expect.any(Object));
    expect(page.keyboard.type).toHaveBeenCalledWith("another-secret");
  });

  it("aborts pre-execution on syntax error without running step 1 or leaking secrets", async () => {
    const page = createMockPage();
    const cdp = createMockCdp();
    const backend = createStubBackend(page, cdp);
    const engine = new CommandEngine(backend);
    const io = createMockIO();

    const res = await engine.execute(
      "sess-1",
      io,
      [],
      ['fill #pw "my-secret"', 'click "unclosed'].join("\n"),
    );

    expect(res.isError).toBe(true);
    const text = res.content[0]?.type === "text" ? res.content[0].text : "";
    expect(text).toMatch(/Line 2/i);
    expect(text).not.toContain("my-secret");
    expect(page.locator).not.toHaveBeenCalled();
  });

  it("stops on first step error and redacts secret in failed fill error line", async () => {
    const page = createMockPage();
    const pwLoc = page.locator("#pw");
    (pwLoc.fill as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("Element is disabled"));
    const cdp = createMockCdp();
    const backend = createStubBackend(page, cdp);
    const engine = new CommandEngine(backend);
    const io = createMockIO();

    const res = await engine.execute(
      "sess-1",
      io,
      [],
      ["goto https://example.com", 'fill #pw "top-secret"', "click #submit"].join("\n"),
    );

    expect(res.isError).toBe(true);
    const text = res.content[0]?.type === "text" ? res.content[0].text : "";
    expect(text).toContain("✓ goto https://example.com");
    expect(text).toContain("fill #pw");
    expect(text).toContain("Element is disabled");
    expect(text).not.toContain("top-secret");
    expect(page.mouse.click).not.toHaveBeenCalled();
  });

  it("enforces RESPONSE_CAP and MAX_IMAGES = 3", async () => {
    const page = createMockPage();
    const hugeText = "x".repeat(RESPONSE_CAP + 5_000);
    (page.locator("body").innerText as ReturnType<typeof vi.fn>).mockResolvedValue(hugeText);
    const cdp = createMockCdp();
    const backend = createStubBackend(page, cdp);
    const engine = new CommandEngine(backend);
    const io = createMockIO();

    const shotRes = await engine.execute(
      "sess-1",
      io,
      [],
      ["screenshot", "screenshot", "screenshot", "screenshot"].join("\n"),
    );
    const images = shotRes.content.filter((c) => c.type === "image");
    expect(images).toHaveLength(MAX_IMAGES);

    const textRes = await engine.execute(
      "sess-1",
      io,
      [],
      ["get text --max all", "get text --max all"].join("\n"),
    );
    const bodyText = textRes.content[0]?.type === "text" ? textRes.content[0].text : "";
    expect(bodyText.length).toBeLessThanOrEqual(RESPONSE_CAP);
  });

  it("pauses batch on reactive dialog, blocks non-dialog commands, and resumes with accept/dismiss", async () => {
    const page = createMockPage();
    const cdp = createMockCdp();
    const backend = createStubBackend(page, cdp);
    const engine = new CommandEngine(backend);
    const io = createMockIO();

    let dialogAcceptedWith: string | undefined;
    let dismissed = false;
    (page.mouse.click as ReturnType<typeof vi.fn>).mockImplementation(() => {
      return new Promise<void>((resolve) => {
        const mockDialog = {
          type: () => "prompt",
          message: () => "Enter code",
          defaultValue: () => "",
          accept: vi.fn(async (promptText?: string) => {
            dialogAcceptedWith = promptText;
            resolve();
          }),
          dismiss: vi.fn(async () => {
            dismissed = true;
            resolve();
          }),
        } as unknown as Dialog;
        queueMicrotask(() => page.emit("dialog", mockDialog));
      });
    });

    const firstRes = await engine.execute(
      "sess-1",
      io,
      [],
      ["click #prompt-btn", "snapshot"].join("\n"),
    );

    expect(firstRes.isError).not.toBe(true);
    const firstText = firstRes.content[0]?.type === "text" ? firstRes.content[0].text : "";
    expect(firstText).toContain("prompt");
    expect(firstText).toContain("Enter code");
    expect(firstText).toContain("dialog accept");
    expect(page.ariaSnapshot).not.toHaveBeenCalled();

    const blockedRes = await engine.execute("sess-1", io, [], "snapshot");
    expect(blockedRes.isError).toBe(true);

    const resumeRes = await engine.execute("sess-1", io, [], 'dialog accept "42-secret"');
    expect(resumeRes.isError).not.toBe(true);
    expect(dialogAcceptedWith).toBe("42-secret");
    const resumeText = resumeRes.content[0]?.type === "text" ? resumeRes.content[0].text : "";
    expect(resumeText).toContain("✓ dialog accept");
    expect(resumeText).not.toContain("42-secret");

    const noDialogRes = await engine.execute("sess-1", io, [], "dialog dismiss");
    expect(noDialogRes.isError).toBe(true);

    await engine.execute("sess-1", io, [], "click #confirm-btn");
    const dismissRes = await engine.execute("sess-1", io, [], "dialog dismiss");
    expect(dismissRes.isError).not.toBe(true);
    expect(dismissed).toBe(true);
  });

  it("handles chained sequential dialogs without deadlocking dialog accept/dismiss", async () => {
    const page = createMockPage();
    const cdp = createMockCdp();
    const backend = createStubBackend(page, cdp);
    const engine = new CommandEngine(backend);
    const io = createMockIO();

    (page.mouse.click as ReturnType<typeof vi.fn>).mockImplementation(() => {
      return new Promise<void>((resolve) => {
        const dialog2 = {
          type: () => "confirm",
          message: () => "Second dialog",
          defaultValue: () => "",
          accept: vi.fn(async () => resolve()),
          dismiss: vi.fn(async () => resolve()),
        } as unknown as Dialog;

        const dialog1 = {
          type: () => "alert",
          message: () => "First dialog",
          defaultValue: () => "",
          accept: vi.fn(async () => {
            queueMicrotask(() => page.emit("dialog", dialog2));
          }),
          dismiss: vi.fn(async () => {
            queueMicrotask(() => page.emit("dialog", dialog2));
          }),
        } as unknown as Dialog;

        queueMicrotask(() => page.emit("dialog", dialog1));
      });
    });

    const step1Res = await engine.execute(
      "sess-1",
      io,
      [],
      ["click #chain", "snapshot"].join("\n"),
    );
    expect(step1Res.isError).not.toBe(true);
    const text1 = step1Res.content[0]?.type === "text" ? step1Res.content[0].text : "";
    expect(text1).toContain("First dialog");

    const step2Res = await engine.execute(
      "sess-1",
      io,
      [],
      ["dialog accept", "snapshot"].join("\n"),
    );
    expect(step2Res.isError).not.toBe(true);
    const text2 = step2Res.content[0]?.type === "text" ? step2Res.content[0].text : "";
    expect(text2).toContain("Second dialog");
    expect(page.ariaSnapshot).not.toHaveBeenCalled();

    const step3Res = await engine.execute("sess-1", io, [], "dialog dismiss");
    expect(step3Res.isError).not.toBe(true);
    const text3 = step3Res.content[0]?.type === "text" ? step3Res.content[0].text : "";
    expect(text3).toContain("✓ dialog dismiss");
  });

  it("does not re-execute eval expressions when a runtime error occurs", async () => {
    const page = createMockPage();
    let pageCalls = 0;
    let locatorCalls = 0;

    (page.evaluate as ReturnType<typeof vi.fn>).mockImplementation(
      async (fn: unknown, arg?: unknown) => {
        if (typeof fn === "function" && String(fn).includes("visibilityState")) {
          return "visible";
        }
        if (typeof fn === "function") {
          (globalThis as Record<string, unknown>).__incPage = () => {
            pageCalls += 1;
            throw new Error("boom-page");
          };
          try {
            return (fn as (source: string) => unknown)(arg as string);
          } finally {
            delete (globalThis as Record<string, unknown>).__incPage;
          }
        }
        return undefined;
      },
    );

    const cardLoc = page.locator("#card");
    (cardLoc.evaluate as ReturnType<typeof vi.fn>).mockImplementation(
      async (fn: (el: Element, source: string) => unknown, arg: string) => {
        (globalThis as Record<string, unknown>).__incLoc = () => {
          locatorCalls += 1;
          throw new Error("boom-locator");
        };
        try {
          return fn({} as Element, arg);
        } finally {
          delete (globalThis as Record<string, unknown>).__incLoc;
        }
      },
    );

    const cdp = createMockCdp();
    const backend = createStubBackend(page, cdp);
    const engine = new CommandEngine(backend);
    const io = createMockIO();

    const pageErrRes = await engine.execute("sess-1", io, [], 'eval "globalThis.__incPage()"');
    expect(pageErrRes.isError).toBe(true);
    expect(pageCalls).toBe(1);
    expect(pageErrRes.content[0]?.type === "text" ? pageErrRes.content[0].text : "").toContain(
      "boom-page",
    );

    const locErrRes = await engine.execute("sess-1", io, [], 'eval "globalThis.__incLoc()" #card');
    expect(locErrRes.isError).toBe(true);
    expect(locatorCalls).toBe(1);
    expect(locErrRes.content[0]?.type === "text" ? locErrRes.content[0].text : "").toContain(
      "boom-locator",
    );
  });

  it("supports console --errors, requests --static / --filter, and request <id> --body", async () => {
    const page = createMockPage();
    const cdp = createMockCdp();
    const backend = createStubBackend(page, cdp);
    const engine = new CommandEngine(backend);
    const io = createMockIO();

    await engine.execute("sess-1", io, [], "get url");

    page.emit("console", {
      type: () => "log",
      text: () => "info message",
      location: () => ({ url: "https://example.com", lineNumber: 1 }),
    });
    page.emit("console", {
      type: () => "error",
      text: () => "console failure",
      location: () => ({ url: "https://example.com", lineNumber: 2 }),
    });
    page.emit("pageerror", new Error("Uncaught boom"));

    const req1 = {
      method: () => "GET",
      url: () => "https://example.com/logo.png",
      resourceType: () => "image",
      headers: () => ({ accept: "image/png" }),
      postData: () => null,
    };
    const req2 = {
      method: () => "POST",
      url: () => "https://example.com/api/users",
      resourceType: () => "fetch",
      headers: () => ({ "content-type": "application/json" }),
      postData: () => '{"name":"Ada"}',
    };
    page.emit("request", req1);
    page.emit("response", {
      request: () => req1,
      status: () => 200,
      statusText: () => "OK",
      headers: () => ({ "content-type": "image/png" }),
      text: async () => "png-bytes",
    });
    page.emit("request", req2);
    page.emit("response", {
      request: () => req2,
      status: () => 201,
      statusText: () => "Created",
      headers: () => ({ "content-type": "application/json" }),
      text: async () => '{"id":99}',
    });

    const errRes = await engine.execute("sess-1", io, [], "console --errors");
    const errText = errRes.content[0]?.type === "text" ? errRes.content[0].text : "";
    expect(errText).toContain("console failure");
    expect(errText).toContain("Uncaught boom");
    expect(errText).not.toContain("info message");

    const reqListRes = await engine.execute("sess-1", io, [], 'requests --filter "users"');
    const reqListText = reqListRes.content[0]?.type === "text" ? reqListRes.content[0].text : "";
    expect(reqListText).toContain("POST");
    expect(reqListText).toContain("/api/users");
    expect(reqListText).not.toContain("logo.png");

    const reqStaticRes = await engine.execute("sess-1", io, [], "requests --static");
    const reqStaticText =
      reqStaticRes.content[0]?.type === "text" ? reqStaticRes.content[0].text : "";
    expect(reqStaticText).toContain("logo.png");

    const reqDetailRes = await engine.execute("sess-1", io, [], "request 2 --body");
    const reqDetailText =
      reqDetailRes.content[0]?.type === "text" ? reqDetailRes.content[0].text : "";
    expect(reqDetailText).toContain("https://example.com/api/users");
    expect(reqDetailText).toContain('{"id":99}');
  });

  it("gates cdp capability and supports cdp on/events/wait + cleanup on tab close", async () => {
    const page = createMockPage();
    const cdp = createMockCdp();
    (cdp.send as ReturnType<typeof vi.fn>).mockResolvedValue({ result: { value: 2 } });
    const backend = createStubBackend(page, cdp);
    const engine = new CommandEngine(backend);
    const io = createMockIO();

    const denied = await engine.execute("sess-1", io, [], 'cdp Runtime.evaluate {"expression":"1+1"}');
    expect(denied.isError).toBe(true);

    const helpWithoutCdp = await engine.execute("sess-1", io, [], "help");
    const helpNoCdpText =
      helpWithoutCdp.content[0]?.type === "text" ? helpWithoutCdp.content[0].text : "";
    expect(helpNoCdpText).not.toMatch(/cdp <Domain\.method>/);

    const allowed = await engine.execute(
      "sess-1",
      io,
      ["cdp"],
      [
        "cdp DOM.enable",
        'cdp Runtime.evaluate {"expression":"1+1"}',
        "cdp on Network.requestWillBeSent",
      ].join("\n"),
    );
    expect(allowed.isError).not.toBe(true);
    expect(cdp.send).toHaveBeenCalledWith("Runtime.evaluate", { expression: "1+1" });

    cdp.emit("Network.requestWillBeSent", { requestId: "r1", url: "https://example.com/a" });

    const eventsRes = await engine.execute(
      "sess-1",
      io,
      ["cdp"],
      "cdp events Network.requestWillBeSent",
    );
    const eventsText = eventsRes.content[0]?.type === "text" ? eventsRes.content[0].text : "";
    expect(eventsText).toContain("Network.requestWillBeSent");
    expect(eventsText).toContain("https://example.com/a");

    setTimeout(() => {
      cdp.emit("Page.loadEventFired", { timestamp: 123.4 });
    }, 10);
    const waitRes = await engine.execute(
      "sess-1",
      io,
      ["cdp"],
      "cdp wait Page.loadEventFired --timeout 2000",
    );
    expect(waitRes.isError).not.toBe(true);
    const waitText = waitRes.content[0]?.type === "text" ? waitRes.content[0].text : "";
    expect(waitText).toContain("123.4");

    const helpWithCdp = await engine.execute("sess-1", io, ["cdp"], "help cdp");
    const helpCdpText =
      helpWithCdp.content[0]?.type === "text" ? helpWithCdp.content[0].text : "";
    expect(helpCdpText).toContain("cdp");
    expect(helpCdpText).toContain("Domain.method");

    await engine.execute("sess-1", io, ["cdp"], "tab close 1");
    expect(cdp.send).toHaveBeenCalledWith("DOM.disable");
  });

  it("rejects unsubscribed cdp wait and detaches listener when releaseAgentCdp runs", async () => {
    const cdp = createMockCdp();
    const state = createTabState(1);
    state.cdp.session = cdp;

    const pending = waitForCdpEvent(state, "Network.loadingFinished", 5_000);
    expect(cdp.listenerCount("Network.loadingFinished")).toBe(1);

    await releaseAgentCdp(state);

    await expect(pending).rejects.toThrow("CDP session released.");
    expect(cdp.listenerCount("Network.loadingFinished")).toBe(0);
    expect(state.cdp.waiters).toHaveLength(0);
  });

  it("supports snapshot, find, get, eval, upload, tab, browser, and unavailability checks", async () => {
    const page = createMockPage();
    const cdp = createMockCdp();
    const backend = createStubBackend(page, cdp);
    const engine = new CommandEngine(backend);
    const io = createMockIO({ "doc.txt": Buffer.from("hello") });

    const res = await engine.execute(
      "sess-1",
      io,
      [],
      [
        "snapshot -i",
        'find "Submit"',
        "get url",
        "get title",
        "get value #email",
        "get count button",
        "get attr href e1",
        'eval "() => 1 + 1"',
        "upload #file doc.txt",
        "tab list",
        "tab new https://example.org",
        "browser list",
        "browser use Personal",
      ].join("\n"),
    );

    expect(res.isError).not.toBe(true);
    const text = res.content[0]?.type === "text" ? res.content[0].text : "";
    expect(text).toContain('button "Submit" [ref=e1]');
    expect(text).not.toContain("Welcome");
    expect(text).toContain("https://example.com/");
    expect(text).toContain("Example Page");
    expect(text).toContain("input-val");
    expect(text).toContain("attr-val");
    expect(text).toContain("eval-result");
    expect(text).toContain("Opened tab [2] https://example.org");
    expect(text).toContain("Personal");
    expect(page.locator("#file").setInputFiles).toHaveBeenCalledWith(
      [expect.objectContaining({ name: "doc.txt", mimeType: "text/plain" })],
      expect.any(Object),
    );

    (backend.unavailableReason as ReturnType<typeof vi.fn>).mockReturnValue(
      "Browser pairing required. Enter code 123 456.",
    );
    const blocked = await engine.execute("sess-1", io, [], "get url");
    expect(blocked.isError).toBe(true);
    expect(blocked.content[0]?.type === "text" ? blocked.content[0].text : "").toContain(
      "123 456",
    );

    const helpStillWorks = await engine.execute("sess-1", io, [], "help");
    expect(helpStillWorks.isError).not.toBe(true);
  });

  it("validates numeric and enum flags before executing", async () => {
    const page = createMockPage();
    const cdp = createMockCdp();
    const backend = createStubBackend(page, cdp);
    const engine = new CommandEngine(backend);
    const io = createMockIO();

    const badDepth = await engine.execute("sess-1", io, [], "snapshot --depth nope");
    expect(badDepth.isError).toBe(true);

    const badTimeout = await engine.execute("sess-1", io, [], "wait #btn --timeout 999999");
    expect(badTimeout.isError).toBe(true);

    const badScroll = await engine.execute("sess-1", io, [], "scroll sideways");
    expect(badScroll.isError).toBe(true);
  });

  it("evicts stale sessionTabs and recovers via currentTabId after external tab close before tabStates is populated", async () => {
    const page1 = createMockPage({ url: vi.fn(() => "https://one.example/") });
    const page2 = createMockPage({ url: vi.fn(() => "https://two.example/") });
    const cdp = createMockCdp();
    const backend = createStubBackend(page1, cdp);
    const liveTabs = new Map<number, { info: TabInfo; page: Page }>([
      [
        1,
        {
          info: {
            id: 1,
            browserId: "b1",
            windowId: 1,
            url: "https://one.example/",
            title: "One",
            active: true,
          },
          page: page1,
        },
      ],
      [
        2,
        {
          info: {
            id: 2,
            browserId: "b1",
            windowId: 1,
            url: "https://two.example/",
            title: "Two",
            active: false,
          },
          page: page2,
        },
      ],
    ]);
    let currentId: number | undefined = 1;

    (backend.listTabs as ReturnType<typeof vi.fn>).mockImplementation(async () =>
      [...liveTabs.values()].map((entry) => entry.info),
    );
    (backend.currentTabId as ReturnType<typeof vi.fn>).mockImplementation(async () => currentId);
    (backend.selectTab as ReturnType<typeof vi.fn>).mockImplementation(async (tabId: number) => {
      const entry = liveTabs.get(tabId);
      if (!entry) {
        throw new StepError(`Tab ${tabId} not found.`);
      }
      currentId = tabId;
      return entry.info;
    });
    (backend.tab as ReturnType<typeof vi.fn>).mockImplementation(async (tabId: number) => {
      const entry = liveTabs.get(tabId);
      if (!entry) {
        throw new StepError(`Tab ${tabId} not found.`);
      }
      return { info: entry.info, page: entry.page, cdp };
    });

    const engine = new CommandEngine(backend);
    const io = createMockIO();

    // Select tab 2 without running any requiresTab command (tabStates stays empty for tab 2)
    const selectRes = await engine.execute("sess-1", io, [], "tab select 2");
    expect(selectRes.isError).not.toBe(true);

    // Externally close tab 2 in Chrome; tab 1 becomes active
    liveTabs.delete(2);
    currentId = 1;

    // Next requiresTab command must evict stale sessionTabs[sess-1]=2 and immediately recover on tab 1
    const res = await engine.execute("sess-1", io, [], "get url");
    expect(res.isError).not.toBe(true);
    const text = res.content[0]?.type === "text" ? res.content[0].text : "";
    expect(text).toContain("https://one.example/");
    expect(backend.release).toHaveBeenCalledWith(2);
  });

  it("evicts stale sessionTabs on restricted-URL transition during tab() or command execution and when no fallback tab exists", async () => {
    const page1 = createMockPage({ url: vi.fn(() => "https://one.example/") });
    const page2 = createMockPage({ url: vi.fn(() => "https://two.example/") });
    const cdp = createMockCdp();
    const backend = createStubBackend(page1, cdp);
    let currentId: number | undefined = 2;
    let tab2Error: Error | undefined;

    (backend.currentTabId as ReturnType<typeof vi.fn>).mockImplementation(async () => currentId);
    (backend.tab as ReturnType<typeof vi.fn>).mockImplementation(async (tabId: number) => {
      if (tabId === 2) {
        if (tab2Error) {
          throw tab2Error;
        }
        return {
          info: {
            id: 2,
            browserId: "b1",
            windowId: 1,
            url: "https://two.example/",
            title: "Two",
            active: true,
          },
          page: page2,
          cdp,
        };
      }
      if (tabId === 1) {
        return {
          info: {
            id: 1,
            browserId: "b1",
            windowId: 1,
            url: "https://one.example/",
            title: "One",
            active: true,
          },
          page: page1,
          cdp,
        };
      }
      throw new StepError(`Tab ${tabId} not found.`);
    });

    const engine = new CommandEngine(backend);
    const io = createMockIO();

    // Populate sessionTabs via `tab new` (returns id 2)
    await engine.execute("sess-1", io, [], "tab new https://two.example/");

    // Case A: Tab 2 closes with no remaining tabs (`currentTabId` -> undefined)
    tab2Error = new StepError("Tab 2 is no longer open.");
    currentId = undefined;
    const noTabRes = await engine.execute("sess-1", io, [], "get url");
    expect(noTabRes.isError).toBe(true);
    expect(backend.release).toHaveBeenCalledWith(2);

    // Later tab 1 opens; sessionTabs must not stay wedged on tab 2
    currentId = 1;
    const tabCallsBefore = (backend.tab as ReturnType<typeof vi.fn>).mock.calls.length;
    const recoveredRes = await engine.execute("sess-1", io, [], "get url");
    expect(recoveredRes.isError).not.toBe(true);
    expect(
      (backend.tab as ReturnType<typeof vi.fn>).mock.calls
        .slice(tabCallsBefore)
        .map((c) => c[0]),
    ).toEqual([1]);

    // Case B: Already-bound tab 2 transitions to chrome://settings mid-command
    tab2Error = undefined;
    await engine.execute("sess-1", io, [], "tab select 2");
    await engine.execute("sess-1", io, [], "get url");
    (page2.ariaSnapshot as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error("Restricted browser URL cannot be controlled"),
    );
    const restrictedDuringRun = await engine.execute("sess-1", io, [], "snapshot");
    expect(restrictedDuringRun.isError).toBe(true);

    // sessionTabs must have been evicted so subsequent command resolves currentTabId (1) directly
    currentId = 1;
    const callsBeforeB = (backend.tab as ReturnType<typeof vi.fn>).mock.calls.length;
    const afterRestricted = await engine.execute("sess-1", io, [], "get url");
    expect(afterRestricted.isError).not.toBe(true);
    expect(
      (backend.tab as ReturnType<typeof vi.fn>).mock.calls
        .slice(callsBeforeB)
        .map((c) => c[0]),
    ).toEqual([1]);
  });

  it("reconcileTabs evicts sessionTabs entries set by tab new/select before tabStates is populated", async () => {
    const page1 = createMockPage({ url: vi.fn(() => "https://one.example/") });
    const page3 = createMockPage({ url: vi.fn(() => "https://three.example/") });
    const cdp = createMockCdp();
    const backend = createStubBackend(page1, cdp);

    let disconnectListener: ((browserId: string) => void) | undefined;
    (backend.onBrowserDisconnect as ReturnType<typeof vi.fn>).mockImplementation(
      (listener: (browserId: string) => void) => {
        disconnectListener = listener;
        return () => {
          disconnectListener = undefined;
        };
      },
    );

    let openTabs: TabInfo[] = [
      {
        id: 1,
        browserId: "b1",
        windowId: 1,
        url: "https://one.example/",
        title: "One",
        active: true,
      },
    ];
    let currentId: number | undefined = 1;

    (backend.listTabs as ReturnType<typeof vi.fn>).mockImplementation(async () => openTabs);
    (backend.currentTabId as ReturnType<typeof vi.fn>).mockImplementation(async () => currentId);
    (backend.tab as ReturnType<typeof vi.fn>).mockImplementation(async (tabId: number) => {
      if (tabId === 3) {
        return { info: openTabs[0]!, page: page3, cdp };
      }
      throw new StepError(`Tab ${tabId} not found.`);
    });

    const engine = new CommandEngine(backend);
    const io = createMockIO();

    // `tab new` sets sessionTabs[sess-1] = 2 without populating tabStates
    await engine.execute("sess-1", io, [], "tab new https://two.example/");

    // Browser b1 disconnects, leaving only tab 3 on another browser
    openTabs = [
      {
        id: 3,
        browserId: "b2",
        windowId: 1,
        url: "https://three.example/",
        title: "Three",
        active: true,
      },
    ];
    currentId = 3;

    expect(disconnectListener).toBeDefined();
    disconnectListener!("b1");
    await new Promise((r) => setTimeout(r, 15));

    expect(backend.release).toHaveBeenCalledWith(2);

    const res = await engine.execute("sess-1", io, [], "get url");
    expect(res.isError).not.toBe(true);
    expect(res.content[0]?.type === "text" ? res.content[0].text : "").toContain(
      "https://three.example/",
    );
    expect(backend.tab).not.toHaveBeenCalledWith(2);
  });
});
