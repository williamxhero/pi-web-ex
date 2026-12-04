import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { mkdtemp, appendFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, moduleCache: false });
const { GET: getContext } = await jiti.import("./[id]/context/route.ts");
const { GET: getDetail } = await jiti.import("./[id]/route.ts");
const { cacheSessionPath, invalidateSessionPathCache } = await jiti.import("../../../lib/session-reader.ts");
const { SessionManager } = await jiti.import("@earendil-works/pi-coding-agent");
const { createHotSessionScheduler } = await jiti.import("../../../lib/session-hot-scheduler.ts");
const { clearSessionViewCache, getSessionViewSnapshot } = await jiti.import("../../../lib/session-view-cache.ts");

async function fixture(t, hooks = {}) {
  const dir = await mkdtemp(join(process.env.PI_TICKET_FIXTURES ?? tmpdir(), "hot-session-"));
  const manager = SessionManager.create(dir, dir);
  const id = manager.getSessionId();
  const path = manager.getSessionFile();
  manager.appendMessage({ role: "user", content: "Initial message", timestamp: 1 });
  cacheSessionPath(id, path);
  const original = globalThis.__piSessions;
  globalThis.__piSessions = new Map([[id, {
    isAlive: () => true,
    isClosing: () => false,
    inner: { sessionManager: manager },
    evictIfDiskAhead: () => assert.fail("disk-only read must not evict a wrapper"),
    ...hooks,
  }]]);
  t.after(async () => {
    globalThis.__piSessions = original;
    invalidateSessionPathCache(id);
    await rm(dir, { recursive: true, force: true });
  });
  const params = { params: Promise.resolve({ id }) };
  return { id, path, params, manager, snapshot: () => getContext(new Request(`http://localhost/api/sessions/${id}/context?snapshot=latest`), params) };
}

async function probe(ids, headers = {}) {
  const { POST } = await jiti.import("./revisions/route.ts");
  return POST(new Request("http://localhost/api/sessions/revisions", {
    method: "POST", headers: { "content-type": "application/json", origin: "http://localhost", host: "localhost", ...headers }, body: JSON.stringify({ ids }),
  }));
}

test("the stable latest page reads a settled external append even with a stale wrapper", async (t) => {
  const { id, path, manager, snapshot } = await fixture(t);
  const external = SessionManager.open(path);
  for (let i = 0; i < 55; i++) external.appendMessage({ role: "user", content: `From CLI ${i}`, timestamp: i + 2 });
  assert.equal(manager.getEntries().length, 1);
  const response = await snapshot();
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.leafId, external.getLeafId());
  assert.equal(data.context.messages.length, 50);
  assert.equal(data.context.messages.at(-1).content, "From CLI 54");
  assert.equal(data.context.hasMore, true);
  const revisions = await (await probe([id])).json();
  assert.deepEqual(revisions, { revisions: { [id]: data.diskRevision } });
  assert.equal(typeof data.diskRevision, "string");
});

test("summary and warm cache retain assistant-only conversation outside the latest page", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hot-assistant-history-"));
  const manager = SessionManager.create(dir, dir);
  const id = manager.getSessionId();
  cacheSessionPath(id, manager.getSessionFile());
  t.after(async () => {
    clearSessionViewCache();
    invalidateSessionPathCache(id);
    await rm(dir, { recursive: true, force: true });
  });
  manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "Saved reply" }], timestamp: 1 });
  const replyId = manager.getLeafId();
  for (let i = 0; i < 55; i++) manager.appendCompaction(`Checkpoint ${i}`, replyId, 100);
  const params = { params: Promise.resolve({ id }) };
  const url = `http://localhost/api/sessions/${id}`;
  const detail = await (await getDetail(new Request(`${url}?tree=summary`), params)).json();
  assert.equal(detail.treeFormat, "summary");
  assert.equal(detail.stats.userMessages, 0);
  assert.equal(detail.stats.assistantMessages, 1);
  assert.equal(detail.context.hasMore, true);
  assert.ok(detail.context.messages.every(({ role }) => role === "custom"));

  const hot = createHotSessionScheduler();
  const latestPath = `/api/sessions/${id}/context?snapshot=latest`;
  const response = await getContext(new Request(`http://localhost${latestPath}`), params);
  assert.equal(response.status, 200);
  const page = await response.json();
  assert.ok(page.context.messages.length > 0);
  assert.ok(page.context.messages.every(({ role }) => role === "custom"));

  t.mock.method(globalThis, "fetch", async (path) => {
    if (path === "/api/sessions/revisions") return Response.json({ revisions: { [id]: page.diskRevision } });
    assert.equal(path, latestPath);
    return Response.json(page);
  });
  hot.claim(id, true);
  hot.claim("another-session", true);
  await hot.tick();
  await new Promise(setImmediate);
  assert.equal(page.hasConversation, true);
  assert.equal(getSessionViewSnapshot(id)?.hasConversation, true);
});

