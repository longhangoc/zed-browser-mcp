# Zed Browser MCP — Zed Extension

Rust (`wasm32-wasip2`) Zed Dev Extension that registers the `zed-browser-mcp` MCP context server so Zed's Agent Panel can control Chrome/Chromium via the **Zed Browser MCP** Chrome MV3 extension.

## Prerequisites

1. **Workspace build** (from the repository root):
   ```bash
   pnpm install
   pnpm build
   ```
   This builds `packages/mcp/dist/index.js` (thin stdio MCP entrypoint), `packages/mcp/dist/daemon.js`, and `packages/extension/dist` (Chrome MV3 bundle).
2. **Rust + `wasm32-wasip2` target** (used by Zed when compiling a dev extension):
   ```bash
   rustup target add wasm32-wasip2
   ```

## Install in Zed

1. Open Zed → **Extensions** (`Ctrl+Shift+X` / `Cmd+Shift+X`).
2. Click **Install Dev Extension** and select `packages/zed-extension`.
3. Load the Chrome MV3 extension at `packages/extension/dist`:
   - Open `chrome://extensions` in Chrome or Chromium.
   - Enable **Developer mode**.
   - Click **Load unpacked** and select `packages/extension/dist` (extension ID: `hbhlphnojdoiahknodnpcadkmpanckmo`).
4. Open Zed's **Agent Panel** and ask the AI to open or inspect a web page.
5. Click the **Zed Browser MCP** icon in Chrome, verify the 6-digit pairing code matches, and click **Allow**.

## Configuration

You can configure `zed-browser-mcp` via Zed's **Configure** modal on the extension or in Zed `settings.json` under `context_servers.zed-browser-mcp.settings`:

```json
{
  "context_servers": {
    "zed-browser-mcp": {
      "settings": {
        "server_path": "/optional/path/to/packages/mcp/dist/index.js",
        "port": 9210,
        "extension_ids": "optional32charid1,optional32charid2"
      }
    }
  }
}
```

- **`server_path`** *(optional)*: Override path to `packages/mcp/dist/index.js`. Defaults to the workspace build resolved at compile time.
- **`port`** *(optional)*: Relay port (`1024`–`65535`, excluding `9009`–`9012`). Defaults to auto-selecting the first free port in `9210`–`9212` (`--port <n>`).
- **`extension_ids`** *(optional)*: Comma- or newline-separated extra 32-character Chrome extension IDs passed to the MCP server via `ZED_BROWSER_MCP_EXTENSION_IDS`.

## Local Verification

```bash
cargo test
cargo build --target wasm32-wasip2 --release
```
