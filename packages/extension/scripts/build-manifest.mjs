import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SELF_BUILT_EXTENSION_ID } from "@zed-browser-mcp/protocol";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, "..");
const srcDir = path.join(pkgRoot, "src");
const iconsDir = path.join(pkgRoot, "icons");
const distDir = path.join(pkgRoot, "dist");
const distIconsDir = path.join(distDir, "icons");

function readManifestPublicKey() {
  const keyFile = path.join(srcDir, "extension-key.ts");
  const content = fs.readFileSync(keyFile, "utf8");
  const match = /MANIFEST_PUBLIC_KEY\s*=\s*"([^"]+)"/.exec(content);
  if (!match?.[1]) {
    throw new Error("Could not extract MANIFEST_PUBLIC_KEY from src/extension-key.ts");
  }
  return match[1];
}

function deriveExtensionId(base64Spki) {
  const der = Buffer.from(base64Spki, "base64");
  const digest = crypto.createHash("sha256").update(der).digest();
  let id = "";
  for (let i = 0; i < 16; i += 1) {
    const byte = digest[i];
    id += String.fromCharCode(97 + ((byte >> 4) & 0x0f));
    id += String.fromCharCode(97 + (byte & 0x0f));
  }
  return id;
}

const pkgJson = JSON.parse(
  fs.readFileSync(path.join(pkgRoot, "package.json"), "utf8"),
);
const manifestKey = readManifestPublicKey();
const derivedId = deriveExtensionId(manifestKey);

if (derivedId !== SELF_BUILT_EXTENSION_ID) {
  throw new Error(
    `Manifest key extension ID (${derivedId}) does not match @zed-browser-mcp/protocol SELF_BUILT_EXTENSION_ID (${SELF_BUILT_EXTENSION_ID})`,
  );
}

const manifest = {
  manifest_version: 3,
  name: "Zed Browser MCP",
  version: pkgJson.version,
  description:
    "Secure Chrome MV3 relay for Zed Browser MCP using chrome.debugger and 6-digit pairing verification.",
  key: manifestKey,
  permissions: ["debugger", "tabs", "storage", "alarms"],
  host_permissions: ["<all_urls>", "http://127.0.0.1/*"],
  background: {
    service_worker: "background.js",
  },
  action: {
    default_title: "Zed Browser MCP",
    default_popup: "popup.html",
    default_icon: {
      "16": "icons/icon16.png",
      "48": "icons/icon48.png",
      "128": "icons/icon128.png",
    },
  },
  icons: {
    "16": "icons/icon16.png",
    "48": "icons/icon48.png",
    "128": "icons/icon128.png",
  },
  content_scripts: [
    {
      matches: ["<all_urls>"],
      all_frames: true,
      run_at: "document_idle",
      js: ["content.js"],
    },
  ],
};

fs.mkdirSync(distIconsDir, { recursive: true });
fs.writeFileSync(
  path.join(distDir, "manifest.json"),
  `${JSON.stringify(manifest, null, 2)}\n`,
  "utf8",
);

for (const asset of ["popup.html", "popup.css"]) {
  fs.copyFileSync(path.join(srcDir, asset), path.join(distDir, asset));
}

for (const icon of ["icon16.png", "icon48.png", "icon128.png"]) {
  fs.copyFileSync(path.join(iconsDir, icon), path.join(distIconsDir, icon));
}

console.log(`Built MV3 manifest for extension ID ${derivedId} -> ${distDir}`);