test("an incomplete write is not published or repaired; a later stable page binds to its own revision", async (t) => {
  const { id, path, manager, snapshot } = await fixture(t);
  const before = await snapshot();
  const initial = await before.json();
  const line = JSON.stringify({ type: "message", id: "partial1", parentId: manager.getLeafId(), timestamp: new Date().toISOString(), message: { role: "user", content: "Settled now", timestamp: 2 } });
  await appendFile(path, line.slice(0, -2));
  const partial = await readFile(path);
  assert.equal((await snapshot()).status, 409);
  assert.deepEqual(await readFile(path), partial);
  const { revisions } = await (await probe([id])).json();
  assert.notEqual(revisions[id], initial.diskRevision);
  await appendFile(path, line.slice(-2) + "\n");
  const current = await (await snapshot()).json();
  assert.notEqual(current.diskRevision, revisions[id]);
  assert.equal(current.context.messages.at(-1).content, "Settled now");
});

test("unchanged foreground checks avoid the tree and active wrappers retain ownership", async (t) => {
  let busy = false;
  const { id, path, params, manager, snapshot } = await fixture(t, { isRunning: () => busy });
  t.mock.method(manager, "getTree", () => assert.fail("conditional fast path must not read the tree"));
  const { diskRevision, leafId } = await (await snapshot()).json();
  const request = () => new Request(`http://localhost/api/sessions/${id}?ifDiskRevision=${diskRevision}&ifDiskLeaf=${leafId}`);
  assert.equal((await getDetail(request(), params)).status, 204);
  busy = true;
  SessionManager.open(path).appendMessage({ role: "user", content: "New committed text", timestamp: 2 });
  assert.equal((await getDetail(request(), params)).status, 204);
});

test("a warm foreground check reads a prompt already in the live transcript before the agent replies", async (t) => {
  const { id, params, manager, snapshot } = await fixture(t, { isRunning: () => true });
  const { diskRevision, leafId } = await (await snapshot()).json();
  manager.appendMessage({ role: "user", content: "Sent before switching away", timestamp: 2 });
  const url = `http://localhost/api/sessions/${id}?tree=summary&ifDiskRevision=${diskRevision}&ifDiskLeaf=${leafId}&preserveLeaf=${leafId}`;
  const response = await getDetail(new Request(url), params);
  assert.equal(response.status, 200, "a live wrapper is not evidence that the cached transcript is current");
  const detail = await response.json();
  assert.equal(detail.preservesLeaf, true);
  assert.equal(detail.context.messages.at(-1).content, "Sent before switching away");
  assert.equal(detail.context.entryIds.at(-1), manager.getLeafId());
});

test("stable disk distinguishes another branch from a leaf removed by a rewrite", async (t) => {
  const { id, path, params, manager, snapshot } = await fixture(t, { isRunning: () => false, evictIfDiskAhead: () => true });
  const originalLeaf = manager.getLeafId();
  const { diskRevision } = await (await snapshot()).json();
  const external = SessionManager.open(path);
  external.appendMessage({ role: "user", content: "Branch A", timestamp: 2 });
  const otherLeaf = external.getLeafId();
  external.branch(originalLeaf);
  external.appendMessage({ role: "user", content: "Branch B", timestamp: 3 });
  const check = async (leaf) => {
    const response = await getDetail(new Request(`http://localhost/api/sessions/${id}?ifDiskRevision=${diskRevision}&preserveLeaf=${leaf}`), params);
    assert.equal(response.status, 200);
    return response.json();
  };
  const branch = await check(otherLeaf);
  assert.equal(branch.preservesLeaf, false);
  assert.equal(branch.requestedLeafExists, true);
  const removed = await check("removed-leaf");
  assert.equal(removed.requestedLeafExists, false);
  assert.equal(removed.context.messages.at(-1).content, "Branch B");
});

