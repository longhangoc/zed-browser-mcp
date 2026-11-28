# Zed Browser MCP

Browser automation MCP ecosystem for **Zed Editor** and **Chrome/Chromium**, featuring a single `browser` tool DSL, Playwright-powered ARIA snapshots and locators, multi-profile tab management, and cryptographic 6-digit pairing approval.

## Workspace Packages

- [`packages/protocol`](packages/protocol) (`@zed-browser-mcp/protocol`): Shared WebSocket frame types, port validation, and ECDSA P-256 + SHA-256 commitment pairing primitives.
- [`packages/mcp`](packages/mcp) (`@zed-browser-mcp/mcp`): Thin stdio MCP server (`dist/index.js`), singleton relay daemon (`dist/daemon.js`), CDP bridge, and Playwright command engine.
- [`packages/extension`](packages/extension) (`@zed-browser-mcp/extension`): Chrome MV3 extension (`dist/`) relaying `chrome.debugger` and `chrome.tabs` with 6-digit pairing, Stop/Resume toggle, and restricted-URL guards.
- [`packages/zed-extension`](packages/zed-extension): Rust (`wasm32-wasip2`) Zed Dev Extension exposing the `zed-browser-mcp` context server.

## Quickstart (Zed + Chrome)

### 1. Build the Workspace

Requires Node.js >= 20, `pnpm`, and Rust with the `wasm32-wasip2` target (`rustup target add wasm32-wasip2`).

```bash
pnpm install
pnpm build
```

### 2. Load the Chrome Extension

1. Open `chrome://extensions` in Chrome or Chromium.
2. Enable **Developer mode** (top-right).
3. Click **Load unpacked** and select `packages/extension/dist`.
4. Confirm **Zed Browser MCP** appears with ID `hbhlphnojdoiahknodnpcadkmpanckmo`.

### 3. Install the Zed Dev Extension

1. Open Zed → **Extensions** (`Ctrl+Shift+X` / `Cmd+Shift+X`).
2. Click **Install Dev Extension** and select `packages/zed-extension`.

### 4. Pair & Run

1. Open Zed's **Agent Panel** and ask the assistant to open a page (for example: *"Open https://example.com and take a snapshot"*).
2. Click the **Zed Browser MCP** icon in Chrome's toolbar to view the pairing prompt.
3. Verify the 6-digit pairing code matches the prompt message and click **Allow**.

## Runtime Isolation & Environment

- **Home directory**: `~/.zed-browser-mcp` (override with `ZED_BROWSER_MCP_HOME` or `--home <dir>`).
- **Relay ports**: Auto-selects `9210`–`9212` (override with `--port <n>`; ports `9009`–`9012` are rejected so it never conflicts with BrowserMCP).
- **Capabilities**: Pass `--caps cdp` when launching `packages/mcp/dist/index.js` directly to enable raw `cdp` commands.
- **Extra Extension IDs**: Set `ZED_BROWSER_MCP_EXTENSION_IDS` or configure `extension_ids` in Zed to allow additional unpacked/dev extension IDs.

## Development & Verification

```bash
pnpm typecheck
pnpm test
pnpm build

cd packages/zed-extension
cargo test
cargo build --target wasm32-wasip2 --release
```
