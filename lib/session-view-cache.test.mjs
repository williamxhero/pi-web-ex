import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  clearSessionViewCache,
  deleteSessionViewSnapshot,
  getSessionViewSnapshot,
  resetSessionViewCacheForTests,
  setSessionViewSnapshot,
  snapshotCoversLoadedEntries,
} = await jiti.import("./session-view-cache.ts");

function snapshot(overrides = {}) {
  return {
    sessionId: "s1",
    revision: "rev-1",
    messages: [{ role: "user", content: "hello" }],
    entryIds: ["e1"],
    leafId: "e1",
    oldestEntryId: "e1",
    hasMore: false,
    thinkingLevel: "off",
    model: null,
    loadedEntryIds: ["e1"],
    ...overrides,
  };
}

test("stores, reads, and deletes one snapshot with LRU touch", () => {
  resetSessionViewCacheForTests();
  assert.equal(setSessionViewSnapshot(snapshot()), true);
  assert.equal(getSessionViewSnapshot("s1")?.revision, "rev-1");
  assert.equal(getSessionViewSnapshot("missing"), null);
  deleteSessionViewSnapshot("s1");
  assert.equal(getSessionViewSnapshot("s1"), null);
});

test("refuses snapshots without a session id or revision", () => {
  resetSessionViewCacheForTests();
  assert.equal(setSessionViewSnapshot(snapshot({ sessionId: "" })), false);
  assert.equal(setSessionViewSnapshot(snapshot({ revision: "" })), false);
  assert.equal(getSessionViewSnapshot("s1"), null);
});

test("evicts least-recently-used sessions beyond the session cap", () => {
  resetSessionViewCacheForTests();
  for (let i = 0; i < 11; i++) {
    setSessionViewSnapshot(snapshot({ sessionId: `s${i}`, revision: `rev-${i}` }));
  }
  assert.equal(getSessionViewSnapshot("s0"), null, "oldest session evicted");
  assert.equal(getSessionViewSnapshot("s10")?.revision, "rev-10");
});

test("reading a snapshot refreshes its recency", () => {
  resetSessionViewCacheForTests();
  for (let i = 0; i < 10; i++) {
    setSessionViewSnapshot(snapshot({ sessionId: `s${i}`, revision: `rev-${i}` }));
  }
  // Touch s0 so it becomes most-recently used.
  assert.ok(getSessionViewSnapshot("s0"));
  setSessionViewSnapshot(snapshot({ sessionId: "s10", revision: "rev-10" }));
  assert.ok(getSessionViewSnapshot("s0"), "touched session survives eviction");
  assert.equal(getSessionViewSnapshot("s1"), null, "untouched oldest is evicted");
});

test("clearSessionViewCache drops every entry (logout path)", () => {
  resetSessionViewCacheForTests();
  setSessionViewSnapshot(snapshot({ sessionId: "a" }));
  setSessionViewSnapshot(snapshot({ sessionId: "b" }));
  clearSessionViewCache();
  assert.equal(getSessionViewSnapshot("a"), null);
  assert.equal(getSessionViewSnapshot("b"), null);
});

test("coverage check treats paged-in entries as covered only when recorded", () => {
  const base = snapshot({ entryIds: ["e1", "e2"] });
  assert.equal(snapshotCoversLoadedEntries(base, []), true);
  assert.equal(snapshotCoversLoadedEntries(base, ["e1"]), true);
  assert.equal(snapshotCoversLoadedEntries(base, ["e9"]), false);
  assert.equal(
    snapshotCoversLoadedEntries({ ...base, loadedEntryIds: ["e1", "e2", "e3", "e4"] }, ["e3", "e4"]),
    true,
  );
});

test("storing a snapshot measures only that snapshot", () => {
  resetSessionViewCacheForTests();
  const serialized = new Map();
  const counted = (id) => ({ toJSON() { serialized.set(id, (serialized.get(id) ?? 0) + 1); return {}; } });
  for (const id of ["a", "b", "c", "d"]) {
    assert.equal(setSessionViewSnapshot(snapshot({ sessionId: id, stats: counted(id) })), true);
  }
  assert.deepEqual([...serialized.values()], [1, 1, 1, 1]);
});

test("evicts the oldest sessions once stored sizes pass the byte budget", () => {
  resetSessionViewCacheForTests();
  const content = "界".repeat(2_750_000); // ~7.9 MiB, not just JS character count.
  for (let i = 0; i < 9; i++) {
    assert.equal(setSessionViewSnapshot(snapshot({ sessionId: String(i), messages: [{ role: "user", content }] })), true);
  }
  assert.equal(getSessionViewSnapshot("0"), null);
  assert.ok(getSessionViewSnapshot("1"));
  assert.equal(setSessionViewSnapshot(snapshot({ sessionId: "1", messages: [{ role: "user", content: content + "界".repeat(100_000) }] })), false);
  assert.equal(getSessionViewSnapshot("1")?.messages[0].content, content, "an oversize replacement preserves the existing page");
});
