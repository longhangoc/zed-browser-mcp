import type { CDPSession, Locator, Page } from "playwright-core";
import { describe, expect, it, vi } from "vitest";
import type { SessionIO } from "../contracts.js";
import { HIDDEN_TAB_MESSAGE } from "./hidden-tabs.js";
import { StepError } from "./output.js";
import { parseArgs, tokenize } from "./parser.js";
import { DOWNLOAD_MAX_BYTES, download, pdf, screenshot } from "./save.js";

/**
 * Builds a minimal valid JPEG header containing a SOF0 frame with the given width/height.
 */
function makeJpegWithSize(width: number, height: number): Buffer {
  return Buffer.from([
    0xff,
    0xd8, // SOI
    0xff,
    0xe0,
    0x00,
    0x10,
    0x4a,
    0x46,
    0x49,
    0x46,
    0x00,
    0x01,
    0x01,
    0x00,
    0x00,
    0x01,
    0x00,
    0x01,
    0x00,
    0x00, // APP0
    0xff,
    0xc0, // SOF0
    0x00,
    0x0b, // length
    0x08, // precision
    (height >> 8) & 0xff,
    height & 0xff,
    (width >> 8) & 0xff,
    width & 0xff,
    0x01,
    0x01,
    0x11,
    0x00,
    0xff,
    0xd9, // EOI
  ]);
}

function createMemoryIO(initialFiles: Record<string, Buffer> = {}): SessionIO & {
  files: Map<string, Buffer>;
} {
  const files = new Map<string, Buffer>(Object.entries(initialFiles));
  return {
    files,
    readFile: vi.fn(async (filePath: string) => {
      const existing = files.get(filePath);
      if (!existing) {
        const err = new Error(`ENOENT: no such file or directory, open '${filePath}'`);
        (err as NodeJS.ErrnoException).code = "ENOENT";
        throw err;
      }
      return existing;
    }),
    writeFile: vi.fn(async (filePath: string, data: Uint8Array) => {
      files.set(filePath, Buffer.from(data));
      return filePath;
    }),
  };
}

