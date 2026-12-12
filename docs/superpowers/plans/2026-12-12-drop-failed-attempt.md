# Drop the Failed Attempt Before the Next Prompt — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When a prompt starts a new run, the trailing assistant message that failed (`stopReason: "error"`) leaves the model's context and the transcript.

**Architecture:** The wrapper appends pi's own `context_edit(targetId, null)` and refreshes the context before `inner.prompt()`, then emits a pi-web wire event. `buildSessionContext()` honours any null edit when it builds a branch, so every view that reads through it hides the entry at once.

**Tech Stack:** TypeScript, Next.js, pi SDK (`SessionManager.appendContextEdit`, `AgentSession.refreshContext`), node:test with `jiti`.

**Spec:** `docs/superpowers/specs/2026-12-12-drop-failed-attempt-design.md`

## Global Constraints

- Append only. Never rewrite or truncate a `.jsonl`; the `context_edit` entry is the record.
- `hasMore`/`oldestEntryId` keep coming from the raw slice, so a paging cursor does not move.
- Single test run shape: `node --experimental-strip-types --test <file>`; typecheck `node_modules/.bin/tsc --noEmit`; lint `npm run lint`.
- Never run `next build` while the dev server on 30141 is live.
- The working tree already holds another change (`connected.queuedMessages`, `mergedQueuedMessages`) in `lib/agent-session-wrapper.ts`, `lib/agent-events.ts`, `lib/agent-event-stream.ts`, `hooks/useAgentSession.ts`, `lib/session-view-cache.ts`, `docs/agents/sessions.md`. Stage only this plan's files; never `git add -A`.
- Chat copy and comments follow the repo's voice: state the mechanism, no changelog phrasing.

## Review Focus

- A tip that is a user message (prompt accepted, run never started): nothing is dropped, no error, no edit.
- A tip that is a normal answer, an aborted reply, or a failed one already described by another null edit: no second edit.
- A tail page read whose edit sits above the page (newer than the target): the target still hides on the older page.
- Two prompts in a row before a run starts: exactly one edit, and the send still succeeds.
- A `replacement` edit on the same entry: the raw message keeps displaying.

---

### Task 1: The reader hides an entry a null edit targets

**Files:**
- Modify: `lib/session-reader.ts:1008-1040` (`buildSessionContext`), and a new private helper beside it
- Test: `lib/session-reader.test.mjs:1502-1545` (rewrite), plus two new tests in the same file

**Interfaces:**
- Consumes: `SessionEntry` from the SDK (`type: "context_edit"`, `targetId`, `replacement`).
- Produces: nothing exported; `buildSessionContext(entries, leafId?, options?)` keeps its signature and its `SessionContext` shape, and now omits targeted entries from `messages`/`entryIds`.

- [ ] **Step 1: Rewrite the existing context-edit test to state the new rule**

Replace the body from `const entries = [...]`'s `context_edit` assertion block in `test("hides transcript system messages and metadata entries while keeping entry ids aligned", ...)` so it ends with:

```javascript
  const context = buildSessionContext(entries);

  // A null edit says the model never had this entry: the transcript hides it too.
  assert.deepEqual(context.entryIds, ["u1", "u2"]);
  assert.deepEqual(context.messages.map((message) => message.role), ["user", "user"]);
  assert.equal(JSON.stringify(context).includes("expert coding assistant"), false);
  // The cursor still points at the raw oldest entry, so the next page starts at its parent.
  const tail = buildSessionContext(entries, undefined, { tail: 2 });
  assert.deepEqual(tail.entryIds, ["u2"]);
  assert.equal(tail.oldestEntryId, "a1");
  assert.equal(tail.hasMore, true);
```

Also replace the test's title with `"hides transcript system messages, metadata entries and a null-edited entry while keeping entry ids aligned"`.

- [ ] **Step 2: Add the two rule tests**

```javascript
test("a replacement edit keeps the raw message on screen", () => {
  const entries = [
    userEntry("u1", null, "hello"),
    assistantEntry("a1", "u1", "hi"),
    { type: "context_edit", id: "edit", parentId: "a1", timestamp: "2026-01-01T00:00:03.000Z",
      targetId: "a1", replacement: { content: [{ type: "text", text: "shortened" }] } },
  ];
  assert.deepEqual(buildSessionContext(entries).entryIds, ["u1", "a1"]);
});

test("an edit on another branch does not hide the message here", () => {
  const entries = [
    userEntry("u1", null, "hello"),
    assistantEntry("a1", "u1", "first try"),
    { type: "context_edit", id: "edit", parentId: "a1", timestamp: "2026-01-01T00:00:03.000Z",
      targetId: "a1", replacement: null },
    userEntry("u2", "edit", "second try"),
    userEntry("u3", "a1", "other branch"),
  ];
  assert.deepEqual(buildSessionContext(entries, "u3").entryIds, ["u1", "a1", "u3"]);
  assert.deepEqual(buildSessionContext(entries, "u2").entryIds, ["u1", "u2"]);
});
```

