import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createJiti } from "jiti";

// The cache keeps a bounded base page, not every older page the UI loaded.
// On re-entry the UI can page back to its anchor. If the cache already has a
// wider base page, a same-revision refresh must not shrink it.
const shimPath = fileURLToPath(new URL("./__fixtures__/react-hook-shim.mjs", import.meta.url));
const jiti = createJiti(import.meta.url, { tsconfigPaths: true, alias: { react: shimPath } });
const { renderHook } = await import(pathToFileURL(shimPath).href);
const { useAgentSession } = await jiti.import("./useAgentSession.ts");
const { deleteSessionViewSnapshot, getSessionViewSnapshot, setSessionViewSnapshot } = await jiti.import("@/lib/session-view-cache");

globalThis.document ??= Object.assign(new EventTarget(), { visibilityState: "visible" });
globalThis.window ??= new EventTarget();
globalThis.requestAnimationFrame ??= (fn) => setTimeout(fn, 0);
globalThis.cancelAnimationFrame ??= (id) => clearTimeout(id);

const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
const settle = async () => { for (let index = 0; index < 10; index++) await new Promise((resolve) => setImmediate(resolve)); };
const user = (text) => ({ role: "user", content: text, timestamp: 1 });
const assistant = (text) => ({ role: "assistant", content: [{ type: "text", text }], timestamp: 1 });

function setup() {
  mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const sources = [];
  const server = {
    entries: [
      ["e1", user("one")],
      ["e2", assistant("two")],
      ["e3", user("three")],
      ["e4", assistant("four")],
    ],
    branchEntries: [
      ["b1", user("branch-one")],
      ["b2", assistant("branch-two")],
    ],
    leafChange: null,
  };

  const context = (slice, hasMore, turnsBefore) => ({
    messages: slice.map(([, message]) => message),
    entryIds: slice.map(([id]) => id),
    oldestEntryId: slice[0]?.[0] ?? null,
    hasMore,
    turnsBefore,
    thinkingLevel: "off",
    model: null,
  });

  globalThis.EventSource = class {
    readyState = 0;
    onmessage = null;
    onerror = null;
    constructor(url) { this.url = url; sources.push(this); }
    close() { this.readyState = 2; }
    emit(event) { this.readyState = 1; this.onmessage?.({ data: JSON.stringify(event) }); }
  };

  globalThis.fetch = async (requestUrl) => {
    const url = new URL(requestUrl, "http://pi.test");
    if (url.pathname.startsWith("/api/models")) return json({ models: {}, modelList: [] });
    if (url.pathname === "/api/sessions/A") {
      const start = Math.max(0, server.entries.length - 2);
      const ids = server.entries.map(([id]) => id);
      const preserveLeaf = url.searchParams.get("preserveLeaf");
      return json({
        sessionId: "A",
        filePath: "/A.jsonl",
        leafId: server.entries.at(-1)[0],
        tree: [],
        treeFormat: "summary",
        snapshotRevision: `r:${ids}`,
        ...(preserveLeaf ? { preservesLeaf: ids.includes(preserveLeaf) } : {}),
        context: context(server.entries.slice(start), start > 0, start > 0 ? start / 2 : 0),
      });
    }
    if (url.pathname === "/api/sessions/A/context") {
      const before = url.searchParams.get("before");
      if (before) {
        const end = server.entries.findIndex(([id]) => id === before);
        const start = Math.max(0, end - 2);
        return json({ leafId: url.searchParams.get("leafId") ?? server.entries.at(-1)[0], context: context(server.entries.slice(start, end), start > 0, start / 2) });
      }
      return json({ leafId: server.branchEntries.at(-1)[0], context: context(server.branchEntries, false, 0) });
    }
    if (url.pathname === "/api/sessions/A/state") {
      return json({ running: false, state: { isStreaming: false, isPromptRunning: false } });
    }
    return json({ success: true, data: null });
  };

  const mount = async () => {
    const hook = renderHook(useAgentSession, {
      session: { id: "A", cwd: "/project", path: "/A.jsonl", name: "A" },
      newSessionCwd: null,
      newSessionDraftKey: null,
      t: (key) => key,
      onBranchDataChange: (_tree, _leaf, change) => { server.leafChange = change; },
    });
    const flush = async () => { await settle(); hook.flush(); };
    await flush();
    return { hook, flush };
  };

  const texts = (hook) => hook.result.messages.map((m) => (typeof m.content === "string" ? m.content : m.content[0]?.text));
  const cleanup = () => {
    for (const source of sources) source.close();
    mock.timers.reset();
    deleteSessionViewSnapshot("A");
  };

  return { server, mount, texts, cleanup };
}

