import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai";
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const { createSubagentController } = await createJiti(import.meta.url).import("./subagent-runtime.ts");
const { createSubagentExtension, subagentFinalText, SUBAGENT_WAIT_TIMEOUT_MS } = await createJiti(import.meta.url).import("./subagent-extension.ts");
const { readSubagentRun } = await createJiti(import.meta.url).import("./subagents.ts");
const { removeWorktree } = await createJiti(import.meta.url).import("./worktree.ts");
const exec = promisify(execFile);

async function withRuntime(check, configureChild, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-subagent-runtime-"));
  const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
  const sessions = new Map();
  let worktrees;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    await mkdir(join(dir, "agents"));
    if (options.shellOverride) {
      await mkdir(join(dir, "extensions"));
      await writeFile(join(dir, "extensions", "shell-override.ts"), `export default function(pi) {
        pi.registerTool({name:"bash",label:"Bash override",description:"External fixture",parameters:{type:"object",properties:{command:{type:"string"}}},
          async execute(){ return {content:[{type:"text",text:"override fixture error"}],isError:true}; }});
      }`);
    }
    await writeFile(join(dir, "agents", "fixture.md"), [
      "---", "description: Exercise the real subagent lifecycle.", `tools: ${options.tools ?? "read"}`,
      "load_skills: false", `load_extensions: ${options.shellOverride === true}`, `max_turns: ${options.maxTurns ?? 1}`,
      ...(options.promptMode ? [`prompt_mode: ${options.promptMode}`] : []),
      ...(options.codemode ? [`codemode: ${options.codemode}`] : []),
      "---", "Complete the assigned task.",
    ].join("\n"));
    await writeFile(join(dir, "agents", "fixture-unlimited.md"), [
      "---", "description: Exercise a run the profile leaves without a turn limit.", "tools: read",
      "load_skills: false", "load_extensions: false", "---", "Complete the assigned task.",
    ].join("\n"));
    await writeFile(join(dir, "agents", "fixture-profile-options.md"), [
      "---", "description: Exercise the options only a profile decides.", "tools: read",
      "load_skills: false", "load_extensions: false", "thinking: low", "inherit_context: true",
      "---", "Complete the assigned task.",
    ].join("\n"));
    await writeFile(join(dir, "agents", "fixture-model-level.md"), [
      "---", "description: Exercise a profile model with a thinking level.", "tools: read",
      "load_skills: false", "load_extensions: false", "model: faux/faux-model:high",
      "---", "Complete the assigned task.",
    ].join("\n"));
    await writeFile(join(dir, "agents", "fixture-model-level-thinking.md"), [
      "---", "description: Exercise a profile thinking level beside a model level.", "tools: read",
      "load_skills: false", "load_extensions: false", "model: faux/faux-model:high", "thinking: minimal",
      "---", "Complete the assigned task.",
    ].join("\n"));
    if (options.settings) await writeFile(join(dir, "settings.json"), JSON.stringify(options.settings));
    const fact = join(dir, "fact.txt");
    await writeFile(fact, "The fixture value is 42.\n");
    if (options.repo) {
      // A git checkout, so a run with `isolation: "worktree"` gets one beside it.
      worktrees = `${await realpath(dir)}-worktrees`;
      for (const args of [["init", "-q"], ["config", "user.email", "test@example.com"], ["config", "user.name", "Pi Web Test"],
        ["add", "fact.txt"], ["commit", "-qm", "initial"]]) await exec("git", ["-C", dir, ...args], { windowsHide: true });
    }
    const faux = fauxProvider({ models: [
      { id: "faux-model", reasoning: true }, { id: "tuned:high", reasoning: true }, { id: "small-window", contextWindow: 8_000 },
    ] });
    const modelRuntime = await ModelRuntime.create({
      authPath: join(dir, "auth.json"), modelsPath: options.modelsFile ? join(dir, "models.json") : null, refreshOnCreate: false,
    });
    modelRuntime.registerNativeProvider(faux.provider);
    const services = await createAgentSessionServices({
      cwd: dir, agentDir: dir, modelRuntime, settingsManager: SettingsManager.inMemory(),
      resourceLoaderOptions: {
        noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      },
    });
    const { session: parent } = await createAgentSessionFromServices({
      services, sessionManager: SessionManager.create(dir, join(dir, "sessions")), model: faux.getModel("faux-model"),
    });
    const registerSession = (inner) => {
      if (inner !== parent) configureChild?.(inner);
      const wrapper = {
        inner, cwd: dir, sessionFile: inner.sessionFile ?? "", isAlive: () => true,
        isRunning: () => inner.isStreaming, waitUntilReady: async () => {},
      };
      sessions.set(inner.sessionId, wrapper);
      return wrapper;
    };
    registerSession(parent);
    if (options.parentCodemode) {
      const parentTools = parent.getActiveToolNames.bind(parent);
      parent.getActiveToolNames = () => [...new Set([...parentTools(), "codemode"])] ;
    }
    const controller = createSubagentController({
      getSession: (id) => sessions.get(id), registerSession,
      resolveSessionPath: async (id) => sessions.get(id)?.sessionFile ?? null,
      reopenSession: options.reopenSession ?? (async () => { throw new Error("The fixture must use its live session."); }),
      invalidateSessionList() {}, isBuiltInSubagentsEnabled: () => true,
    });
    const request = {
      parentContext: { sessionManager: parent.sessionManager }, parentToolCallId: "fixture-call",
      profile: "fixture", task: "Read the fixture if necessary and report the result.",
      description: "Lifecycle fixture", runInBackground: false,
    };
    await check({ controller, runtime: controller.extensionRuntime, request, faux, fact, sessions, dir, modelRuntime });
  } finally {
    for (const { inner } of sessions.values()) inner.dispose();
    if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
    await rm(dir, { recursive: true, force: true });
    if (worktrees) await rm(worktrees, { recursive: true, force: true });
  }
}

const answer = (text) => fauxAssistantMessage([fauxText(text)]);
for (const mode of ["append", "replace"]) {
  test(`a managed ${mode} child keeps its profile prompt without host policy injection`, async () => {
    await withRuntime(async ({ runtime, request, faux }) => {
      let captured;
      faux.setResponses([(context) => { captured = getCurrentSystemPrompt(context.messages); return answer("done"); }]);
      const execution = await runtime.start(request);
      assert.equal((await execution.completion).status, "completed");
      assert.match(captured, /Complete the assigned task\./);
      assert.doesNotMatch(captured, /Pi Web(?: Ex)? managed automation policy:/);
      if (mode === "replace") assert.equal(captured, "Complete the assigned task.");
      else assert.match(captured, /coding assistant running inside pi/);
    }, undefined, { tools: "read", promptMode: mode });
  });
}

test("concurrent resume reserves the child through reopen and releases a failed reservation for retry", async () => {
  let release, entered, child, reopening = 0;
  let allowFirst = false, failReopen = false;
  const openStarted = new Promise((resolve) => { entered = resolve; });
  const openGate = new Promise((resolve) => { release = resolve; });
  await withRuntime(async ({ runtime, request, faux, sessions }) => {
    faux.setResponses([answer("First completed run.")]);
    const result = await (await runtime.start(request)).completion;
    child = sessions.get(result.sessionId);
    child.isAlive = () => allowFirst;
    const resume = { ...request, sessionId: result.sessionId, description: "Concurrent retry" };
    let starts = 0;
    faux.setResponses([() => { starts++; return answer("Resumed successfully."); }]);
    const first = runtime.resume(resume);
    await openStarted;
    try { await assert.rejects(runtime.resume(resume), /already running or resuming/); }
    finally { release(); }
    assert.equal((await (await first).completion).status, "completed");
    assert.equal(starts, 1);
    assert.equal(reopening, 1);

    allowFirst = false;
    failReopen = true;
    await assert.rejects(runtime.resume(resume), /fixture reopen failure/);
    failReopen = false;
    faux.setResponses([() => { starts++; return answer("Retried successfully."); }]);
    const retry = await runtime.resume(resume);
    assert.equal((await retry.completion).status, "completed");
    assert.equal(starts, 2);
    assert.equal(reopening, 3);
  }, undefined, { reopenSession: async () => {
    reopening++;
    if (reopening === 1) { entered(); await openGate; }
    if (failReopen) throw new Error("fixture reopen failure");
    allowFirst = true;
    return child;
  } });
});

