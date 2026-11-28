# Design Document: Zed Browser MCP & Chrome Extension

Date: 2026-11-28
Status: Ready for Approval (Builder Check Complete)
Workspace: `/home/hangocvuonglong/Downloads/zed tien ich`

## 1. Intent & Why

Build a complete, self-contained Browser MCP ecosystem for **Zed Editor**, strictly compatible with [BrowserMCP/mcp](https://github.com/browsermcp/mcp) (v2 architecture). It allows AI assistants inside Zed's Agent Panel to control the user's local Chrome/Chromium browser (signed-in sessions, local tabs, DOM/ARIA snapshots, clicks, typing, screenshots, console/network inspection) while keeping user-controlled safety boundaries (explicit 6-digit pairing approval, Stop/Resume toggle, no privileged or incognito pages by default).

The project delivers four integrated packages in one workspace:
1. **Shared Protocol** (`packages/protocol`)
2. **Node.js/TypeScript MCP Server & Daemon** (`packages/mcp`) with CDP Bridge + `playwright-core`
3. **Chrome MV3 Extension** (`packages/extension`) acting as a secure `chrome.debugger` relay
4. **Zed MCP Server Extension** (`packages/zed-extension`, Rust → `wasm32-wasip2`) installable via **Install Dev Extension** in Zed's **Extensions → MCP Servers** UI with **Configure** support.

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- **Strict BrowserMCP v2 `browser` tool parity**:
  - Single `browser` MCP tool accepting multi-line batch commands, stopping on first error, returning concise `✓` lines, bounded read outputs, and JPEG image blocks.
  - Full command grammar, flags, target resolution, and output limits (Section 5.3).
  - Multi-browser / multi-profile support (up to 8 concurrent Chrome profiles, collision-safe public tab IDs).
  - Hidden-tab focus emulation (`Emulation.setFocusEmulationEnabled`) and visibility guards.
- **Native Zed Extension UX**:
  - Installs via Zed's **Install Dev Extension** button and registers `[context_servers.zed-browser-mcp]`.
  - Exposes `context_server_configuration` (Markdown setup guide, JSON schema, default settings) and `context_server_command` (spawns Zed's Node binary with the local MCP server build).
- **Isolated & conflict-free runtime** *(Builder call — kept isolated from `~/.browsermcp`)*:
  - Uses dedicated product namespace `zed-browser-mcp`, home directory `~/.zed-browser-mcp` (overridable via `ZED_BROWSER_MCP_HOME`), and relay ports `9210–9212` so it never collides with an existing `~/.browsermcp` installation (`9009–9012`).
- **Automated test coverage**:
  - Vitest unit and integration tests for protocol, parser, commands, CDP bridge, relay, thin/daemon lifecycle, plus `cargo check` and `wasm32-wasip2` build verification for the Zed extension.

### Non-Goals
- Firefox support (lacks `chrome.debugger` API).
- Publishing to Chrome Web Store, npm public registry, or Zed's official extension registry during this build.
- Cloud sync, telemetry, analytics, or paid/account features.

### Anti-Goals
- **No port/state hijacking**: Must NEVER bind, probe-kill, or interfere with ports `9009–9012` or touch `~/.browsermcp`.
- **No silent browser takeover**: Extension must block all requests until paired via explicit **Allow** click with matching 6-digit commitment code, must honor **Stop/Resume**, must refuse `chrome://`, `chrome-extension://`, `devtools://`, `about:`, `edge://`, and must refuse incognito tabs unless Chrome's "Allow in Incognito" is enabled.
- **No manual `settings.json` editing required to start**: Must work via Zed's **Install Dev Extension** + **Configure** flow.

## 3. Constraints

1. **Environment**:
   - Host has Node.js, npm, pnpm, and Zed Editor installed.
   - `rustc`/`cargo` and `wasm32-wasip2` target are **not yet installed** on the host. Installing `rustup` + `wasm32-wasip2` is required to compile `packages/zed-extension` and for Zed's **Install Dev Extension** to load it.
2. **Zed Extension Sandbox (`wasm32-wasip2`)** *(Builder call — authoritative discovery strategy)*:
   - Zed extensions run in WASI and cannot bundle Node.js or reliably read host `$HOME` via `std::env::var`.
   - `context_server_command` returns `zed::Command` pointing to `zed::node_binary_path()?` and an absolute JS entrypoint path resolved in order:
     1. User-configured `server_path` from `ContextServerSettings` (if non-empty).
     2. Compile-time workspace path `concat!(env!("CARGO_MANIFEST_DIR"), "/../mcp/dist/index.js")`, which points directly into the workspace's `pnpm`-installed `packages/mcp` directory (where `node_modules` for `playwright-core`, `@modelcontextprotocol/sdk`, and `ws` resolve natively).
3. **Playwright + Chromium**:
   - `playwright-core` connects solely via `chromium.connectOverCDP(...)` to the daemon's local CDP bridge (`noDefaults: true` so user tabs are never altered).

## 4. Approaches Considered

### Approach 1 (Selected): Full BrowserMCP v2 Architecture (`playwright-core` + CDP Bridge + Thin/Daemon + MV3 Extension + Zed Extension)
- **How it works**: Thin stdio MCP server (`dist/index.js`) spawned by Zed starts/connects to a singleton background daemon (`dist/daemon.js`). The daemon runs an HTTP/WS relay (`127.0.0.1:9210..9212`), exposes `/cdp` for Playwright `connectOverCDP`, and bridges CDP commands/events to the Chrome MV3 extension (`chrome.debugger`) over `/extension`.
- **Trade-offs**: Higher implementation complexity (CDP `Target.*`/`Browser.*` bridge, session/domain refcounting, multi-browser tab ID mapping), **but** delivers full BrowserMCP parity: Playwright auto-wait, actionability checks, ARIA snapshot engine, cross-origin iframes, reliable screenshots/PDFs, and thin/daemon process separation.

### Approach 2 (Rejected): Direct WebSocket-to-`chrome.debugger` Command Runner (No Playwright)
- **How it works**: MCP server sends high-level commands directly over WebSocket to the Chrome extension, which executes raw `chrome.debugger.sendCommand` calls (`DOM.*`, `Accessibility.*`, `Input.*`).
- **Trade-offs**: Fewer dependencies, **but** loses Playwright's locator resolution (`getByRole`, `getByLabel`, chained selectors), auto-waiting, network inspection, and iframe handling. Rejected because strict parity with BrowserMCP is required.

## 5. System Architecture

### 5.1 Workspace Layout
```text
zed-browser-mcp/ (workspace root)
├── package.json
├── pnpm-workspace.yaml
├── tsconfig.base.json
├── packages/
│   ├── protocol/                 # @zed-browser-mcp/protocol
│   ├── mcp/                      # @zed-browser-mcp/mcp (thin + daemon + relay + engine)
│   ├── extension/                # @zed-browser-mcp/extension (Chrome MV3)
│   └── zed-extension/            # Rust crate + extension.toml for Zed
└── docs/
    └── superpowers/specs/
```

### 5.2 `packages/protocol`
Shared constants, TypeScript frame types, and WebCrypto pairing primitives:
- **Constants**:
  - `RELAY_PRODUCT = "zed-browser-mcp"`
  - `RELAY_PROTOCOL_VERSION = 1`
  - `RELAY_PORTS = [9210, 9211, 9212] as const`
  - `isValidRelayPort(port)`: integer `1024..65535`
- **Pairing Cryptography (ECDSA P-256 + Commitment SAS)**:
  1. Extension connects to `ws://127.0.0.1:<port>/extension` and sends `hello` (`protocolVersion`, `challenge` [32 random bytes base64], `extensionId`, `browserId`, `userAgent`).
  2. Daemon replies `welcome` (`protocolVersion`, `publicKey` [base64 SPKI], `pairingCommitment` [SHA-256 of 32-byte `daemonNonce`], `signature` [ECDSA P-256 IEEE P1363 over `zed-browser-mcp-pair-v1:<port>:<challenge>:<pairingCommitment>`]).
  3. Extension verifies signature against `publicKey` and the exact dialed port. If `publicKey` is untrusted, extension sends `pairingNonce` (`extensionNonce`).
  4. Daemon replies `pairingReveal` (`daemonNonce`). Extension verifies `SHA-256(daemonNonce) == pairingCommitment`.
  5. Both sides compute the 6-digit code (`"XXX YYY"`) from `SHA-256("zed-browser-mcp-pair-code-v1:<publicKey>:<extensionNonce>:<daemonNonce>")`.
  6. Until user clicks **Allow** in popup, daemon rejects tool calls with pairing guidance and the 6-digit code.
- **Message Frames**:
  - Daemon ↔ Extension: `hello`, `welcome`, `pairingNonce`, `pairingReveal`, `state` (tabs, windows, pairing status, paused status, label, lastFocusedAt), `ping`/`pong`, `attach`, `detach`, `cdp` (command & event with optional `sessionId`), `createTab`, `closeTab`, `activateTab`, `tabOpened`, `error`.
  - Thin ↔ Daemon (`/client` WebSocket): `hello` (session ID, MCP roots, extra extension IDs), `tools/list`, `tools/call`, `readFile`, `writeFile`, `fileResult`, `toolResult`.

### 5.3 `packages/mcp`
Divided into 4 clean layers:
1. **Thin Process (`src/thin/`)** — built to `dist/index.js`:
   - Speaks MCP over `stdio` (`@modelcontextprotocol/sdk`), sending `INSTRUCTIONS` on `initialize`.
   - Parses CLI args (`--port <n>`, `--caps cdp`).
   - Ensures daemon is running via `~/.zed-browser-mcp/daemon.json` (or `daemon-<port>.json`) and `daemon.starting.json`. Handles version mismatch via `POST /shutdown` and respawning.
   - Forwards `tools/list` and `tools/call` over `ws://127.0.0.1:<port>/client?token=<token>`.
   - **Filesystem I/O Policy** *(User confirmed: identical to BrowserMCP)*: `readFile` / `writeFile` RPCs run in the thin process with the host user's permissions, expanding leading `~` to `os.homedir()`, accepting absolute paths, and resolving relative paths against the client's first MCP root (falling back to `process.cwd()`). No path-sandbox restriction is imposed beyond OS user permissions.
2. **Daemon Lifecycle (`src/daemon/`)** — built to `dist/daemon.js`:
   - Manages `~/.zed-browser-mcp/` (`0700`): `identity.json` (`0600` ECDSA P-256 keypair), `daemon.json` (`0600` `{ port, pid, version, token }`), `daemon.log` (1 MB rotation).
   - Binds first free port in `[9210, 9211, 9212]` (or `--port`). Exits 10 minutes after last session disconnects.
3. **Relay & CDP Bridge (`src/relay/`)**:
   - HTTP/WS server bound strictly to `127.0.0.1` with Host header check (`127.0.0.1:<port>` / `localhost:<port>`).
   - Endpoints: `GET /status` (CORS for `chrome-extension://`), `WS /extension` (Origin allowlist: fixed self-built ID + `ZED_BROWSER_MCP_EXTENSION_IDS` + `~/.zed-browser-mcp/dev-extension-ids` + thin-client `hello.extensionIds`), `WS /cdp`, `WS /client`, `POST /shutdown`.
   - `BrowserSlot` & `CdpBridge`: up to 8 active browser slots (remembering 16 recent slots via `hello.browserId`), collision-free public tab IDs (native or `>= 100001`), lazy tab claiming, holding `Runtime.enable` until `Page.getFrameTree`, per-session CDP domain refcounting, auto-reattach on transient detaches.
4. **Command Engine & `browser` Tool (`src/commands/`, `src/tools/`)** *(Builder call — strict BrowserMCP v2 DSL & output parity)*:
   - **MCP Tool Schema**: Single tool `browser` taking `{ commands: string }`, with `annotations: { title: "Browser", readOnlyHint: false, destructiveHint: true, openWorldHint: true }`.
   - **Parser & Tokenization (`parser.ts`)**:
     - Splits lines (`\r?\n`), ignores blank lines and `#` comments, assigns 1-based step numbers, tokenizes all lines before running step 1 (so any syntax error aborts the whole batch cleanly with line/column info without leaking typed text).
     - Double-quoted & single-quoted strings decode JSON escapes, **except `eval`**, which parses its quoted argument verbatim (only unescaping the outer quote) so JS backslashes (`\n`, `\d`, `\u00a0`) stay intact.
     - Bare tokens preserve balanced `(...)`, `[...]`, `{...}` with nested quotes/regexes so Playwright locators (`getByRole('button', { name: 'Go' })`), CSS attribute selectors, and JSON payloads parse as single tokens.
   - **Targets**: Snapshot refs (`e12`, `f1e3` in iframes), Playwright locators (`getByRole`, `getByLabel`, `getByText`, `getByPlaceholder`, `getByTestId`, `.first()`, `.nth(i)`, `.filter({ hasText })`, `locator('css')`), or CSS selectors.
   - **Commands & Exact Semantics**:
     - Navigation: `goto <url>`, `back`, `forward`, `reload` (auto-normalizes scheme, settles load).
     - Actions: `click <target>`, `fill <target> "<text>" [--submit]`, `type "<text>"`, `press <key>`, `select <target> "<value>"`, `check <target>`, `uncheck <target>`, `hover <target>`, `drag <from> <to>`, `scroll <down|up|top|bottom> [<target>]`, `upload <target> <file>...`.
     - Waiting: `wait <ms> | --text "<text>" | --gone "<text>" | --url <glob> | <target> [--timeout <ms>]` (max `60_000` ms, default `10_000` ms).
     - Tabs & Browsers: `tab list | new [<url>] [--browser <name|id>] | select <tabId> | close [<tabId>]`, `browser list | use "<name>"|<id>`.
     - Snapshots & Reads:
       - `snapshot [<target>] [-i] [--depth N] [--max N|all]` (ARIA tree with refs).
       - `find "<text>" [--max N|all]`
       - `get text|value|count [<target>] [--max N|all] | get attr <name> <target> | get url | get title`
       - `eval "<function_or_expr>" [<target>] [--max N|all]` (prints compact JSON).
       - `console [--errors] [--max N|all]` (last 500 console + uncaught errors, tail-capped).
       - `requests [--static] [--filter "<text>"] [--max N|all]` (last 500 requests, tail-capped).
       - `request <id> [--body] [--max N|all]`.
     - Media & Files:
       - `screenshot [<target>] [--full] [--path <file>]`: Captures JPEG scaled so longest side `<= 1568` px, attaches as MCP `image` content block (`image/jpeg`), and if `--path` is given, also writes/overwrites that path via thin client `writeFile`.
       - `pdf [<path>] [--landscape]`: Prints page to PDF; writes to `<path>`/`--path` (overwriting) or defaults to `<page title>.pdf` in first MCP root / cwd with `(1)`, `(2)` collision suffix.
       - `download <url>|<target> [--path <file>]`: Fetches inside page context (using page cookies, up to 25 MB), writes via `writeFile` to `--path` (overwriting) or defaults to server/link/URL filename in first MCP root / cwd with `(1)`, `(2)` suffix.
     - Dialogs: `dialog accept ["<text>"] | dialog dismiss` — reactive: when an alert/confirm/prompt/`beforeunload` opens during a step, the batch pauses/ends with guidance and `dialog` answers it and finishes the interrupted step.
     - Raw CDP (when `--caps cdp` is passed): `cdp <Domain.method> [<json>] | cdp on <Domain.event>... | cdp events [<Domain.event>] [--max N] | cdp wait <Domain.event> [--timeout ms]`.
     - Help: `help [<command>]`.
   - **Output Bounds (`output.ts`)**:
     - `READ_CAP = 10_000` chars default per read command; `READ_CAP_MAX = 75_000` chars (`--max all`); `RESPONSE_CAP = 80_000` chars per MCP tool result; `MAX_IMAGES = 3` images per response.
     - Each successful action prints `✓ <step>` (redacting typed text from `fill`/`type`/`dialog accept`), read commands print `✓ <step>` followed by bounded output.

### 5.4 `packages/extension` (Chrome MV3)
- **Manifest V3** with fixed `key` in `manifest.json` (deterministic extension ID accepted by daemon out of the box), permissions: `debugger`, `tabs`, `storage`, `alarms`, host permissions `<all_urls>` + `http://127.0.0.1/*`.
- **Background Service Worker**:
  - Probes `127.0.0.1:9210..9212` (or custom port) via `GET /status`, maintains WS `/extension` with exponential backoff + `chrome.alarms` keepalive.
  - Verifies daemon signature + commitment-reveal; stores trusted daemon public keys in `chrome.storage.local`.
  - Enforces safety policy locally: blocks restricted URLs (`chrome://`, `chrome-extension://`, `devtools://`, `about:`, `edge://`), blocks incognito tabs unless `chrome.extension.isAllowedIncognitoAccess()` is true, refuses attach/CDP while `paused` or unpaired.
  - Relays `chrome.debugger` & `chrome.tabs` commands/events; updates toolbar badge (`ON`, `...`, `OFF`, `!`).
- **Content Script**:
  - Listener on `<all_urls>` (`all_frames: true`) for removing blocking overlay frames if requested during attach recovery.
- **Popup UI**:
  - Pairing view: 6-digit code + **Allow** / **Reject**.
  - Connected view: status, active tab count, browser profile label input, **Stop / Resume** toggle, and **Port** setting (default auto `9210–9212` or custom port `1024–65535`).

### 5.5 `packages/zed-extension` (Zed MCP Server Extension)
- **`extension.toml`**:
  - `id = "zed-browser-mcp"`, `name = "Browser MCP Server"`, `version = "0.1.0"`, `schema_version = 1`
  - `[lib] kind = "Rust" version = "0.7.0"`
  - `[context_servers.zed-browser-mcp]`
- **`Cargo.toml`**:
  - `[lib] crate-type = ["cdylib"]`
  - `zed_extension_api = "0.7.0"`, `serde = { version = "1", features = ["derive"] }`, `serde_json = "1"`
- **`src/lib.rs`**:
  - `context_server_command`:
    - Reads optional `ContextServerSettings` (`server_path`, `port`, `extension_ids`).
    - Resolves Node via `zed::node_binary_path()?` and entrypoint via `settings.server_path` fallback to `concat!(env!("CARGO_MANIFEST_DIR"), "/../mcp/dist/index.js")`.
    - Passes optional `--port <port>` and `ZED_BROWSER_MCP_EXTENSION_IDS` env.
  - `context_server_configuration`:
    - Returns Markdown installation instructions (how to load `packages/extension/dist` in `chrome://extensions` and complete 6-digit pairing), `default_settings` (`{}`), and `settings_schema`.

## 6. Verification & Build Plan

1. **Workspace Build & Typecheck**: `pnpm build` & `pnpm typecheck` across `protocol`, `mcp`, and `extension`.
2. **Automated Test Suite (`pnpm test`)**:
   - Protocol unit tests (pairing commitment/reveal, signature verification, port validation).
   - Command parser, target parser, snapshot renderer, and output truncation tests.
   - Relay + CDP bridge + Playwright integration tests against headless Chromium.
   - Thin + Daemon lifecycle tests (spawn, reconnect, version replacement, idle shutdown, file IO path resolution) using temp `ZED_BROWSER_MCP_HOME` and random ports.
3. **Zed Extension Build**:
   - Install `rustup` + `wasm32-wasip2` if missing, compile `cargo build --target wasm32-wasip2 --release`, and test installation in Zed via **Install Dev Extension**.
4. **End-to-End Smoke Test**:
   - Load `packages/extension/dist` in Chromium/Chrome, connect via MCP server, pair, navigate, snapshot, click, fill, screenshot.

## 7. Left to the Builder

- Exact bundling tooling choice (`tsup` / `esbuild` / `vite`) for `packages/mcp` and `packages/extension`.
- Visual styling and icons of the Chrome Extension popup (`popup.html` / `popup.css`).
- Internal file/module breakdown inside `packages/mcp/src/` and `packages/extension/src/`.
- Exact test fixture HTML pages and Vitest configuration.
