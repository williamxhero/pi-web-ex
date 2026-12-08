"use client";

import { useCallback, useLayoutEffect, useState } from "react";

// A live message has a render key before Pi supplies its entry id. Keep that
// choice across a replay remount, then move it to the stored id when it arrives.
const pendingChoices = new Map<string, boolean>();

function storedChoice(key: string): boolean | undefined {
  try {
    const value = window.sessionStorage.getItem(key);
    if (value === "open" || value === "closed") return value === "open";
  } catch { /* Storage is optional. */ }
}

export function useProcessDisclosure({ sessionId, entryId, pendingId, part, defaultExpanded = false, reveal = false }: {
  sessionId?: string;
  entryId?: string;
  pendingId?: string;
  part?: string;
  defaultExpanded?: boolean;
  reveal?: boolean;
}) {
  const key = sessionId && entryId && part !== undefined ? `pi-transcript-fold:${sessionId}:${entryId}:${part}` : undefined;
  const pendingKey = sessionId && pendingId && part !== undefined ? `${sessionId}:${pendingId}:${part}` : undefined;
  const identity = key ?? pendingKey;
  const [choice, setChoice] = useState<{ key?: string; expanded?: boolean }>(() => ({ key: identity, expanded: readChoice(key, pendingKey) }));
  if (choice.key !== identity) setChoice({ key: identity, expanded: readChoice(key, pendingKey) });

  useLayoutEffect(() => {
    const pending = pendingKey === undefined ? undefined : pendingChoices.get(pendingKey);
    if (reveal || (key && pending !== undefined)) {
      const expanded = reveal || (choice.expanded ?? pending ?? defaultExpanded);
      rememberChoice(key, pendingKey, expanded);
      if (choice.expanded !== expanded) setChoice({ key: identity, expanded });
    }
  }, [choice.expanded, defaultExpanded, identity, key, pendingKey, reveal]);

  const setExpanded = useCallback((expanded: boolean) => {
    rememberChoice(key, pendingKey, expanded);
    setChoice({ key: identity, expanded });
  }, [identity, key, pendingKey]);
  return [reveal || (choice.expanded ?? defaultExpanded), setExpanded] as const;
}

function readChoice(key: string | undefined, pendingKey: string | undefined): boolean | undefined {
  return (key === undefined ? undefined : storedChoice(key))
    ?? (pendingKey === undefined ? undefined : pendingChoices.get(pendingKey));
}

function rememberChoice(key: string | undefined, pendingKey: string | undefined, expanded: boolean): void {
  if (key) {
    try { window.sessionStorage.setItem(key, expanded ? "open" : "closed"); } catch { /* Keep the in-memory choice. */ }
    if (pendingKey) pendingChoices.delete(pendingKey);
  } else if (pendingKey) {
    pendingChoices.set(pendingKey, expanded);
  }
}
