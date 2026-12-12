// Bounded in-memory snapshot of one session's rendered view, so switching back
// to a recently visited session shows history immediately while a background
// freshness check runs.
//
// Constraints (deliberate):
// - Page-memory only. Never localStorage/IndexedDB/Service Worker, never sent
//   anywhere. Cleared by a full page reload by design.
// - LRU: at most MAX_SESSIONS sessions and MAX_TOTAL_BYTES serialized bytes;
//   oversize or error snapshots cannot displace a usable prior snapshot.
// - History snapshots hold the message window, entry ids, active leaf,
//   pagination cursor, summary tree, and display stats. The last visible
//   queue is stored separately from history so disk refreshes can't change it.

import { getTurnAnchors, isHiddenCustomMessage } from "./message-display";
import type { AgentMessage, SessionContext } from "./types";
import type { SessionToolPolicy } from "./chat-only";
import type { QueuedMessages } from "./agent-events";
import { MAX_HOT_SESSIONS, MAX_HOT_SESSION_BYTES, MAX_HOT_TOTAL_BYTES } from "./session-hot-contract";

export interface SessionViewSnapshot {
	sessionId: string;
	/** Opaque server revision, or null for an ordinary context read without a token. */
	revision: string | null;
	/** Only supplied for an actual read from stable disk, never from a live wrapper. */
	diskRevision?: string;
	/** A user-chosen branch or a bounded base page for restoring older history. */
	historyView?: "branch" | "paged";
	/** This view includes messages already displayed beyond its last persisted entry. */
	liveTailPhase?: "waiting_model" | "running_command" | null;
	hasBranches?: boolean;
	hasConversation?: boolean;
	toolNames?: string[];
	chatOnly?: boolean;
	messages: AgentMessage[];
	entryIds: string[];
	earlierPrompt?: SessionContext["earlierPrompt"];
	leafId: string | null;
	/** Oldest entry id currently loaded — the pagination cursor. */
	oldestEntryId: string | null;
	hasMore: boolean;
	/** Turns before `oldestEntryId` (the server's `turnsBefore`). */
	turnsBefore: number;
	/** Summary-format branch tree (no bodies) when the server sent one. */
	summaryTree?: unknown;
	thinkingLevel: string;
	model: { provider: string; modelId: string } | null;
	stats?: unknown;
	totalActiveMs?: number;
	/** Ids of history pages the user already paged in beyond the first window. */
	loadedEntryIds: string[];
	savedAt: number;
}

const MAX_SESSIONS = MAX_HOT_SESSIONS;
const MAX_TOTAL_BYTES = MAX_HOT_TOTAL_BYTES;
let invalidationEpoch = 0;
const sessionQueues = new Map<string, QueuedMessages>();

export function getSessionQueue(sessionId: string): QueuedMessages | undefined {
	return sessionQueues.get(sessionId);
}

export function saveSessionQueue(sessionId: string, queue: QueuedMessages): void {
	sessionQueues.delete(sessionId);
	if (!queue.steering.length && !queue.followUp.length) return;
	if (new TextEncoder().encode(JSON.stringify(queue)).byteLength > MAX_HOT_SESSION_BYTES) return;
	sessionQueues.set(sessionId, queue);
	const oldest = sessionQueues.keys().next().value;
	if (sessionQueues.size > MAX_SESSIONS && oldest !== undefined) sessionQueues.delete(oldest);
}

/** Capture before an asynchronous write, then recheck after it completes. */
export function sessionViewCacheEpoch(): number { return invalidationEpoch; }

type CacheEntry = { view: SessionViewSnapshot; latest?: SessionViewSnapshot };

declare global {
	var __piSessionViewCache: Map<string, CacheEntry> | undefined;
}

function cache(): Map<string, CacheEntry> {
	if (!globalThis.__piSessionViewCache) globalThis.__piSessionViewCache = new Map();
	return globalThis.__piSessionViewCache;
}

// A snapshot's size, measured once when it is stored: its messages are never
// mutated in place. Summing stored sizes replaced a JSON.stringify of every
// cached session (up to 32 MB) on each store, which ran at every run's end,
// compaction and session switch.
const snapshotSizes = new WeakMap<SessionViewSnapshot, number>();

