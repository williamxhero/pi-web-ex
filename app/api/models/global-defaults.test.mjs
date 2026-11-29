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

async function withExtension(name, source, run) {
  await mkdir(globalExtensions, { recursive: true });
  const path = join(globalExtensions, name + ".ts");
  await writeFile(path, source);
  try { await run(path); } finally { await rm(path, { force: true }); }
}

test("general uses a deferred global model after a project listing warmed its installation extension", async () => {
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
  await withExtension("deferring", `export default pi => {
    const key = Symbol.for("test:global-deferring");
    const register = () => pi.registerProvider("deferred", ${json(config)});
    if (globalThis[key]) pi.on("session_start", register);
    else { globalThis[key] = true; register(); }
  };`, async (path) => {
    process.env.PI_WEB_DEFERRED_KEY = "fixture-only";
    try {
      const projectListing = await (await GET(new Request(`http://localhost/api/models?cwd=${encodeURIComponent(project)}`))).json();
      assert.ok(projectListing.modelList.some((m) => m.provider === "deferred"), "first factory registration is real and available");
      assert.ok((await globalRead()).modelList.some((m) => m.provider === "deferred" && m.id === "deep"), "global GET must include the available model the session can start on");
      assert.equal((await save(modelRef("deferred", "deep"))).status, 200);
      assert.equal((await save({ thinkingLevel: "high" })).status, 200);
      const readback = await globalRead();
      assert.deepEqual(readback.defaultModel, modelRef("deferred", "deep"));
      assert.equal(readback.defaultThinkingLevel, "high");
      // Warm a *different* registration of the same provider ID after the
      // installation one. The global probe must not use the last project result.
      await writeFile(join(collisionExtensions, "provider.ts"), `export default pi => pi.registerProvider("deferred", ${json({ ...config, models: [{ ...config.models[0], id: "collision" }] })});`);
      assert.equal((await trust(new Request("http://localhost/api/project-trust", {
        method: "POST", headers: { host: "localhost", origin: "http://localhost", "content-type": "application/json" }, body: json({ cwd: collision }),
      }))).status, 200);
      const collisionListing = await (await GET(new Request(`http://localhost/api/models?cwd=${encodeURIComponent(collision)}`))).json();
      assert.ok(collisionListing.modelList.some((m) => m.provider === "deferred" && m.id === "collision"));
      assert.deepEqual((await globalRead()).modelList.filter((m) => m.provider === "deferred").map((m) => m.id), ["deep"]);
      assert.equal((await save(modelRef("deferred", "collision"))).status, 404);

      // The collision was intentionally warmed above; a new session's own
      // extension, not the General probe, supplies the actual chat model.
      const { POST: newSession } = await jiti.import("../../agent/new/route.ts");
      const response = await newSession(new Request("http://localhost/api/agent/new", {
        method: "POST", body: json({ cwd: project, type: "ensure_session" }),
      }));
      assert.equal(response.status, 200);
      const started = await response.json();
      const { getRpcSession } = await jiti.import("../../../lib/rpc-manager.ts");
      try {
        assert.deepEqual([started.model, started.thinkingLevel], [modelRef("deferred", "deep"), "high"]);
      } finally {
        await getRpcSession(started.sessionId)?.shutdown();
      }

      delete process.env.PI_WEB_DEFERRED_KEY;
      assert.ok(!(await globalRead()).modelList.some((m) => m.provider === "deferred"), "stale auth must not make a deferred model selectable");
      assert.equal((await save(modelRef("deferred", "deep"))).status, 404);
      const authFile = join(agent, "auth.json");
      await writeFile(authFile, json({ deferred: { type: "api_key", key: "isolated-stored-key" } }));
      try {
        assert.ok((await globalRead()).modelList.some((m) => m.provider === "deferred"), "the next read uses fresh stored auth");
      } finally { await rm(authFile, { force: true }); }
      assert.ok(!(await globalRead()).modelList.some((m) => m.provider === "deferred"), "removing stored auth takes effect on the next read");
      process.env.PI_WEB_DEFERRED_KEY = "fixture-only";
      assert.ok((await globalRead()).modelList.some((m) => m.provider === "deferred"), "restored credentials apply without restarting");

      const globalSettings = await savedSettings();
      await writeFile(settingsFile, json({ ...globalSettings, extensions: ["-extensions/deferring.ts"] }));
      assert.ok(!(await globalRead()).modelList.some((m) => m.provider === "deferred"), "a disabled extension must not resurrect its provider");
      await writeFile(settingsFile, json(globalSettings));
      assert.ok((await globalRead()).modelList.some((m) => m.provider === "deferred"));
      await writeFile(path, `export default pi => pi.registerProvider("deferred", ${json({ ...config, models: [{ ...config.models[0], id: "replacement" }] })});`);
      const choices = (await globalRead()).modelList.filter((m) => m.provider === "deferred");
      assert.deepEqual(choices.map((m) => m.id), ["replacement"], "a new registration at the same path replaces stale models");
      await rm(path);
      assert.ok(!(await globalRead()).modelList.some((m) => m.provider === "deferred"), "a withdrawn extension must not resurrect its provider");
    } finally { delete process.env.PI_WEB_DEFERRED_KEY; }
  });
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
  await withExtension("count-factories", `const counts = globalThis[Symbol.for("test:general-extension-rebuilds")];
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
    assert.deepEqual(result.general, { imports: 0, factories: 0 }, "General should not rebuild a warmed installation runtime");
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
