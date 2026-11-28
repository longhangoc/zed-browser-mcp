import type { Locator, Page } from "playwright-core";
import { StepError } from "./output.js";
import { toLocator, type Target } from "./targets.js";

const VALID_REF_RE = /^(?:f\d+)?e\d+$/;

const INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "checkbox",
  "radio",
  "switch",
  "combobox",
  "listbox",
  "option",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "slider",
  "spinbutton",
  "tab",
  "treeitem",
  "heading",
  "banner",
  "complementary",
  "contentinfo",
  "form",
  "main",
  "navigation",
  "region",
  "search",
  "dialog",
  "alertdialog",
  "iframe",
  "cell",
  "gridcell",
  "columnheader",
  "rowheader",
]);

const LEAF_CONTENT_ROLES = new Set([
  "button",
  "link",
  "heading",
  "option",
  "tab",
  "menuitem",
  "treeitem",
  "cell",
  "gridcell",
  "columnheader",
  "rowheader",
]);

export interface SnapshotNode {
  role: string;
  name?: string;
  ref?: string;
  attributes: string[];
  value?: string;
  props?: Record<string, string>;
  children: SnapshotNode[];
}

export interface SnapshotTree {
  nodes: SnapshotNode[];
}

function unescapeSingleQuotedYamlKey(raw: string): { key: string; rest: string } {
  let out = "";
  let i = 1;
  while (i < raw.length) {
    const ch = raw[i]!;
    if (ch === "'") {
      if (raw[i + 1] === "'") {
        out += "'";
        i += 2;
        continue;
      }
      return { key: out, rest: raw.slice(i + 1) };
    }
    out += ch;
    i += 1;
  }
  return { key: out, rest: "" };
}

function splitKeyAndValue(body: string): { key: string; value?: string } {
  if (body.startsWith("'")) {
    const { key, rest } = unescapeSingleQuotedYamlKey(body);
    const trimmed = rest.trimStart();
    if (trimmed === ":") {
      return { key };
    }
    if (trimmed.startsWith(":")) {
      const val = trimmed.slice(1).trim();
      return val.length > 0 ? { key, value: val } : { key };
    }
    return { key };
  }

  let inQuotes = false;
  let bracketDepth = 0;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    if (inQuotes) {
      if (ch === "\\" && i + 1 < body.length) {
        i += 1;
        continue;
      }
      if (ch === '"') {
        inQuotes = false;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      continue;
    }
    if (ch === "[") {
      bracketDepth += 1;
      continue;
    }
    if (ch === "]" && bracketDepth > 0) {
      bracketDepth -= 1;
      continue;
    }
    if (bracketDepth === 0 && ch === ":") {
      const next = body[i + 1];
      if (next === undefined || /\s/.test(next)) {
        const key = body.slice(0, i).trim();
        const val = body.slice(i + 1).trim();
        return val.length > 0 ? { key, value: val } : { key };
      }
    }
  }

  return { key: body.trim() };
}

function unescapeYamlScalar(value: string): string {
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    try {
      return JSON.parse(value) as string;
    } catch {
      return value.slice(1, -1);
    }
  }
  return value;
}

