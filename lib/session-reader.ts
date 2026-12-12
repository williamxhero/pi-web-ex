import {
  CURRENT_SESSION_VERSION,
  SessionManager,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { closeSync, type Dirent, fstatSync, openSync, readSync, statSync } from "fs";
import { open, readdir } from "fs/promises";
import { isAbsolute, join, normalize as normalizePath, relative, resolve as resolvePath, sep } from "path";
import type { AgentMessage, SessionEntry, SessionHeader, SessionInfo, SessionContext, SourceImageContent } from "./types";
import { normalizeToolCalls } from "./normalize";
import { withoutMessageSignatures } from "./message-signatures";
import { getThinkingPreview, getTurnAnchors, type TurnAnchorMessage } from "./message-display";
import { sliceText } from "./text-cut";
import { projectIdentityKey } from "./project-identity";
import { sessionPathKey } from "./session-path";
import { skillExpansionToCommand } from "./slash-display";
import { sessionReferencesAsMentions } from "./session-reference-block";
import { MAX_TOOL_RESULT_IMAGE_BYTES, TOOL_RESULT_IMAGE_MIMES } from "./tool-result-images";
import { resolveProject, type ProjectInfo } from "./worktree";
import { isSubagentCleanupWarning, isSubagentLifecycleEntry, readSubagentRun, subagentResultSummary, SUBAGENT_META_TYPE } from "./subagents";
import { PROJECT_COMMAND_CLEANUP_UNCONFIRMED, PROJECT_COMMAND_OUTCOME } from "./project-command-evidence";
import { readSideRelation } from "./side-session";
import { checkSessionMembership, listSessionsIncremental, scanSessionFileInfo, type ScannedSessionInfo } from "./session-list-scanner";
import { SESSION_ID_PATTERN } from "./session-ui-state-shared";
import { isRecord } from "./is-record";
import { sessionDiskRevision } from "./session-disk-revision";
import { isSessionResultPrefix, projectSessionResult, SESSION_CUSTOM_PREFIX_BYTES } from "./session-result-projection";

export { getAgentDir };

const SESSION_HEADER_MAX_BYTES = 64 * 1024;
const SESSION_RELATION_MAX_BYTES = 256 * 1024;
const SESSION_RELATION_MAX_LINES = 2;
const SESSION_RESULT_MAX_BYTES = 256 * 1024;
// Bounded probe for the newest entry id; never reads a whole session file.
const SESSION_TAIL_PROBE_MAX_BYTES = 64 * 1024;

function readBoundedLines(filePath: string, maxBytes: number, maxLines: number): string[] {
  const fd = openSync(filePath, "r");
  try {
    const chunks: Buffer[] = [];
    let position = 0;
    let newlineCount = 0;
    let reachedEof = false;

    while (position < maxBytes && newlineCount < maxLines) {
      const buffer = Buffer.allocUnsafe(Math.min(4096, maxBytes - position));
      const bytesRead = readSync(fd, buffer, 0, buffer.length, position);
      if (bytesRead === 0) {
        reachedEof = true;
        break;
      }
      position += bytesRead;
      const data = buffer.subarray(0, bytesRead);
      let end = data.length;
      for (let index = 0; index < data.length; index += 1) {
        if (data[index] !== 0x0a) continue;
        newlineCount += 1;
        if (newlineCount === maxLines) {
          end = index + 1;
          break;
        }
      }
      chunks.push(data.subarray(0, end));
    }

    const source = Buffer.concat(chunks).toString("utf8");
    const lines = source.split("\n");
    if (!reachedEof && !source.endsWith("\n")) lines.pop();
    if (lines.at(-1) === "") lines.pop();
    return lines.map((line) => line.endsWith("\r") ? line.slice(0, -1) : line);
  } finally {
    closeSync(fd);
  }
}

function readBoundedTailLines(filePath: string, maxBytes: number, from = 0): { lines: string[]; complete: boolean } {
  const fd = openSync(filePath, "r");
  try {
    const fileSize = fstatSync(fd).size;
    const start = Math.max(from, fileSize - maxBytes);
    const buffer = Buffer.allocUnsafe(fileSize - start);
    const bytesRead = readSync(fd, buffer, 0, buffer.length, start);
    if (bytesRead === 0) return { lines: [], complete: start === from };

    const lines = buffer.subarray(0, bytesRead).toString("utf8").split("\n");
    if (start > 0) {
      const previousByte = Buffer.allocUnsafe(1);
      readSync(fd, previousByte, 0, 1, start - 1);
      if (previousByte[0] !== 0x0a) lines.shift();
    }
    if (lines.at(-1) === "") lines.pop();
    return { lines: lines.map((line) => line.endsWith("\r") ? line.slice(0, -1) : line), complete: start === from };
  } finally {
    closeSync(fd);
  }
}

function parseSessionEntries(lines: readonly string[]): SessionEntry[] {
  return lines.flatMap((line) => {
    try {
      const entry: unknown = JSON.parse(line);
      return isRecord(entry) ? [entry as unknown as SessionEntry] : [];
    } catch {
      return [];
    }
  });
}

/**
 * Entry id carried by one serialized JSONL line, or undefined when the line is
 * the session header, malformed, or a torn trailing write mid-append.
 *
 * The header carries the session id rather than an entry id, and the SDK's entry
 * index excludes it — treating it as an entry would evict a fresh wrapper.
 */
function readEntryId(line: string): string | undefined {
  try {
    const entry = JSON.parse(line) as { type?: unknown; id?: unknown };
    if (entry.type === "session") return undefined;
    return typeof entry.id === "string" && entry.id ? entry.id : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Newest entry id recorded on disk, read from a bounded tail so large sessions
 * stay cheap. Undefined when the file is absent (a wrapper that has not flushed
 * its first message yet) or unreadable.
 *
 * Used only on ?force=1 session reads (mount / page refresh). An id the
 * in-memory wrapper never saw means another pi process appended to the file.
 */
export function readLatestSessionEntryId(filePath: string | undefined): string | undefined {
  if (!filePath) return undefined;
  let lines: string[];
  try {
    ({ lines } = readBoundedTailLines(filePath, SESSION_TAIL_PROBE_MAX_BYTES));
  } catch {
    return undefined;
  }
  // Walk backwards so a torn trailing line falls back to the previous entry.
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const entryId = readEntryId(lines[index]);
    if (entryId) return entryId;
  }
  return undefined;
}

function probeSessionRelation(filePath: string, appendFrom?: number, knownCleanup = false): { prefixEntries: SessionEntry[]; tail: SessionEntry[]; historyPending: boolean } {
  const prefixEntries = parseSessionEntries(
    readBoundedLines(filePath, SESSION_RELATION_MAX_BYTES, SESSION_RELATION_MAX_LINES).slice(1),
  );
  if (!prefixEntries.some((entry) => entry.type === "custom" && entry.customType === SUBAGENT_META_TYPE)) {
    return { prefixEntries, tail: [], historyPending: false };
  }

  const { lines, complete } = readBoundedTailLines(filePath, SESSION_RESULT_MAX_BYTES, appendFrom);
  const tail = parseSessionEntries(lines);
  // A recent lifecycle does not supersede older cleanup warnings. A partial
  // tail can settle the relation only when it proves both facts.
  const historyPending = !complete && !(tail.some(isSubagentLifecycleEntry) && (knownCleanup || tail.some(isSubagentCleanupWarning)));
  return { prefixEntries, tail, historyPending };
}

function foldSessionRelation(previous: SessionEntry[] = []) {
  // Keep the latest lifecycle, the latest valid outcome per key since then, and any
  // durable cleanup warning. A resumed run supersedes the previous run's outcomes.
  let lifecycle: SessionEntry | undefined;
  let cleanup: SessionEntry | undefined;
  const outcomes = new Map<string, SessionEntry>();
  for (const entry of previous) add(entry);
  return {
    add,
    entries: () => [...(cleanup ? [cleanup] : []), ...(lifecycle ? [lifecycle] : []), ...outcomes.values()],
  };

  function add(entry: SessionEntry) {
    if (entry.type !== "custom") return;
    if (isSubagentLifecycleEntry(entry)) {
      // The bounded tail may have parsed a whole report. Keep only the same
      // presence marker as the streaming scan before retaining this lifecycle.
      lifecycle = isRecord(entry.data) && typeof entry.data.result === "string"
        ? { ...entry, data: { ...entry.data, result: entry.data.result.trim() ? "x" : "" } }
        : entry;
      outcomes.clear();
      if (isSubagentCleanupWarning(entry)) {
        cleanup = { ...entry, customType: PROJECT_COMMAND_CLEANUP_UNCONFIRMED, data: undefined };
      }
    } else if (entry.customType === PROJECT_COMMAND_CLEANUP_UNCONFIRMED) {
      cleanup = entry;
    } else if (entry.customType === PROJECT_COMMAND_OUTCOME && isRecord(entry.data)) {
      const { key, failed } = entry.data;
      if (typeof key === "string" && typeof failed === "boolean") outcomes.set(key, entry);
    }
  }
}

async function scanSessionRelationHistory(filePath: string, size: number, start: number, previous?: SessionEntry[]): Promise<SessionEntry[]> {
  const history = foldSessionRelation(previous);
  const foldLine = (line: string) => {
    for (const entry of parseSessionEntries([line])) history.add(entry);
  };
  await scanSessionLines(filePath, (line) => foldLine(line.toString("utf8")), {
    classify(prefix) {
      if (isSessionResultPrefix(prefix)) return "project";
      return /^\s*\{\s*"type"\s*:\s*"custom"\s*,\s*"customType"\s*:\s*"pi-web:(?:subagent-status|project-command-)/.test(prefix.toString("utf8"))
        ? "keep" : "skip";
    },
    project() {
      const result = projectSessionResult();
      return {
        push: result.push,
        finish: () => foldLine(result.finish()),
      };
    },
  }, { start, end: size });
  return history.entries();
}

export async function attachSessionProjectInfo(sessions: SessionInfo[]): Promise<SessionInfo[]> {
  const uniqueCwds = [...new Set(sessions.map((s) => s.cwd).filter(Boolean))];
  const projectByCwd = new Map<string, ProjectInfo>();
  await Promise.all(uniqueCwds.map(async (cwd) => {
    projectByCwd.set(cwd, await resolveProject(cwd));
  }));

  return sessions.map((session) => {
    const project = session.cwd ? projectByCwd.get(session.cwd) : undefined;
    const projectRoot = project?.projectRoot ?? session.cwd;
    return {
      ...session,
      projectRoot,
      projectKey: projectIdentityKey(projectRoot),
      ...(project?.branch ? { branch: project.branch } : {}),
      ...(project?.isWorktree ? { isWorktree: true } : {}),
    };
  });
}

export function mergeSessionLists(
  persistedSessions: SessionInfo[],
  supplementalSessions: SessionInfo[],
): SessionInfo[] {
  const byId = new Map(supplementalSessions.map((session) => [session.id, session]));
  // A disk scan is authoritative once the JSONL exists. In particular, this
  // replaces a transient registry snapshot without briefly rendering two rows.
  for (const session of persistedSessions) byId.set(session.id, session);
  return [...byId.values()].sort((a, b) => b.modified.localeCompare(a.modified));
}

type ScannedSubagent = Extract<SessionInfo["relation"], { kind: "subagent" }>;
type ScannedSide = NonNullable<ReturnType<typeof readSideRelation>>;
type ScannedRelations = { subagent: ScannedSubagent | null; side: ScannedSide | null };

/**
 * A subagent's run or a side chat's parent, read from its file, per scanned
 * row. The scanner hands back the same row object while the file's size and
 * mtime stay the same and a new one once they change, so the row is the cache
 * key: every list rebuild re-read ~140 subagent files synchronously (~36 ms of
 * blocked event loop) though only the session that just ran had changed.
 */
const scannedRelations = new WeakMap<ScannedSessionInfo, ScannedRelations>();
type RelationRevision = { size: number; token: string | null; identity: string; head: Buffer; tail: Buffer };
type RecoveredRelation = { revision: RelationRevision; history: SessionEntry[]; relation: ScannedRelations };
const recoveredRelations = new Map<string, RecoveredRelation>();
const pendingRelations = new Map<string, Promise<ScannedRelations & { historyPending?: true }>>();
const RELATION_CACHE_LIMIT = 256;
const RELATION_CACHE_ENTRY_BYTES = 64 * 1024;
const RELATION_APPEND_SAMPLE_BYTES = 512;

/** Sample both ends of the previously recovered prefix, as the list index does. */
function probeRelationRevision(path: string, previous?: RelationRevision) {
  const fd = openSync(path, "r");
  try {
    const stats = fstatSync(fd, { bigint: true });
    const size = Number(stats.size);
    const identity = `${stats.dev}:${stats.ino}:${stats.birthtimeNs}`;
    const token = sessionDiskRevision(stats);
    const head = sample(0, Math.min(size, RELATION_APPEND_SAMPLE_BYTES));
    const tail = sampleEnd(size);
    const append = previous && stats.ino !== BigInt(0) && size > previous.size && identity === previous.identity &&
      previous.tail.at(-1) === 0x0a && head.subarray(0, previous.head.length).equals(previous.head) &&
      sampleEnd(previous.size).equals(previous.tail);
    return { revision: { size, token, identity, head, tail }, append };

    function sample(position: number, length: number) {
      const bytes = Buffer.allocUnsafe(length);
      return bytes.subarray(0, readSync(fd, bytes, 0, length, position));
    }
    function sampleEnd(end: number) {
      const length = Math.min(end, RELATION_APPEND_SAMPLE_BYTES);
      return sample(end - length, length);
    }
  } finally {
    closeSync(fd);
  }
}

function rememberRecoveredRelation(path: string, recovered: RecoveredRelation) {
  recoveredRelations.delete(path);
  // In addition to the path limit, bound the projected lifecycle and outcomes
  // retained for each path. The row cache can still serve this exact revision.
  if (Buffer.byteLength(JSON.stringify(recovered.history)) > RELATION_CACHE_ENTRY_BYTES) return;
  recoveredRelations.set(path, recovered);
  if (recoveredRelations.size > RELATION_CACHE_LIMIT) {
    const oldest = recoveredRelations.keys().next().value;
    if (oldest !== undefined) recoveredRelations.delete(oldest);
  }
}

function buildScannedRelations(scanned: ScannedSessionInfo, entries: SessionEntry[]): ScannedRelations {
  const run = readSubagentRun(entries, scanned.id, scanned.path);
  const subagent: ScannedSubagent | null = run ? {
    kind: "subagent", parentSessionId: run.parentSessionId, profile: run.profile, description: run.description,
    status: run.status, ...subagentResultSummary(run),
    ...(run.processCleanupUnconfirmed ? { processCleanupUnconfirmed: true } : {}),
  } : null;
  return { subagent, side: subagent ? null : readSideRelation(entries) };
}

async function resolveScannedSessionRelation(
  scanned: ScannedSessionInfo,
  deferHistory: boolean,
): Promise<ScannedRelations & { historyPending?: true }> {
  const empty = { subagent: null, side: null };
  if (!scanned.parentSessionPath) return empty;

  const cached = scannedRelations.get(scanned);
  if (cached) return cached;

  try {
    const path = scanned.path;
    const key = sessionPathKey(path);
    const recovered = recoveredRelations.get(key);
    const { revision, append } = probeRelationRevision(path, recovered?.revision);
    if (recovered && recovered.revision.token === revision.token) {
      recoveredRelations.delete(key);
      recoveredRelations.set(key, recovered);
      scannedRelations.set(scanned, recovered.relation);
      return recovered.relation;
    }
    const pendingKey = `${key}\0${revision.token}`;
    const inFlight = pendingRelations.get(pendingKey);
    if (inFlight && !deferHistory) return await reuse(inFlight);

    const previous = append ? recovered : undefined;
    const { prefixEntries, tail, historyPending } = probeSessionRelation(
      path, previous?.revision.size, previous?.relation.subagent?.processCleanupUnconfirmed,
    );
    const fallback = () => ({ ...buildScannedRelations(scanned, [...prefixEntries, ...tail]), historyPending: true as const });

    function settle(history: SessionEntry[]) {
      const relation = buildScannedRelations(scanned, [...prefixEntries, ...history]);
      // Only publish results for a stable snapshot. A competing revision must
      // never inherit an offset or cleanup warning from a rewritten file.
      if (sessionDiskRevision(statSync(path, { bigint: true })) !== revision.token) return fallback();
      if (relation.subagent) rememberRecoveredRelation(key, { revision, history, relation });
      return relation;
    }

    if (!historyPending) {
      const history = foldSessionRelation(previous?.history);
      for (const entry of tail) history.add(entry);
      return await reuse(settle(history.entries()));
    }
    if (deferHistory) return fallback();

    const pending = scanSessionRelationHistory(path, revision.size, previous?.revision.size ?? 0, previous?.history)
      .then(settle)
      .catch(fallback)
      .finally(() => pendingRelations.delete(pendingKey));
    pendingRelations.set(pendingKey, pending);
    return await reuse(pending);
  } catch {
    return { ...empty, historyPending: true };
  }

  async function reuse(result: (ScannedRelations & { historyPending?: true }) | Promise<ScannedRelations & { historyPending?: true }>) {
    const relation = await result;
    if (!relation.historyPending) scannedRelations.set(scanned, relation);
    return relation;
  }
}

/**
 * The list's first message is for the row title and the subagent filter, never
 * the whole prompt: a pasted document or an expanded skill made one row 300 KB
 * and the list several MB, fetched again by every open tab after each run. A
 * skill expansion goes as the /skill: command its row shows, a quoted session
 * (`#` reference) as `#title` in place of its transcript; any other text is cut
 * to CATALOG_FIRST_MESSAGE_MAX code units, never splitting a surrogate pair.
 */
const CATALOG_FIRST_MESSAGE_MAX = 500;

export function catalogFirstMessage(text: string): string {
  const display = skillExpansionToCommand(text) ?? sessionReferencesAsMentions(text);
  if (display.length <= CATALOG_FIRST_MESSAGE_MAX) return display;
  const last = display.charCodeAt(CATALOG_FIRST_MESSAGE_MAX - 1);
  return display.slice(0, last >= 0xd800 && last <= 0xdbff ? CATALOG_FIRST_MESSAGE_MAX - 1 : CATALOG_FIRST_MESSAGE_MAX);
}

async function mapScannedSession(
  scanned: ScannedSessionInfo,
  pathToId: Map<string, string>,
  deferHistory: boolean,
): Promise<SessionInfo> {
  cacheSessionPath(scanned.id, scanned.path);
  const originSessionId = scanned.parentSessionPath
    ? pathToId.get(sessionPathKey(scanned.parentSessionPath))
    : undefined;
  const { subagent, side, historyPending } = await resolveScannedSessionRelation(scanned, deferHistory);
  const detailsPending = scanned.detailsPending === true;
  const hydrate = detailsPending || historyPending;
  return {
    path: scanned.path,
    id: scanned.id,
    cwd: scanned.cwd,
    name: scanned.name,
    created: scanned.created.toISOString(),
    modified: scanned.modified.toISOString(),
    messageCount: scanned.messageCount,
    // A pending row has no first message yet; the placeholder would read as a
    // real "(no messages)" session until the details arrive.
    firstMessage: detailsPending && !scanned.firstMessage
      ? ""
      : catalogFirstMessage(scanned.firstMessage || "(no messages)"),
    parentSessionId: originSessionId,
    ...(subagent
      ? { relation: subagent }
      : side
        ? { relation: { kind: "side" as const, ...side } }
        : scanned.parentSessionPath
          ? { relation: { kind: "fork" as const, ...(originSessionId ? { originSessionId } : {}) } }
          : {}),
    transient: false,
    ...(hydrate ? { detailsPending: true } : {}),
  };
}

async function buildSessionList(scanned: ScannedSessionInfo[], deferHistory = false): Promise<SessionInfo[]> {
  const pathToId = new Map<string, string>();
  for (const session of scanned) pathToId.set(sessionPathKey(session.path), session.id);
  const sessions: SessionInfo[] = [];
  const relationBatchSize = 8;
  for (let offset = 0; offset < scanned.length; offset += relationBatchSize) {
    const batch = scanned.slice(offset, offset + relationBatchSize);
    sessions.push(...await Promise.all(batch.map((row) => mapScannedSession(row, pathToId, deferHistory))));
  }
  return attachSessionProjectInfo(sessions);
}

/**
 * One session's catalogue row, read the way listAllSessions() reads it
 * (project info, `modified` as the last message time), so the row a caller
 * shows at once is not moved by the next list refresh. Only the file itself
 * is scanned: a fork's `originSessionId` is the caller's to add.
 */
export async function readSessionInfo(filePath: string): Promise<SessionInfo | null> {
  const scanned = await scanSessionFileInfo(filePath);
  return scanned ? (await buildSessionList([scanned]))[0] ?? null : null;
}

async function loadAllSessions(): Promise<SessionInfo[]> {
  return buildSessionList(await listSessionsIncremental());
}

/**
 * Return a cheap catalogue for the first paint. Changed files contribute only
 * header/stat metadata and bounded relations. A normal listAllSessions()
 * call hydrates exact transcript details and any pending relation history.
 */
export async function listSessionSummaries(): Promise<SessionInfo[]> {
  return buildSessionList(await listSessionsIncremental({ deferDetails: true }), true);
}

export async function listAllSessions(options: { force?: boolean; allowStale?: boolean } = {}): Promise<SessionInfo[]> {
  if (options.force) invalidateSessionListCache();
  const generation = globalThis.__piSessionListGeneration ?? 0;

  // Return cached result if still fresh (avoids re-scanning session files
  // and re-spawning git processes on every page load).
  const cache = globalThis.__piSessionListCache;
  if (cache && cache.generation === generation && Date.now() - cache.ts < SESSION_LIST_CACHE_TTL_MS) {
    return cache.data;
  }

  // Callers that only need session metadata — mapping search hits onto sidebar
  // rows, for example — can take the previous scan and let the rebuild happen in
  // the background. A rebuild costs hundreds of milliseconds because it re-reads
  // every forked and subagent session, and it is triggered by ordinary agent
  // activity rather than by anything the caller did.
  if (options.allowStale && cache) {
    void listAllSessions().catch(() => undefined);
    return cache.data;
  }

  // Coalescing dedup: concurrent callers share the same in-flight promise
  // only while it belongs to the current cache generation.
  if (globalThis.__piSessionListPromise && globalThis.__piSessionListPromiseGeneration === generation) {
    return globalThis.__piSessionListPromise;
  }

  const loadPromise = loadAllSessions().then((data) => {
    // If a mutation invalidated this scan, make this caller join (or start) a
    // scan for the current generation. Returning the stale result here made a
    // refresh race indistinguishable from a successful refresh.
    if ((globalThis.__piSessionListGeneration ?? 0) !== generation) {
      return listAllSessions();
    }
    // A transient relation read failure can return a provisional row. Let the
    // next full list retry without waiting for the list TTL.
    if (!data.some((row) => row.detailsPending)) globalThis.__piSessionListCache = { data, ts: Date.now(), generation };
    return data;
  });
  const trackedPromise = loadPromise.finally(() => {
    if (globalThis.__piSessionListPromise === trackedPromise) {
      globalThis.__piSessionListPromise = undefined;
      globalThis.__piSessionListPromiseGeneration = undefined;
    }
  });

  globalThis.__piSessionListPromise = trackedPromise;
  globalThis.__piSessionListPromiseGeneration = generation;
  return trackedPromise;
}

// ============================================================================
// Session path caches, stored in globalThis for hot-reload safety.
// ============================================================================
declare global {
  var __piSessionPathCache: Map<string, string> | undefined;
  var __piPathToSessionIdCache: Map<string, string> | undefined;
  var __piSessionListPromise: Promise<SessionInfo[]> | undefined;
  var __piSessionListPromiseGeneration: number | undefined;
  var __piSessionListGeneration: number | undefined;
  var __piSessionListCache: { data: SessionInfo[]; ts: number; generation: number } | undefined;
}

const SESSION_LIST_CACHE_TTL_MS = 30_000;

function defaultSessionsDir(): string {
  return join(getAgentDir(), "sessions");
}

function resolvePathWithinDefaultSessions(
  filePath: string,
  sessionsDir = resolvePath(defaultSessionsDir()),
): string | null {
  const candidatePath = resolvePath(filePath);
  const relativePath = relative(sessionsDir, candidatePath);
  return relativePath !== ""
    && relativePath !== ".."
    && !relativePath.startsWith(`..${sep}`)
    && !isAbsolute(relativePath)
    ? candidatePath
    : null;
}

async function findSessionPathById(sessionId: string): Promise<string | null> {
  // The filename is only a candidate hint; the bounded header check remains
  // authoritative so future layouts and malformed files use the full fallback.
  if (!SESSION_ID_PATTERN.test(sessionId)) return null;

  let projectDirs: Dirent[];
  const sessionsDir = resolvePath(defaultSessionsDir());
  try {
    projectDirs = await readdir(sessionsDir, { withFileTypes: true });
  } catch {
    return null;
  }

  const suffix = `_${sessionId}.jsonl`;
  let match: string | undefined;
  for (const projectDir of projectDirs) {
    if (!projectDir.isDirectory() && !projectDir.isSymbolicLink()) continue;
    const projectPath = resolvePathWithinDefaultSessions(
      join(sessionsDir, projectDir.name),
      sessionsDir,
    );
    if (!projectPath) continue;

    let files: string[];
    try {
      files = await readdir(projectPath);
    } catch {
      continue;
    }

    for (const file of files) {
      if (!file.endsWith(suffix)) continue;
      const candidate = resolvePathWithinDefaultSessions(
        join(projectPath, file),
        sessionsDir,
      );
      if (!candidate) continue;
      try {
        if (readSessionHeader(candidate)?.id !== sessionId) continue;
      } catch {
        continue;
      }
      // Do not choose between duplicate candidates; retain the existing
      // catalogue fallback for its current resolution semantics.
      if (match && match !== candidate) return null;
      match = candidate;
    }
  }

  return match ?? null;
}

function findSessionIdByPath(filePath: string): string | undefined {
  if (!filePath.endsWith(".jsonl")) return undefined;
  const candidate = resolvePathWithinDefaultSessions(filePath);
  if (!candidate) return undefined;
  try {
    const sessionId = readSessionHeader(candidate)?.id;
    if (!sessionId) return undefined;
    cacheSessionPath(sessionId, candidate);
    return sessionId;
  } catch {
    return undefined;
  }
}

export function invalidateSessionListCache(): void {
  globalThis.__piSessionListGeneration = (globalThis.__piSessionListGeneration ?? 0) + 1;
  // The previous scan is kept, not discarded: it is no longer fresh, but it is
  // still a complete catalogue apart from sessions created moments ago. Callers
  // that pass `allowStale` read it instead of paying for a rebuild.
}

export function getSessionListVersion(): number {
  // Session files another process (the pi CLI) creates or deletes bump no
  // version. Every poll of the version may start a filename check instead.
  void checkSessionMembership(defaultSessionsDir(), invalidateSessionListCache);
  return globalThis.__piSessionListGeneration ?? 0;
}

function getPathCache(): Map<string, string> {
  if (!globalThis.__piSessionPathCache) globalThis.__piSessionPathCache = new Map();
  return globalThis.__piSessionPathCache;
}

function getPathToIdCache(): Map<string, string> {
  if (!globalThis.__piPathToSessionIdCache) globalThis.__piPathToSessionIdCache = new Map();
  return globalThis.__piPathToSessionIdCache;
}

// ---------------------------------------------------------------------------
// Read-only SessionManager cache.
//
// Opening a large session (SessionManager.open -> full JSONL parse + index
// build) costs 150ms for a small session and ~1.1s for an 82MB one. Detail/
// context/pagination routes re-open the same file on every request whenever no
// live runtime wrapper exists, so a fingerprint-validated cache turns repeat
// opens into ~1ms map hits.
//
// Budget: a count cap alone is not enough. Parsed entries retain roughly the
// file's own size in heap (measured: an 82MB session holds ~94MB), so twelve
// large sessions would pin ~1.1GB. Entries are therefore also capped by the
// summed on-disk size of the cached files, and a single session larger than
// SM_CACHE_LIMITS.maxFileBytes is served fresh instead of being cached — one
// oversize session must not evict every useful entry.
//
// Safety: cached managers are READ-ONLY views. Any write path must go through
// a live wrapper or SessionManager.open directly — call openSessionManager
// with { mutable: true } (bypasses the cache) for those. The fingerprint
// (file identity, size, mtime and ctime) invalidates on external writes, and
// invalidateSessionManagerCache(filePath) is called on delete/rename.
// ---------------------------------------------------------------------------

interface SmCacheEntry {
  sm: unknown;
  fingerprint: string;
  /** On-disk size, the proxy for this entry's retained heap. */
  bytes: number;
}

declare global {
  var __piSmCache: Map<string, SmCacheEntry> | undefined;
}

/**
 * Cache budget. Exported so tests can shrink it to values they can actually
 * produce on disk; production never reassigns these.
 */
export const SM_CACHE_LIMITS = {
  /** Most sessions held at once. */
  maxEntries: 12,
  /** Summed on-disk size of cached sessions. */
  maxTotalBytes: 256 * 1024 * 1024,
  /** A session larger than this is never cached — it would evict everything else. */
  maxFileBytes: 64 * 1024 * 1024,
};

function getSmCache(): Map<string, SmCacheEntry> {
  if (!globalThis.__piSmCache) globalThis.__piSmCache = new Map();
  return globalThis.__piSmCache;
}

function sessionFileStats(filePath: string): { fingerprint: string; bytes: number } | null {
  try {
    const stats = statSync(filePath, { bigint: true });
    const fingerprint = sessionDiskRevision(stats);
    return fingerprint ? { fingerprint, bytes: Number(stats.size) } : null;
  } catch {
    return null;
  }
}

/** Evict least-recently-used entries until both the count and byte caps hold. */
function evictSmCache(cache: Map<string, SmCacheEntry>): void {
  let total = 0;
  for (const entry of cache.values()) total += entry.bytes;
  while (cache.size > SM_CACHE_LIMITS.maxEntries || total > SM_CACHE_LIMITS.maxTotalBytes) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    total -= cache.get(oldestKey)?.bytes ?? 0;
    cache.delete(oldestKey);
  }
}

export function invalidateSessionManagerCache(filePath?: string): void {
  const cache = getSmCache();
  if (filePath === undefined) {
    cache.clear();
    return;
  }
  cache.delete(sessionPathKey(filePath));
}

/**
 * Open a session file, reusing a cached read-only SessionManager when the
 * on-disk fingerprint is unchanged. Pass { mutable: true } when the caller
 * intends to append/branch/rewrite — that path always opens fresh.
 */
export function openSessionManager(
  filePath: string,
  options: { mutable?: boolean } = {},
): SessionManager {
  if (options.mutable) return SessionManager.open(filePath, undefined);

  const cache = getSmCache();
  const pathKey = sessionPathKey(filePath);
  const stats = sessionFileStats(filePath);
  if (stats === null) {
    cache.delete(pathKey);
    return SessionManager.open(filePath, undefined);
  }

  const cached = cache.get(pathKey);
  if (cached && cached.fingerprint === stats.fingerprint) {
    // LRU touch.
    cache.delete(pathKey);
    cache.set(pathKey, cached);
    return cached.sm as SessionManager;
  }

  const sm = SessionManager.open(filePath, undefined);
  if (stats.bytes > SM_CACHE_LIMITS.maxFileBytes) {
    // Too large to hold: drop any stale entry for this path and serve fresh.
    cache.delete(pathKey);
    return sm;
  }
  cache.set(pathKey, { sm, fingerprint: stats.fingerprint, bytes: stats.bytes });
  evictSmCache(cache);
  return sm;
}

// The metadata poll may use only paths already resolved by ordinary session
// access. A miss must not open a header or fall back to the catalog scanner.
export function knownSessionPath(sessionId: string): string | undefined {
  return getPathCache().get(sessionId);
}

export async function resolveSessionPath(sessionId: string): Promise<string | null> {
  const cached = knownSessionPath(sessionId);
  if (cached) return cached;

  const targetedPath = await findSessionPathById(sessionId);
  if (targetedPath) {
    cacheSessionPath(sessionId, targetedPath);
    return getPathCache().get(sessionId) ?? null;
  }

  // Unknown layouts, malformed candidates, and duplicate IDs retain the
  // existing authoritative catalogue scan instead of negative-caching a miss.
  await listAllSessions();
  return getPathCache().get(sessionId) ?? null;
}

export async function resolveSessionIdByPath(filePath: string): Promise<string | undefined> {
  const pathKey = sessionPathKey(filePath);
  const cached = getPathToIdCache().get(pathKey);
  if (cached) return cached;

  const targetedId = findSessionIdByPath(filePath);
  if (targetedId) return targetedId;

  await listAllSessions();
  return getPathToIdCache().get(pathKey);
}

export function cacheSessionPath(sessionId: string, filePath: string): void {
  const normalizedPath = normalizePath(filePath);
  const pathKey = sessionPathKey(normalizedPath);
  const pathCache = getPathCache();
  const reverseCache = getPathToIdCache();
  const previousPath = pathCache.get(sessionId);
  const previousPathKey = previousPath ? sessionPathKey(previousPath) : undefined;
  const previousSessionId = reverseCache.get(pathKey);
  const previousOwnerPath = previousSessionId ? pathCache.get(previousSessionId) : undefined;
  if (previousPathKey && previousPathKey !== pathKey && reverseCache.get(previousPathKey) === sessionId) {
    reverseCache.delete(previousPathKey);
  }
  if (
    previousSessionId &&
    previousSessionId !== sessionId &&
    previousOwnerPath &&
    sessionPathKey(previousOwnerPath) === pathKey
  ) {
    pathCache.delete(previousSessionId);
  }
  pathCache.set(sessionId, normalizedPath);
  reverseCache.set(pathKey, sessionId);
}

export function invalidateSessionPathCache(sessionId: string): void {
  const pathCache = getPathCache();
  const reverseCache = getPathToIdCache();
  const filePath = pathCache.get(sessionId);
  pathCache.delete(sessionId);
  const pathKey = filePath ? sessionPathKey(filePath) : undefined;
  if (pathKey && reverseCache.get(pathKey) === sessionId) {
    reverseCache.delete(pathKey);
  }
}

export function readSessionHeader(filePath: string): SessionHeader | null {
  const firstLine = readBoundedLines(filePath, SESSION_HEADER_MAX_BYTES, 1)[0]?.trimEnd();
  if (!firstLine) return null;
  try {
    const header = JSON.parse(firstLine) as SessionHeader;
    return header.type === "session" ? header : null;
  } catch {
    return null;
  }
}

export function getSessionEntries(filePath: string): SessionEntry[] {
  const entries = openSessionManager(filePath).getEntries();
  return entries;
}

const SESSION_ENTRY_SCAN_CHUNK_BYTES = 1024 * 1024;

/**
 * One entry of a session file by id, for routes that answer from a single entry (a deferred
 * thinking block or tool-result image).
 *
 * A file the read-only cache can hold goes through it, as every other read does. A larger one
 * is never cached, so opening it again for each lazy image re-parsed the whole file into the heap
 * (#1812); it is scanned line by line instead and only a line that contains the id as a JSON
 * string is parsed. A legacy file (header version below pi's current one) still goes through
 * `SessionManager`, whose migration gives entries their ids and rewrites the file.
 */
export async function readSessionEntry(filePath: string, entryId: string): Promise<SessionEntry | undefined> {
  if (!entryId) return undefined;
  const stats = sessionFileStats(filePath);
  if (stats === null || stats.bytes <= SM_CACHE_LIMITS.maxFileBytes) {
    return openSessionManager(filePath).getEntry(entryId) as SessionEntry | undefined;
  }
  const header = readSessionHeader(filePath);
  if (!header || (header.version ?? 1) < CURRENT_SESSION_VERSION) {
    return openSessionManager(filePath).getEntry(entryId) as SessionEntry | undefined;
  }
  // Other lines can contain this literal too (parentId, targetId, text). The parse decides.
  const needle = Buffer.from(JSON.stringify(entryId));
  return scanSessionLines(filePath, (line) => matchSessionEntryLine(line, needle, entryId));
}

type LineScanMode = "keep" | "skip" | "project";
type LineProjection<T> = { push: (piece: Buffer) => void; finish: () => T | undefined };

async function scanSessionLines<T>(
  filePath: string,
  visit: (line: Buffer) => T | undefined,
  filter?: { classify: (prefix: Buffer) => LineScanMode; project: () => LineProjection<T> },
  range?: { start: number; end: number },
): Promise<T | undefined> {
  // Decide from the prefix before carrying a line across reads.
  const prefixBytes = SESSION_CUSTOM_PREFIX_BYTES;
  const prefix = filter && Buffer.allocUnsafe(prefixBytes);
  let prefixLength = 0;
  let mode: LineScanMode | undefined = filter ? undefined : "keep";
  let projection: LineProjection<T> | undefined;
  const handle = await open(filePath, "r");
  try {
    const chunk = Buffer.allocUnsafe(SESSION_ENTRY_SCAN_CHUNK_BYTES);
    // Copies of the current line's earlier pieces when it spans reads (the next read reuses `chunk`).
    let pending: Buffer[] = [];
    let position = range?.start ?? 0;
    const end = range?.end ?? Infinity;
    while (position < end) {
      const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, end - position), position);
      if (bytesRead === 0) break;
      position += bytesRead;
      const data = chunk.subarray(0, bytesRead);
      for (let start = 0; start < data.length;) {
        const newline = data.indexOf(0x0a, start);
        const piece = data.subarray(start, newline < 0 ? data.length : newline);
        if (prefix && filter && mode === undefined) {
          prefixLength += piece.copy(prefix, prefixLength, 0, Math.min(piece.length, prefixBytes - prefixLength));
          if (prefixLength === prefixBytes || newline >= 0) setMode(filter.classify(prefix.subarray(0, prefixLength)));
        }
        if (projection) projection.push(piece);
        if (newline < 0) {
          if (mode === undefined || mode === "keep") pending.push(Buffer.from(piece));
          break;
        }
        const match = projection ? projection.finish() : mode === "keep"
          ? visit(pending.length ? Buffer.concat([...pending, piece]) : piece)
          : undefined;
        if (match !== undefined) return match;
        pending = [];
        prefixLength = 0;
        mode = filter ? undefined : "keep";
        projection = undefined;
        start = newline + 1;
      }
    }
    if (mode === undefined && prefix && filter && pending.length) setMode(filter.classify(prefix.subarray(0, prefixLength)));
    if (projection) return projection.finish();
    if (mode === "keep" && pending.length) return visit(Buffer.concat(pending));

    function setMode(next: LineScanMode) {
      mode = next;
      if (next === "project" && filter) {
        projection = filter.project();
        for (const piece of pending) projection.push(piece);
      }
      if (next !== "keep") pending = [];
    }
  } finally {
    await handle.close();
  }
}

