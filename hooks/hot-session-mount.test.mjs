import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createJiti } from "jiti";

const shim = fileURLToPath(new URL("./__fixtures__/react-hook-shim.mjs", import.meta.url));
const jiti = createJiti(import.meta.url, { tsconfigPaths: true, alias: { react: shim } });
const { renderHook } = await import(pathToFileURL(shim).href);
const { useAgentSession } = await jiti.import("./useAgentSession.ts");
const { setSessionViewSnapshot, getSessionViewSnapshot, clearSessionViewCache } = await jiti.import("@/lib/session-view-cache");

const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(setImmediate); };
const user = (content) => ({ role: "user", content, timestamp: 1 });
const context = (message, id) => ({ messages: [user(message)], entryIds: [id], oldestEntryId: id, hasMore: false, turnsBefore: 0, model: null, thinkingLevel: "off" });

test("a warm first render and independent state read survive a delayed unchanged reply", async (t) => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  globalThis.document = Object.assign(new EventTarget(), { visibilityState: "visible" });
  globalThis.window = new EventTarget();
  globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
  globalThis.cancelAnimationFrame = clearTimeout;
  globalThis.EventSource = class { readyState = 0; close() { this.readyState = 2; } };
  const settled = context("External saved message", "new");
  setSessionViewSnapshot({ sessionId: "warm", revision: "disk-b", diskRevision: "disk-b", leafId: "new", loadedEntryIds: ["new"], ...settled });
  const delayed = Promise.withResolvers();
  const requests = [];
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(input, "http://localhost");
    requests.push(url);
    if (url.pathname === "/api/sessions/warm") return delayed.promise;
    if (url.pathname === "/api/sessions/warm/state") return Response.json({ running: false });
    return Response.json({ success: true, data: null, modelList: [] });
  });
  const hook = renderHook(useAgentSession, { session: { id: "warm", cwd: "/project", path: "/warm.jsonl", name: "Warm" }, newSessionCwd: null, newSessionDraftKey: null, t: (key) => key });
  t.after(() => {
    hook.unmount();
    clearSessionViewCache();
    mock.timers.reset();
  });
  assert.equal(hook.result.loading, false);
  assert.deepEqual(hook.result.entryIds, ["new"]);
  await settle();
  hook.flush();
  assert.ok(requests.some((url) => url.pathname === "/api/sessions/warm/state"));
  const check = requests.find((url) => url.pathname === "/api/sessions/warm");
  assert.equal(check.searchParams.get("ifDiskRevision"), "disk-b");
  assert.equal(check.searchParams.get("force"), null);
  delayed.resolve(new Response(null, { status: 204 }));
  await settle();
  hook.flush();
  assert.deepEqual(hook.result.entryIds, ["new"]);
});

