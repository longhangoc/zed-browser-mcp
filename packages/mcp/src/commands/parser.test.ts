import { describe, expect, it } from "vitest";
import {
  ParseError,
  commandName,
  parseArgs,
  parseCommands,
  tokenize,
} from "./parser.js";

describe("commandName", () => {
  it("extracts the first token as lowercase command name", () => {
    expect(commandName("click #submit")).toBe("click");
    expect(commandName("  GOTO https://example.com  ")).toBe("goto");
    expect(commandName("\teval \"1 + 1\"")).toBe("eval");
    expect(commandName("   ")).toBe("");
    expect(commandName("# comment")).toBe("");
  });
});

describe("tokenize", () => {
  it("splits whitespace-separated bare tokens and decodes quoted escapes", () => {
    expect(tokenize("fill #email \"alice@example.com\" --submit")).toEqual([
      { text: "fill", quoted: false },
      { text: "#email", quoted: false },
      { text: "alice@example.com", quoted: true },
      { text: "--submit", quoted: false },
    ]);

    expect(tokenize("fill #bio \"line1\\nline2\\t\\\"ok\\\"\"")).toEqual([
      { text: "fill", quoted: false },
      { text: "#bio", quoted: false },
      { text: 'line1\nline2\t"ok"', quoted: true },
    ]);

    expect(tokenize("find 'it\\'s\\u0020fine'")).toEqual([
      { text: "find", quoted: false },
      { text: "it's fine", quoted: true },
    ]);
  });

  it("preserves nested locators as single tokens and keeps eval backslashes verbatim", () => {
    expect(tokenize("click getByRole('button', { name: 'Go' })")).toEqual([
      { text: "click", quoted: false },
      { text: "getByRole('button', { name: 'Go' })", quoted: false },
    ]);
    expect(tokenize('eval "() => /\\\\d+\\\\n/.test(el.textContent)" e1')).toEqual([
      { text: "eval", quoted: false },
      { text: "() => /\\\\d+\\\\n/.test(el.textContent)", quoted: true },
      { text: "e1", quoted: false },
    ]);
  });

  it("unescapes only the outer quote in eval verbatim strings", () => {
    expect(tokenize('eval "el.textContent = \\"hi\\"" e1')).toEqual([
      { text: "eval", quoted: false },
      { text: 'el.textContent = "hi"', quoted: true },
      { text: "e1", quoted: false },
    ]);
    expect(tokenize("eval '() => /\\d+\\s+/.test(el.innerText)'")).toEqual([
      { text: "eval", quoted: false },
      { text: "() => /\\d+\\s+/.test(el.innerText)", quoted: true },
    ]);
  });

  it("handles balanced brackets, nested quotes, and regexes inside locators", () => {
    expect(
      tokenize("click getByText(/hello (world) [a/b]/i).first()"),
    ).toEqual([
      { text: "click", quoted: false },
      { text: "getByText(/hello (world) [a/b]/i).first()", quoted: false },
    ]);
    expect(
      tokenize('click div[data-card="a [b] (c)"].filter({ hasText: /foo bar/ })'),
    ).toEqual([
      { text: "click", quoted: false },
      {
        text: 'div[data-card="a [b] (c)"].filter({ hasText: /foo bar/ })',
        quoted: false,
      },
    ]);
    expect(tokenize("goto https://example.com/a/b?x=1")).toEqual([
      { text: "goto", quoted: false },
      { text: "https://example.com/a/b?x=1", quoted: false },
    ]);
  });

  it("throws ParseError with column (not secret text) on unclosed quote", () => {
    expect(() => tokenize('fill #pw "my-secret')).toThrow(ParseError);
    expect(() => tokenize('fill #pw "my-secret')).toThrow(/column 10/);
    expect(() => tokenize('fill #pw "my-secret')).not.toThrow(/my-secret/);
  });

  it("throws ParseError on unbalanced or mismatched delimiters", () => {
    expect(() => tokenize("click getByRole('button'")).toThrow(ParseError);
    expect(() => tokenize("click div]")).toThrow(ParseError);
    expect(() => tokenize("click getByRole('button'}")).toThrow(ParseError);
  });
});

describe("parseCommands", () => {
  it("splits lines, skips blank and # comment lines, and assigns 1-based steps", () => {
    const batch = parseCommands(
      [
        "# navigate and inspect",
        "",
        "  goto https://example.com",
        "  # click login",
        "click #login-btn",
        "snapshot -i",
      ].join("\r\n"),
    );

    expect(batch).toHaveLength(3);
    expect(batch[0]).toEqual({
      step: 1,
      line: 3,
      source: "goto https://example.com",
      tokens: [
        { text: "goto", quoted: false },
        { text: "https://example.com", quoted: false },
      ],
    });
    expect(batch[1]?.step).toBe(2);
    expect(batch[1]?.line).toBe(5);
    expect(batch[2]?.step).toBe(3);
    expect(batch[2]?.line).toBe(6);
  });

  it("accepts string[] input and reports line/column without leaking secrets", () => {
    expect(() =>
      parseCommands(['fill #pw "top-secret-value"', 'click "unclosed-secret']),
    ).toThrow(/Line 2.*column 7/);
    expect(() =>
      parseCommands(['fill #pw "top-secret-value"', 'click "unclosed-secret']),
    ).not.toThrow(/secret/);
  });
});

describe("parseArgs", () => {
  it("parses boolean flags, value flags, = syntax, and positional args", () => {
    const tokens = tokenize('snapshot #main -i --depth 3 --max=all').slice(1);
    const parsed = parseArgs("snapshot", tokens, {
      boolean: ["i"],
      value: ["depth", "max"],
    });
    expect(parsed.flags).toEqual({
      i: true,
      depth: "3",
      max: "all",
    });
    expect(parsed.args).toEqual(["#main"]);
  });

  it("treats quoted flag-like strings and post-`--` args as positional", () => {
    const tokens = tokenize('find "--max" -- -i').slice(1);
    const parsed = parseArgs("find", tokens, {
      boolean: ["i"],
      value: ["max"],
    });
    expect(parsed.flags).toEqual({});
    expect(parsed.args).toEqual(["--max", "-i"]);
  });

  it("throws ParseError on unknown flags or missing flag values", () => {
    expect(() =>
      parseArgs("snapshot", tokenize("snapshot --bogus").slice(1), {
        boolean: ["i"],
      }),
    ).toThrow(ParseError);
    expect(() =>
      parseArgs("snapshot", tokenize("snapshot --depth").slice(1), {
        value: ["depth"],
      }),
    ).toThrow(ParseError);
  });
});
