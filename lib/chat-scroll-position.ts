export type ChatScrollPosition =
  | { atBottom: true }
  | {
      atBottom: false;
      anchorEntryId: string;
      anchorOffset: number;
      anchorInProcess?: true;
      oldestEntryId: string | null;
    };

export interface ChatScrollAnchorCandidate {
  entryId: string;
  top: number;
  bottom: number;
  inProcess?: true;
}

// Keep reader positions local to the tab. Tabs can read the same session at
// different offsets, and sessionStorage keeps each position through a reload.
export function readChatScrollPosition(sessionId: string): ChatScrollPosition | null {
  try {
    const stored = window.sessionStorage.getItem(`pi-transcript-scroll:${sessionId}`);
    if (!stored) return null;
    const position = JSON.parse(stored) as ChatScrollPosition;
    if (position?.atBottom === true) return { atBottom: true };
    if (position?.atBottom === false && typeof position.anchorEntryId === "string" && Number.isFinite(position.anchorOffset)) return position;
  } catch { /* Storage is optional. */ }
  return null;
}

export function writeChatScrollPosition(sessionId: string, position: ChatScrollPosition): void {
  try { window.sessionStorage.setItem(`pi-transcript-scroll:${sessionId}`, JSON.stringify(position)); }
  catch { /* Storage is optional. */ }
}

export function findChatScrollAnchor(
  candidates: ChatScrollAnchorCandidate[],
  viewportTop: number,
): Pick<Extract<ChatScrollPosition, { atBottom: false }>, "anchorEntryId" | "anchorOffset" | "anchorInProcess"> | null {
  let candidate = candidates[0];
  for (const item of candidates) {
    if (item.top > viewportTop) break;
    candidate = item;
  }
  if (!candidate) return null;
  return {
    anchorEntryId: candidate.entryId,
    anchorOffset: candidate.top - viewportTop,
    ...(candidate.inProcess && { anchorInProcess: true }),
  };
}
