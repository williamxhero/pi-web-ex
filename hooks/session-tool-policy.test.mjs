import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { renderHook } from "./__fixtures__/react-hook-shim.mjs";

const shim = fileURLToPath(new URL("./__fixtures__/react-hook-shim.mjs", import.meta.url));
const jiti = createJiti(import.meta.url, { tsconfigPaths: true, alias: { react: shim } });
const { useAgentSession } = await jiti.import("./useAgentSession.ts");
const { loopToolbarState } = await jiti.import("../lib/loop-to-done-toolbar.ts");
const { deleteSessionViewSnapshot } = await jiti.import("../lib/session-view-cache.ts");
const { computeSessionStats } = await jiti.import("../lib/session-stats.ts");
const { createChatToolbarFeed } = await jiti.import("../lib/chat-toolbar-feed.ts");
const noOwnTurns = computeSessionStats([]);
const id = "saved";
const detail = (policy) => ({
  sessionId: id, leafId: "u", ...policy,
  context: { messages: [{ role: "user", content: "Saved conversation", timestamp: 1 }], entryIds: ["u"], oldestEntryId: "u", hasMore: false, model: null, thinkingLevel: "off" },
});
const command = (data) => Response.json({ success: true, data });
const tools = [{ name: "read", active: true }];

async function setup(t, policy, relation, onCommand = () => undefined, onSystemToolsChange, getDetail = () => detail(policy), toolbarFeed) {
  t.mock.method(console, "error", () => {});
  globalThis.document = Object.assign(new EventTarget(), { visibilityState: "visible" });
  globalThis.window = new EventTarget();
  globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
  globalThis.cancelAnimationFrame = clearTimeout;
  const sources = [];
  globalThis.EventSource = class {
    readyState = 0;
    constructor() { sources.push(this); }
    close() { this.readyState = 2; }
    emit(event) {
      this.readyState = 1;
      this.onmessage?.({ data: JSON.stringify(event) });
    }
  };
  const loaded = Promise.withResolvers();
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const { pathname } = new URL(input, "http://localhost");
    if (pathname === `/api/sessions/${id}`) return Response.json(getDetail());
    if (pathname === `/api/sessions/${id}/state`) { loaded.resolve(); return Response.json({ running: false }); }
    if (pathname === `/api/agent/${id}` && init?.body) {
      return onCommand(JSON.parse(init.body), init.signal) ?? command(null);
    }
    return Response.json({ modelList: [] });
  });
  const mount = () => renderHook(useAgentSession, {
    session: { id, cwd: "/project", path: "/saved.jsonl", relation },
    newSessionCwd: null, newSessionDraftKey: null, onSystemToolsChange, t: (key) => key,
    onSystemInfoLoaderChange: toolbarFeed && ((load) => toolbarFeed.setActions({ loadSystemInfo: load ?? undefined })),
    onSystemPromptChange: toolbarFeed && ((systemPrompt) => toolbarFeed.set({ systemPrompt })),
  });
  const hook = mount();
  t.after(() => hook.unmount());
  await loaded.promise;
  hook.flush();
  return Object.assign(hook, { mount, sources });
}

function toolbar({ result }) {
  assert.equal(result.loading, false);
  assert.equal(result.messages[0]?.content, "Saved conversation");
  return loopToolbarState(result.extensionStatuses, result.hasConversation, result.chatOnly).enabled;
}

test("a rejected pin change does not hide auto-continue or label the session Chat only", async (t) => {
  const hook = await setup(t, { toolNames: ["read"] }, undefined, ({ type }) => {
    if (type === "set_tools") return Response.json({ error: "Cannot change tools while the session is running" }, { status: 409 });
  });
  assert.equal(toolbar(hook), false);
  await hook.result.handleToolPresetChange("none");
  hook.flush();
  assert.equal(toolbar(hook), false);
  assert.notEqual(hook.result.toolPreset, "none");
});

test("a late tool read cannot undo an empty pin after a same-id reconstruction", async (t) => {
  const oldTools = Promise.withResolvers();
  let reads = 0;
  let displayedTools;
  const hook = await setup(t, { toolNames: ["read"] }, undefined, ({ type, toolNames }) => {
    if (type === "get_tools") return ++reads === 1 ? oldTools.promise : command([]);
    if (type === "set_tools") { assert.deepEqual(toolNames, []); return command({ sessionId: id, recreated: true }); }
    if (type === "get_state") return command({});
  }, (nextTools) => { displayedTools = nextTools; });
  t.after(() => oldTools.resolve(command(tools)));
  const stale = hook.result.loadTools(id);
  await hook.result.handleToolPresetChange("none");
  hook.flush();
  assert.equal(toolbar(hook), undefined);
  oldTools.resolve(command(tools));
  await stale;
  hook.flush();
  assert.equal(toolbar(hook), undefined);
  assert.equal(hook.result.toolPreset, "none");
  assert.deepEqual(displayedTools, [], "the Tools panel also keeps the replacement wrapper's result");
});

