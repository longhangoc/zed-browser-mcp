import {
  RELAY_PORTS,
  RELAY_PRODUCT,
  RELAY_PROTOCOL_VERSION,
  RelayCloseCode,
  createPairingNonce,
  isValidRelayPort,
  pairingCode,
  pairingCommitment,
  verifyWelcome,
  type ActivateTabCommandMessage,
  type AttachCommandMessage,
  type CdpCommandMessage,
  type CloseTabCommandMessage,
  type CreateTabCommandMessage,
  type DaemonMessage,
  type DetachMessage,
  type ExtensionMessage,
  type PairingRevealMessage,
  type PairingStatus,
  type TabSnapshot,
  type WelcomeMessage,
  type WindowSnapshot,
} from "@zed-browser-mcp/protocol";
import {
  canExecuteControlCommand,
  filterControllableTabs,
  isRestrictedUrl,
  isTabAllowedForControl,
} from "./safety.js";
import {
  addTrustedKey,
  getOrCreateBrowserId,
  getSettings,
  removeTrustedKey,
  setCustomPort,
  setLabel,
  setPaused,
  type ExtensionSettings,
} from "./storage.js";
import type {
  ConnectionStatus,
  PopupRequest,
  PopupResponse,
  PopupSnapshot,
} from "./popup-messages.js";

const KEEPALIVE_ALARM_NAME = "zed-browser-mcp-keepalive";
const PROBE_TIMEOUT_MS = 1200;
const INITIAL_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 15_000;
const STATE_DEBOUNCE_MS = 25;

interface StatusResponse {
  ok?: boolean;
  product?: string;
  protocolVersion?: number;
  version?: string;
  port?: number;
}

const attachedTabs = new Set<number>();

let initialized = false;
let initPromise: Promise<void> | null = null;

let activeSocket: WebSocket | null = null;
let connectionStatus: ConnectionStatus = "disconnected";
let connectedPort: number | null = null;
let helloChallenge = "";
let helloVerified = false;
let daemonPublicKey: string | undefined;
let expectedCommitment: string | undefined;
let extensionNonce: string | undefined;
let pairing: PairingStatus = "unpaired";
let pairingCodeValue: string | undefined;
let lastError: string | undefined;

let cachedSettings: ExtensionSettings = {
  trustedKeys: [],
  paused: false,
  label: "",
  customPort: null,
};
let cachedAllowIncognito = false;
let lastControllableTabCount = 0;
let lastFocusedAt = Date.now();

let backoffMs = INITIAL_BACKOFF_MS;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let connectInFlight = false;
let stateDebounceTimer: ReturnType<typeof setTimeout> | null = null;
let pushStateChain: Promise<void> = Promise.resolve();

function sendWs(msg: ExtensionMessage): boolean {
  if (!activeSocket || activeSocket.readyState !== WebSocket.OPEN) {
    return false;
  }
  try {
    activeSocket.send(JSON.stringify(msg));
    return true;
  } catch {
    return false;
  }
}

function toTabSnapshot(tab: chrome.tabs.Tab): TabSnapshot {
  const url = tab.url || tab.pendingUrl || "";
  return {
    id: tab.id!,
    windowId: tab.windowId,
    url,
    title: tab.title ?? "",
    active: Boolean(tab.active),
    incognito: Boolean(tab.incognito),
    ...(tab.favIconUrl ? { favIconUrl: tab.favIconUrl } : {}),
    ...(typeof tab.index === "number" ? { index: tab.index } : {}),
    ...(tab.status ? { status: tab.status } : {}),
  };
}

function toWindowSnapshot(win: chrome.windows.Window): WindowSnapshot {
  return {
    id: win.id!,
    focused: Boolean(win.focused),
    incognito: Boolean(win.incognito),
    ...(win.type ? { type: win.type } : {}),
    ...(win.state ? { state: win.state } : {}),
  };
}

