import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync, appendFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

// Jiti can cache the builtin binding after its first use. Keep one dispatcher.
const openFile = fsPromises.open;
let trackedOpen = openFile;
fsPromises.open = (...args) => trackedOpen(...args);
syncBuiltinESMExports();

const jiti = createJiti(import.meta.url);
const { sessionPathKey } = await jiti.import("./session-path.ts");
const {
  catalogFirstMessage,
  listAllSessions,
  listSessionSummaries,
  mergeSessionLists,
  readSessionInfo,
  buildSessionContext,
  openSessionManager,
  invalidateSessionManagerCache,
  SM_CACHE_LIMITS,
  cacheSessionPath,
  invalidateSessionListCache,
  getSessionListVersion,
  invalidateSessionPathCache,
  readSessionHeader,
  resolveSessionIdByPath,
  resolveSessionPath,
} = await jiti.import("./session-reader.ts");
const { SessionManager } = await jiti.import("@earendil-works/pi-coding-agent");
const scanner = await jiti.import("./session-list-scanner.ts");
// Jiti caches imported bindings, so keep one dispatch function for all mocks.
let listSessions = scanner.listSessionsIncremental;
scanner.listSessionsIncremental = (...args) => listSessions(...args);

function resetSessionListState() {
  globalThis.__piSessionListCache = undefined;
  globalThis.__piSessionListPromise = undefined;
  globalThis.__piSessionListPromiseGeneration = undefined;
  globalThis.__piSessionListGeneration = 0;
}

function resetSessionPathState() {
  globalThis.__piSessionPathCache = undefined;
  globalThis.__piPathToSessionIdCache = undefined;
}

function setTestAgentDir(t, agentDir) {
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  resetSessionListState();
  resetSessionPathState();
  t.after(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    resetSessionListState();
    resetSessionPathState();
    rmSync(agentDir, { recursive: true, force: true });
  });
}

function userEntry(id, parentId, content, timestamp = "2026-01-01T00:00:00.000Z") {
  return {
    type: "message",
    id,
    parentId,
    timestamp,
    message: {
      role: "user",
      content,
    },
  };
}

function assistantEntry(id, parentId, text, timestamp = "2026-01-01T00:00:00.000Z") {
  return {
    type: "message",
    id,
    parentId,
    timestamp,
    message: {
      role: "assistant",
      provider: "test",
      model: "test-model",
      content: [{ type: "text", text }],
    },
  };
}

test("reuses unchanged session managers and invalidates after external appends", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-session-manager-cache-"));
  const filePath = join(dir, "session.jsonl");
  const header = {
    type: "session",
    version: 3,
    id: "cached-session",
    timestamp: "2026-01-01T00:00:00.000Z",
    cwd: dir,
  };
  writeFileSync(filePath, `${JSON.stringify(header)}\n${JSON.stringify(userEntry("u1", null, "first"))}\n`);
  globalThis.__piSmCache = undefined;
  t.after(() => {
    invalidateSessionManagerCache();
    rmSync(dir, { recursive: true, force: true });
  });

  const first = openSessionManager(filePath);
  const second = openSessionManager(filePath);
  assert.strictEqual(second, first);
  assert.equal(first.getEntries().length, 1);

  appendFileSync(filePath, `${JSON.stringify(assistantEntry("a1", "u1", "reply"))}\n`);
  const third = openSessionManager(filePath);
  assert.notStrictEqual(third, first);
  assert.equal(third.getEntries().length, 2);
});

// Parsed entries retain roughly the session file's own size in heap (an 82MB
// session measured ~94MB), so a count-only cap would let a dozen large
// sessions pin over a gigabyte. These cover the byte budget that prevents it.

function sessionDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  globalThis.__piSmCache = undefined;
  const limits = { ...SM_CACHE_LIMITS };
  t.after(() => {
    Object.assign(SM_CACHE_LIMITS, limits);
    invalidateSessionManagerCache();
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

/** A session file padded to at least `bytes` with an ignorable trailing field. */
function writeSessionOfSize(dir, name, bytes) {
  const filePath = join(dir, name);
  const header = { type: "session", version: 3, id: name, timestamp: "2026-01-01T00:00:00.000Z", cwd: dir };
  const entry = { ...userEntry("u1", null, "first"), pad: "" };
  let text = `${JSON.stringify(header)}\n${JSON.stringify(entry)}\n`;
  if (text.length < bytes) {
    entry.pad = "x".repeat(bytes - text.length);
    text = `${JSON.stringify(header)}\n${JSON.stringify(entry)}\n`;
  }
  writeFileSync(filePath, text);
  return filePath;
}

test("a session larger than the per-file cap is served fresh instead of cached", (t) => {
  const dir = sessionDir(t, "pi-web-sm-cache-oversize-");
  SM_CACHE_LIMITS.maxFileBytes = 4096;

  const small = writeSessionOfSize(dir, "small.jsonl", 0);
  assert.strictEqual(openSessionManager(small), openSessionManager(small), "small session should be cached");

  const huge = writeSessionOfSize(dir, "huge.jsonl", 8192);
  const first = openSessionManager(huge);
  const second = openSessionManager(huge);
  assert.notStrictEqual(second, first, "oversize session must not be cached");
  // ...and it must not have evicted the small one that was already held.
  assert.strictEqual(openSessionManager(small), openSessionManager(small));
  assert.equal(globalThis.__piSmCache.size, 1);
});

test("the byte budget evicts least-recently-used sessions", (t) => {
  const dir = sessionDir(t, "pi-web-sm-cache-budget-");
  SM_CACHE_LIMITS.maxFileBytes = 8192;
  SM_CACHE_LIMITS.maxTotalBytes = 5000;   // holds two 2KB sessions, not three

  const a = writeSessionOfSize(dir, "a.jsonl", 2000);
  const b = writeSessionOfSize(dir, "b.jsonl", 2000);
  const cachedA = openSessionManager(a);
  const cachedB = openSessionManager(b);
  assert.equal(globalThis.__piSmCache.size, 2);

  // Touch `a` so `b` becomes the least-recently-used entry.
  assert.strictEqual(openSessionManager(a), cachedA);

  const c = writeSessionOfSize(dir, "c.jsonl", 2000);
  openSessionManager(c);
  assert.equal(globalThis.__piSmCache.size, 2, "adding a third session must evict one");
  assert.strictEqual(openSessionManager(a), cachedA, "recently used session survives");
  assert.notStrictEqual(openSessionManager(b), cachedB, "the least-recently-used session was evicted");
});

test("the entry-count cap still applies to small sessions", (t) => {
  const dir = sessionDir(t, "pi-web-sm-cache-count-");
  SM_CACHE_LIMITS.maxEntries = 3;

  const held = [];
  for (let i = 0; i < 5; i++) held.push(writeSessionOfSize(dir, `s${i}.jsonl`, 0));
  for (const filePath of held) openSessionManager(filePath);
  assert.equal(globalThis.__piSmCache.size, 3);
});

test("renders history and compaction in chronological order with aligned entry IDs", () => {
  const entries = [
    userEntry("u1", null, "old user request"),
    assistantEntry("a1", "u1", "old assistant answer"),
    userEntry("u2", "a1", "kept user request"),
    {
      type: "compaction",
      id: "cmp",
      parentId: "u2",
      timestamp: "2026-01-01T00:00:03.000Z",
      summary: "old exchange summary",
      firstKeptEntryId: "u2",
      tokensBefore: 123,
    },
    userEntry("u3", "cmp", "after compaction"),
  ];

  const context = buildSessionContext(entries);

  assert.deepEqual(context.entryIds, ["u1", "a1", "u2", "cmp", "u3"]);
  assert.deepEqual(
    context.messages.map((message) => [message.role, message.customType, message.content]),
    [
      ["user", undefined, "old user request"],
      ["assistant", undefined, [{ type: "text", text: "old assistant answer" }]],
      ["user", undefined, "kept user request"],
      ["custom", "compaction", "old exchange summary"],
      ["user", undefined, "after compaction"],
    ],
  );
});

test("uses the latest explicit model change instead of assistant response metadata", () => {
  const entries = [
    {
      type: "model_change", id: "model", parentId: null,
      provider: "gateway", modelId: "claude-sonnet-5", timestamp: "2026-01-01T00:00:00.000Z",
    },
    userEntry("user", "model", "hello"),
    {
      ...assistantEntry("assistant", "user", "hello"),
      message: {
        role: "assistant", provider: "gateway", model: "anthropic/claude-sonnet-5",
        content: [{ type: "text", text: "hello" }],
      },
    },
  ];

  assert.deepEqual(buildSessionContext(entries).model, {
    provider: "gateway",
    modelId: "claude-sonnet-5",
  });
});

test("preserves earlier history and every compaction on the active path", () => {
  const entries = [
    userEntry("u1", null, "old request"),
    assistantEntry("a1", "u1", "old answer"),
    userEntry("u2", "a1", "first kept request"),
    {
      type: "compaction",
      id: "cmp1",
      parentId: "u2",
      timestamp: "2026-01-01T00:00:03.000Z",
      summary: "first summary",
      firstKeptEntryId: "u2",
      tokensBefore: 100,
    },
    assistantEntry("a2", "cmp1", "second kept answer"),
    userEntry("u3", "a2", "second kept request"),
    {
      type: "compaction",
      id: "cmp2",
      parentId: "u3",
      timestamp: "2026-01-01T00:00:06.000Z",
      summary: "latest summary",
      firstKeptEntryId: "a2",
      tokensBefore: 200,
    },
    assistantEntry("a3", "cmp2", "latest answer"),
  ];

  const context = buildSessionContext(entries);

  assert.deepEqual(context.entryIds, ["u1", "a1", "u2", "cmp1", "a2", "u3", "cmp2", "a3"]);
  assert.deepEqual(context.messages.filter((message) => message.role === "custom").map((message) => message.content), ["first summary", "latest summary"]);
  assert.equal(context.messages.length, context.entryIds.length);
});

test("uses the selected leaf's path before a later compaction", () => {
  const entries = [
    userEntry("u1", null, "root request"),
    assistantEntry("a1", "u1", "root answer"),
    userEntry("u2", "a1", "main branch"),
    {
      type: "compaction",
      id: "cmp",
      parentId: "u2",
      timestamp: "2026-01-01T00:00:03.000Z",
      summary: "main branch summary",
      firstKeptEntryId: "u2",
      tokensBefore: 100,
    },
    userEntry("alt", "a1", "alternate branch"),
  ];

  for (const options of [{}, { tail: 50 }]) {
    const context = buildSessionContext(entries, "alt", options);
    assert.deepEqual(context.entryIds, ["u1", "a1", "alt"]);
    assert.equal(context.messages.some((message) => message.role === "custom"), false);
  }
});

test("returns an empty context for a null leaf", () => {
  for (const options of [{}, { tail: 50 }]) {
    const context = buildSessionContext([
      userEntry("u1", null, "not active"),
    ], null, options);

    assert.deepEqual(context.messages, []);
    assert.deepEqual(context.entryIds, []);
    assert.equal(context.oldestEntryId, null);
    assert.equal(context.hasMore, false);
  }
});

test("defers historical thinking without changing live-session content", () => {
  const entries = [
    userEntry("u1", null, "start"),
    {
      ...assistantEntry("a1", "u1", "answer"),
      message: {
        role: "assistant",
        provider: "test",
        model: "test-model",
        content: [
          { type: "thinking", thinking: "large reasoning\nFull reasoning remains deferred." },
          { type: "text", text: "answer" },
        ],
      },
    },
  ];

  const deferred = buildSessionContext(entries, undefined, { deferThinking: true });
  assert.deepEqual(deferred.messages[1].content[0], {
    type: "thinking",
    thinking: "large reasoning",
    deferred: true,
  });

  const full = buildSessionContext(entries);
  assert.equal(full.messages[1].content[0].thinking, "large reasoning\nFull reasoning remains deferred.");
});

test("does not defer empty historical thinking blocks", () => {
  const entries = [
    userEntry("u1", null, "start"),
    {
      ...assistantEntry("a1", "u1", "answer"),
      message: {
        role: "assistant",
        provider: "test",
        model: "test-model",
        content: [
          { type: "thinking", thinking: "" },
          { type: "text", text: "answer" },
        ],
      },
    },
  ];

  const context = buildSessionContext(entries, undefined, { deferThinking: true });
  assert.deepEqual(context.messages[1].content[0], { type: "thinking", thinking: "" });
});

test("defers only base64 images from historical tool results", () => {
  const userImage = {
    type: "image",
    source: { type: "base64", media_type: "image/png", data: "QUJDRA==" },
  };
  const toolImage = {
    type: "image",
    source: { type: "base64", media_type: "image/jpeg", data: "QUJDRA==" },
  };
  const toolUrlImage = {
    type: "image",
    source: { type: "url", url: "https://example.com/result.png" },
  };
  const flatToolImage = {
    type: "image",
    data: "QUJDRA==",
    mimeType: "image/png",
  };
  const unsupportedToolImage = {
    type: "image",
    data: "QQ==",
    mimeType: "image/tiff",
  };
  const entries = [
    userEntry("u1", null, [{ type: "text", text: "inspect this" }, userImage]),
    assistantEntry("a1", "u1", "reading"),
    {
      type: "message",
      id: "tr1",
      parentId: "a1",
      timestamp: "2026-01-01T00:00:01.000Z",
      message: {
        role: "toolResult",
        toolCallId: "call1",
        content: [
          { type: "text", text: "Read image file" },
          toolImage,
          flatToolImage,
          toolUrlImage,
          unsupportedToolImage,
        ],
      },
    },
  ];

  const deferred = buildSessionContext(entries, undefined, {
    deferToolResultImages: true,
    sessionId: "session-1",
  });
  assert.deepEqual(deferred.messages[0].content[1], userImage);
  assert.deepEqual(deferred.messages[2].content[0], { type: "text", text: "Read image file" });
  assert.deepEqual(deferred.messages[2].content[1], {
    type: "image",
    source: {
      type: "url",
      media_type: "image/jpeg",
      url: "/api/sessions/session-1/entries/tr1/tool-result-image?blockIndex=1",
    },
  });
  assert.deepEqual(deferred.messages[2].content[2], {
    type: "image",
    source: {
      type: "url",
      media_type: "image/png",
      url: "/api/sessions/session-1/entries/tr1/tool-result-image?blockIndex=2",
    },
  });
  assert.deepEqual(deferred.messages[2].content[3], toolUrlImage);
  assert.match(deferred.messages[2].content[4].text, /1 tool result image omitted.*image\/tiff.*~1 bytes/);

  const boundedFallback = buildSessionContext(entries, undefined, { deferToolResultImages: true });
  assert.deepEqual(boundedFallback.messages[2].content[1], toolUrlImage);
  assert.match(boundedFallback.messages[2].content[2].text, /3 tool result images omitted.*image\/jpeg, image\/png, image\/tiff.*~9 bytes/);

  const full = buildSessionContext(entries);
  assert.deepEqual(full.messages[2].content[1], toolImage);
  assert.deepEqual(full.messages[2].content[2], flatToolImage);
  assert.deepEqual(full.messages[2].content[3], toolUrlImage);
  assert.deepEqual(full.messages[2].content[4], unsupportedToolImage);
});

test("keeps hidden custom messages in the history; the chat skips them at render", () => {
  const entries = [
    userEntry("u1", null, "start"),
    {
      type: "custom_message",
      id: "c1",
      parentId: "u1",
      timestamp: "2026-01-01T00:00:01.000Z",
      customType: "extension_debug",
      content: "hidden extension payload",
      display: false,
      details: { source: "test" },
    },
    assistantEntry("a1", "c1", "done"),
  ];

  const context = buildSessionContext(entries);

  assert.deepEqual(context.entryIds, ["u1", "c1", "a1"]);
  assert.equal(context.messages[1].role, "custom");
  assert.equal(context.messages[1].customType, "extension_debug");
  assert.equal(context.messages[1].display, false);
  assert.equal(context.messages[1].content, "hidden extension payload");
});

test("preserves valid epoch timestamps on synthetic UI messages", () => {
  const entries = [
    userEntry("u1", null, "start"),
    {
      type: "compaction",
      id: "cmp",
      parentId: "u1",
      timestamp: "1970-01-01T00:00:00.000Z",
      summary: "epoch summary",
      firstKeptEntryId: "u1",
      tokensBefore: 10,
    },
  ];

  const context = buildSessionContext(entries);

  assert.equal(context.messages[1].role, "custom");
  assert.equal(context.messages[1].customType, "compaction");
  assert.equal(context.messages[1].timestamp, 0);
});

test("reads only a bounded session header, including headers larger than 4 KiB", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-header-"));
  const filePath = join(dir, "session.jsonl");
  const parentSession = `/tmp/${"p".repeat(5_000)}.jsonl`;
  writeFileSync(filePath, `${JSON.stringify({
    type: "session",
    version: 3,
    id: "session",
    timestamp: "2026-01-01T00:00:00.000Z",
    cwd: dir,
    parentSession,
  })}\n${JSON.stringify(userEntry("u1", null, "message"))}\n`);

  try {
    assert.equal(readSessionHeader(filePath)?.parentSession, parentSession);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("returns null for malformed or unbounded session headers", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-header-invalid-"));
  const malformedPath = join(dir, "malformed.jsonl");
  const oversizedPath = join(dir, "oversized.jsonl");
  writeFileSync(malformedPath, "{not-json}\n");
  writeFileSync(oversizedPath, "x".repeat(64 * 1024));

  try {
    assert.equal(readSessionHeader(malformedPath), null);
    assert.equal(readSessionHeader(oversizedPath), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("session listing reads subagent relations and terminal status without reopening full session files", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-relation-prefix-"));
  const filePath = join(dir, "child.jsonl");
  const childId = "bounded-relation-child";
  const parentPath = join(dir, "parent.jsonl");
  writeFileSync(filePath, [
    JSON.stringify({
      type: "session",
      version: 3,
      id: childId,
      timestamp: "2026-01-01T00:00:00.000Z",
      cwd: dir,
      parentSession: parentPath,
    }),
    JSON.stringify({
      type: "custom",
      customType: "pi-web:subagent",
      id: "meta",
      parentId: null,
      timestamp: "2026-01-01T00:00:00.000Z",
      data: {
        version: 1,
        parentSessionId: "parent-id",
        parentSessionPath: parentPath,
        profile: "Explore",
        description: "Inspect parser",
      },
    }),
    "x".repeat(512 * 1024),
    JSON.stringify({
      type: "custom",
      customType: "pi-web:subagent-result",
      id: "result",
      parentId: "meta",
      timestamp: "2026-01-01T00:00:01.000Z",
      data: {
        version: 1,
        status: "completed",
        completedAt: "2026-01-01T00:00:01.000Z",
        result: "Parser inspected.",
      },
    }),
  ].join("\n"));

  const originalListSessions = listSessions;
  const originalOpen = SessionManager.open;
  let fullOpens = 0;
  listSessions = async () => [{
    path: filePath,
    id: childId,
    cwd: dir,
    created: new Date("2026-01-01T00:00:00.000Z"),
    modified: new Date("2026-01-01T00:00:01.000Z"),
    messageCount: 0,
    firstMessage: "(no messages)",
    allMessagesText: "",
    parentSessionPath: parentPath,
  }];
  SessionManager.open = () => {
    fullOpens += 1;
    throw new Error("full session open is not allowed while listing");
  };
  resetSessionListState();
  t.after(() => {
    listSessions = originalListSessions;
    SessionManager.open = originalOpen;
    invalidateSessionPathCache(childId);
    resetSessionListState();
    rmSync(dir, { recursive: true, force: true });
  });

  const sessions = await listAllSessions({ force: true });

  assert.equal(fullOpens, 0);
  assert.deepEqual(sessions[0].relation, {
    kind: "subagent",
    parentSessionId: "parent-id",
    profile: "Explore",
    description: "Inspect parser",
    status: "completed",
    reportStatus: "unknown",
  });
});

test("session listing reads a subagent file again only when its scanned row changes", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-relation-cache-"));
  const filePath = join(dir, "child.jsonl");
  const parentPath = join(dir, "parent.jsonl");
  const childId = "cached-relation-child";
  const writeChild = (status, report = "fixture report body") => writeFileSync(filePath, [
    { type: "session", version: 3, id: childId, timestamp: "2026-01-01T00:00:00.000Z", cwd: dir, parentSession: parentPath },
    {
      type: "custom", customType: "pi-web:subagent", id: "meta", parentId: null, timestamp: "2026-01-01T00:00:00.000Z",
      data: { version: 1, parentSessionId: "parent-id", parentSessionPath: parentPath, profile: "Explore", description: "Inspect" },
    },
    {
      type: "custom", customType: "pi-web:subagent-result", id: "result", parentId: "meta", timestamp: "2026-01-01T00:00:01.000Z",
      data: {
        version: 1, status, completedAt: "2026-01-01T00:00:01.000Z", result: report,
        reportStatus: status === "completed" ? "finished" : "interrupted",
        commandDiagnostics: [{ exitCode: 7, toolCallId: "call-check", stdout: "private fixture output" }],
      },
    },
  ].map((entry) => JSON.stringify(entry)).join("\n"));
  const scannedRow = () => ({
    path: filePath,
    id: childId,
    cwd: dir,
    created: new Date("2026-01-01T00:00:00.000Z"),
    modified: new Date("2026-01-01T00:00:01.000Z"),
    messageCount: 0,
    firstMessage: "(no messages)",
    parentSessionPath: parentPath,
  });
  writeChild("completed");

  const originalListSessions = listSessions;
  let row = scannedRow();
  listSessions = async () => [row];
  resetSessionListState();
  t.after(() => {
    listSessions = originalListSessions;
    invalidateSessionPathCache(childId);
    resetSessionListState();
    rmSync(dir, { recursive: true, force: true });
  });

  const initial = (await listAllSessions({ force: true }))[0];
  assert.equal(initial.relation.status, "completed");
  assert.equal(initial.relation.reportStatus, "finished");
  assert.deepEqual(initial.relation.commandDiagnostics, [{ exitCode: 7, toolCallId: "call-check" }]);
  assert.doesNotMatch(JSON.stringify(initial), /fixture report body|private fixture output/);
  // The scanner keeps handing back the same row while the file's fingerprint
  // holds, so a rebuild does not read the file again.
  writeChild("failed", `fixture report body ${"中".repeat(100_000)}`);
  assert.equal((await listAllSessions({ force: true }))[0].relation.status, "completed");
  // A changed file comes back as a new row, which is read.
  row = scannedRow();
  const changed = (await listAllSessions({ force: true }))[0];
  assert.equal(changed.relation.status, "failed");
  assert.equal(changed.relation.reportStatus, "interrupted");
  assert.deepEqual(changed.relation.commandDiagnostics, [{ exitCode: 7, toolCallId: "call-check" }]);
  assert.doesNotMatch(JSON.stringify(changed), /fixture report body|private fixture output/);
});

test("session listing recovers managed lifecycle and diagnostics more than 64 MiB behind the tail", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-relation-history-"));
  const path = join(dir, "child.jsonl");
  const parentSessionPath = join(dir, "parent.jsonl");
  const id = "old-lifecycle-child";
  const timestamp = "2026-01-01T00:00:00.000Z";
  const append = (...entries) => appendFileSync(path, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  const custom = (name, data) => ({ type: "custom", customType: `pi-web:${name}`, data });
  const outcome = (key, failed, exitCode, toolCallId) => custom("project-command-outcome", { key, failed, exitCode, toolCallId });
  const buryLifecycle = () => {
    // Also exercise a transcript entry larger than a streaming read chunk.
    appendFileSync(path, '{"type":"message","message":{"role":"assistant","content":"');
    const block = Buffer.alloc(1024 * 1024, "x");
    for (let i = 0; i < 65; i++) appendFileSync(path, block);
    appendFileSync(path, '"}}\n');
  };
  writeFileSync(path, "");
  append(
    { type: "session", version: 3, id, timestamp, cwd: dir, parentSession: parentSessionPath },
    custom("subagent", { version: 1, parentSessionId: "parent-id", parentSessionPath, profile: "Explore", description: "Inspect" }),
    custom("subagent-result", {
      version: 1, status: "failed", completedAt: timestamp, result: "private fixture report",
      reportStatus: "interrupted", commandDiagnostics: [{ exitCode: 7, toolCallId: "failed-call" }],
      processCleanupUnconfirmed: true,
    }),
  );
  buryLifecycle();

  const originalListSessions = listSessions;
  let row = { id, path, cwd: dir, created: new Date(timestamp), modified: new Date(timestamp), messageCount: 1, firstMessage: "", parentSessionPath };
  listSessions = async () => [row];
  resetSessionListState();
  t.after(() => {
    listSessions = originalListSessions;
    invalidateSessionPathCache(id);
    resetSessionListState();
    rmSync(dir, { recursive: true, force: true });
  });

  const listed = async () => (await listAllSessions({ force: true }))[0].relation;
  const terminal = {
    kind: "subagent", parentSessionId: "parent-id", profile: "Explore", description: "Inspect",
    status: "failed", reportStatus: "interrupted", commandDiagnostics: [{ exitCode: 7, toolCallId: "failed-call" }],
    processCleanupUnconfirmed: true,
  };
  assert.deepEqual(await listed(), terminal);

  append(
    outcome("older", true, 2, "older-call"),
    custom("subagent-status", { version: 1, status: "running" }),
    outcome("check", true, 9, "before-restart"),
    outcome("retry", true, 3, "retry-failed"),
  );
  buryLifecycle();
  append(outcome("retry", false, 0, "retry-succeeded"));
  assert.deepEqual(await listed(), terminal, "the same scanned revision reuses its recovered relation");
  row = { ...row, messageCount: 2 };
  assert.deepEqual(await listed(), {
    kind: "subagent", parentSessionId: "parent-id", profile: "Explore", description: "Inspect",
    status: "running", commandDiagnostics: [{ exitCode: 9, toolCallId: "before-restart" }],
    processCleanupUnconfirmed: true,
  });
});

test("a recent lifecycle keeps a cleanup warning outside the bounded relation tail", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-recent-lifecycle-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "child.jsonl");
  const parentSessionPath = join(dir, "parent.jsonl");
  const timestamp = "2026-01-01T00:00:00.000Z";
  const entries = [
    { type: "session", version: 3, id: "recent-child", timestamp, cwd: dir, parentSession: parentSessionPath },
    { type: "custom", customType: "pi-web:subagent", data: { version: 1, parentSessionId: "parent", parentSessionPath } },
    { type: "custom", customType: "pi-web:subagent-result", data: { status: "aborted", processCleanupUnconfirmed: true } },
    userEntry("gap", null, "x".repeat(300 * 1024)),
    { type: "custom", customType: "pi-web:subagent-result", data: { status: "completed", result: "New report", reportStatus: "finished" } },
  ];
  writeFileSync(path, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  const row = await readSessionInfo(path);
  assert.equal(row.relation.status, "completed");
  assert.equal(row.relation.reportStatus, "finished");
  assert.equal(row.relation.processCleanupUnconfirmed, true);
});

test("summary rows defer relation history and reuse hydrated relations on the same revision", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-summary-relation-"));
  const path = join(dir, "child.jsonl");
  const parentSessionPath = join(dir, "parent.jsonl");
  const timestamp = "2026-01-01T00:00:00.000Z";
  const entries = [
    { type: "session", version: 3, id: "summary-child", timestamp, cwd: dir, parentSession: parentSessionPath },
    { type: "custom", customType: "pi-web:subagent", data: { version: 1, parentSessionId: "parent", parentSessionPath } },
    { type: "custom", customType: "pi-web:subagent-result", data: { status: "failed", result: "buried-summary-report", reportStatus: "interrupted" } },
    userEntry("gap", null, "x".repeat(300 * 1024)),
  ];
  writeFileSync(path, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  const originalListSessions = listSessions;
  // A warm transcript index (for example after restart) can have exact row
  // details before this server has hydrated the more expensive relation.
  const row = { id: "summary-child", path, cwd: dir, created: new Date(timestamp), modified: new Date(timestamp), messageCount: 1, firstMessage: "Task title", parentSessionPath };
  listSessions = async () => [row];
  resetSessionListState();
  t.after(() => {
    listSessions = originalListSessions;
    invalidateSessionPathCache(row.id);
    resetSessionListState();
    rmSync(dir, { recursive: true, force: true });
  });

  const parse = JSON.parse;
  let parsedBuriedResult = 0;
  let summary;
  try {
    JSON.parse = (source, ...args) => {
      if (typeof source === "string" && source.includes('"customType":"pi-web:subagent-result"')) parsedBuriedResult++;
      return parse(source, ...args);
    };
    [summary] = await listSessionSummaries();
  } finally {
    JSON.parse = parse;
  }
  assert.equal(parsedBuriedResult, 0);
  assert.equal(summary.firstMessage, "Task title");
  assert.equal(summary.relation.kind, "subagent");
  assert.equal(summary.relation.parentSessionId, "parent");
  assert.equal(summary.detailsPending, true);
  const [hydrated] = await listAllSessions();
  assert.equal(hydrated.detailsPending, undefined);
  assert.equal(hydrated.relation.status, "failed");
  assert.equal(hydrated.relation.reportStatus, "interrupted");
  assert.deepEqual((await listSessionSummaries())[0], hydrated);
});

function relationHistoryFile(dir, id) {
  const path = join(dir, `${id}.jsonl`);
  const parentSessionPath = join(dir, "parent.jsonl");
  const timestamp = "2026-01-01T00:00:00.000Z";
  const custom = (name, data) => ({ type: "custom", customType: `pi-web:${name}`, data });
  const append = (...entries) => appendFileSync(path, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  writeFileSync(path, "");
  append(
    { type: "session", version: 3, id, timestamp, cwd: dir, parentSession: parentSessionPath },
    custom("subagent", { version: 1, parentSessionId: "parent", parentSessionPath }),
    custom("subagent-result", { status: "aborted", processCleanupUnconfirmed: true }),
    userEntry("gap", null, "x".repeat(2 * 1024 * 1024)),
    custom("subagent-status", { version: 1, status: "running" }),
    custom("project-command-outcome", { key: "prior", failed: true, exitCode: 7, toolCallId: "prior-call" }),
  );
  return { path, append, custom, row: { id, path, cwd: dir, created: new Date(timestamp), modified: new Date(timestamp), messageCount: 1, firstMessage: "Task", parentSessionPath } };
}

function trackHistoryReads(t, files, intercept) {
  const paths = new Set(files.map(({ path }) => path));
  const reads = [];
  trackedOpen = async (path, ...args) => {
    const handle = await openFile(path, ...args);
    if (!paths.has(path)) return handle;
    const read = handle.read.bind(handle);
    handle.read = async (buffer, offset, length, position) => {
      // Ignore bounded header, tail and append-guard probes. Count transcript I/O.
      if (length >= 1024 * 1024) {
        reads.push({ path, position });
        await intercept?.();
      }
      return read(buffer, offset, length, position);
    };
    return handle;
  };
  t.after(() => { trackedOpen = openFile; });
  return reads;
}

test("a cold catalogue with a complete result tail defers only cleanup history", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-cleanup-hydration-"));
  const file = relationHistoryFile(dir, "cleanup-hydration-child");
  file.append(file.custom("subagent-result", {
    status: "completed", result: "Newest report", reportStatus: "finished",
    commandDiagnostics: [{ exitCode: 7, toolCallId: "last-call" }],
  }));
  const priorList = listSessions;
  listSessions = async () => [file.row];
  resetSessionListState();
  t.after(() => {
    listSessions = priorList;
    resetSessionListState();
    rmSync(dir, { recursive: true, force: true });
  });
  const reads = trackHistoryReads(t, [file]);
  const parse = JSON.parse;
  let parsedOldResult = false;
  let provisional;
  try {
    JSON.parse = (source, ...args) => {
      if (typeof source === "string" && source.includes('"processCleanupUnconfirmed":true')) parsedOldResult = true;
      return parse(source, ...args);
    };
    [provisional] = await listSessionSummaries();
  } finally {
    JSON.parse = parse;
  }
  assert.deepEqual(reads, []);
  assert.equal(parsedOldResult, false);
  assert.equal(provisional.detailsPending, true);
  assert.equal(provisional.relation.status, "completed");
  assert.equal(provisional.relation.reportStatus, "finished");
  assert.equal(provisional.relation.processCleanupUnconfirmed, undefined);
  assert.doesNotMatch(JSON.stringify(provisional), /Newest report/);

  const [hydrated] = await listAllSessions({ force: true });
  assert.equal(hydrated.detailsPending, undefined);
  assert.equal(hydrated.relation.processCleanupUnconfirmed, true);
  assert.equal(hydrated.relation.status, "completed");
  assert.deepEqual(reads.filter(({ position }) => position === 0).map(({ path: readPath }) => readPath), [file.path]);
});

test("cold full catalogue hydrates several cleanup histories concurrently", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-cleanup-concurrency-"));
  const files = Array.from({ length: 4 }, (_, index) => relationHistoryFile(dir, `cleanup-concurrency-${index}`));
  const priorList = listSessions;
  listSessions = async () => files.map(({ row }) => row);
  resetSessionListState();
  t.after(() => {
    listSessions = priorList;
    resetSessionListState();
    rmSync(dir, { recursive: true, force: true });
  });

  let activeReads = 0;
  let maximumActiveReads = 0;
  let firstBatch = 0;
  let release;
  const barrier = new Promise((resolve) => { release = resolve; });
  const reads = trackHistoryReads(t, files, async () => {
    activeReads += 1;
    maximumActiveReads = Math.max(maximumActiveReads, activeReads);
    firstBatch += 1;
    if (firstBatch === files.length) release();
    await barrier;
    activeReads -= 1;
  });
  const sessionsPromise = listAllSessions({ force: true });
  try {
    const simultaneous = await Promise.race([
      barrier.then(() => true),
      new Promise((resolve) => setTimeout(() => resolve(false), 1_000)),
    ]);
    assert.equal(simultaneous, true, "all child history reads should overlap, not serialize");
    release();
    const sessions = await sessionsPromise;
    assert.equal(sessions.length, files.length);
    assert.ok(sessions.every(({ relation }) => relation.processCleanupUnconfirmed === true));
    assert.equal(maximumActiveReads, files.length);
    assert.equal(reads.filter(({ position }) => position === 0).length, files.length);
  } finally {
    release();
    await sessionsPromise;
  }
});

test("list refreshes reuse recovered cleanup across appended turns in large children", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-relation-refresh-"));
  const files = Array.from({ length: 10 }, (_, i) => relationHistoryFile(dir, `large-child-${i}`));
  const priorList = listSessions;
  let rows = files.map(({ row }) => row);
  listSessions = async () => rows;
  resetSessionListState();
  t.after(() => {
    listSessions = priorList;
    resetSessionListState();
    rmSync(dir, { recursive: true, force: true });
  });
  const reads = trackHistoryReads(t, files);
  const initial = await listAllSessions({ force: true });
  assert.equal(new Set(reads.map(({ path }) => path)).size, files.length);
  assert.ok(initial.every(({ relation }) => relation.processCleanupUnconfirmed && relation.commandDiagnostics[0].toolCallId === "prior-call"));

  reads.length = 0;
  for (let turn = 0; turn < 3; turn++) {
    for (const { append, custom } of files) {
      append(userEntry(`long-turn-${turn}`, null, "x".repeat(1300 * 1024)),
        custom("subagent-status", { version: 1, status: "running" }),
        custom("project-command-outcome", { key: "retry", failed: true, exitCode: 9, toolCallId: "retry-failed" }),
        custom("project-command-outcome", { key: "retry", failed: false, exitCode: 0, toolCallId: "retry-passed" }),
        custom("project-command-outcome", { key: "new", failed: true, exitCode: 2, toolCallId: `turn-${turn}` }));
    }
    rows = rows.map((row) => ({ ...row }));
    const refreshed = await listAllSessions({ force: true });
    for (const { relation } of refreshed) {
      assert.equal(relation.status, "running");
      assert.equal(relation.processCleanupUnconfirmed, true);
      assert.deepEqual(relation.commandDiagnostics, [{ exitCode: 2, toolCallId: `turn-${turn}` }]);
    }
  }
  assert.deepEqual(reads, [], "a bounded tail refresh must not re-read recovered history");

  const [first] = files;
  first.append(userEntry("long-followup", null, "x".repeat(1300 * 1024)),
    first.custom("project-command-outcome", { key: "new", failed: false, exitCode: 0, toolCallId: "followup-passed" }));
  rows = [{ ...rows[0] }, ...rows.slice(1)];
  const [appended] = await listAllSessions({ force: true });
  assert.equal(appended.relation.status, "running");
  assert.equal(appended.relation.processCleanupUnconfirmed, true);
  assert.equal(appended.relation.commandDiagnostics, undefined);
  assert.ok(reads.length > 0 && reads.every(({ path, position }) => path === first.path && position > 2 * 1024 * 1024),
    "a tail miss must scan only the appended suffix");
});

test("a shared relation scan failure falls back for every list waiter and can be retried", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-relation-failure-"));
  const file = relationHistoryFile(dir, "failed-scan-child");
  const priorList = listSessions;
  const bothListed = Promise.withResolvers();
  let listCalls = 0;
  listSessions = async () => {
    if (++listCalls === 2) bothListed.resolve();
    return [file.row];
  };
  resetSessionListState();
  t.after(() => {
    listSessions = priorList;
    resetSessionListState();
    rmSync(dir, { recursive: true, force: true });
  });

  const started = Promise.withResolvers();
  let fail = true;
  const reads = trackHistoryReads(t, [file], async () => {
    if (!fail) return;
    started.resolve();
    await bothListed.promise;
    throw new Error("fixture history read failed");
  });
  const first = listAllSessions({ force: true });
  await started.promise;
  const second = listAllSessions({ force: true });
  const results = await Promise.allSettled([first, second]);
  for (const result of results) {
    assert.equal(result.status, "fulfilled", result.reason?.message);
    assert.equal(result.value[0].relation.kind, "subagent");
    assert.equal(result.value[0].detailsPending, true);
  }
  assert.equal(reads.length, 1);
  fail = false;
  const [retried] = await listAllSessions();
  assert.equal(retried.relation.processCleanupUnconfirmed, true);
});

test("result projection respects escaped strings, nesting, and torn writes across byte boundaries", async () => {
  const { projectSessionResult } = await jiti.import("./session-result-projection.ts");
  const project = (source) => {
    const projection = projectSessionResult();
    const bytes = Buffer.from(source);
    for (let i = 0; i < bytes.length; i++) projection.push(bytes.subarray(i, i + 1));
    return projection.finish();
  };
  const entry = '{"data":{"nested":{"result":"keep"},"res\\u0075lt":"\\t　\\uFEFF","status":"failed"}}';
  assert.deepEqual(JSON.parse(project(entry)), { data: { nested: { result: "keep" }, result: "", status: "failed" } });
  assert.equal(JSON.parse(project('{"data":{"result":"\\\"x\\\\中"}}')).data.result, "x");
  assert.equal(project('{"data":{"result":"torn\\'), "");
  assert.equal(project('{"data":{"result":"bad\\uq000"}}'), "");
});

test("catalogue projects a multi-chunk historical result while detail reads the full report", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-huge-result-"));
  const path = join(dir, "child.jsonl");
  const parentSessionPath = join(dir, "parent.jsonl");
  const id = "huge-result-child";
  const timestamp = "2026-01-01T00:00:00.000Z";
  const report = `${"　".repeat(1_050_000)}private report with \"quotes\" and \\slashes\n{"result":"fake field"}`;
  const entries = [
    { type: "session", version: 3, id, timestamp, cwd: dir, parentSession: parentSessionPath },
    { type: "custom", customType: "pi-web:subagent", id: "meta", parentId: null, timestamp,
      data: { version: 1, parentSessionId: "parent-id", parentSessionPath, profile: "Explore", description: "Inspect" } },
    { type: "custom", customType: "pi-web:subagent-result", id: "report", parentId: "meta", timestamp,
      data: { version: 1, status: "failed", completedAt: timestamp, result: report, reportStatus: "interrupted",
        commandDiagnostics: [{ exitCode: 7, toolCallId: "failed-call" }], processCleanupUnconfirmed: true } },
    userEntry("later", "report", "after report"),
  ];
  writeFileSync(path, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  t.after(() => {
    invalidateSessionPathCache(id);
    invalidateSessionManagerCache(path);
    rmSync(dir, { recursive: true, force: true });
  });

  // Observe the parse inputs so this fails even if a list silently drops a
  // body after allocating and parsing the original record.
  const parse = JSON.parse;
  let largestEntry = 0;
  let parsedBody = false;
  let listed;
  try {
    JSON.parse = (source, ...args) => {
      if (typeof source === "string" && source.includes('"customType":"pi-web:subagent-result"')) {
        largestEntry = Math.max(largestEntry, source.length);
        parsedBody ||= source.includes("private report with");
      }
      return parse(source, ...args);
    };
    listed = await readSessionInfo(path);
  } finally {
    JSON.parse = parse;
  }
  assert.equal(parsedBody, false);
  assert.ok(largestEntry > 0 && largestEntry < 1024, `projected entry length ${largestEntry}`);
  assert.equal(listed.messageCount, 1);
  assert.equal(listed.firstMessage, "after report");
  assert.deepEqual(listed.relation, {
    kind: "subagent", parentSessionId: "parent-id", profile: "Explore", description: "Inspect",
    status: "failed", reportStatus: "interrupted", commandDiagnostics: [{ exitCode: 7, toolCallId: "failed-call" }],
    processCleanupUnconfirmed: true,
  });
  assert.doesNotMatch(JSON.stringify(listed), /private report with|fake field/);
  const { readSubagentRun } = await jiti.import("./subagents.ts");
  assert.ok(readSubagentRun(openSessionManager(path).getEntries(), id, path).result === report);
});

test("keeps forward and reverse session path caches in sync", async () => {
  const sessionId = "cache-test-session";
  const filePath = join(tmpdir(), "pi-web-cache-test", "..", "cache-test", "session.jsonl");

  cacheSessionPath(sessionId, filePath);
  try {
    assert.equal(
      await resolveSessionIdByPath(filePath),
      sessionId,
    );
  } finally {
    invalidateSessionPathCache(sessionId);
  }

  assert.equal(globalThis.__piSessionPathCache?.has(sessionId), false);
  assert.equal(globalThis.__piPathToSessionIdCache?.has(sessionPathKey(filePath)), false);
});

test("resolves a matching session header without a catalogue scan", async (t) => {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-web-targeted-session-"));
  const sessionId = "target-session";
  const projectDir = join(agentDir, "sessions", "project");
  const filePath = join(projectDir, `2026-01-01T00-00-00-000Z_${sessionId}.jsonl`);
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(filePath, `${JSON.stringify({
    type: "session",
    version: 3,
    id: sessionId,
    timestamp: "2026-01-01T00:00:00.000Z",
    cwd: "/tmp/project",
  })}\n${JSON.stringify(userEntry("u1", null, "not scanned"))}\n`);

  const originalListSessions = listSessions;
  let scans = 0;
  listSessions = async () => {
    scans += 1;
    return [];
  };
  setTestAgentDir(t, agentDir);
  t.after(() => {
    listSessions = originalListSessions;
  });

  assert.equal(await resolveSessionPath(sessionId), filePath);
  assert.equal(scans, 0);
  assert.equal(globalThis.__piPathToSessionIdCache?.get(sessionPathKey(filePath)), sessionId);

  resetSessionPathState();
  assert.equal(await resolveSessionIdByPath(filePath), sessionId);
  assert.equal(scans, 0);
  assert.equal(globalThis.__piSessionPathCache?.get(sessionId), filePath);
});

test("does not resolve a parent path outside the default session storage", async (t) => {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-web-targeted-outside-"));
  const externalDir = mkdtempSync(join(tmpdir(), "pi-web-targeted-external-"));
  const externalPath = join(externalDir, "outside.jsonl");
  writeFileSync(externalPath, `${JSON.stringify({
    type: "session",
    version: 3,
    id: "outside-session",
    timestamp: "2026-01-01T00:00:00.000Z",
    cwd: "/tmp/project",
  })}\n`);

  const originalListSessions = listSessions;
  let scans = 0;
  listSessions = async () => {
    scans += 1;
    return [];
  };
  setTestAgentDir(t, agentDir);
  t.after(() => {
    listSessions = originalListSessions;
    rmSync(externalDir, { recursive: true, force: true });
  });

  assert.equal(await resolveSessionIdByPath(externalPath), undefined);
  assert.equal(scans, 1);
});

test(
  "preserves project symlinks exposed by the session catalogue",
  { skip: process.platform === "win32" },
  async (t) => {
    const agentDir = mkdtempSync(join(tmpdir(), "pi-web-targeted-symlink-"));
    const externalDir = mkdtempSync(join(tmpdir(), "pi-web-targeted-symlink-external-"));
    const sessionId = "symlink-session";
    const sessionFile = `2026-01-01T00-00-00-000Z_${sessionId}.jsonl`;
    const externalPath = join(externalDir, sessionFile);
    const linkedPath = join(agentDir, "sessions", "linked-project", sessionFile);
    writeFileSync(externalPath, `${JSON.stringify({
      type: "session",
      version: 3,
      id: sessionId,
      timestamp: "2026-01-01T00:00:00.000Z",
      cwd: "/tmp/project",
    })}\n`);
    mkdirSync(join(agentDir, "sessions"), { recursive: true });
    symlinkSync(externalDir, join(agentDir, "sessions", "linked-project"), "dir");

    const originalListSessions = listSessions;
    let scans = 0;
    listSessions = async () => {
      scans += 1;
      return [
        {
          path: linkedPath,
          id: sessionId,
          cwd: "/tmp/project",
          created: new Date("2026-01-01T00:00:00.000Z"),
          modified: new Date("2026-01-01T00:00:00.000Z"),
          messageCount: 0,
          firstMessage: "(no messages)",
          allMessagesText: "",
        },
      ];
    };
    setTestAgentDir(t, agentDir);
    t.after(() => {
      listSessions = originalListSessions;
      rmSync(externalDir, { recursive: true, force: true });
    });

    const listed = await listAllSessions({ force: true });
    assert.equal(listed[0]?.path, linkedPath);
    assert.equal(scans, 1);

    resetSessionListState();
    resetSessionPathState();
    scans = 0;
    assert.equal(await resolveSessionPath(sessionId), linkedPath);
    assert.equal(scans, 0);

    resetSessionPathState();
    assert.equal(await resolveSessionIdByPath(linkedPath), sessionId);
    assert.equal(scans, 0);
  },
);

test("falls back to the catalogue when a targeted candidate header is invalid", async (t) => {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-web-targeted-fallback-"));
  const sessionId = "target-session";
  const projectDir = join(agentDir, "sessions", "project");
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(join(projectDir, `2026-01-01T00-00-00-000Z_${sessionId}.jsonl`), `${JSON.stringify({
    type: "session",
    version: 3,
    id: "different-session",
    timestamp: "2026-01-01T00:00:00.000Z",
    cwd: "/tmp/project",
  })}\n`);

  const originalListSessions = listSessions;
  let scans = 0;
  listSessions = async () => {
    scans += 1;
    return [];
  };
  setTestAgentDir(t, agentDir);
  t.after(() => {
    listSessions = originalListSessions;
  });

  assert.equal(await resolveSessionPath(sessionId), null);
  assert.equal(scans, 1);
});

test("falls back to the catalogue when a targeted lookup finds duplicate IDs", async (t) => {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-web-targeted-duplicate-"));
  const sessionId = "target-session";
  for (const projectName of ["project-a", "project-b"]) {
    const projectDir = join(agentDir, "sessions", projectName);
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(projectDir, `2026-01-01T00-00-00-000Z_${sessionId}.jsonl`), `${JSON.stringify({
      type: "session",
      version: 3,
      id: sessionId,
      timestamp: "2026-01-01T00:00:00.000Z",
      cwd: "/tmp/project",
    })}\n`);
  }

  const originalListSessions = listSessions;
  const fallbackDir = join(agentDir, "sessions", "catalogue");
  const fallbackPath = join(fallbackDir, "fallback.jsonl");
  mkdirSync(fallbackDir, { recursive: true });
  writeFileSync(fallbackPath, `${JSON.stringify({
    type: "session",
    version: 3,
    id: sessionId,
    timestamp: "2026-01-01T00:00:00.000Z",
    cwd: "/tmp/project",
  })}\n`);
  let scans = 0;
  listSessions = async () => {
    scans += 1;
    return [{
      path: fallbackPath,
      id: sessionId,
      cwd: "",
      created: new Date("2026-01-01T00:00:00.000Z"),
      modified: new Date("2026-01-01T00:00:00.000Z"),
      messageCount: 0,
      firstMessage: "(no messages)",
      allMessagesText: "",
    }];
  };
  setTestAgentDir(t, agentDir);
  t.after(() => {
    listSessions = originalListSessions;
  });

  assert.equal(await resolveSessionPath(sessionId), fallbackPath);
  assert.equal(scans, 1);
});

