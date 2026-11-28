import type { Locator, Page } from "playwright-core";
import { StepError } from "./output.js";

const REF_RE = /^(?:f\d+)?e\d+$/;

const ROOT_METHODS = new Set([
  "getByRole",
  "getByLabel",
  "getByText",
  "getByPlaceholder",
  "getByTestId",
  "locator",
]);

const CHAIN_METHODS = new Set([
  ...ROOT_METHODS,
  "first",
  "last",
  "nth",
  "filter",
]);

export type TargetArg =
  | string
  | number
  | boolean
  | RegExp
  | Target
  | { [key: string]: TargetArg };

export interface LocatorStep {
  method: string;
  args: TargetArg[];
}

export type Target =
  | { kind: "ref"; ref: string }
  | { kind: "locator"; steps: LocatorStep[] }
  | { kind: "css"; selector: string };

function isPlainObject(value: unknown): value is Record<string, TargetArg> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof RegExp) &&
    !("kind" in value)
  );
}

function isLocatorTarget(value: unknown): value is Extract<Target, { kind: "locator" }> {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { kind?: unknown }).kind === "locator" &&
    Array.isArray((value as { steps?: unknown }).steps)
  );
}

class LocatorExprParser {
  private pos = 0;

  constructor(private readonly input: string) {}

  parseChain(): Extract<Target, { kind: "locator" }> {
    this.skipWs();
    const steps: LocatorStep[] = [];
    const firstName = this.readIdentifier();
    if (!firstName || !ROOT_METHODS.has(firstName)) {
      throw new StepError(`Unsupported Playwright locator method "${firstName ?? ""}"`);
    }
    const firstArgs = this.readArgs();
    validateStep(firstName, firstArgs);
    steps.push({ method: firstName, args: firstArgs });

    while (true) {
      this.skipWs();
      if (this.pos >= this.input.length) {
        break;
      }
      if (this.input[this.pos] !== ".") {
        break;
      }
      this.pos += 1;
      this.skipWs();
      const method = this.readIdentifier();
      if (!method || !CHAIN_METHODS.has(method)) {
        throw new StepError(
          `Unsupported chained locator method "${method ?? ""}" in "${this.input}"`,
        );
      }
      const args = this.readArgs();
      validateStep(method, args);
      steps.push({ method, args });
    }

    return { kind: "locator", steps };
  }

  expectEnd(): void {
    this.skipWs();
    if (this.pos < this.input.length) {
      throw new StepError(
        `Unexpected trailing input in target "${this.input}" at position ${this.pos + 1}`,
      );
    }
  }

  private skipWs(): void {
    while (this.pos < this.input.length && /\s/.test(this.input[this.pos]!)) {
      this.pos += 1;
    }
  }

  private readIdentifier(): string | undefined {
    const start = this.pos;
    if (start >= this.input.length || !/[a-zA-Z_$]/.test(this.input[start]!)) {
      return undefined;
    }
    this.pos += 1;
    while (this.pos < this.input.length && /[a-zA-Z0-9_$]/.test(this.input[this.pos]!)) {
      this.pos += 1;
    }
    return this.input.slice(start, this.pos);
  }

  private readArgs(): TargetArg[] {
    this.skipWs();
    if (this.input[this.pos] !== "(") {
      throw new StepError(`Expected "(" in target "${this.input}" at position ${this.pos + 1}`);
    }
    this.pos += 1;
    const args: TargetArg[] = [];

    this.skipWs();
    if (this.input[this.pos] === ")") {
      this.pos += 1;
      return args;
    }

    while (this.pos < this.input.length) {
      args.push(this.readValue());
      this.skipWs();
      const ch = this.input[this.pos];
      if (ch === ",") {
        this.pos += 1;
        this.skipWs();
        if (this.input[this.pos] === ")") {
          this.pos += 1;
          return args;
        }
        continue;
      }
      if (ch === ")") {
        this.pos += 1;
        return args;
      }
      throw new StepError(
        `Expected "," or ")" in target "${this.input}" at position ${this.pos + 1}`,
      );
    }

    throw new StepError(`Unclosed "(" in target "${this.input}"`);
  }

