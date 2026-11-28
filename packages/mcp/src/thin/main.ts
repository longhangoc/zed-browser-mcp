import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  RootsListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { RELAY_PRODUCT } from "@zed-browser-mcp/protocol";
import { INSTRUCTIONS } from "../commands/instructions.js";
import type { Capability } from "../contracts.js";
import { VERSION } from "../version.js";
import { ThinClient } from "./client.js";

export interface ThinMainOptions {
  capabilities: Capability[];
  port?: number;
  homeDir?: string;
  showHelp?: boolean;
  showVersion?: boolean;
}

export function parseThinArgs(argv: string[]): ThinMainOptions {
  const capabilities = new Set<Capability>();
  let port: number | undefined;
  let homeDir: string | undefined;
  let showHelp = false;
  let showVersion = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      showHelp = true;
      continue;
    }
    if (arg === "--version" || arg === "-v") {
      showVersion = true;
      continue;
    }
    if (arg === "--caps" || arg.startsWith("--caps=")) {
      const raw = arg === "--caps" ? argv[++i] : arg.slice("--caps=".length);
      if (raw === undefined) {
        throw new Error("Missing value for --caps");
      }
      for (const token of raw.split(",")) {
        const trimmed = token.trim();
        if (!trimmed) {
          continue;
        }
        if (trimmed !== "cdp") {
          throw new Error(`Unsupported capability "${trimmed}". Supported: cdp`);
        }
        capabilities.add(trimmed);
      }
      continue;
    }
    if (arg === "--port" || arg.startsWith("--port=")) {
      const raw = arg === "--port" ? argv[++i] : arg.slice("--port=".length);
      if (raw === undefined || !/^\d+$/.test(raw)) {
        throw new Error(`Invalid --port value: "${raw ?? ""}"`);
      }
      port = Number.parseInt(raw, 10);
      continue;
    }
    if (arg === "--home" || arg.startsWith("--home=")) {
      const raw = arg === "--home" ? argv[++i] : arg.slice("--home=".length);
      if (!raw) {
        throw new Error("Missing value for --home");
      }
      homeDir = raw;
      continue;
    }
    throw new Error(`Unknown option: ${arg}`);
  }

  return {
    capabilities: [...capabilities],
    port,
    homeDir,
    showHelp,
    showVersion,
  };
}

export function createThinMcpServer(client: ThinClient): Server {
  const server = new Server(
    {
      name: RELAY_PRODUCT,
      version: VERSION,
    },
    {
      capabilities: {
        tools: {},
      },
      instructions: INSTRUCTIONS,
    },
  );

  const syncRoots = async () => {
    const caps = server.getClientCapabilities();
    if (!caps?.roots) {
      return;
    }
    try {
      const result = await server.listRoots();
      client.setRoots(result.roots.map((r) => r.uri));
    } catch {
      // Client may not respond to roots/list; keep existing roots/cwd fallback.
    }
  };

  server.oninitialized = () => {
    void syncRoots();
  };

  server.setNotificationHandler(RootsListChangedNotificationSchema, async () => {
    await syncRoots();
  });

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const tools = await client.listTools();
    return { tools };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const result = await client.callTool(
      request.params.name,
      (request.params.arguments ?? {}) as Record<string, unknown>,
    );
    return result;
  });

  return server;
}

export async function runThinMain(argv: string[] = process.argv.slice(2)): Promise<void> {
  const opts = parseThinArgs(argv);

  if (opts.showVersion) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }

  if (opts.showHelp) {
    process.stdout.write(
      [
        `zed-browser-mcp v${VERSION}`,
        "",
        "Usage: zed-browser-mcp [--caps cdp] [--port <n>] [--home <dir>] [--version] [--help]",
      ].join("\n") + "\n",
    );
    return;
  }

  const client = new ThinClient({
    homeDir: opts.homeDir,
    port: opts.port,
    capabilities: opts.capabilities,
  });

  const server = createThinMcpServer(client);
  const transport = new StdioServerTransport();

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    await client.close().catch(() => {});
    await server.close().catch(() => {});
  };

  transport.onclose = () => {
    void shutdown();
  };

  process.once("SIGINT", () => {
    void shutdown().then(() => process.exit(0));
  });
  process.once("SIGTERM", () => {
    void shutdown().then(() => process.exit(0));
  });

  await server.connect(transport);
}
