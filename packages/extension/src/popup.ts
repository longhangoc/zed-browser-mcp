import { isValidRelayPort } from "@zed-browser-mcp/protocol";
import type {
  PopupRequest,
  PopupResponse,
  PopupSnapshot,
  PopupStateChangedBroadcast,
} from "./popup-messages.js";

const statusBadgeEl = document.getElementById("status-badge") as HTMLSpanElement;
const portSummaryEl = document.getElementById("port-summary") as HTMLParagraphElement;
const pairingCardEl = document.getElementById("pairing-card") as HTMLElement;
const pairingCodeEl = document.getElementById("pairing-code") as HTMLDivElement;
const approveBtn = document.getElementById("approve-btn") as HTMLButtonElement;
const rejectBtn = document.getElementById("reject-btn") as HTMLButtonElement;
const rejectedCardEl = document.getElementById("rejected-card") as HTMLElement;
const allowRejectedBtn = document.getElementById("allow-rejected-btn") as HTMLButtonElement;
const tabsSummaryEl = document.getElementById("tabs-summary") as HTMLDivElement;
const pauseBtn = document.getElementById("pause-btn") as HTMLButtonElement;
const labelForm = document.getElementById("label-form") as HTMLFormElement;
const labelInput = document.getElementById("label-input") as HTMLInputElement;
const portForm = document.getElementById("port-form") as HTMLFormElement;
const portInput = document.getElementById("port-input") as HTMLInputElement;
const portAutoBtn = document.getElementById("port-auto-btn") as HTMLButtonElement;
const errorBannerEl = document.getElementById("error-banner") as HTMLParagraphElement;

let currentState: PopupSnapshot | null = null;
let localValidationError: string | undefined;

async function sendPopupRequest(request: PopupRequest): Promise<PopupResponse> {
  return (await chrome.runtime.sendMessage(request)) as PopupResponse;
}

function renderStatusBadge(state: PopupSnapshot): void {
  statusBadgeEl.classList.remove("ok", "warn", "danger");

  if (state.connectionStatus !== "connected") {
    statusBadgeEl.textContent =
      state.connectionStatus === "connecting" ? "Connecting" : "Offline";
    return;
  }

  if (state.pairing === "pending") {
    statusBadgeEl.textContent = "Pairing";
    statusBadgeEl.classList.add("warn");
    return;
  }

  if (state.pairing === "rejected") {
    statusBadgeEl.textContent = "Rejected";
    statusBadgeEl.classList.add("danger");
    return;
  }

  if (state.paused) {
    statusBadgeEl.textContent = "Paused";
    statusBadgeEl.classList.add("warn");
    return;
  }

  if (state.pairing === "paired") {
    statusBadgeEl.textContent = "Connected";
    statusBadgeEl.classList.add("ok");
    return;
  }

  statusBadgeEl.textContent = "Unpaired";
}

function render(state: PopupSnapshot, syncInputs = false): void {
  currentState = state;
  renderStatusBadge(state);

  const portLabel =
    state.port !== null
      ? `127.0.0.1:${state.port}`
      : state.customPort !== null
        ? `Custom :${state.customPort}`
        : "Auto (9210–9212)";
  portSummaryEl.textContent = `Relay: ${portLabel}`;

  if (state.pairing === "pending" && state.pairingCode) {
    pairingCardEl.classList.remove("hidden");
    pairingCodeEl.textContent = state.pairingCode;
  } else {
    pairingCardEl.classList.add("hidden");
  }

  if (state.pairing === "rejected" && state.connectionStatus === "connected") {
    rejectedCardEl.classList.remove("hidden");
  } else {
    rejectedCardEl.classList.add("hidden");
  }

  const incognitoNote = state.allowIncognito ? " (incognito allowed)" : "";
  const tabWord = state.tabCount === 1 ? "tab" : "tabs";
  tabsSummaryEl.textContent = `${state.tabCount} controllable ${tabWord}${incognitoNote}`;

  pauseBtn.textContent = state.paused ? "Resume" : "Stop";

  if (syncInputs || document.activeElement !== labelInput) {
    labelInput.value = state.label;
  }
  if (syncInputs || document.activeElement !== portInput) {
    portInput.value = state.customPort !== null ? String(state.customPort) : "";
  }

  const displayedError = localValidationError ?? state.error;
  if (displayedError) {
    errorBannerEl.textContent = displayedError;
    errorBannerEl.classList.remove("hidden");
  } else {
    errorBannerEl.textContent = "";
    errorBannerEl.classList.add("hidden");
  }
}

async function applyAction(request: PopupRequest, syncInputs = false): Promise<void> {
  localValidationError = undefined;
  const response = await sendPopupRequest(request);
  if (!response.ok) {
    localValidationError = response.error;
  }
  if (response.state) {
    render(response.state, syncInputs);
  } else if (currentState) {
    render(currentState, false);
  }
}

approveBtn.addEventListener("click", () => {
  void applyAction({ type: "popup:approvePairing" });
});

allowRejectedBtn.addEventListener("click", () => {
  void applyAction({ type: "popup:approvePairing" });
});

rejectBtn.addEventListener("click", () => {
  void applyAction({ type: "popup:rejectPairing" });
});

pauseBtn.addEventListener("click", () => {
  const nextPaused = currentState ? !currentState.paused : true;
  void applyAction({ type: "popup:setPaused", paused: nextPaused });
});

labelForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void applyAction({ type: "popup:setLabel", label: labelInput.value }, true);
});

portForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const raw = portInput.value.trim().toLowerCase();
  if (raw === "" || raw === "auto") {
    void applyAction({ type: "popup:setPort", port: null }, true);
    return;
  }

  if (!/^\d+$/.test(raw)) {
    localValidationError = "Port must be \"auto\" or an integer between 1024 and 65535";
    if (currentState) {
      render(currentState, false);
    }
    return;
  }

  const parsed = Number.parseInt(raw, 10);
  if (!isValidRelayPort(parsed)) {
    localValidationError = "Port must be 1024–65535 (excluding reserved ports 9009–9012)";
    if (currentState) {
      render(currentState, false);
    }
    return;
  }

  void applyAction({ type: "popup:setPort", port: parsed }, true);
});

portAutoBtn.addEventListener("click", () => {
  portInput.value = "";
  void applyAction({ type: "popup:setPort", port: null }, true);
});

chrome.runtime.onMessage.addListener((message: unknown) => {
  if (
    typeof message === "object" &&
    message !== null &&
    (message as { type?: unknown }).type === "popup:stateChanged"
  ) {
    const broadcast = message as PopupStateChangedBroadcast;
    render(broadcast.state, false);
  }
});

void applyAction({ type: "popup:getState" }, true);