- [ ] **Step 3: Run the tests to see the first fail**

Run: `node --experimental-strip-types --test lib/session-reader.test.mjs`
Expected: FAIL on `assert.deepEqual(context.entryIds, ["u1","u2"])` with actual `["u1","a1","u2"]`; the replacement and other-branch tests pass already.

- [ ] **Step 4: Implement the rule**

Add beside `sliceActiveBranch` in `lib/session-reader.ts`:

```typescript
/**
 * Entries a branch's `context_edit` with a null replacement removes from model
 * context (`SessionManager.buildSessionProjection`). The transcript follows the
 * same rule, so an attempt the model never had is not shown as history; an edit
 * that replaces an entry instead leaves it on screen, since the model did read
 * a variant of it.
 */
function omittedOnBranch(entries: readonly SessionEntry[], leafId?: string | null): ReadonlySet<string> {
  const omitted = new Set<string>();
  if (!entries.some((entry) => entry.type === "context_edit")) return omitted;
  const byId = new Map<string, SessionEntry>();
  for (const entry of entries) byId.set(entry.id, entry);
  let current = leafId ? byId.get(leafId) : entries[entries.length - 1];
  while (current) {
    if (current.type === "context_edit" && current.replacement === null) omitted.add(current.targetId);
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  return omitted;
}
```

In `buildSessionContext`, after `const pageContext = ...`:

```typescript
  const omitted = omittedOnBranch(entries, leafId);
```

and in the conversion loop, before converting:

```typescript
    if (omitted.has(entry.id)) continue;
```

- [ ] **Step 5: Run the tests to see them pass**

Run: `node --experimental-strip-types --test lib/session-reader.test.mjs`
Expected: PASS, including the rewritten and both new tests.

- [ ] **Step 6: Commit**

```bash
git add lib/session-reader.ts lib/session-reader.test.mjs
git commit -m "Hide an entry a null context edit removes from model context"
```

---

### Task 2: The wrapper drops the trailing failed attempt

**Files:**
- Modify: `lib/agent-session-wrapper.ts` (`runPrompt`, at `this.lastRunAborted = false` / before `const runPrompt = ...` around line 1935), new private method after `announceUserMessageEntry` (around line 775)
- Modify: `lib/agent-events.ts` (the `PiWebAgentEvent` union)
- Test: `lib/agent-session-wrapper-failed-attempt.test.mjs` (create)

**Interfaces:**
- Consumes: `this.inner.sessionManager.getBranch()`, `appendContextEdit(targetId, null)`, `this.inner.refreshContext()`, `this.emitPiWeb(event)`.
- Produces: `PiWebAgentEvent` gains `{ type: "history_omitted"; entryIds: string[] }`; private `dropTrailingFailedAttempt(): void` on `AgentSessionWrapper`.

- [ ] **Step 1: Write the failing test**

Create `lib/agent-session-wrapper-failed-attempt.test.mjs` modelled on `lib/rpc-manager-compaction-queue.test.mjs`'s fake inner (real `SessionManager`, no SDK session):

```javascript
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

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
      inner.prompts.push({ message, streamingBehavior: options?.streamingBehavior });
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

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), "pi-web-failed-attempt-"));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  const manager = SessionManager.create(root, sessionDir);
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
  assert.deepEqual(inner.prompts.map(({ message }) => message), ["continue"]);
});

test("a second prompt adds no second edit", async (t) => {
  const { manager, wrapper } = await setup(t);
  await wrapper.send({ type: "prompt", message: "continue" });
  await wrapper.send({ type: "prompt", message: "and again" });
  assert.equal(edits(manager).length, 1);
});

test("a normal or aborted answer is left alone", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-failed-attempt-ok-"));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  const manager = SessionManager.create(root, sessionDir);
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

test("a steer into a running session leaves the branch untouched", async (t) => {
  const { manager, inner, wrapper } = await setup(t);
  inner.isStreaming = true;
  await wrapper.send({ type: "prompt", message: "steer", streamingBehavior: "steer" });
  assert.equal(edits(manager).length, 0);
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `node --experimental-strip-types --test lib/agent-session-wrapper-failed-attempt.test.mjs`
Expected: FAIL — `edits(manager)` is empty, `inner.refreshes` is 0.

- [ ] **Step 3: Emit the wire event type**

In `lib/agent-events.ts`, add to `PiWebAgentEvent` beside `user_message_entry`:

```typescript
  | { type: "history_omitted"; entryIds: string[] }