describe("save.ts", () => {
  describe("screenshot", () => {
    it("captures JPEG, scales longest side <= 1568 px, and writes --path via io.writeFile", async () => {
      const oversizedJpeg = makeJpegWithSize(3136, 2000);
      const resizedJpeg = makeJpegWithSize(1568, 1000);
      const io = createMemoryIO();

      const page = {
        evaluate: vi.fn(async (fn: unknown, arg?: unknown) => {
          const src = String(fn);
          if (src.includes("visibilityState")) {
            return "visible";
          }
          expect(arg).toMatchObject({ maxSide: 1568 });
          return resizedJpeg.toString("base64");
        }),
        screenshot: vi.fn().mockResolvedValue(oversizedJpeg),
      } as unknown as Page;

      const args = parseArgs("screenshot", tokenize("--full --path shots/page.jpg"), {
        boolean: ["full"],
        value: ["path"],
      });

      const result = await screenshot({ page, io, args });

      expect(page.screenshot).toHaveBeenCalledWith(
        expect.objectContaining({ type: "jpeg", fullPage: true }),
      );
      expect(result.mimeType).toBe("image/jpeg");
      expect(result.data).toBe(resizedJpeg.toString("base64"));
      expect(result.path).toBe("shots/page.jpg");
      expect(io.writeFile).toHaveBeenCalledWith("shots/page.jpg", expect.any(Uint8Array));
      expect(io.files.get("shots/page.jpg")).toEqual(resizedJpeg);
    });

    it("does not resize when screenshot longest side is already <= 1568 px", async () => {
      const normalJpeg = makeJpegWithSize(1280, 800);
      const io = createMemoryIO();

      const page = {
        evaluate: vi.fn(async () => "visible"),
        screenshot: vi.fn().mockResolvedValue(normalJpeg),
      } as unknown as Page;

      const args = parseArgs("screenshot", [], { boolean: ["full"], value: ["path"] });
      const result = await screenshot({ page, io, args });

      expect(result.data).toBe(normalJpeg.toString("base64"));
      expect(page.evaluate).toHaveBeenCalledTimes(1);
    });

    it("uses CSS layout viewport dimensions and DPR scaling in CDP fallback on HiDPI screens", async () => {
      const oversizedJpeg = makeJpegWithSize(3136, 1568);
      const scaledJpeg = makeJpegWithSize(1568, 784);
      const io = createMemoryIO();

      const cdp = {
        send: vi.fn(async (method: string) => {
          if (method === "Page.getLayoutMetrics") {
            return {
              cssLayoutViewport: { clientWidth: 1568, clientHeight: 784 },
            };
          }
          return { data: scaledJpeg.toString("base64") };
        }),
      } as unknown as CDPSession;

      const page = {
        evaluate: vi.fn(async (fn: unknown) => {
          if (String(fn).includes("visibilityState")) {
            return "visible";
          }
          throw new Error("CSP blocked");
        }),
        screenshot: vi.fn().mockResolvedValue(oversizedJpeg),
      } as unknown as Page;

      const args = parseArgs("screenshot", [], { boolean: ["full"], value: ["path"] });
      const result = await screenshot({ page, cdp, io, args });

      expect(cdp.send).toHaveBeenCalledWith(
        "Page.captureScreenshot",
        expect.objectContaining({
          format: "jpeg",
          clip: {
            x: 0,
            y: 0,
            width: 1568,
            height: 784,
            scale: 0.5,
          },
        }),
      );
      expect(result.data).toBe(scaledJpeg.toString("base64"));
      expect(io.writeFile).not.toHaveBeenCalled();
    });

    it("uses target element CSS bounding box and scroll offset in CDP fallback", async () => {
      const oversizedElementJpeg = makeJpegWithSize(2000, 2000);
      const scaledJpeg = makeJpegWithSize(1568, 1568);
      const io = createMemoryIO();

      const locator = {
        first: vi.fn().mockReturnThis(),
        waitFor: vi.fn().mockResolvedValue(undefined),
        count: vi.fn().mockResolvedValue(1),
        scrollIntoViewIfNeeded: vi.fn().mockResolvedValue(undefined),
        boundingBox: vi.fn().mockResolvedValue({ x: 40, y: 120, width: 1000, height: 1000 }),
        screenshot: vi.fn().mockResolvedValue(oversizedElementJpeg),
      } as unknown as Locator;

      const cdp = {
        send: vi.fn(async (method: string) => {
          if (method === "Page.getLayoutMetrics") {
            return {
              cssVisualViewport: { pageX: 0, pageY: 300 },
            };
          }
          return { data: scaledJpeg.toString("base64") };
        }),
      } as unknown as CDPSession;

      const page = {
        locator: vi.fn(() => locator),
        evaluate: vi.fn(async (fn: unknown) => {
          if (String(fn).includes("visibilityState")) {
            return "visible";
          }
          throw new Error("CSP blocked");
        }),
      } as unknown as Page;

      const args = parseArgs("screenshot", tokenize("#card"), {
        boolean: ["full"],
        value: ["path"],
      });
      const result = await screenshot({ page, cdp, io, args });

      expect(cdp.send).toHaveBeenCalledWith(
        "Page.captureScreenshot",
        expect.objectContaining({
          format: "jpeg",
          captureBeyondViewport: true,
          clip: {
            x: 40,
            y: 420,
            width: 1000,
            height: 1000,
            scale: 1568 / 2000,
          },
        }),
      );
      expect(result.data).toBe(scaledJpeg.toString("base64"));
    });

    it("fails immediately with HIDDEN_TAB_MESSAGE when tab stays hidden", async () => {
      const io = createMemoryIO();
      const page = {
        evaluate: vi.fn().mockResolvedValue("hidden"),
        screenshot: vi.fn(),
      } as unknown as Page;

      const args = parseArgs("screenshot", [], { boolean: ["full"], value: ["path"] });
      await expect(screenshot({ page, io, args })).rejects.toThrow(HIDDEN_TAB_MESSAGE);
      expect(page.screenshot).not.toHaveBeenCalled();
    });
  });

  describe("pdf", () => {
    it("auto-numbers (1), (2) on collision when path is omitted", async () => {
      const pdfBytes = Buffer.from("%PDF-1.4\n");
      const io = createMemoryIO({
        "Quarterly Report.pdf": Buffer.from("old-0"),
        "Quarterly Report (1).pdf": Buffer.from("old-1"),
      });

      const page = {
        title: vi.fn().mockResolvedValue("Quarterly Report"),
        pdf: vi.fn().mockResolvedValue(pdfBytes),
      } as unknown as Page;

      const args = parseArgs("pdf", tokenize("--landscape"), {
        boolean: ["landscape"],
        value: ["path"],
      });

      const result = await pdf({ page, io, args });

      expect(page.pdf).toHaveBeenCalledWith(expect.objectContaining({ landscape: true }));
      expect(result.path).toBe("Quarterly Report (2).pdf");
      expect(io.files.get("Quarterly Report (2).pdf")).toEqual(pdfBytes);
    });

    it("sanitizes unsafe characters in page title when generating default filename", async () => {
      const pdfBytes = Buffer.from("%PDF-1.4\n");
      const io = createMemoryIO();

      const page = {
        title: vi.fn().mockResolvedValue("Q4: Revenue / Growth?"),
        pdf: vi.fn().mockResolvedValue(pdfBytes),
      } as unknown as Page;

      const args = parseArgs("pdf", [], { boolean: ["landscape"], value: ["path"] });
      const result = await pdf({ page, io, args });

      expect(result.path).not.toContain(":");
      expect(result.path).not.toContain("/");
      expect(result.path).not.toContain("?");
      expect(result.path).toMatch(/\.pdf$/);
    });

    it("overwrites explicit path when provided", async () => {
      const pdfBytes = Buffer.from("%PDF-1.4\nnew");
      const io = createMemoryIO({ "out.pdf": Buffer.from("old") });
      const page = {
        title: vi.fn().mockResolvedValue("Ignored"),
        pdf: vi.fn().mockResolvedValue(pdfBytes),
      } as unknown as Page;

      const args = parseArgs("pdf", tokenize("out.pdf"), {
        boolean: ["landscape"],
        value: ["path"],
      });

      const result = await pdf({ page, io, args });
      expect(result.path).toBe("out.pdf");
      expect(io.files.get("out.pdf")).toEqual(pdfBytes);
    });
  });

  describe("download", () => {
    it("downloads URL in page context and auto-numbers (1), (2) when --path is omitted", async () => {
      const payload = Buffer.from("hello,csv\n1,2\n");
      const io = createMemoryIO({
        "export.csv": Buffer.from("existing-0"),
        "export (1).csv": Buffer.from("existing-1"),
      });

      const page = {
        url: vi.fn(() => "https://app.example.com/reports"),
        evaluate: vi.fn().mockResolvedValue({
          base64: payload.toString("base64"),
          contentDisposition: 'attachment; filename="export.csv"',
          finalUrl: "https://app.example.com/api/download",
          byteLength: payload.byteLength,
        }),
      } as unknown as Page;

      const args = parseArgs("download", tokenize("https://app.example.com/api/download"), {
        value: ["path"],
      });

      const result = await download({ page, io, args });

      expect(result.path).toBe("export (2).csv");
      expect(result.byteLength).toBe(payload.byteLength);
      expect(io.files.get("export (2).csv")).toEqual(payload);
    });

    it("resolves target element href and writes to --path", async () => {
      const payload = Buffer.from("pdf-binary");
      const io = createMemoryIO();

      const locator = {
        first: vi.fn().mockReturnThis(),
        waitFor: vi.fn().mockResolvedValue(undefined),
        count: vi.fn().mockResolvedValue(1),
        evaluate: vi.fn().mockResolvedValue({
          href: "https://app.example.com/files/invoice.pdf",
          downloadAttr: "invoice.pdf",
        }),
      } as unknown as Locator;

      const page = {
        url: vi.fn(() => "https://app.example.com/"),
        getByRef: vi.fn(() => locator),
        evaluate: vi.fn().mockResolvedValue({
          base64: payload.toString("base64"),
          contentDisposition: null,
          finalUrl: "https://app.example.com/files/invoice.pdf",
          byteLength: payload.byteLength,
        }),
      } as unknown as Page;

      const args = parseArgs("download", tokenize("e5 --path invoices/latest.pdf"), {
        value: ["path"],
      });

      const result = await download({ page, io, args });
      expect(page.getByRef).toHaveBeenCalledWith("e5");
      expect(result.path).toBe("invoices/latest.pdf");
      expect(io.files.get("invoices/latest.pdf")).toEqual(payload);
    });

    it("enforces DOWNLOAD_MAX_BYTES (25 MB)", async () => {
      expect(DOWNLOAD_MAX_BYTES).toBe(25 * 1024 * 1024);
      const io = createMemoryIO();

      const page = {
        url: vi.fn(() => "https://app.example.com/"),
        evaluate: vi.fn().mockResolvedValue({
          error: `Download exceeds maximum size of ${DOWNLOAD_MAX_BYTES} bytes`,
        }),
      } as unknown as Page;

      const args = parseArgs("download", tokenize("https://app.example.com/huge.bin"), {
        value: ["path"],
      });

      await expect(download({ page, io, args })).rejects.toThrow(StepError);
      await expect(download({ page, io, args })).rejects.toThrow(/25|exceeds maximum size/i);
      expect(io.writeFile).not.toHaveBeenCalled();
    });
  });
});
