export const INSTRUCTIONS = [
  "You control the user's Chrome/Chromium browser via the single `browser` tool.",
  "Pass one or more commands separated by newlines in `commands`. Blank lines and `#` comment lines are ignored.",
  "Execution stops on the first failed step; syntax errors abort the entire batch before step 1 runs.",
  "Inspect pages with `snapshot` (or `snapshot -i` for interactive elements) to obtain element refs like `e1` or `f1e2` (inside iframes).",
  "Target elements by ref (`e1`), Playwright locator (`getByRole('button', { name: 'Save' })`, `getByLabel(...)`, `getByText(...)`), or CSS selector (`#login`, `button.primary`).",
  "Re-run `snapshot` after navigation or major DOM updates because refs are invalidated.",
  "Quote arguments that contain spaces. For `eval`, wrap JS code in quotes; backslashes inside `eval` strings are preserved verbatim.",
  "If a JavaScript alert/confirm/prompt/beforeunload dialog opens, resolve it with `dialog accept` or `dialog dismiss`.",
  "Run `help` or `help <command>` for detailed syntax and flags.",
].join("\n");
