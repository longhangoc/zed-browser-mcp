export const READ_CAP = 10_000;
export const READ_CAP_MAX = 75_000;
export const RESPONSE_CAP = 80_000;
export const MAX_IMAGES = 3;

export class StepError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "StepError";
  }
}

export function readCap(flag: string | boolean | undefined): number {
  if (flag === undefined) {
    return READ_CAP;
  }
  if (flag === "all") {
    return READ_CAP_MAX;
  }
  if (typeof flag === "string" && /^\d+$/.test(flag)) {
    const parsed = Number.parseInt(flag, 10);
    if (parsed > 0) {
      return Math.min(parsed, READ_CAP_MAX);
    }
  }
  throw new StepError(
    `Invalid --max value "${String(flag)}". Expected a positive integer or "all".`,
  );
}

export function cap(text: string, max: number, hint?: string): string {
  if (text.length <= max) {
    return text;
  }
  if (max <= 0) {
    return "";
  }

  const suffix = hint ? `\n... [truncated: ${hint}]` : "\n... [truncated]";
  if (max <= suffix.length) {
    return text.slice(0, max);
  }

  const budget = max - suffix.length;
  const slice = text.slice(0, budget);
  const lastNewline = slice.lastIndexOf("\n");
  const cut =
    lastNewline >= Math.floor(budget * 0.5) ? slice.slice(0, lastNewline) : slice;
  return `${cut}${suffix}`;
}

export function capTail(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }
  if (max <= 0) {
    return "";
  }

  const prefix = "... [older entries truncated]\n";
  if (max <= prefix.length) {
    return text.slice(text.length - max);
  }

  const budget = max - prefix.length;
  const tail = text.slice(text.length - budget);
  const firstNewline = tail.indexOf("\n");
  const body =
    firstNewline !== -1 && tail.length - firstNewline - 1 >= Math.floor(budget * 0.5)
      ? tail.slice(firstNewline + 1)
      : tail;
  return `${prefix}${body}`;
}

export function errorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/\r?\nCall log:[\s\S]*$/i, "").trim();
}

const PAGE_CLOSED_RE =
  /target (?:page, context or browser )?has been closed|target closed|page has been closed|page closed|browser has been closed|context has been closed|session closed/i;

const TAB_UNAVAILABLE_RE =
  /\btab (?:\d+ )?(?:not found|is no longer open)\b|restricted browser url cannot be controlled|incognito access is not enabled|cannot access (?:a )?chrome(?:-extension)?:\/\/ url|no tab with given id/i;

export function isPageClosedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return PAGE_CLOSED_RE.test(msg);
}

export function isTabUnavailableError(err: unknown): boolean {
  if (isPageClosedError(err)) {
    return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return TAB_UNAVAILABLE_RE.test(msg);
}

export function compactJson(val: unknown): string {
  if (val === undefined) {
    return "undefined";
  }
  try {
    const serialized = JSON.stringify(val, (_key, value) =>
      typeof value === "bigint" ? value.toString() : value,
    );
    return serialized ?? "undefined";
  } catch {
    return String(val);
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
