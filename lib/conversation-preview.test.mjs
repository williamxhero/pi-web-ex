import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { buildConversationPreview, mergeConversationPreview } = await createJiti(import.meta.url).import("./conversation-preview.ts");
const user = (content) => ({ role: "user", content });
const reply = (text) => ({ role: "assistant", stopReason: "stop", content: [{ type: "text", text }] });

test("projects only user prompts and final replies, with navigation IDs", () => {
  const messages = [user("Old question"), reply("Working"), reply("Final"),
    { role: "custom", customType: "loop-to-done.supervisor", display: true, content: "Continue" }, reply("Verified")];
  const rows = buildConversationPreview(messages, ["u", "work", "a", "extension", "v"]);
  assert.deepEqual(rows.map(row => [row.prompt?.entryId, row.answer?.entryId]), [["u", "a"], [undefined, "v"]]);
  assert.doesNotMatch(JSON.stringify(rows), /Working|Continue/);
});

test("reconnects a prompt to its loaded answer without duplicating the boundary turn", () => {
  const old = buildConversationPreview([user("Old"), reply("Old reply"), user("Split"), reply("Answer")], ["1", "2", "3", "4"]);
  const loaded = buildConversationPreview([reply("Answer"), user("Live")], ["4"]);
  assert.deepEqual(mergeConversationPreview(old, loaded).map(row => [row.prompt?.text, row.answer?.text]), [
    ["Old", "Old reply"], ["Split", "Answer"], ["Live", undefined],
  ]);
});