function matchSessionEntryLine(line: Buffer, needle: Buffer, entryId: string): SessionEntry | undefined {
  if (line.indexOf(needle) === -1) return undefined;
  try {
    // Malformed lines are skipped, as pi's loader skips them.
    const entry: unknown = JSON.parse(line.toString("utf8"));
    return isRecord(entry) && entry.type !== "session" && entry.id === entryId
      ? entry as unknown as SessionEntry
      : undefined;
  } catch {
    return undefined;
  }
}

export function getLatestModelChange(entries: readonly SessionEntry[]): SessionContext["model"] {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.type === "model_change") {
      return { provider: entry.provider, modelId: entry.modelId };
    }
  }
  return null;
}

export function getSessionSettings(entries: readonly SessionEntry[], leafId?: string | null): Pick<SessionContext, "thinkingLevel" | "model"> {
  if (leafId === null) return { thinkingLevel: "off", model: null };
  const branch = sliceActiveBranch(entries, leafId ?? null, entries.length);
  let thinkingLevel: string | undefined;
  let responseModel: SessionContext["model"] | undefined;

  for (let i = branch.length - 1; i >= 0 && (thinkingLevel === undefined || responseModel === undefined); i--) {
    const entry = branch[i];
    if (thinkingLevel === undefined && entry.type === "thinking_level_change") {
      thinkingLevel = entry.thinkingLevel;
    }
    if (responseModel === undefined && entry.type === "message" && entry.message.role === "assistant") {
      const message = entry.message as { provider?: unknown; model?: unknown };
      if (typeof message.provider === "string" && typeof message.model === "string") {
        responseModel = { provider: message.provider, modelId: message.model };
      }
    }
  }

  return {
    thinkingLevel: thinkingLevel ?? "off",
    model: getLatestModelChange(branch) ?? responseModel ?? null,
  };
}

