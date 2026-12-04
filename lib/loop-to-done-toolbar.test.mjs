import assert from "node:assert/strict";
import { test } from "node:test";
import * as toolbar from "./loop-to-done-toolbar.ts";
const { getLoopPhase, getLoopToDoneState, loopPhases, loopToolbarState } = toolbar;

test("reads each phase, retry interval and legacy state without inventing activity", () => {
  const read = text => getLoopPhase([{ key: "loop-to-done.phase", text }]);
  for (const phase of loopPhases) assert.equal(read(phase), phase);
  assert.equal(read("retry:30"), "retry:30");
  assert.equal(read("other"), undefined);
  assert.equal(getLoopPhase([status("● 自动续跑：已开启")]), undefined);
});

const status = (text) => ({ key: "loop-to-done", text });

test("the toolbar reflects the extension's explicit off and on states", () => {
  assert.equal(getLoopToDoneState([status("○ 自动续跑：已关闭")]), false);
  assert.equal(getLoopToDoneState([status("● 自动续跑：已开启")]), true);
  assert.equal(getLoopToDoneState([status("● 自动续跑：已开启 · 剩余 0 次")]), true);
});

test("unrecognized extension text does not confirm a loop state", () => {
  assert.equal(getLoopToDoneState([]), undefined);
  assert.equal(getLoopToDoneState([status("自动续跑 · 剩余 10 次")]), undefined);
  assert.equal(getLoopToDoneState([{ key: "other", text: "○ 自动续跑：已关闭" }]), undefined);
});

test("a conversation shows an off button before status arrives or without the extension", () => {
  assert.deepEqual(loopToolbarState([], true, false), { enabled: false, phase: undefined });
  assert.deepEqual(loopToolbarState([{ key: "loop-to-done.phase", text: "judging" }], true, false), { enabled: false, phase: undefined });
});

test("blank and chat-only sessions never show the button, even with an on status", () => {
  const on = [status("● 自动续跑：已开启")];
  const hidden = { enabled: undefined, phase: undefined };
  assert.deepEqual(loopToolbarState([], false, false), hidden);
  assert.deepEqual(loopToolbarState(on, false, false), hidden);
  assert.deepEqual(loopToolbarState(on, true, true), hidden);
});

test("the toolbar shows confirmed on, off and terminal phases", () => {
  for (const [text, enabled, phase] of [
    ["● 自动续跑：已开启", true, "judging"],
    ["○ 自动续跑：已关闭", false, "off"],
    ["■ 自动续跑：手动停止", false, "stopped"],
    ["✓ 自动续跑：已完成", false, "completed"],
    ["■ 自动续跑：硬阻塞", false, "blocked"],
  ]) {
    const statuses = [status(text), { key: "loop-to-done.phase", text: phase }];
    assert.equal(getLoopToDoneState(statuses), enabled, text);
    assert.deepEqual(loopToolbarState(statuses, true, false), { enabled, phase }, text);
  }
});
