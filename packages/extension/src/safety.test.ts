import { describe, expect, it } from "vitest";
import { SELF_BUILT_EXTENSION_ID } from "@zed-browser-mcp/protocol";
import {
  EXPECTED_EXTENSION_ID,
  MANIFEST_PUBLIC_KEY,
  deriveExtensionIdFromPublicKey,
} from "./extension-key.js";
import {
  canExecuteControlCommand,
  filterControllableTabs,
  isRestrictedUrl,
  isTabAllowedForControl,
} from "./safety.js";

describe("extension key & ID derivation", () => {
  it("derives deterministic 32-char a-p extension ID matching protocol SELF_BUILT_EXTENSION_ID", async () => {
    const derived = await deriveExtensionIdFromPublicKey(MANIFEST_PUBLIC_KEY);
    expect(derived).toMatch(/^[a-p]{32}$/);
    expect(derived).toBe(EXPECTED_EXTENSION_ID);
    expect(derived).toBe(SELF_BUILT_EXTENSION_ID);
  });
});

describe("safety guards", () => {
  it("blocks privileged browser schemes while allowing about:blank and normal web URLs", () => {
    expect(isRestrictedUrl("chrome://settings")).toBe(true);
    expect(isRestrictedUrl("CHROME://extensions")).toBe(true);
    expect(isRestrictedUrl("chrome-extension://abc/popup.html")).toBe(true);
    expect(isRestrictedUrl("chrome-untrusted://terminal")).toBe(true);
    expect(isRestrictedUrl("devtools://devtools/bundled/inspector.html")).toBe(true);
    expect(isRestrictedUrl("edge://settings")).toBe(true);
    expect(isRestrictedUrl("about:config")).toBe(true);
    expect(isRestrictedUrl("about:srcdoc")).toBe(true);
    expect(isRestrictedUrl("javascript:alert(1)")).toBe(true);
    expect(isRestrictedUrl("")).toBe(true);
    expect(isRestrictedUrl(undefined)).toBe(true);

    expect(isRestrictedUrl("about:blank")).toBe(false);
    expect(isRestrictedUrl("  ABOUT:BLANK  ")).toBe(false);
    expect(isRestrictedUrl("https://example.com")).toBe(false);
    expect(isRestrictedUrl("http://127.0.0.1:3000/app")).toBe(false);
    expect(isRestrictedUrl("file:///tmp/page.html")).toBe(false);
  });

  it("filters restricted URLs and enforces allowIncognito flag on tabs", () => {
    const tabs = [
      { id: 1, url: "https://example.com", incognito: false },
      { id: 2, url: "chrome://settings", incognito: false },
      { id: 3, url: "chrome-extension://abcdefghijklmnopabcdefghijklmnop/popup.html", incognito: false },
      { id: 4, url: "devtools://devtools", incognito: false },
      { id: 5, url: "about:blank", incognito: false },
      { id: 6, url: "about:config", incognito: false },
      { id: 7, url: "https://secret.example.com", incognito: true },
      { id: 8, url: "chrome://flags", incognito: true },
      { id: 9, url: "", pendingUrl: "https://pending.example.com", incognito: false },
    ];

    const withoutIncognito = filterControllableTabs(tabs, false);
    expect(withoutIncognito.map((t) => t.id)).toEqual([1, 5, 9]);

    const withIncognito = filterControllableTabs(tabs, true);
    expect(withIncognito.map((t) => t.id)).toEqual([1, 5, 7, 9]);
  });

  it("refuses control commands unless paired and unpaused", () => {
    expect(canExecuteControlCommand({ pairing: "paired", paused: false })).toBe(true);

    expect(canExecuteControlCommand({ pairing: "unpaired", paused: false })).toBe(false);
    expect(canExecuteControlCommand({ pairing: "pending", paused: false })).toBe(false);
    expect(canExecuteControlCommand({ pairing: "rejected", paused: false })).toBe(false);
    expect(canExecuteControlCommand({ pairing: "paired", paused: true })).toBe(false);
  });

  it("validates per-tab control eligibility with clear rejection reasons", () => {
    const webTab = { id: 10, url: "https://example.com", incognito: false };
    const incognitoTab = { id: 11, url: "https://example.com", incognito: true };
    const restrictedTab = { id: 12, url: "chrome://settings", incognito: false };

    expect(
      isTabAllowedForControl(webTab, false, { pairing: "paired", paused: false }),
    ).toEqual({ ok: true });

    expect(
      isTabAllowedForControl(webTab, false, { pairing: "pending", paused: false }).ok,
    ).toBe(false);
    expect(
      isTabAllowedForControl(webTab, false, { pairing: "paired", paused: true }).ok,
    ).toBe(false);
    expect(
      isTabAllowedForControl(incognitoTab, false, { pairing: "paired", paused: false }).ok,
    ).toBe(false);
    expect(
      isTabAllowedForControl(incognitoTab, true, { pairing: "paired", paused: false }),
    ).toEqual({ ok: true });
    expect(
      isTabAllowedForControl(restrictedTab, true, { pairing: "paired", paused: false }).ok,
    ).toBe(false);
  });
});
