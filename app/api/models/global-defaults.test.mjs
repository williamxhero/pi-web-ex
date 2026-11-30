import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { createAgentSessionServices } from "@earendil-works/pi-coding-agent";
import lockfile from "proper-lockfile";
import { createJiti } from "jiti";

const work = await mkdtemp(join(tmpdir(), "pi-web-model-defaults-"));
const agent = join(work, "agent");
const settingsFile = join(agent, "settings.json");
await mkdir(agent);
// No API-key/OAuth environment from the workstation should make a built-in
// provider available. Model listing is entirely offline.
for (const key of Object.keys(process.env)) {
  if (!/^(?:path|pathext|systemroot|windir|comspec|programfiles.*|programdata|temp|tmp|os|systemdrive)$/i.test(key)) delete process.env[key];
}
process.env.HOME = process.env.USERPROFILE = work;
process.env.PI_CODING_AGENT_DIR = agent;
process.env.PI_OFFLINE = "1";
after(() => rm(work, { recursive: true, force: true }));
const provider = (id, apiKey = "fixture-only") => ({
  baseUrl: "http://127.0.0.1:1/v1", api: "openai-completions", apiKey,
  models: [{ id, name: "Shared name" }],
});
await writeFile(join(agent, "models.json"), JSON.stringify({ providers: { zfirst: provider("first"), asecond: provider("second") } }));

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const { GET } = await jiti.import("./route.ts");
const { PUT } = await jiti.import("./default/route.ts");
const { allowFileRoot } = await jiti.import("../../../lib/file-access.ts");
const { POST: trust } = await jiti.import("../project-trust/route.ts");
const globalUrl = "http://localhost/api/models?scope=global";
const modelsFile = join(agent, "models.json");
const json = (value) => JSON.stringify(value);
const savedSettings = async () => JSON.parse(await readFile(settingsFile, "utf8"));
const globalRead = async (cwd) => {
  const response = await GET(new Request(globalUrl + (cwd ? `&cwd=${encodeURIComponent(cwd)}` : "")));
  assert.equal(response.status, 200);
  return response.json();
};
const save = (body, global = true) => PUT(new Request(`http://localhost/api/models/default${global ? "?scope=global" : ""}`, {
  method: "PUT", headers: { "content-type": "application/json" }, body: json(body),
}));

test("global settings read the installed models without a cwd and show startup fallback without writing it", async () => {
  const before = '{"theme":"keep"}\n';
  await writeFile(settingsFile, before);
  const response = await GET(new Request(globalUrl));
  assert.equal(response.status, 200, "explicit global read must not require access to the server cwd");
  const data = await response.json();
  assert.deepEqual(data.modelList.map(({ provider: name, id }) => [name, id]), [["asecond", "second"], ["zfirst", "first"]]);
  assert.equal(data.savedDefaultModel, null);
  assert.deepEqual(data.defaultModel, { provider: "zfirst", modelId: "first" }, "SDK startup order is not selector order");
  assert.equal(data.savedDefaultThinkingLevel, null);
  assert.equal(await readFile(settingsFile, "utf8"), before);
});