  private readValue(): TargetArg {
    this.skipWs();
    if (this.pos >= this.input.length) {
      throw new StepError(`Unexpected end of target "${this.input}"`);
    }

    const ch = this.input[this.pos]!;
    if (ch === "'" || ch === '"') {
      return this.readString();
    }
    if (ch === "/") {
      return this.readRegExp();
    }
    if (ch === "{") {
      return this.readObject();
    }
    if (ch === "-" || /[0-9]/.test(ch)) {
      return this.readNumber();
    }

    const ident = this.readIdentifier();
    if (ident === "true") {
      return true;
    }
    if (ident === "false") {
      return false;
    }
    if (ident && ROOT_METHODS.has(ident)) {
      this.pos -= ident.length;
      return this.parseChain();
    }

    throw new StepError(
      `Unsupported argument expression in target "${this.input}" near position ${this.pos + 1}`,
    );
  }

  private readString(): string {
    const quote = this.input[this.pos]!;
    this.pos += 1;
    let out = "";

    while (this.pos < this.input.length) {
      const ch = this.input[this.pos]!;
      if (ch === quote) {
        this.pos += 1;
        return out;
      }
      if (ch === "\\") {
        this.pos += 1;
        if (this.pos >= this.input.length) {
          throw new StepError(`Unclosed string literal in target "${this.input}"`);
        }
        const esc = this.input[this.pos]!;
        this.pos += 1;
        switch (esc) {
          case "n":
            out += "\n";
            break;
          case "r":
            out += "\r";
            break;
          case "t":
            out += "\t";
            break;
          case "b":
            out += "\b";
            break;
          case "f":
            out += "\f";
            break;
          case "\\":
            out += "\\";
            break;
          case "'":
            out += "'";
            break;
          case '"':
            out += '"';
            break;
          case "u": {
            const hex = this.input.slice(this.pos, this.pos + 4);
            if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
              throw new StepError(`Invalid unicode escape in target "${this.input}"`);
            }
            out += String.fromCharCode(Number.parseInt(hex, 16));
            this.pos += 4;
            break;
          }
          default:
            out += esc;
            break;
        }
        continue;
      }
      out += ch;
      this.pos += 1;
    }