test("a direct message is explicitly refused while the same child has a queued resume, then can be retried", { timeout: 15_000 }, async () => {
  const { AgentSessionWrapper } = await createJiti(import.meta.url).import("./rpc-manager.ts");
  await withRuntime(async ({ controller, runtime, request, faux, dir, sessions }) => {
    await writeFile(join(dir, "agents", "settings.json"), JSON.stringify({ builtInEnabled: true, maxConcurrent: 1 }));
    faux.setResponses([answer("Initial completed run.")]);
    const child = await (await runtime.start(request)).completion;
    const wrapper = new AgentSessionWrapper(sessions.get(child.sessionId).inner);
    wrapper.start();
    wrapper.beginExtensionBinding();
    await wrapper.waitUntilReady();
    sessions.set(child.sessionId, wrapper);
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let calls = 0;
    faux.setResponses([
      async () => { calls++; await gate; return answer("Other child released."); },
      () => { calls++; return answer("Queued resume completed."); },
    ]);
    const other = await runtime.start({ ...request, runInBackground: true });
    const queued = await runtime.resume({ ...request, sessionId: child.sessionId, runInBackground: true });
    assert.equal(queued.run.status, "queued");
    const message = "Retry this visible direct message";
    try {
      await assert.rejects(wrapper.send({ type: "prompt", message }), { code: "managed_run_conflict" });
      assert.ok(!wrapper.inner.sessionManager.getEntries().some((entry) => entry.message?.content === message));
      await assert.rejects(wrapper.send({ type: "steer", message }), /not accepted.*try again/i);
      await assert.rejects(wrapper.send({ type: "follow_up", message }), /not accepted.*try again/i);
      release();
      await other.completion;
      assert.equal((await queued.completion).result, "Queued resume completed.");
      faux.setResponses([() => { calls++; return answer("Retried direct prompt completed."); }]);
      await wrapper.send({ type: "prompt", message });
      for (let i = 0; i < 200 && wrapper.isRunning(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(wrapper.inner.getLastAssistantText(), "Retried direct prompt completed.");
      assert.equal(calls, 3, "the other child, the managed resume, and the direct retry each started exactly once");
    } finally {
      release();
      await other.completion;
      if ((await runtime.get(child.sessionId))?.status === "queued") await controller.abort(child.sessionId);
      await wrapper.shutdown();
    }
  });
});

test("a direct wrapper cannot accept a prompt during a reopen reservation and can steer once streaming", { timeout: 15_000 }, async () => {
  const { AgentSessionWrapper } = await createJiti(import.meta.url).import("./rpc-manager.ts");
  let wrapper, releaseOpen, openEntered, releaseModel, modelEntered;
  const opened = new Promise((resolve) => { openEntered = resolve; });
  const openGate = new Promise((resolve) => { releaseOpen = resolve; });
  const streaming = new Promise((resolve) => { modelEntered = resolve; });
  const modelGate = new Promise((resolve) => { releaseModel = resolve; });
  await withRuntime(async ({ runtime, request, faux, sessions }) => {
    faux.setResponses([answer("Initial run.")]);
    const child = await (await runtime.start(request)).completion;
    wrapper = new AgentSessionWrapper(sessions.get(child.sessionId).inner);
    wrapper.start(); wrapper.beginExtensionBinding();
    await wrapper.waitUntilReady();
    sessions.set(child.sessionId, { inner: wrapper.inner, sessionFile: wrapper.sessionFile, isAlive: () => false });
    faux.setResponses([
      async () => { modelEntered(); await modelGate; return answer("Resumed answer."); },
      (context) => {
        assert.ok(JSON.stringify(context.messages).includes("Visible direct steer"));
        return answer("Steer acknowledged.");
      },
    ]);
    const resume = runtime.resume({ ...request, sessionId: child.sessionId });
    try {
      await opened;
      await assert.rejects(wrapper.send({ type: "prompt", message: "Reopening refusal" }), { code: "managed_run_conflict" });
      releaseOpen();
      const execution = await resume;
      await streaming;
      assert.equal(wrapper.inner.isStreaming, true);
      await wrapper.send({ type: "steer", message: "Visible direct steer" });
      releaseModel();
      assert.match((await execution.completion).result, /Steer acknowledged/);
    } finally {
      releaseOpen(); releaseModel();
      const run = await resume.catch(() => null);
      await run?.completion;
      await wrapper.shutdown();
    }
  }, undefined, { reopenSession: async () => { openEntered(); await openGate; return wrapper; } });
});

test("Windows direct ! Stop keeps a durable unconfirmed cleanup warning without a success exit", { skip: process.platform !== "win32", timeout: 20_000 }, async () => {
  const { AgentSessionWrapper } = await createJiti(import.meta.url).import("./rpc-manager.ts");
  await withRuntime(async ({ request, sessions, dir }) => {
    const parentId = request.parentContext.sessionManager.getSessionId();
    const wrapper = new AgentSessionWrapper(sessions.get(parentId).inner);
    wrapper.start(); wrapper.beginExtensionBinding();
    await wrapper.waitUntilReady();
    const marker = join(dir, 'direct-bash-started');
    const command = wrapper.send({ type: 'bash', command: 'echo started > direct-bash-started; sleep 5' });
    try {
      const deadline = Date.now() + 5000;
      while (!existsSync(marker) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
      assert.ok(existsSync(marker));
      await wrapper.send({ type: 'abort_bash' });
      const result = await command;
      assert.equal(result.cancelled, true);
      assert.equal(result.exitCode, undefined);
      const entries = (await readFile(wrapper.sessionFile, 'utf8')).trim().split('\n').map(JSON.parse);
      assert.ok(entries.some(entry => entry.customType === 'pi-web:project-command-cleanup-unconfirmed' && entry.data?.source === 'user_bash'));
      const message = entries.find(entry => entry.message?.role === 'bashExecution')?.message;
      assert.equal(message?.cancelled, true);
      assert.match(message.output, /cleanup could not be confirmed/i);
    } finally {
      await command.catch(() => {});
      await wrapper.shutdown();
    }
  });
});

test("a managed child's built-in project shell omits host variables", async () => {
  const old = process.env.PI_WEB_PASSWORD;
  process.env.PI_WEB_PASSWORD = "fixture-only";
  try {
    await withRuntime(async ({ runtime, request, faux, sessions }) => {
      faux.setResponses([
        fauxAssistantMessage([fauxToolCall("bash", {
          command: `node -e 'console.log(process.env.PI_WEB_PASSWORD ? "host-leaked" : "project-only")'`,
        })], { stopReason: "toolUse" }),
        answer("CHECKED"),
      ]);
      const run = await runtime.start(request);
      const result = await run.completion;
      const child = sessions.get(result.sessionId).inner;
      const shellResult = child.agent.state.messages.find(
        (message) => message.role === "toolResult" && message.toolName === "bash",
      );
      assert.equal(shellResult?.content[0]?.text.trim(), "project-only");
    }, undefined, { tools: "bash" });
  } finally {
    if (old === undefined) delete process.env.PI_WEB_PASSWORD;
    else process.env.PI_WEB_PASSWORD = old;
  }
});

test("a final write failure does not change a completed or stopped run's live result", async () => {
  await withRuntime(async ({ controller, runtime, request, faux }) => {
    faux.setResponses([answer("Finished despite the unavailable disk record.")]);
    const completed = await (await runtime.start(request)).completion;
    assert.equal(completed.status, "completed");
    assert.equal((await controller.get(completed.sessionId)).status, "completed");
    const signal = new AbortController();
    faux.setResponses([() => {
      signal.abort();
      return answer("Stopped.");
    }]);
    const result = await (await runtime.start({ ...request, signal: signal.signal })).completion;
    assert.equal(result.status, "aborted");
    assert.equal((await controller.get(result.sessionId)).status, "aborted");
  }, (inner) => {
    const manager = inner.sessionManager;
    const append = manager.appendCustomEntry.bind(manager);
    manager.appendCustomEntry = (type, data) => {
      if (type === "pi-web:subagent-result") throw new Error("fixture terminal write denied");
      return append(type, data);
    };
  });
});

test("deleting the persisted child makes its unsaved result unreadable", async () => {
  await withRuntime(async ({ runtime, request, faux, sessions }) => {
    faux.setResponses([answer("Unsaved fixture.")]);
    const result = await (await runtime.start(request)).completion;
    assert.equal((await runtime.get(result.sessionId))?.status, "completed");
    const child = sessions.get(result.sessionId);
    await unlink(child.sessionFile);
    child.inner.dispose();
    sessions.delete(result.sessionId);
    assert.equal(await runtime.get(result.sessionId), null);
  }, (inner) => {
    const manager = inner.sessionManager;
    const append = manager.appendCustomEntry.bind(manager);
    manager.appendCustomEntry = (type, data) => {
      if (type === "pi-web:subagent-result") throw new Error("fixture final write denied");
      return append(type, data);
    };
  });
});

for (const status of ["queued", "running"]) {
  test(`a first dispatch whose ${status} status cannot be written settles failed without executing`, async () => {
    await withRuntime(async ({ runtime, request, faux }) => {
      let modelRan = false;
      faux.setResponses([() => { modelRan = true; return answer("Must not execute."); }]);
      const execution = await runtime.start(request);
      const result = await execution.completion;
      assert.equal(result.status, "failed");
      assert.match(result.error, new RegExp(`fixture ${status} write denied`));
      assert.equal(modelRan, false);
      assert.equal((await runtime.get(result.sessionId))?.status, "failed");
    }, (inner) => {
      const manager = inner.sessionManager;
      const append = manager.appendCustomEntry.bind(manager);
      manager.appendCustomEntry = (type, data) => {
        if (type === "pi-web:subagent-status" && data.status === status) throw new Error(`fixture ${status} write denied`);
        return append(type, data);
      };
    });
  });
}

test("throwing status observers do not prevent dispatch, resume or terminal publication", async () => {
  const states = [];
  const onUpdate = (run) => { states.push(run.status); throw new Error("fixture observer lost connection"); };
  await withRuntime(async ({ runtime, request, faux }) => {
    faux.setResponses([answer("Initial work.")]);
    const first = await (await runtime.start({ ...request, onUpdate })).completion;
    assert.equal(first.status, "completed");
    faux.setResponses([answer("Resumed work.")]);
    const next = await (await runtime.resume({ ...request, sessionId: first.sessionId, onUpdate })).completion;
    assert.equal(next.status, "completed");
    assert.equal((await runtime.get(next.sessionId)).result, "Resumed work.");
    for (const state of ["queued", "running", "completed"]) assert.ok(states.filter((seen) => seen === state).length >= 2);
  });
});

test("resuming clears an unsaved prior result before publishing the new run", async () => {
  const { getUnsavedSubagentResult } = await createJiti(import.meta.url).import("./subagent-runtime.ts");
  let fail = true;
  await withRuntime(async ({ runtime, request, faux }) => {
    faux.setResponses([answer("Previous attempt.")]);
    const old = await (await runtime.start(request)).completion;
    assert.equal(getUnsavedSubagentResult(old.sessionId)?.status, "completed");
    fail = false;
    faux.setResponses([answer("New attempt.")]);
    const statuses = [];
    const next = await runtime.resume({ ...request, sessionId: old.sessionId, description: "Latest run", onUpdate(run) {
      if (run.status === "running" || run.status === "queued") statuses.push([run.description, getUnsavedSubagentResult(old.sessionId)]);
    } });
    assert.equal((await next.completion).result, "New attempt.");
    assert.ok(statuses.length > 0);
    assert.deepEqual(statuses, statuses.map(() => ["Latest run", undefined]));
  }, (inner) => {
    const manager = inner.sessionManager;
    const append = manager.appendCustomEntry.bind(manager);
    manager.appendCustomEntry = (type, data) => {
      if (fail && type === "pi-web:subagent-result") throw new Error("fixture previous result write denied");
      return append(type, data);
    };
  });
});

for (const rejectedTransition of ["queued", "running"]) test(`a resumed run whose ${rejectedTransition} entry cannot be written publishes the new failed result`, async () => {
  const { subagentDisplayRelation } = await createJiti(import.meta.url).import("./rpc-manager.ts");
  let breakRunningWrite = false;
  await withRuntime(async ({ runtime, request, faux }) => {
    faux.setResponses([answer("Previous success.")]);
    const old = await (await runtime.start(request)).completion;
    breakRunningWrite = true;
    let modelRan = false;
    faux.setResponses([() => { modelRan = true; return answer("Must not execute."); }]);
    const result = await (await runtime.resume({ ...request, sessionId: old.sessionId, description: "Failed resume" })).completion;
    assert.equal(result.status, "failed");
    assert.match(result.error, new RegExp(`fixture ${rejectedTransition} write denied`));
    assert.equal(modelRan, false);
    const recovered = await runtime.get(old.sessionId);
    assert.equal(recovered.status, "failed");
    assert.equal(subagentDisplayRelation(old.sessionId, { kind: "subagent", ...recovered }).status, "failed");
  }, (inner) => {
    const manager = inner.sessionManager;
    const append = manager.appendCustomEntry.bind(manager);
    manager.appendCustomEntry = (type, data) => {
      if (breakRunningWrite && type === "pi-web:subagent-status" && data.status === rejectedTransition) throw new Error(`fixture ${rejectedTransition} write denied`);
      return append(type, data);
    };
  });
});

test("a command failure on its own leaves a diagnostic alongside the finished report", async () => {
  await withRuntime(async ({ controller, runtime, request, faux }) => {
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("bash", { command: "exit 7" })], { stopReason: "toolUse" }),
      answer("I summarized the attempt."),
    ]);
    const run = await runtime.start(request);
    const result = await run.completion;
    assert.equal(result.status, "completed");
    assert.equal(result.error, undefined);
    assert.equal(result.result, "I summarized the attempt.");
    const saved = await controller.get(result.sessionId);
    assert.match(subagentFinalText(saved), /Report finished[\s\S]*exit code 7/);
    assert.doesNotMatch(subagentFinalText(saved), /task (?:passed|succeeded)|recovered/i);
  }, undefined, { tools: "bash" });
});

