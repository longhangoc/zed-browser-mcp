export interface Token {
  text: string;
  quoted: boolean;
}

export interface CommandLine {
  step: number;
  line: number;
  source: string;
  tokens: Token[];
}

export interface FlagSpec {
  boolean?: readonly string[];
  value?: readonly string[];
}

export interface ParsedArgs {
  positional: Token[];
  flags: Record<string, string | boolean>;
  args: string[];
}

export class ParseError extends Error {
  readonly line?: number;
  readonly column?: number;

  constructor(
    message: string,
    location?: { line?: number; column?: number },
  ) {
    super(message);
    this.name = "ParseError";
    this.line = location?.line;
    this.column = location?.column;
  }
}

const MATCHING_CLOSE: Record<string, string> = {
  "(": ")",
  "[": "]",
  "{": "}",
};

const CLOSING_DELIMITERS = new Set([")", "]", "}"]);
const REGEX_PRECEDERS = new Set(["(", "[", "{", ",", ":", "=", "!", "&", "|", "?", ";"]);

export function commandName(source: string): string {
  const trimmed = source.trimStart();
  if (trimmed.length === 0 || trimmed.startsWith("#")) {
    return "";
  }
  const match = /^(\S+)/.exec(trimmed);
  return match ? match[1]!.toLowerCase() : "";
}

function readQuoted(
  line: string,
  startIndex: number,
  verbatim: boolean,
): { value: string; nextIndex: number } {
  const quote = line[startIndex]!;
  const quoteColumn = startIndex + 1;
  let value = "";
  let i = startIndex + 1;

  while (i < line.length) {
    const ch = line[i]!;
    if (ch === quote) {
      return { value, nextIndex: i + 1 };
    }
    if (ch === "\\") {
      if (i + 1 >= line.length) {
        throw new ParseError(`Unclosed ${quote} quote at column ${quoteColumn}`, {
          column: quoteColumn,
        });
      }
      const next = line[i + 1]!;
      if (verbatim) {
        if (next === quote) {
          value += quote;
        } else {
          value += "\\" + next;
        }
        i += 2;
        continue;
      }

      switch (next) {
        case '"':
          value += '"';
          i += 2;
          break;
        case "'":
          value += "'";
          i += 2;
          break;
        case "\\":
          value += "\\";
          i += 2;
          break;
        case "/":
          value += "/";
          i += 2;
          break;
        case "b":
          value += "\b";
          i += 2;
          break;
        case "f":
          value += "\f";
          i += 2;
          break;
        case "n":
          value += "\n";
          i += 2;
          break;
        case "r":
          value += "\r";
          i += 2;
          break;
        case "t":
          value += "\t";
          i += 2;
          break;
        case "u": {
          const hex = line.slice(i + 2, i + 6);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
            throw new ParseError(`Invalid \\u escape at column ${i + 1}`, {
              column: i + 1,
            });
          }
          value += String.fromCharCode(Number.parseInt(hex, 16));
          i += 6;
          break;
        }
        default:
          value += "\\" + next;
          i += 2;
          break;
      }
      continue;
    }

    value += ch;
    i += 1;
  }

  throw new ParseError(`Unclosed ${quote} quote at column ${quoteColumn}`, {
    column: quoteColumn,
  });
}

function scanNestedQuotedRaw(line: string, startIndex: number): number {
  const quote = line[startIndex]!;
  const quoteColumn = startIndex + 1;
  let i = startIndex + 1;

  while (i < line.length) {
    const ch = line[i]!;
    if (ch === "\\") {
      if (i + 1 >= line.length) {
        throw new ParseError(`Unclosed ${quote} quote at column ${quoteColumn}`, {
          column: quoteColumn,
        });
      }
      i += 2;
      continue;
    }
    if (ch === quote) {
      return i + 1;
    }
    i += 1;
  }

  throw new ParseError(`Unclosed ${quote} quote at column ${quoteColumn}`, {
    column: quoteColumn,
  });
}

function scanRegexLiteralEnd(line: string, startIndex: number): number | undefined {
  if (line[startIndex + 1] === "/") {
    return undefined;
  }
  let i = startIndex + 1;
  let inCharClass = false;

  while (i < line.length) {
    const ch = line[i]!;
    if (ch === "\\") {
      if (i + 1 >= line.length) {
        return undefined;
      }
      i += 2;
      continue;
    }
    if (inCharClass) {
      if (ch === "]") {
        inCharClass = false;
      }
      i += 1;
      continue;
    }
    if (ch === "[") {
      inCharClass = true;
      i += 1;
      continue;
    }
    if (ch === "/") {
      i += 1;
      while (i < line.length && /[a-zA-Z]/.test(line[i]!)) {
        i += 1;
      }
      return i;
    }
    i += 1;
  }

  return undefined;
}

