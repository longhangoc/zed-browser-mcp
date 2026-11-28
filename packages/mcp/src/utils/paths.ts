import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const EXTENSION_ID_RE = /^[a-p]{32}$/;

export function getHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.ZED_BROWSER_MCP_HOME?.trim();
  if (override && override.length > 0) {
    return path.resolve(override);
  }
  return path.join(os.homedir(), ".zed-browser-mcp");
}

export function ensureHomeDir(homeDir: string): string {
  fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(homeDir, 0o700);
  } catch {
    // Ignore chmod failures on filesystems that do not support POSIX modes.
  }
  return homeDir;
}

export function daemonJsonPath(homeDir: string, port?: number): string {
  if (port !== undefined && port > 0) {
    return path.join(homeDir, `daemon-${port}.json`);
  }
  return path.join(homeDir, "daemon.json");
}

export function daemonStartingPath(homeDir: string, port?: number): string {
  if (port !== undefined && port > 0) {
    return path.join(homeDir, `daemon-${port}.starting.json`);
  }
  return path.join(homeDir, "daemon.starting.json");
}

export function daemonLogPath(homeDir: string): string {
  return path.join(homeDir, "daemon.log");
}

export function fileUriToPath(uriOrPath: string): string {
  if (uriOrPath.startsWith("file://")) {
    try {
      return fileURLToPath(uriOrPath);
    } catch {
      return uriOrPath;
    }
  }
  return uriOrPath;
}

export function expandTilde(rawPath: string): string {
  if (rawPath === "~") {
    return os.homedir();
  }
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return path.join(os.homedir(), rawPath.slice(2));
  }
  return rawPath;
}

export function resolveUserPath(
  rawPath: string,
  roots: readonly string[] = [],
  cwd: string = process.cwd(),
): string {
  const expanded = expandTilde(rawPath);
  const maybeFilePath = expanded.startsWith("file://") ? fileUriToPath(expanded) : expanded;

  if (path.isAbsolute(maybeFilePath)) {
    return path.normalize(maybeFilePath);
  }

  const firstRoot = roots.find((r) => r.trim().length > 0);
  const baseDir = firstRoot ? fileUriToPath(firstRoot) : cwd;
  return path.resolve(baseDir, maybeFilePath);
}

export function parseExtensionIdsEnv(raw: string | undefined = process.env.ZED_BROWSER_MCP_EXTENSION_IDS): string[] {
  if (!raw) {
    return [];
  }
  const ids = new Set<string>();
  for (const line of raw.split(/\r?\n/)) {
    const stripped = line.replace(/#.*$/, "");
    for (const token of stripped.split(/[\s,;]+/)) {
      const trimmed = token.trim();
      if (EXTENSION_ID_RE.test(trimmed)) {
        ids.add(trimmed);
      }
    }
  }
  return [...ids];
}