    throw new StepError(`Unclosed string literal in target "${this.input}"`);
  }

  private readRegExp(): RegExp {
    this.pos += 1; // skip opening '/'
    let pattern = "";
    let inCharClass = false;

    while (this.pos < this.input.length) {
      const ch = this.input[this.pos]!;
      if (ch === "\\") {
        if (this.pos + 1 >= this.input.length) {
          throw new StepError(`Unclosed RegExp literal in target "${this.input}"`);
        }
        pattern += ch + this.input[this.pos + 1]!;
        this.pos += 2;
        continue;
      }
      if (inCharClass) {
        if (ch === "]") {
          inCharClass = false;
        }
        pattern += ch;
        this.pos += 1;
        continue;
      }
      if (ch === "[") {
        inCharClass = true;
        pattern += ch;
        this.pos += 1;
        continue;
      }
      if (ch === "/") {
        this.pos += 1;
        const flagStart = this.pos;
        while (this.pos < this.input.length && /[a-zA-Z]/.test(this.input[this.pos]!)) {
          this.pos += 1;
        }
        const flags = this.input.slice(flagStart, this.pos);
        try {
          return new RegExp(pattern, flags);
        } catch (err) {
          throw new StepError(
            `Invalid RegExp literal in target "${this.input}": ${(err as Error).message}`,
          );
        }
      }
      pattern += ch;
      this.pos += 1;
    }

    throw new StepError(`Unclosed RegExp literal in target "${this.input}"`);
  }

  private readNumber(): number {
    const start = this.pos;
    if (this.input[this.pos] === "-") {
      this.pos += 1;
    }
    let hasDigits = false;
    while (this.pos < this.input.length && /[0-9]/.test(this.input[this.pos]!)) {
      hasDigits = true;
      this.pos += 1;
    }
    if (this.input[this.pos] === ".") {
      this.pos += 1;
      while (this.pos < this.input.length && /[0-9]/.test(this.input[this.pos]!)) {
        hasDigits = true;
        this.pos += 1;
      }
    }
    if (!hasDigits) {
      throw new StepError(`Invalid number in target "${this.input}" at position ${start + 1}`);
    }
    const raw = this.input.slice(start, this.pos);
    const num = Number(raw);
    if (!Number.isFinite(num)) {
      throw new StepError(`Invalid number "${raw}" in target "${this.input}"`);
    }
    return num;
  }

  private readObject(): Record<string, TargetArg> {
    this.pos += 1; // skip '{'
    const obj: Record<string, TargetArg> = {};

    this.skipWs();
    if (this.input[this.pos] === "}") {
      this.pos += 1;
      return obj;
    }

    while (this.pos < this.input.length) {
      this.skipWs();
      const ch = this.input[this.pos];
      let key: string | undefined;
      if (ch === "'" || ch === '"') {
        key = this.readString();
      } else {
        key = this.readIdentifier();
      }
      if (!key) {
        throw new StepError(
          `Expected object key in target "${this.input}" at position ${this.pos + 1}`,
        );
      }
      this.skipWs();
      if (this.input[this.pos] !== ":") {
        throw new StepError(
          `Expected ":" after key "${key}" in target "${this.input}" at position ${this.pos + 1}`,
        );
      }
      this.pos += 1;
      obj[key] = this.readValue();

      this.skipWs();
      const sep = this.input[this.pos];
      if (sep === ",") {
        this.pos += 1;
        this.skipWs();
        if (this.input[this.pos] === "}") {
          this.pos += 1;
          return obj;
        }
        continue;
      }
      if (sep === "}") {
        this.pos += 1;
        return obj;
      }
      throw new StepError(
        `Expected "," or "}" in object literal in target "${this.input}" at position ${this.pos + 1}`,
      );
    }

    throw new StepError(`Unclosed "{" in target "${this.input}"`);
  }
}

function validateStep(method: string, args: TargetArg[]): void {
  switch (method) {
    case "getByRole": {
      if (args.length < 1 || args.length > 2 || typeof args[0] !== "string") {
        throw new StepError("getByRole expects (role: string, options?: object)");
      }
      if (args[1] !== undefined && !isPlainObject(args[1])) {
        throw new StepError("getByRole options must be an object literal");
      }
      return;
    }
    case "getByLabel":
    case "getByText":
    case "getByPlaceholder": {
      if (
        args.length < 1 ||
        args.length > 2 ||
        (typeof args[0] !== "string" && !(args[0] instanceof RegExp))
      ) {
        throw new StepError(`${method} expects (text: string | RegExp, options?: object)`);
      }
      if (args[1] !== undefined && !isPlainObject(args[1])) {
        throw new StepError(`${method} options must be an object literal`);
      }
      return;
    }
    case "getByTestId": {
      if (
        args.length !== 1 ||
        (typeof args[0] !== "string" && !(args[0] instanceof RegExp))
      ) {
        throw new StepError("getByTestId expects (testId: string | RegExp)");
      }
      return;
    }
    case "locator": {
      if (args.length < 1 || args.length > 2 || typeof args[0] !== "string") {
        throw new StepError("locator expects (selector: string, options?: object)");
      }
      if (args[1] !== undefined && !isPlainObject(args[1])) {
        throw new StepError("locator options must be an object literal");
      }
      return;
    }
    case "first":
    case "last": {
      if (args.length !== 0) {
        throw new StepError(`${method}() takes no arguments`);
      }
      return;
    }
    case "nth": {
      if (
        args.length !== 1 ||
        typeof args[0] !== "number" ||
        !Number.isInteger(args[0]) ||
        args[0] < 0
      ) {
        throw new StepError("nth() expects a non-negative integer index");
      }
      return;
    }
    case "filter": {
      if (args.length !== 1 || !isPlainObject(args[0])) {
        throw new StepError("filter() expects a single options object");
      }
      return;
    }
    default:
      throw new StepError(`Unsupported locator method "${method}"`);
  }
}