async function updateBadge(): Promise<void> {
  try {
    let text = "OFF";
    let color = "#64748b";

    if (connectionStatus === "connected" && helloVerified) {
      if (pairing === "paired" && !cachedSettings.paused) {
        text = "ON";
        color = "#16a34a";
      } else if (pairing === "pending") {
        text = "...";
        color = "#d97706";
      } else if (pairing === "rejected") {
        text = "!";
        color = "#dc2626";
      } else {
        text = "OFF";
        color = "#64748b";
      }
    } else if (lastError) {
      text = "!";
      color = "#dc2626";
    }

    await chrome.action.setBadgeText({ text });
    await chrome.action.setBadgeBackgroundColor({ color });
  } catch {
    // Ignore badge errors during service worker teardown.
  }
}

function buildPopupSnapshot(): PopupSnapshot {
  return {
    connectionStatus,
    port: connectedPort,
    customPort: cachedSettings.customPort,
    pairing,
    ...(pairing === "pending" && pairingCodeValue
      ? { pairingCode: pairingCodeValue }
      : {}),
    paused: cachedSettings.paused,
    label: cachedSettings.label,
    tabCount: lastControllableTabCount,
    allowIncognito: cachedAllowIncognito,
    ...(lastError ? { error: lastError } : {}),
  };
}

function notifyPopup(): void {
  try {
    void chrome.runtime
      .sendMessage({
        type: "popup:stateChanged",
        state: buildPopupSnapshot(),
      })
      .catch(() => {});
  } catch {
    // No popup open.
  }
}

async function detachAllAttached(reason: string): Promise<void> {
  const tabIds = [...attachedTabs];
  for (const tabId of tabIds) {
    attachedTabs.delete(tabId);
    try {
      await chrome.debugger.detach({ tabId });
    } catch {
      // Tab may already be detached or closed.
    }
    sendWs({ type: "detach", tabId, reason });
  }
}

async function collectAndSendState(): Promise<void> {
  try {
    const allowIncognito = await chrome.extension.isAllowedIncognitoAccess();
    cachedAllowIncognito = allowIncognito;

    const [rawTabs, rawWindows] = await Promise.all([
      chrome.tabs.query({}),
      chrome.windows.getAll({}),
    ]);

    const controllableTabs = filterControllableTabs(rawTabs, allowIncognito);
    lastControllableTabCount = controllableTabs.length;

    const tabs: TabSnapshot[] = controllableTabs.map(toTabSnapshot);
    const windows: WindowSnapshot[] = rawWindows
      .filter((win) => typeof win.id === "number" && (allowIncognito || !win.incognito))
      .map(toWindowSnapshot);

    if (
      activeSocket &&
      activeSocket.readyState === WebSocket.OPEN &&
      helloVerified
    ) {
      sendWs({
        type: "state",
        tabs,
        windows,
        pairing,
        paused: cachedSettings.paused,
        ...(cachedSettings.label ? { label: cachedSettings.label } : {}),
        lastFocusedAt,
      });
    }
  } catch {
    // Ignore transient Chrome API errors.
  }
  await updateBadge();
  notifyPopup();
}

function pushStateNow(): Promise<void> {
  pushStateChain = pushStateChain.then(() => collectAndSendState());
  return pushStateChain;
}

function scheduleStatePush(): void {
  if (stateDebounceTimer !== null) {
    clearTimeout(stateDebounceTimer);
  }
  stateDebounceTimer = setTimeout(() => {
    stateDebounceTimer = null;
    void pushStateNow();
  }, STATE_DEBOUNCE_MS);
}

async function probeDaemonPort(port: number): Promise<boolean> {
  if (!isValidRelayPort(port)) {
    return false;
  }
  try {
    const response = await fetch(`http://127.0.0.1:${port}/status`, {
      method: "GET",
      cache: "no-store",
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (!response.ok) {
      return false;
    }
    const body = (await response.json()) as StatusResponse;
    return (
      body.ok === true &&
      body.product === RELAY_PRODUCT &&
      body.protocolVersion === RELAY_PROTOCOL_VERSION &&
      body.port === port
    );
  } catch {
    return false;
  }
}

async function findAvailableDaemonPort(): Promise<number | null> {
  const candidates =
    cachedSettings.customPort !== null && isValidRelayPort(cachedSettings.customPort)
      ? [cachedSettings.customPort]
      : [...RELAY_PORTS];

  for (const port of candidates) {
    if (await probeDaemonPort(port)) {
      return port;
    }
  }
  return null;
}

function scheduleReconnect(delayMs?: number): void {
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  const effectiveDelay = delayMs ?? backoffMs;
  if (delayMs === undefined) {
    backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
  }
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void connectToDaemon();
  }, effectiveDelay);
}

