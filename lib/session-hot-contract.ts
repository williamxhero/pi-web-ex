import type { SessionContext } from "./types";

export const MAX_HOT_SESSIONS = 10;
export const HOT_SESSION_TAIL = 50;
export const MAX_HOT_SESSION_BYTES = 8 * 1024 * 1024;
export const MAX_HOT_TOTAL_BYTES = 64 * 1024 * 1024;

export interface LatestSessionPage {
  sessionId: string;
  diskRevision: string;
  leafId: string | null;
  hasBranches: boolean;
  hasConversation: boolean;
  preservesLeaf?: boolean;
  requestedLeafExists?: boolean;
  context: SessionContext;
  toolNames?: string[];
}

export const hotRevisionUrl = "/api/sessions/revisions";

export function latestSessionPageUrl(id: string) {
  return `/api/sessions/${encodeURIComponent(id)}/context?snapshot=latest`;
}

export async function probeSessionRevisions(ids: string[], signal?: AbortSignal) {
  const response = await fetch(hotRevisionUrl, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ids }),
    signal, cache: "no-store",
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const data = await response.json() as { revisions: Record<string, string | null> };
  return data.revisions;
}
