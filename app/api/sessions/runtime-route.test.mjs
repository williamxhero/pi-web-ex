import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});
const { DELETE: deleteSession, GET: getSessionDetail, PATCH: renameSession } = await jiti.import("./[id]/route.ts");
const { GET: getSessionList } = await jiti.import("./route.ts");
const { GET: getRunningSessions } = await jiti.import("../agent/running/route.ts");
const { POST: sendAgentCommand } = await jiti.import("../agent/[id]/route.ts");
const { GET: getAgentEvents } = await jiti.import("../agent/[id]/events/route.ts");
const { GET: getSessionState } = await jiti.import("./[id]/state/route.ts");
const {
  cacheSessionPath,
  invalidateSessionPathCache,
  invalidateSessionListCache,
} = await jiti.import("../../../lib/session-reader.ts");
const { SessionManager } = await jiti.import("@earendil-works/pi-coding-agent");
const { createSideSession } = await jiti.import("../../../lib/session-fork.ts");
const {
  readSessionUiState,
  resetSessionUiStateCacheForTests,
  updateSessionUiState,
} = await jiti.import("../../../lib/session-ui-state.ts");

test("list versions expose idle session creation, rename and deletion to other windows", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-list-sync-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  invalidateSessionListCache();
  let sessionId;
  t.after(async () => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    if (sessionId) invalidateSessionPathCache(sessionId);
    invalidateSessionListCache();
    await rm(dir, { recursive: true, force: true });
  });
  const list = async () => {
    const response = await getSessionList(new Request("http://localhost/api/sessions"));
    assert.equal(response.status, 200);
    return response.json();
  };
  const initial = await list();
  assert.deepEqual(initial.sessions, []);

  const manager = SessionManager.create(dir);
  manager.appendMessage({ role: "user", content: "Cross-window search fixture", timestamp: Date.now() });
  manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "Already finished" }], timestamp: Date.now() });
  sessionId = manager.getSessionId();
  invalidateSessionListCache();
  const created = await list();
  assert.ok(created.sessionListVersion > initial.sessionListVersion);
  assert.equal(created.sessions[0].id, sessionId);
  assert.deepEqual(created.runningSessionIds, []);

  const context = { params: Promise.resolve({ id: sessionId }) };
  const url = `http://localhost/api/sessions/${sessionId}`;
  const renamed = await renameSession(new Request(url, { method: "PATCH", body: JSON.stringify({ name: "Renamed elsewhere" }) }), context);
  assert.equal(renamed.status, 200);
  const poll = await (await getRunningSessions()).json();
  assert.deepEqual(poll.runningSessionIds, []);
  assert.deepEqual(poll.awaitingInputSessionIds, [], "the sidebar's awaiting-input badge reads the same poll");
  assert.ok(poll.sessionListVersion > created.sessionListVersion);
  const updated = await list();
  assert.equal(updated.sessionListVersion, poll.sessionListVersion);
  assert.equal(updated.sessions[0].name, "Renamed elsewhere");
  assert.equal((await list()).sessionListVersion, poll.sessionListVersion, "reads must not create a refresh loop");

  assert.equal((await deleteSession(new Request(url, { method: "DELETE" }), context)).status, 200);
  const deleted = await list();
  assert.ok(deleted.sessionListVersion > updated.sessionListVersion);
  assert.deepEqual(deleted.sessions, []);
  assert.equal((await (await getRunningSessions()).json()).sessionListVersion, deleted.sessionListVersion);
});