test("project settings and cached project providers cannot change global candidates or validation", async () => {
  const project = join(work, "project");
  const projectPi = join(project, ".pi");
  const extensions = join(projectPi, "extensions");
  await mkdir(extensions, { recursive: true });
  const projectSettings = { defaultProvider: "asecond", defaultModel: "second", defaultThinkingLevel: "low", enabledModels: ["project-only/*", "asecond/*"] };
  await writeFile(join(projectPi, "settings.json"), json(projectSettings));
  await writeFile(join(extensions, "models.ts"), `export default pi => pi.registerProvider("project-only", ${json(provider("third"))});`);
  // Even the neutral SDK cwd may have a .pi directory; do not read it.
  await mkdir(join(agent, ".pi"));
  await writeFile(join(agent, ".pi", "settings.json"), json(projectSettings));
  const globalExtensions = join(agent, "extensions");
  await mkdir(globalExtensions);
  await writeFile(join(globalExtensions, "models.ts"), `export default pi => pi.registerProvider("global-extension", ${json(provider("global-model"))});`);
  const settings = { enabledModels: ["zfirst/*", "global-extension/*"], defaultProvider: "asecond", defaultModel: "second", defaultThinkingLevel: "high", theme: "keep" };
  await writeFile(settingsFile, json(settings));
  allowFileRoot(project);
  const trusted = await trust(new Request("http://localhost/api/project-trust", {
    method: "POST", headers: { host: "localhost", origin: "http://localhost", "content-type": "application/json" }, body: json({ cwd: project }),
  }));
  assert.equal(trusted.status, 200);
  const projectUrl = `http://localhost/api/models?cwd=${encodeURIComponent(project)}`;
  const before = await (await GET(new Request(projectUrl))).json();
  assert.ok(before.modelList.some((m) => m.provider === "project-only"));
  assert.deepEqual(before.defaultModel, { provider: "asecond", modelId: "second" });
  const scope = await globalRead(project);
  assert.deepEqual(scope.modelList.map((m) => m.id), ["first", "global-model"]);
  assert.deepEqual(scope.savedDefaultModel, { provider: "asecond", modelId: "second" });
  assert.deepEqual(scope.defaultModel, { provider: "zfirst", modelId: "first" });
  assert.deepEqual(scope.thinkingLevels["zfirst:first"], ["off"]);
  assert.equal(scope.defaultThinkingLevel, "off");
  assert.equal((await save({ provider: "project-only", modelId: "third" })).status, 404);
  assert.equal((await save({ provider: "asecond", modelId: "second" })).status, 404);
  assert.equal((await save({ thinkingLevel: "high" })).status, 400);
  assert.deepEqual(await savedSettings(), settings, "invalid selections and fallback do not persist");
  assert.equal((await save({ cwd: project, thinkingLevel: "off" }, false)).status, 409, "star still declines a project override");
  assert.equal((await save({ cwd: project, provider: "zfirst", modelId: "first" })).status, 200);
  assert.deepEqual(await savedSettings(), { ...settings, defaultProvider: "zfirst", defaultModel: "first" });
  assert.equal((await save({ thinkingLevel: "off" })).status, 200);
  assert.equal((await globalRead()).savedDefaultThinkingLevel, "off");
  assert.deepEqual(JSON.parse(await readFile(join(projectPi, "settings.json"), "utf8")), projectSettings);
});

test("a complete scope miss falls back; missing credentials and write failures never pretend to save", async () => {
  await rm(join(agent, "extensions"), { recursive: true });
  await writeFile(modelsFile, json({ providers: { asecond: provider("second"), noauth: provider("locked", "$PI_WEB_FIXTURE_NO_KEY") } }));
  await writeFile(settingsFile, json({ enabledModels: ["gone/*"], defaultProvider: "gone", defaultModel: "gone" }));
  const data = await globalRead();
  assert.deepEqual(data.modelList.map((m) => m.provider), ["asecond"]);
  assert.deepEqual(data.savedDefaultModel, { provider: "gone", modelId: "gone" });
  assert.deepEqual(data.defaultModel, { provider: "asecond", modelId: "second" });
  assert.equal((await save({ provider: "noauth", modelId: "locked" })).status, 404);
  // SettingsManager detects invalid on-disk JSON and refuses to overwrite it.
  await writeFile(settingsFile, "{");
  const failure = await save({ provider: "asecond", modelId: "second" });
  assert.equal(failure.status, 500);
  assert.notEqual((await failure.json()).ok, true);
  assert.ok((await globalRead()).modelError);
  assert.equal(await readFile(settingsFile, "utf8"), "{");
  await writeFile(settingsFile, "{}");
  assert.equal((await save({ provider: "asecond", modelId: "second" })).status, 200);
  assert.equal((await globalRead()).savedDefaultModel.modelId, "second");
});