test("the replacement stream confirming a local pin keeps pending Tools and System refreshes", async (t) => {
  const pendingTools = Promise.withResolvers();
  const pendingState = Promise.withResolvers();
  const toolsRequested = Promise.withResolvers();
  const stateRequested = Promise.withResolvers();
  let recreated = false;
  let displayedTools;
  const hook = await setup(t, { toolNames: ["read"], chatOnly: false }, undefined, ({ type }) => {
    if (type === "set_tools") {
      recreated = true;
      return command({ sessionId: id, recreated: true });
    }
    if (type === "get_tools") {
      if (!recreated) return command(tools);
      toolsRequested.resolve();
      return pendingTools.promise;
    }
    if (type === "get_state") {
      stateRequested.resolve();
      return pendingState.promise;
    }
  }, (nextTools) => { displayedTools = nextTools; });
  await hook.result.loadTools(id);
  assert.deepEqual(displayedTools, tools);
  const original = hook.sources.at(-1);
  const refresh = hook.result.handleToolPresetChange("none");
  await Promise.all([toolsRequested.promise, stateRequested.promise]);
  const replacement = hook.sources.at(-1);
  assert.notEqual(replacement, original);
  replacement.emit({ type: "connected", sessionId: id, isStreaming: false,
    extensionStatuses: [], toolPolicy: { toolNames: [], chatOnly: true } });
  const systemPrompt = "Replacement system prompt";
  pendingTools.resolve(command([]));
  pendingState.resolve(command({ systemPrompt }));
  await refresh;
  hook.flush();
  assert.deepEqual({ tools: displayedTools, systemPrompt: hook.result.systemPrompt }, { tools: [], systemPrompt });
});

test("a System panel read started before a pin change cannot replace the new System prompt", async (t) => {
  const feed = createChatToolbarFeed();
  const oldState = Promise.withResolvers();
  const stateRequested = Promise.withResolvers();
  let recreated = false;
  const hook = await setup(t, { toolNames: ["read"], chatOnly: false }, undefined, ({ type }) => {
    if (type === "set_tools") {
      recreated = true;
      return command({ sessionId: id, recreated: true });
    }
    if (type === "get_tools") return command(recreated ? [] : tools);
    if (type === "get_state") {
      if (recreated) return command({ systemPrompt: "New System prompt" });
      stateRequested.resolve();
      return oldState.promise;
    }
  }, undefined, undefined, feed);
  feed.loadSystemInfo();
  await stateRequested.promise;
  await hook.result.handleToolPresetChange("none");
  hook.flush();
  assert.equal(feed.getState().systemPrompt, "New System prompt");
  oldState.resolve(command({ systemPrompt: "Stale System prompt" }));
  await new Promise((resolve) => setImmediate(resolve));
  hook.flush();
  assert.equal(feed.getState().systemPrompt, "New System prompt");
});