function resetSocketState(): void {
  connectedPort = null;
  helloChallenge = "";
  helloVerified = false;
  daemonPublicKey = undefined;
  expectedCommitment = undefined;
  extensionNonce = undefined;
  pairing = "unpaired";
  pairingCodeValue = undefined;
}

function closeActiveSocket(code = 1000, reason = "Closing connection"): void {
  const ws = activeSocket;
  activeSocket = null;
  connectionStatus = "disconnected";
  resetSocketState();
  if (ws) {
    try {
      ws.close(code, reason);
    } catch {
      // Ignore close errors.
    }
  }
}

async function handleWelcomeMessage(ws: WebSocket, msg: WelcomeMessage, port: number): Promise<void> {
  if (ws !== activeSocket) {
    return;
  }
  const valid = await verifyWelcome(msg, helloChallenge, port);
  if (ws !== activeSocket) {
    return;
  }
  if (!valid) {
    lastError = "Daemon signature verification failed";
    closeActiveSocket(RelayCloseCode.PAIRING_FAILED, "Invalid welcome signature");
    await updateBadge();
    notifyPopup();
    scheduleReconnect();
    return;
  }

  backoffMs = INITIAL_BACKOFF_MS;
  lastError = undefined;
  helloVerified = true;
  daemonPublicKey = msg.publicKey;
  cachedSettings = await getSettings();

  if (cachedSettings.trustedKeys.includes(msg.publicKey)) {
    pairing = "paired";
    pairingCodeValue = undefined;
    await pushStateNow();
    return;
  }

  expectedCommitment = msg.pairingCommitment;
  extensionNonce = createPairingNonce();
  sendWs({
    type: "pairingNonce",
    extensionNonce,
  });
}

async function handlePairingRevealMessage(
  ws: WebSocket,
  msg: PairingRevealMessage,
): Promise<void> {
  if (ws !== activeSocket) {
    return;
  }
  if (!daemonPublicKey || !expectedCommitment || !extensionNonce) {
    lastError = "Unexpected pairingReveal message";
    closeActiveSocket(RelayCloseCode.PAIRING_FAILED, "Unexpected pairingReveal");
    await updateBadge();
    notifyPopup();
    scheduleReconnect();
    return;
  }

  const computedCommitment = await pairingCommitment(msg.daemonNonce);
  if (ws !== activeSocket) {
    return;
  }
  if (computedCommitment !== expectedCommitment) {
    lastError = "Daemon pairing commitment mismatch";
    closeActiveSocket(RelayCloseCode.PAIRING_FAILED, "Commitment mismatch");
    await updateBadge();
    notifyPopup();
    scheduleReconnect();
    return;
  }

  pairingCodeValue = await pairingCode(
    daemonPublicKey,
    extensionNonce,
    msg.daemonNonce,
  );
  pairing = "pending";
  await pushStateNow();
}

async function getCurrentAllowIncognito(): Promise<boolean> {
  try {
    cachedAllowIncognito = await chrome.extension.isAllowedIncognitoAccess();
  } catch {
    // Keep last known value.
  }
  return cachedAllowIncognito;
}