test("session detail distinguishes an empty pin from a profile or side chat with no tools", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-tool-policy-"));
  const ids = [];
  t.after(async () => {
    for (const id of ids) invalidateSessionPathCache(id);
    await rm(dir, { recursive: true, force: true });
  });
  for (const variant of ["empty pin", "cleared pin", "profile with extensions", "profile without resources", "side chat", "side chat with empty pin"]) {
    const manager = SessionManager.create(dir, dir);
    const id = manager.getSessionId();
    ids.push(id);
    cacheSessionPath(id, manager.getSessionFile());
    if (variant.startsWith("profile")) {
      manager.appendCustomEntry("pi-web:subagent", {
        version: 1, parentSessionId: "parent", parentSessionPath: join(dir, "parent.jsonl"), profile: "Review", description: "Check docs",
        resourceSnapshot: { version: 1, tools: [], appendSystemPrompt: [], loadSkills: false, loadExtensions: variant === "profile with extensions" },
      });
    }
    if (variant.startsWith("side chat")) {
      manager.appendCustomEntry("pi-web:side", { version: 1, parentSessionId: "parent", createdAt: new Date(0).toISOString() });
    }
    if (variant.endsWith("pin")) manager.appendCustomEntry("pi-web:tool-selection", { version: 1, tools: [] });
    if (variant === "cleared pin") manager.appendCustomEntry("pi-web:tool-selection", { version: 1, cleared: true });
    manager.appendMessage({ role: "user", content: "Saved conversation", timestamp: 1 });
    const response = await getSessionDetail(new Request(`http://localhost/api/sessions/${id}?tree=summary`), { params: Promise.resolve({ id }) });
    assert.equal(response.status, 200, variant);
    const detail = await response.json();
    assert.deepEqual(detail.toolNames, variant === "cleared pin" || variant === "side chat" ? undefined : [], variant);
    assert.equal(detail.chatOnly, ["empty pin", "profile without resources", "side chat with empty pin"].includes(variant), variant);
  }
});

test("side chat detail reports inherited conversation without counting it as own usage", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-side-conversation-"));
  const parent = SessionManager.create(dir, dir);
  t.after(async () => {
    invalidateSessionPathCache(parent.getSessionId());
    await rm(dir, { recursive: true, force: true });
  });
  parent.appendMessage({ role: "user", content: "Inherited question", timestamp: 1 });
  const answer = parent.appendMessage({ role: "assistant", content: [{ type: "text", text: "Inherited answer" }], timestamp: 2 });
  parent.appendCompaction("Earlier exchange summarized", answer, 100);
  const side = createSideSession(parent.getSessionFile());
  t.after(() => invalidateSessionPathCache(side.sessionId));
  cacheSessionPath(parent.getSessionId(), parent.getSessionFile());
  cacheSessionPath(side.sessionId, side.path);

  const open = async (tail) => {
    const response = await getSessionDetail(new Request(`http://localhost/api/sessions/${side.sessionId}?tree=summary&tail=${tail}`), { params: Promise.resolve({ id: side.sessionId }) });
    assert.equal(response.status, 200);
    return response.json();
  };
  const detail = await open(50);
  assert.equal(detail.info.relation.kind, "side");
  assert.ok(detail.context.messages.some(({ role }) => role === "user"));
  assert.equal(detail.stats.userMessages, 0);
  assert.equal(detail.stats.assistantMessages, 0);
  assert.equal(detail.hasConversation, true);
  const bounded = await open(1);
  assert.equal(bounded.context.messages.some(({ role }) => role === "user" || role === "assistant"), false);
  assert.equal(bounded.hasConversation, true, "it is not derived from the bounded page");
});

