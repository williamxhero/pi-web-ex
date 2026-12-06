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
const { getLocalePlugin } = await jiti.import("@/lib/i18n/registry");
const { translateMessage } = await jiti.import("@/lib/i18n/format");

function session(id, result, detailsPending) {
  const time = "2026-01-01T00:00:00.000Z";
  return {
    path: `/tmp/${id}.jsonl`, id, cwd: "/tmp", created: time, modified: time, messageCount: 1, firstMessage: id,
    ...(result && { relation: { kind: "subagent", parentSessionId: "root", profile: "fixture", description: id, ...result } }),
    ...(detailsPending && { detailsPending }),
  };
}

test("Agents rows show the run outcome, report state and safe command references independently", () => {
  const html = renderToStaticMarkup(h(I18nProvider, null, h(AgentSessionPanel, {
    rootSession: session("root"), selectedSessionId: "root", runningSessionIds: new Set(), openSubagentTabIds: new Set(),
    subagents: [
      session("child", { status: "completed", reportStatus: "finished", commandDiagnostics: [{ exitCode: 9, toolCallId: "call-red" }, { exitCode: 7, toolCallId: "call-retry" }] }),
      session("stopped", { status: "aborted", reportStatus: "interrupted" }),
      session("legacy", { status: "failed", reportStatus: "unknown" }),
      session("empty", { status: "completed" }),
      session("pending", { status: "interrupted", reportStatus: "interrupted" }, true),
      session("recovered", { status: "interrupted" }),
    ],
    onSelectSession() {}, onToggleSubagentTab() {}, onNewSideChat: async () => null, onDeleteSideChat: async () => null,
  })));
  const rows = [...html.matchAll(/<button[^>]+role="option"[^>]*>(.*?)<\/button>/gs)].map(([, row]) => row);
  const child = rows.find((row) => row.includes(">child</span>"));
  assert.ok(child);
  assert.match(child, />Completed</);
  assert.match(child, />Report finished</);
  assert.match(child, /white-space:nowrap[^>]*>Report finished</);
  assert.doesNotMatch(child, /call-red|call-retry|exit code/);
  const afterChild = html.slice(html.indexOf(child) + child.length);
  assert.match(afterChild, /^<\/button><button[^>]*aria-haspopup="dialog"[^>]*aria-label="Command diagnostics: 2"[^>]*><span[^>]*>⚠ 2<\/span><\/button>/);
  const details = afterChild.match(/<dialog[^>]*>(.*?)<\/dialog>/s)?.[1];
  assert.match(details ?? "", /exit code 9.*call-red/);
  assert.match(details ?? "", /exit code 7.*call-retry/);
  assert.match(rows.find((row) => row.includes(">stopped</span>")), /Interrupted report text/);
  assert.match(rows.find((row) => row.includes(">legacy</span>")), /Available text \(report status unknown\)/);
  assert.doesNotMatch(rows.find((row) => row.includes(">empty</span>")), /report/i);
  assert.doesNotMatch(rows.find((row) => row.includes(">pending</span>")), /interrupted/i);
  assert.match(rows.find((row) => row.includes(">recovered</span>")), />Interrupted</);
});

for (const [locale, finished, interrupted, unknown, diagnostics, exit, call] of [
  ["en", "Report finished", "Interrupted report text", "Available text (report status unknown)", "Command diagnostics", "exit code 9", "Tool call ID call-red"],
  ["zh-CN", "报告已完成", "中断的报告片段", "可用文本（报告状态未知）", "命令诊断", "退出码 9", "工具调用 ID call-red"],
  ["zh-TW", "報告已完成", "中斷的報告片段", "可用文字（報告狀態未知）", "命令診斷", "結束代碼 9", "工具呼叫 ID call-red"],
  ["ko", "보고서 작성 완료", "중단된 보고서 텍스트", "사용 가능한 텍스트(보고서 상태 알 수 없음)", "명령 진단", "종료 코드 9", "도구 호출 ID call-red"],
]) test(`Agents result copy in ${locale}`, () => {
  const messages = { [locale]: getLocalePlugin(locale).messages };
  const t = (key, params) => translateMessage(locale, `agentSwitcher.${key}`, messages, params);
  assert.equal(t("report.finished"), finished);
  assert.equal(t("report.interrupted"), interrupted);
  assert.equal(t("report.unknown"), unknown);
  assert.equal(t("commandDiagnostics"), diagnostics);
  assert.ok(t("commandExitCode", { exitCode: 9 }).includes(exit));
  assert.equal(t("commandCall", { toolCallId: "call-red" }), call);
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