const globalExtensions = join(agent, "extensions");
const plain = { asecond: provider("second") };
const thinking = { ...provider("deep"), models: [{ id: "deep", name: "Reasoning", reasoning: true }] };
const modelRef = (provider, modelId) => ({ provider, modelId });

async function readStartedSession(cwd) {
  const { POST: newSession } = await jiti.import("../../agent/new/route.ts");
  const { getRpcSession } = await jiti.import("../../../lib/rpc-manager.ts");
  const response = await newSession(new Request("http://localhost/api/agent/new", {
    method: "POST", body: json({ cwd, type: "ensure_session" }),
  }));
  assert.equal(response.status, 200, await response.clone().text());
  const { sessionId } = await response.json();
  const session = getRpcSession(sessionId);
  assert.ok(session);
  try {
    await session.waitUntilReady();
    const { model, thinkingLevel } = await session.send({ type: "get_state" });
    return { model: model ? modelRef(model.provider, model.id) : null, thinkingLevel };
  } finally {
    await session.shutdown();
  }
}

async function withExtension(name, source, run) {
  await mkdir(globalExtensions, { recursive: true });
  const path = join(globalExtensions, name + ".ts");
  await writeFile(path, source);
  try { await run(path); } finally { await rm(path, { force: true }); }
}

test("General uses the live installation model, not another project’s registration of the same provider", async () => {
  await writeFile(settingsFile, json({}));
  await writeFile(modelsFile, json({ providers: plain }));
  const project = join(work, "deferred-neutral");
  const collision = join(work, "deferred-collision");
  const collisionExtensions = join(collision, ".pi", "extensions");
  await mkdir(project);
  await mkdir(collisionExtensions, { recursive: true });
  allowFileRoot(project);
  allowFileRoot(collision);
  const config = { ...thinking, apiKey: "$PI_WEB_DEFERRED_KEY", models: [{ ...thinking.models[0], input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 200 }] };
  process.env.PI_WEB_DEFERRED_KEY = "fixture-only";
  try {
    await withExtension("installation-provider", `export default pi => pi.registerProvider("shared", ${json(config)});`, async () => {
      await writeFile(join(collisionExtensions, "provider.ts"), `export default pi => pi.registerProvider("shared", ${json(provider("project-model"))});`);
      assert.equal((await trust(new Request("http://localhost/api/project-trust", {
        method: "POST", headers: { host: "localhost", origin: "http://localhost", "content-type": "application/json" }, body: json({ cwd: collision }),
      }))).status, 200);
      const listing = await (await GET(new Request(`http://localhost/api/models?cwd=${encodeURIComponent(collision)}`))).json();
      assert.ok(listing.modelList.some((m) => m.provider === "shared" && m.id === "project-model"));
      assert.deepEqual((await globalRead()).modelList.filter((m) => m.provider === "shared").map((m) => m.id), ["deep"]);
      assert.equal((await save(modelRef("shared", "project-model"))).status, 404);
      assert.equal((await save(modelRef("shared", "deep"))).status, 200);
      assert.equal((await save({ thinkingLevel: "high" })).status, 200);
      assert.deepEqual(await readStartedSession(project), { model: modelRef("shared", "deep"), thinkingLevel: "high" });
      delete process.env.PI_WEB_DEFERRED_KEY;
      assert.ok(!(await globalRead()).modelList.some((m) => m.provider === "shared"));
      assert.equal((await save(modelRef("shared", "deep"))).status, 404);
      process.env.PI_WEB_DEFERRED_KEY = "fixture-only";
      assert.equal((await globalRead()).defaultModel.modelId, "deep");

      const saved = await savedSettings();
      await writeFile(settingsFile, json({ ...saved, extensions: ["-extensions/installation-provider.ts"] }));
      assert.ok(!(await globalRead()).modelList.some((m) => m.provider === "shared"));
      await writeFile(settingsFile, json(saved));
      assert.ok((await globalRead()).modelList.some((m) => m.provider === "shared" && m.id === "deep"));
    });
    assert.ok(!(await globalRead()).modelList.some((m) => m.provider === "shared"));
  } finally {
    delete process.env.PI_WEB_DEFERRED_KEY;
  }
});

