import { findFinalAssistantIndex, getTurnAnchors, splitFinalAssistantBlocks } from "./message-display";
import type { AgentMessage, AssistantMessage } from "./types";

export interface ConversationPreviewEntry {
  entryId?: string;
  text: string;
  timestamp?: number;
}

export interface ConversationPreviewRow {
  prompt?: ConversationPreviewEntry;
  answer?: ConversationPreviewEntry;
}

export function projectPreviewTurn(messages: AgentMessage[], ids: readonly (string | undefined)[], anchor: number, end: number, openTail: boolean): ConversationPreviewRow {
  const user = messages[anchor];
  const prompt = user?.role === "user" ? {
    entryId: ids[anchor], timestamp: user.timestamp,
    text: (typeof user.content === "string" ? user.content : user.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n")).trim(),
  } : undefined;
  const final = openTail && end === messages.length ? -1 : findFinalAssistantIndex(messages, anchor, end);
  const reply = messages[final] as AssistantMessage | undefined;
  const text = reply ? splitFinalAssistantBlocks(reply).answerBlocks.flatMap(block => block.type === "text" ? [block.text] : []).join("\n\n").trim() : "";
  const answer = text && reply ? { entryId: ids[final], text, timestamp: reply.timestamp } : undefined;
  return { prompt, answer };
}

export function buildConversationPreview(messages: AgentMessage[], ids: readonly (string | undefined)[]): ConversationPreviewRow[] {
  const anchors = getTurnAnchors(messages);
  const rows: ConversationPreviewRow[] = [];
  for (let start = 0; start < messages.length;) {
    let end = start + 1;
    while (end < messages.length && !anchors[end]) end++;
    const row = projectPreviewTurn(messages, ids, anchors[start] ? start : -1, end, false);
    if (row.prompt || row.answer) rows.push(row);
    start = end;
  }
  return rows;
}

/** Keep the historical prefix, then use the loaded/live rows for the visible suffix. */
export function mergeConversationPreview<T extends ConversationPreviewRow>(history: ConversationPreviewRow[], loaded: T[]): (ConversationPreviewRow | T)[] {
  const boundary = loaded[0];
  if (!boundary) return history;
  const overlap = history.findIndex(row => (boundary.prompt?.entryId && row.prompt?.entryId === boundary.prompt.entryId)
    || (!boundary.prompt && boundary.answer?.entryId && row.answer?.entryId === boundary.answer.entryId));
  if (overlap < 0) return [...history, ...loaded];
  const prompt = !boundary.prompt ? history[overlap].prompt : undefined;
  return [...history.slice(0, overlap), ...(prompt ? [{ ...boundary, prompt }, ...loaded.slice(1)] : loaded)];
}