test("paging back to an older anchor after a session switch keeps the bounded snapshot aligned", async () => {
  const env = setup();
  let first;
  let second;
  try {
    first = await env.mount();
    assert.deepEqual(env.texts(first.hook), ["three", "four"]);
    assert.deepEqual(first.hook.result.entryIds, ["e3", "e4"]);
    assert.equal(first.hook.result.hasEarlierMessages, true);
    assert.equal(first.hook.result.earlierTurnCount, 1);

    await first.hook.result.loadContext("A", null, "e3");
    await first.flush();
    assert.deepEqual(env.texts(first.hook), ["one", "two", "three", "four"]);
    assert.deepEqual(first.hook.result.entryIds, ["e1", "e2", "e3", "e4"]);
    assert.equal(first.hook.result.hasEarlierMessages, false);

    first.hook.unmount();
    const base = getSessionViewSnapshot("A");
    assert.ok(base);
    assert.equal(base.historyView, "paged");
    assert.deepEqual(base.messages, [user("three"), assistant("four")]);
    assert.deepEqual(base.entryIds, ["e3", "e4"]);
    assert.deepEqual(base.loadedEntryIds, ["e1", "e2", "e3", "e4"]);
    assert.equal(base.oldestEntryId, "e3");
    assert.equal(base.hasMore, true);
    assert.equal(base.turnsBefore, 1);

    // The forced read on return still uses the bounded base. Scroll restore
    // loads the older page again, without duplicating tracked IDs.
    second = await env.mount();
    assert.deepEqual(second.hook.result.entryIds, base.entryIds);
    assert.equal(second.hook.result.historyCursor, base.oldestEntryId);
    assert.deepEqual(getSessionViewSnapshot("A")?.loadedEntryIds, base.loadedEntryIds);
    await second.hook.result.loadContext("A", second.hook.result.activeLeafId, second.hook.result.historyCursor);
    await second.flush();
    assert.deepEqual(env.texts(second.hook), ["one", "two", "three", "four"]);
    assert.deepEqual(second.hook.result.entryIds, ["e1", "e2", "e3", "e4"]);
    assert.equal(second.hook.result.hasEarlierMessages, false);
    const restored = getSessionViewSnapshot("A");
    assert.deepEqual(restored?.messages, base.messages);
    assert.deepEqual(restored?.entryIds, base.entryIds);
    assert.deepEqual(restored?.loadedEntryIds, base.loadedEntryIds);
  } finally {
    first?.hook.unmount();
    second?.hook.unmount();
    env.cleanup();
  }
});

test("unchanged background refresh never overwrites a wider cached snapshot with tail entryIds", async () => {
  const env = setup();
  let mounted;
  try {
    // Seed a wider cached snapshot directly, matching a session whose wider
    // window was already saved before remounting.
    setSessionViewSnapshot({
      sessionId: "A",
      revision: "r:e1,e2,e3,e4",
      messages: [user("one"), assistant("two"), user("three"), assistant("four")],
      entryIds: ["e1", "e2", "e3", "e4"],
      leafId: "e4",
      oldestEntryId: "e1",
      hasMore: false,
      turnsBefore: 0,
      summaryTree: [],
      thinkingLevel: "off",
      model: null,
      loadedEntryIds: ["e1", "e2", "e3", "e4"],
    });

    mounted = await env.mount();
    const cached = getSessionViewSnapshot("A");
    assert.ok(cached);
    assert.deepEqual(cached.messages, [user("one"), assistant("two"), user("three"), assistant("four")]);
    assert.deepEqual(cached.entryIds, ["e1", "e2", "e3", "e4"]);
    assert.deepEqual(cached.loadedEntryIds, cached.entryIds);
    assert.equal(cached.oldestEntryId, "e1");
    assert.equal(cached.hasMore, false);
    assert.equal(cached.turnsBefore, 0);
  } finally {
    mounted?.hook.unmount();
    env.cleanup();
  }
});