test("switching away after sending and reopening a warm session shows the prompt before the agent replies", async (t) => {
  globalThis.document = Object.assign(new EventTarget(), { visibilityState: "visible" });
  globalThis.window = new EventTarget();
  globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
  globalThis.cancelAnimationFrame = clearTimeout;
  const sources = new Map();
  globalThis.EventSource = class {
    readyState = 0;
    constructor(url) { sources.set(new URL(url, "http://localhost").pathname, this); }
    emit(event) { this.readyState = 1; this.onmessage?.({ data: JSON.stringify(event) }); }
    close() { this.readyState = 2; }
  };
  const base = context("Previous message", "base");
  const sent = user("Sent before switching away");
  const answer = { role: "assistant", content: [{ type: "text", text: "Received before leaving" }], timestamp: 2 };
  const committed = { ...base, messages: [...base.messages, sent, answer], entryIds: ["base", "sent", "answer"] };
  setSessionViewSnapshot({ sessionId: "warm", revision: "disk-a", diskRevision: "disk-a", leafId: "base", loadedEntryIds: ["base"], ...base });
  const liveRead = Promise.withResolvers();
  let promptCount = 0;
  let returnOldHistory = false;
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input, "http://localhost");
    if (url.pathname === "/api/agent/warm" && init?.body && JSON.parse(init.body).type === "prompt") promptCount++;
    if (url.pathname === "/api/sessions/warm") {
      if (promptCount === 0) return new Response(null, { status: 204 });
      if (returnOldHistory) return Response.json({ sessionId: "warm", leafId: "base", snapshotRevision: "before-delivery", treeFormat: "summary", context: base });
      // Applying the runtime read must work even after the state endpoint and
      // the SSE handshake both told the hook the session is busy.
      await liveRead.promise;
      return Response.json({ sessionId: "warm", leafId: "sent", snapshotRevision: "runtime-sent", diskRevision: null, preservesLeaf: true, context: committed });
    }
    if (url.pathname === "/api/sessions/warm/state") return Response.json(promptCount ? { running: true, state: { isStreaming: true, isPromptRunning: true } } : { running: false });
    if (url.pathname === "/api/sessions/other") return Response.json({ sessionId: "other", leafId: "other", context: context("Other session", "other") });
    return Response.json({ success: true, data: null, modelList: [] });
  });
  const mount = (id) => renderHook(useAgentSession, { session: { id, cwd: "/project", path: `/${id}.jsonl` }, newSessionCwd: null, newSessionDraftKey: null, t: (key) => key });
  let hook = mount("warm");
  t.after(() => { liveRead.resolve(); hook.unmount(); clearSessionViewCache(); });
  sources.get("/api/agent/warm/events").emit({ type: "connected", isStreaming: false });
  await settle();
  hook.flush();
  await hook.result.handleSend(sent.content);
  hook.flush();
  assert.ok(hook.result.messages.some((message) => message.content === sent.content));
  // Receipt and the switch can be batched before React commits another render.
  sources.get("/api/agent/warm/events").emit({ type: "message_end", message: answer });
  hook.unmount();
  hook = mount("other");
  await settle();
  hook.flush();
  assert.deepEqual(hook.result.entryIds, ["other"]);
  hook.unmount();

  hook = mount("warm");
  assert.deepEqual(hook.result.messages.map((m) => m.content), ["Previous message", sent.content, answer.content], "first render keeps sent and received messages before any response");
  assert.equal(hook.result.visibleAgentPhase?.kind, "waiting_model", "first render keeps the waiting indicator");
  hook.unmount();
  returnOldHistory = true;
  hook = mount("warm");
  await settle();
  hook.flush();
  assert.deepEqual(hook.result.messages.map((m) => m.content), ["Previous message", sent.content, answer.content], "a history read ending before the sent message cannot retract it");
  hook.unmount();
  returnOldHistory = false;
  hook = mount("warm");
  assert.deepEqual(hook.result.messages.map((m) => m.content), ["Previous message", sent.content, answer.content], "a second switch while reads are pending keeps both messages");
  sources.get("/api/agent/warm/events").emit({ type: "connected", isStreaming: true });
  await settle();
  hook.flush();
  assert.equal(hook.result.agentRunning, true);
  assert.equal(hook.result.visibleAgentPhase?.kind, "waiting_model", "the history request does not hide the known wait");
  liveRead.resolve();
  await settle();
  hook.flush();
  assert.equal(promptCount, 1);
  assert.deepEqual(hook.result.entryIds, ["base", "sent", "answer"], "the server history replaces each displayed row once");
  assert.equal(hook.result.messages.filter((message) => message.content === sent.content).length, 1);
  assert.equal(hook.result.agentRunning, true);
});

