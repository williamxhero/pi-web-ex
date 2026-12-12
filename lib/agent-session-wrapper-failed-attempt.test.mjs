// A request that failed leaves an errored assistant message at the branch tip. The
// next prompt means the same thing pi's own retry does: the model never had that
// attempt, so it is omitted before the prompt runs (pi's `_omitRecoveryAttempt`).
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { SessionManager } from "@earendil-works/pi-coding-agent";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");

const FAILURE = "No route is currently available for this model.";

function makeInner(manager) {
  const listeners = new Set();
  const inner = {
    sessionId: manager.getSessionId(),
    sessionFile: manager.getSessionFile(),
    sessionManager: manager,
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    autoCompactionEnabled: true,
    autoRetryEnabled: true,
    pendingMessageCount: 0,
    model: undefined,
    systemPrompt: "",
    agent: { state: { messages: [] } },
    extensionRunner: {},
    steering: [],
    followUp: [],
    prompts: [],
    refreshes: 0,
    prompt(message, options) {
      // What the model is about to read, captured where the request is made.
      inner.prompts.push({ message, streamingBehavior: options?.streamingBehavior, context: inner.agent.state.messages.map((entry) => entry.role) });
      options?.preflightResult?.("started");
      return Promise.resolve();
    },
    // pi replaces the finalized transcript with its context; the omission is only
    // real if the next prompt's context no longer holds the message.
    refreshContext() {
      inner.refreshes += 1;
      inner.agent.state.messages = manager.buildSessionContext().messages;
    },
    getSteeringMessages: () => [...inner.steering],
    getFollowUpMessages: () => [...inner.followUp],
    getContextUsage: () => undefined,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    dispose() {},
  };
  inner.emit = (event) => { for (const listener of [...listeners]) listener(event); };
  return inner;
}

async function sessionDir(root) {
  const dir = join(root, "sessions");
  await mkdir(dir);
  return dir;
}

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), "pi-web-failed-attempt-"));
  const manager = SessionManager.create(root, await sessionDir(root));
  manager.appendMessage({ role: "user", content: "list the files", timestamp: 1 });
  // The SDK validates what it persists: add whatever `appendMessage` names as missing.
  const errorId = manager.appendMessage({
    role: "assistant", content: [], stopReason: "error", errorMessage: FAILURE, timestamp: 2,
  });
  const inner = makeInner(manager);
  const wrapper = new AgentSessionWrapper(inner);
  const events = [];
  wrapper.onEvent((event) => events.push(event));
  wrapper.start();
  t.after(async () => { wrapper.destroy(); await rm(root, { recursive: true, force: true }); });
  return { manager, inner, wrapper, events, errorId };
}

const edits = (manager) => manager.getBranch().filter((entry) => entry.type === "context_edit");

test("a prompt after a failed attempt omits it and refreshes the context", async (t) => {
  const { manager, inner, wrapper, events, errorId } = await setup(t);

  await wrapper.send({ type: "prompt", message: "continue" });

  const [edit] = edits(manager);
  assert.equal(edit.targetId, errorId);
  assert.equal(edit.replacement, null);
  assert.equal(inner.refreshes, 1);
  assert.deepEqual(inner.agent.state.messages.map((message) => message.role), ["user"]);
  assert.deepEqual(events.filter((event) => event.type === "history_omitted").map((event) => event.entryIds), [[errorId]]);
  // The prompt itself must not carry the failure to the provider.
  assert.deepEqual(inner.prompts.map(({ context }) => context), [["user"]]);
  assert.deepEqual(inner.prompts.map(({ message }) => message), ["continue"]);
});

test("the failed request's own tool results are omitted with it", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-failed-attempt-tools-"));
  const manager = SessionManager.create(root, await sessionDir(root));
  manager.appendMessage({ role: "user", content: "list the files", timestamp: 1 });
  const errorId = manager.appendMessage({
    role: "assistant",
    content: [{ type: "toolCall", id: "call-1", name: "read", arguments: {} }],
    stopReason: "error", errorMessage: FAILURE, timestamp: 2,
  });
  const resultId = manager.appendMessage({
    role: "toolResult", toolCallId: "call-1", toolName: "read",
    content: [{ type: "text", text: "partial output" }], timestamp: 3,
  });
  const inner = makeInner(manager);
  const wrapper = new AgentSessionWrapper(inner);
  wrapper.start();
  t.after(async () => { wrapper.destroy(); await rm(root, { recursive: true, force: true }); });

  await wrapper.send({ type: "prompt", message: "continue" });

  assert.deepEqual(edits(manager).map((edit) => edit.targetId), [errorId, resultId]);
  assert.deepEqual(inner.prompts.map(({ context }) => context), [["user"]]);
});

test("a second prompt adds no second edit", async (t) => {
  const { manager, wrapper } = await setup(t);
  await wrapper.send({ type: "prompt", message: "continue" });
  await wrapper.send({ type: "prompt", message: "and again" });
  assert.equal(edits(manager).length, 1);
});

test("a normal or aborted answer is left alone", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-failed-attempt-ok-"));
  const manager = SessionManager.create(root, await sessionDir(root));
  manager.appendMessage({ role: "user", content: "hi", timestamp: 1 });
  manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "hello" }], stopReason: "stop", timestamp: 2 });
  const inner = makeInner(manager);
  const wrapper = new AgentSessionWrapper(inner);
  wrapper.start();
  t.after(async () => { wrapper.destroy(); await rm(root, { recursive: true, force: true }); });

  await wrapper.send({ type: "prompt", message: "next" });
  assert.equal(edits(manager).length, 0);
  assert.equal(inner.refreshes, 0);
});

test("an answer the user stopped is left alone", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-failed-attempt-aborted-"));
  const manager = SessionManager.create(root, await sessionDir(root));
  manager.appendMessage({ role: "user", content: "hi", timestamp: 1 });
  manager.appendMessage({ role: "assistant", content: [], stopReason: "aborted", timestamp: 2 });
  const inner = makeInner(manager);
  const wrapper = new AgentSessionWrapper(inner);
  wrapper.start();
  t.after(async () => { wrapper.destroy(); await rm(root, { recursive: true, force: true }); });

  await wrapper.send({ type: "prompt", message: "next" });
  assert.equal(edits(manager).length, 0);
  assert.equal(inner.refreshes, 0);
});

test("a steer into a running session leaves the branch untouched", async (t) => {
  const { manager, inner, wrapper } = await setup(t);
  inner.isStreaming = true;
  await wrapper.send({ type: "prompt", message: "steer", streamingBehavior: "steer" });
  assert.equal(edits(manager).length, 0);
});