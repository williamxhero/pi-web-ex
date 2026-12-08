import assert from "node:assert/strict";
import { test } from "node:test";
import { deferred, jiti, renderSession, sessionRead } from "./__fixtures__/agent-session-harness.mjs";

const { setSessionViewSnapshot } = await jiti.import("@/lib/session-view-cache");
const sid = "s1";
const handshake = (isStreaming) => ({ type: "connected", sessionId: sid, isStreaming });
const base = { role: "user", content: "Old prompt", timestamp: 1 };
const missed = { role: "assistant", content: [{ type: "text", text: "Committed while away" }], timestamp: 2 };
const page = (advanced) => sessionRead(sid, {
  leafId: advanced ? "reply" : "prompt", preservesLeaf: true,
  context: { messages: advanced ? [base, missed] : [base], entryIds: advanced ? ["prompt", "reply"] : ["prompt"], oldestEntryId: "prompt" },
});
function warm() {
  setSessionViewSnapshot({ sessionId: sid, revision: "disk-a", diskRevision: "disk-a", leafId: "prompt", loadedEntryIds: ["prompt"], ...page(false).context });
}
function assertCaughtUp(hook) {
  assert.deepEqual(hook.result.entryIds, ["prompt", "reply"]);
  assert.deepEqual(hook.result.messages, [base, missed]);
  assert.equal(hook.result.canShowLiveTail, true);
}

test("a warm idle attach sees a run that finished between the foreground check and subscription", async (t) => {
  warm();
  const view = await renderSession(t, { connect: false, server: { read: () => new Response(null, { status: 204 }) } });
  assert.deepEqual(view.hook.result.entryIds, ["prompt"]);
  view.server.read = () => page(true);
  await view.emit(handshake(false));
  assertCaughtUp(view.hook);
});

for (const streaming of [false, true]) {
  test(`cold attach (${streaming ? "streaming" : "idle"}) checks history after an older mount read, without a new message event`, async (t) => {
    const opening = deferred();
    const view = await renderSession(t, { connect: false, server: { read: () => opening.promise } });
    view.server.read = () => page(true);
    await view.emit(handshake(streaming));
    opening.resolve(page(false));
    await view.step();
    assertCaughtUp(view.hook);
    assert.equal(view.hook.result.loading, false);
    assert.ok(view.requests.some(({ url }) => url === `/api/sessions/${sid}/state`), "cold mount still hydrates runtime state");
  });
}

test("a second connection supersedes an unfinished attach even when the run has since finished", async (t) => {
  const view = await renderSession(t, { connect: false, server: { read: () => page(false) } });
  const old = deferred();
  view.server.read = () => old.promise;
  await view.emit(handshake(true));
  view.open()[0].onerror();
  await view.tick(1_000);
  view.server.read = () => page(true);
  await view.emit(handshake(false));
  assertCaughtUp(view.hook);
  old.resolve(page(false));
  await view.step();
  assertCaughtUp(view.hook);
});

test("a failed attach retries without a later message and keeps the selected transcript until verified", async (t) => {
  const view = await renderSession(t, { connect: false, server: { read: () => page(false) } });
  view.server.read = () => new Response(null, { status: 503 });
  await view.emit(handshake(true));
  assert.deepEqual(view.hook.result.messages, [base]);
  assert.equal(view.hook.result.canShowLiveTail, false);
  view.server.read = () => page(true);
  await view.tick(1_000);
  assertCaughtUp(view.hook);
});

test("unmounting during retry backoff makes no more attach reads", async (t) => {
  const view = await renderSession(t, { connect: false, server: { read: () => page(false) } });
  let attempts = 0;
  view.server.read = () => { attempts++; throw new TypeError("offline"); };
  await view.emit(handshake(false));
  assert.equal(attempts, 1);
  view.unmount();
  await view.tick(30_000);
  assert.equal(attempts, 1);
});