test("switching sessions restores the queue immediately and takes the current queue from the stream", async (t) => {
  globalThis.document = Object.assign(new EventTarget(), { visibilityState: "visible" });
  globalThis.window = new EventTarget();
  globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
  globalThis.cancelAnimationFrame = clearTimeout;
  const sources = [];
  globalThis.EventSource = class {
    readyState = 0;
    constructor() { sources.push(this); }
    emit(event) { this.readyState = 1; this.onmessage?.({ data: JSON.stringify(event) }); }
    close() { this.readyState = 2; }
  };
  const queued = { steering: ["Next step"], followUp: ["After the turn"] };
  const empty = { steering: [], followUp: [] };
  const stateRead = Promise.withResolvers();
  const oldStatus = Promise.withResolvers();
  const base = context("Previous message", "base");
  setSessionViewSnapshot({ sessionId: "warm", revision: "disk-a", diskRevision: "disk-a", leafId: "base", loadedEntryIds: ["base"], ...base });
  t.mock.method(globalThis, "fetch", async (input) => {
    const { pathname } = new URL(input, "http://localhost");
    if (pathname === "/api/sessions/warm") return new Response(null, { status: 204 });
    if (pathname === "/api/sessions/warm/state") return Response.json(await stateRead.promise);
    if (pathname === "/api/agent/warm") return Response.json(await oldStatus.promise);
    return Response.json({ success: true, data: null, modelList: [] });
  });
  const mount = (id) => renderHook(useAgentSession, { session: { id, cwd: "/project", path: `/${id}.jsonl` }, newSessionCwd: null, newSessionDraftKey: null, t: (key) => key });
  let hook = mount("warm");
  t.after(() => { hook.unmount(); clearSessionViewCache(); });
  sources.at(-1).emit({ type: "connected", isStreaming: true, queuedMessages: empty });
  sources.at(-1).emit({ type: "queue_update", ...queued });
  // The switch may happen in the same batch as the last queue event.
  hook.unmount();
  hook = mount("other");
  assert.deepEqual(hook.result.queuedMessages, empty);
  hook.unmount();
  hook = mount("warm");
  assert.deepEqual(hook.result.queuedMessages, queued, "first render needs neither a state reply nor a stream");
  hook.unmount();
  hook = mount("warm");
  assert.deepEqual(hook.result.queuedMessages, queued, "another switch before reconnect keeps the queue");

  const current = { steering: [], followUp: ["Queued while away"] };
  sources.at(-1).emit({ type: "connected", isStreaming: true, queuedMessages: current });
  stateRead.resolve({ running: true, state: { isStreaming: true, queuedMessages: queued } });
  await settle();
  hook.flush();
  assert.deepEqual(hook.result.queuedMessages, current, "the connection wins over a delayed mount read");

  sources.at(-1).emit({ type: "agent_end" });
  sources.at(-1).emit({ type: "queue_update", ...empty });
  oldStatus.resolve({ running: true, state: { queuedMessages: current } });
  await settle();
  hook.flush();
  assert.deepEqual(hook.result.queuedMessages, empty, "a delayed status response cannot restore a consumed prompt");

  sources.at(-1).emit({ type: "queue_update", ...queued });
  hook.unmount();
  hook = mount("warm");
  sources.at(-1).emit({ type: "connected", isStreaming: false, queuedMessages: empty });
  await settle();
  hook.flush();
  assert.deepEqual(hook.result.queuedMessages, empty, "an empty connection snapshot clears a queue consumed while away");
});

