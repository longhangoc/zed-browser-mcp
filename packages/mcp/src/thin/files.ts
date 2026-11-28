import fs from "node:fs/promises";
import path from "node:path";
import { resolveUserPath } from "../utils/paths.js";

export interface ReadFileOutcome {
  data: Buffer;
  resolvedPath: string;
}

export interface WriteFileOutcome {
  resolvedPath: string;
}

export function formatFileError(err: unknown): string {
  const nodeErr = err as NodeJS.ErrnoException | undefined;
  const msg = err instanceof Error ? err.message : String(err);
  if (nodeErr?.code && !msg.includes(nodeErr.code)) {
    return `${nodeErr.code}: ${msg}`;
  }
  return msg;
}

export async function readUserFile(
  filePath: string,
  roots: readonly string[] = [],
  cwd: string = process.cwd(),
): Promise<ReadFileOutcome> {
  const resolvedPath = resolveUserPath(filePath, roots, cwd);
  const data = await fs.readFile(resolvedPath);
  return { data, resolvedPath };
}

export async function writeUserFile(
  filePath: string,
  data: Uint8Array,
  roots: readonly string[] = [],
  cwd: string = process.cwd(),
): Promise<WriteFileOutcome> {
  const resolvedPath = resolveUserPath(filePath, roots, cwd);
  await fs.mkdir(path.dirname(resolvedPath), { recursive: true });
  await fs.writeFile(resolvedPath, data);
  return { resolvedPath };
}