```

with the comment `/** The transcript dropped these entries (a failed attempt the next prompt replaced); read the history again. */`.

- [ ] **Step 4: Implement `dropTrailingFailedAttempt`**

Add after `announceUserMessageEntry` in `lib/agent-session-wrapper.ts`:

```typescript
  /**
   * pi persists a request that failed as an assistant message with `stopReason: "error"`.
   * pi's own retry and resume omit it with a context edit (`_omitRecoveryAttempt`), so the
   * model never reads the failure back. The next prompt means the same thing: drop the
   * attempt the request never finished. A steer or follow-up joins a run that is answering
   * now, so the branch is left alone; a prompt that names a command (`/compact`) drops it too,
   * since the failure is over either way.
   */
  private dropTrailingFailedAttempt(): void {
    const manager = this.inner.sessionManager;
    const branch = manager.getBranch();
    // Usage, model changes, labels and our own custom entries can follow the
    // failure; the attempt is the branch's last message.
    let index = branch.length - 1;
    while (index >= 0 && branch[index].type !== "message") index--;
    const entry = branch[index];
    if (!entry || entry.type !== "message") return;
    const message = entry.message;
    if (message.role !== "assistant" || message.stopReason !== "error") return;
    // A prompt sent before a run starts has already dropped it: the tip is our
    // own edit, and one is enough.
    if (branch.some((other) => other.type === "context_edit" && other.targetId === entry.id && other.replacement === null)) return;
    manager.appendContextEdit(entry.id, null);
    // pi's finalized transcript is its own copy: the edit is not in it until it is rebuilt.
    this.inner.refreshContext();
    this.emitPiWeb({ type: "history_omitted", entryIds: [entry.id] });
  }
```

and call it in `runPrompt` immediately before `const runPrompt = () => this.inner.prompt(...)`:

```typescript
      if (!streamingBehavior && !this.inner.isStreaming) this.dropTrailingFailedAttempt();
```

- [ ] **Step 5: Run the tests to see them pass**

Run: `node --experimental-strip-types --test lib/agent-session-wrapper-failed-attempt.test.mjs`
Expected: PASS, 4 tests.

- [ ] **Step 6: Typecheck**

Run: `node_modules/.bin/tsc --noEmit`
Expected: no output. If `PiWebAgentEvent` needs a consumer update, it fails here and Task 3 fixes it.

- [ ] **Step 7: Commit**

```bash
git add lib/agent-session-wrapper.ts lib/agent-events.ts lib/agent-session-wrapper-failed-attempt.test.mjs
git commit -m "Drop the failed attempt when the next prompt starts"
```

---

### Task 3: The page follows the event, and the docs match

**Files:**
- Modify: `hooks/useAgentSession.ts` (the event switch, beside `case "prompt_error"` at ~2034)
- Modify: `docs/agents/chat-transcript.md:87`
- Modify: `docs/agents/sessions.md` (the warm-switching list)

**Interfaces:**
- Consumes: `{ type: "history_omitted"; entryIds: string[] }` from Task 2; `loadSession(sid)` in the same hook.

- [ ] **Step 1: Handle the event**

In the `switch (event.type)` of `hooks/useAgentSession.ts`, beside `case "prompt_error"`:

```typescript
      case "history_omitted":
        // A failed attempt the prompt just replaced: the server omitted it, so the
        // next history read is what drops its row. Same read as the end of a run.
        if (sid && event.entryIds.length > 0) void loadSession(sid);
        break;
```

(`sid` is the local `const sid = sessionIdRef.current` that the neighbouring cases use; reuse that declaration, do not add a new one.)

- [ ] **Step 2: Typecheck and lint**

Run: `node_modules/.bin/tsc --noEmit; npm run lint`
Expected: both clean.

- [ ] **Step 3: Update the two notes**

`docs/agents/chat-transcript.md:87` becomes: "context_edit entries that replace an earlier entry's content leave it on screen; a `null` replacement says the model never had it, so the transcript hides that message and its id (a failed attempt the next prompt dropped, `history_omitted`). Raw history keeps the entry."

In `docs/agents/sessions.md`, append to the warm-switching list: "A prompt sent after a request failed appends pi's `context_edit` with a `null` replacement for that assistant message and refreshes the context before the run starts; `history_omitted` makes the transcript read the history again at once, so the failed attempt's row disappears when the user sends rather than at the run's end. A steer, a follow-up, or a prompt beside a running session leaves the branch alone."

- [ ] **Step 4: Optional acceptance against a real session**

Copy a session whose tip is an errored assistant into its own file, open it in Pi Web, and send a prompt with a working model: the red row disappears as the send is accepted, and `~/.pi/agent/sessions/...` gains one `context_edit` line. Skip when no such session is at hand.

- [ ] **Step 5: Commit**

```bash
git add hooks/useAgentSession.ts docs/agents/chat-transcript.md docs/agents/sessions.md
git commit -m "Read the history again when the server omits an entry"
```