test("a new server revision caches the bounded tail while bridging the gap on screen", async () => {
  const env = setup();
  let first;
  let second;
  try {
    first = await env.mount();
    await first.hook.result.loadContext("A", null, "e3");
    await first.flush();
    first.hook.unmount();
    assert.deepEqual(getSessionViewSnapshot("A")?.entryIds, ["e3", "e4"]);

    // The same branch advances beyond the cached page. The foreground read
    // bridges the gap at e4, but only the latest base page is stored.
    env.server.entries.push(["e5", user("five")], ["e6", assistant("six")]);
    second = await env.mount();
    assert.deepEqual(env.texts(second.hook), ["three", "four", "five", "six"]);
    assert.deepEqual(second.hook.result.entryIds, ["e3", "e4", "e5", "e6"]);
    assert.equal(second.hook.result.historyCursor, "e3");
    const cached = getSessionViewSnapshot("A");
    assert.ok(cached);
    assert.equal(cached.revision, "r:e1,e2,e3,e4,e5,e6");
    assert.deepEqual(cached.messages, [user("five"), assistant("six")]);
    assert.deepEqual(cached.entryIds, ["e5", "e6"]);
    assert.deepEqual(cached.loadedEntryIds, ["e3", "e4", "e5", "e6"]);
    assert.equal(cached.oldestEntryId, "e5");
    assert.equal(cached.hasMore, true);
  } finally {
    first?.hook.unmount();
    second?.hook.unmount();
    env.cleanup();
  }
});

test("a branch context read replaces the old snapshot without inheriting its revision", async () => {
  const env = setup();
  let first;
  try {
    first = await env.mount();
    await env.server.leafChange("b2");
    await first.flush();
    assert.deepEqual(first.hook.result.entryIds, ["b1", "b2"]);
    first.hook.unmount();
    const cached = getSessionViewSnapshot("A");
    assert.ok(cached);
    assert.equal(cached.historyView, "branch");
    assert.equal(cached.leafId, "b2");
    assert.equal(cached.revision, null);
    assert.equal(cached.diskRevision, undefined);
    assert.deepEqual(cached.messages, [user("branch-one"), assistant("branch-two")]);
    assert.deepEqual(cached.entryIds, ["b1", "b2"]);
    assert.deepEqual(cached.loadedEntryIds, cached.entryIds);
  } finally {
    first?.hook.unmount();
    env.cleanup();
  }
});

test("a snapshot cached while the first read is in flight does not blank the chat", async () => {
  const env = setup();
  let mounted;
  try {
    // The sidebar gave up waiting for its read-ahead and opened the session;
    // that read lands in the cache after the chat mounted and before the
    // chat's own read returns, with the same revision.
    const serverFetch = globalThis.fetch;
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    globalThis.fetch = async (requestUrl) => {
      const response = await serverFetch(requestUrl);
      if (new URL(requestUrl, "http://pi.test").pathname === "/api/sessions/A") await held;
      return response;
    };
    const mounting = env.mount();
    await settle();
    setSessionViewSnapshot({
      sessionId: "A",
      revision: "r:e1,e2,e3,e4",
      messages: [user("three"), assistant("four")],
      entryIds: ["e3", "e4"],
      leafId: "e4",
      oldestEntryId: "e3",
      hasMore: true,
      turnsBefore: 1,
      summaryTree: [],
      thinkingLevel: "off",
      model: null,
      loadedEntryIds: ["e3", "e4"],
    });
    release();
    mounted = await mounting;
    await mounted.flush();
    assert.deepEqual(env.texts(mounted.hook), ["three", "four"]);
    assert.deepEqual(mounted.hook.result.entryIds, ["e3", "e4"]);
    assert.deepEqual(getSessionViewSnapshot("A")?.entryIds, ["e3", "e4"]);
  } finally {
    mounted?.hook.unmount();
    env.cleanup();
  }
});