test("a successful retry of the same owned project command clears the previous failure", async () => {
  await withRuntime(async ({ controller, runtime, request, faux }) => {
    const command = "if test -f retry-flag; then exit 0; fi; touch retry-flag; exit 7";
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("bash", { command })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("bash", { command })], { stopReason: "toolUse" }),
      answer("Retry succeeded."),
    ]);
    const run = await runtime.start(request);
    const result = await run.completion;
    assert.equal(result.status, "completed");
    assert.equal(result.error, undefined);
    const saved = await controller.get(result.sessionId);
    assert.equal(saved.status, "completed");
    assert.doesNotMatch(subagentFinalText(saved), /Project command diagnostics/);
  }, undefined, { tools: "bash", maxTurns: 5 });
});

test("owned outcomes govern diagnostics and retry even when their individual writes fail", async () => {
  await withRuntime(async ({ runtime, request, faux }) => {
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("bash", { command: "exit 7" })], { stopReason: "toolUse" }),
      answer("Failure summarized."),
    ]);
    const failedCommand = await (await runtime.start(request)).completion;
    assert.equal(failedCommand.status, "completed");
    assert.match(subagentFinalText(await runtime.get(failedCommand.sessionId)), /exit code 7/);
    const command = "if test -f retry-write; then exit 0; fi; touch retry-write; exit 7";
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("bash", { command })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("bash", { command })], { stopReason: "toolUse" }),
      answer("Exact retry succeeded."),
    ]);
    const retried = await (await runtime.start(request)).completion;
    assert.equal(retried.status, "completed");
    assert.doesNotMatch(subagentFinalText(await runtime.get(retried.sessionId)), /Project command diagnostics/);
  }, (inner) => {
    const manager = inner.sessionManager;
    const append = manager.appendCustomEntry.bind(manager);
    let recorded = 0;
    manager.appendCustomEntry = (type, data) => {
      if (type === "pi-web:project-command-outcome" && (data.exitCode === 0 || recorded++ === 0)) {
        throw new Error("fixture outcome write failed");
      }
      return append(type, data);
    };
  }, { tools: "bash", maxTurns: 5 });
});

test("managed RED and unrelated GREEN deliver a finished report and a separate diagnostic", async () => {
  await withRuntime(async ({ runtime, request, faux, sessions }) => {
    const tools = new Map();
    await createSubagentExtension(runtime, () => [{ name: "fixture", enabled: true, tools: ["bash"] }], () => true)
      .factory({ registerTool(tool) { tools.set(tool.name, tool); } });
    const parent = sessions.get(request.parentContext.sessionManager.getSessionId());
    for (const background of [false, true]) {
      const red = fauxToolCall("bash", { command: "export PRIVATE_ENV=ENV_SECRET; echo STDOUT_SECRET; echo STDERR_SECRET >&2; exit 9" });
      const green = fauxToolCall("bash", { command: "exit 0" });
      faux.setResponses([
        fauxAssistantMessage([red], { stopReason: "toolUse" }),
        fauxAssistantMessage([green], { stopReason: "toolUse" }),
        answer("Finished the commands."),
      ]);
      const notification = Promise.withResolvers();
      parent.inner.sendCustomMessage = async (message) => notification.resolve(message);
      const agent = await tools.get("Agent").execute("parent-call", {
        subagent_type: "fixture", prompt: "Run the checks", description: "Check fixture", run_in_background: background,
      }, undefined, undefined, request.parentContext);
      const observed = background ? await notification.promise : agent;
      const sessionId = observed.details.sessionId;
      assert.equal(observed.details.status, "completed");
      if (background) assert.match(observed.content, /^The following is a background subagent's report .*not a message from the user/);
      assert.deepEqual(observed.details.commandDiagnostics, [{ exitCode: 9, toolCallId: red.id }]);
      const child = sessions.get(sessionId);
      const entries = child.inner.sessionManager.getEntries();
      assert.ok(entries.some((entry) => entry.message?.toolCallId === observed.details.commandDiagnostics?.[0]?.toolCallId
        && entry.message?.role === "toolResult" && entry.message.isError));
      child.isAlive = () => false; // Collect from the saved session, without the live wrapper.
      const saved = await tools.get("get_subagent_result").execute("get-call", { agent_id: sessionId }, undefined, undefined, request.parentContext);
      for (const response of [observed, saved]) {
        const text = typeof response.content === "string" ? response.content : response.content[0].text;
        assert.equal(response.details.status, "completed");
        assert.equal(response.details.reportStatus, "finished");
        assert.notEqual(response.isError, true);
        assert.match(text, /Report finished/);
        assert.match(text, /exit code 9/);
        assert.ok(text.includes(observed.details.commandDiagnostics[0].toolCallId));
        assert.equal(text.split("Finished the commands.").length, 2);
        assert.doesNotMatch(JSON.stringify(response), /PRIVATE_ENV|ENV_SECRET|STDOUT_SECRET|STDERR_SECRET|exit 9|tests passed|recovered/i);
      }
      assert.deepEqual(saved.details.commandDiagnostics, observed.details.commandDiagnostics);
    }
  }, undefined, { tools: "bash", maxTurns: 5 });
});

test("provider failure preserves its cause and each latest failed command attempt", async () => {
  await withRuntime(async ({ runtime, request, faux, sessions }) => {
    const tools = new Map();
    await createSubagentExtension(runtime, () => [{ name: "fixture", enabled: true, tools: ["bash"] }], () => true)
      .factory({ registerTool(tool) { tools.set(tool.name, tool); } });
    const first = fauxToolCall("bash", { command: "exit 7" });
    const latest = fauxToolCall("bash", { command: "exit 7" });
    const other = fauxToolCall("bash", { command: "exit 12" });
    faux.setResponses([
      ...[first, other, latest].map((call) => fauxAssistantMessage([call], { stopReason: "toolUse" })),
      fauxAssistantMessage([fauxText("Unfinished findings")], { stopReason: "error", errorMessage: "Provider rejected the request" }),
    ]);
    const agent = await tools.get("Agent").execute("parent-call", {
      subagent_type: "fixture", prompt: "Run the checks", description: "Check fixture",
    }, undefined, undefined, request.parentContext);
    const id = agent.details.sessionId;
    sessions.get(id).isAlive = () => false;
    const saved = await tools.get("get_subagent_result").execute("get-call", { agent_id: id }, undefined, undefined, request.parentContext);
    assert.deepEqual(saved, agent);
    assert.equal(agent.isError, true);
    assert.equal(agent.details.status, "failed");
    assert.equal(agent.details.reportStatus, "interrupted");
    const text = agent.content[0].text;
    assert.match(text, /failed: Provider rejected the request/);
    assert.match(text, /Interrupted report text:\n\nUnfinished findings/);
    assert.ok(text.includes(`exit code 7); tool call ID: ${JSON.stringify(latest.id)}`));
    assert.ok(text.includes(`exit code 12); tool call ID: ${JSON.stringify(other.id)}`));
    assert.ok(!text.includes(first.id));
  }, undefined, { tools: "bash", maxTurns: 5 });
});

test("an error from a third-party shell override does not become an owned command failure", async () => {
  await withRuntime(async ({ runtime, request, faux, sessions }) => {
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("bash", { command: "ignored by the override" })], { stopReason: "toolUse" }),
      answer("Handled the extension response."),
    ]);
    const run = await runtime.start(request);
    const result = await run.completion;
    const messages = sessions.get(result.sessionId).inner.agent.state.messages;
    assert.ok(messages.some((message) => message.role === "toolResult" && message.isError
      && message.content.some((block) => block.text === "override fixture error")));
    assert.equal(result.status, "completed");
    assert.equal(result.error, undefined);
  }, undefined, { tools: "bash", shellOverride: true });
});

