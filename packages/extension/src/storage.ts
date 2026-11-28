import { isValidRelayPort } from "@zed-browser-mcp/protocol";

const STORAGE_KEYS = {
  browserId: "zedBrowserMcp.browserId",
  trustedKeys: "zedBrowserMcp.trustedDaemonKeys",
  paused: "zedBrowserMcp.paused",
  label: "zedBrowserMcp.label",
  customPort: "zedBrowserMcp.customPort",
} as const;

export interface ExtensionSettings {
  trustedKeys: string[];
  paused: boolean;
  label: string;
  customPort: number | null;
}

export async function getOrCreateBrowserId(): Promise<string> {
  const stored = await chrome.storage.local.get(STORAGE_KEYS.browserId);
  const existing = stored[STORAGE_KEYS.browserId];
  if (typeof existing === "string" && existing.length > 0) {
    return existing;
  }
  const created = globalThis.crypto.randomUUID();
  await chrome.storage.local.set({ [STORAGE_KEYS.browserId]: created });
  return created;
}

export async function getSettings(): Promise<ExtensionSettings> {
  const raw = await chrome.storage.local.get([
    STORAGE_KEYS.trustedKeys,
    STORAGE_KEYS.paused,
    STORAGE_KEYS.label,
    STORAGE_KEYS.customPort,
  ]);

  const rawKeys = raw[STORAGE_KEYS.trustedKeys];
  const trustedKeys = Array.isArray(rawKeys)
    ? rawKeys.filter((item): item is string => typeof item === "string" && item.length > 0)
    : [];

  const paused = Boolean(raw[STORAGE_KEYS.paused]);
  const rawLabel = raw[STORAGE_KEYS.label];
  const label = typeof rawLabel === "string" ? rawLabel : "";

  const rawPort = raw[STORAGE_KEYS.customPort];
  const customPort =
    typeof rawPort === "number" && isValidRelayPort(rawPort) ? rawPort : null;

  return {
    trustedKeys,
    paused,
    label,
    customPort,
  };
}

export async function addTrustedKey(publicKey: string): Promise<string[]> {
  const settings = await getSettings();
  if (settings.trustedKeys.includes(publicKey)) {
    return settings.trustedKeys;
  }
  const updated = [...settings.trustedKeys, publicKey];
  await chrome.storage.local.set({ [STORAGE_KEYS.trustedKeys]: updated });
  return updated;
}

export async function removeTrustedKey(publicKey: string): Promise<string[]> {
  const settings = await getSettings();
  const updated = settings.trustedKeys.filter((key) => key !== publicKey);
  await chrome.storage.local.set({ [STORAGE_KEYS.trustedKeys]: updated });
  return updated;
}

export async function setPaused(paused: boolean): Promise<void> {
  await chrome.storage.local.set({ [STORAGE_KEYS.paused]: paused });
}

export async function setLabel(label: string): Promise<void> {
  await chrome.storage.local.set({ [STORAGE_KEYS.label]: label.trim() });
}

export async function setCustomPort(port: number | null): Promise<void> {
  if (port !== null && !isValidRelayPort(port)) {
    throw new Error("Invalid relay port");
  }
  await chrome.storage.local.set({ [STORAGE_KEYS.customPort]: port });
}
