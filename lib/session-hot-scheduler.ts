import { latestSessionPageUrl, MAX_HOT_SESSIONS, probeSessionRevisions, type LatestSessionPage } from "./session-hot-contract";
import { clearSessionViewCache, deleteSessionViewSnapshot, getSessionLatestSnapshot, sessionLatestSnapshotBudget, sessionViewCacheEpoch, setSessionLatestSnapshot, watchSessionViewWrites } from "./session-view-cache";

type Visit = {
  sequence: number; count: number; retryAfter: number; failures: number; refused?: string;
  pressure?: { revision: string; budget: number };
};

function isRefused(id: string, visit: Visit, revision: string): boolean {
  return visit.refused === revision || (visit.pressure?.revision === revision
    && sessionLatestSnapshotBudget(id) <= visit.pressure.budget);
}

/** One scheduler per page. Its leases are cache-write claims, not Agent leases. */
export function createHotSessionScheduler() {
  const visits = new Map<string, Visit>();
  const reads = new Map<string, AbortController>();
  const queue = new Map<string, string>();
  let foreground: string | null = null;
  let probe: AbortController | null = null;
  let sequence = 0;
  let enabled = true;
  let stopped = false;
  let probeRetryAfter = 0;
  let probeFailures = 0;

  const cancel = (id: string) => { queue.delete(id); reads.get(id)?.abort(); };
  const forget = (id: string) => { visits.delete(id); cancel(id); };
  const pause = () => {
    probe?.abort();
    probe = null;
    probeRetryAfter = 0;
    probeFailures = 0;
    for (const visit of visits.values()) { visit.retryAfter = 0; visit.failures = 0; }
    queue.clear();
    for (const read of reads.values()) read.abort();
  };
  const claim = (id: string | null, visit = false) => {
    if (stopped) return;
    if (id === foreground) {
      if (id && visit && !visits.has(id)) visits.set(id, { sequence: ++sequence, count: 1, retryAfter: 0, failures: 0 });
      return;
    }
    foreground = id;
    if (!id) return;
    cancel(id);
    if (!visit) return;
    const previous = visits.get(id);
    visits.set(id, { sequence: ++sequence, count: (previous?.count ?? 0) + 1, retryAfter: 0, failures: 0, refused: previous?.refused, pressure: previous?.pressure });
  };

  const pump = () => {
    while (enabled && reads.size < 2 && queue.size) {
      const [id, wanted] = queue.entries().next().value!;
      queue.delete(id);
      const visit = visits.get(id);
      if (!visit || id === foreground || reads.has(id) || isRefused(id, visit, wanted)) continue;
      if (getSessionLatestSnapshot(id)?.diskRevision === wanted) continue;
      const read = new AbortController();
      reads.set(id, read);
      const epoch = sessionViewCacheEpoch();
      const cacheWrite = watchSessionViewWrites(id);
      const current = () => !read.signal.aborted && visits.get(id) === visit && foreground !== id
        && sessionViewCacheEpoch() === epoch && cacheWrite.current();
      const backoff = () => { visit.retryAfter = Date.now() + Math.min(30_000, 1000 * 2 ** visit.failures++); };
      void (async () => {
        try {
          const res = await fetch(latestSessionPageUrl(id), { signal: read.signal, cache: "no-store" });
          if (!current()) return;
          if (res.status === 413 || res.status === 422) { visit.refused = wanted; return; }
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const page = await res.json() as LatestSessionPage;
          if (!current()) return;
          if (page.sessionId !== id || !page.diskRevision) throw new Error("Unexpected session page");
          if (!page.context.messages.length) { visit.refused = page.diskRevision; return; }
          const result = setSessionLatestSnapshot({
            ...page.context, sessionId: id, revision: page.diskRevision, diskRevision: page.diskRevision,
            leafId: page.leafId, hasBranches: page.hasBranches, toolNames: page.toolNames,
            hasConversation: page.hasConversation,
            loadedEntryIds: page.context.entryIds, turnsBefore: page.context.turnsBefore ?? 0,
          });
          if (result === "refused") visit.refused = page.diskRevision;
          visit.pressure = result === "pressure"
            ? { revision: page.diskRevision, budget: sessionLatestSnapshotBudget(id) } : undefined;
          visit.failures = 0;
          visit.retryAfter = 0;
        } catch {
          if (current()) backoff();
        } finally {
          cacheWrite.release();
          reads.delete(id);
          pump();
        }
      })();
    }
  };

  async function tick(isPinned: (id: string) => boolean = () => false) {
    if (!enabled || probe || probeRetryAfter > Date.now()) return;
    const ranked = [...visits].sort(([a, left], [b, right]) =>
      Number(b === foreground) - Number(a === foreground)
      || (right.sequence + Math.min(right.count, 3) * 2 + Number(isPinned(b)))
        - (left.sequence + Math.min(left.count, 3) * 2 + Number(isPinned(a))));
    for (const [id] of ranked.slice(MAX_HOT_SESSIONS)) {
      forget(id);
      deleteSessionViewSnapshot(id);
    }
    const candidates = ranked.slice(0, MAX_HOT_SESSIONS).filter(([id, visit]) =>
      id !== foreground && visit.retryAfter <= Date.now());
    if (!candidates.length) return;
    const controller = new AbortController();
    probe = controller;
    try {
      const revisions = await probeSessionRevisions(candidates.map(([id]) => id), controller.signal);
      if (controller.signal.aborted) return;
      probeFailures = 0;
      probeRetryAfter = 0;
      for (const [id, visit] of candidates) {
        const token = revisions[id];
        if (foreground === id || reads.has(id) || visits.get(id) !== visit) continue;
        if (token && !isRefused(id, visit, token) && getSessionLatestSnapshot(id)?.diskRevision !== token) queue.set(id, token);
        else queue.delete(id);
      }
      pump();
    } catch {
      if (!controller.signal.aborted) probeRetryAfter = Date.now() + Math.min(30_000, 2500 * 2 ** probeFailures++);
      // Keep prior pages; the next eligible page tick retries the probe.
    } finally {
      if (probe === controller) probe = null;
    }
  }

  return {
    claim, forget, tick,
    setEnabled(value: boolean) { enabled = value && !stopped; if (!enabled) pause(); },
    signOut() {
      stopped = true;
      enabled = false;
      pause();
      visits.clear();
      clearSessionViewCache();
    },
  };
}