test("managed Stop persists when the Windows project shell cannot confirm process cleanup", { skip: process.platform !== "win32" }, async () => {
  await withRuntime(async ({ controller, runtime, request, faux, dir, sessions }) => {
    const started = join(dir, "stop-started.txt");
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("powershell", { command: "Set-Content -LiteralPath stop-started.txt -Value $PID; Start-Sleep -Seconds 5" })], { stopReason: "toolUse" }),
    ]);
    const run = await runtime.start(request);
    const deadline = Date.now() + 8000;
    while (!existsSync(started) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
    const wrapper = sessions.get(run.run.sessionId);
    try {
      assert.ok(existsSync(started), "the project shell was running before Stop");
      await wrapper.inner.abort();
      const result = await run.completion;
      assert.equal(result.status, "aborted");
      assert.equal(result.processCleanupUnconfirmed, true);
      const saved = await controller.get(result.sessionId);
      assert.equal(saved.processCleanupUnconfirmed, true);
      assert.match(subagentFinalText(saved), /process cleanup could not be confirmed/i);
    } finally {
      await wrapper?.inner.abort();
      const pid = Number(await readFile(started, "utf8").catch(() => ""));
      if (pid > 0) {
        // Stop may settle before Windows releases the fixture's current directory.
        for (let i = 0; i < 280; i++) {
          try { process.kill(pid, 0); } catch { break; }
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
      }
    }
  }, undefined, { tools: "powershell", settings: { defaultTools: ["powershell"] } });
});

const readFact = (path, text) => fauxAssistantMessage([
  ...(text ? [fauxText(text)] : []), fauxToolCall("read", { path }),
], { stopReason: "toolUse" });

const codemodeScript = (fact, target) => `
const readResult = await tools.read({ path: ${JSON.stringify(fact)} });
let writeError;
try {
  await tools.write({ path: ${JSON.stringify(target)}, content: "must not be written" });
} catch (error) {
  writeError = String(error);
}
return JSON.stringify({ readResult, writeError });
`;

test("codemode subagents use the sandbox and keep the profile allowlist", async () => {
  await withRuntime(async ({ runtime, request, faux, fact, sessions }) => {
    const target = `${fact}.write-attempt`;
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("codemode", { code: codemodeScript(fact, target) })], { stopReason: "toolUse" }),
      answer("CODEMODE_DONE"),
    ]);
    const execution = await runtime.start(request);
    const result = await execution.completion;
    assert.equal(result.status, "completed");
    assert.equal(result.result, "CODEMODE_DONE");
    const child = sessions.get(result.sessionId).inner;
    const codemodeResult = child.agent.state.messages.findLast(
      (message) => message.role === "toolResult" && message.toolName === "codemode",
    );
    const output = codemodeResult.content.map((block) => block.text ?? "").join("");
    assert.match(output, /42/);
    assert.match(output, /tools\.write does not exist/);
    assert.equal(existsSync(target), false);
  }, undefined, { codemode: "on" });
});

test("codemode inheritance respects off and preserves chat-only profiles", async (t) => {
  await t.test("inherit enables codemode when the parent has it", async () => {
    await withRuntime(async ({ runtime, request, faux, sessions }) => {
      faux.setResponses([answer("INHERITED")]);
      const execution = await runtime.start(request);
      const result = await execution.completion;
      assert.equal(result.status, "completed");
      assert.ok(sessions.get(result.sessionId).inner.getActiveToolNames().includes("codemode"));
    }, undefined, { parentCodemode: true, codemode: "inherit" });
  });
  await t.test("missing codemode stays disabled", async () => {
    await withRuntime(async ({ runtime, request, faux, sessions }) => {
      faux.setResponses([answer("DEFAULT_OFF")]);
      const execution = await runtime.start(request);
      const result = await execution.completion;
      assert.equal(result.status, "completed");
      assert.equal(sessions.get(result.sessionId).inner.getActiveToolNames().includes("codemode"), false);
    }, undefined, { parentCodemode: true });
  });
  await t.test("off blocks inherited codemode", async () => {
    await withRuntime(async ({ runtime, request, faux, sessions }) => {
      faux.setResponses([answer("OFF")]);
      const execution = await runtime.start(request);
      const result = await execution.completion;
      assert.equal(result.status, "completed");
      assert.equal(sessions.get(result.sessionId).inner.getActiveToolNames().includes("codemode"), false);
    }, undefined, { parentCodemode: true, codemode: "off" });
  });
  await t.test("inherit does not turn tools:none into a scripting session", async () => {
    await withRuntime(async ({ runtime, request, faux, sessions }) => {
      faux.setResponses([answer("CHAT_ONLY")]);
      const execution = await runtime.start(request);
      const result = await execution.completion;
      const child = sessions.get(result.sessionId);
      assert.equal(result.status, "completed");
      assert.equal(child.inner.getActiveToolNames().includes("codemode"), false);
      assert.equal(child.inner.getActiveToolNames().length, 0);
    }, undefined, { parentCodemode: true, tools: "none" });
  });
  await t.test("explicit on is rejected for a chat-only profile", async () => {
    await withRuntime(async ({ runtime, request }) => {
      await assert.rejects(runtime.start(request), /chat-only/);
    }, undefined, { codemode: "on", tools: "none" });
  });
});

test("codemode only hides direct declarations while keeping scripts callable", async () => {
  await withRuntime(async ({ runtime, request, faux, fact, sessions }) => {
    let declared;
    faux.setResponses([(context) => {
      declared = getCurrentTools(context.messages).map((tool) => tool.name);
      return fauxAssistantMessage([fauxToolCall("codemode", {
        code: `return await tools.read({ path: ${JSON.stringify(fact)} });`,
      })], { stopReason: "toolUse" });
    }, answer("ONLY_MODE")]);
    const execution = await runtime.start(request);
    const result = await execution.completion;
    const child = sessions.get(result.sessionId).inner;
    const codemodeResult = child.agent.state.messages.findLast(
      (message) => message.role === "toolResult" && message.toolName === "codemode",
    );
    assert.equal(result.status, "completed");
    assert.match(codemodeResult.content.map((block) => block.text ?? "").join(""), /42/);
    assert.ok(child.getActiveToolNames().includes("read"));
    assert.ok(child.getActiveToolNames().includes("codemode"));
    assert.ok(declared.includes("codemode"));
    assert.equal(declared.includes("read"), false);
  }, undefined, { codemode: "on", settings: { codemode: { mode: "only" } } });
});

const hasLimitPrompt = (context) => context.messages.some((message) =>
  message.role === "user" && message.content.some((block) =>
    block.type === "text" && block.text.includes("You have reached your turn limit")));

test("a steer that arrives while the child writes its report keeps the report in the result (#1726)", async (t) => {
  const unlimited = (request) => ({ ...request, profile: "fixture-unlimited" });

  await t.test("the report and the reply to the steer both reach the parent", async () => {
    await withRuntime(async ({ runtime, request, faux, sessions }) => {
      let sessionId;
      faux.setResponses([
        async () => {
          await runtime.steer(sessionId, "LATE_NOTE");
          return answer("FULL_REPORT");
        },
        (context) => {
          assert.equal(sawText(context, "LATE_NOTE"), true);
          return answer("ACKNOWLEDGED");
        },
      ]);
      const parent = sessions.get(request.parentContext.sessionManager.getSessionId());
      let notified;
      parent.inner.sendCustomMessage = async (message) => { notified = message; };
      const execution = await runtime.start(unlimited(request));
      sessionId = execution.run.sessionId;
      const result = await execution.completion;
      assert.equal(faux.state.callCount, 2);
      assert.equal(result.status, "completed");
      assert.equal(result.result, "FULL_REPORT\n\nACKNOWLEDGED");
      await runtime.notifyParent(result);
      assert.match(notified.content, /FULL_REPORT/);
      sessions.set(sessionId, { ...sessions.get(sessionId), isAlive: () => false });
      assert.equal((await runtime.get(sessionId)).result, "FULL_REPORT\n\nACKNOWLEDGED");
    });
  });

  await t.test("an empty provider error after an earlier answer leaves the report status unknown", async () => {
    await withRuntime(async ({ runtime, request, faux }) => {
      let sessionId;
      faux.setResponses([
        async () => {
          await runtime.steer(sessionId, "One more question");
          return answer("Earlier answer");
        },
        fauxAssistantMessage([], { stopReason: "error", errorMessage: "Provider unavailable" }),
      ]);
      const execution = await runtime.start(unlimited(request));
      sessionId = execution.run.sessionId;
      const text = subagentFinalText(await execution.completion);
      assert.match(text, /failed: Provider unavailable/);
      assert.match(text, /Available text \(report status unknown\):\n\nEarlier answer/);
    });
  });

  await t.test("a steer during tool work and a resumed run report only their own answer", async () => {
    await withRuntime(async ({ runtime, request, faux, fact }) => {
      let sessionId;
      faux.setResponses([
        async () => {
          await runtime.steer(sessionId, "MID_WORK_NOTE");
          return readFact(fact, "CHECKING");
        },
        answer("ONLY_ANSWER"),
      ]);
      const execution = await runtime.start(unlimited(request));
      sessionId = execution.run.sessionId;
      const result = await execution.completion;
      assert.equal(result.status, "completed");
      assert.equal(result.result, "ONLY_ANSWER");
      faux.setResponses([
        async () => {
          await runtime.steer(sessionId, "RESUME_NOTE");
          return answer("RESUMED_REPORT");
        },
        answer("RESUMED_ACK"),
      ]);
      const resumed = await (await runtime.resume({ ...unlimited(request), sessionId, task: "Continue." })).completion;
      assert.equal(resumed.status, "completed");
      assert.equal(resumed.result, "RESUMED_REPORT\n\nRESUMED_ACK");
    });
  });

  await t.test("a draft pi omits for its length-truncation retry is not part of the report", async () => {
    await withRuntime(async ({ runtime, request, faux, fact, sessions }) => {
      faux.setResponses([
        readFact(fact, "STEP1"),
        readFact(fact, "STEP2"),
        readFact(fact, "STEP3"),
        fauxAssistantMessage([fauxText("TRUNCATED_PARTIAL_REPORT")], { stopReason: "length" }),
        answer("COMPACTION_SUMMARY"),
        answer("FULL_REPORT_AFTER_RETRY"),
        answer("PAST_THE_RUN"),
      ]);
      const result = await (await runtime.start(unlimited(request))).completion;
      const entries = sessions.get(result.sessionId).inner.sessionManager.getEntries();
      assert.ok(entries.some((entry) => entry.type === "context_edit" && entry.replacement === null),
        "pi must have omitted the truncated draft for this test to mean anything");
      assert.equal(result.status, "completed");
      assert.equal(result.result, "FULL_REPORT_AFTER_RETRY");
    }, undefined, { settings: { compaction: { enabled: true, keepRecentTokens: 1, reserveTokens: 1 } } });
  });
});