test("the running poll identifies live sessions confirmed to auto-continue even if only their child is running", async (t) => {
  const previousRegistry = globalThis.__piSessions;
  t.after(() => { globalThis.__piSessions = previousRegistry; });
  const status = (text) => [{ key: "loop-to-done", text }];
  const enabled = "● 自动续跑：已开启";
  let liveStatus = status(enabled);
  const wrapper = (text, overrides = {}) => ({
    isAlive: () => true,
    isRunning: () => true,
    isAwaitingInput: () => false,
    isChatOnly: () => false,
    hasSuppressedCompletionNotifications: () => false,
    getExtensionStatuses: () => status(text),
    ...overrides,
  });
  globalThis.__piSessions = new Map([
    ["registered-key", wrapper(enabled, { sessionId: "on", getExtensionStatuses: () => liveStatus })],
    ["off", wrapper("○ 自动续跑：已关闭")],
    ["blocked", wrapper("■ 自动续跑：硬阻塞")],
    ["completed", wrapper("✓ 自动续跑：已完成")],
    ["unknown", wrapper("unrecognized")],
    ["unreported", wrapper(enabled, { getExtensionStatuses: () => [] })],
    ["legacy", wrapper(enabled, { getExtensionStatuses: undefined })],
    ["chat-only", wrapper(enabled, { isChatOnly: () => true })],
    ["closing", wrapper(enabled, { isAlive: () => false })],
    ["idle-root", wrapper(enabled, { isRunning: () => false })],
    ["running-child", wrapper("○ 自动续跑：已关闭")],
  ]);

  const poll = async () => (await (await getRunningSessions()).json());
  const initial = await poll();
  assert.deepEqual(initial.runningSessionIds, ["on", "off", "blocked", "completed", "unknown", "unreported", "legacy", "chat-only", "closing", "running-child"]);
  assert.deepEqual(initial.autoContinueSessionIds, ["on", "idle-root"]);

  liveStatus = status("■ 自动续跑：手动停止");
  const stopped = await poll();
  assert.deepEqual(stopped.runningSessionIds, initial.runningSessionIds);
  assert.deepEqual(stopped.autoContinueSessionIds, ["idle-root"]);
});

test("an idle stream reconnects to both same-id Chat-only replacements", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-pin-reconnect-"));
  const previousEnv = process.env;
  process.env = { ...previousEnv, PI_CODING_AGENT_DIR: dir, PI_OFFLINE: "1", PI_WEB_DISABLE_MCP: "1" };
  t.after(() => { process.env = previousEnv; });
  await writeFile(join(dir, "auth.json"), "{}");
  const manager = SessionManager.create(dir, dir);
  manager.appendMessage({ role: "user", content: "Saved conversation", timestamp: 1 });
  manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "Saved answer" }], timestamp: 2 });
  const id = manager.getSessionId();
  const url = `http://localhost/api/agent/${id}`;
  const params = { params: Promise.resolve({ id }) };
  cacheSessionPath(id, manager.getSessionFile());
  t.after(async () => {
    await globalThis.__piSessions?.get(id)?.shutdown();
    invalidateSessionPathCache(id);
    await rm(dir, { recursive: true, force: true });
  });
  const expectClosed = async (reader) => {
    // session_start can still be binding when the first snapshot is published.
    while (!(await reader.read()).done) { /* drain startup notices */ }
  };
  const attach = async () => {
    const response = await getAgentEvents(new Request(`${url}/events`, { signal: AbortSignal.timeout(15_000) }), params);
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    t.after(() => reader.cancel());
    await reader.read(); // transport
    const { value } = await reader.read();
    const connected = JSON.parse(new TextDecoder().decode(value).slice(6));
    assert.equal(connected.type, "connected");
    assert.equal(connected.sessionId, id);
    assert.equal(connected.isStreaming, false);
    return { reader, policy: connected.toolPolicy };
  };
  const change = async (selection) => {
    const response = await sendAgentCommand(new Request(url, { method: "POST", body: JSON.stringify({ type: "set_tools", ...selection }) }), params);
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).data, { sessionId: id, recreated: true });
  };

  const first = await attach();
  assert.deepEqual(first.policy, { chatOnly: false });
  await change({ toolNames: [] });
  await expectClosed(first.reader);
  const chatOnly = await attach();
  assert.deepEqual(chatOnly.policy, { chatOnly: true, toolNames: [] });
  await change({});
  await expectClosed(chatOnly.reader);
  assert.deepEqual((await attach()).policy, { chatOnly: false });
});

