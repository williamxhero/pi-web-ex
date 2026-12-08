import { NextResponse } from "next/server";
import { resolveSessionPath, openSessionManager, buildSessionContext } from "@/lib/session-reader";
import { buildConversationPreview } from "@/lib/conversation-preview";
import { getLiveRpcSession } from "@/lib/rpc-manager";
import { readStableLatestPage } from "@/lib/session-disk-snapshot";
import { attachTranscriptNotices, readSessionTranscriptNotices } from "@/lib/transcript-notices-server";

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const url = new URL(req.url);
  const leafId = url.searchParams.get("leafId") ?? undefined;
  const deferThinking = url.searchParams.has("deferThinking");
  const deferToolResultImages = url.searchParams.has("deferMedia");
  // `tail` caps the ancestor chain returned (default 50); `before` rewinds the
  // walk start to an older entry so the client can page upward without
  // re-fetching the whole active branch.
  const rawTail = Number(url.searchParams.get("tail"));
  const tail = Number.isFinite(rawTail) && rawTail > 0 ? Math.min(rawTail, 1000) : 50;
  const before = url.searchParams.get("before") ?? undefined;

  try {
    if (url.searchParams.get("snapshot") === "latest") return await readStableLatestPage(id);
    const liveRpc = getLiveRpcSession(id);
    const filePath = liveRpc ? null : await resolveSessionPath(id);
    if (!liveRpc && !filePath) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }

    const sm = liveRpc?.inner.sessionManager ?? openSessionManager(filePath!);
    // `before` is the oldest entry already on the client; fetch its ancestors
    // only (excludeLeaf) so prepending the page does not duplicate `before`.
    const entries = sm.getEntries();
    // Without a leaf, pi's own, as the full read walks from: the reply names it.
    const branchLeafId = leafId ?? sm.getLeafId();
    const branchLeaf = branchLeafId ? sm.getEntry(branchLeafId) : undefined;
    if (leafId && !branchLeaf) return NextResponse.json({ error: "History branch is no longer available" }, { status: 409 });
    if (url.searchParams.get("view") === "preview") {
      const { messages, entryIds } = buildSessionContext(entries, branchLeafId, {
        deferThinking: true, omitInlineImages: true,
      });
      return NextResponse.json({ rows: buildConversationPreview(messages, entryIds) });
    }
    if (before) {
      let entry = branchLeaf;
      while (entry && entry.id !== before) entry = entry.parentId ? sm.getEntry(entry.parentId) : undefined;
      if (!entry) return NextResponse.json({ error: "History cursor is not on this branch" }, { status: 409 });
    }
    const transcriptNotices = readSessionTranscriptNotices({
      entries: entries,
      cwd: sm.getHeader()?.cwd ?? "",
      leafId: branchLeafId,
      models: liveRpc?.inner.modelRuntime,
    });
    const context = attachTranscriptNotices(buildSessionContext(entries, before ?? branchLeafId, {
      deferThinking,
      deferToolResultImages,
      tail,
      excludeLeaf: Boolean(before),
      sessionId: id,
    }), transcriptNotices);

    return NextResponse.json({ context, tail, before: before ?? null, leafId: branchLeafId });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
