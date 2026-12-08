import assert from "node:assert/strict";
import test from "node:test";
import { deferred, refusal, renderSession, sessionRead } from "./__fixtures__/agent-session-harness.mjs";

// `/compact` must not hold the composer hostage. runBuiltinCommand keeps the
// composer's <fieldset> disabled until the builtin command resolves, and a
// manual compaction is a blocking POST for the whole compaction, so awaiting it
// in the command handler left the input box dead until a remount. The command
// completes at once and runs the compaction detached (the Compact button's
// handleCompact), which reports itself: Compacting status, Stop compaction,
// result banner, error.

async function setup(t, { session, props = {} } = {}) {
  const restored = [];
  // The compact POST blocks for the whole compaction, as the real one does.
  const compaction = deferred();
  // The session read after the compaction, held so the test can look in between.
  const reads = [];
  const chatInputRef = { current: { prependText: (text) => restored.push(text), rekeyDraft() {} } };
  const harness = await renderSession(t, {
    ...(session === undefined ? {} : { session }),
    props: { chatInputRef, ...props },
    server: { commands: { compact: () => compaction.promise } },
  });
  harness.server.read = (sid) => {
    const read = deferred();
    reads.push({ sid, resolve: () => read.resolve(sessionRead(sid)) });
    return read.promise;
  };
  const compacts = () => harness.commands().filter((command) => command.type === "compact");
  return { ...harness, restored, reads, compacts, compaction };
}

test("/compact completes at once and runs the compaction detached", async (t) => {
  const { hook, emit, step, notices, compacts, compaction, reads } = await setup(t);
  // An earlier compaction's banner is still up.
  await emit({ type: "compaction_start", reason: "threshold" },
    { type: "compaction_end", reason: "threshold", result: { tokensBefore: 9, estimatedTokensAfter: 3 } });
  for (const read of reads.splice(0)) read.resolve();
  await step();
  assert.deepEqual(hook.result.compactResult, { reason: "threshold", tokensBefore: 9, estimatedTokensAfter: 3 });

  // The compact POST never resolves within this await: the command must still return.
  assert.deepEqual(await hook.result.handleBuiltinSlashCommand("/compact"), { handled: true, action: "compact" });
  await step();
  // No completion notice: the compaction's own UI is the answer.
  assert.deepEqual(notices(), []);
  assert.deepEqual(compacts().map((command) => command.type), ["compact"]);
  assert.equal(hook.result.isCompacting, false, "the pending POST does not show Compacting");
  await emit({ type: "compaction_start", reason: "manual" });
  assert.equal(hook.result.isCompacting, true);
  assert.equal(hook.result.compactResult, null);
  assert.equal(hook.result.loading, false);

  const result = { tokensBefore: 10, estimatedTokensAfter: 4 };
  // The SDK announces completion after saving history and before returning the POST result.
  await emit({ type: "compaction_end", reason: "manual", aborted: false, willRetry: false, result });
  assert.equal(hook.result.isCompacting, false);
  assert.deepEqual(hook.result.compactResult, { reason: "manual", ...result });
  compaction.resolve(result);
  await step();
  assert.deepEqual(reads.map((read) => read.sid), ["s1"]);
  assert.equal(hook.result.loading, false,
    "refreshing the compacted history must not unmount the focused composer with a loading screen");
  reads[0].resolve();
  await step();
  assert.equal(hook.result.isCompacting, false);
  assert.equal(hook.result.loading, false);
});

test("/compact passes its instructions to the detached compaction", async (t) => {
  const { hook, emit, step, compacts, compaction, reads } = await setup(t);
  assert.deepEqual(await hook.result.handleBuiltinSlashCommand("/compact keep the tests"), { handled: true, action: "compact" });
  await step();
  assert.equal(compacts()[0].customInstructions, "keep the tests");
  const result = { tokensBefore: 10, estimatedTokensAfter: 4 };
  await emit({ type: "compaction_start", reason: "manual" },
    { type: "compaction_end", reason: "manual", aborted: false, willRetry: false, result });
  compaction.resolve(result);
  await step();
  for (const read of reads) read.resolve();
  await step();
});

test("/compact gives its instructions back when the compaction fails", async (t) => {
  const { hook, emit, step, restored, compaction } = await setup(t);
  await hook.result.handleBuiltinSlashCommand("/compact keep the tests");
  await step();
  await emit({ type: "compaction_start", reason: "manual" });
  // The stream misses the SDK's failed compaction_end, so the POST reports it.
  compaction.resolve(refusal("Nothing to compact (session too small)"));
  await step();
  assert.equal(hook.result.compactError, "Nothing to compact (session too small)");
  assert.equal(hook.result.isCompacting, false);
  assert.deepEqual(restored, ["/compact keep the tests"]);
});