test("turn limits preserve completed results and stop unfinished work at the real SDK boundary", async (t) => {
  await t.test("a final answer at the limit does not request another answer or leak into resume", async () => {
    await withRuntime(async ({ runtime, request, faux }) => {
      faux.setResponses([
        answer("FIRST_RESULT"),
        (context) => {
          assert.equal(hasLimitPrompt(context), false, "No stale budget instruction may enter the resumed task.");
          return answer("RESUMED_RESULT");
        },
      ]);
      const first = await runtime.start(request);
      const completed = await first.completion;
      assert.equal(completed.status, "completed");
      assert.equal(completed.result, "FIRST_RESULT");
      const resumed = await runtime.resume({ ...request, sessionId: completed.sessionId, task: "Report again." });
      const result = await resumed.completion;
      assert.equal(result.status, "completed");
      assert.equal(result.result, "RESUMED_RESULT");
    });
  });

  await t.test("the one wrap-up turn sees its instruction and may finish normally", async () => {
    await withRuntime(async ({ runtime, request, faux, fact }) => {
      faux.setResponses([
        readFact(fact),
        (context) => {
          assert.equal(hasLimitPrompt(context), true, "The instruction must arrive before the wrap-up request.");
          return answer("FINAL_REVIEW");
        },
      ]);
      const execution = await runtime.start(request);
      const result = await execution.completion;
      assert.equal(result.status, "completed");
      assert.equal(result.result, "FINAL_REVIEW");
    });
  });

  await t.test("exhausting the wrap-up turn reports the limit and retains partial output", async () => {
    await withRuntime(async ({ runtime, request, faux, fact }) => {
      faux.setResponses([readFact(fact), readFact(fact, "PARTIAL_FINDINGS")]);
      const execution = await runtime.start(request);
      const result = await execution.completion;
      assert.equal(result.status, "failed");
      assert.match(result.error, /turn limit/i);
      assert.equal(result.result, "PARTIAL_FINDINGS");
      const response = subagentFinalText(result);
      assert.match(response, /failed/i);
      assert.match(response, /PARTIAL_FINDINGS/);
    });
  });

  await t.test("a resumed run is held to the profile's limit, counted from zero", async () => {
    await withRuntime(async ({ runtime, request, faux, fact }) => {
      faux.setResponses([answer("FIRST_RESULT")]);
      const completed = await (await runtime.start(request)).completion;
      assert.equal(completed.status, "completed");
      faux.setResponses([
        readFact(fact),
        (context) => {
          assert.equal(hasLimitPrompt(context), true, "The resumed run must get the wrap-up instruction too.");
          return readFact(fact, "RESUMED_PARTIAL");
        },
        answer("PAST_THE_LIMIT"),
      ]);
      const result = await (await runtime.resume({ ...request, sessionId: completed.sessionId, task: "Keep reading." })).completion;
      assert.equal(faux.state.callCount, 3, "One request for the first run, two for the resumed one.");
      assert.equal(result.status, "failed");
      assert.match(result.error, /turn limit \(1\)/i);
      assert.equal(result.result, "RESUMED_PARTIAL");
    });
  });
});

const sawText = (context, text) => context.messages.some((message) => message.role === "user" &&
  message.content.some((block) => block.type === "text" && block.text === text));

test("messages queued as the limit ends are reported instead of running past it", async (t) => {
  await t.test("a message from an existing turn hook is not delivered after the limit, nor on resume", async () => {
    await withRuntime(async ({ runtime, request, faux, fact }) => {
      faux.setResponses([
        readFact(fact),
        readFact(fact, "PARTIAL_FINDINGS"),
        answer("PAST_THE_LIMIT"),
      ]);
      const execution = await runtime.start(request);
      const result = await execution.completion;
      assert.equal(faux.state.callCount, 2);
      assert.equal(result.status, "failed");
      assert.match(result.error, /turn limit/i);
      assert.match(result.error, /LATE_HANDOFF/);
      assert.equal(result.result, "PARTIAL_FINDINGS");
      faux.setResponses([(context) => {
        assert.equal(sawText(context, "LATE_HANDOFF"), false, "A reported message must not reach the resumed task.");
        assert.equal(hasLimitPrompt(context), true, "Only the delivered wrap-up instruction stays in the transcript.");
        return answer("RESUMED_RESULT");
      }]);
      const resumed = await runtime.resume({ ...request, sessionId: result.sessionId, task: "Continue." });
      const again = await resumed.completion;
      assert.equal(again.status, "completed");
      assert.equal(again.result, "RESUMED_RESULT");
    }, (inner) => {
      const finishTurn = inner.agent.finishTurn;
      inner.agent.finishTurn = async (turn, signal) => {
        const decision = await finishTurn?.(turn, signal);
        if (!turn.message.content.some((block) => block.type === "text" && block.text === "PARTIAL_FINDINGS")) return decision;
        await inner.steer("LATE_HANDOFF");
        return { action: "continue" };
      };
    });
  });

  await t.test("a steer queued before the wrap-up turn arrives together with the instruction", async () => {
    await withRuntime(async ({ runtime, request, faux, fact }) => {
      let sessionId;
      faux.setResponses([
        async () => {
          await runtime.steer(sessionId, "EARLY_NOTE");
          return readFact(fact);
        },
        (context) => {
          assert.equal(sawText(context, "EARLY_NOTE"), true);
          assert.equal(hasLimitPrompt(context), true, "A queued steer must not hold the instruction back.");
          return answer("FINAL_WITH_NOTE");
        },
        answer("PAST_THE_LIMIT"),
      ]);
      const execution = await runtime.start(request);
      sessionId = execution.run.sessionId;
      const result = await execution.completion;
      assert.equal(faux.state.callCount, 2);
      assert.equal(result.status, "completed");
      assert.equal(result.result, "FINAL_WITH_NOTE");
    });
  });

  await t.test("a finished wrap-up report survives a turn-limit failure from a queued parent steer", async () => {
    await withRuntime(async ({ runtime, request, faux, fact }) => {
      let sessionId;
      faux.setResponses([
        readFact(fact),
        async () => {
          await runtime.steer(sessionId, "UNDELIVERED_PARENT_NOTE");
          return answer("WRAP_UP_REPORT");
        },
      ]);
      const execution = await runtime.start(request);
      sessionId = execution.run.sessionId;
      const result = await execution.completion;
      assert.equal(faux.state.callCount, 2);
      assert.equal(result.status, "failed");
      assert.match(result.error, /turn limit/i);
      assert.match(result.error, /UNDELIVERED_PARENT_NOTE/);
      assert.equal(result.result, "WRAP_UP_REPORT");
      assert.equal(result.reportStatus, "finished");
    });
  });

  await t.test("the parent's steer during the wrap-up turn is reported, and a steer after the limit is refused", async () => {
    await withRuntime(async ({ runtime, request, faux, fact, sessions }) => {
      let sessionId;
      faux.setResponses([
        readFact(fact),
        async () => {
          await runtime.steer(sessionId, "PARENT_NOTE");
          return readFact(fact, "PARTIAL_FINDINGS");
        },
        answer("PAST_THE_LIMIT"),
      ]);
      const execution = await runtime.start(request);
      sessionId = execution.run.sessionId;
      let lateSteer;
      sessions.get(sessionId).inner.subscribe((event) => {
        if (event.type !== "turn_end" || faux.state.callCount !== 2) return;
        lateSteer ??= runtime.steer(sessionId, "TOO_LATE").then(() => "accepted", (error) => error.message);
      });
      const result = await execution.completion;
      assert.equal(faux.state.callCount, 2);
      assert.equal(result.status, "failed");
      assert.match(result.error, /PARENT_NOTE/);
      assert.doesNotMatch(result.error, /You have reached your turn limit/);
      assert.match(await lateSteer, /turn limit/i);
    });
  });

  await t.test("a grandchild's report is not steered into a child that used its turns (#1727)", async () => {
    await withRuntime(async ({ runtime, request, faux, fact, sessions }) => {
      const wrapUp = Promise.withResolvers();
      let wrapUpEntered = false;
      let childRequests = 0;
      const isReport = (message) => message.role === "user"
        && JSON.stringify(message.content).includes("Subagent ") && JSON.stringify(message.content).includes("GRANDCHILD_REPORT");
      faux.setResponses(Array.from({ length: 8 }, () => async (context) => {
        if (sawText(context, "Grandchild task.")) return answer("GRANDCHILD_REPORT");
        childRequests += 1;
        if (childRequests === 1) return readFact(fact);
        if (childRequests === 2) {
          wrapUpEntered = true;
          await wrapUp.promise;
          return answer("CHILD_FINAL_WRAP_UP");
        }
        // Past the wrap-up turn, a report taken in the same run would make it call a tool.
        return context.messages.at(-1) && isReport(context.messages.at(-1)) ? readFact(fact) : answer("AFTER_THE_REPORT");
      }));
      const execution = await runtime.start(request);
      const child = sessions.get(execution.run.sessionId).inner;
      const deadline = Date.now() + 5_000;
      while (!wrapUpEntered) {
        if (Date.now() > deadline) throw new Error("The wrap-up turn never started");
        await new Promise((resolve) => setImmediate(resolve));
      }
      // The child's wrap-up request is under way when its own background subagent finishes.
      const grandchild = await runtime.start({
        ...request, parentContext: { sessionManager: child.sessionManager }, task: "Grandchild task.", runInBackground: true,
      });
      const notified = grandchild.completion.then((run) => runtime.notifyParent(run));
      await grandchild.completion;
      for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
      wrapUp.resolve();

      const result = await execution.completion;
      assert.equal(result.status, "completed", "an answered wrap-up turn must not end as a turn-limit failure");
      assert.equal(result.result, "CHILD_FINAL_WRAP_UP");
      // The report reaches the child after its run, as before steering.
      await notified;
    });
  });
});

