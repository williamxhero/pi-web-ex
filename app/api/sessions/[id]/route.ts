import { NextResponse } from "next/server";
import { existsSync, statSync } from "fs";
import {
  attachSessionProjectInfo,
  openSessionManager,
  resolveSessionPath,
  resolveSessionIdByPath,
  invalidateSessionListCache,
  invalidateSessionManagerCache,
  buildSessionContext,
} from "@/lib/session-reader";
import { getLiveRpcSession, renameRpcSession, subagentDisplayStatus } from "@/lib/rpc-manager";
import { projectTreeForResponse, toSummaryTree } from "@/lib/project-tree";
import { computeSessionTotalActiveMs } from "@/lib/session-timing";
import { computeSessionStats } from "@/lib/session-stats";
import { startServerPerf } from "@/lib/perf";
import { computeSessionRevision } from "@/lib/session-revision";
import { readDiskRevision } from "@/lib/session-disk-revision";
import { readStableLatestPage, readStableRequestedLeaf } from "@/lib/session-disk-snapshot";
import { NO_STORE, noStoreRefusal } from "@/lib/session-ids-request";
import type { SessionEntry } from "@/lib/types";
import { readSubagentRun, readSubagentSessionResources } from "@/lib/subagents";
import { getUnsavedSubagentResult } from "@/lib/subagent-runtime";
import { readSideRelation, sideOwnEntries } from "@/lib/side-session";
import { readSessionToolSelection } from "@/lib/session-tool-selection";
import { isChatOnlyToolPolicy } from "@/lib/chat-only";
import { deleteSessions } from "@/lib/session-delete";
import { attachTranscriptNotices, readSessionTranscriptNotices } from "@/lib/transcript-notices-server";

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const perf = startServerPerf("GET /api/sessions/[id]");
  try {
    perf?.span("resolve");
    const searchParams = new URL(req.url).searchParams;
    const force = searchParams.get("force") === "1";
    const ifDiskRevision = searchParams.get("ifDiskRevision");
    const ifDiskLeaf = searchParams.get("ifDiskLeaf");
    const preserveLeaf = searchParams.get("preserveLeaf");
    const knownPath = ifDiskRevision ? await resolveSessionPath(id) : null;
    const diskBefore = knownPath ? await readDiskRevision(knownPath) : null;

    // A live wrapper only reflects the appends pi-web itself made. When another
    // pi process (the TUI) writes the same session file, the in-memory index
    // stays stale. Only reconcile on explicit force or a conditional foreground
    // open that found a disk change/stale wrapper. Ordinary post-turn reads
    // must not scan disk. Mid-run the wrapper owns the write path.
    let liveWrapper = getLiveRpcSession(id);
    let wrapperRebuilt = false;
    if (ifDiskRevision && !knownPath) return noStoreRefusal(404, "Session not found");
    const unchanged = ifDiskRevision && diskBefore === ifDiskRevision;
    const staleWrapper = liveWrapper && ifDiskLeaf && !liveWrapper.inner.sessionManager.getEntry(ifDiskLeaf);
    if ((force || (ifDiskRevision && (!unchanged || staleWrapper) && liveWrapper && !liveWrapper.isRunning()))
      && liveWrapper?.evictIfDiskAhead()) {
      wrapperRebuilt = true;
      liveWrapper = undefined;
    }
    if (ifDiskRevision && knownPath && !diskBefore && !liveWrapper) {
      return noStoreRefusal(404, "Session not found");
    }
    // The disk token describes the cached preview, not the live manager. A
    // warm reopen must see its newer leaf even before the assistant replies.
    const liveLeafChanged = liveWrapper && ifDiskLeaf
      && liveWrapper.inner.sessionManager.getLeafId() !== ifDiskLeaf;
    if (ifDiskRevision && !liveLeafChanged && (unchanged || liveWrapper)) {
      const headers = wrapperRebuilt ? { ...NO_STORE, "X-Pi-Wrapper-Rebuilt": "1" } : NO_STORE;
      return new Response(null, { status: 204, headers });
    }
    if (ifDiskRevision && !liveWrapper) {
      const response = await readStableLatestPage(id, preserveLeaf ?? undefined);
      if (wrapperRebuilt) response.headers.set("X-Pi-Wrapper-Rebuilt", "1");
      return response;
    }
    const liveRpc = liveWrapper;
    const resolvedPath = liveRpc ? null : await resolveSessionPath(id);
    if (!liveRpc && !resolvedPath) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }

    const before = resolvedPath ? await readDiskRevision(resolvedPath) : null;
    const sm = liveRpc?.inner.sessionManager ?? openSessionManager(resolvedPath!);
    perf?.span("open");
    const filePath = liveRpc?.sessionFile || sm.getSessionFile() || resolvedPath || "";
    const entries = sm.getEntries();
    const leafId = sm.getLeafId();
    const summaryTree = searchParams.get("tree") === "summary";
    const tree = summaryTree
      ? toSummaryTree(projectTreeForResponse(sm.getTree()))
      : projectTreeForResponse(sm.getTree());
    perf?.span("tree");
    const deferThinking = searchParams.has("deferThinking");
    const deferToolResultImages = searchParams.has("deferMedia");
    const rawTail = Number(searchParams.get("tail"));
    const tail = Number.isFinite(rawTail) && rawTail > 0 ? Math.min(rawTail, 1000) : 50;
    // pi's notices.* (#1265): cache, cost and provider notices on the messages they follow.
    const transcriptNotices = readSessionTranscriptNotices({
      entries: entries as unknown as SessionEntry[],
      cwd: sm.getHeader()?.cwd ?? "",
      leafId: leafId,
      models: liveRpc?.inner.modelRuntime,
    });
    const context = attachTranscriptNotices(buildSessionContext(entries as never, leafId, {
      deferThinking,
      deferToolResultImages,
      tail,
      sessionId: id, // local: lazy URLs for historical tool-result images
    }), transcriptNotices);
    perf?.span("context");
    // Side chats display inherited turns but charge only for their own entries.
    const hasConversation = entries.some((entry) => entry.type === "message"
      && (entry.message.role === "user" || entry.message.role === "assistant"));
    const ownEntries = sideOwnEntries(entries) as typeof entries;
    const totalActiveMs = computeSessionTotalActiveMs(ownEntries);
    // Cumulative usage over ALL entries, including history compacted away —
    // the same aggregation the SDK's getSessionStats() uses. Lets the client
    // keep monotonic token/cost counters across compaction and page reloads.
    const stats = computeSessionStats(ownEntries as unknown as SessionEntry[]);
    perf?.span("stats");
    // Opaque freshness token for the session view cache. Derived from the
    // disk fingerprint and the actual read source; null tells the client the
    // snapshot is unstable and must not be cached as fresh.
    const latestEntry = entries[entries.length - 1] as { id?: string } | undefined;
    const snapshotRevision = computeSessionRevision({
      filePath,
      // The notices switch changes the messages without touching the file.
      sourceId: `${liveRpc ? `runtime:${String(liveRpc.inner.sessionId)}` : "disk"}${transcriptNotices ? "+notices" : ""}`,
      entryCount: entries.length,
      latestEntryId: typeof latestEntry?.id === "string" ? latestEntry.id : null,
      leafId: leafId ?? null,
    });
    const sessionName = sm.getSessionName();
    const firstUserEntry = entries.find((entry) => entry.type === "message" && entry.message.role === "user");
    const firstUserMessage = firstUserEntry?.type === "message" ? firstUserEntry.message : undefined;

    const header = sm.getHeader();
    let modified = header?.timestamp ?? new Date().toISOString();
    try { modified = statSync(filePath).mtime.toISOString(); } catch { /* use header timestamp */ }
    const parentSessionId = header?.parentSession
      ? await resolveSessionIdByPath(header.parentSession)
      : undefined;
    const subagent = header
      ? getUnsavedSubagentResult(header.id) ?? readSubagentRun(entries as never, header.id, filePath)
      : null;
    const side = !subagent && header ? readSideRelation(entries as never) : null;
    const subagentResources = readSubagentSessionResources(entries as never);
    const toolNames = subagentResources?.tools ?? readSessionToolSelection(entries as never);
    const chatOnly = isChatOnlyToolPolicy(toolNames, subagentResources);
    const info = header ? (await attachSessionProjectInfo([{
      path: filePath,
      id: header.id,
      cwd: header.cwd ?? "",
      name: sessionName,
      created: header.timestamp,
      modified,
      messageCount: stats.totalMessages,
      firstMessage: firstUserMessage
        ? (() => {
            const c = (firstUserMessage as { content: unknown }).content;
            return typeof c === "string" ? c : (Array.isArray(c) ? (c.find((b: { type: string }) => b.type === "text") as { text: string } | undefined)?.text ?? "" : "") || "(no messages)";
          })()
        : "(no messages)",
      parentSessionId,
      ...(subagent
        ? { relation: { kind: "subagent" as const, parentSessionId: subagent.parentSessionId, profile: subagent.profile, description: subagent.description, status: subagentDisplayStatus(header.id, subagent.status), ...(subagent.processCleanupUnconfirmed ? { processCleanupUnconfirmed: true as const } : {}) } }
        : side
          ? { relation: { kind: "side" as const, ...side } }
          : header.parentSession
            ? { relation: { kind: "fork" as const, ...(parentSessionId ? { originSessionId: parentSessionId } : {}) } }
            : {}),
      transient: !filePath || !existsSync(filePath),
    }]))[0] : null;

    const diskRevision = before && resolvedPath && await readDiskRevision(resolvedPath) === before ? before : null;
    // A detail from the live owner may enrich the foreground, but may replace
    // a disk preview only if that preview's leaf is on its actual active path.
    let preservesLeaf = !preserveLeaf;
    if (preserveLeaf) {
      for (let entry = leafId ? sm.getEntry(leafId) : undefined; entry; entry = entry.parentId ? sm.getEntry(entry.parentId) : undefined) {
        if (entry.id === preserveLeaf) { preservesLeaf = true; break; }
      }
    }
    // The SDK can silently skip malformed records even at a stable revision.
    // Only the strict read-only validator can certify a missing saved leaf.
    const requestedLeafExists = preserveLeaf && diskRevision && header?.id === id
      ? (sm.getEntry(preserveLeaf) ? true : await readStableRequestedLeaf(id, preserveLeaf, diskRevision))
      : undefined;
    const response = NextResponse.json({
      sessionId: id, filePath, info, leafId, tree,
      ...(summaryTree ? { treeFormat: "summary" as const } : {}),
      snapshotRevision, diskRevision, context, hasConversation, stats, totalActiveMs,
      ...(preserveLeaf ? { preservesLeaf } : {}),
      ...(requestedLeafExists !== undefined ? { requestedLeafExists } : {}),
      ...(toolNames !== undefined ? { toolNames } : {}),
      chatOnly,
      ...(wrapperRebuilt ? { wrapperRebuilt: true } : {}),
    }, { headers: NO_STORE });
    return perf?.attach(response) ?? response;
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}

// PATCH /api/sessions/[id]  body: { name: string }
export async function PATCH(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  try {
    const { name } = await req.json() as { name?: string };
    if (typeof name !== "string") {
      return NextResponse.json({ error: "name is required" }, { status: 400 });
    }
    const filePath = await resolveSessionPath(id);
    const trimmed = name.trim();
    // A session a wrapper holds is renamed in it, never on disk behind its back (#1388).
    const renamed = await renameRpcSession(id, trimmed, () => {
      if (!filePath) return false;
      // No wrapper: appendSessionInfo on a fresh manager, bypassing the cache.
      const sm = openSessionManager(filePath, { mutable: true });
      sm.appendSessionInfo(trimmed);
      invalidateSessionManagerCache(filePath);
      invalidateSessionListCache();
      return true;
    });
    if (!renamed) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }
    return NextResponse.json({ ok: true });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}

// DELETE /api/sessions/[id] - the session and the subagent sessions below it (lib/session-delete.ts).
export async function DELETE(
  _req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  try {
    const { missing } = await deleteSessions([id]);
    if (missing.length > 0) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }
    return NextResponse.json({ ok: true });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