function snapshotBytes(snapshot: SessionViewSnapshot): number {
	const known = snapshotSizes.get(snapshot);
	if (known !== undefined) return known;
	let bytes: number;
	try {
		bytes = new TextEncoder().encode(JSON.stringify(snapshot)).byteLength;
	} catch {
		// Circular or non-serializable payload — treat as oversize.
		bytes = Number.MAX_SAFE_INTEGER;
	}
	snapshotSizes.set(snapshot, bytes);
	return bytes;
}

function entryBytes({ view, latest }: CacheEntry): number {
	return snapshotBytes(view) + (latest ? snapshotBytes(latest) : 0);
}

// Only track ids with outstanding writes. A miss followed by insert and
// eviction must not look like an unchanged miss when its old read completes.
const pendingWrites = new Map<string, { writers: number }>();

export function watchSessionViewWrites(sessionId: string) {
	const version = pendingWrites.get(sessionId) ?? { writers: 0 };
	pendingWrites.set(sessionId, version);
	version.writers++;
	const current = () => pendingWrites.get(sessionId) === version;
	return {
		current,
		release() {
			if (--version.writers === 0 && current()) pendingWrites.delete(sessionId);
		},
	};
}

function evictToFit(): void {
	const store = cache();
	while (store.size > MAX_SESSIONS) {
		const oldestKey = store.keys().next().value;
		if (oldestKey === undefined) break;
		pendingWrites.delete(oldestKey);
		store.delete(oldestKey);
	}
	let total = 0;
	for (const entry of store.values()) total += entryBytes(entry);
	while (total > MAX_TOTAL_BYTES && store.size > 0) {
		const oldestKey = store.keys().next().value;
		if (oldestKey === undefined) break;
		const removed = store.get(oldestKey);
		pendingWrites.delete(oldestKey);
		store.delete(oldestKey);
		if (removed) total -= entryBytes(removed);
	}
}

export function getSessionViewSnapshot(sessionId: string, touch = true): SessionViewSnapshot | null {
	const entry = cache().get(sessionId);
	if (!entry) return null;
	if (touch) {
		cache().delete(sessionId);
		cache().set(sessionId, entry);
	}
	return entry.view;
}

/** The cached view without counting as a foreground use. */
export function peekSessionViewSnapshot(sessionId: string): SessionViewSnapshot | null {
	return getSessionViewSnapshot(sessionId, false);
}

/** The default page, never an explicitly selected branch. */
export function getSessionLatestSnapshot(sessionId: string): SessionViewSnapshot | null {
	const entry = cache().get(sessionId);
	if (!entry) return null;
	return entry.latest ?? (entry.view.historyView === "branch" ? null : entry.view);
}

type SnapshotInput = Omit<SessionViewSnapshot, "savedAt">;

function storeEntry(sessionId: string, entry: CacheEntry): boolean {
	if (entryBytes(entry) > MAX_HOT_SESSION_BYTES) return false;
	const store = cache();
	pendingWrites.delete(sessionId);
	store.delete(sessionId);
	store.set(sessionId, entry);
	evictToFit();
	return store.has(sessionId);
}

/** Store a foreground view; an optional latest page must not displace it. */
export function setSessionViewSnapshot(snapshot: SnapshotInput): boolean {
	if (!snapshot.sessionId || (!snapshot.revision && !(snapshot.revision === null && !snapshot.diskRevision))) return false;
	const view: SessionViewSnapshot = { ...snapshot, savedAt: Date.now() };
	const prior = cache().get(snapshot.sessionId);
	// Marking the existing default page as paged needs no second copy. A
	// separately refreshed page survives subsequent metadata/anchor updates.
	const latest = snapshot.historyView && (prior?.latest
		?? (prior?.view.diskRevision && !prior.view.historyView && snapshot.historyView === "branch" ? prior.view : undefined));
	if (latest && storeEntry(view.sessionId, { view, latest })) return true;
	return storeEntry(view.sessionId, { view });
}

function latestBudget(view?: SessionViewSnapshot): number {
	return MAX_HOT_SESSION_BYTES - (view && (view.historyView || view.liveTailPhase !== undefined) ? snapshotBytes(view) : 0);
}

export function sessionLatestSnapshotBudget(sessionId: string): number {
	return latestBudget(cache().get(sessionId)?.view);
}