test("a global thinking PUT revalidates after an overlapping chat star changes the startup model", async () => {
  const project = join(work, "star-race");
  await mkdir(project);
  allowFileRoot(project);
  await writeFile(settingsFile, json({ defaultProvider: "reasoning", defaultModel: "deep", defaultThinkingLevel: "off" }));
  await writeFile(modelsFile, json({ providers: { ...plain, reasoning: thinking } }));
  const entered = { star: Promise.withResolvers(), global: Promise.withResolvers() };
  const release = { star: Promise.withResolvers(), global: Promise.withResolvers() };
  const key = Symbol.for("test:default-race-gates");
  globalThis[key] = { entered, release, starts: 0 };
  await withExtension("race", `export default async () => {
    const gates = globalThis[Symbol.for("test:default-race-gates")];
    // The legacy refresh and chat star still run in this fixture’s host.
    // The isolated read gets its ordering from the host queue, not this gate.
    if (!gates) return;
    const key = ["star", "global"][gates.starts++];
    if (key) { gates.entered[key].resolve(); await gates.release[key].promise; }
  };`, async () => {
    const star = save({ cwd: project, ...modelRef("asecond", "second") }, false);
    let general;
    try {
      await Promise.race([entered.star.promise, pause(2500, "timeout")]).then((result) => assert.notEqual(result, "timeout", "star has entered the real extension factory"));
      general = save({ thinkingLevel: "high" });
      // Against the unlocked route the global SettingsManager is already reading the old
      // model. With a shared queue the request cannot get there until the star commits.
      const first = await Promise.race([entered.global.promise.then(() => "old-context"), pause(600, "queued")]);
      release.star.resolve();
      assert.equal((await star).status, 200);
      assert.equal((await savedSettings()).defaultModel, "second", "star committed before global was unblocked");
      release.global.resolve();
      const response = await general;
      assert.equal(response.status, 400, `global thinking must reject high for the committed plain model (${first}): ${await response.text()}`);
      assert.equal((await savedSettings()).defaultThinkingLevel, "off");
    } finally {
      release.star.resolve(); release.global.resolve();
      await Promise.allSettled([star, general]);
    }
  });
  delete globalThis[key];
});

test("General load, save and readback reuse extension factories without evicting a session cwd", async () => {
  const key = Symbol.for("test:general-extension-rebuilds");
  const counts = { imports: 0, factories: 0 };
  globalThis[key] = counts;
  await writeFile(settingsFile, json({}));
  await writeFile(modelsFile, json({ providers: plain }));
  const cwd = join(work, "factory-count-session");
  await mkdir(cwd);
  await withExtension("count-factories", `const counts = globalThis[Symbol.for("test:general-extension-rebuilds")] ?? { imports: 0, factories: 0 };
  counts.imports++;
  export default function () { counts.factories++; }`, async () => {
    const { startRpcSession } = await jiti.import("../../../lib/rpc-manager.ts");
    const start = async (tag) => {
      const { session } = await startRpcSession(`__new__${tag}`, "", cwd);
      try { await session.waitUntilReady(); } finally { await session.shutdown(); }
    };
    // Prime the one installation build, then switch the SDK's import cache to a project cwd.
    await globalRead();
    await start("factory-probe-1");
    const before = { ...counts };
    await globalRead();
    assert.equal((await save({ thinkingLevel: "off" })).status, 200);
    assert.equal((await globalRead()).savedDefaultThinkingLevel, "off");
    const afterGeneral = { ...counts };
    await start("factory-probe-2");
    const delta = (a, b) => Object.fromEntries(Object.keys(counts).map((field) => [field, a[field] - b[field]]));
    const result = { general: delta(afterGeneral, before), sameCwdSession: delta(counts, afterGeneral) };
    console.log("controlled extension counts", json(result));
    assert.deepEqual(result.general, { imports: 0, factories: 0 }, "General should not rebuild a warmed installation runtime in the Web host");
    assert.equal(result.sameCwdSession.imports, 0, "General should not evict the SDK's project-cwd import cache");
  });
  delete globalThis[key];
});

