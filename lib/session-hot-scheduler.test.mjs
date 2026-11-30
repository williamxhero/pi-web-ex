import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { createHotSessionScheduler } = await jiti.import("./session-hot-scheduler.ts");
const { clearSessionViewCache, getSessionViewSnapshot, setSessionViewSnapshot } = await jiti.import("./session-view-cache.ts");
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
  t.mock.method(globalThis, "fetch", async (url) => url === "/api/sessions/revisions"
    ? Response.json({ revisions: { history: "new" } }) : reply("history", "new"));
  await hot.tick();
  await settle();
  assert.equal(getSessionViewSnapshot("history").messages[0].content, "old");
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