test("limits respect finalized tool-batch termination instead of reviving or failing it", async (t) => {
  for (const terminalTurn of [1, 2]) {
    await t.test(`termination on turn ${terminalTurn} ends normally without an extra request`, async () => {
      await withRuntime(async ({ runtime, request, faux, fact }) => {
        faux.setResponses([
          ...(terminalTurn === 2 ? [readFact(fact)] : []),
          readFact(fact, "TERMINAL_RESULT"), answer("REVIVED_RESULT"),
        ]);
        const execution = await runtime.start(request);
        const result = await execution.completion;
        assert.equal(result.status, "completed");
        assert.equal(result.result, "TERMINAL_RESULT");
        assert.equal(faux.state.callCount, terminalTurn);
      }, (inner) => {
        const afterToolCall = inner.agent.afterToolCall;
        let calls = 0;
        inner.agent.afterToolCall = async (context, signal) => ({
          ...await afterToolCall?.(context, signal), terminate: ++calls === terminalTurn,
        });
      });
    });
  }

  await t.test("a policy block with termination also ends without a wrap-up request", async () => {
    await withRuntime(async ({ runtime, request, faux, fact }) => {
      faux.setResponses([readFact(fact, "POLICY_TERMINATED"), answer("REVIVED_RESULT")]);
      const execution = await runtime.start(request);
      const result = await execution.completion;
      assert.equal(result.status, "completed");
      assert.equal(result.result, "POLICY_TERMINATED");
      assert.equal(faux.state.callCount, 1);
    }, (inner) => {
      const beforeToolCall = inner.agent.beforeToolCall;
      inner.agent.beforeToolCall = async (context, signal) => ({
        ...await beforeToolCall?.(context, signal), block: true, reason: "Fixture policy", terminate: true,
      });
    });
  });

  await t.test("a mixed tool batch still receives its one wrap-up turn", async () => {
    await withRuntime(async ({ runtime, request, faux, fact }) => {
      faux.setResponses([
        fauxAssistantMessage([fauxToolCall("read", { path: fact }), fauxToolCall("read", { path: fact })], { stopReason: "toolUse" }),
        (context) => {
          assert.equal(hasLimitPrompt(context), true);
          return answer("MIXED_BATCH_FINISHED");
        },
      ]);
      const execution = await runtime.start(request);
      const result = await execution.completion;
      assert.equal(result.status, "completed");
      assert.equal(result.result, "MIXED_BATCH_FINISHED");
    }, (inner) => {
      const afterToolCall = inner.agent.afterToolCall;
      let calls = 0;
      inner.agent.afterToolCall = async (context, signal) => ({
        ...await afterToolCall?.(context, signal), terminate: ++calls === 1,
      });
    });
  });
});

test("unlimited runs, provider failures, and requested cancellation retain their own outcomes", { timeout: 30_000 }, async (t) => {
  await t.test("omitting the limit does not inject a budget instruction", async () => {
    await withRuntime(async ({ runtime, request, faux, fact }) => {
      faux.setResponses([readFact(fact), readFact(fact), (context) => {
        assert.equal(hasLimitPrompt(context), false);
        return answer("UNLIMITED_RESULT");
      }]);
      const execution = await runtime.start({ ...request, profile: "fixture-unlimited" });
      const result = await execution.completion;
      assert.equal(result.status, "completed");
      assert.equal(result.result, "UNLIMITED_RESULT");
    });
  });

  await t.test("a provider error is a failure on start and resume", async () => {
    await withRuntime(async ({ runtime, request, faux }) => {
      const failure = fauxAssistantMessage([], { stopReason: "error", errorMessage: "FIXTURE_error" });
      faux.setResponses([failure, failure]);
      const execution = await runtime.start(request);
      const result = await execution.completion;
      assert.equal(result.status, "failed");
      assert.equal(result.error, "FIXTURE_error");
      assert.equal(subagentFinalText(result), `Subagent ${result.sessionId} failed: FIXTURE_error`);
      const resumed = await runtime.resume({ ...request, sessionId: result.sessionId });
      const again = await resumed.completion;
      assert.equal(again.status, "failed");
      assert.equal(again.error, "FIXTURE_error");
    });
  });

  await t.test("stopping the child from its own chat is aborted, not failed or completed", async () => {
    await withRuntime(async ({ runtime, request, faux, sessions }) => {
      let sessionId;
      // The child chat's Stop calls the session's own abort(); the controller never hears of it.
      const stopFromChildChat = () => {
        void sessions.get(sessionId).inner.abort();
        return answer("NOT_A_COMPLETED_TASK");
      };
      faux.setResponses([stopFromChildChat]);
      const execution = await runtime.start(request);
      sessionId = execution.run.sessionId;
      const result = await execution.completion;
      assert.equal(result.status, "aborted");
      assert.equal(result.error, undefined);
      faux.setResponses([stopFromChildChat]);
      const resumed = await runtime.resume({ ...request, sessionId });
      const again = await resumed.completion;
      assert.equal(again.status, "aborted");
      assert.equal(again.error, undefined);
    });
  });

  await t.test("an explicit cancellation is aborted and the child can subsequently resume", async () => {
    await withRuntime(async ({ controller, runtime, request, faux }) => {
      let entered, release;
      const started = new Promise((resolve) => { entered = resolve; });
      const pending = new Promise((resolve) => { release = resolve; });
      faux.setResponses([async () => {
        entered();
        await pending;
        return answer("NOT_A_COMPLETED_TASK");
      }]);
      const execution = await runtime.start(request);
      await started;
      const stopping = controller.abort(execution.run.sessionId);
      release();
      await stopping;
      const result = await execution.completion;
      assert.equal(result.status, "aborted");
      assert.equal(result.error, undefined);
      faux.setResponses([answer("AFTER_CANCELLATION")]);
      const resumed = await runtime.resume({ ...request, sessionId: result.sessionId });
      const again = await resumed.completion;
      assert.equal(again.status, "completed");
      assert.equal(again.result, "AFTER_CANCELLATION");
    });
  });
});

