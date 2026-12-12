# Drop the failed attempt when the next prompt starts

## Problem

A turn that fails with a provider error is persisted as an assistant message with `stopReason: "error"` and no content (`session jsonl` line 845 of `01a263af-4b46-7368-ab0c-88c9398f27e3`: `"content": [], "stopReason": "error", "errorMessage": "No route is currently available for this model."`). It stays on the branch, so the next prompt sends it to the provider again, and the transcript keeps a red bubble the user has to read past.

## Goal

When the next prompt starts a new run, that trailing failed attempt leaves the model's context and the transcript, as if the user had steered instead. It must not be sent to the provider, and it must not be shown in the chat.

## Decisions

**Omit, don't rewrite.** pi already has the mechanism: `SessionManager.appendContextEdit(targetId, null)` plus `refreshContext()`, which replaces `agent.state.messages` with the projection. pi uses exactly this in `_omitRecoveryAttempt()` (`agent-session.js:906`), called on retry and on resume. pi-web appends the same entry; the `.jsonl` stays append-only, and the entry is the log the user asked to keep.

**Which message.** Walk back from the leaf over entries that are not messages (`usage`, `model_change`, `label`, `custom` such as `pi-web:project-command-outcome` and `codemode-store`, older `context_edit`) to the last message entry. Omit it only when it is an assistant message with `stopReason: "error"`. A missing `parentId` or any other tip (user message, aborted, running tool call) is a no-op.

**When.** In `AgentSessionWrapper.runPrompt()`, after it takes the lease and before `session.prompt()`, and only for a real prompt: a `steer`/`followUp` (`streamingBehavior` set) or a run that is already streaming leaves the branch untouched. A prompt that names a command (`/compact`) drops it too: the failure is over either way. A failed prompt is not counted as a failed send: the wrapper never refuses because of this.

**One rule, read everywhere.** `buildSessionContext()` drops every entry that a branch `context_edit` with a `null` replacement targets, computing the omitted ids from the sliced branch and skipping them while converting. `hasMore`/`oldestEntryId` keep coming from the raw slice, so paging cursors do not move. This reverses the current tested rule (`lib/session-reader.test.mjs:1503-1542` asserts such a target is still displayed); the test is rewritten to state the new rule and why. Entries sent with a `replacement` still display their raw text: a variant the model saw is not the same as one it never saw.

Inherited by the transcript, the session preview and the session page, because they read through the same function.

**Not the search index.** `lib/session-search.ts` searches the file's raw text and is not branch-aware: it already matches messages on abandoned branches, which the transcript does not show either. Filtering null-edited entries there would need a second pass over every file on each keystroke to fix one narrow case (a failed attempt that had already streamed text), and would still leave the dead-branch gap. Search keeps reading the file; a hit on a dropped attempt opens the session without that row.

**Immediately, not at `agent_end`.** The client reads history on `agent_end`/`prompt_done`, not when it sends, so the old bubble would stand for the whole next turn. The server emits a pi-web wire event `{ type: "history_omitted", entryIds }` after the edit, and the client answers it with the same `loadSession(sid)` that `agent_end` uses. No reducer surgery, and every open view of that session follows.

## Out of scope

- Exported HTML (`app/api/sessions/[id]/export/route.ts` runs pi's own `exportFromFile` and shows raw history).
- Physically truncating or rewriting the `.jsonl`; the composer's optimistic `!` truncation is a separate path.
- Replacing an entry's content for display, and any UI for reviewing dropped attempts.

## Verification

- `lib/session-reader.test.mjs`: a `null` edit hides the target and its id; a `replacement` edit does not; an edit on another branch does not hide a message here; paging keeps its cursor.
- `lib/agent-session-wrapper-failed-attempt.test.mjs`: a prompt after a trailing error appends one `context_edit` and refreshes, so the wrapper's context no longer holds the message; a second prompt adds nothing; a normal answer, a steer, and a streaming session are no-ops.
- A search run is not part of the state this change verifies (see "Not the search index").
- `node --test` on those files, `node_modules/.bin/tsc --noEmit`, `npm run lint`.
- Docs: `docs/agents/chat-transcript.md:87` and `docs/agents/sessions.md`.