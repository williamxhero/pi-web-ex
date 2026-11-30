import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { createHotSessionScheduler } = await jiti.import("./session-hot-scheduler.ts");
const { clearSessionViewCache, getSessionLatestSnapshot, getSessionViewSnapshot, setSessionScrollHistoryView, setSessionViewSnapshot } = await jiti.import("./session-view-cache.ts");
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(setImmediate); };
const reply = (id, revision) => Response.json({ sessionId: id, diskRevision: revision, leafId: "1", hasBranches: false,
  context: { messages: [{ role: "user", content: revision }], entryIds: ["1"], oldestEntryId: "1", hasMore: false, model: null, thinkingLevel: "off" },
});

test("refresh preserves the bounded base page for a returning history reader", async (t) => {
  const hot = createHotSessionScheduler();
  t.after(clearSessionViewCache);
  hot.claim("history", true);
  hot.claim("foreground", true);
  const base = (await reply("history", "old").json()).context;
  setSessionViewSnapshot({ ...base, sessionId: "history", revision: "old", diskRevision: "old", leafId: "1", historyView: "paged", loadedEntryIds: ["1"] });
  setSessionViewSnapshot({ ...base, sessionId: "branch", revision: "old", diskRevision: "old", leafId: "branch-leaf", historyView: "branch", loadedEntryIds: ["branch-leaf"] });
  for (const id of ["branch", "normal", "foreground"]) hot.claim(id, true);
  const reads = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url === "/api/sessions/revisions") return Response.json({ revisions: { history: "new", branch: "new", normal: "new" } });
    const id = url.split("/")[3];
    reads.push(id);
    return reply(id, "new");
  });
  await hot.tick();
  await settle();
  assert.equal(getSessionViewSnapshot("history").messages[0].content, "old");
  assert.equal(getSessionViewSnapshot("history").oldestEntryId, "1");
  assert.equal(getSessionViewSnapshot("branch").leafId, "branch-leaf");
  assert.equal(getSessionViewSnapshot("normal").diskRevision, "new");
  assert.deepEqual(reads, ["normal", "branch", "history"]);
  assert.equal(getSessionLatestSnapshot("history").messages[0].content, "new");
  assert.equal(getSessionLatestSnapshot("branch").messages[0].content, "new");
  await hot.tick();
  await settle();
  assert.equal(reads.length, 3, "a retained latest page already has this revision");
  setSessionScrollHistoryView("history", false);
  assert.equal(getSessionViewSnapshot("history").messages[0].content, "new", "returning to the tail reuses the retained page");
  setSessionScrollHistoryView("branch", false);
  assert.equal(getSessionViewSnapshot("branch").leafId, "branch-leaf", "a scroll change cannot exit an explicit branch");
});

test("an in-flight miss cannot repopulate an LRU-evicted candidate", async (t) => {
  const hot = createHotSessionScheduler();
  t.after(clearSessionViewCache);
  const blocked = Promise.withResolvers();
  const unrelated = Promise.withResolvers();
  const reads = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url === "/api/sessions/revisions") return Response.json({ revisions: { evicted: "old", normal: "normal-new" } });
    const id = url.split("/")[3];
    reads.push(id);
    return id === "evicted" ? blocked.promise : unrelated.promise;
  });
  for (const id of ["normal", "evicted", "foreground"]) hot.claim(id, true);
  await hot.tick();
  assert.deepEqual(reads, ["evicted", "normal"]);
  assert.equal(getSessionViewSnapshot("evicted"), null);
  const context = (await reply("evicted", "new").json()).context;
  for (const id of ["evicted", ...Array.from({ length: 10 }, (_, i) => "fill-" + i)]) {
    assert.equal(setSessionViewSnapshot({ ...context, sessionId: id, revision: "new", leafId: "1", loadedEntryIds: ["1"] }), true);
  }
  assert.equal(getSessionViewSnapshot("evicted"), null);
  unrelated.resolve(reply("normal", "normal-new"));
  blocked.resolve(reply("evicted", "old"));
  await settle();
  assert.equal(getSessionViewSnapshot("normal").diskRevision, "normal-new", "an unrelated miss still publishes");
  assert.equal(getSessionViewSnapshot("evicted"), null);
});

