import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { renderHook } from "./__fixtures__/react-hook-shim.mjs";

const shim = fileURLToPath(new URL("./__fixtures__/react-hook-shim.mjs", import.meta.url));
const jiti = createJiti(import.meta.url, { tsconfigPaths: true, alias: { react: shim } });
const { useAgentSession } = await jiti.import("./useAgentSession.ts");
const { loopToolbarState } = await jiti.import("../lib/loop-to-done-toolbar.ts");
const id = "saved";
const detail = (policy) => ({
  sessionId: id, leafId: "u", ...policy,
  context: { messages: [{ role: "user", content: "Saved conversation", timestamp: 1 }], entryIds: ["u"], oldestEntryId: "u", hasMore: false, model: null, thinkingLevel: "off" },
});
const command = (data) => Response.json({ success: true, data });
const tools = [{ name: "read", active: true }];

async function setup(t, policy, relation, onCommand = () => undefined, onSystemToolsChange) {
  t.mock.method(console, "error", () => {});
  globalThis.document = Object.assign(new EventTarget(), { visibilityState: "visible" });
  globalThis.window = new EventTarget();
  globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
  globalThis.cancelAnimationFrame = clearTimeout;
  globalThis.EventSource = class { readyState = 0; close() { this.readyState = 2; } };
  const loaded = Promise.withResolvers();
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const { pathname } = new URL(input, "http://localhost");
    if (pathname === `/api/sessions/${id}`) return Response.json(detail(policy));
    if (pathname === `/api/sessions/${id}/state`) { loaded.resolve(); return Response.json({ running: false }); }
    if (pathname === `/api/agent/${id}` && init?.body) {
      return onCommand(JSON.parse(init.body)) ?? command(null);
    }
    return Response.json({ modelList: [] });
  });
  const hook = renderHook(useAgentSession, { session: { id, cwd: "/project", path: "/saved.jsonl", relation }, newSessionCwd: null, newSessionDraftKey: null, onSystemToolsChange, t: (key) => key });
  t.after(() => hook.unmount());
  await loaded.promise;
  hook.flush();
  return hook;
}

function toolbar({ result }) {
  assert.equal(result.loading, false);
  assert.equal(result.messages[0]?.content, "Saved conversation");
  return loopToolbarState(result.extensionStatuses, true, result.chatOnly).enabled;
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

test("an empty profile that loads extensions is not Chat only", async (t) => {
  const profile = await setup(t, { toolNames: [], chatOnly: false }, { kind: "subagent" });
  assert.equal(toolbar(profile), false);
});

test("an unpinned side chat with no active tools still shows auto-continue", async (t) => {
  const hook = await setup(t, {}, { kind: "side" }, ({ type }) => {
    if (type === "get_tools") return command([]);
  });
  await hook.result.loadTools(id);
  hook.flush();
  assert.equal(toolbar(hook), false);
});
