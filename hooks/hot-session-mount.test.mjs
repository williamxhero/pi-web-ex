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