test("stream attachment catches a prompt committed after the warm mount's unchanged check", async (t) => {
  globalThis.document = Object.assign(new EventTarget(), { visibilityState: "visible" });
  globalThis.window = new EventTarget();
  globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
  globalThis.cancelAnimationFrame = clearTimeout;
  let connect;
  globalThis.EventSource = class {
    readyState = 0;
    constructor() { connect = () => this.onmessage?.({ data: JSON.stringify({ type: "connected", isStreaming: true }) }); }
    close() { this.readyState = 2; }
  };
  const base = context("Previous message", "base");
  const sent = user("Committed in the reconnect gap");
  let reads = 0;
  setSessionViewSnapshot({ sessionId: "warm", revision: "disk-a", diskRevision: "disk-a", leafId: "base", loadedEntryIds: ["base"], ...base });
  t.mock.method(globalThis, "fetch", async (input) => {
    const { pathname } = new URL(input, "http://localhost");
    if (pathname === "/api/sessions/warm") {
      if (++reads === 1) return new Response(null, { status: 204 });
      return Response.json({ sessionId: "warm", leafId: "sent", snapshotRevision: "runtime-sent", diskRevision: null, preservesLeaf: true, context: { ...base, messages: [...base.messages, sent], entryIds: ["base", "sent"] } });
    }
    if (pathname === "/api/sessions/warm/state") return Response.json({ running: false });
    return Response.json({ success: true, data: null, modelList: [] });
  });
  const hook = renderHook(useAgentSession, { session: { id: "warm", cwd: "/project", path: "/warm.jsonl" }, newSessionCwd: null, newSessionDraftKey: null, t: (key) => key });
  t.after(() => { hook.unmount(); clearSessionViewCache(); });
  await settle();
  hook.flush();
  assert.equal(reads, 1);
  assert.deepEqual(hook.result.entryIds, ["base"]);
  connect();
  await settle();
  hook.flush();
  assert.equal(reads, 2, "the connection checks again after the prompt crossed the gap");
  assert.deepEqual(hook.result.entryIds, ["base", "sent"]);
});

