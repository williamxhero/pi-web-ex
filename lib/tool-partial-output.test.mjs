import assert from "node:assert/strict";
import test from "node:test";
import { withToolPartialOutput } from "./tool-partial-output.ts";

test("reuses merged tool output for the same result and partial references", () => {
  const result = {
    role: "toolResult",
    toolCallId: "call",
    toolName: "test",
    isError: true,
    timestamp: 0,
    content: [{ type: "text", text: "Failed" }],
  };
  const partial = [{ type: "text", text: "Progress" }];
  const merged = withToolPartialOutput(result, partial);

  assert.deepEqual(merged.content, [...result.content, ...partial]);
  assert.equal(withToolPartialOutput(result, partial), merged);

  const nextPartial = [{ type: "text", text: "More progress" }];
  const nextMerged = withToolPartialOutput(result, nextPartial);
  assert.notEqual(nextMerged, merged);
  assert.deepEqual(nextMerged.content, [...result.content, ...nextPartial]);
  assert.equal(withToolPartialOutput(result, partial), merged);

  const nextResult = { ...result, content: [{ type: "text", text: "Cancelled" }] };
  const replaced = withToolPartialOutput(nextResult, partial);
  assert.notEqual(replaced, merged);
  assert.deepEqual(replaced.content, [...nextResult.content, ...partial]);
});

test("returns the original result when the partial output is already present", () => {
  const content = [{ type: "text", text: "Already reported" }];
  const result = { isError: true, content };

  assert.equal(withToolPartialOutput(result, content), result);
});
