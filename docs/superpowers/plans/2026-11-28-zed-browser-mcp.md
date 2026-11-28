# Zed Browser MCP & Chrome Extension Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a complete, self-contained Browser MCP ecosystem (Protocol, Node/TS MCP Server + Daemon with `playwright-core` CDP Bridge, Chrome MV3 Extension, and Rust WASM Zed Extension) strictly compatible with BrowserMCP v2 and installable in Zed via **Install Dev Extension**.

**Architecture:** Zed spawns a thin MCP stdio process (`packages/mcp/dist/index.js`) via the Rust `wasm32-wasip2` Zed Extension (`packages/zed-extension`). The thin process manages a singleton background daemon on `127.0.0.1:9210..9212` that pairs via ECDSA P-256 + 6-digit commitment SAS with a Chrome MV3 extension (`packages/extension`) and drives claimed tabs using `playwright-core` `connectOverCDP` through a local CDP bridge.

**Tech Stack:** TypeScript, Node.js (>= 20), pnpm workspaces, `@modelcontextprotocol/sdk`, `playwright-core`, `ws`, `tsup`, `vitest`, Chrome Manifest V3 (`chrome.debugger`), Rust (`zed_extension_api 0.7.0`, `wasm32-wasip2`).

**Spec:** [2026-11-28-zed-browser-mcp-design.md](file:///home/hangocvuonglong/Downloads/zed%20tien%20ich/docs/superpowers/specs/2026-11-28-zed-browser-mcp-design.md)

## Global Constraints

- Namespace & isolation: `RELAY_PRODUCT = "zed-browser-mcp"`, `RELAY_PROTOCOL_VERSION = 1`, `RELAY_PORTS = [9210, 9211, 9212]`, home directory `~/.zed-browser-mcp` (overridable via `ZED_BROWSER_MCP_HOME`).
- Never bind, probe-kill, or interfere with ports `9009–9012` or read/write `~/.browsermcp`.
- Single MCP tool named `browser` accepting `{ commands: string }` with `annotations: { title: "Browser", readOnlyHint: false, destructiveHint: true, openWorldHint: true }`.
- Output limits: `READ_CAP = 10_000`, `READ_CAP_MAX = 75_000`, `RESPONSE_CAP = 80_000`, `MAX_IMAGES = 3`; `screenshot` JPEG longest side `<= 1568` px; `download` max `25` MB.
- Filesystem I/O (`upload`, `screenshot --path`, `pdf`, `download`) runs in thin process under host user permissions: expands `~`, accepts absolute paths, resolves relative paths against first MCP root (fallback `process.cwd()`).
- Chrome extension safety: block `chrome://`, `chrome-extension://`, `devtools://`, `about:`, `edge://`; block incognito tabs unless `isAllowedIncognitoAccess()` is true; refuse attach/CDP while `paused` or unpaired.
- Zed extension uses `zed_extension_api = "0.7.0"` (`wasm32-wasip2`), resolving Node via `zed::node_binary_path()?` and MCP server via `settings.server_path` fallback `concat!(env!("CARGO_MANIFEST_DIR"), "/../mcp/dist/index.js")`.
- Tests must never bind `9210–9212` or touch `~/.zed-browser-mcp`: use random/ephemeral ports and temp `ZED_BROWSER_MCP_HOME`.

## Review Focus

1. **Cross-port pairing relay attack:** Extension dialing `9211` receives a `welcome` signed by daemon on `9210` — `verifyWelcome()` must reject the signature because `port` is signed inside `pairingPayload()`. (Tested in Task 1)
2. **Multi-profile tab ID collision:** Two connected Chrome profiles both report native tab ID `1` — `RelayBackend` must assign the second profile's tab a unique public ID `>= 100001` and preserve it across reconnects when URL matches. (Tested in Task 5)
3. **Batch syntax abort & secret redaction:** A multi-line batch containing `fill #pw "my-secret"` followed by a broken quote on line 2 must abort before executing step 1 and never echo `"my-secret"` in errors. (Tested in Task 2 & Task 4)
4. **Hidden background tab visibility failure:** Running `click` or `screenshot` when `document.visibilityState` remains `"hidden"` after `Emulation.setFocusEmulationEnabled` must fail immediately with `HIDDEN_TAB_MESSAGE` rather than hanging. (Tested in Task 3)
5. **Extension URL & incognito filtering:** State reports and attach requests for `chrome://settings`, `chrome-extension://...`, `devtools://...`, or incognito tabs (when disallowed) must be filtered/rejected by the extension regardless of daemon requests. (Tested in Task 7)

---

### Task 1: Workspace Scaffold & Shared Protocol (`packages/protocol`)

**Files:**
- Create: `package.json`
- Create: `pnpm-workspace.yaml`
- Create: `tsconfig.base.json`
- Create: `.gitignore`
- Create: `packages/protocol/package.json`
- Create: `packages/protocol/tsconfig.json`
- Create: `packages/protocol/vitest.config.ts`
- Create: `packages/protocol/src/index.ts`
- Test: `packages/protocol/src/index.test.ts`

**Interfaces:**
- Consumes: WebCrypto (`globalThis.crypto.subtle`)
- Produces:
  - Constants: `RELAY_PRODUCT`, `RELAY_PROTOCOL_VERSION`, `RELAY_PORTS`, `SELF_BUILT_EXTENSION_ID`, `RelayCloseCode`
  - Functions: `isValidRelayPort(port: number): boolean`, `pairingPayload(challenge: string, port: number, pairingCommitment: string): string`, `createPairingNonce(): string`, `pairingCommitment(daemonNonce: string): Promise<string>`, `pairingCode(publicKey: string, extensionNonce: string, daemonNonce: string): Promise<string>`, `verifyWelcome(welcome: WelcomeMessage, challenge: string, port: number): Promise<boolean>`, `pairingRequiredMessage(code?: string): string`
  - Types: `ExtensionMessage`, `DaemonMessage`, `ClientMessage`, `DaemonToClientMessage`, `TabSnapshot`, `PairingStatus`

- [ ] **Step 1: Initialize git repo and monorepo workspace config**

Create `package.json`, `pnpm-workspace.yaml` (`packages/*`), `tsconfig.base.json` (ES2022, NodeNext/Bundler strict mode), and `.gitignore` (`node_modules`, `dist`, `.output`, `target`, `*.log`). Initialize git if `.git` does not exist.

- [ ] **Step 2: Write the failing protocol tests**

Create `packages/protocol/src/index.test.ts`:
```ts
import { describe, expect, it } from "vitest";
import { webcrypto } from "node:crypto";
import {
  RELAY_PORTS,
  RELAY_PRODUCT,
  isValidRelayPort,
  pairingPayload,
  createPairingNonce,
  pairingCommitment,
  pairingCode,
  verifyWelcome,
} from "./index.js";

describe("protocol", () => {
  it("exposes isolated relay constants and port validation", () => {
    expect(RELAY_PRODUCT).toBe("zed-browser-mcp");
    expect(RELAY_PORTS).toEqual([9210, 9211, 9212]);
    expect(isValidRelayPort(9210)).toBe(true);
    expect(isValidRelayPort(80)).toBe(false);
    expect(isValidRelayPort(9009)).toBe(false);
  });

  it("derives identical 6-digit pairing codes and rejects cross-port relay welcome", async () => {
    const keyPair = await webcrypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    );
    const spki = Buffer.from(await webcrypto.subtle.exportKey("spki", keyPair.publicKey)).toString("base64");
    const challenge = createPairingNonce();
    const daemonNonce = createPairingNonce();
    const extNonce = createPairingNonce();
    const commitment = await pairingCommitment(daemonNonce);
    const payload = pairingPayload(challenge, 9210, commitment);
    const sig = Buffer.from(
      await webcrypto.subtle.sign(
        { name: "ECDSA", hash: "SHA-256" },
        keyPair.privateKey,
        new TextEncoder().encode(payload),
      ),
    ).toString("base64");

    const welcome = {
      type: "welcome" as const,
      protocolVersion: 1,
      publicKey: spki,
      pairingCommitment: commitment,
      signature: sig,
    };

    expect(await verifyWelcome(welcome, challenge, 9210)).toBe(true);
    expect(await verifyWelcome(welcome, challenge, 9211)).toBe(false);
    const codeA = await pairingCode(spki, extNonce, daemonNonce);
    const codeB = await pairingCode(spki, extNonce, daemonNonce);
    expect(codeA).toMatch(/^\d{3} \d{3}$/);
    expect(codeA).toBe(codeB);
  });
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `pnpm --filter @zed-browser-mcp/protocol test`
Expected: FAIL because `packages/protocol/src/index.ts` does not exist.

- [ ] **Step 4: Implement `packages/protocol/src/index.ts`**

Implement constants, `isValidRelayPort`, ECDSA P-256 `PAIRING_KEY_ALGORITHM`, `pairingPayload`, `createPairingNonce`, `pairingCommitment`, `pairingCode`, `verifyWelcome`, `pairingRequiredMessage`, `RelayCloseCode`, and discriminated union types `ExtensionMessage`, `DaemonMessage`, `ClientMessage`, `DaemonToClientMessage`. Note `isValidRelayPort` must reject `9009–9012`? Actually `isValidRelayPort` accepts `1024..65535` except `9009` (legacy BrowserMCP v1 kill-port) as spec'd, while default `RELAY_PORTS` is `[9210, 9211, 9212]`.

- [ ] **Step 5: Install workspace dependencies and run protocol tests & typecheck**

Run: `pnpm install && pnpm --filter @zed-browser-mcp/protocol test && pnpm --filter @zed-browser-mcp/protocol build`
Expected: PASS (all tests green, `dist/index.js` and `dist/index.d.ts` emitted).

- [ ] **Step 6: Commit**

```bash
git add package.json pnpm-workspace.yaml tsconfig.base.json .gitignore packages/protocol pnpm-lock.yaml
git commit -m "feat(protocol): scaffold monorepo and implement pairing protocol"
```

---

### Task 2: Command Parser, Output Bounds & `browser` Tool Schema (`packages/mcp`)

**Files:**
- Create: `packages/mcp/package.json`
- Create: `packages/mcp/tsconfig.json`
- Create: `packages/mcp/tsup.config.ts`
- Create: `packages/mcp/vitest.config.ts`
- Create: `packages/mcp/src/contracts.ts`
- Create: `packages/mcp/src/commands/parser.ts`
- Create: `packages/mcp/src/commands/output.ts`
- Create: `packages/mcp/src/commands/instructions.ts`
- Create: `packages/mcp/src/tools/browser.ts`
- Test: `packages/mcp/src/commands/parser.test.ts`
- Test: `packages/mcp/src/commands/output.test.ts`

**Interfaces:**
- Consumes: `@modelcontextprotocol/sdk/types.js` (`Tool`)
- Produces:
  - `src/contracts.ts`: `Capability`, `SessionIO`, `BrowserBackend`, `TabInfo`, `BrowserInfo`
  - `src/commands/parser.ts`: `Token`, `CommandLine`, `ParseError`, `ParsedArgs`, `FlagSpec`, `parseCommands(input: string | string[]): CommandLine[]`, `commandName(source: string): string`, `tokenize(line: string): Token[]`, `parseArgs(command: string, tokens: Token[], spec: FlagSpec): ParsedArgs`
  - `src/commands/output.ts`: `READ_CAP = 10_000`, `READ_CAP_MAX = 75_000`, `RESPONSE_CAP = 80_000`, `MAX_IMAGES = 3`, `StepError`, `readCap(flag)`, `cap(text, max, hint?)`, `capTail(text, max)`, `errorMessage(err)`, `isPageClosedError(err)`, `compactJson(val)`, `sleep(ms)`
  - `src/commands/instructions.ts`: `INSTRUCTIONS`
  - `src/tools/browser.ts`: `browserTool(capabilities?: readonly Capability[]): Tool`, `browserDescription(capabilities?: readonly Capability[]): string`

- [ ] **Step 1: Scaffold `packages/mcp/package.json`, `tsconfig.json`, `tsup.config.ts`, `vitest.config.ts`, and `src/contracts.ts`**

Add dependencies `@zed-browser-mcp/protocol` (`workspace:*`), `@modelcontextprotocol/sdk`, `playwright-core`, `ws` and devDependencies `tsup`, `vitest`, `typescript`, `@types/node`, `@types/ws`. Define `BrowserBackend`, `SessionIO`, `Capability` (`"cdp"`), and `TabInfo` in `src/contracts.ts`.

- [ ] **Step 2: Write failing parser and output tests**

Create `packages/mcp/src/commands/parser.test.ts` and `output.test.ts`:
```ts
// parser.test.ts
it("preserves nested locators as single tokens and keeps eval backslashes verbatim", () => {
  expect(tokenize("click getByRole('button', { name: 'Go' })")).toEqual([
    { text: "click", quoted: false },
    { text: "getByRole('button', { name: 'Go' })", quoted: false },
  ]);
  expect(tokenize('eval "() => /\\d+\\n/.test(el.textContent)" e1')).toEqual([
    { text: "eval", quoted: false },
    { text: "() => /\\d+\\n/.test(el.textContent)", quoted: true },
    { text: "e1", quoted: false },
  ]);
});

it("throws ParseError with column (not secret text) on unclosed quote", () => {
  expect(() => tokenize('fill #pw "my-secret')).toThrow(/column 10/);
  expect(() => tokenize('fill #pw "my-secret')).not.toThrow(/my-secret/);
});
```
And in `output.test.ts`: test `readCap` (`undefined -> 10_000`, `"all" -> 75_000`, invalid throws `StepError`), `cap` line-break truncation + hint, `capTail` keeping newest entries, `errorMessage` stripping Playwright call logs.

- [ ] **Step 3: Run tests to verify failure**

Run: `pnpm --filter @zed-browser-mcp/mcp test`
Expected: FAIL with missing module errors.

- [ ] **Step 4: Implement `parser.ts`, `output.ts`, `instructions.ts`, and `tools/browser.ts`**

Implement `tokenize` (handling `#` comments in `parseCommands`, single/double quotes, `eval` verbatim quotes, balanced `()[]{}` with nested quotes/regexes), `parseArgs`, `output.ts` helpers, `INSTRUCTIONS`, and `browserTool`.

- [ ] **Step 5: Run tests to verify pass**

Run: `pnpm --filter @zed-browser-mcp/mcp test`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/mcp pnpm-lock.yaml
git commit -m "feat(mcp): add contracts, command parser, output bounds, and browser tool schema"
```

---

### Task 3: Target Resolver, ARIA Snapshot Engine & Hidden-Tab Guard (`packages/mcp`)

**Files:**
- Create: `packages/mcp/src/commands/targets.ts`
- Create: `packages/mcp/src/commands/snapshot.ts`
- Create: `packages/mcp/src/commands/hidden-tabs.ts`
- Create: `packages/mcp/src/commands/actions.ts`
- Test: `packages/mcp/src/commands/targets.test.ts`
- Test: `packages/mcp/src/commands/snapshot.test.ts`
- Test: `packages/mcp/src/commands/hidden-tabs.test.ts`

**Interfaces:**
- Consumes: `playwright-core` (`Page`, `Locator`, `CDPSession`), `src/commands/output.ts` (`StepError`)
- Produces:
  - `targets.ts`: `Target`, `parseTarget(raw: string): Target`, `toLocator(page: Page, target: Target): Locator`
  - `snapshot.ts`: `SnapshotTree`, `takeSnapshot(page: Page, root?: Target): Promise<SnapshotTree>`, `interactiveOnly(tree: SnapshotTree): SnapshotTree`, `render(tree: SnapshotTree, opts?: { depth?: number }): string`, `find(tree: SnapshotTree, query: string): string[]`, `findByRef(page: Page, ref: string): Locator`
  - `hidden-tabs.ts`: `HIDDEN_TAB_MESSAGE`, `hiddenTabs.track(tabId, cdp)`, `hiddenTabs.ensureVisible(page)`
  - `actions.ts`: `ACTION_TIMEOUT_MS`, `FIND_TIMEOUT_MS`, `NAVIGATION_STEP_MS`, `resolveOne(page, target)`, `preparePointer(locator, source)`, `click(page, point)`, `hover(page, point)`, `drag(page, from, to)`, `withSettle(page, action)`, `waitForLoad(page)`

- [ ] **Step 1: Write failing tests for target parsing, snapshot filtering/rendering, and hidden-tab guard**

Create `targets.test.ts`, `snapshot.test.ts`, and `hidden-tabs.test.ts`:
- `targets.test.ts`: parses `e12`, `f1e3`, `getByRole('button', { name: 'Save' }).first()`, `getByLabel("Email")`, `locator('div.card').nth(1)`, and bare CSS `#login input`.
- `snapshot.test.ts`: verifies `interactiveOnly` keeps buttons/inputs/links/headings/landmarks/cells while pruning plain wrapper text, `render(..., { depth: 1 })` truncates depth, `find` returns matching lines with ancestors, and refs (`e1`, `f1e2`) format deterministically.
- `hidden-tabs.test.ts`: uses a mock `Page` whose `evaluate(() => document.visibilityState)` stays `"hidden"` even after re-enabling focus emulation, asserting `hiddenTabs.ensureVisible(page)` throws `StepError(HIDDEN_TAB_MESSAGE)`.

- [ ] **Step 2: Run tests to verify failure**

Run: `pnpm --filter @zed-browser-mcp/mcp test`
Expected: FAIL.

- [ ] **Step 3: Implement `targets.ts`, `snapshot.ts`, `hidden-tabs.ts`, and `actions.ts`**

Implement target parsing & safe chained Playwright locator builder (supporting `getByRole`, `getByLabel`, `getByText`, `getByPlaceholder`, `getByTestId`, `locator`, `.first()`, `.last()`, `.nth()`, `.filter()` without arbitrary `eval`), ARIA snapshot capture via `locator.ariaSnapshot()` with ref injection/tracking (`data-zed-mcp-ref` or ARIA node mapping per frame `f1e1`), `hiddenTabs` via `Emulation.setFocusEmulationEnabled`, and `actions.ts` pointer/settle helpers.

- [ ] **Step 4: Run tests to verify pass**

Run: `pnpm --filter @zed-browser-mcp/mcp test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/mcp/src/commands/
git commit -m "feat(mcp): implement target resolver, ARIA snapshot engine, actions, and hidden-tab guard"
```

---

### Task 4: Command Engine, File IO Commands & Raw CDP (`packages/mcp`)

**Files:**
- Create: `packages/mcp/src/commands/tab-state.ts`
- Create: `packages/mcp/src/commands/save.ts`
- Create: `packages/mcp/src/commands/cdp.ts`
- Create: `packages/mcp/src/commands/commands.ts`
- Create: `packages/mcp/src/commands/engine.ts`
- Test: `packages/mcp/src/commands/save.test.ts`
- Test: `packages/mcp/src/commands/engine.test.ts`

**Interfaces:**
- Consumes: `src/contracts.ts`, `src/commands/parser.ts`, `output.ts`, `targets.ts`, `snapshot.ts`, `hidden-tabs.ts`, `actions.ts`
- Produces:
  - `save.ts`: `DOWNLOAD_MAX_BYTES = 25 * 1024 * 1024`, `screenshot(ctx)`, `pdf(ctx)`, `download(ctx)`
  - `cdp.ts`: `sendCdp(state, method, params?)`, `subscribe(state, event)`, `releaseAgentCdp(state)`
  - `tab-state.ts`: `TabState` (console/uncaught/requests ring buffers capped at 500, active `dialog`, agent `cdp` state)
  - `commands.ts`: `COMMANDS`, `COMMANDS_BY_NAME`, `availableCommands(caps)`
  - `engine.ts`: `CommandEngine` (`execute(sessionId, io, capabilities, commandsInput): Promise<CallToolResult>`)

- [ ] **Step 1: Write failing tests for `save.ts` and `engine.ts`**

Create `save.test.ts` and `engine.test.ts` using a stub `BrowserBackend` and mock `Page` / `SessionIO`:
- `save.test.ts`: verifies `screenshot` scales image longest side `<= 1568` px and calls `io.writeFile` when `--path` is passed; verifies `pdf` and `download` auto-number `(1)`, `(2)` on collision when `--path` is omitted and enforce `DOWNLOAD_MAX_BYTES` (25 MB).
- `engine.test.ts`: verifies batch execution (`✓` lines), secret redaction (`fill #pw "secret"` echoes `✓ fill #pw`), stopping on first error, pre-execution syntax abort without running step 1, `RESPONSE_CAP` & `MAX_IMAGES = 3` enforcement, reactive `dialog` interruption + `dialog accept`/`dismiss` resuming, `console --errors`, `requests --filter`, `request <id> --body`, `cdp` capability gating, and `help`.

- [ ] **Step 2: Run tests to verify failure**

Run: `pnpm --filter @zed-browser-mcp/mcp test`
Expected: FAIL.

- [ ] **Step 3: Implement `tab-state.ts`, `save.ts`, `cdp.ts`, `commands.ts`, and `engine.ts`**

Implement all commands matching BrowserMCP v2 semantics. For `screenshot` resizing to longest side `<= 1568` px without native binary dependencies, evaluate an offscreen canvas resize in browser context or CDP `Page.captureScreenshot` with viewport/clip scaling (`scale` factor `<= 1568 / max(width, height)`), ensuring JPEG output.

- [ ] **Step 4: Run tests to verify pass**

Run: `pnpm --filter @zed-browser-mcp/mcp test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/mcp/src/commands/
git commit -m "feat(mcp): implement command engine, file IO commands, and raw CDP support"
```

---

### Task 5: Relay Server, Extension Connection, CDP Bridge & `RelayBackend` (`packages/mcp`)

**Files:**
- Create: `packages/mcp/src/daemon/identity.ts`
- Create: `packages/mcp/src/relay/extension-ids.ts`
- Create: `packages/mcp/src/relay/messages.ts`
- Create: `packages/mcp/src/relay/bridge.ts`
- Create: `packages/mcp/src/relay/extension-connection.ts`
- Create: `packages/mcp/src/relay/browser-slot.ts`
- Create: `packages/mcp/src/relay/server.ts`
- Create: `packages/mcp/src/relay/backend.ts`
- Test: `packages/mcp/src/relay/bridge.test.ts`
- Test: `packages/mcp/src/relay/server.test.ts`
- Test: `packages/mcp/src/relay/backend.test.ts`

**Interfaces:**
- Consumes: `@zed-browser-mcp/protocol`, `playwright-core` (`chromium.connectOverCDP`), `ws`, `node:http`, `node:crypto`
- Produces:
  - `identity.ts`: `loadOrCreateIdentity(homeDir: string): Promise<Identity>`, `signPairingPayload(...)`
  - `extension-ids.ts`: `AllowedExtensionIds`
  - `bridge.ts`: `CdpBridge`
  - `server.ts`: `RelayServer` (`start()`, `close()`, `port`, `token`)
  - `backend.ts`: `RelayBackend` (implements `BrowserBackend`)

- [ ] **Step 1: Write failing tests for `CdpBridge`, `RelayServer`, and `RelayBackend`**

- `bridge.test.ts`: tests `Target.targetCreated` only fires for claimed tabs, `Runtime.enable` waits for `Page.getFrameTree`, per-session domain enable refcounting prevents a raw `cdp` session from disabling Playwright's `DOM`/`Page` domain, and auto-reattach happens on transient detach but not `canceled_by_user`/`paused`/`not_allowed`.
- `server.test.ts`: tests Host header DNS-rebinding rejection, `/status` CORS header for `chrome-extension://`, `/extension` Origin allowlist rejection/acceptance, `/client` & `/cdp` token rejection with browser `Origin` or bad token.
- `backend.test.ts`: tests pairing required message with 6-digit code before **Allow**, multi-browser slot allocation (`MAX_BROWSERS = 8`), and Review Focus #2: two browsers reporting native tab ID `1` map to `1` and `>= 100001`, preserving IDs across reconnects unless URL changed.

- [ ] **Step 2: Run tests to verify failure**

Run: `pnpm --filter @zed-browser-mcp/mcp test`
Expected: FAIL.

- [ ] **Step 3: Implement `identity.ts`, `extension-ids.ts`, `messages.ts`, `bridge.ts`, `extension-connection.ts`, `browser-slot.ts`, `server.ts`, and `backend.ts`**

Implement atomic `identity.json` creation (`0600` via temp file + `linkSync`), loopback HTTP/WS `RelayServer`, `ExtensionConnection` handshake/pairing state machine, `CdpBridge`, `BrowserSlot` (`MAX_BROWSERS = 8`, 16 remembered slots), and `RelayBackend` connecting Playwright `chromium.connectOverCDP(..., { noDefaults: true })`.

- [ ] **Step 4: Run tests to verify pass**

Run: `pnpm --filter @zed-browser-mcp/mcp test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/mcp/src/daemon/identity.ts packages/mcp/src/relay/
git commit -m "feat(mcp): implement relay server, pairing identity, CDP bridge, and Playwright backend"
```

---

### Task 6: Daemon Lifecycle, Thin Stdio MCP Process & Build (`packages/mcp`)

**Files:**
- Create: `packages/mcp/src/version.ts`
- Create: `packages/mcp/src/utils/paths.ts`
- Create: `packages/mcp/src/daemon/main.ts`
- Create: `packages/mcp/src/thin/files.ts`
- Create: `packages/mcp/src/thin/client.ts`
- Create: `packages/mcp/src/thin/main.ts`
- Create: `packages/mcp/src/index.ts`
- Test: `packages/mcp/src/daemon/daemon.test.ts`
- Test: `packages/mcp/src/thin/thin.test.ts`

**Interfaces:**
- Consumes: `src/relay/server.ts`, `src/relay/backend.ts`, `src/commands/engine.ts`, `src/tools/browser.ts`, `src/commands/instructions.ts`
- Produces:
  - `dist/index.js` (`#!/usr/bin/env node` MCP stdio entrypoint)
  - `dist/daemon.js` (detached background daemon entrypoint)

- [ ] **Step 1: Write failing tests for daemon lifecycle & thin client file IO**

- `daemon.test.ts`: using temp `ZED_BROWSER_MCP_HOME` and `--port <ephemeral>`, verifies `daemon.json` (`0600`) & `identity.json` (`0600`) creation, rotating `daemon.log`, idle shutdown timeout (shortened via test option/env), and `POST /shutdown` version replacement.
- `thin.test.ts`: verifies `resolveUserPath` expands `~`, keeps absolute paths, and resolves relative paths against first MCP root (or `cwd`); verifies thin client starts daemon on demand and forwards `tools/list` (`browser`) and `tools/call`.

- [ ] **Step 2: Run tests to verify failure**

Run: `pnpm --filter @zed-browser-mcp/mcp test`
Expected: FAIL.

- [ ] **Step 3: Implement `version.ts`, `utils/paths.ts`, `daemon/main.ts`, `thin/files.ts`, `thin/client.ts`, `thin/main.ts`, and `index.ts`**

Keep `src/index.ts` / `src/thin/` lightweight (must not import `playwright-core` or `relay` so Zed spawns it fast). Configure `tsup.config.ts` to emit `dist/index.js` (with `#!/usr/bin/env node` banner) and `dist/daemon.js`.

- [ ] **Step 4: Run tests, typecheck, and build `packages/mcp`**

Run: `pnpm --filter @zed-browser-mcp/mcp test && pnpm --filter @zed-browser-mcp/mcp typecheck && pnpm --filter @zed-browser-mcp/mcp build`
Expected: PASS, `packages/mcp/dist/index.js` and `packages/mcp/dist/daemon.js` exist.

- [ ] **Step 5: Commit**

```bash
git add packages/mcp
git commit -m "feat(mcp): implement thin stdio MCP process, daemon lifecycle, and tsup build"
```

---

### Task 7: Chrome MV3 Extension (`packages/extension`)

**Files:**
- Create: `packages/extension/package.json`
- Create: `packages/extension/tsconfig.json`
- Create: `packages/extension/tsup.config.ts`
- Create: `packages/extension/vitest.config.ts`
- Create: `packages/extension/src/extension-key.ts`
- Create: `packages/extension/src/safety.ts`
- Create: `packages/extension/src/storage.ts`
- Create: `packages/extension/src/background.ts`
- Create: `packages/extension/src/content.ts`
- Create: `packages/extension/src/popup.html`
- Create: `packages/extension/src/popup.css`
- Create: `packages/extension/src/popup.ts`
- Create: `packages/extension/scripts/build-manifest.mjs`
- Create: `packages/extension/icons/icon16.png`, `icon48.png`, `icon128.png`
- Test: `packages/extension/src/safety.test.ts`

**Interfaces:**
- Consumes: `@zed-browser-mcp/protocol`
- Produces: Unpacked Chrome MV3 bundle in `packages/extension/dist/` with deterministic `SELF_BUILT_EXTENSION_ID` matching `packages/protocol`

- [ ] **Step 1: Generate deterministic RSA public key for MV3 manifest & matching `SELF_BUILT_EXTENSION_ID`**

Generate a dedicated 2048-bit RSA public key (`extension-key.ts`) and derive Chrome's 32-char `a-p` extension ID from SHA-256 of the DER public key; update `SELF_BUILT_EXTENSION_ID` in `packages/protocol/src/index.ts` to match exactly.

- [ ] **Step 2: Write failing safety & pairing tests**

Create `packages/extension/src/safety.test.ts`:
- Verifies `isRestrictedUrl` blocks `chrome://settings`, `chrome-extension://abc`, `devtools://devtools`, `about:blank`? (allow `about:blank` for new blank tabs, block `about:config`/`chrome://*`/`edge://*`/`chrome-extension://*`/`devtools://*`).
- Verifies `filterControllableTabs(tabs, allowIncognito)` excludes restricted URLs and excludes incognito tabs when `allowIncognito === false`, while including them when `allowIncognito === true`.
- Verifies `canExecuteControlCommand(state)` returns false when `pairing !== "paired"` or `paused === true`.

- [ ] **Step 3: Run tests to verify failure**

Run: `pnpm --filter @zed-browser-mcp/extension test`
Expected: FAIL.

- [ ] **Step 4: Implement `safety.ts`, `storage.ts`, `background.ts`, `content.ts`, `popup.html`, `popup.css`, `popup.ts`, `build-manifest.mjs`, and icons**

- `background.ts`: probes `127.0.0.1:9210..9212` (or custom port in `chrome.storage.local`), connects `WS /extension`, verifies `welcome` signature & `pairingReveal`, sends `state`, handles `attach`/`detach`/`cdp`/`createTab`/`closeTab`/`activateTab` via `chrome.debugger` and `chrome.tabs`, keeps alive via `chrome.alarms`, updates badge (`ON`, `...`, `OFF`, `!`).
- `content.ts`: handles `removeBlockingFrames` messages cleanly.
- `popup.html` / `popup.css` / `popup.ts`: displays 6-digit pairing code + **Allow** / **Reject** when pending, connected state + **Stop / Resume** + profile label + port config (`auto` or `1024..65535`).
- `build-manifest.mjs`: writes `dist/manifest.json`, copies `popup.html`, `popup.css`, and `icons/` into `dist/`.

- [ ] **Step 5: Run tests, typecheck, and build `packages/extension`**

Run: `pnpm --filter @zed-browser-mcp/extension test && pnpm --filter @zed-browser-mcp/extension typecheck && pnpm --filter @zed-browser-mcp/extension build`
Expected: PASS, `packages/extension/dist/manifest.json` + bundled `background.js`, `content.js`, `popup.js` created.

- [ ] **Step 6: Commit**

```bash
git add packages/protocol packages/extension
git commit -m "feat(extension): implement Chrome MV3 debugger relay, safety guards, and pairing popup"
```

---

### Task 8: Zed MCP Server Extension (`packages/zed-extension`) & Full Verification

**Files:**
- Create: `packages/zed-extension/extension.toml`
- Create: `packages/zed-extension/Cargo.toml`
- Create: `packages/zed-extension/src/lib.rs`
- Create: `packages/zed-extension/README.md`
- Create: `README.md` (root quickstart for Zed + Chrome)

**Interfaces:**
- Consumes: `zed_extension_api = "0.7.0"`, `packages/mcp/dist/index.js`
- Produces: Zed Dev Extension at `packages/zed-extension/` compilable to `wasm32-wasip2`

- [ ] **Step 1: Ensure Rust toolchain (`rustup` + `wasm32-wasip2`) is available**

Check `cargo --version`. If missing, ask/install `rustup` non-interactively (`curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y`) and add target: `rustup target add wasm32-wasip2`.

- [ ] **Step 2: Create `packages/zed-extension/extension.toml`, `Cargo.toml`, and `src/lib.rs`**

- `extension.toml`:
  ```toml
  id = "zed-browser-mcp"
  name = "Browser MCP Server"
  version = "0.1.0"
  schema_version = 1
  description = "Model Context Protocol server for controlling Chrome/Chromium from Zed"
  authors = ["Local Developer"]
  repository = "https://github.com/browsermcp/mcp"

  [lib]
  kind = "Rust"
  version = "0.7.0"

  [context_servers.zed-browser-mcp]
  ```
- `src/lib.rs`:
  - `ZedBrowserMcpExtension` implementing `zed::Extension`:
    - `context_server_command`: reads `ContextServerSettings::for_project("zed-browser-mcp", project)` (supports `server_path?: String`, `port?: u16`, `extension_ids?: String`), gets `zed::node_binary_path()?`, resolves entrypoint (`server_path` non-empty, else `concat!(env!("CARGO_MANIFEST_DIR"), "/../mcp/dist/index.js")`), adds `--port` arg and `ZED_BROWSER_MCP_EXTENSION_IDS` env if configured.
    - `context_server_configuration`: returns Markdown instructions (how to load `packages/extension/dist` in `chrome://extensions`, click **Allow** on the 6-digit code), `default_settings: "{}"`, and JSON schema for `{ server_path, port, extension_ids }`.

- [ ] **Step 3: Write Rust unit tests and compile to `wasm32-wasip2`**

Add unit tests in `src/lib.rs` for settings parsing & command argument construction (`#[cfg(test)]`), run `cargo test` and `cargo build --target wasm32-wasip2 --release`.
Expected: PASS and `target/wasm32-wasip2/release/zed_browser_mcp.wasm` built cleanly.

- [ ] **Step 4: Run full workspace verification & Playwright Chromium end-to-end check**

Run:
1. `pnpm typecheck`
2. `pnpm test`
3. `pnpm build`
4. Verify `packages/mcp/dist/index.js` responds to MCP `initialize` + `tools/list` over stdio with the `browser` tool.

- [ ] **Step 5: Write root `README.md` & `packages/zed-extension/README.md` and commit**

Document exact steps:
1. `chrome://extensions` → Developer mode → **Load unpacked** → `packages/extension/dist`
2. Zed → **Extensions** (`Ctrl+Shift+X`) → **Install Dev Extension** → select `packages/zed-extension`
3. Open Zed Agent Panel → ask AI to open a page → verify 6-digit code & click **Allow** in Chrome popup.

```bash
git add packages/zed-extension README.md
git commit -m "feat(zed-extension): add Rust WASM Zed MCP extension and documentation"
```

---

## Self-Review Results

- **Spec coverage:** Every requirement in `docs/superpowers/specs/2026-11-28-zed-browser-mcp-design.md` maps directly to Tasks 1–8 (`protocol` -> Task 1, `mcp` commands/parser/output/snapshot/actions -> Tasks 2–4, `mcp` relay/bridge/Playwright -> Task 5, `mcp` thin/daemon/files -> Task 6, `extension` -> Task 7, `zed-extension` -> Task 8).
- **Step scan & proportion:** Steps specify exact files, signatures, spec constants, and test assertions without turning into full code transcripts.
- **Type consistency:** `RELAY_PRODUCT`, `RELAY_PROTOCOL_VERSION`, `RELAY_PORTS`, `SELF_BUILT_EXTENSION_ID`, `BrowserBackend`, `SessionIO`, `CommandEngine`, `CdpBridge`, `RelayBackend`, `server_path`, `port`, and `extension_ids` match identically across all tasks.
- **Review Focus coverage:** All 5 Review Focus items have dedicated assertions in Tasks 1, 2/4, 3, 5, and 7.
