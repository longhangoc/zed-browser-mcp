import path from "node:path";
import type { CDPSession, Locator, Page } from "playwright-core";
import type { SessionIO } from "../contracts.js";
import { resolveOne } from "./actions.js";
import { hiddenTabs } from "./hidden-tabs.js";
import { errorMessage, isPageClosedError, StepError } from "./output.js";
import type { ParsedArgs } from "./parser.js";

export const DOWNLOAD_MAX_BYTES = 25 * 1024 * 1024;
export const SCREENSHOT_MAX_SIDE = 1568;
export const SCREENSHOT_QUALITY = 85;

export interface SaveContext {
  page: Page;
  cdp?: CDPSession;
  io: SessionIO;
  args: ParsedArgs;
}

export interface ScreenshotResult {
  data: string;
  mimeType: "image/jpeg";
  path?: string;
}

export interface PdfResult {
  path: string;
  byteLength: number;
}

export interface DownloadResult {
  path: string;
  byteLength: number;
  url: string;
}

interface LayoutMetricsResult {
  cssLayoutViewport?: { clientWidth?: number; clientHeight?: number };
  layoutViewport?: { clientWidth?: number; clientHeight?: number };
  cssVisualViewport?: {
    pageX?: number;
    pageY?: number;
    clientWidth?: number;
    clientHeight?: number;
  };
  cssContentSize?: { width?: number; height?: number };
  contentSize?: { width?: number; height?: number };
}

const SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

export function getJpegDimensions(buf: Uint8Array): { width: number; height: number } | undefined {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
    return undefined;
  }

  let offset = 2;
  while (offset + 3 < buf.length) {
    if (buf[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < buf.length && buf[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= buf.length) {
      break;
    }
    const marker = buf[offset]!;
    offset += 1;

    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      continue;
    }

    if (offset + 1 >= buf.length) {
      break;
    }
    const segmentLength = (buf[offset]! << 8) | buf[offset + 1]!;
    if (segmentLength < 2) {
      break;
    }

    if (SOF_MARKERS.has(marker)) {
      if (offset + 6 < buf.length) {
        const height = (buf[offset + 3]! << 8) | buf[offset + 4]!;
        const width = (buf[offset + 5]! << 8) | buf[offset + 6]!;
        if (width > 0 && height > 0) {
          return { width, height };
        }
      }
      break;
    }

    offset += segmentLength;
  }

  return undefined;
}

async function computeCdpClip(
  cdp: CDPSession,
  dims: { width: number; height: number },
  isFullPage: boolean,
  locator?: Locator,
): Promise<{ x: number; y: number; width: number; height: number; scale: number }> {
  const metrics = (await cdp
    .send("Page.getLayoutMetrics")
    .catch(() => undefined)) as LayoutMetricsResult | undefined;

  if (locator) {
    const box = await locator.boundingBox().catch(() => null);
    if (box && box.width > 0 && box.height > 0) {
      const pageX = metrics?.cssVisualViewport?.pageX ?? 0;
      const pageY = metrics?.cssVisualViewport?.pageY ?? 0;
      const dpr = Math.max(1, dims.width / box.width, dims.height / box.height);
      const maxPhysicalSide = Math.max(box.width * dpr, box.height * dpr);
      const scale = Math.min(1, SCREENSHOT_MAX_SIDE / maxPhysicalSide);
      return {
        x: box.x + pageX,
        y: box.y + pageY,
        width: box.width,
        height: box.height,
        scale,
      };
    }
  }

  const cssWidth = isFullPage
    ? (metrics?.cssContentSize?.width ?? metrics?.contentSize?.width)
    : (metrics?.cssLayoutViewport?.clientWidth ??
      metrics?.layoutViewport?.clientWidth ??
      metrics?.cssVisualViewport?.clientWidth);
  const cssHeight = isFullPage
    ? (metrics?.cssContentSize?.height ?? metrics?.contentSize?.height)
    : (metrics?.cssLayoutViewport?.clientHeight ??
      metrics?.layoutViewport?.clientHeight ??
      metrics?.cssVisualViewport?.clientHeight);

  if (cssWidth && cssHeight && cssWidth > 0 && cssHeight > 0) {
    const dpr = Math.max(1, dims.width / cssWidth, dims.height / cssHeight);
    const maxPhysicalSide = Math.max(cssWidth * dpr, cssHeight * dpr);
    const scale = Math.min(1, SCREENSHOT_MAX_SIDE / maxPhysicalSide);
    return {
      x: 0,
      y: 0,
      width: cssWidth,
      height: cssHeight,
      scale,
    };
  }

  const longest = Math.max(dims.width, dims.height);
  return {
    x: 0,
    y: 0,
    width: dims.width,
    height: dims.height,
    scale: Math.min(1, SCREENSHOT_MAX_SIDE / longest),
  };
}