export function parseTarget(raw: string): Target {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new StepError("Target cannot be empty.");
  }

  if (REF_RE.test(trimmed)) {
    return { kind: "ref", ref: trimmed };
  }

  if (/^(?:getBy[A-Za-z0-9_$]*|locator)\s*\(/.test(trimmed)) {
    const parser = new LocatorExprParser(trimmed);
    const target = parser.parseChain();
    parser.expectEnd();
    return target;
  }

  return { kind: "css", selector: trimmed };
}

function resolveOptions(
  page: Page,
  options: Record<string, TargetArg> | undefined,
): Record<string, unknown> | undefined {
  if (!options) {
    return undefined;
  }
  const resolved: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(options)) {
    if (isLocatorTarget(val)) {
      resolved[key] = toLocator(page, val);
    } else {
      resolved[key] = val;
    }
  }
  return resolved;
}

function applyStep(page: Page, base: Page | Locator, step: LocatorStep): Locator {
  switch (step.method) {
    case "getByRole":
      return base.getByRole(
        step.args[0] as Parameters<Page["getByRole"]>[0],
        resolveOptions(page, step.args[1] as Record<string, TargetArg> | undefined),
      );
    case "getByLabel":
      return base.getByLabel(
        step.args[0] as string | RegExp,
        resolveOptions(page, step.args[1] as Record<string, TargetArg> | undefined),
      );
    case "getByText":
      return base.getByText(
        step.args[0] as string | RegExp,
        resolveOptions(page, step.args[1] as Record<string, TargetArg> | undefined),
      );
    case "getByPlaceholder":
      return base.getByPlaceholder(
        step.args[0] as string | RegExp,
        resolveOptions(page, step.args[1] as Record<string, TargetArg> | undefined),
      );
    case "getByTestId":
      return base.getByTestId(step.args[0] as string | RegExp);
    case "locator":
      return base.locator(
        step.args[0] as string,
        resolveOptions(page, step.args[1] as Record<string, TargetArg> | undefined),
      );
    case "first":
      return (base as Locator).first();
    case "last":
      return (base as Locator).last();
    case "nth":
      return (base as Locator).nth(step.args[0] as number);
    case "filter":
      return (base as Locator).filter(
        resolveOptions(page, step.args[0] as Record<string, TargetArg>),
      );
    default:
      throw new StepError(`Unsupported locator method "${step.method}"`);
  }
}

export function toLocator(page: Page, target: Target): Locator {
  switch (target.kind) {
    case "ref":
      return typeof page.getByRef === "function"
        ? page.getByRef(target.ref)
        : page.locator(`aria-ref=${target.ref}`);
    case "css":
      return page.locator(target.selector);
    case "locator": {
      const [first, ...rest] = target.steps;
      if (!first) {
        throw new StepError("Empty locator chain");
      }
      let current = applyStep(page, page, first);
      for (const step of rest) {
        current = applyStep(page, current, step);
      }
      return current;
    }
  }
}

function formatTargetArg(arg: TargetArg): string {
  if (arg instanceof RegExp) {
    return arg.toString();
  }
  if (isLocatorTarget(arg)) {
    return describeTarget(arg);
  }
  if (isPlainObject(arg)) {
    const entries = Object.entries(arg).map(([k, v]) => `${k}: ${formatTargetArg(v)}`);
    return `{ ${entries.join(", ")} }`;
  }
  return JSON.stringify(arg);
}

export function describeTarget(target: Target): string {
  switch (target.kind) {
    case "ref":
      return target.ref;
    case "css":
      return target.selector;
    case "locator":
      return target.steps
        .map((s) => `${s.method}(${s.args.map((a) => formatTargetArg(a)).join(", ")})`)
        .join(".");
  }
}
