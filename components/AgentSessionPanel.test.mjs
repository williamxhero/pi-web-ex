import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { createElement: h } = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");
const { AgentSessionPanel } = await jiti.import("./AgentSessionPanel.tsx");
const { MessageView } = await jiti.import("./MessageView.tsx");
const { setToolCallExpanded } = await jiti.import("@/lib/tool-call-expansion");
const { subagentFinalText, subagentToolDetails } = await jiti.import("@/lib/subagent-extension");

function session(id, result) {
  const time = "2026-01-01T00:00:00.000Z";
  return {
    path: `/tmp/${id}.jsonl`, id, cwd: "/tmp", created: time, modified: time, messageCount: 1, firstMessage: id,
    ...(result && { relation: { kind: "subagent", parentSessionId: "root", profile: "fixture", description: id, ...result } }),
  };
}

test("Agents rows show the run outcome, report state and safe command references independently", () => {
  const html = renderToStaticMarkup(h(I18nProvider, null, h(AgentSessionPanel, {
    rootSession: session("root"), selectedSessionId: "root", runningSessionIds: new Set(), openSubagentTabIds: new Set(),
    subagents: [
      session("child", { status: "completed", reportStatus: "finished", commandDiagnostics: [{ exitCode: 9, toolCallId: "call-red" }] }),
      session("stopped", { status: "aborted", reportStatus: "interrupted" }),
      session("legacy", { status: "failed", reportStatus: "unknown" }),
      session("empty", { status: "completed" }),
    ],
    onSelectSession() {}, onToggleSubagentTab() {}, onNewSideChat: async () => null, onDeleteSideChat: async () => null,
  })));
  assert.match(html, /Completed/);
  assert.match(html, /Report finished/);
  assert.match(html, /exit code 9.*call-red/);
  assert.match(html, /Interrupted report text/);
  assert.match(html, /Available text \(report status unknown\)/);
  assert.equal(html.match(/Report finished/g)?.length, 1);
});

test("the expanded parent tool result shows the finished report and separate command diagnostic once", () => {
  const run = {
    sessionId: "child", profile: "fixture", description: "Inspect", status: "completed", reportStatus: "finished",
    result: "Fixture findings", commandDiagnostics: [{ exitCode: 9, toolCallId: "call-red" }],
  };
  const toolCallId = "agent-call";
  const message = { role: "assistant", content: [{ type: "toolCall", toolCallId, toolName: "Agent", input: {} }] };
  const toolResult = {
    role: "toolResult", toolCallId, toolName: "Agent", isError: false,
    content: [{ type: "text", text: subagentFinalText(run) }], details: subagentToolDetails(run),
  };
  setToolCallExpanded(toolCallId, true);
  try {
    const html = renderToStaticMarkup(h(I18nProvider, null, h(MessageView, {
      message, toolResults: new Map([[toolCallId, toolResult]]), onOpenSubagent() {},
    })));
    assert.match(html, /completed\.[\s\S]*Report finished/);
    assert.match(html, /Project command diagnostics in child session child[\s\S]*exit code 9.*call-red/);
    assert.equal(html.match(/Fixture findings/g)?.length, 1);
  } finally {
    setToolCallExpanded(toolCallId, false);
  }
});