for (const scenario of ["saved scroll", "paged gap", "message before history", "saved runtime cache", "cold mount", "sibling branch"]) {
  test(`a warm live transcript reconciles ${scenario} without skipping committed entries`, async (t) => {
    globalThis.document = Object.assign(new EventTarget(), { visibilityState: "visible" });
    globalThis.window = new EventTarget();
    globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
    globalThis.cancelAnimationFrame = clearTimeout;
    const sources = [];
    globalThis.EventSource = class {
      readyState = 0;
      constructor() { sources.push(this); }
      emit(event) { this.readyState = 1; this.onmessage?.({ data: JSON.stringify(event) }); }
      close() { this.readyState = 2; }
    };
    const base = { ...context("Old visible anchor", "base"), hasMore: true };
    const sent = user("Committed user prompt");
    const answer = { role: "assistant", content: [{ type: "text", text: "Earlier assistant output" }], timestamp: 2 };
    const latestEvent = { role: "assistant", content: [{ type: "text", text: "Newest assistant output" }], timestamp: 3 };
    const sibling = scenario === "sibling branch";
    const gap = scenario === "paged gap";
    const cold = scenario === "cold mount";
    const race = scenario === "message before history" || scenario === "saved runtime cache" || cold;
    const diskRevision = scenario === "saved runtime cache" ? undefined : "disk-a";
    const committed = { ...base, messages: [...base.messages, sent, answer], entryIds: ["base", "sent", "answer"] };
    const withLatest = { ...committed, messages: [...committed.messages, latestEvent], entryIds: [...committed.entryIds, "latest"] };
    const oldRead = Promise.withResolvers();
    const requests = [];
    let serverAdvanced = false;
    if (!cold) setSessionViewSnapshot({ sessionId: "warm", revision: diskRevision ?? "old-runtime", diskRevision, leafId: "base", loadedEntryIds: ["base"], ...(sibling ? { historyView: "branch" } : {}), ...base });
    t.mock.method(globalThis, "fetch", async (input) => {
      const url = new URL(input, "http://localhost");
      if (url.pathname === "/api/sessions/warm") {
        requests.push(url);
        const advanced = serverAdvanced;
        if (race && !advanced) await oldRead.promise;
        const snapshot = advanced ? withLatest : committed;
        const leafId = snapshot.entryIds.at(-1);
        return Response.json({ sessionId: "warm", leafId, snapshotRevision: `runtime-${leafId}`, diskRevision: null, preservesLeaf: !sibling,
          context: gap ? { ...snapshot, messages: [answer], entryIds: ["answer"], oldestEntryId: "answer" } : snapshot });
      }
      if (url.pathname === "/api/sessions/warm/context") {
        assert.equal(url.searchParams.get("leafId"), "answer", "gap reads are pinned to the same branch");
        assert.equal(url.searchParams.get("before"), "answer");
        return Response.json({ leafId: "answer", context: { ...base, messages: [...base.messages, sent], entryIds: ["base", "sent"] } });
      }
      if (url.pathname === "/api/sessions/warm/state") return Response.json({ running: true, state: { isStreaming: true, isPromptRunning: true } });
      return Response.json({ success: true, data: null, modelList: [] });
    });
    const hook = renderHook(useAgentSession, { session: { id: "warm", cwd: "/project", path: "/warm.jsonl", name: "Warm" }, newSessionCwd: null, newSessionDraftKey: null, t: (key) => key, deferInitialScroll: !race && !sibling });
    t.after(() => { oldRead.resolve(); hook.unmount(); clearSessionViewCache(); });
    const flush = async () => { await settle(); hook.flush(); };
    const source = sources.at(-1);
    source.emit({ type: "connected", sessionId: "warm", isStreaming: true });
    await flush();
    if (race || sibling) {
      serverAdvanced = true;
      source.emit({ type: "message_end", message: latestEvent });
      await flush();
      assert.equal(hook.result.canShowLiveTail, cold, "defer live progress only until the initial transcript is complete and the branch is confirmed");
      if (cold) assert.deepEqual(hook.result.entryIds, withLatest.entryIds, "the fresh read can finish without waiting for the original cold GET");
      oldRead.resolve();
      await flush();
    }
    source.emit({ type: "tool_execution_start", toolCallId: "agent-result", toolName: "get_subagent_result", args: {} });
    await flush();
    if (sibling) {
      assert.deepEqual(hook.result.messages, base.messages, "a sibling branch must not receive the active branch's live messages");
      assert.deepEqual(hook.result.entryIds, ["base"]);
      assert.equal(hook.result.canShowLiveTail, false);
    } else {
      const expected = race ? withLatest : committed;
      assert.deepEqual(hook.result.entryIds, expected.entryIds, "saved user message and earlier output are filled in before the run ends");
      assert.deepEqual(hook.result.messages, expected.messages, "each persisted message appears once and in order");
      assert.equal(hook.result.historyCursor, "base", "the older scroll anchor is retained");
      assert.equal(hook.result.agentPhase?.kind, "running_tools");
      assert.equal(hook.result.canShowLiveTail, true);
      if (race) assert.ok(requests.length >= (cold ? 2 : 3), "an invalidated initial read is followed by a fresh one");
    }
  });
}