test("registration diagnostics are not a healthy global fallback or successful write", async () => {
  await writeFile(settingsFile, json({}));
  await writeFile(modelsFile, json({ providers: plain }));
  await withExtension("invalid-registration", `export default pi => pi.registerProvider("invalid", { models: [{ id: "no-transport", name: "Invalid" }] });`, async () => {
    const services = await createAgentSessionServices({ cwd: agent, agentDir: agent });
    assert.equal(services.modelRuntime.getError(), undefined);
    assert.ok(services.diagnostics.some((entry) => entry.type === "error" && /invalid-registration/.test(entry.message)));
    assert.ok((await globalRead()).modelError, "failed registration must be reported as a load failure");
    assert.equal((await save(modelRef("asecond", "second"))).status, 500);
    assert.deepEqual(await savedSettings(), {});
  });
  assert.equal((await globalRead()).modelError, undefined, "repairing the installation makes the failure retryable");
});

test("a user extension initialized in a project cannot lend its model registration to General", async () => {
  const project = join(work, "cwd-sensitive-project");
  const neutral = join(work, "cwd-sensitive-neutral");
  await mkdir(project);
  await mkdir(neutral);
  allowFileRoot(project);
  allowFileRoot(neutral);
  await writeFile(settingsFile, json({ defaultProvider: "asecond", defaultModel: "second" }));
  await writeFile(modelsFile, json({ providers: plain }));
  const key = Symbol.for("test:cwd-sensitive-registration");
  const config = (id) => ({ ...thinking, apiKey: "fixture-private-key-not-for-response", models: [{ ...thinking.models[0], id }] });
  const { POST: newSession } = await jiti.import("../../agent/new/route.ts");
  const { getRpcSession } = await jiti.import("../../../lib/rpc-manager.ts");
  const start = async (cwd) => {
    const result = await newSession(new Request("http://localhost/api/agent/new", {
      method: "POST", body: json({ cwd, type: "ensure_session" }),
    }));
    assert.equal(result.status, 200, await result.clone().text());
    const started = await result.json();
    await getRpcSession(started.sessionId)?.shutdown();
    return started;
  };
  await withExtension("cwd-sensitive", `export default async pi => {
    const key = Symbol.for("test:cwd-sensitive-registration");
    const register = (local) => pi.registerProvider("cwd-sensitive", local ? ${json(config("project-model"))} : ${json(config("installation-model"))});
    pi.on("session_start", (_event, ctx) => register(ctx.cwd.endsWith("cwd-sensitive-project")));
    if (!globalThis[key]) {
      // pi.exec defaults to the SDK extension cwd, not the server cwd.
      const execution = await pi.exec(${json(process.execPath)}, ["-p", "process.cwd()"]);
      if (execution.code !== 0) throw new Error("fixture could not read extension execution cwd");
      globalThis[key] = true;
      register(execution.stdout.trim().endsWith("cwd-sensitive-project"));
    }
  };`, async () => {
    try {
      const projectRead = await (await GET(new Request(`http://localhost/api/models?cwd=${encodeURIComponent(project)}`))).json();
      assert.ok(projectRead.modelList.some((m) => m.provider === "cwd-sensitive" && m.id === "project-model"));
      const candidates = await globalRead(project);
      const write = await save(modelRef("cwd-sensitive", "project-model"));
      const saved = await savedSettings();
      const actual = await start(neutral);
      assert.ok(!json([candidates, actual, await write.clone().text()]).includes("fixture-private-key-not-for-response"));
      assert.deepEqual({
        modelError: candidates.modelError,
        projectCandidate: candidates.modelList.some((m) => m.provider === "cwd-sensitive" && m.id === "project-model"),
        write: write.status,
        saved: modelRef(saved.defaultProvider, saved.defaultModel),
        started: actual.model,
      }, { modelError: undefined, projectCandidate: false, write: 404, saved: modelRef("asecond", "second"), started: modelRef("asecond", "second") });
    } finally { delete globalThis[key]; }
  });
});