test("a successful reload of a legacy wrapper reconnects only its streams to resnapshot removed statuses", async (t) => {
  const previousRegistry = globalThis.__piSessions;
  t.after(() => { globalThis.__piSessions = previousRegistry; });
  const fixture = (id) => {
    let statuses = [{ key: "loop-to-done", text: "● 自动续跑：已开启" }];
    const url = `http://localhost/api/agent/${id}`;
    const params = { params: Promise.resolve({ id }) };
    const wrapper = {
      isAlive: () => true,
      isStreaming: false,
      onEvent: () => () => {},
      getExtensionStatuses: () => statuses,
      send: async ({ type }) => {
        assert.equal(type, "reload");
        statuses = []; // Pre-hot-reload wrappers silently cleared their table.
        return { success: true };
      },
    };
    return {
      wrapper,
      async open() {
        const response = await getAgentEvents(new Request(`${url}/events`), params);
        const reader = response.body.getReader();
        t.after(() => reader.cancel().catch(() => {}));
        await reader.read(); // transport
        const { value } = await reader.read();
        return { reader, connected: JSON.parse(new TextDecoder().decode(value).slice(6)) };
      },
      reload: () => sendAgentCommand(new Request(url, { method: "POST", body: JSON.stringify({ type: "reload" }) }), params),
    };
  };
  const legacy = fixture("legacy-reload"), other = fixture("other-reload");
  globalThis.__piSessions = new Map([["legacy-reload", legacy.wrapper], ["other-reload", other.wrapper]]);
  const first = await legacy.open();
  const unrelated = await other.open();
  assert.equal(first.connected.extensionStatuses.length, 1, "the old TS-private accessor was runtime-present");
  assert.equal((await legacy.reload()).status, 200);
  const outcome = await Promise.race([
    first.reader.closed.then(() => "closed", (error) => error.message),
    new Promise((resolve) => setImmediate(() => resolve("still open"))),
  ]);
  assert.match(outcome, /reload/i);
  assert.deepEqual((await legacy.open()).connected.extensionStatuses, []);
  assert.equal(unrelated.connected.extensionStatuses.length, 1);
  // An errored unrelated stream would reject cancel().
  await unrelated.reader.cancel();
});

test("the running poll carries the sidebar state revision and deleting a session forgets its pins", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-ui-state-delete-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  invalidateSessionListCache();
  resetSessionUiStateCacheForTests();
  let sessionId;
  t.after(async () => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    if (sessionId) invalidateSessionPathCache(sessionId);
    invalidateSessionListCache();
    resetSessionUiStateCacheForTests();
    await rm(dir, { recursive: true, force: true });
  });
  const revision = async () => (await (await getRunningSessions()).json()).sessionUiStateRevision;
  assert.equal(await revision(), 0);

  const manager = SessionManager.create(dir);
  manager.appendMessage({ role: "user", content: "Pinned then deleted", timestamp: Date.now() });
  manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "ok" }], timestamp: Date.now() });
  sessionId = manager.getSessionId();
  invalidateSessionListCache();
  await updateSessionUiState({ action: "set", ids: [sessionId, "other-session"], pinned: true });
  assert.equal(await revision(), 1);

  const response = await deleteSession(
    new Request(`http://localhost/api/sessions/${sessionId}`, { method: "DELETE" }),
    { params: Promise.resolve({ id: sessionId }) },
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.deepEqual(Object.keys(readSessionUiState().sessions), ["other-session"]);
  assert.equal(await revision(), 2);
});

// Next compresses responses itself and, from 16.4.6, drops a handler's own
// Content-Encoding, so a body the handler gzips goes out gzipped twice (#1729).
test("session listing leaves compression to Next when the client accepts gzip", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-list-encoding-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  invalidateSessionListCache();
  t.after(async () => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    invalidateSessionListCache();
    await rm(dir, { recursive: true, force: true });
  });

  // The list carries at most 500 characters of each first message, so a few
  // sessions make the body larger than any compression threshold.
  const firstMessage = "compressible session content ".repeat(500);
  for (let index = 0; index < 4; index++) {
    const manager = SessionManager.create(dir);
    manager.appendMessage({ role: "user", content: firstMessage, timestamp: Date.now() });
    manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "done" }], timestamp: Date.now() });
  }
  invalidateSessionListCache();

  const response = await getSessionList(new Request("http://localhost/api/sessions", {
    headers: { "Accept-Encoding": "gzip" },
  }));

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Content-Encoding"), null);
  const payload = await response.json();
  assert.equal(payload.sessions.length, 4);
  assert.equal(payload.sessions[0].firstMessage, firstMessage.slice(0, 500));
});

