import path from "node:path";
import type { CDPSession, Page } from "playwright-core";
import type { BrowserBackend, Capability, SessionIO } from "../contracts.js";
import {
  ACTION_TIMEOUT_MS,
  click,
  drag,
  hover,
  NAVIGATION_STEP_MS,
  preparePointer,
  resolveOne,
  waitForLoad,
  withSettle,
} from "./actions.js";
import { releaseAgentCdp, sendCdp, subscribe, waitForCdpEvent } from "./cdp.js";
import { hiddenTabs } from "./hidden-tabs.js";
import {
  cap,
  capTail,
  compactJson,
  isTabUnavailableError,
  readCap,
  sleep,
  StepError,
} from "./output.js";
import type { CommandLine, FlagSpec, ParsedArgs } from "./parser.js";
import { download, pdf, screenshot } from "./save.js";
import { find, interactiveOnly, render, takeSnapshot } from "./snapshot.js";
import type { TabState } from "./tab-state.js";
import { parseTarget, toLocator } from "./targets.js";

export const DEFAULT_WAIT_TIMEOUT_MS = 10_000;
export const MAX_WAIT_TIMEOUT_MS = 60_000;

const STATIC_RESOURCE_TYPES = new Set(["image", "stylesheet", "font", "media"]);
const CDP_NAME_RE = /^[A-Za-z0-9_]+\.[A-Za-z0-9_]+$/;

export interface CommandResult {
  output?: string;
  image?: {
    data: string;
    mimeType: "image/jpeg";
  };
  echo?: string;
}

export interface TabSessionContext {
  tabId: number;
  page: Page;
  cdp: CDPSession;
  state: TabState;
}

export interface CommandContext {
  backend: BrowserBackend;
  io: SessionIO;
  capabilities: readonly Capability[];
  step: CommandLine;
  parsed: ParsedArgs;
  tabId?: number;
  page?: Page;
  cdp?: CDPSession;
  state?: TabState;
  setCurrentTabId(tabId: number | undefined): void;
  getTabContext(tabId?: number): Promise<TabSessionContext>;
  releaseTab(tabId: number): Promise<void>;
}

export interface CommandDef {
  name: string;
  usage: string;
  description: string;
  capability?: Capability;
  requiresTab: boolean;
  flags: FlagSpec;
  validate?: (parsed: ParsedArgs) => void;
  formatEcho?: (step: CommandLine, parsed: ParsedArgs) => string;
  run(ctx: CommandContext): Promise<CommandResult>;
}

function normalizeUrl(raw: string): string {
  const trimmed = raw.trim();
  if (/^(?:https?|file|about|data|blob):/i.test(trimmed)) {
    return trimmed;
  }
  if (/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(trimmed)) {
    return `http://${trimmed}`;
  }
  return `https://${trimmed}`;
}

function parsePositiveInt(raw: string, label: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new StepError(`Invalid ${label} "${raw}". Expected a positive integer.`);
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new StepError(`Invalid ${label} "${raw}". Expected a positive integer.`);
  }
  return value;
}

function parseNonNegativeInt(raw: string, label: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new StepError(`Invalid ${label} "${raw}". Expected a non-negative integer.`);
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new StepError(`Invalid ${label} "${raw}". Expected a non-negative integer.`);
  }
  return value;
}

function parseTimeoutFlag(flag: string | boolean | undefined): number {
  if (flag === undefined) {
    return DEFAULT_WAIT_TIMEOUT_MS;
  }
  if (typeof flag !== "string" || !/^\d+$/.test(flag)) {
    throw new StepError(
      `Invalid --timeout "${String(flag)}". Expected an integer between 1 and ${MAX_WAIT_TIMEOUT_MS}.`,
    );
  }
  const ms = Number.parseInt(flag, 10);
  if (ms <= 0 || ms > MAX_WAIT_TIMEOUT_MS) {
    throw new StepError(
      `Invalid --timeout ${ms}. Must be between 1 and ${MAX_WAIT_TIMEOUT_MS} ms.`,
    );
  }
  return ms;
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const pattern = escaped.replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${pattern}$`);
}

function guessMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case ".txt":
      return "text/plain";
    case ".html":
    case ".htm":
      return "text/html";
    case ".json":
      return "application/json";
    case ".csv":
      return "text/csv";
    case ".pdf":
      return "application/pdf";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".svg":
      return "image/svg+xml";
    case ".xml":
      return "application/xml";
    default:
      return "application/octet-stream";
  }
}

function requirePage(ctx: CommandContext): {
  page: Page;
  cdp: CDPSession;
  state: TabState;
  tabId: number;
} {
  if (!ctx.page || !ctx.cdp || !ctx.state || ctx.tabId === undefined) {
    throw new StepError("No active browser tab.");
  }
  return {
    page: ctx.page,
    cdp: ctx.cdp,
    state: ctx.state,
    tabId: ctx.tabId,
  };
}

function parseCdpJson(raw: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new StepError(`Invalid JSON params for cdp: ${(err as Error).message}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new StepError("CDP parameters must be a JSON object.");
  }
  return parsed as Record<string, unknown>;
}

