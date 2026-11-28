import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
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