for (const kind of ["import", "factory"]) {
  test(`General reports a real extension ${kind} failure and recovers in the same process`, async () => {
    const marker = `fixture-private-${kind}-failure`;
    const folder = join(work, `broken-${kind}`);
    await mkdir(folder);
    const dependency = join(folder, "generated.ts");
    await writeFile(dependency, `export const check = () => { throw new Error(${json(marker)}); };`);
    await writeFile(settingsFile, json({}));
    await writeFile(modelsFile, json({ providers: plain }));
    const check = kind === "import" ? "check(); export default () => {};" : "export default () => check();";
    await withExtension(`broken-${kind}`, `import { check } from ${json(dependency.replaceAll("\\", "/"))}; ${check}`, async (path) => {
      const broken = await globalRead();
      const rejected = await save(modelRef("asecond", "second"));
      const stored = await savedSettings();
      // The shared list follows the SDK catalog, not an extension hot reload.
      await rm(path);
      const repaired = await globalRead();
      const accepted = await save(modelRef("asecond", "second"));
      assert.ok(!json([broken, await rejected.clone().text()]).includes(marker));
      assert.deepEqual({
        failure: Boolean(broken.modelError), rejected: rejected.status, stored,
        recovered: repaired.modelError === undefined, accepted: accepted.status,
      }, { failure: true, rejected: 500, stored: {}, recovered: true, accepted: 200 });
    });
  });
}

test("General and an ordinary new session agree on the effective thinking level when none is saved", async () => {
  const before = json({ defaultProvider: "reasoning", defaultModel: "deep" });
  await writeFile(settingsFile, before);
  await writeFile(modelsFile, json({ providers: { reasoning: thinking } }));
  const project = join(work, "unset-thinking");
  await mkdir(project);
  allowFileRoot(project);
  const started = await readStartedSession(project);
  const defaults = await globalRead();
  assert.deepEqual(started, { model: modelRef("reasoning", "deep"), thinkingLevel: "medium" });
  assert.deepEqual([defaults.defaultModel, defaults.defaultThinkingLevel, defaults.savedDefaultThinkingLevel], [started.model, started.thinkingLevel, null]);
  assert.equal(await readFile(settingsFile, "utf8"), before);
});

test("a new session uses a project model-specific thinking level without a scope pin", async () => {
  await writeFile(settingsFile, json({ defaultProvider: "reasoning", defaultModel: "deep", defaultThinkingLevel: "high" }));
  await writeFile(modelsFile, json({ providers: { reasoning: thinking } }));
  const project = join(work, "model-thinking-precedence");
  await mkdir(join(project, ".pi"), { recursive: true });
  allowFileRoot(project);
  await writeFile(join(project, ".pi", "settings.json"), json({ defaultThinkingLevel: "low", modelThinkingLevels: { "reasoning/deep": "medium" } }));
  assert.equal((await trust(new Request("http://localhost/api/project-trust", {
    method: "POST", headers: { host: "localhost", origin: "http://localhost", "content-type": "application/json" }, body: json({ cwd: project }),
  }))).status, 200);
  const { POST: newSession } = await jiti.import("../../agent/new/route.ts");
  const response = await newSession(new Request("http://localhost/api/agent/new", {
    method: "POST", body: json({ cwd: project, type: "ensure_session" }),
  }));
  assert.equal(response.status, 200, await response.clone().text());
  const started = await response.json();
  const { getRpcSession } = await jiti.import("../../../lib/rpc-manager.ts");
  try {
    assert.deepEqual([started.model, started.thinkingLevel], [modelRef("reasoning", "deep"), "medium"]);
  } finally {
    await getRpcSession(started.sessionId)?.shutdown();
  }
});