export const COMMANDS: readonly CommandDef[] = [
  // Navigation
  {
    name: "goto",
    usage: "goto <url>",
    description: "Navigate the current tab to <url> and wait for load.",
    requiresTab: true,
    flags: {},
    validate({ args }) {
      if (args.length !== 1 || !args[0]!.trim()) {
        throw new StepError('Command "goto" requires <url>.');
      }
    },
    async run(ctx) {
      const { page } = requirePage(ctx);
      const url = normalizeUrl(ctx.parsed.args[0]!);
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: NAVIGATION_STEP_MS });
      await waitForLoad(page);
      return {};
    },
  },
  {
    name: "back",
    usage: "back",
    description: "Navigate back in tab history.",
    requiresTab: true,
    flags: {},
    validate({ args }) {
      if (args.length !== 0) {
        throw new StepError('Command "back" takes no arguments.');
      }
    },
    async run(ctx) {
      const { page } = requirePage(ctx);
      await page.goBack({ waitUntil: "domcontentloaded", timeout: NAVIGATION_STEP_MS });
      await waitForLoad(page);
      return {};
    },
  },
  {
    name: "forward",
    usage: "forward",
    description: "Navigate forward in tab history.",
    requiresTab: true,
    flags: {},
    validate({ args }) {
      if (args.length !== 0) {
        throw new StepError('Command "forward" takes no arguments.');
      }
    },
    async run(ctx) {
      const { page } = requirePage(ctx);
      await page.goForward({ waitUntil: "domcontentloaded", timeout: NAVIGATION_STEP_MS });
      await waitForLoad(page);
      return {};
    },
  },
  {
    name: "reload",
    usage: "reload",
    description: "Reload the current page.",
    requiresTab: true,
    flags: {},
    validate({ args }) {
      if (args.length !== 0) {
        throw new StepError('Command "reload" takes no arguments.');
      }
    },
    async run(ctx) {
      const { page } = requirePage(ctx);
      await page.reload({ waitUntil: "domcontentloaded", timeout: NAVIGATION_STEP_MS });
      await waitForLoad(page);
      return {};
    },
  },

  // Actions
  {
    name: "click",
    usage: "click <target>",
    description: "Click the element matched by <target>.",
    requiresTab: true,
    flags: {},
    validate({ args }) {
      if (args.length !== 1) {
        throw new StepError('Command "click" requires <target>.');
      }
    },
    async run(ctx) {
      const { page } = requirePage(ctx);
      const target = ctx.parsed.args[0]!;
      const locator = await resolveOne(page, target);
      const point = await preparePointer(locator, target);
      await withSettle(page, () => click(page, point));
      return {};
    },
  },
  {
    name: "fill",
    usage: 'fill <target> "<text>" [--submit]',
    description: "Fill an input/textarea matched by <target> and optionally press Enter.",
    requiresTab: true,
    flags: { boolean: ["submit"] },
    validate({ args }) {
      if (args.length !== 2) {
        throw new StepError('Command "fill" requires <target> and "<text>".');
      }
    },
    formatEcho(_step, parsed) {
      const target = parsed.args[0] ?? "";
      return parsed.flags.submit ? `fill ${target} --submit` : `fill ${target}`;
    },
    async run(ctx) {
      const { page } = requirePage(ctx);
      const [target, value] = ctx.parsed.args as [string, string];
      const submit = Boolean(ctx.parsed.flags.submit);
      const locator = await resolveOne(page, target);
      await hiddenTabs.ensureVisible(page);
      await withSettle(page, async () => {
        await locator.fill(value, { timeout: ACTION_TIMEOUT_MS });
        if (submit) {
          await locator.press("Enter", { timeout: ACTION_TIMEOUT_MS });
        }
      });
      return {};
    },
  },
  {
    name: "type",
    usage: 'type "<text>"',
    description: "Type text using the keyboard into the currently focused element.",
    requiresTab: true,
    flags: {},
    validate({ args }) {
      if (args.length !== 1) {
        throw new StepError('Command "type" requires "<text>".');
      }
    },
    formatEcho() {
      return "type";
    },
    async run(ctx) {
      const { page } = requirePage(ctx);
      const text = ctx.parsed.args[0]!;
      await hiddenTabs.ensureVisible(page);
      await withSettle(page, () => page.keyboard.type(text));
      return {};
    },
  },
  {
    name: "press",
    usage: "press <key>",
    description: "Press a keyboard key or shortcut (e.g. Enter, Escape, Control+A).",
    requiresTab: true,
    flags: {},
    validate({ args }) {
      if (args.length !== 1) {
        throw new StepError('Command "press" requires <key>.');
      }
    },
    async run(ctx) {
      const { page } = requirePage(ctx);
      const key = ctx.parsed.args[0]!;
      await hiddenTabs.ensureVisible(page);
      await withSettle(page, () => page.keyboard.press(key));
      return {};
    },
  },
  {
    name: "select",
    usage: 'select <target> "<value>"',
    description: "Select an option by value or label in a <select> element.",
    requiresTab: true,
    flags: {},
    validate({ args }) {
      if (args.length !== 2) {
        throw new StepError('Command "select" requires <target> and "<value>".');
      }
    },
    async run(ctx) {
      const { page } = requirePage(ctx);
      const [target, value] = ctx.parsed.args as [string, string];
      const locator = await resolveOne(page, target);
      await hiddenTabs.ensureVisible(page);
      await withSettle(page, () => locator.selectOption(value, { timeout: ACTION_TIMEOUT_MS }));
      return {};
    },
  },
  {
    name: "check",
    usage: "check <target>",
    description: "Check a checkbox or radio button.",
    requiresTab: true,
    flags: {},
    validate({ args }) {
      if (args.length !== 1) {
        throw new StepError('Command "check" requires <target>.');
      }
    },
    async run(ctx) {
      const { page } = requirePage(ctx);
      const locator = await resolveOne(page, ctx.parsed.args[0]!);
      await hiddenTabs.ensureVisible(page);
      await withSettle(page, () => locator.check({ timeout: ACTION_TIMEOUT_MS }));
      return {};
    },
  },
  {
    name: "uncheck",
    usage: "uncheck <target>",
    description: "Uncheck a checkbox.",
    requiresTab: true,
    flags: {},
    validate({ args }) {
      if (args.length !== 1) {
        throw new StepError('Command "uncheck" requires <target>.');
      }
    },
    async run(ctx) {
      const { page } = requirePage(ctx);
      const locator = await resolveOne(page, ctx.parsed.args[0]!);
      await hiddenTabs.ensureVisible(page);
      await withSettle(page, () => locator.uncheck({ timeout: ACTION_TIMEOUT_MS }));
      return {};
    },
  },
  {
    name: "hover",
    usage: "hover <target>",
    description: "Move pointer over <target>.",
    requiresTab: true,
    flags: {},
    validate({ args }) {
      if (args.length !== 1) {
        throw new StepError('Command "hover" requires <target>.');
      }
    },
    async run(ctx) {
      const { page } = requirePage(ctx);
      const target = ctx.parsed.args[0]!;
      const locator = await resolveOne(page, target);
      const point = await preparePointer(locator, target);
      await withSettle(page, () => hover(page, point));
      return {};
    },
  },
  {
    name: "drag",
    usage: "drag <from> <to>",
    description: "Drag from element <from> to element <to>.",
    requiresTab: true,
    flags: {},
    validate({ args }) {
      if (args.length !== 2) {
        throw new StepError('Command "drag" requires <from> and <to>.');
      }
    },
    async run(ctx) {
      const { page } = requirePage(ctx);
      const [from, to] = ctx.parsed.args as [string, string];
      const fromLoc = await resolveOne(page, from);
      const toLoc = await resolveOne(page, to);
      const fromPt = await preparePointer(fromLoc, from);
      const toPt = await preparePointer(toLoc, to);
      await withSettle(page, () => drag(page, fromPt, toPt));
      return {};
    },
  },
  {
    name: "scroll",
    usage: "scroll <down|up|top|bottom> [<target>]",
    description: "Scroll the page or a scrollable <target> element.",
    requiresTab: true,
    flags: {},
    validate({ args }) {
      if (args.length < 1 || args.length > 2) {
        throw new StepError('Command "scroll" expects <down|up|top|bottom> [<target>].');
      }
      const dir = args[0]!.toLowerCase();
      if (dir !== "down" && dir !== "up" && dir !== "top" && dir !== "bottom") {
        throw new StepError(
          `Invalid scroll direction "${args[0]}". Expected down, up, top, or bottom.`,
        );
      }
    },
    async run(ctx) {
      const { page } = requirePage(ctx);
      const dir = ctx.parsed.args[0]!.toLowerCase() as "down" | "up" | "top" | "bottom";
      const target = ctx.parsed.args[1];
      await hiddenTabs.ensureVisible(page);

      if (target) {
        const locator = await resolveOne(page, target);
        await locator.scrollIntoViewIfNeeded({ timeout: ACTION_TIMEOUT_MS });
        await locator.evaluate((el, direction) => {
          const step = Math.max(200, Math.floor((el.clientHeight || 500) * 0.8));
          switch (direction) {
            case "down":
              el.scrollBy(0, step);
              break;
            case "up":
              el.scrollBy(0, -step);
              break;
            case "top":
              el.scrollTo(0, 0);
              break;
            case "bottom":
              el.scrollTo(0, el.scrollHeight);
              break;
          }
        }, dir);
      } else {
        await page.evaluate((direction) => {
          const step = Math.max(200, Math.floor((window.innerHeight || 600) * 0.8));
          switch (direction) {
            case "down":
              window.scrollBy(0, step);
              break;
            case "up":
              window.scrollBy(0, -step);
              break;
            case "top":
              window.scrollTo(0, 0);
              break;
            case "bottom":
              window.scrollTo(0, document.documentElement.scrollHeight);
              break;
          }
        }, dir);
      }
      return {};
    },
  },
  {
    name: "upload",
    usage: "upload <target> <file>...",
    description: "Upload one or more local files to a file input <target>.",
    requiresTab: true,
    flags: {},
    validate({ args }) {
      if (args.length < 2) {
        throw new StepError('Command "upload" requires <target> and at least one <file>.');
      }
    },
    async run(ctx) {
      const { page } = requirePage(ctx);
      const [target, ...filePaths] = ctx.parsed.args as [string, ...string[]];
      const locator = await resolveOne(page, target);
      const files = await Promise.all(
        filePaths.map(async (filePath) => {
          const buffer = await ctx.io.readFile(filePath);
          return {
            name: path.basename(filePath),
            mimeType: guessMimeType(filePath),
            buffer,
          };
        }),
      );
      await withSettle(page, () => locator.setInputFiles(files, { timeout: ACTION_TIMEOUT_MS }));
      return {};
    },
  },

  // Waiting
  {
    name: "wait",
    usage:
      'wait <ms> | --text "<text>" | --gone "<text>" | --url <glob> | <target> [--timeout <ms>]',
    description: "Wait for a duration, text, URL pattern, or element visibility (max 60000 ms).",
    requiresTab: true,
    flags: { value: ["text", "gone", "url", "timeout"] },
    validate({ args, flags }) {
      parseTimeoutFlag(flags.timeout);
      const modes = [
        flags.text !== undefined,
        flags.gone !== undefined,
        flags.url !== undefined,
        args.length > 0,
      ].filter(Boolean).length;
      if (modes !== 1) {
        throw new StepError(
          'Command "wait" requires exactly one of <ms>, <target>, --text, --gone, or --url.',
        );
      }
      if (args.length > 1) {
        throw new StepError('Command "wait" accepts at most one positional argument.');
      }
      if (args.length === 1 && /^-?\d+$/.test(args[0]!)) {
        const ms = Number.parseInt(args[0]!, 10);
        if (ms < 0 || ms > MAX_WAIT_TIMEOUT_MS) {
          throw new StepError(
            `Invalid wait duration ${ms}. Must be between 0 and ${MAX_WAIT_TIMEOUT_MS} ms.`,
          );
        }
      }
    },
    async run(ctx) {
      const { page } = requirePage(ctx);
      const { args, flags } = ctx.parsed;
      const timeout = parseTimeoutFlag(flags.timeout);

      if (typeof flags.text === "string") {
        await page.getByText(flags.text).first().waitFor({ state: "visible", timeout });
        return {};
      }
      if (typeof flags.gone === "string") {
        await page.getByText(flags.gone).first().waitFor({ state: "hidden", timeout });
        return {};
      }
      if (typeof flags.url === "string") {
        await page.waitForURL(globToRegExp(flags.url), { timeout });
        return {};
      }

      const arg = args[0]!;
      if (/^\d+$/.test(arg)) {
        await sleep(Number.parseInt(arg, 10));
        return {};
      }

      const target = parseTarget(arg);
      await toLocator(page, target).first().waitFor({ state: "visible", timeout });
      return {};
    },
  },

  // Tabs & Browsers
  {
    name: "tab",
    usage: "tab list | new [<url>] [--browser <name|id>] | select <tabId> | close [<tabId>]",
    description: "List, open, select, or close browser tabs.",
    requiresTab: false,
    flags: { value: ["browser"] },
    validate({ args, flags }) {
      if (args.length < 1) {
        throw new StepError('Command "tab" requires a subcommand: list, new, select, or close.');
      }
      const sub = args[0]!.toLowerCase();
      switch (sub) {
        case "list":
          if (args.length !== 1 || flags.browser !== undefined) {
            throw new StepError('Usage: "tab list"');
          }
          break;
        case "new":
          if (args.length > 2) {
            throw new StepError('Usage: "tab new [<url>] [--browser <name|id>]"');
          }
          if (typeof flags.browser === "string" && !flags.browser.trim()) {
            throw new StepError('Flag "--browser" cannot be empty.');
          }
          break;
        case "select":
          if (args.length !== 2 || flags.browser !== undefined) {
            throw new StepError('Usage: "tab select <tabId>"');
          }
          parsePositiveInt(args[1]!, "tabId");
          break;
        case "close":
          if (args.length > 2 || flags.browser !== undefined) {
            throw new StepError('Usage: "tab close [<tabId>]"');
          }
          if (args.length === 2) {
            parsePositiveInt(args[1]!, "tabId");
          }
          break;
        default:
          throw new StepError(
            `Unknown tab subcommand "${args[0]}". Expected list, new, select, or close.`,
          );
      }
    },
    async run(ctx) {
      const sub = ctx.parsed.args[0]!.toLowerCase();
      switch (sub) {
        case "list": {
          const tabs = await ctx.backend.listTabs();
          if (tabs.length === 0) {
            return { output: "(no tabs)" };
          }
          const several = ctx.backend.browsers().several();
          const lines = tabs.map((t) => {
            const activeMark = t.active ? " *" : "";
            const browserPrefix = several ? ` [${t.browserLabel ?? t.browserId}]` : "";
            return `[${t.id}]${activeMark}${browserPrefix} ${t.title || "(untitled)"} — ${t.url}`;
          });
          return { output: lines.join("\n") };
        }
        case "new": {
          const url = ctx.parsed.args[1] ? normalizeUrl(ctx.parsed.args[1]!) : undefined;
          const browser =
            typeof ctx.parsed.flags.browser === "string" ? ctx.parsed.flags.browser : undefined;
          const tab = await ctx.backend.createTab(url, browser);
          ctx.setCurrentTabId(tab.id);
          return { output: `Opened tab [${tab.id}] ${tab.url}` };
        }
        case "select": {
          const tabId = parsePositiveInt(ctx.parsed.args[1]!, "tabId");
          try {
            const tab = await ctx.backend.selectTab(tabId);
            ctx.setCurrentTabId(tab.id);
            return { output: `Selected tab [${tab.id}] ${tab.title || tab.url}` };
          } catch (err) {
            if (isTabUnavailableError(err)) {
              await ctx.releaseTab(tabId);
            }
            throw err;
          }
        }
        case "close": {
          const targetId = ctx.parsed.args[1]
            ? parsePositiveInt(ctx.parsed.args[1]!, "tabId")
            : (ctx.tabId ?? (await ctx.backend.currentTabId()));
          try {
            await ctx.backend.closeTab(targetId);
          } catch (err) {
            if (targetId !== undefined && isTabUnavailableError(err)) {
              await ctx.releaseTab(targetId);
            }
            throw err;
          }
          if (targetId !== undefined) {
            await ctx.releaseTab(targetId);
            if (targetId === ctx.tabId) {
              ctx.setCurrentTabId(undefined);
            }
          }
          return {};
        }
        default:
          throw new StepError(`Unknown tab subcommand "${sub}".`);
      }
    },
  },
  {
    name: "browser",
    usage: 'browser list | use "<name>"|<id>',
    description: "List connected browser profiles or switch the active browser.",
    requiresTab: false,
    flags: {},
    validate({ args }) {
      if (args.length < 1) {
        throw new StepError('Command "browser" requires a subcommand: list or use.');
      }
      const sub = args[0]!.toLowerCase();
      if (sub === "list") {
        if (args.length !== 1) {
          throw new StepError('Usage: "browser list"');
        }
      } else if (sub === "use") {
        if (args.length !== 2) {
          throw new StepError('Usage: "browser use <name|id>"');
        }
      } else {
        throw new StepError(`Unknown browser subcommand "${args[0]}". Expected list or use.`);
      }
    },
    async run(ctx) {
      const sub = ctx.parsed.args[0]!.toLowerCase();
      const selector = ctx.backend.browsers();
      if (sub === "list") {
        const list = selector.list();
        if (list.length === 0) {
          return { output: "(no browsers connected)" };
        }
        const lines = list.map((b) => {
          const status = `${b.connected ? "connected" : "disconnected"}, ${b.pairing}${b.paused ? ", paused" : ""}`;
          return `[${b.id}] ${b.label ?? b.id} (${status}, ${b.tabCount} tabs)${b.active ? " *" : ""}`;
        });
        return { output: lines.join("\n") };
      }
      const chosen = selector.use(ctx.parsed.args[1]!);
      ctx.setCurrentTabId(undefined);
      return { output: `Using browser [${chosen.id}] ${chosen.label ?? chosen.id}` };
    },
  },

  // Snapshots & Reads
  {
    name: "snapshot",
    usage: "snapshot [<target>] [-i] [--depth N] [--max N|all]",
    description: "Capture an ARIA snapshot with element refs (e1, f1e2).",
    requiresTab: true,
    flags: { boolean: ["i"], value: ["depth", "max"] },
    validate({ args, flags }) {
      if (args.length > 1) {
        throw new StepError('Command "snapshot" accepts at most one <target>.');
      }
      if (flags.depth !== undefined) {
        parseNonNegativeInt(String(flags.depth), "--depth");
      }
      readCap(flags.max);
    },
    async run(ctx) {
      const { page } = requirePage(ctx);
      const maxChars = readCap(ctx.parsed.flags.max);
      const depth =
        typeof ctx.parsed.flags.depth === "string"
          ? parseNonNegativeInt(ctx.parsed.flags.depth, "--depth")
          : undefined;
      const root = ctx.parsed.args[0] ? parseTarget(ctx.parsed.args[0]!) : undefined;
      let tree = await takeSnapshot(page, root);
      if (ctx.parsed.flags.i) {
        tree = interactiveOnly(tree);
      }
      const rendered = render(tree, depth !== undefined ? { depth } : undefined);
      return {
        output: cap(rendered || "(empty)", maxChars, "use --depth or --max all"),
      };
    },
  },
  {
    name: "find",
    usage: 'find "<text>" [--max N|all]',
    description: "Search the current page ARIA snapshot for lines matching <text>.",
    requiresTab: true,
    flags: { value: ["max"] },
    validate({ args, flags }) {
      if (args.length !== 1) {
        throw new StepError('Command "find" requires "<text>".');
      }
      readCap(flags.max);
    },
    async run(ctx) {
      const { page } = requirePage(ctx);
      const maxChars = readCap(ctx.parsed.flags.max);
      const tree = await takeSnapshot(page);
      const matches = find(tree, ctx.parsed.args[0]!);
      const text = matches.length > 0 ? matches.join("\n") : "(no matches)";
      return { output: cap(text, maxChars, "use --max all") };
    },
  },
  {
    name: "get",
    usage:
      "get text|value|count [<target>] [--max N|all] | get attr <name> <target> | get url | get title",
    description: "Read text, input value, element count, attribute, URL, or page title.",
    requiresTab: true,
    flags: { value: ["max"] },
    validate({ args, flags }) {
      readCap(flags.max);
      if (args.length < 1) {
        throw new StepError(
          'Command "get" requires a subcommand: text, value, count, attr, url, or title.',
        );
      }
      const sub = args[0]!.toLowerCase();
      switch (sub) {
        case "url":
        case "title":
          if (args.length !== 1) {
            throw new StepError(`Usage: "get ${sub}"`);
          }
          break;
        case "text":
          if (args.length > 2) {
            throw new StepError('Usage: "get text [<target>] [--max N|all]"');
          }
          break;
        case "value":
        case "count":
          if (args.length !== 2) {
            throw new StepError(`Usage: "get ${sub} <target>"`);
          }
          break;
        case "attr":
          if (args.length !== 3) {
            throw new StepError('Usage: "get attr <name> <target>"');
          }
          break;
        default:
          throw new StepError(
            `Unknown get subcommand "${args[0]}". Expected text, value, count, attr, url, or title.`,
          );
      }
    },
    async run(ctx) {
      const { page } = requirePage(ctx);
      const { args, flags } = ctx.parsed;
      const maxChars = readCap(flags.max);
      const sub = args[0]!.toLowerCase();

      switch (sub) {
        case "url":
          return { output: page.url() };
        case "title":
          return { output: await page.title() };
        case "text": {
          const text = args[1]
            ? await (await resolveOne(page, args[1])).innerText({ timeout: ACTION_TIMEOUT_MS })
            : await page.locator("body").innerText({ timeout: ACTION_TIMEOUT_MS });
          return { output: cap(text, maxChars, "use --max all") };
        }
        case "value": {
          const locator = await resolveOne(page, args[1]!);
          const val = await locator.inputValue({ timeout: ACTION_TIMEOUT_MS });
          return { output: cap(val, maxChars, "use --max all") };
        }
        case "count": {
          const count = await toLocator(page, parseTarget(args[1]!)).count();
          return { output: String(count) };
        }
        case "attr": {
          const locator = await resolveOne(page, args[2]!);
          const val = await locator.getAttribute(args[1]!, { timeout: ACTION_TIMEOUT_MS });
          return { output: cap(val ?? "(null)", maxChars, "use --max all") };
        }
        default:
          throw new StepError(`Unknown get subcommand "${sub}".`);
      }
    },
  },
  {
    name: "eval",
    usage: 'eval "<function_or_expr>" [<target>] [--max N|all]',
    description: "Evaluate a JavaScript expression or function in page or element context.",
    requiresTab: true,
    flags: { value: ["max"] },
    validate({ args, flags }) {
      if (args.length < 1 || args.length > 2) {
        throw new StepError('Command "eval" requires "<function_or_expr>" and optional <target>.');
      }
      readCap(flags.max);
    },
    async run(ctx) {
      const { page, cdp } = requirePage(ctx);
      const maxChars = readCap(ctx.parsed.flags.max);
      const code = ctx.parsed.args[0]!;
      const target = ctx.parsed.args[1];

      let result: unknown;
      if (target) {
        const locator = await resolveOne(page, target);
        result = await locator.evaluate((el, source) => {
          let fn: (arg: Element) => unknown;
          try {
            fn = new Function("el", `return (${source});`) as (arg: Element) => unknown;
          } catch (compileErr) {
            if (!(compileErr instanceof SyntaxError)) {
              throw compileErr;
            }
            fn = new Function("el", source) as (arg: Element) => unknown;
          }
          const value = fn(el);
          return typeof value === "function" ? (value as (arg: Element) => unknown)(el) : value;
        }, code);
      } else {
        try {
          result = await page.evaluate((source) => {
            let fn: () => unknown;
            try {
              fn = new Function(`return (${source});`) as () => unknown;
            } catch (compileErr) {
              if (!(compileErr instanceof SyntaxError)) {
                throw compileErr;
              }
              fn = new Function(source) as () => unknown;
            }
            const value = fn();
            return typeof value === "function" ? (value as () => unknown)() : value;
          }, code);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (/unsafe-eval|EvalError/i.test(msg) && typeof cdp.send === "function") {
            const cdpRes = (await cdp.send("Runtime.evaluate", {
              expression: `(() => { const __v = (${code}); return typeof __v === "function" ? __v() : __v; })()`,
              returnByValue: true,
              awaitPromise: true,
            })) as { result?: { value?: unknown }; exceptionDetails?: { text?: string } };
            if (cdpRes.exceptionDetails) {
              throw new StepError(cdpRes.exceptionDetails.text ?? "Evaluation failed");
            }
            result = cdpRes.result?.value;
          } else {
            throw err;
          }
        }
      }

      return { output: cap(compactJson(result), maxChars, "use --max all") };
    },
  },
  {
    name: "console",
    usage: "console [--errors] [--max N|all]",
    description: "Inspect recent console messages and uncaught page errors (tail-capped).",
    requiresTab: true,
    flags: { boolean: ["errors"], value: ["max"] },
    validate({ args, flags }) {
      if (args.length !== 0) {
        throw new StepError('Command "console" takes no positional arguments.');
      }
      readCap(flags.max);
    },
    async run(ctx) {
      const { state } = requirePage(ctx);
      const maxChars = readCap(ctx.parsed.flags.max);
      const errorsOnly = Boolean(ctx.parsed.flags.errors);

      const combined = [
        ...state.console.map((c) => ({
          timestamp: c.timestamp,
          isError: c.type === "error",
          line: `[${c.type}] ${c.text}${c.location ? ` (${c.location})` : ""}`,
        })),
        ...state.uncaught.map((u) => ({
          timestamp: u.timestamp,
          isError: true,
          line: `[uncaught] ${u.message}`,
        })),
      ].sort((a, b) => a.timestamp - b.timestamp);

      const filtered = errorsOnly ? combined.filter((entry) => entry.isError) : combined;
      if (filtered.length === 0) {
        return { output: "(no console messages)" };
      }
      return { output: capTail(filtered.map((e) => e.line).join("\n"), maxChars) };
    },
  },
  {
    name: "requests",
    usage: 'requests [--static] [--filter "<text>"] [--max N|all]',
    description: "Inspect recent network requests (excluding static assets unless --static).",
    requiresTab: true,
    flags: { boolean: ["static"], value: ["filter", "max"] },
    validate({ args, flags }) {
      if (args.length !== 0) {
        throw new StepError('Command "requests" takes no positional arguments.');
      }
      readCap(flags.max);
    },
    async run(ctx) {
      const { state } = requirePage(ctx);
      const maxChars = readCap(ctx.parsed.flags.max);
      const includeStatic = Boolean(ctx.parsed.flags.static);
      const filterText =
        typeof ctx.parsed.flags.filter === "string"
          ? ctx.parsed.flags.filter.toLowerCase()
          : undefined;

      const matched = state.requests.filter((req) => {
        if (!includeStatic && STATIC_RESOURCE_TYPES.has(req.resourceType)) {
          return false;
        }
        if (filterText) {
          const haystack = `${req.method} ${req.status ?? ""} ${req.url}`.toLowerCase();
          return haystack.includes(filterText);
        }
        return true;
      });

      if (matched.length === 0) {
        return { output: "(no matching requests)" };
      }

      const lines = matched.map((req) => {
        const statusStr = req.failed
          ? `FAILED${req.failureText ? ` (${req.failureText})` : ""}`
          : req.status !== undefined
            ? String(req.status)
            : "pending";
        return `[${req.id}] ${req.method} ${statusStr} ${req.url} (${req.resourceType})`;
      });
      return { output: capTail(lines.join("\n"), maxChars) };
    },
  },
  {
    name: "request",
    usage: "request <id> [--body] [--max N|all]",
    description: "Inspect headers, post data, and optional response body of request <id>.",
    requiresTab: true,
    flags: { boolean: ["body"], value: ["max"] },
    validate({ args, flags }) {
      if (args.length !== 1) {
        throw new StepError('Command "request" requires <id>.');
      }
      parsePositiveInt(args[0]!, "request id");
      readCap(flags.max);
    },
    async run(ctx) {
      const { state } = requirePage(ctx);
      const maxChars = readCap(ctx.parsed.flags.max);
      const id = parsePositiveInt(ctx.parsed.args[0]!, "request id");
      const entry = state.requests.find((r) => r.id === id);
      if (!entry) {
        throw new StepError(`Request ${id} not found.`);
      }

      const parts = [
        `[${entry.id}] ${entry.method} ${entry.url}`,
        `Type: ${entry.resourceType}`,
        `Status: ${
          entry.failed
            ? `FAILED${entry.failureText ? ` (${entry.failureText})` : ""}`
            : entry.status !== undefined
              ? `${entry.status} ${entry.statusText ?? ""}`.trim()
              : "pending"
        }`,
      ];
      if (entry.requestHeaders) {
        parts.push(`Request Headers: ${compactJson(entry.requestHeaders)}`);
      }
      if (entry.postData !== undefined) {
        parts.push(`Post Data: ${entry.postData}`);
      }
      if (entry.responseHeaders) {
        parts.push(`Response Headers: ${compactJson(entry.responseHeaders)}`);
      }
      if (ctx.parsed.flags.body) {
        let bodyText = entry.body;
        if (bodyText === undefined && entry.getBody) {
          bodyText = await entry.getBody().catch(() => undefined);
        }
        parts.push(`Response Body:\n${bodyText ?? "(unavailable)"}`);
      }

      return { output: cap(parts.join("\n"), maxChars, "use --max all") };
    },
  },

  // Media & Files
  {
    name: "screenshot",
    usage: "screenshot [<target>] [--full] [--path <file>]",
    description:
      "Capture a JPEG screenshot (longest side <= 1568 px) and optionally save to --path.",
    requiresTab: true,
    flags: { boolean: ["full"], value: ["path"] },
    validate({ args, flags }) {
      if (args.length > 1) {
        throw new StepError('Command "screenshot" accepts at most one <target>.');
      }
      if (args.length === 1 && flags.full) {
        throw new StepError('Cannot combine a <target> selector with "--full".');
      }
    },
    async run(ctx) {
      const { page, cdp } = requirePage(ctx);
      const res = await screenshot({ page, cdp, io: ctx.io, args: ctx.parsed });
      return {
        image: { data: res.data, mimeType: res.mimeType },
        ...(res.path ? { output: `Saved screenshot to ${res.path}` } : {}),
      };
    },
  },
  {
    name: "pdf",
    usage: "pdf [<path>] [--landscape]",
    description: "Save the current page as a PDF file.",
    requiresTab: true,
    flags: { boolean: ["landscape"], value: ["path"] },
    validate({ args, flags }) {
      if (args.length > 1) {
        throw new StepError('Command "pdf" accepts at most one <path>.');
      }
      if (args.length === 1 && flags.path !== undefined) {
        throw new StepError('Specify either positional <path> or "--path", not both.');
      }
    },
    async run(ctx) {
      const { page, cdp } = requirePage(ctx);
      const res = await pdf({ page, cdp, io: ctx.io, args: ctx.parsed });
      return { output: `Saved PDF to ${res.path} (${res.byteLength} bytes)` };
    },
  },
  {
    name: "download",
    usage: "download <url>|<target> [--path <file>]",
    description: "Download a URL or link/element target inside page context (max 25 MB).",
    requiresTab: true,
    flags: { value: ["path"] },
    validate({ args }) {
      if (args.length !== 1) {
        throw new StepError('Command "download" requires <url> or <target>.');
      }
    },
    async run(ctx) {
      const { page, cdp } = requirePage(ctx);
      const res = await download({ page, cdp, io: ctx.io, args: ctx.parsed });
      return { output: `Downloaded ${res.byteLength} bytes to ${res.path}` };
    },
  },

  // Dialogs & Help
  {
    name: "dialog",
    usage: 'dialog accept ["<text>"] | dialog dismiss',
    description: "Accept (with optional prompt text) or dismiss an open JavaScript dialog.",
    requiresTab: true,
    flags: {},
    validate({ args }) {
      if (args.length < 1 || args.length > 2) {
        throw new StepError('Usage: dialog accept ["<text>"] | dialog dismiss');
      }
      const action = args[0]!.toLowerCase();
      if (action !== "accept" && action !== "dismiss") {
        throw new StepError(`Invalid dialog action "${args[0]}". Expected "accept" or "dismiss".`);
      }
      if (action === "dismiss" && args.length > 1) {
        throw new StepError('Command "dialog dismiss" does not accept prompt text.');
      }
    },
    formatEcho(_step, parsed) {
      const action = parsed.args[0]?.toLowerCase() ?? "";
      return `dialog ${action}`;
    },
    async run(ctx) {
      const { state } = requirePage(ctx);
      const active = state.dialog;
      if (!active) {
        throw new StepError("No active dialog.");
      }

      const action = ctx.parsed.args[0]!.toLowerCase();
      const promptText = ctx.parsed.args[1];
      state.dialog = undefined;

      if (action === "accept") {
        await active.dialog.accept(promptText);
      } else {
        await active.dialog.dismiss();
      }

      if (active.pendingStep) {
        await active.pendingStep;
      }
      return {};
    },
  },
  {
    name: "help",
    usage: "help [<command>]",
    description: "List available commands or show detailed usage for a specific command.",
    requiresTab: false,
    flags: {},
    validate({ args }) {
      if (args.length > 1) {
        throw new StepError('Usage: "help [<command>]"');
      }
    },
    async run(ctx) {
      const cmds = availableCommands(ctx.capabilities);
      const targetName = ctx.parsed.args[0]?.toLowerCase();
      if (!targetName) {
        return {
          output: cmds.map((c) => `${c.usage} — ${c.description}`).join("\n"),
        };
      }
      const def = COMMANDS_BY_NAME.get(targetName);
      if (!def || (def.capability && !ctx.capabilities.includes(def.capability))) {
        throw new StepError(`Unknown command "${targetName}". Run "help" to list commands.`);
      }
      const lines = [
        `Command: ${def.name}`,
        `Usage: ${def.usage}`,
        `Description: ${def.description}`,
      ];
      if (def.flags.boolean?.length) {
        lines.push(`Boolean flags: ${def.flags.boolean.map((f) => `--${f}`).join(", ")}`);
      }
      if (def.flags.value?.length) {
        lines.push(`Value flags: ${def.flags.value.map((f) => `--${f}`).join(", ")}`);
      }
      return { output: lines.join("\n") };
    },
  },

  // Raw CDP (--caps cdp)
  {
    name: "cdp",
    usage:
      "cdp <Domain.method> [<json>] | cdp on <Domain.event>... | cdp events [<Domain.event>] [--max N] | cdp wait <Domain.event> [--timeout ms]",
    description:
      "Send raw CDP commands or subscribe/wait for CDP events (requires --caps cdp).",
    capability: "cdp",
    requiresTab: true,
    flags: { value: ["max", "timeout"] },
    validate({ args, flags }) {
      if (args.length < 1) {
        throw new StepError(
          'Command "cdp" requires <Domain.method>, "on", "events", or "wait".',
        );
      }
      const sub = args[0]!;
      if (sub === "on") {
        if (args.length < 2) {
          throw new StepError('Usage: "cdp on <Domain.event>..."');
        }
        for (const ev of args.slice(1)) {
          if (!CDP_NAME_RE.test(ev)) {
            throw new StepError(`Invalid CDP event "${ev}". Expected <Domain>.<event>.`);
          }
        }
        return;
      }
      if (sub === "events") {
        if (args.length > 2) {
          throw new StepError('Usage: "cdp events [<Domain.event>] [--max N|all]"');
        }
        readCap(flags.max);
        return;
      }
      if (sub === "wait") {
        if (args.length !== 2) {
          throw new StepError('Usage: "cdp wait <Domain.event> [--timeout ms]"');
        }
        if (!CDP_NAME_RE.test(args[1]!)) {
          throw new StepError(`Invalid CDP event "${args[1]}". Expected <Domain>.<event>.`);
        }
        parseTimeoutFlag(flags.timeout);
        return;
      }
      if (!CDP_NAME_RE.test(sub)) {
        throw new StepError(`Invalid CDP method "${sub}". Expected <Domain>.<method>.`);
      }
      if (args.length > 2) {
        throw new StepError('Usage: "cdp <Domain.method> [<json>]"');
      }
      if (args.length === 2) {
        parseCdpJson(args[1]!);
      }
    },
    async run(ctx) {
      const { state } = requirePage(ctx);
      const { args, flags } = ctx.parsed;
      const sub = args[0]!;

      if (sub === "on") {
        for (const ev of args.slice(1)) {
          subscribe(state, ev);
        }
        return { output: `Subscribed to ${args.slice(1).join(", ")}` };
      }

      if (sub === "events") {
        const maxChars = readCap(flags.max);
        const filterEvent = args[1];
        const matching = filterEvent
          ? state.cdp.events.filter((e) => e.event === filterEvent)
          : state.cdp.events;
        if (matching.length === 0) {
          return { output: "(no CDP events)" };
        }
        const lines = matching.map((e) => `${e.event} ${compactJson(e.params)}`);
        return { output: capTail(lines.join("\n"), maxChars) };
      }

      if (sub === "wait") {
        const timeout = parseTimeoutFlag(flags.timeout);
        const params = await waitForCdpEvent(state, args[1]!, timeout);
        return { output: cap(compactJson(params), readCap(flags.max), "use --max all") };
      }

      const params = args[1] ? parseCdpJson(args[1]) : undefined;
      const res = await sendCdp(state, sub, params);
      return { output: cap(compactJson(res), readCap(flags.max), "use --max all") };
    },
  },
];

export const COMMANDS_BY_NAME: ReadonlyMap<string, CommandDef> = new Map(
  COMMANDS.map((cmd) => [cmd.name, cmd]),
);

export function availableCommands(caps: readonly Capability[]): CommandDef[] {
  const capSet = new Set(caps);
  return COMMANDS.filter((cmd) => !cmd.capability || capSet.has(cmd.capability));
}

export { releaseAgentCdp };