test("a full GET cannot confirm branch removal when the file changes during the read", async (t) => {
  const { id, path, params, manager } = await fixture(t);
  globalThis.__piSessions.delete(id);
  // Mutate the real transcript after the SDK has loaded its original contents,
  // before the route can certify the revision around that read.
  const open = SessionManager.open;
  let appended = false;
  t.mock.method(SessionManager, "open", function (file, ...args) {
    const loaded = open.call(this, file, ...args);
    if (!appended && resolve(file) === resolve(path)) {
      appended = true;
      appendFileSync(path, JSON.stringify({ type: "message", id: "saved-branch", parentId: manager.getLeafId(), timestamp: new Date().toISOString(), message: { role: "user", content: "Saved branch", timestamp: 2 } }) + "\n");
    }
    return loaded;
  });
  const { GET } = await jiti.import("./[id]/route.ts");
  const response = await GET(new Request(`http://localhost/api/sessions/${id}?tree=summary&preserveLeaf=saved-branch`), params);
  assert.equal(response.status, 200);
  const detail = await response.json();
  assert.equal(appended, true, "the transcript changed after the original read");
  assert.equal(detail.leafId, manager.getLeafId(), "the response came from the pre-append transcript");
  assert.match(await readFile(path, "utf8"), /"id":"saved-branch"/);
  assert.equal(detail.diskRevision, null);
  assert.notEqual(detail.requestedLeafExists, false);
});

test("repeated full GETs cannot certify absence in a stationary partial tail", async (t) => {
  const { id, path, params, manager } = await fixture(t);
  globalThis.__piSessions.delete(id);
  await appendFile(path, `{"type":"message","id":"saved-branch","parentId":"${manager.getLeafId()}","message":`);
  const request = () => new Request(`http://localhost/api/sessions/${id}?tree=summary&preserveLeaf=saved-branch`);
  const details = [];
  for (let i = 0; i < 2; i++) {
    const response = await getDetail(request(), params);
    assert.equal(response.status, 200);
    details.push(await response.json());
  }
  assert.deepEqual(details.map((detail) => detail.requestedLeafExists), [undefined, undefined]);
});

test("a full GET still provides a default page for a genuinely absent leaf", async (t) => {
  const { id, params, manager } = await fixture(t);
  globalThis.__piSessions.delete(id);
  const response = await getDetail(new Request(`http://localhost/api/sessions/${id}?tree=summary&preserveLeaf=removed-leaf`), params);
  assert.equal(response.status, 200);
  const detail = await response.json();
  assert.equal(typeof detail.diskRevision, "string");
  assert.equal(detail.requestedLeafExists, false);
  assert.equal(detail.leafId, manager.getLeafId());
  assert.equal(detail.context.messages.at(-1).content, "Initial message");
});

test("an old cursor cannot prepend an unrelated branch after the branch changed", async (t) => {
  const { id, params, manager } = await fixture(t);
  const root = manager.getLeafId();
  manager.appendMessage({ role: "user", content: "Branch A", timestamp: 2 });
  const oldCursor = manager.getLeafId();
  manager.branch(root);
  manager.appendMessage({ role: "user", content: "Branch B", timestamp: 3 });
  const url = `http://localhost/api/sessions/${id}/context?leafId=${manager.getLeafId()}&before=${oldCursor}`;
  assert.equal((await getContext(new Request(url), params)).status, 409);
});

test("batch metadata is limited, untrusted requests are refused, and unknown ids do not discover files", async (t) => {
  const { id } = await fixture(t);
  assert.equal((await probe(Array.from({ length: 11 }, () => id))).status, 400);
  assert.equal((await probe([id], { origin: "https://foreign.invalid" })).status, 403);
  const response = await probe([id, "nonexistent-id", id]);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const { revisions } = await response.json();
  assert.equal(typeof revisions[id], "string");
  assert.equal(revisions["nonexistent-id"], null);
});
