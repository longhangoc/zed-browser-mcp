import type { PairingStatus } from "@zed-browser-mcp/protocol";

export type ConnectionStatus = "disconnected" | "connecting" | "connected";

export interface PopupSnapshot {
  connectionStatus: ConnectionStatus;
  port: number | null;
  customPort: number | null;
  pairing: PairingStatus;
  pairingCode?: string;
  paused: boolean;
  label: string;
  tabCount: number;
  allowIncognito: boolean;
  error?: string;
}

export type PopupRequest =
  | { type: "popup:getState" }
  | { type: "popup:approvePairing" }
  | { type: "popup:rejectPairing" }
  | { type: "popup:setPaused"; paused: boolean }
  | { type: "popup:setLabel"; label: string }
  | { type: "popup:setPort"; port: number | null };

export type PopupResponse =
  | { ok: true; state: PopupSnapshot }
  | { ok: false; error: string; state?: PopupSnapshot };

export interface PopupStateChangedBroadcast {
  type: "popup:stateChanged";
  state: PopupSnapshot;
}