test("an explicitly selected branch paints on remount before a newer default tail arrives", async (t) => {
  globalThis.document = Object.assign(new EventTarget(), { visibilityState: "visible" });
  globalThis.window = new EventTarget();
  globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
  globalThis.cancelAnimationFrame = clearTimeout;
  globalThis.EventSource = class { readyState = 0; close() { this.readyState = 2; } };
  const firstCheck = Promise.withResolvers();
  const secondCheck = Promise.withResolvers();
  const settled = context("Default branch", "new");
  setSessionViewSnapshot({ sessionId: "warm", revision: "disk-b", diskRevision: "disk-b", leafId: "new", loadedEntryIds: ["new"], ...settled });
  const checks = [];
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(input, "http://localhost");
    if (url.pathname === "/api/sessions/warm") {
      checks.push(url);
      return (checks.length === 1 ? firstCheck : secondCheck).promise;
    }
    if (url.pathname === "/api/sessions/warm/context") return Response.json({ leafId: "other", context: context("Other branch", "other") });
    if (url.pathname === "/api/sessions/warm/state") return Response.json({ running: false });
    return Response.json({ success: true, data: null, modelList: [] });
  });
  const showBranches = Promise.withResolvers();
  const props = {
    session: { id: "warm", cwd: "/project", path: "/warm.jsonl", name: "Warm" }, newSessionCwd: null, newSessionDraftKey: null, t: (key) => key,
    onBranchDataChange: (_tree, _leaf, select) => showBranches.resolve(select),
  };
  const first = renderHook(useAgentSession, props);
  let reopened;
  t.after(() => { reopened?.unmount(); clearSessionViewCache(); });
  await (await showBranches.promise)("other");
  await settle();
  first.flush();
  assert.deepEqual(first.result.entryIds, ["other"]);
  first.unmount();
  assert.equal(getSessionViewSnapshot("warm").diskRevision, undefined, "ordinary context did not validate the new branch against disk-b");
  assert.equal(getSessionViewSnapshot("warm").revision, null, "the prior cache token cannot validate a different context");
  reopened = renderHook(useAgentSession, props);
  assert.equal(reopened.result.loading, false);
  assert.deepEqual(reopened.result.entryIds, ["other"]);
  assert.equal(checks[1]?.searchParams.get("preserveLeaf"), "other");
  assert.equal(checks[1]?.searchParams.get("ifDiskRevision"), null);
  secondCheck.resolve(Response.json({ sessionId: "warm", diskRevision: "disk-c", leafId: "newer", context: context("New default tail", "newer") }));
  await settle();
  reopened.flush();
  assert.deepEqual(reopened.result.entryIds, ["other"]);
  firstCheck.resolve(new Response(null, { status: 204 }));
});

test("re-entry can page back to the anchor without retaining the older message bodies", async (t) => {
  const latest = { ...context("Existing base", "base"), hasMore: true };
  setSessionViewSnapshot({ sessionId: "warm", revision: "disk-b", diskRevision: "disk-b", leafId: "base", loadedEntryIds: ["base"], ...latest });
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(input, "http://localhost");
    if (url.searchParams.get("before") === "base" && url.searchParams.get("leafId") === "base") {
      return Response.json({ context: context("Older anchor", "anchor") });
    }
    if (url.pathname === "/api/sessions/warm") return new Response(null, { status: 204 });
    return Response.json({ running: false });
  });
  const props = { session: { id: "warm", cwd: "/project", path: "/warm.jsonl", name: "Warm" }, newSessionCwd: null, newSessionDraftKey: null, t: (key) => key };
  const first = renderHook(useAgentSession, props);
  await first.result.loadContext("warm", "base", "base");
  first.flush();
  assert.deepEqual(first.result.entryIds, ["anchor", "base"]);
  first.unmount();
  const reopened = renderHook(useAgentSession, { ...props, deferInitialScroll: true });
  t.after(() => { reopened.unmount(); clearSessionViewCache(); });
  assert.deepEqual(reopened.result.entryIds, ["base"]);
  await reopened.result.loadContext("warm", reopened.result.activeLeafId, reopened.result.historyCursor);
  reopened.flush();
  assert.deepEqual(reopened.result.entryIds, ["anchor", "base"]);
});