async function handleAttachCommand(msg: AttachCommandMessage): Promise<void> {
  const [tab, allowIncognito] = await Promise.all([
    chrome.tabs.get(msg.tabId).catch(() => undefined),
    getCurrentAllowIncognito(),
  ]);
  const decision = isTabAllowedForControl(tab, allowIncognito, {
    pairing,
    paused: cachedSettings.paused,
  });
  if (!decision.ok) {
    sendWs({
      type: "attach",
      id: msg.id,
      tabId: msg.tabId,
      error: decision.reason,
    });
    return;
  }

  try {
    if (!attachedTabs.has(msg.tabId)) {
      await chrome.debugger.attach({ tabId: msg.tabId }, "1.3");
      attachedTabs.add(msg.tabId);
    }

    let targetId: string | undefined;
    try {
      const targets = await chrome.debugger.getTargets();
      targetId = targets.find((target) => target.tabId === msg.tabId)?.id;
    } catch {
      // Optional targetId lookup.
    }

    sendWs({
      type: "attach",
      id: msg.id,
      tabId: msg.tabId,
      ...(targetId ? { targetId } : {}),
    });
  } catch (err) {
    attachedTabs.delete(msg.tabId);
    sendWs({
      type: "attach",
      id: msg.id,
      tabId: msg.tabId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

async function handleDetachCommand(msg: DetachMessage): Promise<void> {
  if (attachedTabs.has(msg.tabId)) {
    attachedTabs.delete(msg.tabId);
    try {
      await chrome.debugger.detach({ tabId: msg.tabId });
    } catch {
      // Ignore already detached tabs.
    }
  }
  if (msg.id) {
    sendWs({
      type: "detach",
      id: msg.id,
      tabId: msg.tabId,
    });
  }
}

async function handleCdpCommand(msg: CdpCommandMessage): Promise<void> {
  const [tab, allowIncognito] = await Promise.all([
    chrome.tabs.get(msg.tabId).catch(() => undefined),
    getCurrentAllowIncognito(),
  ]);
  const decision = isTabAllowedForControl(tab, allowIncognito, {
    pairing,
    paused: cachedSettings.paused,
  });
  if (!decision.ok) {
    sendWs({
      type: "cdp",
      id: msg.id,
      tabId: msg.tabId,
      ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
      error: decision.reason,
    });
    return;
  }

  if (!attachedTabs.has(msg.tabId)) {
    sendWs({
      type: "cdp",
      id: msg.id,
      tabId: msg.tabId,
      ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
      error: `Debugger is not attached to tab ${msg.tabId}`,
    });
    return;
  }

  try {
    const target: chrome.debugger.DebuggerSession = msg.sessionId
      ? { tabId: msg.tabId, sessionId: msg.sessionId }
      : { tabId: msg.tabId };
    const result = await chrome.debugger.sendCommand(
      target,
      msg.method,
      msg.params,
    );
    sendWs({
      type: "cdp",
      id: msg.id,
      tabId: msg.tabId,
      ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
      result: result ?? {},
    });
  } catch (err) {
    sendWs({
      type: "cdp",
      id: msg.id,
      tabId: msg.tabId,
      ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

async function handleCreateTabCommand(msg: CreateTabCommandMessage): Promise<void> {
  if (!canExecuteControlCommand({ pairing, paused: cachedSettings.paused })) {
    sendWs({
      type: "createTab",
      id: msg.id,
      error: cachedSettings.paused
        ? "Extension control is paused"
        : "Extension is not paired with daemon",
    });
    return;
  }

  const targetUrl = msg.url ?? "about:blank";
  if (isRestrictedUrl(targetUrl)) {
    sendWs({
      type: "createTab",
      id: msg.id,
      error: "Restricted browser URL cannot be opened",
    });
    return;
  }

  const allowIncognito = await getCurrentAllowIncognito();
  if (msg.windowId !== undefined && !allowIncognito) {
    const win = await chrome.windows.get(msg.windowId).catch(() => undefined);
    if (win?.incognito) {
      sendWs({
        type: "createTab",
        id: msg.id,
        error: "Incognito access is not enabled for this extension",
      });
      return;
    }
  }

  try {
    const created = await chrome.tabs.create({
      url: targetUrl,
      active: msg.active ?? true,
      ...(msg.windowId !== undefined ? { windowId: msg.windowId } : {}),
    });
    if (typeof created.id !== "number") {
      sendWs({
        type: "createTab",
        id: msg.id,
        error: "Chrome did not return a tab ID",
      });
      return;
    }
    if (created.incognito && !allowIncognito) {
      await chrome.tabs.remove(created.id).catch(() => {});
      sendWs({
        type: "createTab",
        id: msg.id,
        error: "Incognito access is not enabled for this extension",
      });
      return;
    }

    const snap = toTabSnapshot({
      ...created,
      url: created.url || created.pendingUrl || targetUrl,
    });
    sendWs({
      type: "createTab",
      id: msg.id,
      tab: snap,
    });
    scheduleStatePush();
  } catch (err) {
    sendWs({
      type: "createTab",
      id: msg.id,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

async function handleCloseTabCommand(msg: CloseTabCommandMessage): Promise<void> {
  const [tab, allowIncognito] = await Promise.all([
    chrome.tabs.get(msg.tabId).catch(() => undefined),
    getCurrentAllowIncognito(),
  ]);
  const decision = isTabAllowedForControl(tab, allowIncognito, {
    pairing,
    paused: cachedSettings.paused,
  });
  if (!decision.ok) {
    sendWs({
      type: "closeTab",
      id: msg.id,
      tabId: msg.tabId,
      error: decision.reason,
    });
    return;
  }

  if (attachedTabs.has(msg.tabId)) {
    attachedTabs.delete(msg.tabId);
    await chrome.debugger.detach({ tabId: msg.tabId }).catch(() => {});
  }

  try {
    await chrome.tabs.remove(msg.tabId);
    sendWs({
      type: "closeTab",
      id: msg.id,
      tabId: msg.tabId,
    });
    scheduleStatePush();
  } catch (err) {
    sendWs({
      type: "closeTab",
      id: msg.id,
      tabId: msg.tabId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

async function handleActivateTabCommand(msg: ActivateTabCommandMessage): Promise<void> {
  const [tab, allowIncognito] = await Promise.all([
    chrome.tabs.get(msg.tabId).catch(() => undefined),
    getCurrentAllowIncognito(),
  ]);
  const decision = isTabAllowedForControl(tab, allowIncognito, {
    pairing,
    paused: cachedSettings.paused,
  });
  if (!decision.ok) {
    sendWs({
      type: "activateTab",
      id: msg.id,
      tabId: msg.tabId,
      error: decision.reason,
    });
    return;
  }

  try {
    await chrome.tabs.update(msg.tabId, { active: true });
    if (tab && typeof tab.windowId === "number") {
      await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
    }
    lastFocusedAt = Date.now();
    sendWs({
      type: "activateTab",
      id: msg.id,
      tabId: msg.tabId,
    });
    scheduleStatePush();
  } catch (err) {
    sendWs({
      type: "activateTab",
      id: msg.id,
      tabId: msg.tabId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

async function handleDaemonMessage(ws: WebSocket, port: number, raw: string): Promise<void> {
  if (ws !== activeSocket) {
    return;
  }

  let parsed: DaemonMessage;
  try {
    parsed = JSON.parse(raw) as DaemonMessage;
  } catch {
    return;
  }

  if (!parsed || typeof parsed !== "object" || typeof parsed.type !== "string") {
    return;
  }

  switch (parsed.type) {
    case "welcome":
      await handleWelcomeMessage(ws, parsed, port);
      return;
    case "pairingReveal":
      await handlePairingRevealMessage(ws, parsed);
      return;
    case "ping":
      sendWs({ type: "pong", ts: parsed.ts });
      return;
    case "pong":
      return;
    case "attach":
      await handleAttachCommand(parsed);
      return;
    case "detach":
      await handleDetachCommand(parsed);
      return;
    case "cdp":
      await handleCdpCommand(parsed);
      return;
    case "createTab":
      await handleCreateTabCommand(parsed);
      return;
    case "closeTab":
      await handleCloseTabCommand(parsed);
      return;
    case "activateTab":
      await handleActivateTabCommand(parsed);
      return;
    case "error":
      lastError = parsed.message;
      await updateBadge();
      notifyPopup();
      return;
  }
}

async function connectToDaemon(): Promise<void> {
  await ensureInitialized();

  if (connectInFlight) {
    return;
  }
  if (
    activeSocket &&
    (activeSocket.readyState === WebSocket.OPEN ||
      activeSocket.readyState === WebSocket.CONNECTING)
  ) {
    return;
  }

  connectInFlight = true;
  connectionStatus = "connecting";
  notifyPopup();

  try {
    cachedSettings = await getSettings();
    const port = await findAvailableDaemonPort();
    if (port === null) {
      connectionStatus = "disconnected";
      await updateBadge();
      notifyPopup();
      scheduleReconnect();
      return;
    }

    const browserId = await getOrCreateBrowserId();
    const challenge = createPairingNonce();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/extension`);

    resetSocketState();
    activeSocket = ws;
    connectedPort = port;
    helloChallenge = challenge;

    ws.addEventListener("open", () => {
      if (ws !== activeSocket) {
        return;
      }
      connectionStatus = "connected";
      sendWs({
        type: "hello",
        protocolVersion: RELAY_PROTOCOL_VERSION,
        challenge,
        extensionId: chrome.runtime.id,
        browserId,
        userAgent: navigator.userAgent,
      });
      notifyPopup();
    });

    ws.addEventListener("message", (event) => {
      if (typeof event.data === "string") {
        void handleDaemonMessage(ws, port, event.data);
      }
    });

    ws.addEventListener("error", () => {
      if (ws !== activeSocket) {
        return;
      }
      lastError = `Unable to reach daemon on port ${port}`;
    });

    ws.addEventListener("close", (event) => {
      if (ws !== activeSocket) {
        return;
      }
      activeSocket = null;
      connectionStatus = "disconnected";
      resetSocketState();

      if (event.code === RelayCloseCode.UNAUTHORIZED_ORIGIN) {
        lastError = "Extension ID is not allowlisted by daemon";
      } else if (event.code === RelayCloseCode.TOO_MANY_BROWSERS) {
        lastError = "Maximum concurrent browsers reached on daemon";
      }

      void detachAllAttached("disconnected").then(async () => {
        await updateBadge();
        notifyPopup();
      });

      scheduleReconnect();
    });
  } finally {
    connectInFlight = false;
  }
}

async function handlePopupRequest(request: PopupRequest): Promise<PopupResponse> {
  await ensureInitialized();

  switch (request.type) {
    case "popup:getState": {
      cachedSettings = await getSettings();
      await getCurrentAllowIncognito();
      const rawTabs = await chrome.tabs.query({}).catch(() => []);
      lastControllableTabCount = filterControllableTabs(
        rawTabs,
        cachedAllowIncognito,
      ).length;
      return { ok: true, state: buildPopupSnapshot() };
    }

    case "popup:approvePairing": {
      if (connectionStatus !== "connected" || !daemonPublicKey) {
        return {
          ok: false,
          error: "No active daemon connection to approve",
          state: buildPopupSnapshot(),
        };
      }
      cachedSettings = {
        ...cachedSettings,
        trustedKeys: await addTrustedKey(daemonPublicKey),
      };
      pairing = "paired";
      pairingCodeValue = undefined;
      lastError = undefined;
      await pushStateNow();
      return { ok: true, state: buildPopupSnapshot() };
    }

    case "popup:rejectPairing": {
      if (daemonPublicKey) {
        cachedSettings = {
          ...cachedSettings,
          trustedKeys: await removeTrustedKey(daemonPublicKey),
        };
      }
      pairing = "rejected";
      pairingCodeValue = undefined;
      await detachAllAttached("not_allowed");
      await pushStateNow();
      return { ok: true, state: buildPopupSnapshot() };
    }

    case "popup:setPaused": {
      await setPaused(request.paused);
      cachedSettings = await getSettings();
      if (request.paused) {
        await detachAllAttached("paused");
      }
      await pushStateNow();
      return { ok: true, state: buildPopupSnapshot() };
    }

    case "popup:setLabel": {
      await setLabel(request.label);
      cachedSettings = await getSettings();
      await pushStateNow();
      return { ok: true, state: buildPopupSnapshot() };
    }

    case "popup:setPort": {
      if (request.port !== null && !isValidRelayPort(request.port)) {
        return {
          ok: false,
          error: "Port must be 1024-65535 (excluding 9009-9012)",
          state: buildPopupSnapshot(),
        };
      }
      const previousPort = cachedSettings.customPort;
      await setCustomPort(request.port);
      cachedSettings = await getSettings();
      lastError = undefined;
      if (previousPort !== cachedSettings.customPort) {
        closeActiveSocket(1000, "Relay port configuration updated");
        await detachAllAttached("disconnected");
        await updateBadge();
        scheduleReconnect(50);
      }
      return { ok: true, state: buildPopupSnapshot() };
    }
  }
}

async function ensureKeepaliveAlarm(): Promise<void> {
  try {
    await chrome.alarms.create(KEEPALIVE_ALARM_NAME, { periodInMinutes: 0.5 });
  } catch {
    try {
      await chrome.alarms.create(KEEPALIVE_ALARM_NAME, { periodInMinutes: 1 });
    } catch {
      // Ignore alarm creation errors.
    }
  }
}

async function ensureInitialized(): Promise<void> {
  if (initialized) {
    return;
  }
  if (!initPromise) {
    initPromise = (async () => {
      cachedSettings = await getSettings();
      cachedAllowIncognito = await getCurrentAllowIncognito();
      await ensureKeepaliveAlarm();
      await updateBadge();
      initialized = true;
    })();
  }
  await initPromise;
}

// Register Chrome event listeners synchronously at top-level for MV3 service worker wakeup.

chrome.runtime.onInstalled.addListener(() => {
  void ensureInitialized().then(() => connectToDaemon());
});

chrome.runtime.onStartup.addListener(() => {
  void ensureInitialized().then(() => connectToDaemon());
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== KEEPALIVE_ALARM_NAME) {
    return;
  }
  if (activeSocket && activeSocket.readyState === WebSocket.OPEN) {
    sendWs({ type: "ping", ts: Date.now() });
  } else {
    void connectToDaemon();
  }
});

chrome.runtime.onMessage.addListener(
  (
    message: unknown,
    _sender: chrome.runtime.MessageSender,
    sendResponse: (response: PopupResponse) => void,
  ) => {
    if (
      typeof message === "object" &&
      message !== null &&
      typeof (message as { type?: unknown }).type === "string" &&
      (message as { type: string }).type.startsWith("popup:")
    ) {
      void handlePopupRequest(message as PopupRequest)
        .then(sendResponse)
        .catch((err) => {
          sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
            state: buildPopupSnapshot(),
          });
        });
      return true;
    }
    return false;
  },
);

chrome.tabs.onCreated.addListener((tab) => {
  if (
    activeSocket &&
    activeSocket.readyState === WebSocket.OPEN &&
    helloVerified &&
    canExecuteControlCommand({ pairing, paused: cachedSettings.paused }) &&
    typeof tab.id === "number"
  ) {
    void getCurrentAllowIncognito().then((allowIncognito) => {
      if (
        filterControllableTabs([tab], allowIncognito).length > 0 &&
        tab.openerTabId !== undefined
      ) {
        sendWs({
          type: "tabOpened",
          tab: toTabSnapshot(tab),
          openerTabId: tab.openerTabId,
        });
      }
      scheduleStatePush();
    });
    return;
  }
  scheduleStatePush();
});

chrome.tabs.onUpdated.addListener(() => {
  scheduleStatePush();
});

chrome.tabs.onRemoved.addListener((tabId) => {
  attachedTabs.delete(tabId);
  scheduleStatePush();
});

chrome.tabs.onActivated.addListener(() => {
  lastFocusedAt = Date.now();
  scheduleStatePush();
});

chrome.windows.onFocusChanged.addListener((windowId) => {
  if (windowId !== chrome.windows.WINDOW_ID_NONE) {
    lastFocusedAt = Date.now();
    scheduleStatePush();
  }
});

chrome.windows.onRemoved.addListener(() => {
  scheduleStatePush();
});

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (typeof source.tabId !== "number") {
    return;
  }
  if (!canExecuteControlCommand({ pairing, paused: cachedSettings.paused })) {
    return;
  }
  sendWs({
    type: "cdp",
    tabId: source.tabId,
    ...(source.sessionId ? { sessionId: source.sessionId } : {}),
    method,
    ...(params ? { params: params as Record<string, unknown> } : {}),
  });
});

chrome.debugger.onDetach.addListener((source, reason) => {
  if (typeof source.tabId !== "number") {
    return;
  }
  const wasAttached = attachedTabs.delete(source.tabId);
  if (wasAttached || activeSocket?.readyState === WebSocket.OPEN) {
    sendWs({
      type: "detach",
      tabId: source.tabId,
      reason,
    });
  }
});

void ensureInitialized().then(() => connectToDaemon());