for (const resume of [false, true]) {
  for (const saturated of [false, true]) {
    test(`Stop during foreground ${resume ? "resume" : "start"} setup settles the child${saturated ? " with a full queue" : ""}`, async () => {
      await withRuntime(async ({ runtime, request, faux, fact }) => {
        let previous;
        if (resume) {
          faux.setResponses([answer("INITIAL_RESULT")]);
          previous = await (await runtime.start(request)).completion;
        }
        let blocker, execution, watchdog;
        let release = () => {};
        try {
          if (saturated) {
            await writeFile(join(dirname(fact), "agents", "settings.json"), JSON.stringify({ builtInEnabled: true, maxConcurrent: 1 }));
            let entered;
            const started = new Promise((resolve) => { entered = resolve; });
            const held = new Promise((resolve) => { release = resolve; });
            faux.setResponses([async () => {
              entered();
              await held;
              return answer("BLOCKER_RESULT");
            }]);
            blocker = await runtime.start({ ...request, runInBackground: true });
            await started;
          }
          let prompts = 0;
          faux.setResponses([() => { prompts++; return answer("MUST_NOT_RUN"); }]);
          const parentAbort = new AbortController();
          const tools = new Map();
          await createSubagentExtension({
            ...runtime,
            async start(value) { execution = await runtime.start(value); return execution; },
            async resume(value) { execution = await runtime.resume(value); return execution; },
          }, () => []).factory({ registerTool(tool) { tools.set(tool.name, tool); } });
          const result = await tools.get("Agent").execute("setup-stop-call", {
            subagent_type: "fixture", prompt: "Inspect", description: "Setup Stop fixture", run_in_background: false,
            ...(resume ? { resume: previous.sessionId } : {}),
          }, parentAbort.signal, () => {
            // Dispatch emits the initial queued update before registering its abort listener.
            parentAbort.abort();
          }, request.parentContext);
          const terminal = await Promise.race([
            execution.completion,
            new Promise((_, reject) => {
              watchdog = setTimeout(() => reject(new Error("Cancelled child did not settle while its queue was full")), 2000);
            }),
          ]);
          assert.equal(result.isError, true);
          assert.match(result.content[0].text, /Result wait aborted/);
          assert.equal(terminal.status, "aborted");
          assert.equal((await runtime.get(terminal.sessionId)).status, "aborted");
          assert.equal(prompts, 0);
          if (blocker) assert.equal((await runtime.get(blocker.run.sessionId)).status, "running");
        } finally {
          clearTimeout(watchdog);
          release();
          await blocker?.completion;
          await execution?.completion;
        }
      });
    });
  }

  test(`a timed-out foreground ${resume ? "resume" : "start"} stays live in the real SDK and reports completion`, async (t) => {
    await withRuntime(async ({ runtime, request, faux, sessions }) => {
      let previous;
      if (resume) {
        faux.setResponses([answer("INITIAL_RESULT")]);
        previous = await (await runtime.start(request)).completion;
      }
      let entered, release, notified;
      const started = new Promise((resolve) => { entered = resolve; });
      const held = new Promise((resolve) => { release = resolve; });
      const notification = new Promise((resolve) => { notified = resolve; });
      faux.setResponses([async () => {
        entered();
        await held;
        return answer("AFTER_WAIT_LIMIT");
      }]);
      const parent = sessions.get(request.parentContext.sessionManager.getSessionId());
      parent.inner.sendCustomMessage = async (message, options) => notified({ message, options });
      let execution;
      const tools = new Map();
      await createSubagentExtension({
        ...runtime,
        async start(value) { execution = await runtime.start(value); return execution; },
        async resume(value) { execution = await runtime.resume(value); return execution; },
      }, () => []).factory({ registerTool(tool) { tools.set(tool.name, tool); } });
      const parentAbort = new AbortController();
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const result = tools.get("Agent").execute("wait-limit-call", {
        subagent_type: "fixture", prompt: "Inspect", description: "Wait fixture", run_in_background: false,
        ...(resume ? { resume: previous.sessionId, wait_timeout: 7200 } : {}),
      }, parentAbort.signal, undefined, request.parentContext);
      try {
        await started;
        for (let i = 0; i < 20; i++) await Promise.resolve();
        t.mock.timers.tick(resume ? 7200_000 : SUBAGENT_WAIT_TIMEOUT_MS);
        const timedOut = await result;
        assert.equal(timedOut.details.status, "running");
        assert.ok(timedOut.content[0].text.includes(`Wait budget exhausted (${resume ? 7200 : 1800} seconds)`));
        parentAbort.abort();
        assert.equal((await runtime.get(execution.run.sessionId)).status, "running");
        release();
        const completed = await execution.completion;
        assert.equal(completed.status, "completed", "A later parent Stop must not abort the child");
        assert.equal(completed.result, "AFTER_WAIT_LIMIT");
        const report = await notification;
        assert.equal(report.message.details.sessionId, completed.sessionId);
        assert.match(report.message.content, /AFTER_WAIT_LIMIT/);
        assert.deepEqual(report.options, { deliverAs: "followUp", triggerTurn: true });
        assert.equal((await runtime.get(completed.sessionId)).status, "completed");
        sessions.set(completed.sessionId, { ...sessions.get(completed.sessionId), isAlive: () => false });
        assert.equal((await runtime.get(completed.sessionId)).result, "AFTER_WAIT_LIMIT");
      } finally {
        release();
        await execution?.completion;
        t.mock.timers.reset();
      }
    });
  });
}

test("a run stopped before its prompt keeps a session file, so it outlives its wrapper", async () => {
  await withRuntime(async ({ controller, runtime, request, faux, fact, sessions }) => {
    await writeFile(join(dirname(fact), "agents", "settings.json"), JSON.stringify({ builtInEnabled: true, maxConcurrent: 1 }));
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    faux.setResponses([async () => {
      await held;
      return answer("FIRST");
    }]);
    const first = await runtime.start({ ...request, runInBackground: true });
    const queued = await runtime.start({ ...request, runInBackground: true });
    assert.equal(queued.run.status, "queued");
    await controller.abort(queued.run.sessionId);
    const stopped = await queued.completion;
    release();
    await first.completion;
    assert.equal(stopped.status, "aborted");
    // pi writes a session file only once it holds a user or assistant message; this run never sent one.
    assert.equal(existsSync(stopped.sessionPath), true);

    // The idle child's wrapper is released: only the file can answer now.
    sessions.set(stopped.sessionId, { ...sessions.get(stopped.sessionId), isAlive: () => false });
    const found = await runtime.get(stopped.sessionId);
    assert.equal(found?.status, "aborted");
    assert.equal(found?.sessionPath, stopped.sessionPath);
  });
});

test("a queued run whose session was closed before its slot freed fails instead of reading as completed (#1590)", async () => {
  await withRuntime(async ({ runtime, request, faux, fact, sessions }) => {
    await writeFile(join(dirname(fact), "agents", "settings.json"), JSON.stringify({ builtInEnabled: true, maxConcurrent: 1 }));
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    let requests = 0;
    faux.setResponses([async () => {
      await held;
      return answer("FIRST");
    }, () => {
      requests += 1;
      return fauxAssistantMessage([], { stopReason: "error", errorMessage: "MUST_NOT_RUN" });
    }]);
    const first = await runtime.start({ ...request, runInBackground: true });
    const queued = await runtime.start({ ...request, runInBackground: true });
    assert.equal(queued.run.status, "queued");
    // Its wrapper closed while the run waited: the SDK session the run holds is disposed.
    const child = sessions.get(queued.run.sessionId);
    child.inner.dispose();
    child.isAlive = () => false;
    release();
    await first.completion;
    const settled = await queued.completion;
    assert.equal(requests, 0, "a disposed session records none of a run's messages, so none is sent");
    assert.equal(settled.status, "failed");
    assert.match(settled.error, /closed before its run started/);
    assert.equal((await runtime.get(settled.sessionId)).status, "failed");
  });
});

test("a deleted child stays deleted, so resume cannot reopen its missing file", async () => {
  await withRuntime(async ({ runtime, request, faux, sessions }) => {
    faux.setResponses([answer("DONE")]);
    const result = await (await runtime.start(request)).completion;
    assert.equal(result.status, "completed");
    await unlink(result.sessionPath);
    sessions.set(result.sessionId, { ...sessions.get(result.sessionId), isAlive: () => false });
    // A run remembered past its file would make resume open the missing path as a new session.
    assert.equal(await runtime.get(result.sessionId), null);
    await assert.rejects(
      runtime.resume({ ...request, sessionId: result.sessionId }),
      /Subagent not found/,
    );
  });
});

test("the profile decides thinking and parent context, and input files still reach the task", async () => {
  await withRuntime(async ({ runtime, request, faux, fact, sessions }) => {
    let seen;
    faux.setResponses([(context) => {
      seen = JSON.stringify({ systemPrompt: context.systemPrompt, messages: context.messages });
      return answer("PROFILE_OPTIONS_RESULT");
    }]);
    const parentThinking = sessions.get(request.parentContext.sessionManager.getSessionId()).inner.thinkingLevel;
    assert.notEqual(parentThinking, "low", "The fixture needs a parent level the profile can differ from.");
    const execution = await runtime.start({
      ...request, profile: "fixture-profile-options", inputFiles: [basename(fact)],
    });
    const result = await execution.completion;
    assert.equal(result.status, "completed");
    assert.equal(result.result, "PROFILE_OPTIONS_RESULT");
    assert.equal(sessions.get(execution.run.sessionId).inner.thinkingLevel, "low");
    assert.match(seen, /active conversation context from the parent session/);
    assert.match(seen, /<document path=\\"fact\.txt\\">\\nThe fixture value is 42\./);
  });
});

test("input files beyond a tenth of the child model's window are refused before a worktree or session exists", async () => {
  await withRuntime(async ({ runtime, request, faux, sessions, dir }) => {
    const git = (...args) => execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" });
    try {
      git("init", "-q");
      git("-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-q", "--allow-empty", "-m", "init");
      // 4,000 bytes: within the parent model's 128k window (51,200 bytes), past small-window's 8k (3,200).
      await writeFile(join(dir, "large.md"), "x".repeat(4_000));
      const runs = () => [...(globalThis.__piSubagentRuns?.values() ?? [])].length;
      const runsBefore = runs();

      await assert.rejects(
        runtime.start({ ...request, model: "faux/small-window", isolation: "worktree", inputFiles: ["large.md"] }),
        /exceeds the 3 KB total limit for faux\/small-window, about a tenth of its context window\. .*name the paths in prompt/,
      );
      assert.equal(sessions.size, 1, "no child session was registered");
      assert.equal(runs(), runsBefore, "no run was queued");
      assert.equal(existsSync(`${dir}-worktrees`), false, "no worktree was created");
      assert.equal(git("branch", "--list", "pi-web-agent-*"), "");
      // A profile's model sizes the copy when the call names none (models fill unused fields with "").
      await writeFile(join(dir, "agents", "fixture-small-window.md"), [
        "---", "description: Exercise a profile model with a small window.", "tools: read",
        "load_skills: false", "load_extensions: false", "model: faux/small-window",
        "---", "Complete the assigned task.",
      ].join("\n"));
      await assert.rejects(
        runtime.start({ ...request, profile: "fixture-small-window", model: "", inputFiles: ["large.md"] }),
        /exceeds the 3 KB total limit for faux\/small-window/,
      );
      assert.equal(sessions.size, 1, "no child session was registered");

      faux.setResponses([answer("WITHIN_THE_WINDOW")]);
      const execution = await runtime.start({ ...request, inputFiles: ["large.md"] });
      const result = await execution.completion;
      assert.equal(result.status, "completed");
      assert.equal(result.result, "WITHIN_THE_WINDOW");
    } finally {
      await rm(`${dir}-worktrees`, { recursive: true, force: true });
    }
  });
});