async function resizeJpegIfNeeded(
  page: Page,
  cdp: CDPSession | undefined,
  rawBuffer: Buffer,
  isFullPage: boolean,
  locator?: Locator,
): Promise<Buffer> {
  const dims = getJpegDimensions(rawBuffer);
  if (!dims) {
    return rawBuffer;
  }
  const longest = Math.max(dims.width, dims.height);
  if (longest <= SCREENSHOT_MAX_SIDE) {
    return rawBuffer;
  }

  try {
    const resizedBase64 = await page.evaluate(
      async ({ base64, maxSide, quality }) => {
        const binary = atob(base64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) {
          bytes[i] = binary.charCodeAt(i);
        }
        const blob = new Blob([bytes], { type: "image/jpeg" });
        const bitmap = await createImageBitmap(blob);
        const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
        const targetW = Math.max(1, Math.round(bitmap.width * scale));
        const targetH = Math.max(1, Math.round(bitmap.height * scale));
        const canvas = document.createElement("canvas");
        canvas.width = targetW;
        canvas.height = targetH;
        const ctx2d = canvas.getContext("2d");
        if (!ctx2d) {
          bitmap.close();
          throw new Error("2D canvas context unavailable");
        }
        ctx2d.drawImage(bitmap, 0, 0, targetW, targetH);
        bitmap.close();
        const dataUrl = canvas.toDataURL("image/jpeg", quality);
        const commaIdx = dataUrl.indexOf(",");
        return commaIdx === -1 ? dataUrl : dataUrl.slice(commaIdx + 1);
      },
      {
        base64: rawBuffer.toString("base64"),
        maxSide: SCREENSHOT_MAX_SIDE,
        quality: SCREENSHOT_QUALITY / 100,
      },
    );
    if (typeof resizedBase64 === "string" && resizedBase64.length > 0) {
      return Buffer.from(resizedBase64, "base64");
    }
  } catch (err) {
    if (isPageClosedError(err)) {
      throw err;
    }
    if (cdp && typeof cdp.send === "function") {
      const clip = await computeCdpClip(cdp, dims, isFullPage, locator);
      const cdpRes = (await cdp.send("Page.captureScreenshot", {
        format: "jpeg",
        quality: SCREENSHOT_QUALITY,
        fromSurface: true,
        ...(isFullPage || locator ? { captureBeyondViewport: true } : {}),
        clip,
      })) as { data?: string } | undefined;
      if (cdpRes?.data) {
        return Buffer.from(cdpRes.data, "base64");
      }
    }
  }

  return rawBuffer;
}

function sanitizeFilename(raw: string, fallback: string): string {
  const base = path.posix.basename(raw.replace(/\\/g, "/")).trim();
  const cleaned = base
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "");
  if (!cleaned || cleaned === "." || cleaned === "..") {
    return fallback;
  }
  return cleaned.slice(0, 120);
}

async function fileExists(io: SessionIO, filePath: string): Promise<boolean> {
  try {
    await io.readFile(filePath);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") {
      return false;
    }
    const msg = errorMessage(err);
    if (/enoent|no such file|not found/i.test(msg)) {
      return false;
    }
    return true;
  }
}

async function resolveUniquePath(io: SessionIO, filename: string): Promise<string> {
  if (!(await fileExists(io, filename))) {
    return filename;
  }

  const extIdx = filename.lastIndexOf(".");
  const hasExt = extIdx > 0;
  const stem = hasExt ? filename.slice(0, extIdx) : filename;
  const ext = hasExt ? filename.slice(extIdx) : "";

  for (let i = 1; i <= 1000; i += 1) {
    const candidate = `${stem} (${i})${ext}`;
    if (!(await fileExists(io, candidate))) {
      return candidate;
    }
  }

  throw new StepError(`Could not find a free filename for "${filename}" after 1000 attempts.`);
}

