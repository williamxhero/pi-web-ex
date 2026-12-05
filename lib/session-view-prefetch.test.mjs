import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  clearSessionViewCache,
  deleteSessionViewSnapshot,
  getSessionViewSnapshot,
  peekSessionViewSnapshot,
  resetSessionViewCacheForTests,
  setSessionViewSnapshot,
} = await jiti.import("./session-view-cache.ts");
const {
  HOVER_PREFETCH_MS,
  noteSessionNavigation,
  prefetchSessionView,
  prefetchSessionViewOnHover,
  resetSessionViewPrefetchForTests,
  cancelPendingSessionPick,
  selectWhenSessionViewReady,
  sessionViewReadUrl,
  snapshotOfSessionRead,
} = await jiti.import("./session-view-prefetch.ts");
const { MAX_HOT_SESSIONS } = await jiti.import("./session-hot-contract.ts");

function read(overrides = {}) {
  return {
    sessionId: "s1",
    snapshotRevision: "rev-1",
    diskRevision: "disk-1",
    hasBranches: true,
    toolNames: ["read"],
    treeFormat: "summary",
    tree: [],
    leafId: "e2",
    context: {
      messages: [{ role: "user", content: "a" }, { role: "assistant", content: [] }],
      entryIds: ["e1", "e2"],
      earlierPrompt: { entryId: "e0", text: "the prompt above this window" },
      oldestEntryId: "e1",
      hasMore: true,
      turnsBefore: 3,
      thinkingLevel: "high",
      model: { provider: "p", modelId: "m" },
    },
    stats: { tokens: 1 },
    totalActiveMs: 5,
    ...overrides,
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

// fetch stub: each call waits for the test to answer it.
function stubFetch() {
  const calls = [];
  globalThis.fetch = (url, init) => new Promise((resolve, reject) => {
    calls.push({
      url,
      init,
      answer: (body, status = 200) => resolve({ ok: status >= 200 && status < 300, status, json: async () => body }),
      fail: (error) => reject(error),
    });
  });
  return calls;
}

function reset() {
  resetSessionViewCacheForTests();
  resetSessionViewPrefetchForTests();
}

test("the summary read keeps the history window, branch metadata, and separate disk token", () => {
  assert.equal(sessionViewReadUrl("a b"), "/api/sessions/a%20b?deferThinking=1&deferMedia=1&tree=summary");
  assert.equal(sessionViewReadUrl("s", true), "/api/sessions/s?deferThinking=1&deferMedia=1&tree=summary&force=1");
  const snapshot = snapshotOfSessionRead("s1", read());
  assert.deepEqual(snapshot, {
    sessionId: "s1",
    revision: "rev-1",
    diskRevision: "disk-1",
    hasBranches: true,
    hasConversation: undefined,
    toolNames: ["read"],
    chatOnly: undefined,
    messages: read().context.messages,
    entryIds: ["e1", "e2"],
    earlierPrompt: read().context.earlierPrompt,
    leafId: "e2",
    oldestEntryId: "e1",
    hasMore: true,
    turnsBefore: 3,
    summaryTree: [],
    thinkingLevel: "high",
    model: { provider: "p", modelId: "m" },
    stats: { tokens: 1 },
    totalActiveMs: 5,
    loadedEntryIds: ["e1", "e2"],
  });
  assert.equal(snapshotOfSessionRead("s1", read({ snapshotRevision: null })), null);
  assert.equal(snapshotOfSessionRead("s1", read({ treeFormat: undefined })), null);
  assert.equal(snapshotOfSessionRead("s1", read({ sessionId: "different" })), null);
  const live = snapshotOfSessionRead("s1", read({ diskRevision: null }));
  assert.equal(live.revision, "rev-1");
  assert.equal(live.diskRevision, undefined, "a live summary revision is not a disk token");
});

test("a cached session is selected at once, inside the pick's own event", () => {
  reset();
  const calls = stubFetch();
  setSessionViewSnapshot(snapshotOfSessionRead("s1", read()));
  let selected = 0;
  selectWhenSessionViewReady("s1", () => { selected++; });
  assert.equal(selected, 1);
  assert.equal(calls.length, 0);
});

test("an uncached session is selected once its read is cached", async () => {
  reset();
  const calls = stubFetch();
  let selected = 0;
  selectWhenSessionViewReady("s1", () => { selected++; }, 10_000);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, sessionViewReadUrl("s1"));
  assert.equal(calls[0].init.cache, "no-store");
  await flush();
  assert.equal(selected, 0, "the old session stays while the read runs");
  calls[0].answer(read());
  await flush();
  assert.equal(selected, 1);
  assert.equal(getSessionViewSnapshot("s1")?.revision, "rev-1");
  assert.equal(getSessionViewSnapshot("s1")?.diskRevision, "disk-1");
});

test("read-ahead caches the detail's conversation and Chat-only flags without inferring them", async () => {
  reset();
  const calls = stubFetch();
  const context = { ...read().context, messages: [{ role: "toolResult", toolCallId: "call", content: [] }], entryIds: ["e2"] };
  const cases = [
    { hasConversation: true, chatOnly: true },
    { hasConversation: false, chatOnly: false },
    { hasConversation: true, chatOnly: false },
    { hasConversation: false, chatOnly: true },
    {},
  ];
  for (const [index, flags] of cases.entries()) {
    const sessionId = `s${index}`;
    const flight = prefetchSessionView(sessionId);
    calls[index].answer(read({ sessionId, toolNames: [], context, ...flags }));
    await flight;
    const snapshot = peekSessionViewSnapshot(sessionId);
    assert.ok(snapshot);
    assert.deepEqual(snapshot.toolNames, []);
    assert.equal(snapshot.hasConversation, flags.hasConversation);
    assert.equal(snapshot.chatOnly, flags.chatOnly);
  }
});

test("a slow read selects after the wait, and a failed one selects too", async () => {
  reset();
  const calls = stubFetch();
  let selected = 0;
  selectWhenSessionViewReady("s1", () => { selected++; }, 20);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(selected, 1);
  calls[0].answer(read());
  await flush();
  assert.equal(selected, 1);

  selectWhenSessionViewReady("s2", () => { selected++; }, 10_000);
  calls[1].fail(new Error("offline"));
  await flush();
  assert.equal(selected, 2);
  assert.equal(peekSessionViewSnapshot("s2"), null);

  selectWhenSessionViewReady("s3", () => { selected++; }, 10_000);
  calls[2].answer({ error: "gone" }, 404);
  await flush();
  assert.equal(selected, 3);
});

test("confirmed deletion cancels only that session’s pending pick", async () => {
  reset();
  const calls = stubFetch();
  const picks = [];
  selectWhenSessionViewReady("s1", () => picks.push("s1"), 10_000);
  cancelPendingSessionPick("s1");
  calls[0].answer(read());
  await flush();
  assert.deepEqual(picks, []);

  selectWhenSessionViewReady("s2", () => picks.push("s2"), 10_000);
  cancelPendingSessionPick("s1");
  calls[1].answer(read({ sessionId: "s2" }));
  await flush();
  assert.deepEqual(picks, ["s2"]);
});

test("a later pick or navigation drops a pick still waiting", async () => {
  reset();
  const calls = stubFetch();
  const picks = [];
  selectWhenSessionViewReady("s1", () => picks.push("s1"), 10_000);
  selectWhenSessionViewReady("s2", () => picks.push("s2"), 10_000);
  calls[0].answer(read());
  calls[1].answer(read({ sessionId: "s2" }));
  await flush();
  assert.deepEqual(picks, ["s2"]);

  selectWhenSessionViewReady("s3", () => picks.push("s3"), 10_000);
  noteSessionNavigation();
  calls[2].answer(read({ sessionId: "s3" }));
  await flush();
  assert.deepEqual(picks, ["s2"]);
});

test("one read per session at a time, and a snapshot stored meanwhile is kept", async () => {
  reset();
  const calls = stubFetch();
  const first = prefetchSessionView("s1");
  const second = prefetchSessionView("s1");
  assert.equal(calls.length, 1);
  // The chat left s1 meanwhile and cached its wider window.
  setSessionViewSnapshot({ ...snapshotOfSessionRead("s1", read()), revision: "rev-wide", entryIds: ["e0", "e1", "e2"] });
  calls[0].answer(read());
  await Promise.all([first, second]);
  assert.equal(peekSessionViewSnapshot("s1")?.revision, "rev-wide");
  await prefetchSessionView("s1");
  assert.equal(calls.length, 1, "a cached session is not read again");
});

for (const historyView of ["branch", "paged"]) {
  test(`a prefetch never replaces a ${historyView} view, even after it is evicted`, async () => {
    reset();
    const calls = stubFetch();
    const flight = prefetchSessionView("s1");
    setSessionViewSnapshot({ ...snapshotOfSessionRead("s1", read()), historyView, leafId: "saved-leaf" });
    assert.equal(peekSessionViewSnapshot("s1")?.historyView, historyView);
    for (let i = 0; i < MAX_HOT_SESSIONS; i++) {
      setSessionViewSnapshot({ ...snapshotOfSessionRead("s1", read()), sessionId: `other-${i}` });
    }
    assert.equal(peekSessionViewSnapshot("s1"), null, "the saved view was evicted");
    calls[0].answer(read());
    await flight;
    assert.equal(peekSessionViewSnapshot("s1"), null, "an old read cannot repopulate the miss");
  });
}

test("deletion during body parsing discards the old read", async () => {
  reset();
  let answerBody;
  globalThis.fetch = async () => ({
    ok: true,
    json: () => new Promise((resolve) => { answerBody = resolve; }),
  });
  const flight = prefetchSessionView("s1");
  await flush();
  deleteSessionViewSnapshot("s1");
  answerBody(read());
  await flight;
  assert.equal(peekSessionViewSnapshot("s1"), null);
});

test("cache clear on sign-out invalidates both in-flight and scheduled hover reads", async (t) => {
  reset();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const calls = stubFetch();
  const flight = prefetchSessionView("s1");
  prefetchSessionViewOnHover("s2");
  clearSessionViewCache();
  calls[0].answer(read());
  await flight;
  t.mock.timers.tick(HOVER_PREFETCH_MS);
  assert.equal(calls.length, 1);
  assert.equal(peekSessionViewSnapshot("s1"), null);
});