test("a changed remote handshake retries the pending toolbar panel load", async (t) => {
  const feed = createChatToolbarFeed();
  const reads = [];
  const firstTools = Promise.withResolvers();
  const replacement = { get_state: { systemPrompt: "Replacement system prompt" }, get_tools: [] };
  const hook = await setup(t, { toolNames: ["read"], chatOnly: false }, undefined, ({ type }, signal) => {
    reads.push(type);
    // The replacement wrapper already serves RPC, but its connected event
    // has not reached the observing tab. Hold the initial panel load in transit.
    if (reads.length === 1) return new Promise((_, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    if (reads.length === 2) return firstTools.promise;
    return command(replacement[type]);
  }, (systemTools) => feed.set({ systemTools }), undefined, feed);
  assert.deepEqual(reads, [], "idle mount did not request either panel");
  feed.loadSystemInfo();
  assert.deepEqual(reads, ["get_state", "get_tools"]);
  assert.equal(feed.getState().systemInfoLoading, true);
  hook.sources.at(-1).emit({ type: "connected", sessionId: id, isStreaming: false,
    extensionStatuses: [], toolPolicy: { toolNames: [], chatOnly: true } });
  await new Promise((resolve) => setImmediate(resolve));
  hook.flush();
  assert.deepEqual(reads, ["get_state", "get_tools", "get_state", "get_tools"]);
  assert.equal(feed.getState().systemPrompt, replacement.get_state.systemPrompt);
  assert.deepEqual(feed.getState().systemTools, replacement.get_tools);
  assert.equal(feed.getState().systemInfoLoading, false);

  // A superseded reply can still arrive after cancellation. It must not win.
  firstTools.resolve(command(tools));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(feed.getState().systemTools, replacement.get_tools);

  hook.sources.at(-1).emit({ type: "connected", sessionId: id, isStreaming: false,
    extensionStatuses: [], toolPolicy: { toolNames: ["read"], chatOnly: false } });
  assert.equal(reads.length, 4, "a changed handshake without a pending panel load sends no panel RPCs");
});

test("foreground history retries a pending toolbar panel load before SSE confirms the policy", async (t) => {
  const feed = createChatToolbarFeed();
  const initialPolicy = { toolNames: ["read"], chatOnly: false };
  const replacementPolicy = { toolNames: [], chatOnly: true };
  const oldState = Promise.withResolvers();
  const oldTools = Promise.withResolvers();
  const newState = Promise.withResolvers();
  const systemPrompt = "Replacement system prompt";
  let history = detail(initialPolicy);
  const reads = [];
  const hook = await setup(t, initialPolicy, undefined, ({ type }, signal) => {
    if (type === "navigate_tree") return command({});
    reads.push({ type, signal });
    if (reads.length === 1) return new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      oldState.promise.then(resolve);
    });
    if (reads.length === 2) return oldTools.promise;
    return type === "get_state" ? newState.promise : command([]);
  }, (systemTools) => feed.set({ systemTools }), () => history, feed);
  t.after(() => {
    oldState.resolve(command({ systemPrompt }));
    oldTools.resolve(command(tools));
    newState.resolve(command({ systemPrompt }));
  });
  const panelReads = () => reads.map(({ type }) => type);
  assert.deepEqual(panelReads(), []);
  assert.equal(hook.result.chatOnly, false);
  feed.loadSystemInfo();
  assert.deepEqual(panelReads(), ["get_state", "get_tools"]);

  history = detail(replacementPolicy);
  assert.equal(await hook.result.handleNavigate("u"), true);
  await new Promise((resolve) => setImmediate(resolve));
  hook.flush();
  assert.equal(hook.result.chatOnly, true, "the history response updated policy before any handshake");
  const readsBeforeHandshake = panelReads();

  hook.sources.at(-1).emit({ type: "connected", sessionId: id, isStreaming: false,
    extensionStatuses: [], toolPolicy: replacementPolicy });
  // The initial RPCs can already be served by the replacement wrapper, even
  // though the pending request pair is superseded once history comes back.
  oldState.resolve(command({ systemPrompt }));
  oldTools.resolve(command([]));
  newState.resolve(command({ systemPrompt }));
  await new Promise((resolve) => setImmediate(resolve));
  hook.flush();
  assert.equal(feed.getState().systemPrompt, systemPrompt, "the policy race did not swallow the panel result");
  assert.deepEqual(feed.getState().systemTools, []);
  assert.equal(feed.getState().systemInfoLoading, false);
  assert.deepEqual(readsBeforeHandshake, ["get_state", "get_tools", "get_state", "get_tools"], "history already retried the pending panel load");
  assert.ok(reads.slice(0, 2).every(({ signal }) => signal.aborted));
  assert.deepEqual(panelReads(), readsBeforeHandshake, "the matching handshake did not retry the replacement load");
});

test("an empty profile that loads extensions is not Chat only", async (t) => {
  const profile = await setup(t, { toolNames: [], chatOnly: false }, { kind: "subagent" });
  assert.equal(toolbar(profile), false);
});

test("visible inherited turns expose auto-continue even when the detail reports zero own turns", async (t) => {
  const hook = await setup(t, { stats: noOwnTurns }, { kind: "side" });
  assert.equal(toolbar(hook), false);
});

test("a warm side chat stays eligible when the inherited turns are outside its saved window", async (t) => {
  const parentHistory = detail({ chatOnly: false, hasConversation: true, stats: noOwnTurns });
  parentHistory.context = { ...parentHistory.context, messages: [{ role: "custom", customType: "compaction", display: true }], hasMore: true };
  parentHistory.treeFormat = "summary";
  parentHistory.snapshotRevision = "side-chat-history";
  const hook = await setup(t, {}, { kind: "side" }, undefined, undefined, () => parentHistory);
  t.after(() => deleteSessionViewSnapshot(id));
  assert.equal(hook.result.hasConversation, true);
  hook.unmount();
  const reopened = hook.mount();
  t.after(() => reopened.unmount());
  assert.equal(reopened.result.loading, false);
  assert.equal(loopToolbarState(reopened.result.extensionStatuses, reopened.result.hasConversation, reopened.result.chatOnly).enabled, false);
});

test("an unpinned side chat with no active tools still shows auto-continue", async (t) => {
  const hook = await setup(t, {}, { kind: "side" }, ({ type }) => {
    if (type === "get_tools") return command([]);
  });
  await hook.result.loadTools(id);
  hook.flush();
  assert.equal(toolbar(hook), false);
});
