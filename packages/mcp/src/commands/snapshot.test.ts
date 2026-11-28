import type { Locator, Page } from "playwright-core";
import { describe, expect, it, vi } from "vitest";
import { StepError } from "./output.js";
import {
  find,
  findByRef,
  interactiveOnly,
  render,
  takeSnapshot,
  type SnapshotTree,
} from "./snapshot.js";
import { parseTarget } from "./targets.js";

const SAMPLE_YAML = [
  "- document:",
  '  - banner "Site Header" [ref=e1]:',
  '    - heading "Dashboard" [level=1] [ref=e2]',
  '    - navigation "Primary" [ref=e3]:',
  '      - link "Overview" [ref=e4] [cursor=pointer]:',
  "        - /url: /overview",
  '      - link "Settings" [ref=e5] [cursor=pointer]:',
  "        - /url: /settings",
  "  - main [ref=e6]:",
  "    - generic [ref=e7]:",
  "      - paragraph: Welcome back to your workspace.",
  "      - text: Last updated today",
  '      - textbox "Email" [ref=e8]:',
  "        - /placeholder: alice@example.com",
  '      - button "Save Changes" [ref=e9] [cursor=pointer]',
  "    - table:",
  "      - row:",
  '        - cell "Active" [ref=e10]',
  "    - iframe [ref=e11]:",
  '      - button "Frame Submit" [ref=f1e2] [cursor=pointer]',
].join("\n");

describe("takeSnapshot", () => {
  it("captures AI-mode ARIA snapshot from page and parses refs deterministically", async () => {
    const ariaSnapshot = vi.fn().mockResolvedValue(SAMPLE_YAML);
    const page = { ariaSnapshot } as unknown as Page;

    const tree = await takeSnapshot(page);
    expect(ariaSnapshot).toHaveBeenCalledWith({ mode: "ai" });

    const rendered = render(tree);
    expect(rendered).toContain('- banner "Site Header" [ref=e1]:');
    expect(rendered).toContain('- link "Overview" [ref=e4] [cursor=pointer]:');
    expect(rendered).toContain('- button "Frame Submit" [ref=f1e2] [cursor=pointer]');
  });

  it("captures scoped ARIA snapshot when root target is provided", async () => {
    const locAriaSnapshot = vi.fn().mockResolvedValue('- button "Save" [ref=e1]');
    const mockLocator = { ariaSnapshot: locAriaSnapshot } as unknown as Locator;
    const page = {
      locator: vi.fn(() => mockLocator),
    } as unknown as Page;

    const tree = await takeSnapshot(page, parseTarget("#form"));
    expect(page.locator).toHaveBeenCalledWith("#form");
    expect(locAriaSnapshot).toHaveBeenCalledWith({ mode: "ai" });
    expect(render(tree)).toBe('- button "Save" [ref=e1]');
  });
});

describe("interactiveOnly", () => {
  it("keeps buttons, inputs, links, headings, landmarks, and cells while pruning plain wrapper text", async () => {
    const page = {
      ariaSnapshot: vi.fn().mockResolvedValue(SAMPLE_YAML),
    } as unknown as Page;

    const tree = await takeSnapshot(page);
    const filtered = interactiveOnly(tree);
    const output = render(filtered);

    expect(output).toContain('banner "Site Header" [ref=e1]');
    expect(output).toContain('heading "Dashboard" [level=1] [ref=e2]');
    expect(output).toContain('navigation "Primary" [ref=e3]');
    expect(output).toContain('link "Overview" [ref=e4]');
    expect(output).toContain('main [ref=e6]');
    expect(output).toContain('textbox "Email" [ref=e8]');
    expect(output).toContain('button "Save Changes" [ref=e9]');
    expect(output).toContain('cell "Active" [ref=e10]');
    expect(output).toContain('button "Frame Submit" [ref=f1e2]');

    expect(output).not.toContain("Welcome back to your workspace");
    expect(output).not.toContain("Last updated today");
    expect(output).not.toContain("generic [ref=e7]");
    expect(output).not.toContain("paragraph");
  });
});

describe("render", () => {
  it("truncates output when depth option is provided", async () => {
    const page = {
      ariaSnapshot: vi.fn().mockResolvedValue(SAMPLE_YAML),
    } as unknown as Page;
    const tree = await takeSnapshot(page);

    const shallow = render(tree, { depth: 1 });
    expect(shallow).toContain("- document:");
    expect(shallow).toContain('  - banner "Site Header" [ref=e1]');
    expect(shallow).toContain("  - main [ref=e6]");
    expect(shallow).not.toContain('heading "Dashboard"');
    expect(shallow).not.toContain('link "Overview"');
    expect(shallow).not.toContain('button "Save Changes"');
  });

  it("formats refs e1 and f1e2 deterministically", () => {
    const tree: SnapshotTree = {
      nodes: [
        {
          role: "button",
          name: "Go",
          ref: "e1",
          attributes: [],
          children: [],
        },
        {
          role: "iframe",
          ref: "e2",
          attributes: [],
          children: [
            {
              role: "link",
              name: "Inside",
              ref: "f1e2",
              attributes: ["cursor=pointer"],
              children: [],
            },
          ],
        },
      ],
    };

    expect(render(tree)).toBe(
      [
        '- button "Go" [ref=e1]',
        "- iframe [ref=e2]:",
        '  - link "Inside" [ref=f1e2] [cursor=pointer]',
      ].join("\n"),
    );
  });
});

describe("find", () => {
  it("returns matching lines together with their ancestors", async () => {
    const page = {
      ariaSnapshot: vi.fn().mockResolvedValue(SAMPLE_YAML),
    } as unknown as Page;
    const tree = await takeSnapshot(page);

    const matches = find(tree, "settings");
    expect(matches).toEqual([
      "- document:",
      '  - banner "Site Header" [ref=e1]:',
      '    - navigation "Primary" [ref=e3]:',
      '      - link "Settings" [ref=e5] [cursor=pointer]:',
      "        - /url: /settings",
    ]);

    expect(find(tree, "Frame Submit")).toEqual([
      "- document:",
      "  - main [ref=e6]:",
      "    - iframe [ref=e11]:",
      '      - button "Frame Submit" [ref=f1e2] [cursor=pointer]',
    ]);

    expect(find(tree, "nonexistent-item")).toEqual([]);
  });
});

describe("findByRef", () => {
  it("resolves main-frame and iframe refs via page.getByRef and rejects invalid refs", () => {
    const getByRef = vi.fn((ref: string) => ({ ref }) as unknown as Locator);
    const page = { getByRef } as unknown as Page;

    findByRef(page, "e1");
    findByRef(page, "f1e2");

    expect(getByRef).toHaveBeenNthCalledWith(1, "e1");
    expect(getByRef).toHaveBeenNthCalledWith(2, "f1e2");

    expect(() => findByRef(page, "")).toThrow(StepError);
    expect(() => findByRef(page, "button")).toThrow(StepError);
  });
});
