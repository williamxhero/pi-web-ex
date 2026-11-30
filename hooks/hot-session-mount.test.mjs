import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createJiti } from "jiti";

const shim = fileURLToPath(new URL("./__fixtures__/react-hook-shim.mjs", import.meta.url));
const jiti = createJiti(import.meta.url, { tsconfigPaths: true, alias: { react: shim } });
const { renderHook } = await import(pathToFileURL(shim).href);
const { useAgentSession } = await jiti.import("./useAgentSession.ts");
const { setSessionViewSnapshot, clearSessionViewCache } = await jiti.import("@/lib/session-view-cache");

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
