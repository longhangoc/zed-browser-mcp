import type { PairingStatus } from "@zed-browser-mcp/protocol";

export interface ControllableTabInput {
  id?: number;
  url?: string;
  pendingUrl?: string;
  incognito?: boolean;
}

export interface ControlStateInput {
  pairing: PairingStatus;
  paused: boolean;
}

const RESTRICTED_SCHEMES = new Set([
  "chrome",
  "chrome-extension",
  "chrome-untrusted",
  "chrome-search",
  "devtools",
  "edge",
  "javascript",
]);

function extractScheme(value: string): string | undefined {
  const colonIdx = value.indexOf(":");
  if (colonIdx <= 0) {
    return undefined;
  }
  return value.slice(0, colonIdx);
}

/**
 * Blocks privileged browser URLs (`chrome://`, `chrome-extension://`,
 * `devtools://`, `edge://`, `javascript:`, and `about:*` other than `about:blank`).
 * Empty or missing URLs fail closed.
 */
export function isRestrictedUrl(url: string | undefined): boolean {
  if (typeof url !== "string") {
    return true;
  }
  const normalized = url.trim().toLowerCase();
  if (normalized.length === 0) {
    return true;
  }
  if (normalized === "about:blank") {
    return false;
  }

  const scheme = extractScheme(normalized);
  if (!scheme) {
    return true;
  }
  if (scheme === "about") {
    return true;
  }
  if (scheme === "view-source") {
    return isRestrictedUrl(normalized.slice("view-source:".length));
  }
  return RESTRICTED_SCHEMES.has(scheme);
}

/**
 * Filters browser tabs to only those controllable by the MCP daemon:
 * excludes tabs without numeric IDs, restricted URLs, and incognito tabs
 * unless `allowIncognito` is enabled in Chrome extension settings.
 */
export function filterControllableTabs<T extends ControllableTabInput>(
  tabs: readonly T[],
  allowIncognito: boolean,
): T[] {
  return tabs.filter((tab) => {
    if (typeof tab.id !== "number") {
      return false;
    }
    if (tab.incognito && !allowIncognito) {
      return false;
    }
    const effectiveUrl = tab.url || tab.pendingUrl;
    return !isRestrictedUrl(effectiveUrl);
  });
}

/**
 * Control commands (`attach`, `cdp`, `createTab`, `closeTab`, `activateTab`)
 * are permitted only when pairing is `"paired"` and control is not paused.
 */
export function canExecuteControlCommand(state: ControlStateInput): boolean {
  return state.pairing === "paired" && !state.paused;
}

export type TabControlDecision =
  | { ok: true }
  | { ok: false; reason: string };

/**
 * Authorizes a single tab for debugger/tab control against pairing state,
 * pause state, incognito permission, and restricted URL policy.
 */
export function isTabAllowedForControl(
  tab: ControllableTabInput | undefined,
  allowIncognito: boolean,
  state: ControlStateInput,
): TabControlDecision {
  if (state.pairing !== "paired") {
    return {
      ok: false,
      reason:
        state.pairing === "rejected"
          ? "Extension pairing was rejected"
          : "Extension is not paired with daemon",
    };
  }
  if (state.paused) {
    return { ok: false, reason: "Extension control is paused" };
  }
  if (!tab || typeof tab.id !== "number") {
    return { ok: false, reason: "Tab not found" };
  }
  if (tab.incognito && !allowIncognito) {
    return {
      ok: false,
      reason: "Incognito access is not enabled for this extension",
    };
  }
  const effectiveUrl = tab.url || tab.pendingUrl;
  if (isRestrictedUrl(effectiveUrl)) {
    return {
      ok: false,
      reason: "Restricted browser URL cannot be controlled",
    };
  }
  return { ok: true };
}