test("an unverified absence preserves the saved branch until the next foreground check", async (t) => {
  globalThis.document = Object.assign(new EventTarget(), { visibilityState: "visible" });
  globalThis.window = new EventTarget();
  globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
  globalThis.cancelAnimationFrame = clearTimeout;
  globalThis.EventSource = class { readyState = 0; close() { this.readyState = 2; } };
  setSessionViewSnapshot({ sessionId: "warm", revision: "disk-b", diskRevision: "disk-b", leafId: "other", historyView: "branch", loadedEntryIds: ["other"], ...context("Saved branch", "other") });
  const checks = [];
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(input, "http://localhost");
    if (url.pathname === "/api/sessions/warm") {
      checks.push(url);
      return Response.json({ sessionId: "warm", diskRevision: checks.length === 1 ? null : "disk-c", requestedLeafExists: false, leafId: "new", context: context("Default branch", "new") });
    }
    if (url.pathname === "/api/sessions/warm/state") return Response.json({ running: false });
    return Response.json({ success: true, data: null, modelList: [] });
  });
  const hook = renderHook(useAgentSession, { session: { id: "warm", cwd: "/project", path: "/warm.jsonl", name: "Warm" }, newSessionCwd: null, newSessionDraftKey: null, t: (key) => key });
  t.after(() => { hook.unmount(); clearSessionViewCache(); });
  await settle();
  hook.flush();
  assert.deepEqual(hook.result.entryIds, ["other"]);
  assert.equal(hook.result.activeLeafId, "other");
  assert.equal(getSessionViewSnapshot("warm").historyView, "branch");
  window.dispatchEvent(new Event("online"));
  await settle();
  hook.flush();
  assert.equal(checks[1]?.searchParams.get("ifDiskRevision"), "disk-b");
  assert.equal(checks[1]?.searchParams.get("preserveLeaf"), "other");
  assert.equal(hook.result.activeLeafId, "new");
});

test("a stable read that confirms a saved branch vanished replaces it with the authoritative page", async (t) => {
  setSessionViewSnapshot({ sessionId: "warm", revision: "disk-b", diskRevision: "disk-b", leafId: "other", historyView: "branch", loadedEntryIds: ["other"], ...context("Removed branch", "other") });
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(input, "http://localhost");
    if (url.pathname === "/api/sessions/warm") {
      return Response.json({ sessionId: "warm", diskRevision: "disk-c", requestedLeafExists: false, leafId: "new", context: context("Authoritative page", "new") });
    }
    if (url.pathname === "/api/sessions/warm/state") return Response.json({ running: false });
    return Response.json({ success: true, data: null, modelList: [] });
  });
  const hook = renderHook(useAgentSession, { session: { id: "warm", cwd: "/project", path: "/warm.jsonl" }, newSessionCwd: null, newSessionDraftKey: null, t: (key) => key });
  t.after(() => { hook.unmount(); clearSessionViewCache(); });
  assert.deepEqual(hook.result.entryIds, ["other"]);
  await settle();
  hook.flush();
  assert.deepEqual(hook.result.entryIds, ["new"]);
  assert.equal(hook.result.activeLeafId, "new");
});

test("a late foreground reply cannot rebase an explicitly selected branch", async (t) => {
  const delayed = Promise.withResolvers();
  const settled = context("External saved message", "new");
  setSessionViewSnapshot({ sessionId: "warm", revision: "disk-b", diskRevision: "disk-b", leafId: "new", loadedEntryIds: ["new"], ...settled });
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(input, "http://localhost");
    if (url.pathname === "/api/sessions/warm") return delayed.promise;
    if (url.pathname === "/api/sessions/warm/context") return Response.json({ context: context("Other branch", "other") });
    if (url.pathname === "/api/sessions/warm/state") return Response.json({ running: false });
    return Response.json({ success: true, data: null, modelList: [] });
  });
  const showBranches = Promise.withResolvers();
  const hook = renderHook(useAgentSession, {
    session: { id: "warm", cwd: "/project", path: "/warm.jsonl", name: "Warm" }, newSessionCwd: null, newSessionDraftKey: null, t: (key) => key,
    onBranchDataChange: (_tree, _leaf, select) => showBranches.resolve(select),
  });
  t.after(() => { hook.unmount(); clearSessionViewCache(); });
  const select = await showBranches.promise;
  await select("other");
  await settle();
  hook.flush();
  assert.deepEqual(hook.result.entryIds, ["other"]);
  delayed.resolve(Response.json({ sessionId: "warm", leafId: "stale", tree: [], context: context("Stale runtime", "stale") }));
  await settle();
  hook.flush();
  assert.deepEqual(hook.result.entryIds, ["other"]);
  assert.equal(hook.result.activeLeafId, "other");
});