function parseContentDispositionFilename(header: string | null | undefined): string | undefined {
  if (!header) {
    return undefined;
  }
  const starMatch = /filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\r\n]+)/i.exec(header);
  if (starMatch?.[1]) {
    try {
      return decodeURIComponent(starMatch[1].trim().replace(/^["']|["']$/g, ""));
    } catch {
      return starMatch[1].trim().replace(/^["']|["']$/g, "");
    }
  }
  const quotedMatch = /filename\s*=\s*"([^"]+)"/i.exec(header);
  if (quotedMatch?.[1]) {
    return quotedMatch[1];
  }
  const bareMatch = /filename\s*=\s*([^;\r\n]+)/i.exec(header);
  if (bareMatch?.[1]) {
    return bareMatch[1].trim();
  }
  return undefined;
}

function filenameFromUrl(urlStr: string): string | undefined {
  try {
    const parsed = new URL(urlStr);
    const segments = parsed.pathname.split("/").filter(Boolean);
    const last = segments[segments.length - 1];
    return last ? decodeURIComponent(last) : undefined;
  } catch {
    return undefined;
  }
}

function isUrlInput(raw: string): boolean {
  return /^(?:https?|blob|data):/i.test(raw) || raw.startsWith("/");
}

export async function screenshot(ctx: SaveContext): Promise<ScreenshotResult> {
  const { page, cdp, io, args } = ctx;
  if (args.args.length > 1) {
    throw new StepError('Command "screenshot" accepts at most one <target> argument.');
  }
  const targetArg = args.args[0];
  const fullPage = Boolean(args.flags.full);
  const pathFlag = typeof args.flags.path === "string" ? args.flags.path : undefined;

  if (targetArg && fullPage) {
    throw new StepError('Cannot combine a <target> selector with "--full" in "screenshot".');
  }

  await hiddenTabs.ensureVisible(page);

  let rawBuffer: Buffer;
  let targetLocator: Locator | undefined;
  if (targetArg) {
    targetLocator = await resolveOne(page, targetArg);
    await targetLocator.scrollIntoViewIfNeeded();
    rawBuffer = await targetLocator.screenshot({ type: "jpeg", quality: SCREENSHOT_QUALITY });
  } else {
    rawBuffer = await page.screenshot({
      type: "jpeg",
      quality: SCREENSHOT_QUALITY,
      fullPage,
    });
  }

  const finalBuffer = await resizeJpegIfNeeded(page, cdp, rawBuffer, fullPage, targetLocator);
  let savedPath: string | undefined;
  if (pathFlag !== undefined) {
    if (pathFlag.trim().length === 0) {
      throw new StepError('Flag "--path" for "screenshot" cannot be empty.');
    }
    savedPath = await io.writeFile(pathFlag, finalBuffer);
  }

  return {
    data: finalBuffer.toString("base64"),
    mimeType: "image/jpeg",
    ...(savedPath !== undefined ? { path: savedPath } : {}),
  };
}

export async function pdf(ctx: SaveContext): Promise<PdfResult> {
  const { page, cdp, io, args } = ctx;
  if (args.args.length > 1) {
    throw new StepError('Command "pdf" accepts at most one <path> argument.');
  }
  const flagPath = typeof args.flags.path === "string" ? args.flags.path : undefined;
  const positionalPath = args.args[0];
  if (flagPath !== undefined && positionalPath !== undefined) {
    throw new StepError('Specify either positional <path> or "--path", not both.');
  }
  const explicitPath = flagPath ?? positionalPath;
  const landscape = Boolean(args.flags.landscape);

  let pdfBuffer: Buffer;
  if (typeof page.pdf === "function") {
    pdfBuffer = await page.pdf({ landscape, printBackground: true });
  } else if (cdp && typeof cdp.send === "function") {
    const res = (await cdp.send("Page.printToPDF", {
      landscape,
      printBackground: true,
    })) as { data?: string };
    if (!res?.data) {
      throw new StepError("Page.printToPDF returned empty PDF data.");
    }
    pdfBuffer = Buffer.from(res.data, "base64");
  } else {
    throw new StepError("PDF export is not supported on this page.");
  }

  let outputPath: string;
  if (explicitPath !== undefined) {
    if (explicitPath.trim().length === 0) {
      throw new StepError('Output path for "pdf" cannot be empty.');
    }
    outputPath = await io.writeFile(explicitPath, pdfBuffer);
  } else {
    const title = await page.title().catch(() => "");
    const base = sanitizeFilename(title, "page");
    const stem = base.toLowerCase().endsWith(".pdf") ? base.slice(0, -4) || "page" : base;
    const candidate = await resolveUniquePath(io, `${stem}.pdf`);
    outputPath = await io.writeFile(candidate, pdfBuffer);
  }

  return {
    path: outputPath,
    byteLength: pdfBuffer.byteLength,
  };
}

export async function download(ctx: SaveContext): Promise<DownloadResult> {
  const { page, io, args } = ctx;
  if (args.args.length !== 1) {
    throw new StepError('Command "download" requires exactly one <url> or <target> argument.');
  }
  const source = args.args[0]!;
  const explicitPath = typeof args.flags.path === "string" ? args.flags.path : undefined;
  if (explicitPath !== undefined && explicitPath.trim().length === 0) {
    throw new StepError('Flag "--path" for "download" cannot be empty.');
  }

  let downloadUrl: string;
  let linkDownloadAttr = "";

  if (isUrlInput(source)) {
    downloadUrl = source.startsWith("/") ? new URL(source, page.url()).href : source;
  } else {
    const locator = await resolveOne(page, source);
    const info = await locator.evaluate((el) => {
      const anchor = el as HTMLAnchorElement;
      const href =
        anchor.href || el.getAttribute("href") || el.getAttribute("src") || "";
      const downloadAttr = el.getAttribute("download") || "";
      return { href, downloadAttr };
    });
    if (!info.href) {
      throw new StepError(`Target "${source}" has no href or src attribute to download.`);
    }
    downloadUrl = new URL(info.href, page.url()).href;
    linkDownloadAttr = info.downloadAttr;
  }

  const result = (await page.evaluate(
    async ({ url, maxBytes }) => {
      const res = await fetch(url);
      if (!res.ok) {
        return { error: `HTTP ${res.status} ${res.statusText}`.trim() };
      }

      const contentLengthHeader = res.headers.get("content-length");
      if (contentLengthHeader) {
        const declared = Number(contentLengthHeader);
        if (Number.isFinite(declared) && declared > maxBytes) {
          return {
            error: `Download exceeds maximum size of ${maxBytes} bytes (25 MB).`,
          };
        }
      }

      let bytes: Uint8Array;
      if (res.body && typeof res.body.getReader === "function") {
        const reader = res.body.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          if (value) {
            total += value.byteLength;
            if (total > maxBytes) {
              await reader.cancel().catch(() => {});
              return {
                error: `Download exceeds maximum size of ${maxBytes} bytes (25 MB).`,
              };
            }
            chunks.push(value);
          }
        }
        bytes = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
      } else {
        const buf = await res.arrayBuffer();
        if (buf.byteLength > maxBytes) {
          return {
            error: `Download exceeds maximum size of ${maxBytes} bytes (25 MB).`,
          };
        }
        bytes = new Uint8Array(buf);
      }

      let binary = "";
      const chunkSize = 0x8000;
      for (let i = 0; i < bytes.length; i += chunkSize) {
        binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
      }

      return {
        base64: btoa(binary),
        contentDisposition: res.headers.get("content-disposition"),
        finalUrl: res.url || url,
        byteLength: bytes.byteLength,
      };
    },
    { url: downloadUrl, maxBytes: DOWNLOAD_MAX_BYTES },
  )) as
    | { error: string }
    | {
        base64: string;
        contentDisposition?: string | null;
        finalUrl?: string;
        byteLength?: number;
      };

  if ("error" in result) {
    throw new StepError(result.error);
  }

  const buffer = Buffer.from(result.base64, "base64");
  if (
    buffer.byteLength > DOWNLOAD_MAX_BYTES ||
    (result.byteLength !== undefined && result.byteLength > DOWNLOAD_MAX_BYTES)
  ) {
    throw new StepError(
      `Download exceeds maximum size of ${DOWNLOAD_MAX_BYTES} bytes (25 MB).`,
    );
  }

  let outputPath: string;
  if (explicitPath !== undefined) {
    outputPath = await io.writeFile(explicitPath, buffer);
  } else {
    const rawName =
      parseContentDispositionFilename(result.contentDisposition) ||
      linkDownloadAttr ||
      filenameFromUrl(result.finalUrl ?? downloadUrl) ||
      "download";
    const safeName = sanitizeFilename(rawName, "download");
    const uniqueName = await resolveUniquePath(io, safeName);
    outputPath = await io.writeFile(uniqueName, buffer);
  }

  return {
    path: outputPath,
    byteLength: buffer.byteLength,
    url: result.finalUrl ?? downloadUrl,
  };
}