/** Refresh the bounded default page without changing a reader's branch or anchor. */
export function setSessionLatestSnapshot(snapshot: SnapshotInput): "stored" | "refused" | "pressure" {
	if (!snapshot.sessionId || !snapshot.diskRevision || snapshot.revision !== snapshot.diskRevision || snapshot.historyView) return "refused";
	const latest: SessionViewSnapshot = { ...snapshot, savedAt: Date.now() };
	const view = cache().get(snapshot.sessionId)?.view;
	const budget = latestBudget(view);
	const bytes = snapshotBytes(latest);
	// Only trim an independently admissible latest page. A failed refresh
	// must leave both the pinned view and any prior latest untouched.
	if (bytes > MAX_HOT_SESSION_BYTES) return "refused";
	if (!view || (!view.historyView && view.liveTailPhase === undefined)) return storeEntry(snapshot.sessionId, { view: latest }) ? "stored" : "refused";
	const fitted = bytes <= budget ? latest : fitLatestSuffix(latest, budget);
	return fitted && storeEntry(snapshot.sessionId, { view, latest: fitted }) ? "stored" : "pressure";
}

function fitLatestSuffix(latest: SessionViewSnapshot, budget: number): SessionViewSnapshot | null {
	const { messages, entryIds } = latest;
	if (messages.length !== entryIds.length || entryIds.some((id) => !id)) return null;
	const count = (page: AgentMessage[]) => getTurnAnchors(page).filter(Boolean).length;
	// Preserve the server's branch-wide turn count, including any leading
	// extension anchor that was already counted in turnsBefore.
	const totalTurns = count(messages);
	const encoder = new TextEncoder();
	const jsonBytes = (value: unknown) => encoder.encode(JSON.stringify(value)).byteLength;
	let payload = 0;
	let hasDisplayableMessage = false;
	let best: SessionViewSnapshot | null = null;
	for (let i = messages.length - 1; i > 0; i--) {
		// The three arrays grow monotonically. Account for UTF-8 bodies,
		// both copies of the ID, and the commas inside each array.
		payload += jsonBytes(messages[i]) + 2 * jsonBytes(entryIds[i]) + (i === messages.length - 1 ? 0 : 3);
		if (payload >= budget) break;
		hasDisplayableMessage ||= !isHiddenCustomMessage(messages[i]);
		if (!hasDisplayableMessage) continue;
		const suffix = messages.slice(i);
		const metadata = { ...latest, messages: [], entryIds: [], loadedEntryIds: [],
			oldestEntryId: entryIds[i], hasMore: true, turnsBefore: latest.turnsBefore + totalTurns - count(suffix) };
		if (payload + jsonBytes(metadata) <= budget) {
			const ids = entryIds.slice(i);
			best = { ...metadata, messages: suffix, entryIds: ids, loadedEntryIds: ids };
		}
	}
	return best;
}

/** A reader returning to the tail no longer needs the saved anchor page. */
export function setSessionScrollHistoryView(sessionId: string, paged: boolean): void {
	const entry = cache().get(sessionId);
	if (!entry || entry.view.historyView === "branch" || paged === (entry.view.historyView === "paged")) return;
	if (!paged && entry.latest && entry.view.liveTailPhase === undefined) {
		storeEntry(sessionId, { view: entry.latest });
	} else {
		setSessionViewSnapshot({ ...entry.view, historyView: paged ? "paged" : undefined });
	}
}

/** A pin applies to both cached views, without replacing the reader's history. */
export function updateSessionViewToolPolicy(sessionId: string, policy: SessionToolPolicy): void {
	const entry = cache().get(sessionId);
	if (!entry) return;
	storeEntry(sessionId, {
		view: { ...entry.view, ...policy },
		latest: entry.latest && { ...entry.latest, ...policy },
	});
}

export function deleteSessionViewSnapshot(sessionId: string): void {
	invalidationEpoch++;
	pendingWrites.delete(sessionId);
	cache().delete(sessionId);
	sessionQueues.delete(sessionId);
}

export function clearSessionViewCache(): void {
	invalidationEpoch++;
	pendingWrites.clear();
	cache().clear();
	sessionQueues.clear();
}

/** True when a cached window still covers every entry the UI has loaded. */
export function snapshotCoversLoadedEntries(
	snapshot: SessionViewSnapshot,
	loadedEntryIds: string[],
): boolean {
	if (loadedEntryIds.length === 0) return true;
	const known = new Set([...snapshot.entryIds, ...snapshot.loadedEntryIds]);
	return loadedEntryIds.every((id) => known.has(id));
}

/** Test seam: drop all module state. */
export function resetSessionViewCacheForTests(): void {
	pendingWrites.clear();
	sessionQueues.clear();
	globalThis.__piSessionViewCache = undefined;
}
