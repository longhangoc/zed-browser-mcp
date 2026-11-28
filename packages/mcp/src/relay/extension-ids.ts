import fs from "node:fs";
import path from "node:path";
import { SELF_BUILT_EXTENSION_ID } from "@zed-browser-mcp/protocol";

const EXTENSION_ID_RE = /^[a-p]{32}$/;
const CHROME_EXTENSION_ORIGIN_RE = /^chrome-extension:\/\/([a-p]{32})$/;

function parseExtensionIdTokens(raw: string): string[] {
  const ids: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const stripped = line.replace(/#.*$/, "");
    for (const token of stripped.split(/[\s,;]+/)) {
      const trimmed = token.trim();
      if (EXTENSION_ID_RE.test(trimmed)) {
        ids.push(trimmed);
      }
    }
  }
  return ids;
}

export interface AllowedExtensionIdsOptions {
  homeDir?: string;
  envValue?: string;
  extraIds?: Iterable<string>;
}

export class AllowedExtensionIds {
  private readonly homeDir?: string;
  private readonly staticIds = new Set<string>();
  private readonly sessionIds = new Map<string, Set<string>>();

  constructor(options: AllowedExtensionIdsOptions = {}) {
    this.homeDir = options.homeDir;
    if (EXTENSION_ID_RE.test(SELF_BUILT_EXTENSION_ID)) {
      this.staticIds.add(SELF_BUILT_EXTENSION_ID);
    }

    const envRaw = options.envValue ?? process.env.ZED_BROWSER_MCP_EXTENSION_IDS ?? "";
    for (const id of parseExtensionIdTokens(envRaw)) {
      this.staticIds.add(id);
    }

    if (options.extraIds) {
      for (const id of options.extraIds) {
        if (EXTENSION_ID_RE.test(id)) {
          this.staticIds.add(id);
        }
      }
    }
  }

  private readDevFileIds(): Set<string> {
    if (!this.homeDir) {
      return new Set();
    }
    const devFile = path.join(this.homeDir, "dev-extension-ids");
    try {
      const raw = fs.readFileSync(devFile, "utf8");
      return new Set(parseExtensionIdTokens(raw));
    } catch {
      return new Set();
    }
  }

  addSessionIds(sessionId: string, ids: Iterable<string>): void {
    let set = this.sessionIds.get(sessionId);
    if (!set) {
      set = new Set();
      this.sessionIds.set(sessionId, set);
    }
    for (const id of ids) {
      if (EXTENSION_ID_RE.test(id)) {
        set.add(id);
      }
    }
  }

  removeSessionIds(sessionId: string): void {
    this.sessionIds.delete(sessionId);
  }

  isAllowed(extensionId: string): boolean {
    if (!EXTENSION_ID_RE.test(extensionId)) {
      return false;
    }
    if (this.staticIds.has(extensionId)) {
      return true;
    }
    for (const set of this.sessionIds.values()) {
      if (set.has(extensionId)) {
        return true;
      }
    }
    return this.readDevFileIds().has(extensionId);
  }

  isOriginAllowed(origin: string | undefined): boolean {
    if (!origin) {
      return false;
    }
    const match = CHROME_EXTENSION_ORIGIN_RE.exec(origin);
    if (!match) {
      return false;
    }
    return this.isAllowed(match[1]!);
  }

  list(): string[] {
    const combined = new Set<string>(this.staticIds);
    for (const set of this.sessionIds.values()) {
      for (const id of set) {
        combined.add(id);
      }
    }
    for (const id of this.readDevFileIds()) {
      combined.add(id);
    }
    return [...combined];
  }
}
