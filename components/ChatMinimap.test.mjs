import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createJiti } from "jiti";

registerHooks({
  load(url, context, nextLoad) {
    if (!url.endsWith(".module.css")) return nextLoad(url, context);
    return {
      format: "module",
      shortCircuit: true,
      source: "export default new Proxy({}, { get: (_, key) => String(key) });",
    };
  },
});

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const { AssistantOutline, PreviewTimestamp, collectPreviewTurns } = await jiti.import("./ChatMinimap.tsx");
const { getTurnAnchors } = await jiti.import("../lib/message-display.ts");

test("renders math in headings without disabling heading navigation", () => {
  const html = renderToStaticMarkup(
    React.createElement(AssistantOutline, {
      markdown: String.raw`# Inline $f_{k,t+1}$

## Parentheses \(x^2 + y^2\)`,
      onHeadingClick() {},
    }),
  );

  assert.match(html, /class="katex"/);
  assert.match(html, /data-preview-heading-index="0"/);
  assert.match(html, /data-preview-heading-index="1"/);
  assert.doesNotMatch(html, /disabled=""/);
});

test("shows the local date and minutes with seconds on separate lines", () => {
  const date = new Date(2026, 2, 4, 19, 5, 9);
  const html = renderToStaticMarkup(React.createElement(PreviewTimestamp, { timestamp: date.getTime() }));
  assert.match(html, /<time[^>]*><span>03\/04<\/span><span>05:09<\/span><\/time>/);
  for (const timestamp of [undefined, NaN]) {
    assert.equal(renderToStaticMarkup(React.createElement(PreviewTimestamp, { timestamp })), "");
  }
});

const user = (content) => ({ role: "user", content });
const reply = (text) => ({ role: "assistant", content: [{ type: "text", text }] });
const custom = (customType, display = true) => ({ role: "custom", customType, display, content: customType });
const tool = { role: "assistant", content: [{ type: "toolCall", id: "tool", name: "read", arguments: {} }] };

function preview(messages, anchors, openTail = false) {
  const refs = messages.map((_, index) => ({ index }));
  return collectPreviewTurns(messages, anchors, refs, openTail).map(({ userMessage, assistant }) => ({
    question: userMessage?.content,
    answer: assistant?.markdown,
    answerRef: assistant?.element?.index,
  }));
}

test("previews user questions and final replies without extension entries or process messages", () => {
  assert.deepEqual(preview([
    user("Question"), reply("Checking"), tool, reply("Final reply"),
    custom("pi-web:subagent-notification"), custom("subagent-notification"),
    custom("compaction"), reply("Reply after compaction"),
    custom("hidden-trigger", false), reply("Reply to trigger"), user("Unanswered"),
  ], [true, false, false, false, true, true, true, false, true, false, true]), [
    { question: "Question", answer: "Final reply", answerRef: 3 },
    { question: undefined, answer: "Reply after compaction", answerRef: 7 },
    { question: undefined, answer: "Reply to trigger", answerRef: 8 },
    { question: "Unanswered", answer: undefined, answerRef: undefined },
  ]);
});

test("omits auto-continue guidance while keeping the Agent's final replies", () => {
  const messages = [
    user("Implement the fix"),
    { ...reply("Initial result"), stopReason: "stop" },
    { ...custom("loop-to-done.supervisor"), content: "Continue by checking the result" },
    { ...reply("Verification complete"), stopReason: "stop" },
  ];
  const anchors = getTurnAnchors(messages);
  assert.equal(anchors[2], true);
  assert.deepEqual(preview(messages, anchors), [
    { question: "Implement the fix", answer: "Initial result", answerRef: 1 },
    { question: undefined, answer: "Verification complete", answerRef: 3 },
  ]);
});

test("previews a reply whose question is on an older page and omits a live turn's draft", () => {
  assert.deepEqual(preview([
    reply("Older final reply"), user("Working question"), reply("Still working"), tool,
  ], [false, true, false, false], true), [
    { question: undefined, answer: "Older final reply", answerRef: 0 },
    { question: "Working question", answer: undefined, answerRef: undefined },
  ]);
});
