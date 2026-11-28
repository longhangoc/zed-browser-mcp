import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { Capability } from "../contracts.js";

const BASE_DESCRIPTION = `Run one or more browser automation commands (one per line). Stops on first error.

Navigation:
  goto <url> | back | forward | reload

Actions (target = ref like e1/f1e2, Playwright locator, or CSS selector):
  click <target>
  fill <target> "<text>" [--submit]
  type "<text>"
  press <key>
  select <target> "<value>"
  check <target> | uncheck <target>
  hover <target>
  drag <from> <to>
  scroll <down|up|top|bottom> [<target>]
  upload <target> <file>...

Waiting (max 60000 ms, default 10000 ms):
  wait <ms> | --text "<text>" | --gone "<text>" | --url <glob> | <target> [--timeout <ms>]

Tabs & Browsers:
  tab list | new [<url>] [--browser <name|id>] | select <tabId> | close [<tabId>]
  browser list | use "<name>"|<id>

Snapshots & Reads (default cap 10000 chars, --max all up to 75000):
  snapshot [<target>] [-i] [--depth N] [--max N|all]
  find "<text>" [--max N|all]
  get text|value|count [<target>] [--max N|all] | get attr <name> <target> | get url | get title
  eval "<function_or_expr>" [<target>] [--max N|all]
  console [--errors] [--max N|all]
  requests [--static] [--filter "<text>"] [--max N|all]
  request <id> [--body] [--max N|all]

Media & Files:
  screenshot [<target>] [--full] [--path <file>]
  pdf [<path>] [--landscape]
  download <url>|<target> [--path <file>]

Dialogs & Help:
  dialog accept ["<text>"] | dialog dismiss
  help [<command>]`;

const CDP_SECTION = `

Raw CDP (--caps cdp):
  cdp <Domain.method> [<json>]
  cdp on <Domain.event>...
  cdp events [<Domain.event>] [--max N]
  cdp wait <Domain.event> [--timeout ms]`;

export function browserDescription(capabilities: readonly Capability[] = []): string {
  if (capabilities.includes("cdp")) {
    return `${BASE_DESCRIPTION}${CDP_SECTION}`;
  }
  return BASE_DESCRIPTION;
}

export function browserTool(capabilities: readonly Capability[] = []): Tool {
  return {
    name: "browser",
    description: browserDescription(capabilities),
    inputSchema: {
      type: "object",
      properties: {
        commands: {
          type: "string",
          description: "Newline-separated browser commands to execute sequentially.",
        },
      },
      required: ["commands"],
      additionalProperties: false,
    },
    annotations: {
      title: "Browser",
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
    },
  };
}
