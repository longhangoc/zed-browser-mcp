import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    background: "src/background.ts",
    content: "src/content.ts",
    popup: "src/popup.ts",
  },
  format: ["iife"],
  outExtension() {
    return { js: ".js" };
  },
  target: "chrome120",
  platform: "browser",
  splitting: false,
  sourcemap: true,
  clean: true,
  dts: false,
  noExternal: ["@zed-browser-mcp/protocol"],
});
