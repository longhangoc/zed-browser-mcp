import { runThinMain } from "./thin/main.js";

runThinMain(process.argv.slice(2)).catch((err) => {
  process.stderr.write(`zed-browser-mcp error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