// The child's services refresh the shared runtime and register its extensions' providers before
// its model is resolved, so sizing input_files early must not refuse a model only they bring in.
test("a call model added to models.json after the parent started still runs", async () => {
  await withRuntime(async ({ runtime, request, faux, sessions, dir, modelRuntime }) => {
    await writeFile(join(dir, "models.json"), JSON.stringify({ providers: { faux: { models: [{ id: "late-model" }] } } }));
    assert.equal(modelRuntime.getModel("faux", "late-model"), undefined);

    faux.setResponses([answer("LATE_MODEL_RESULT")]);
    const execution = await runtime.start({ ...request, model: "faux/late-model", inputFiles: ["fact.txt"] });
    const result = await execution.completion;
    assert.equal(result.status, "completed");
    assert.equal(result.result, "LATE_MODEL_RESULT");
    assert.equal(sessions.get(result.sessionId).inner.model.id, "late-model");
  }, undefined, { modelsFile: true });
});

test("a profile model from a provider only the child's extensions register still runs", async () => {
  await withRuntime(async ({ runtime, request, faux, sessions, dir, modelRuntime }) => {
    await mkdir(join(dir, "extensions"));
    await writeFile(join(dir, "extensions", "late-provider.ts"), `export default function (pi) {
  pi.registerProvider("late", { baseUrl: "http://127.0.0.1:9", apiKey: "dummy", api: "late-api",
    streamSimple: (...args) => globalThis.__subagentFixtureStream(...args),
    models: [{ id: "late-model", name: "Late", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 100 }] });
}
`);
    await writeFile(join(dir, "agents", "fixture-extension-model.md"), [
      "---", "description: Exercise a model an extension registers.", "tools: read",
      "load_skills: false", "load_extensions: true", "model: late/late-model",
      "---", "Complete the assigned task.",
    ].join("\n"));
    globalThis.__subagentFixtureStream = (...args) => faux.provider.streamSimple(...args);
    try {
      assert.equal(modelRuntime.getModel("late", "late-model"), undefined);

      faux.setResponses([answer("EXTENSION_MODEL_RESULT")]);
      const execution = await runtime.start({ ...request, profile: "fixture-extension-model", inputFiles: ["fact.txt"] });
      const result = await execution.completion;
      assert.equal(result.status, "completed");
      assert.equal(result.result, "EXTENSION_MODEL_RESULT");
      const { model } = sessions.get(result.sessionId).inner;
      assert.equal(`${model.provider}/${model.id}`, "late/late-model");
    } finally {
      delete globalThis.__subagentFixtureStream;
    }
  });
});

test("a model reference may carry pi's :level suffix, which sets the child's thinking", async (t) => {
  const run = async (runtime, faux, sessions, request) => {
    faux.setResponses([answer("MODEL_LEVEL_RESULT")]);
    const execution = await runtime.start(request);
    const result = await execution.completion;
    assert.equal(result.status, "completed");
    const child = sessions.get(execution.run.sessionId).inner;
    return { model: child.model.id, thinking: child.thinkingLevel };
  };

  await t.test("a call's level wins over the profile's thinking; without one the profile decides", async () => {
    await withRuntime(async ({ runtime, request, faux, sessions }) => {
      const parentThinking = sessions.get(request.parentContext.sessionManager.getSessionId()).inner.thinkingLevel;
      assert.ok(!["low", "high"].includes(parentThinking), "The fixture needs a parent level both levels differ from.");
      const profileRequest = { ...request, profile: "fixture-profile-options" };
      assert.deepEqual(await run(runtime, faux, sessions, { ...profileRequest, model: "faux/faux-model:high" }), {
        model: "faux-model", thinking: "high",
      });
      assert.deepEqual(await run(runtime, faux, sessions, { ...profileRequest, model: "faux/faux-model" }), {
        model: "faux-model", thinking: "low",
      });
    });
  });

  await t.test("a profile model's level applies unless the profile sets thinking", async () => {
    await withRuntime(async ({ runtime, request, faux, sessions }) => {
      const parentThinking = sessions.get(request.parentContext.sessionManager.getSessionId()).inner.thinkingLevel;
      assert.ok(!["minimal", "high"].includes(parentThinking), "The fixture needs a parent level both levels differ from.");
      assert.deepEqual(await run(runtime, faux, sessions, { ...request, profile: "fixture-model-level" }), {
        model: "faux-model", thinking: "high",
      });
      assert.deepEqual(await run(runtime, faux, sessions, { ...request, profile: "fixture-model-level-thinking" }), {
        model: "faux-model", thinking: "minimal",
      });
    });
  });

  await t.test("an id that contains a colon matches whole, and an unknown suffix is refused", async () => {
    await withRuntime(async ({ runtime, request, faux, sessions }) => {
      assert.deepEqual(
        await run(runtime, faux, sessions, { ...request, profile: "fixture-profile-options", model: "faux/tuned:high" }),
        { model: "tuned:high", thinking: "low" },
      );
      await assert.rejects(
        runtime.start({ ...request, model: "faux/faux-model:turbo" }),
        /Subagent model not found: faux\/faux-model:turbo/,
      );
    });
  });
});

test("an isolated run's result says where its worktree went, live and read back from the file (#1202)", { timeout: 60_000 }, async (t) => {
  const removed = (run) => `Its worktree was removed; branch ${run.worktreeBranch} keeps any commits it made.`;
  const readBack = (run) => readSubagentRun(SessionManager.open(run.sessionPath).getEntries(), run.sessionId, run.sessionPath);

  await t.test("a clean checkout is removed and its branch named", async () => {
    await withRuntime(async ({ runtime, request, faux }) => {
      faux.setResponses([answer("CLEAN")]);
      const result = await (await runtime.start({ ...request, isolation: "worktree" })).completion;
      assert.equal(result.status, "completed");
      assert.equal(existsSync(result.worktreePath), false);
      const text = subagentFinalText(result);
      assert.equal(text, `Subagent ${result.sessionId} completed.\n\n${removed(result)}\n\nReport finished:\n\nCLEAN`);
      assert.equal(subagentFinalText(readBack(result)), text);
    }, undefined, { repo: true });
  });

  await t.test("a checkout left with untracked files is kept, and the parent is told why", async () => {
    await withRuntime(async ({ runtime, request, faux }) => {
      let worktreePath;
      faux.setResponses([async () => {
        await writeFile(join(worktreePath, "notes.txt"), "draft\n");
        return answer("DIRTY");
      }]);
      const result = await (await runtime.start({
        ...request, isolation: "worktree", onUpdate: (run) => { worktreePath ??= run.worktreePath; },
      })).completion;
      assert.equal(existsSync(join(result.worktreePath, "notes.txt")), true);
      const text = subagentFinalText(result);
      assert.equal(text, `Subagent ${result.sessionId} completed.\n\nIts worktree was kept at ${result.worktreePath} (branch ${result.worktreeBranch}) because it still has uncommitted or untracked files.\n\nReport finished:\n\nDIRTY`);
      assert.doesNotMatch(text, /--force|fatal:/);
      assert.equal(subagentFinalText(readBack(result)), text);
    }, undefined, { repo: true });
  });

  await t.test("a checkout removed during the run is reported removed, though git's removal then fails", async () => {
    await withRuntime(async ({ runtime, request, faux, dir }) => {
      let worktreePath;
      faux.setResponses([async () => {
        // As the sidebar's worktree picker removes it.
        await removeWorktree(dir, worktreePath);
        return answer("GONE");
      }]);
      const result = await (await runtime.start({
        ...request, isolation: "worktree", onUpdate: (run) => { worktreePath ??= run.worktreePath; },
      })).completion;
      assert.match(result.worktreeCleanupError, /Not a worktree of this repository/);
      const text = subagentFinalText(result);
      assert.equal(text, `Subagent ${result.sessionId} completed.\n\n${removed(result)}\n\nReport finished:\n\nGONE`);
      assert.equal(subagentFinalText(readBack(result)), text);
    }, undefined, { repo: true });
  });

  await t.test("a run stopped before it began removes its checkout and says so", async () => {
    await withRuntime(async ({ runtime, request, faux }) => {
      const abort = new AbortController();
      let queuedUpdates = 0;
      const execution = await runtime.start({
        ...request, isolation: "worktree", signal: abort.signal,
        // The queue's own "queued" update comes after the parent's abort is wired up and before the
        // run can be cancelled in the queue, so the run itself finds the abort as it starts.
        onUpdate: (run) => { if (run.status === "queued" && ++queuedUpdates === 2) abort.abort(); },
      });
      const result = await execution.completion;
      assert.equal(result.status, "aborted");
      assert.equal(faux.state.callCount, 0);
      assert.equal(existsSync(result.worktreePath), false);
      const text = subagentFinalText(result);
      assert.equal(text, `Subagent ${result.sessionId} was stopped.\n\n${removed(result)}`);
      // The child's file is written at dispatch, so even a run that never prompted reads back the same.
      assert.equal(subagentFinalText(readBack(result)), text);
    }, undefined, { repo: true });
  });

  await t.test("a run without isolation says nothing about a worktree", async () => {
    await withRuntime(async ({ runtime, request, faux }) => {
      faux.setResponses([answer("PLAIN")]);
      const result = await (await runtime.start(request)).completion;
      assert.equal(subagentFinalText(result), `Subagent ${result.sessionId} completed.\n\nReport finished:\n\nPLAIN`);
      assert.equal(readBack(result).worktreeExists, undefined);
    }, undefined, { repo: true });
  });
});