test("deleting an unpersisted session shuts down its runtime and invalidates caches", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-delete-empty-"));
  const previousRegistry = globalThis.__piSessions;
  const ids = [];
  globalThis.__piSessions = new Map();
  t.after(async () => {
    globalThis.__piSessions = previousRegistry;
    for (const id of ids) invalidateSessionPathCache(id);
    invalidateSessionListCache();
    await rm(dir, { recursive: true, force: true });
  });

  for (const persistOnShutdown of [false, true]) {
    const manager = SessionManager.create(dir, dir);
    const id = manager.getSessionId();
    const filePath = manager.getSessionFile();
    ids.push(id);
    await assert.rejects(readFile(filePath), { code: "ENOENT" });
    cacheSessionPath(id, filePath);
    let shutdownCalled = false;
    globalThis.__piSessions.set(id, {
      isRunning: () => false,
      isAwaitingInput: () => false,
      shutdown: async () => {
        shutdownCalled = true;
        if (persistOnShutdown) await writeFile(filePath, JSON.stringify(manager.getHeader()));
        globalThis.__piSessions.delete(id);
      },
    });
    const before = (await (await getRunningSessions()).json()).sessionListVersion;
    const response = await deleteSession(
      new Request(`http://localhost/api/sessions/${id}`, { method: "DELETE" }),
      { params: Promise.resolve({ id }) },
    );

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
    assert.equal(shutdownCalled, true);
    assert.equal(globalThis.__piSessions.has(id), false);
    assert.equal(globalThis.__piSessionPathCache.has(id), false);
    assert.equal([...globalThis.__piPathToSessionIdCache.values()].includes(id), false);
    assert.ok((await (await getRunningSessions()).json()).sessionListVersion > before);
    await assert.rejects(readFile(filePath), { code: "ENOENT" });
  }
});

test("deleting a session removes all persisted subagent descendants", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-delete-reparent-"));
  const grandparentPath = join(dir, "grandparent.jsonl");
  const parentPath = join(dir, "parent.jsonl");
  const childPath = join(dir, "child.jsonl");
  const grandchildPath = join(dir, "grandchild.jsonl");
  const parentId = "delete-reparent-parent";
  const childId = "delete-reparent-child";
  const grandchildId = "delete-reparent-grandchild";
  const header = (id, parentSession) => JSON.stringify({
    type: "session",
    version: 3,
    id,
    timestamp: "2026-01-01T00:00:00.000Z",
    cwd: dir,
    ...(parentSession ? { parentSession } : {}),
  });
  await writeFile(grandparentPath, `${header("delete-reparent-grandparent")}\n`);
  await writeFile(parentPath, `${header(parentId, grandparentPath)}\n`);
  await writeFile(childPath, [
    header(childId, parentPath),
    JSON.stringify({
      type: "custom",
      customType: "pi-web:subagent",
      id: "meta",
      parentId: null,
      timestamp: "2026-01-01T00:00:00.000Z",
      data: {
        version: 1,
        parentSessionId: parentId,
        parentSessionPath: parentPath,
        profile: "Explore",
        description: "Inspect parser",
      },
    }),
    "",
  ].join("\n"));
  await writeFile(grandchildPath, [
    header(grandchildId, childPath),
    JSON.stringify({
      type: "custom",
      customType: "pi-web:subagent",
      id: "grandchild-meta",
      parentId: null,
      timestamp: "2026-01-01T00:00:00.000Z",
      data: {
        version: 1,
        parentSessionId: childId,
        parentSessionPath: childPath,
        profile: "Review",
        description: "Review parser",
      },
    }),
    "",
  ].join("\n"));
  cacheSessionPath(parentId, parentPath);
  t.after(async () => {
    invalidateSessionPathCache(parentId);
    await rm(dir, { recursive: true, force: true });
  });

  const response = await deleteSession(
    new Request(`http://localhost/api/sessions/${parentId}`, { method: "DELETE" }),
    { params: Promise.resolve({ id: parentId }) },
  );

  assert.equal(response.status, 200);
  await assert.rejects(readFile(parentPath), { code: "ENOENT" });
  await assert.rejects(readFile(childPath), { code: "ENOENT" });
  await assert.rejects(readFile(grandchildPath), { code: "ENOENT" });
});