test("a colocated latest page counts toward both cache byte limits", async (t) => {
  const hot = createHotSessionScheduler();
  t.after(clearSessionViewCache);
  const base = (await reply("history", "old").json()).context;
  const big = "x".repeat(7 * 1024 * 1024 + 512 * 1024);
  const tail = "y".repeat(3 * 1024 * 1024);
  const page = await reply("history", "new").json();
  page.context.messages[0].content = tail;
  let reads = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url === "/api/sessions/revisions") return Response.json({ revisions: { history: "new", oversized: "new" } });
    reads++;
    return Response.json({ ...page, sessionId: url.split("/")[3] });
  });
  const store = (sessionId, content, historyView) => setSessionViewSnapshot({
    ...base, messages: [{ role: "user", content }], sessionId, revision: "old", diskRevision: "old", leafId: "1", historyView, loadedEntryIds: ["1"],
  });
  for (let i = 0; i < 8; i++) assert.equal(store("fill-" + i, big), true);
  assert.equal(store("history", tail, "paged"), true);
  assert.ok(getSessionViewSnapshot("fill-0", false));
  for (const id of ["history", "foreground"]) hot.claim(id, true);
  await hot.tick();
  await settle();
  assert.equal(getSessionViewSnapshot("fill-0", false), null, "60 + 3 + 3 MiB must evict a whole session");
  assert.equal(getSessionViewSnapshot("history").messages[0].content.length, tail.length);

  assert.equal(store("oversized", big, "branch"), true);
  for (const id of ["oversized", "foreground"]) hot.claim(id, true);
  await hot.tick();
  await settle();
  assert.equal(reads, 2, "the oversized pair was attempted");
  assert.ok(getSessionViewSnapshot("fill-2", false), "a refused pair did not evict another usable session");
  assert.equal(getSessionViewSnapshot("oversized").messages[0].content.length, big.length);
  assert.equal(getSessionLatestSnapshot("oversized"), null);
});

test("pinned history retains a contiguous latest suffix under the combined byte cap", async (t) => {
  const hot = createHotSessionScheduler();
  t.after(clearSessionViewCache);
  const page = await reply("history", "new").json();
  Object.assign(page, { leafId: "4" });
  Object.assign(page.context, {
    messages: [
      { role: "user", content: "😀".repeat(768 * 1024) },
      { role: "assistant", content: [] },
      { role: "user", content: "y".repeat(2 * 1024 * 1024) },
      { role: "assistant", content: [{ type: "text", text: "settled newest" }] },
    ],
    entryIds: ["1", "2", "3", "4"], oldestEntryId: "meta", turnsBefore: 0,
  });
  assert.equal(setSessionViewSnapshot({ ...page.context, messages: [{ role: "user", content: "x".repeat(4 * 1024 * 1024) }],
    entryIds: ["anchor"], oldestEntryId: "anchor", sessionId: "history", revision: "old", leafId: "anchor", historyView: "paged", loadedEntryIds: ["anchor"] }), true);
  const pinned = getSessionViewSnapshot("history");
  t.mock.method(globalThis, "fetch", async (url) => url === "/api/sessions/revisions"
    ? Response.json({ revisions: { history: "new" } }) : Response.json(page));
  for (const id of ["history", "foreground"]) hot.claim(id, true);
  await hot.tick();
  await settle();

  assert.equal(getSessionViewSnapshot("history"), pinned);
  const latest = getSessionLatestSnapshot("history");
  assert.equal(latest.diskRevision, "new");
  assert.deepEqual(latest.entryIds, ["2", "3", "4"]);
  assert.deepEqual(latest.loadedEntryIds, latest.entryIds);
  assert.deepEqual(latest.messages, page.context.messages.slice(1));
  assert.equal(latest.leafId, "4");
  assert.equal(latest.oldestEntryId, "2");
  assert.equal(latest.hasMore, true);
  assert.equal(latest.turnsBefore, 1);
  assert.ok(Buffer.byteLength(JSON.stringify(pinned)) + Buffer.byteLength(JSON.stringify(latest)) <= 8 * 1024 * 1024);
  setSessionScrollHistoryView("history", false);
  assert.equal(getSessionViewSnapshot("history"), latest);
});

test("an unfittable newest message preserves the previous latest and retries after unpinning", async (t) => {
  const hot = createHotSessionScheduler();
  t.after(clearSessionViewCache);
  const page = await reply("history", "new").json();
  const previous = (await reply("history", "old").json()).context;
  const base = { ...previous, sessionId: "history", revision: "old", diskRevision: "old", leafId: "1", loadedEntryIds: ["1"] };
  assert.equal(setSessionViewSnapshot(base), true);
  assert.equal(setSessionViewSnapshot({ ...base, historyView: "branch", messages: [{ role: "user", content: "x".repeat(6 * 1024 * 1024) }] }), true);
  page.context.messages[0].content = "y".repeat(3 * 1024 * 1024);
  page.context.messages.push({ role: "custom", customType: "model-only", content: "invisible", display: false });
  page.context.entryIds.push("hidden");
  page.leafId = "hidden";
  const pinned = getSessionViewSnapshot("history");
  const usable = getSessionLatestSnapshot("history");
  let reads = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url === "/api/sessions/revisions") return Response.json({ revisions: { history: "new" } });
    reads++;
    return Response.json(page);
  });
  for (const id of ["history", "foreground"]) hot.claim(id, true);
  await hot.tick();
  await settle();
  assert.equal(getSessionViewSnapshot("history"), pinned);
  assert.equal(getSessionLatestSnapshot("history"), usable);
  await hot.tick();
  await settle();
  assert.equal(reads, 1, "unchanged pressure remains on-demand");
  assert.equal(setSessionViewSnapshot(base), true, "foreground releases the branch without advancing its disk revision");
  await hot.tick();
  await settle();
  assert.equal(reads, 2);
  assert.equal(getSessionLatestSnapshot("history").diskRevision, "new");
  assert.deepEqual(getSessionLatestSnapshot("history").messages, page.context.messages);
});