function parseNodeKey(key: string): Omit<SnapshotNode, "value" | "props" | "children"> {
  let i = 0;
  const skipWs = () => {
    while (i < key.length && /\s/.test(key[i]!)) {
      i += 1;
    }
  };

  skipWs();
  const roleStart = i;
  while (i < key.length && !/[\s"[]/.test(key[i]!)) {
    i += 1;
  }
  const role = key.slice(roleStart, i) || "generic";

  skipWs();
  let name: string | undefined;
  if (key[i] === '"') {
    const start = i;
    i += 1;
    while (i < key.length) {
      const ch = key[i]!;
      if (ch === "\\" && i + 1 < key.length) {
        i += 2;
        continue;
      }
      if (ch === '"') {
        i += 1;
        break;
      }
      i += 1;
    }
    const rawName = key.slice(start, i);
    try {
      name = JSON.parse(rawName) as string;
    } catch {
      name = rawName.slice(1, -1);
    }
  }

  let ref: string | undefined;
  const attributes: string[] = [];

  while (i < key.length) {
    skipWs();
    if (i >= key.length) {
      break;
    }
    if (key[i] === "[") {
      const close = key.indexOf("]", i + 1);
      if (close === -1) {
        break;
      }
      const attr = key.slice(i + 1, close).trim();
      if (attr.startsWith("ref=")) {
        ref = attr.slice(4);
      } else if (attr.length > 0) {
        attributes.push(attr);
      }
      i = close + 1;
      continue;
    }
    i += 1;
  }

  return { role, ...(name !== undefined ? { name } : {}), ...(ref ? { ref } : {}), attributes };
}

export function parseAriaSnapshot(yaml: string): SnapshotTree {
  const roots: SnapshotNode[] = [];
  const stack: Array<{ depth: number; node: SnapshotNode }> = [];

  for (const rawLine of yaml.split(/\r?\n/)) {
    if (rawLine.trim().length === 0) {
      continue;
    }

    const match = /^( *)-\s+(.*)$/.exec(rawLine);
    if (!match) {
      continue;
    }

    const depth = Math.floor(match[1]!.length / 2);
    const body = match[2]!;

    while (stack.length > 0 && stack[stack.length - 1]!.depth >= depth) {
      stack.pop();
    }

    if (body.startsWith("/")) {
      const colonIdx = body.indexOf(":");
      if (colonIdx !== -1 && stack.length > 0) {
        const propName = body.slice(1, colonIdx).trim();
        const propVal = unescapeYamlScalar(body.slice(colonIdx + 1).trim());
        const parent = stack[stack.length - 1]!.node;
        parent.props ??= {};
        parent.props[propName] = propVal;
      }
      continue;
    }

    const { key, value } = splitKeyAndValue(body);
    if (key === "text") {
      const textNode: SnapshotNode = {
        role: "text",
        attributes: [],
        value: value !== undefined ? unescapeYamlScalar(value) : "",
        children: [],
      };
      if (stack.length > 0) {
        stack[stack.length - 1]!.node.children.push(textNode);
      } else {
        roots.push(textNode);
      }
      continue;
    }

    const parsed = parseNodeKey(key);
    const node: SnapshotNode = {
      ...parsed,
      ...(value !== undefined ? { value: unescapeYamlScalar(value) } : {}),
      children: [],
    };

    if (stack.length > 0) {
      stack[stack.length - 1]!.node.children.push(node);
    } else {
      roots.push(node);
    }
    stack.push({ depth, node });
  }

  return { nodes: roots };
}

export async function takeSnapshot(page: Page, root?: Target): Promise<SnapshotTree> {
  let yaml: string;
  if (root) {
    const locator = toLocator(page, root);
    yaml = await locator.ariaSnapshot({ mode: "ai" });
  } else if (typeof page.ariaSnapshot === "function") {
    yaml = await page.ariaSnapshot({ mode: "ai" });
  } else {
    yaml = await page.locator("body").ariaSnapshot({ mode: "ai" });
  }
  return parseAriaSnapshot(yaml);
}

function isInteractiveNode(node: SnapshotNode): boolean {
  return INTERACTIVE_ROLES.has(node.role) || node.attributes.includes("cursor=pointer");
}

function filterInteractiveNodes(nodes: SnapshotNode[]): SnapshotNode[] {
  const result: SnapshotNode[] = [];
  for (const node of nodes) {
    if (isInteractiveNode(node)) {
      const filteredChildren = filterInteractiveNodes(node.children);
      let promotedValue = node.value;
      if (
        promotedValue === undefined &&
        !node.name &&
        LEAF_CONTENT_ROLES.has(node.role) &&
        filteredChildren.length === 0
      ) {
        const textChild = node.children.find((child) => child.role === "text" && child.value);
        if (textChild?.value) {
          promotedValue = textChild.value;
        }
      }
      result.push({
        ...node,
        ...(promotedValue !== undefined ? { value: promotedValue } : {}),
        children: filteredChildren,
      });
    } else if (node.role !== "text") {
      result.push(...filterInteractiveNodes(node.children));
    }
  }
  return result;
}

export function interactiveOnly(tree: SnapshotTree): SnapshotTree {
  return {
    nodes: filterInteractiveNodes(tree.nodes),
  };
}

function formatHeader(node: SnapshotNode): string {
  if (node.role === "text") {
    return `text: ${node.value ?? node.name ?? ""}`;
  }
  let header = node.role;
  if (node.name !== undefined && node.name.length > 0) {
    header += ` ${JSON.stringify(node.name)}`;
  }
  const nonCursorAttrs = node.attributes.filter((attr) => attr !== "cursor=pointer");
  for (const attr of nonCursorAttrs) {
    header += ` [${attr}]`;
  }
  if (node.ref) {
    header += ` [ref=${node.ref}]`;
  }
  if (node.attributes.includes("cursor=pointer")) {
    header += " [cursor=pointer]";
  }
  return header;
}

function renderNode(
  node: SnapshotNode,
  depth: number,
  maxDepth: number | undefined,
  lines: string[],
): void {
  const pad = "  ".repeat(depth);
  if (node.role === "text") {
    lines.push(`${pad}- text: ${node.value ?? node.name ?? ""}`);
    return;
  }

  const header = formatHeader(node);
  const canDescend = maxDepth === undefined || depth < maxDepth;
  const propEntries = canDescend && node.props ? Object.entries(node.props) : [];
  const children = canDescend ? node.children : [];

  if (children.length === 0 && propEntries.length === 0) {
    if (node.value !== undefined) {
      lines.push(`${pad}- ${header}: ${node.value}`);
    } else {
      lines.push(`${pad}- ${header}`);
    }
    return;
  }

  lines.push(`${pad}- ${header}:`);
  const childPad = "  ".repeat(depth + 1);
  for (const [propKey, propVal] of propEntries) {
    lines.push(`${childPad}- /${propKey}: ${propVal}`);
  }
  if (node.value !== undefined) {
    lines.push(`${childPad}- text: ${node.value}`);
  }
  for (const child of children) {
    renderNode(child, depth + 1, maxDepth, lines);
  }
}

export function render(tree: SnapshotTree, opts?: { depth?: number }): string {
  const lines: string[] = [];
  for (const node of tree.nodes) {
    renderNode(node, 0, opts?.depth, lines);
  }
  return lines.join("\n");
}

function nodeMatchesQuery(node: SnapshotNode, lowerQuery: string): boolean {
  const header = formatHeader(node).toLowerCase();
  if (header.includes(lowerQuery)) {
    return true;
  }
  if (node.value !== undefined && node.value.toLowerCase().includes(lowerQuery)) {
    return true;
  }
  if (node.props) {
    for (const [k, v] of Object.entries(node.props)) {
      if (`/${k}: ${v}`.toLowerCase().includes(lowerQuery)) {
        return true;
      }
    }
  }
  return false;
}

function filterNodesByQuery(nodes: SnapshotNode[], lowerQuery: string): SnapshotNode[] {
  const matched: SnapshotNode[] = [];
  for (const node of nodes) {
    const childMatches = filterNodesByQuery(node.children, lowerQuery);
    const selfMatched = nodeMatchesQuery(node, lowerQuery);
    if (selfMatched || childMatches.length > 0) {
      matched.push({
        ...node,
        ...(selfMatched && node.props ? { props: { ...node.props } } : { props: undefined }),
        children: childMatches,
      });
    }
  }
  return matched;
}

export function find(tree: SnapshotTree, query: string): string[] {
  const trimmed = query.trim().toLowerCase();
  if (trimmed.length === 0) {
    return [];
  }
  const pruned = filterNodesByQuery(tree.nodes, trimmed);
  if (pruned.length === 0) {
    return [];
  }
  return render({ nodes: pruned }).split("\n");
}

export function findByRef(page: Page, ref: string): Locator {
  const trimmed = ref.trim();
  if (!VALID_REF_RE.test(trimmed)) {
    throw new StepError(`Invalid element ref "${ref}". Expected e.g. "e1" or "f1e2".`);
  }
  return typeof page.getByRef === "function"
    ? page.getByRef(trimmed)
    : page.locator(`aria-ref=${trimmed}`);
}
