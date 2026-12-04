import { open } from "node:fs/promises";
import { CURRENT_SESSION_VERSION } from "@earendil-works/pi-coding-agent";
import { readDiskRevision, sessionDiskRevision } from "./session-disk-revision";
import { NO_STORE, noStoreRefusal } from "./session-ids-request";
import { buildSessionContext, resolveSessionPath } from "./session-reader";
import { readSideRelation } from "./side-session";
import { SUBAGENT_META_TYPE } from "./subagents";
import { attachTranscriptNotices, readSessionTranscriptNotices } from "./transcript-notices-server";
import { readSessionToolSelection } from "./session-tool-selection";
import { HOT_SESSION_TAIL, MAX_HOT_SESSION_BYTES, type LatestSessionPage } from "./session-hot-contract";
import type { SessionEntry, SessionHeader } from "./types";

// This route must not open an SDK SessionManager: it can repair a trailing line
// or migrate in place. Use one read-only descriptor and verify both that file
// and the name that led to it. Parse only complete, current-format transcripts.
const MAX_TRANSCRIPT_BYTES = 64 * 1024 * 1024;

type StableSnapshotResult =
  | { kind: "page"; body: string }
  | { kind: "leaf"; exists: boolean }
  | { kind: "refusal"; status: number; error: string };

export async function readStableLatestPage(id: string, preserveLeaf?: string): Promise<Response> {
  const result = await readStableSnapshot(id, preserveLeaf);
  if (result.kind === "page") {
    return new Response(result.body, { headers: { ...NO_STORE, "Content-Type": "application/json" } });
  }
  if (result.kind !== "refusal") throw new Error("Expected a session page");
  return noStoreRefusal(result.status, result.error);
}

// Full detail can consult the same validator without building a second page.
// Bind the verdict to the exact revision that produced the full detail.
export async function readStableRequestedLeaf(id: string, leaf: string, diskRevision: string): Promise<boolean | undefined> {
  const result = await readStableSnapshot(id, leaf, diskRevision);
  if (result.kind === "leaf") return result.exists;
}

async function readStableSnapshot(id: string, preserveLeaf?: string, expectedRevision?: string): Promise<StableSnapshotResult> {
  const leafOnly = Boolean(expectedRevision && preserveLeaf);
  const refusal = (status: number, error: string): StableSnapshotResult => ({ kind: "refusal", status, error });
  const path = await resolveSessionPath(id);
  if (!path) return refusal(404, "Session not found");

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fp = await readDiskRevision(path);
      if (!fp) continue;
      if (expectedRevision && fp !== expectedRevision) break;
      const file = await open(path, "r");
      try {
        const opened = await file.stat({ bigint: true });
        if (sessionDiskRevision(opened) !== fp) continue;
        if (opened.size > BigInt(MAX_TRANSCRIPT_BYTES)) return refusal(413, "Transcript too large to prewarm");
        const bytes = Buffer.allocUnsafe(Number(opened.size));
        let offset = 0;
        while (offset < bytes.length) {
          const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
          if (bytesRead === 0) break;
          offset += bytesRead;
        }
        if (offset !== bytes.length || bytes.at(-1) !== 10) continue;
        const entries: SessionEntry[] = [];
        const firstLineEnd = bytes.indexOf(10);
        const header = JSON.parse(bytes.toString("utf8", 0, firstLineEnd)) as SessionHeader;
        if (header?.type !== "session" || header.id !== id) return refusal(404, "Session not found");
        if (header.version !== CURRENT_SESSION_VERSION) return refusal(422, "Session format requires foreground open");
        const seen = new Set<string>();
        for (let start = firstLineEnd + 1, end: number; start < bytes.length; start = end + 1) {
          end = bytes.indexOf(10, start);
          const line = bytes.toString("utf8", start, end);
          if (!line.trim()) continue;
          const entry = JSON.parse(line) as SessionEntry;
          if (!entry || typeof entry.id !== "string" || typeof entry.type !== "string"
            || seen.has(entry.id) || (entry.parentId != null && !seen.has(entry.parentId))) {
            throw new SyntaxError("Invalid session entry chain");
          }
          seen.add(entry.id);
          if (!leafOnly) entries.push(entry);
        }
        const stillStable = async () => sessionDiskRevision(await file.stat({ bigint: true })) === fp
          && await readDiskRevision(path) === fp;
        if (leafOnly && preserveLeaf) {
          if (!await stillStable()) continue;
          return { kind: "leaf", exists: seen.has(preserveLeaf) };
        }
        if (readSideRelation(entries) || entries.some((entry) => entry.type === "custom" && entry.customType === SUBAGENT_META_TYPE)) {
          return refusal(422, "Session requires foreground open");
        }
        const leafId = entries.at(-1)?.id ?? null;
        const notices = readSessionTranscriptNotices({ entries, leafId, cwd: header.cwd });
        const context = attachTranscriptNotices(buildSessionContext(entries, leafId, {
          tail: HOT_SESSION_TAIL, deferThinking: true, deferToolResultImages: true, omitInlineImages: true, sessionId: id,
        }), notices);
        const toolNames = readSessionToolSelection(entries);
        // Same saved user/assistant criterion as the full detail's stats, not the bounded page.
        const hasConversation = entries.some((entry) => entry.type === "message"
          && (entry.message.role === "user" || entry.message.role === "assistant"));
        const hasBranches = new Set(entries.map((entry) => entry.parentId)).size < entries.length;
        let preservesLeaf: boolean | undefined;
        if (preserveLeaf) {
          const parentById = new Map(entries.map((entry) => [entry.id, entry.parentId]));
          preservesLeaf = false;
          for (let leaf = leafId; leaf; leaf = parentById.get(leaf) ?? null) {
            if (leaf === preserveLeaf) { preservesLeaf = true; break; }
          }
        }
        const body = JSON.stringify({ sessionId: id, diskRevision: fp, leafId, hasBranches, preservesLeaf, requestedLeafExists: preserveLeaf ? seen.has(preserveLeaf) : undefined, context, toolNames, hasConversation } satisfies LatestSessionPage);
        if (!await stillStable()) continue;
        if (Buffer.byteLength(body) > MAX_HOT_SESSION_BYTES) return refusal(413, "Latest window too large to prewarm");
        return { kind: "page", body };
      } finally {
        await file.close();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  if (!await readDiskRevision(path)) return refusal(404, "Session not found");
  return refusal(409, "No stable session snapshot yet");
}