test("admission ranks real repeat visits, excludes unvisited pins, and is unchanged by a probe", async (t) => {
  const hot = createHotSessionScheduler();
  t.after(clearSessionViewCache);
  const probes = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    probes.push(JSON.parse(init.body).ids);
    return Response.json({ revisions: {} });
  });
  for (const id of ["a", "b", "a", "c", "a", "d", "e", "f", "g", "h", "i", "j", "k", "front"]) hot.claim(id, true);
  await hot.tick((id) => id === "g" || id === "never-opened");
  await hot.tick((id) => id === "g" || id === "never-opened");
  assert.deepEqual(probes, [
    ["k", "j", "i", "g", "h", "a", "f", "e", "d"],
    ["k", "j", "i", "g", "h", "a", "f", "e", "d"],
  ]);
});

test("pause, outage, and sign-out cannot replace usable pages with late replies", async (t) => {
  const hot = createHotSessionScheduler();
  t.after(clearSessionViewCache);
  const base = (await reply("a", "old").json()).context;
  setSessionViewSnapshot({ ...base, sessionId: "a", revision: "old", diskRevision: "old", leafId: "1", loadedEntryIds: ["1"] });
  hot.claim("a", true);
  hot.claim("front", true);
  let unavailable = true;
  let probes = 0;
  const reads = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === "/api/sessions/revisions") {
      probes++;
      if (unavailable) throw new TypeError("offline");
      return Response.json({ revisions: { a: "new" } });
    }
    const gate = Promise.withResolvers();
    reads.push({ ...gate, signal: init.signal });
    return gate.promise;
  });
  await hot.tick();
  assert.equal(getSessionViewSnapshot("a").revision, "old");
  hot.setEnabled(false);
  await hot.tick();
  assert.equal(probes, 1);
  unavailable = false;
  hot.setEnabled(true);
  await hot.tick();
  assert.equal(probes, 2, "resume checks immediately, without the outage backoff");
  hot.setEnabled(false);
  assert.equal(reads[0].signal.aborted, true);
  reads[0].resolve(reply("a", "new"));
  await settle();
  assert.equal(getSessionViewSnapshot("a").revision, "old");
  hot.setEnabled(true);
  await hot.tick();
  hot.signOut();
  reads[1].resolve(reply("a", "new"));
  await settle();
  assert.equal(getSessionViewSnapshot("a"), null);
});

test("only background visited candidates read a changed or missing page; switching claims a pending read", async (t) => {
  const probes = [];
  const reads = [];
  const revisions = { a: "a-1", b: "b-1", c: "c-1", pinnedOnly: "no" };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === "/api/sessions/revisions") {
      probes.push(JSON.parse(init.body).ids);
      return Response.json({ revisions });
    }
    const id = url.split("/")[3];
    const gate = Promise.withResolvers();
    reads.push({ id, gate, signal: init.signal });
    return gate.promise; // Simulate the server answering even after client abort.
  });
  const hot = createHotSessionScheduler();
  t.after(clearSessionViewCache);
  for (const id of ["a", "b", "c", "current"]) hot.claim(id, true);
  await hot.tick((id) => id === "pinnedOnly");
  assert.deepEqual(probes[0], ["c", "b", "a"]);
  assert.deepEqual(reads.map(({ id }) => id), ["c", "b"]);
  hot.claim("c", true);
  assert.equal(reads[0].signal.aborted, true);
  assert.equal(reads.length, 2);
  reads[0].gate.resolve(reply("c", "c-1"));
  await settle();
  assert.equal(getSessionViewSnapshot("c"), null);
  assert.deepEqual(reads.map(({ id }) => id), ["c", "b", "a"]);
  reads[1].gate.resolve(reply("b", "b-1"));
  reads[2].gate.resolve(reply("a", "a-1"));
  await settle();
  await hot.tick();
  assert.equal(reads.length, 3, "unchanged pages do not fetch bodies");
  revisions.b = "b-2";
  await hot.tick();
  assert.equal(reads[3].id, "b");
  reads[3].gate.resolve(reply("b", "b-3"));
  await settle();
  assert.equal(getSessionViewSnapshot("b").diskRevision, "b-3", "a body is keyed by its own stable version");
  revisions.a = "a-2";
  revisions.b = "b-3";
  await hot.tick();
  hot.forget("a");
  reads[4].gate.resolve(reply("a", "a-2"));
  await settle();
  assert.equal(getSessionViewSnapshot("a").diskRevision, "a-1", "a late read cannot write after the candidate was removed");
});