test("live detail and state routes work without a persisted JSONL file", async (t) => {
  const previousRegistry = globalThis.__piSessions;
  const id = "live-route-test";
  const timestamp = "2026-08-12T01:02:03.000Z";
  const entry = {
    type: "message",
    id: "u1",
    parentId: null,
    timestamp,
    message: { role: "user", content: "hello live" },
  };
  const sessionManager = {
    getHeader: () => ({ type: "session", id, cwd: "/tmp", timestamp }),
    getEntries: () => [entry],
    getLeafId: () => entry.id,
    getTree: () => [],
    getSessionName: () => undefined,
    getSessionFile: () => `/tmp/pi-web-live-route-not-persisted-${process.pid}.jsonl`,
  };
  globalThis.__piSessions = new Map([[id, {
    isAlive: () => true,
    isRunning: () => true,
    inner: { sessionManager },
    sessionFile: sessionManager.getSessionFile(),
    sessionId: id,
    cwd: "/tmp",
    send: async () => ({ isStreaming: true }),
  }]]);
  t.after(() => {
    globalThis.__piSessions = previousRegistry;
  });

  const routeContext = { params: Promise.resolve({ id }) };
  const detailResponse = await getSessionDetail(
    new Request(`http://localhost/api/sessions/${id}`),
    routeContext,
  );
  const stateResponse = await getSessionState(
    new Request(`http://localhost/api/sessions/${id}/state`),
    routeContext,
  );
  const detail = await detailResponse.json();

  assert.equal(detailResponse.status, 200);
  assert.equal(detail.info.transient, true);
  assert.equal(detail.info.projectRoot, "/tmp");
  assert.equal(typeof detail.info.projectKey, "string");
  assert.deepEqual(detail.context.messages.map((message) => message.content), ["hello live"]);
  assert.equal(stateResponse.status, 200);
  assert.deepEqual(await stateResponse.json(), {
    running: true,
    state: { isStreaming: true },
  });
});

test("session detail leaves compression to Next when the client accepts gzip", async (t) => {
  const previousRegistry = globalThis.__piSessions;
  const id = "live-route-encoding-test";
  const timestamp = "2026-09-05T00:00:00.000Z";
  const firstMessage = "large session detail content ".repeat(500);
  const entry = {
    type: "message",
    id: "u1",
    parentId: null,
    timestamp,
    message: { role: "user", content: firstMessage },
  };
  const sessionManager = {
    getHeader: () => ({ type: "session", id, cwd: "/tmp", timestamp }),
    getEntries: () => [entry],
    getLeafId: () => entry.id,
    getTree: () => [],
    getSessionName: () => undefined,
    getSessionFile: () => `/tmp/pi-web-live-route-encoding-${process.pid}.jsonl`,
  };
  globalThis.__piSessions = new Map([[id, {
    isAlive: () => true,
    isRunning: () => false,
    inner: { sessionManager },
    sessionFile: sessionManager.getSessionFile(),
    sessionId: id,
    cwd: "/tmp",
  }]]);
  t.after(() => {
    globalThis.__piSessions = previousRegistry;
  });

  const response = await getSessionDetail(
    new Request(`http://localhost/api/sessions/${id}`, {
      headers: { "Accept-Encoding": "gzip" },
    }),
    { params: Promise.resolve({ id }) },
  );

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Content-Encoding"), null);
  const payload = await response.json();
  assert.equal(payload.info.firstMessage, firstMessage);
});