function readBareToken(line: string, startIndex: number): { value: string; nextIndex: number } {
  const stack: Array<{ open: string; close: string; column: number }> = [];
  let i = startIndex;
  let lastNonWs = "";

  while (i < line.length) {
    const ch = line[i]!;

    if (stack.length === 0 && /\s/.test(ch)) {
      break;
    }

    if (ch === '"' || ch === "'") {
      if (stack.length === 0) {
        throw new ParseError(`Unexpected ${ch} quote at column ${i + 1}`, {
          column: i + 1,
        });
      }
      i = scanNestedQuotedRaw(line, i);
      lastNonWs = ch;
      continue;
    }

    if (stack.length > 0 && ch === "/" && REGEX_PRECEDERS.has(lastNonWs)) {
      const regexEnd = scanRegexLiteralEnd(line, i);
      if (regexEnd !== undefined) {
        i = regexEnd;
        lastNonWs = line[i - 1]!;
        continue;
      }
    }

    const expectedClose = MATCHING_CLOSE[ch];
    if (expectedClose !== undefined) {
      stack.push({ open: ch, close: expectedClose, column: i + 1 });
      lastNonWs = ch;
      i += 1;
      continue;
    }

    if (CLOSING_DELIMITERS.has(ch)) {
      const top = stack.pop();
      if (!top) {
        throw new ParseError(`Unexpected '${ch}' at column ${i + 1}`, {
          column: i + 1,
        });
      }
      if (top.close !== ch) {
        throw new ParseError(
          `Mismatched '${ch}' (expected '${top.close}') at column ${i + 1}`,
          { column: i + 1 },
        );
      }
      lastNonWs = ch;
      i += 1;
      continue;
    }

    if (!/\s/.test(ch)) {
      lastNonWs = ch;
    }
    i += 1;
  }

  if (stack.length > 0) {
    const unclosed = stack[stack.length - 1]!;
    throw new ParseError(
      `Unclosed '${unclosed.open}' at column ${unclosed.column}`,
      { column: unclosed.column },
    );
  }

  return {
    value: line.slice(startIndex, i),
    nextIndex: i,
  };
}

export function tokenize(line: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;

  while (i < line.length) {
    while (i < line.length && /\s/.test(line[i]!)) {
      i += 1;
    }
    if (i >= line.length) {
      break;
    }

    const ch = line[i]!;
    if (ch === '"' || ch === "'") {
      const isEval =
        tokens.length > 0 &&
        !tokens[0]!.quoted &&
        tokens[0]!.text.toLowerCase() === "eval";
      const { value, nextIndex } = readQuoted(line, i, isEval);
      if (nextIndex < line.length && !/\s/.test(line[nextIndex]!)) {
        throw new ParseError(
          `Unexpected character after closing ${ch} quote at column ${nextIndex + 1}`,
          { column: nextIndex + 1 },
        );
      }
      tokens.push({ text: value, quoted: true });
      i = nextIndex;
      continue;
    }

    const { value, nextIndex } = readBareToken(line, i);
    tokens.push({ text: value, quoted: false });
    i = nextIndex;
  }

  return tokens;
}

export function parseCommands(input: string | string[]): CommandLine[] {
  const rawLines = Array.isArray(input)
    ? input.flatMap((entry) => entry.split(/\r?\n/))
    : input.split(/\r?\n/);

  const commands: CommandLine[] = [];
  let step = 0;

  for (let idx = 0; idx < rawLines.length; idx += 1) {
    const lineNum = idx + 1;
    const raw = rawLines[idx]!;
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      continue;
    }

    try {
      const tokens = tokenize(raw);
      if (tokens.length === 0) {
        continue;
      }
      step += 1;
      commands.push({
        step,
        line: lineNum,
        source: trimmed,
        tokens,
      });
    } catch (err) {
      if (err instanceof ParseError) {
        throw new ParseError(`Line ${lineNum}: ${err.message}`, {
          line: lineNum,
          column: err.column,
        });
      }
      throw err;
    }
  }

  return commands;
}

function normalizeFlagName(name: string): string {
  return name.replace(/^--+/, "").replace(/^-/, "");
}

export function parseArgs(
  command: string,
  tokens: Token[],
  spec: FlagSpec,
): ParsedArgs {
  const booleanFlags = new Set((spec.boolean ?? []).map(normalizeFlagName));
  const valueFlags = new Set((spec.value ?? []).map(normalizeFlagName));

  const positional: Token[] = [];
  const flags: Record<string, string | boolean> = {};
  let endOfFlags = false;

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (!endOfFlags && !tok.quoted && tok.text === "--") {
      endOfFlags = true;
      continue;
    }

    if (!endOfFlags && !tok.quoted && /^--?[a-zA-Z]/.test(tok.text)) {
      const eqIdx = tok.text.indexOf("=");
      const rawKey = eqIdx === -1 ? tok.text : tok.text.slice(0, eqIdx);
      const inlineVal = eqIdx === -1 ? undefined : tok.text.slice(eqIdx + 1);
      const key = normalizeFlagName(rawKey);

      if (booleanFlags.has(key)) {
        if (inlineVal !== undefined) {
          throw new ParseError(`Flag ${rawKey} for "${command}" does not take a value`);
        }
        flags[key] = true;
        continue;
      }

      if (valueFlags.has(key)) {
        if (inlineVal !== undefined) {
          flags[key] = inlineVal;
          continue;
        }
        const nextTok = tokens[i + 1];
        if (!nextTok) {
          throw new ParseError(`Missing value for flag ${rawKey} in "${command}"`);
        }
        flags[key] = nextTok.text;
        i += 1;
        continue;
      }

      throw new ParseError(`Unknown flag ${rawKey} for "${command}"`);
    }

    positional.push(tok);
  }

  return {
    positional,
    flags,
    args: positional.map((t) => t.text),
  };
}