export interface BuildSessionContextOptions {
  deferThinking?: boolean;
  deferToolResultImages?: boolean;
  omitInlineImages?: boolean;
  tail?: number;
  excludeLeaf?: boolean;
  /** Session id used to build lazy URLs for historical tool-result images. */
  sessionId?: string;
}

/**
 * Entries a branch's `context_edit` with a null replacement removes from model
 * context (`SessionManager.buildSessionProjection`). The transcript follows the
 * same rule, so an attempt the model never had is not shown as history; an edit
 * that replaces an entry instead leaves it on screen, since the model did read
 * a variant of it.
 */
function omittedOnBranch(entries: readonly SessionEntry[], leafId?: string | null): ReadonlySet<string> {
  const omitted = new Set<string>();
  if (!entries.some((entry) => entry.type === "context_edit" && entry.replacement === null)) return omitted;
  const byId = new Map<string, SessionEntry>();
  for (const entry of entries) byId.set(entry.id, entry);
  let current = leafId ? byId.get(leafId) : entries[entries.length - 1];
  while (current) {
    if (current.type === "context_edit" && current.replacement === null) omitted.add(current.targetId);
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  return omitted;
}

export function buildSessionContext(
  entries: readonly SessionEntry[],
  leafId?: string | null,
  options: BuildSessionContextOptions = {},
): SessionContext {
  const { tail, excludeLeaf } = options;
  // History pages retain the original branch order, including compacted messages.
  // SDK context filtering can drop a page's messages when firstKeptEntryId is outside it.
  const sliced = leafId === null ? [] : sliceActiveBranch(
    entries, leafId ?? null, tail && tail > 0 ? tail : entries.length, excludeLeaf,
  );
  const hasMore = Boolean(tail && tail > 0 && sliced[0]?.parentId);
  const pageContext = hasMore ? earlierPageContext(entries, sliced) : { turnsBefore: 0 };
  const omitted = omittedOnBranch(entries, leafId);

  // Convert messages and their IDs together to keep fork/navigation targets aligned.
  const messages: AgentMessage[] = [];
  const entryIds: string[] = [];
  for (const entry of sliced) {
    if (omitted.has(entry.id)) continue;
    const message = entryToUiMessage(entry, options);
    const m = options.omitInlineImages && message ? omitInlineImages(message) : message;
    if (m) {
      messages.push(m);
      entryIds.push(entry.id);
    }
  }

  return {
    messages,
    entryIds,
    oldestEntryId: sliced[0]?.id ?? null,
    hasMore,
    ...pageContext,
    ...getSessionSettings(entries, leafId),
  };
}

/**
 * The fields of entryToUiMessage()'s result that getTurnAnchors() reads,
 * without converting the entry's body.
 */
function turnAnchorShape(entry: SessionEntry): TurnAnchorMessage | null {
  switch (entry.type) {
    case "message":
      return entry.message.role === "system" ? null : entry.message as AgentMessage;
    case "compaction":
      return { role: "custom", customType: "compaction", display: true };
    case "branch_summary":
      return entry.summary ? { role: "user" } : null;
    case "custom_message":
      return { role: "custom", customType: entry.customType, display: entry.display };
    default:
      return null;
  }
}

/**
 * Turns on the branch above a page (`page[0]` is its oldest entry): the anchors
 * the chat would group by (#791), from getTurnAnchors() over the branch down to
 * the page's end. The minimap numbers loaded turns from it, so a turn keeps its
 * number as older pages load. An anchor at the page's start that only the reply
 * above it makes one (an extension's message that opened a run) counts too:
 * the chat has no reply above its first message, so it shows that turn as the
 * page's leading segment, like a turn whose anchor is on the page above.
 */
function earlierPageContext(entries: readonly SessionEntry[], page: readonly SessionEntry[]): Pick<SessionContext, "turnsBefore" | "earlierPrompt"> {
  const byId = new Map<string, SessionEntry>();
  for (const e of entries) byId.set(e.id, e);
  const above: TurnAnchorMessage[] = [];
  let nearestUser: Extract<SessionEntry, { type: "message" }> | undefined;
  let current = page[0]?.parentId ? byId.get(page[0].parentId) : undefined;
  while (current) {
    const shape = turnAnchorShape(current);
    if (shape) above.push(shape);
    if (!nearestUser && current.type === "message" && current.message.role === "user") nearestUser = current;
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  above.reverse();
  const shown = page.map(turnAnchorShape).filter((shape): shape is TurnAnchorMessage => shape !== null);
  const onBranch = getTurnAnchors([...above, ...shown]);
  const onPage = getTurnAnchors(shown);
  let turns = 0;
  for (let idx = 0; idx < onBranch.length; idx++) {
    if (onBranch[idx] && (idx < above.length || !onPage[idx - above.length])) turns++;
  }
  // Only the actual anchor of this turn qualifies. Summaries can look like
  // users in the display projection; extension messages can start runs too.
  const anchor = onBranch.lastIndexOf(true);
  if (shown.length && anchor >= 0 && anchor < above.length && nearestUser?.message.role === "user"
    && above[anchor] === nearestUser.message) {
    const content = nearestUser.message.content;
    let text = "";
    if (typeof content === "string") text = content;
    else for (const block of content) {
      if (block.type === "text") text += (text ? "\n" : "") + block.text.slice(0, 4097);
      if (text.length > 4096) break;
    }
    return { turnsBefore: turns, earlierPrompt: { entryId: nearestUser.id, text: text.length > 4096 ? sliceText(text, 0, 4096) + "…" : text } };
  }
  return { turnsBefore: turns };
}

/**
 * Entry that renders as a standalone visible message in the chat window:
 * user / assistant messages plus the compaction divider. toolResult entries,
 * hidden custom messages and session meta render as attachments or nothing,
 * so they must not consume the `tail` budget — counting raw entries starves
 * user messages out of the window in agent-heavy sessions (a 50-entry window
 * over a tool-heavy session can hold a single user message).
 */
function countsTowardTail(entry: SessionEntry): boolean {
  if (entry.type === "compaction") return true;
  if (entry.type !== "message") return false;
  const role = (entry as { message?: { role?: string } }).message?.role;
  return role === "user" || role === "assistant";
}

/**
 * Raw-entry ceiling for one page, so a span of tool traffic with few visible
 * anchors cannot balloon the payload. Scaled with `tail`; older history still
 * pages in via `before`.
 */
const MIN_RAW_WINDOW_ENTRIES = 200;
const rawWindowCap = (tail: number) => Math.max(MIN_RAW_WINDOW_ENTRIES, tail * 6);

/**
 * Extract the ancestor chain from `leafId` back toward the root, capped at
 * `tail` visible entries (most-recent first after the final reverse).
 * Iterative: a linear session's chain length equals its entry count, so a
 * recursive walk would overflow the stack. The result is still a valid prefix
 * of the active branch — older history is loaded on demand via pagination.
 */
export function sliceActiveBranch(
  entries: readonly SessionEntry[],
  leafId: string | null,
  tail: number,
  excludeLeaf = false,
): readonly SessionEntry[] {
  if (tail <= 0) return entries;
  const byId = new Map<string, SessionEntry>();
  for (const e of entries) byId.set(e.id, e);

  let leaf = leafId ? byId.get(leafId) : entries[entries.length - 1];
  // Pagination: `before` is the oldest entry already loaded, so the next page
  // must start at its parent to avoid duplicating `before` when prepended.
  if (excludeLeaf) leaf = leaf?.parentId ? byId.get(leaf.parentId) : undefined;
  if (!leaf) return [];
  const chain: SessionEntry[] = [];
  let current: SessionEntry | undefined = leaf;
  let visible = 0;
  const rawCap = rawWindowCap(tail);
  while (current) {
    chain.push(current);
    if (countsTowardTail(current)) visible++;
    if (visible >= tail || chain.length >= rawCap) break;
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  chain.reverse();
  return chain;
}
function parseEntryTimestamp(timestamp: string): number | undefined {
  const parsed = Date.parse(timestamp);
  return Number.isNaN(parsed) ? undefined : parsed;
}

function base64ImageInfo(block: unknown): { bytes: number; mime?: string } | null {
  if (!isRecord(block) || block.type !== "image") return null;

  let data: string | undefined;
  let mime: string | undefined;
  if (typeof block.data === "string") {
    data = block.data;
    mime = typeof block.mimeType === "string" ? block.mimeType : undefined;
  } else if (isRecord(block.source) && block.source.type === "base64" && typeof block.source.data === "string") {
    data = block.source.data;
    mime = typeof block.source.media_type === "string" ? block.source.media_type : undefined;
  }
  if (!data) return null;

  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return { bytes: Math.max(0, Math.floor(data.length * 3 / 4) - padding), mime };
}

function omitInlineImages(message: AgentMessage): AgentMessage {
  if (!("content" in message) || !Array.isArray(message.content)) return message;
  return {
    ...message,
    content: message.content.map((block) => base64ImageInfo(block)
      ? { type: "text", text: "[Image omitted from warm preview]" }
      : block),
  } as AgentMessage;
}

function deferToolResultBase64Images(
  message: AgentMessage,
  sessionId: string | undefined,
  entryId: string,
): AgentMessage {
  if (message.role !== "toolResult") return message;

  let omitted = 0;
  let bytes = 0;
  const mimes = new Set<string>();
  const content = message.content.flatMap((block, blockIndex) => {
    const image = base64ImageInfo(block);
    if (!image) return [block];

    // Keep the initial history response small, but preserve an image block that
    // the browser can load only when its collapsed tool result is expanded.
    if (
      sessionId &&
      image.mime &&
      TOOL_RESULT_IMAGE_MIMES.has(image.mime) &&
      image.bytes > 0 &&
      image.bytes <= MAX_TOOL_RESULT_IMAGE_BYTES
    ) {
      const source: SourceImageContent["source"] = {
        type: "url",
        media_type: image.mime,
        url: `/api/sessions/${encodeURIComponent(sessionId)}/entries/${encodeURIComponent(entryId)}/tool-result-image?blockIndex=${blockIndex}`,
      };
      return [{ type: "image", source } satisfies SourceImageContent];
    }

    // Retain the old bounded fallback for callers that do not have a session id.
    omitted += 1;
    bytes += image.bytes;
    if (image.mime) mimes.add(image.mime);
    return [];
  });
  if (omitted === 0) return { ...message, content };

  const mimeText = mimes.size > 0 ? `: ${[...mimes].join(", ")}` : "";
  content.push({
    type: "text",
    text: `[${omitted} tool result image${omitted === 1 ? "" : "s"} omitted from initial history payload${mimeText}, ~${bytes} bytes]`,
  });
  return { ...message, content };
}

// Convert a session entry on the active branch into a UI message.
// Returns null for entries that do not map to chat history (metadata, non-message types).
function entryToUiMessage(
  entry: SessionEntry,
  options: BuildSessionContextOptions,
): AgentMessage | null {
  // Supported message roles: user, assistant, toolResult, bashExecution.
  // bashExecution messages enter the case "message" branch (entry.type === "message").
  // The early return at line below ("!options.deferThinking || message.role !== "assistant"")
  // passes non-assistant messages — including bashExecution — through unchanged.
  // normalizeToolCalls is a secondary guard (returns non-assistant messages as-is).
  switch (entry.type) {
    case "message": {
      // Transcript system messages carry the prompt and tool loadout (Pi >= 0.86).
      // They are provider input, not conversation, so they never render.
      if (entry.message.role === "system") return null;
      // pi stores summaries as entries of their own (below); `appendMessage()` takes no summary message.
      if (entry.message.role === "branchSummary" || entry.message.role === "compactionSummary") return null;
      const displayMessage = withoutMessageSignatures(entry.message);
      let message = options.deferToolResultImages
        ? deferToolResultBase64Images(normalizeToolCalls(displayMessage), options.sessionId, entry.id)
        : normalizeToolCalls(displayMessage);
      const legacyContent = message.role === "assistant" ? (message as { content: unknown }).content : undefined;
      if (typeof legacyContent === "string") {
        message = { ...message, content: [{ type: "text", text: legacyContent }] } as AgentMessage;
      }
      if (!options.deferThinking || message.role !== "assistant") return message;
      const content = message.content;
      return {
        ...message,
        content: content.map((block) => (
          block.type === "thinking" && block.thinking.trim() !== ""
            ? { ...block, thinking: getThinkingPreview(block.thinking), deferred: true }
            : block
        )),
      };
    }
    case "compaction":
      return {
        role: "custom",
        customType: "compaction",
        content: entry.summary,
        display: true,
        details: {
          tokensBefore: entry.tokensBefore,
          firstKeptEntryId: entry.firstKeptEntryId,
        },
        timestamp: parseEntryTimestamp(entry.timestamp),
      };
    case "branch_summary":
      if (!entry.summary) return null;
      return {
        role: "user",
        content: `*The conversation briefly explored another branch and returned with this summary:*\n\n${entry.summary}`,
        timestamp: parseEntryTimestamp(entry.timestamp),
      };
    case "custom_message":
      return {
        role: "custom",
        customType: entry.customType,
        content: entry.content,
        display: entry.display,
        details: entry.details,
        timestamp: parseEntryTimestamp(entry.timestamp),
      };
    default:
      return null;
  }
}