test("forced session listing bypasses the fresh server cache", async (t) => {
  const originalListSessions = listSessions;
  let scans = 0;
  listSessions = async () => {
    scans += 1;
    return [];
  };
  resetSessionListState();
  t.after(() => {
    listSessions = originalListSessions;
    resetSessionListState();
  });

  await listAllSessions({ force: true });
  const version = getSessionListVersion();
  await listAllSessions();
  assert.equal(scans, 1);
  assert.equal(getSessionListVersion(), version, "cached sync reads must not notify other windows again");

  await listAllSessions({ force: true });
  assert.equal(scans, 2);
  assert.ok(getSessionListVersion() > version);
  const refreshedVersion = getSessionListVersion();
  invalidateSessionListCache();
  assert.ok(getSessionListVersion() > refreshedVersion);
});

test("allowStale serves the previous scan and refreshes in the background", async (t) => {
  const originalListSessions = listSessions;
  let scans = 0;
  let backgroundScanFinished = false;
  let releaseBackgroundScan;
  const backgroundScanGate = new Promise((resolve) => {
    releaseBackgroundScan = resolve;
  });
  listSessions = async () => {
    scans += 1;
    if (scans === 2) {
      await backgroundScanGate;
      backgroundScanFinished = true;
    }
    return [];
  };
  resetSessionListState();
  t.after(() => {
    releaseBackgroundScan();
    listSessions = originalListSessions;
    resetSessionListState();
  });

  await listAllSessions();
  assert.equal(scans, 1);

  // Ordinary agent activity invalidates the catalogue without the caller doing
  // anything, so a search must not pay for a rebuild every time.
  invalidateSessionListCache();
  await listAllSessions({ allowStale: true });
  assert.equal(scans, 2, "a stale read must schedule the rebuild");
  assert.equal(backgroundScanFinished, false, "a stale read must not wait for the rebuild");

  releaseBackgroundScan();
  for (let i = 0; i < 40 && !backgroundScanFinished; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(backgroundScanFinished, true, "the background rebuild must still finish");
});

test("allowStale still rebuilds when there is no previous scan to serve", async (t) => {
  const originalListSessions = listSessions;
  let scans = 0;
  listSessions = async () => {
    scans += 1;
    return [];
  };
  resetSessionListState();
  t.after(() => {
    listSessions = originalListSessions;
    resetSessionListState();
  });

  // Nothing cached: the first read has to scan, stale or not.
  await listAllSessions({ allowStale: true });
  assert.equal(scans, 1);
});

test("an invalidated catalogue still rebuilds for callers that need fresh data", async (t) => {
  const originalListSessions = listSessions;
  let scans = 0;
  listSessions = async () => {
    scans += 1;
    return [];
  };
  resetSessionListState();
  t.after(() => {
    listSessions = originalListSessions;
    resetSessionListState();
  });

  await listAllSessions();
  invalidateSessionListCache();
  await listAllSessions();
  assert.equal(scans, 2, "the sidebar must not be served an invalidated catalogue");
});

test("allowStale reuses a fresh catalogue without scanning", async (t) => {
  const originalListSessions = listSessions;
  let scans = 0;
  listSessions = async () => {
    scans += 1;
    return [];
  };
  resetSessionListState();
  t.after(() => {
    listSessions = originalListSessions;
    resetSessionListState();
  });

  await listAllSessions();
  await listAllSessions({ allowStale: true });
  await listAllSessions({ allowStale: true });
  assert.equal(scans, 1);
});

test("a scan invalidated in flight retries before returning to its caller", async (t) => {  const originalListSessions = listSessions;
  let scans = 0;
  let releaseFirstScan;
  let markFirstScanStarted;
  const firstScanStarted = new Promise((resolve) => {
    markFirstScanStarted = resolve;
  });
  const firstScanGate = new Promise((resolve) => {
    releaseFirstScan = resolve;
  });
  listSessions = async () => {
    scans += 1;
    if (scans === 1) {
      markFirstScanStarted();
      await firstScanGate;
    }
    return [];
  };
  resetSessionListState();
  t.after(() => {
    listSessions = originalListSessions;
    resetSessionListState();
  });

  const listing = listAllSessions({ force: true });
  await firstScanStarted;
  invalidateSessionListCache();
  releaseFirstScan();
  await listing;

  assert.equal(scans, 2);
});

test("disk sessions replace runtime snapshots with the same id", () => {
  const base = {
    path: "/tmp/session.jsonl",
    id: "same-id",
    cwd: "/tmp",
    created: "2026-01-01T00:00:00.000Z",
    modified: "2026-01-01T00:00:01.000Z",
    messageCount: 2,
    firstMessage: "persisted",
  };
  const persisted = { ...base };
  const runtime = {
    ...base,
    path: "/tmp/not-written-yet.jsonl",
    modified: "2026-01-01T00:00:02.000Z",
    firstMessage: "runtime",
    transient: true,
  };
  const runtimeOnly = {
    ...runtime,
    id: "runtime-only",
    modified: "2026-01-01T00:00:03.000Z",
  };

  const merged = mergeSessionLists([persisted], [runtime, runtimeOnly]);

  assert.deepEqual(merged.map((session) => session.id), ["runtime-only", "same-id"]);
  assert.equal(merged[1], persisted);
  assert.equal(merged[1].transient, undefined);
});

test("hides transcript system messages, metadata entries and a null-edited entry while keeping entry ids aligned", () => {
  // Pi >= 0.86 stores the prompt and tool loadout as system messages, bills
  // cache warming as usage entries, and edits model context with context_edit.
  const entries = [
    {
      type: "message",
      id: "sys",
      parentId: null,
      timestamp: "2026-01-01T00:00:00.000Z",
      message: {
        role: "system",
        content: "",
        sections: { preamble: "You are an expert coding assistant.", tools: "- read: Read a file" },
        toolsAdded: [{ name: "read", description: "Read a file", parameters: {} }],
        timestamp: 1,
      },
    },
    userEntry("u1", "sys", "hello"),
    {
      type: "usage",
      id: "warm",
      parentId: "u1",
      timestamp: "2026-01-01T00:00:01.000Z",
      kind: "cache_warm",
      provider: "test",
      model: "test-model",
      usage: { input: 0, output: 1, cacheRead: 100, cacheWrite: 0, totalTokens: 101, cost: { input: 0, output: 0, cacheRead: 0.01, cacheWrite: 0, total: 0.01 } },
    },
    assistantEntry("a1", "warm", "hi"),
    {
      type: "message",
      id: "sys2",
      parentId: "a1",
      timestamp: "2026-01-01T00:00:02.000Z",
      message: { role: "system", content: "", sections: { tools: null }, toolsRemoved: [{ name: "read" }], timestamp: 2 },
    },
    { type: "context_edit", id: "edit", parentId: "sys2", timestamp: "2026-01-01T00:00:03.000Z", targetId: "a1", replacement: null },
    userEntry("u2", "edit", "again"),
  ];

  const context = buildSessionContext(entries);

  // A null edit says the model never had this entry: the transcript hides it too.
  assert.deepEqual(context.entryIds, ["u1", "u2"]);
  assert.deepEqual(context.messages.map((message) => message.role), ["user", "user"]);
  assert.equal(JSON.stringify(context).includes("expert coding assistant"), false);
  // The cursor still points at the raw oldest entry, so the next page starts at its parent.
  const tail = buildSessionContext(entries, undefined, { tail: 2 });
  assert.deepEqual(tail.entryIds, ["u2"]);
  assert.equal(tail.oldestEntryId, "a1");
  assert.equal(tail.hasMore, true);
});

test("a replacement edit keeps the raw message on screen", () => {
  const entries = [
    userEntry("u1", null, "hello"),
    assistantEntry("a1", "u1", "hi"),
    { type: "context_edit", id: "edit", parentId: "a1", timestamp: "2026-01-01T00:00:03.000Z",
      targetId: "a1", replacement: { content: [{ type: "text", text: "shortened" }] } },
  ];
  assert.deepEqual(buildSessionContext(entries).entryIds, ["u1", "a1"]);
});

test("an edit on another branch does not hide the message here", () => {
  const entries = [
    userEntry("u1", null, "hello"),
    assistantEntry("a1", "u1", "first try"),
    { type: "context_edit", id: "edit", parentId: "a1", timestamp: "2026-01-01T00:00:03.000Z",
      targetId: "a1", replacement: null },
    userEntry("u2", "edit", "second try"),
    userEntry("u3", "a1", "other branch"),
  ];
  assert.deepEqual(buildSessionContext(entries, "u3").entryIds, ["u1", "a1", "u3"]);
  assert.deepEqual(buildSessionContext(entries, "u2").entryIds, ["u1", "u2"]);
});

test("catalogFirstMessage keeps the row title, not the whole first prompt", () => {
  assert.equal(catalogFirstMessage("short request"), "short request");
  const skill = '<skill name="pdf" location="/s/pdf/SKILL.md">\nReferences are relative to /s/pdf.\n\n'
    + "x".repeat(20_000) + "\n</skill>\n\nmerge these";
  assert.equal(catalogFirstMessage(skill), "/skill:pdf merge these");
  // A quoted session is its #title, not its transcript (which the cut would leave unclosed).
  const quoted = "see this\n\n<session-reference title=\"old chat\" id=\"01a1d03f-83b1-7311-b88e-4fa7a73ace2f\" path=\"/s/a.jsonl\" messages=\"2\">\n"
    + "Quoted from an earlier conversation.\n\nUser: " + "y".repeat(2_000) + "\n</session-reference>";
  assert.equal(catalogFirstMessage(quoted), "see this\n\n#old chat");
  assert.equal(catalogFirstMessage("a".repeat(10_000)), "a".repeat(500));
  // A pair straddling the cut is dropped whole rather than left half.
  const straddled = catalogFirstMessage("a".repeat(499) + "😀" + "b");
  assert.equal(straddled, "a".repeat(499));
});