test("a refused compact POST never shows Compacting", async (t) => {
  const { hook, step, restored, compaction, reads } = await setup(t);
  await hook.result.handleBuiltinSlashCommand("/compact keep the tests");
  await step();
  assert.equal(hook.result.isCompacting, false);
  compaction.resolve(refusal("Session has ended"));
  await step();
  assert.equal(hook.result.compactError, "Session has ended");
  assert.equal(hook.result.isCompacting, false);
  assert.deepEqual(restored, ["/compact keep the tests"]);
  assert.deepEqual(reads, []);
});

// A fresh composer's session gets its sidebar row once the read after a command
// finds it (promoteNewSession), as after its first prompt. Before loadSession said
// what its read came to, a successful read without the state answered null, and
// neither /compact nor /name promoted the session.
test("a fresh composer's /compact gives its new session a sidebar row", async (t) => {
  const created = [];
  const { hook, emit, step, compacts, compaction, reads } = await setup(t, { session: null, props: { onSessionCreated: (row) => created.push(row.id) } });
  await hook.result.handleBuiltinSlashCommand("/compact");
  await step();
  await emit({ type: "connected", sessionId: "s1", isStreaming: false });
  assert.deepEqual(compacts().map(({ sid }) => sid), ["s1"]);
  const result = { tokensBefore: 10, estimatedTokensAfter: 4 };
  await emit({ type: "compaction_start", reason: "manual" },
    { type: "compaction_end", reason: "manual", aborted: false, willRetry: false, result });
  compaction.resolve(result);
  await step();
  assert.deepEqual(reads.map(({ sid }) => sid), ["s1"]);
  assert.deepEqual(created, []);
  reads[0].resolve();
  await step();
  assert.deepEqual(created, ["s1"]);
});

test("aborting /compact does not promote a fresh session that has no history", async (t) => {
  const created = [];
  const { hook, emit, step, server, compacts, compaction } = await setup(t, {
    session: null, props: { onSessionCreated: (row) => created.push(row.id) },
  });
  server.read = () => new Response("", { status: 404 });
  await hook.result.handleBuiltinSlashCommand("/compact");
  await step();
  await emit({ type: "connected", sessionId: "s1", isStreaming: false });
  assert.deepEqual(compacts().map(({ sid }) => sid), ["s1"]);
  await emit({ type: "compaction_start", reason: "manual" });
  await hook.result.handleAbortCompaction();
  await emit({ type: "compaction_end", reason: "manual", aborted: true, willRetry: false });
  compaction.resolve(refusal("Compaction cancelled"));
  await step();
  assert.equal(hook.result.isCompacting, false);
  assert.equal(hook.result.compactCancelled, true);
  assert.deepEqual(created, []);
});

test("/compact reads the saved summary while a pre-compaction history read is pending", async (t) => {
  const { hook, emit, step, server, compaction } = await setup(t);
  const oldRead = deferred();
  const summary = { role: "compactionSummary", summary: "Fresh compacted history", tokensBefore: 10 };
  server.read = () => oldRead.promise;
  // An earlier successful compaction has a history read in flight.
  await emit({ type: "compaction_start", reason: "threshold" },
    { type: "compaction_end", reason: "threshold", aborted: false, result: { tokensBefore: 50, estimatedTokensAfter: 30 } });
  await hook.result.handleBuiltinSlashCommand("/compact");
  await emit({ type: "compaction_start", reason: "manual" });
  server.read = (sid) => sessionRead(sid, { context: { messages: [summary], entryIds: ["compacted"] } });
  const result = { summary: summary.summary, tokensBefore: 10, estimatedTokensAfter: 4 };
  await emit({ type: "compaction_end", reason: "manual", aborted: false, willRetry: false, result });
  compaction.resolve(result);
  await step();
  const messagesAfterCompaction = hook.result.messages;
  oldRead.resolve(sessionRead("s1"));
  await step();
  assert.deepEqual(messagesAfterCompaction, [summary], "the saved summary appears before the older GET completes");
  assert.deepEqual(hook.result.messages, [summary], "the older GET cannot replace the saved summary");
});

test("a fresh composer's /name gives its new session a sidebar row", async (t) => {
  const created = [];
  const { hook, step } = await renderSession(t, {
    session: null,
    props: { chatInputRef: { current: { rekeyDraft() {} } }, onSessionCreated: (row) => created.push(row.id) },
    server: { commands: { set_session_name: () => null } },
  });
  // A command needs the session: a fresh composer starts it first (ensure_session).
  const result = await hook.result.handleBuiltinSlashCommand("/name Plans");
  await step();
  assert.deepEqual(result, { handled: true, message: "Session renamed to Plans" });
  assert.deepEqual(created, ["s1"]);
});

test("a read that does not find the session promotes nothing", async (t) => {
  const created = [];
  const { hook, step, server } = await renderSession(t, {
    session: null,
    props: { chatInputRef: { current: { rekeyDraft() {} } }, onSessionCreated: (row) => created.push(row.id) },
    server: { commands: { set_session_name: () => null } },
  });
  server.read = () => new Response("", { status: 404 });
  await hook.result.handleBuiltinSlashCommand("/name Plans");
  await step();
  assert.deepEqual(created, []);
});
