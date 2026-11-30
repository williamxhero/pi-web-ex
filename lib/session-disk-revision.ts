import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { stat } from "node:fs/promises";

/** Opaque equality token, not a content hash or an authorization check. */
export function sessionDiskRevision(stats: BigIntStats): string | null {
  if (!stats.isFile() || stats.size === BigInt(0)) return null;
  return createHash("sha256")
    .update(`${stats.dev}:${stats.ino}:${stats.birthtimeNs}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`)
    .digest("base64url");
}

export async function readDiskRevision(path: string): Promise<string | null> {
  try {
    return sessionDiskRevision(await stat(path, { bigint: true }));
  } catch {
    return null;
  }
}