test("a model removed from the global list falls back and resumes when restored without rewriting settings", async () => {
  const saved = { defaultProvider: "reasoning", defaultModel: "deep", defaultThinkingLevel: "high" };
  await writeFile(settingsFile, json(saved));
  const project = join(work, "global-model-recovery");
  await mkdir(project);
  allowFileRoot(project);
  for (const available of [true, false, true]) {
    const providers = available ? { ...plain, reasoning: thinking } : plain;
    await writeFile(modelsFile, json({ providers }));
    const expected = { model: available ? modelRef("reasoning", "deep") : modelRef("asecond", "second"), thinkingLevel: available ? "high" : "off" };
    const defaults = await globalRead();
    assert.deepEqual([defaults.defaultModel, defaults.defaultThinkingLevel], [expected.model, expected.thinkingLevel]);
    assert.deepEqual(await readStartedSession(project), expected);
    assert.equal(await readFile(settingsFile, "utf8"), json(saved));
  }
});

test("a queued write attempts validation and commits after the preceding write fails", async () => {
  await writeFile(settingsFile, json({ defaultProvider: "asecond", defaultModel: "second" }));
  await writeFile(modelsFile, json({ providers: { ...plain, reasoning: thinking } }));
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const key = Symbol.for("test:queue-after-failure");
  globalThis[key] = { entered, release };
  await withExtension("queued-after-failure", `export default async () => {
    const gates = globalThis[Symbol.for("test:queue-after-failure")];
    if (!gates) return;
    gates.entered.resolve();
    await gates.release.promise;
  };`, async () => {
    const first = save({ thinkingLevel: "high" });
    let second;
    try {
      await entered.promise;
      const bodyRead = Promise.withResolvers();
      const req = new Request("http://localhost/api/models/default?scope=global", { method: "PUT" });
      req.json = async () => { bodyRead.resolve(); return modelRef("reasoning", "deep"); };
      second = PUT(req);
      await bodyRead.promise;
      // json() has returned and the route continuation can enqueue.
      await new Promise(setImmediate);
      assert.equal((await savedSettings()).defaultModel, "second");
      release.resolve();
      const [rejected, committed] = await Promise.all([first, second]);
      assert.deepEqual([rejected.status, committed.status, await savedSettings()], [400, 200, {
        defaultProvider: "reasoning", defaultModel: "deep",
      }]);
    } finally {
      release.resolve();
      await Promise.allSettled([first, second]);
      delete globalThis[key];
    }
  });
});

test("global reads and writes yield and retry when another settings action is releasing the SDK lock", async () => {
  for (const action of [globalRead, () => save({ thinkingLevel: "off" })]) {
    const release = await lockfile.lock(settingsFile, { realpath: false });
    // As with the built-in-tools route, the lock release needs the event loop.
    // SDK sync retries alone block this timer from running until they give up.
    let released;
    const unlock = () => (released ??= release());
    const timer = setTimeout(unlock, 10);
    try {
      const result = await action();
      assert.equal(result.modelError, undefined);
      if (result instanceof Response) assert.equal(result.status, 200, await result.text());
    } finally {
      clearTimeout(timer);
      await unlock();
    }
  }
  assert.equal((await savedSettings()).defaultThinkingLevel, "off");
});
