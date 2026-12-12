import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const root = await mkdtemp(join(tmpdir(), "pi-web-skills-route-"));
const agentDir = join(root, "agent");
const skillsDir = join(agentDir, "skills");
const home = join(root, "home");
const project = join(root, "project");
await mkdir(home, { recursive: true });
await mkdir(project, { recursive: true });
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const previousHome = process.env.HOME;
process.env.PI_CODING_AGENT_DIR = agentDir;
// The loader also lists ~/.agents/skills; keep the real home out of it.
process.env.HOME = home;

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const { GET, PUT, PATCH, DELETE } = await jiti.import("./route.ts");
const { allowFileRoot } = await jiti.import("../../../lib/allowed-roots.ts");

after(async () => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  await rm(root, { recursive: true, force: true });
});

async function writeSkill(dir, name, frontmatter = "") {
  const filePath = join(dir, name, "SKILL.md");
  await mkdir(join(dir, name), { recursive: true });
  await writeFile(filePath, `---\nname: ${name}\n${frontmatter}description: ${name} skill\n---\n\n# ${name}\n`);
  return filePath;
}

test("suggestion preference persists by loaded file without editing the skill", async () => {
  const { trustProject } = await jiti.import("../../../lib/project-trust.ts");
  for (const project of ["first", "second"]) {
    const cwd = join(root, project);
    await writeSkill(join(cwd, ".agents", "skills"), "same-name");
    allowFileRoot(cwd);
    trustProject(cwd, agentDir);
  }
  const first = join(root, "first");
  const second = join(root, "second");
  const read = async (cwd) => (await (await GET(new Request(`http://localhost/api/skills?cwd=${encodeURIComponent(cwd)}`))).json()).skills.find((skill) => skill.name === "same-name");
  const initial = await read(first);
  assert.equal(initial.showInSuggestions, true);
  const original = await readFile(initial.filePath, "utf8");
  const save = (cwd, filePath, showInSuggestions) => PUT(new Request("http://localhost/api/skills", {
    method: "PUT", headers: { host: "localhost", "content-type": "application/json" },
    body: JSON.stringify({ cwd, filePath, showInSuggestions }),
  }));
  assert.equal((await save(first, initial.filePath, false)).status, 200);
  assert.equal((await read(first)).showInSuggestions, false);
  assert.equal((await read(second)).showInSuggestions, true);
  assert.equal((await save(second, initial.filePath, true)).status, 403);
  assert.equal((await read(first)).showInSuggestions, false);
  const store = join(agentDir, "pi-web-session-state.json");
  const confirmed = await readFile(store, "utf8");
  assert.deepEqual(JSON.parse(confirmed).hiddenSkillSuggestions, [await (await import("node:fs/promises")).realpath(initial.filePath)]);
  const future = { ...JSON.parse(confirmed), future: { keep: true } };
  await writeFile(store, JSON.stringify(future));
  assert.equal((await save(first, initial.filePath, true)).status, 200);
  assert.deepEqual(JSON.parse(await readFile(store, "utf8")).future, future.future);
  assert.equal((await save(first, initial.filePath, false)).status, 200);
  await writeFile(store, JSON.stringify({ ...future, hiddenSkillSuggestions: [42] }));
  assert.equal((await read(first)).showInSuggestions, false);
  assert.equal((await save(first, initial.filePath, true)).status, 500);
  assert.equal((await patchSkills({ cwd: first, filePath: initial.filePath, disableModelInvocation: initial.disableModelInvocation })).status, 200);
  assert.deepEqual(JSON.parse(await readFile(store, "utf8")).hiddenSkillSuggestions, [42]);
  await writeFile(store, "not JSON");
  try {
    assert.equal((await save(first, initial.filePath, true)).status, 500);
    assert.equal(await readFile(store, "utf8"), "not JSON");
    assert.equal((await read(first)).showInSuggestions, false);

    const { POST } = await jiti.import("../sessions/ui-state/route.ts");
    const pinned = await POST(new Request("http://localhost/api/sessions/ui-state", {
      method: "POST", headers: { host: "localhost", "content-type": "application/json" },
      body: JSON.stringify({ action: "set", ids: ["sidebar-session"], pinned: true }),
    }));
    assert.equal(pinned.status, 200);
    assert.equal(typeof (await pinned.json()).state.sessions["sidebar-session"].pinnedAt, "number");
    assert.equal((await read(first)).showInSuggestions, false, "an unrelated pin must not make the skill visible again");
    assert.deepEqual(JSON.parse(await readFile(store, "utf8")).hiddenSkillSuggestions, JSON.parse(confirmed).hiddenSkillSuggestions);
    const backups = (await readdir(agentDir)).filter((name) => name.startsWith("pi-web-session-state.json.corrupt-"));
    assert.equal(backups.length, 1);
    assert.equal(await readFile(join(agentDir, backups[0]), "utf8"), "not JSON");
  } finally {
    await writeFile(store, confirmed);
  }
  assert.equal((await read(first)).showInSuggestions, false);
  assert.equal((await read(first)).disableModelInvocation, initial.disableModelInvocation);
  assert.equal(await readFile(initial.filePath, "utf8"), original);
});

test("GET without cwd lists SDK global skills but not the process project's skills", async () => {
  const { filePath, cwd, projectSkill } = await globalFixtures();
  const localToAgentDir = await writeSkill(join(agentDir, ".pi", "skills"), "fixture-agent-dir-project-only");
  const originalCwd = process.cwd();
  let response;
  try {
    process.chdir(cwd);
    response = await GET(new Request("http://localhost/api/skills"));
  } finally {
    process.chdir(originalCwd);
  }
  assert.equal(response.status, 200);
  const { skills } = await response.json();
  assert.equal(skills.find((skill) => skill.filePath === filePath)?.showInSuggestions, true);
  assert.ok(!skills.some((skill) => skill.filePath === projectSkill || skill.filePath === localToAgentDir));
  const denied = await GET(new Request(`http://localhost/api/skills?cwd=${encodeURIComponent(join(root, "not-allowed"))}`));
  assert.equal(denied.status, 403);
});

test("PUT without cwd changes only global skill suggestions, not project skills or files", async () => {
  const { filePath, cwd, projectSkill } = await globalFixtures();
  const original = await readFile(filePath, "utf8");
  const save = (fields) => PUT(new Request("http://localhost/api/skills", {
    method: "PUT", headers: { host: "localhost", "content-type": "application/json" },
    body: JSON.stringify({ filePath, showInSuggestions: false, ...fields }),
  }));
  assert.equal((await save({})).status, 200);
  const project = await GET(new Request(`http://localhost/api/skills?cwd=${encodeURIComponent(cwd)}`));
  assert.equal(project.status, 200);
  const { skills } = await project.json();
  assert.equal(skills.find((skill) => skill.filePath === filePath)?.showInSuggestions, false);
  assert.equal(skills.find((skill) => skill.filePath === projectSkill)?.showInSuggestions, true);
  assert.equal((await save({ filePath: projectSkill, sessionId: "not-a-session" })).status, 403);
  assert.equal((await save({ filePath: projectSkill, cwd: "" })).status, 403);
  const unlisted = await writeSkill(join(agentDir, "unlisted"), "fixture-not-loaded");
  assert.equal((await save({ filePath: unlisted })).status, 403);
  const wrongCwd = join(root, "not-allowed");
  assert.equal((await save({ cwd: wrongCwd, sessionId: "stale-session" })).status, 200);
  assert.equal((await save({ cwd: wrongCwd, filePath: projectSkill })).status, 403);
  assert.equal((await save({ cwd: wrongCwd, filePath: unlisted })).status, 403);
  const untrustedCwd = join(root, "allowed-but-untrusted");
  const untrustedSkill = await writeSkill(join(untrustedCwd, ".agents", "skills"), "fixture-untrusted");
  allowFileRoot(untrustedCwd);
  assert.equal((await save({ cwd: untrustedCwd, filePath: untrustedSkill })).status, 403);
  const crossOrigin = await PUT(new Request("http://localhost/api/skills", {
    method: "PUT", headers: { host: "localhost", origin: "https://other.example", "content-type": "application/json" },
    body: JSON.stringify({ cwd: wrongCwd, filePath, showInSuggestions: true }),
  }));
  assert.equal(crossOrigin.status, 403);
  assert.equal((await save({ cwd: 42 })).status, 400);
  assert.equal((await save({ showInSuggestions: true })).status, 200);
  assert.equal(await readFile(filePath, "utf8"), original);
});

async function globalFixtures() {
  const cwd = join(root, "global-test-project");
  const projectSkill = await writeSkill(join(cwd, ".agents", "skills"), "fixture-project-only");
  const filePath = await writeSkill(join(agentDir, "configured"), "fixture-global-path");
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({ skills: ["configured"] }));
  allowFileRoot(cwd);
  const { trustProject } = await jiti.import("../../../lib/project-trust.ts");
  trustProject(cwd, agentDir);
  return { filePath, cwd, projectSkill };
}

function patchSkills(body, headers = {}) {
  return PATCH(new Request("http://localhost/api/skills", {
    method: "PATCH",
    headers: { host: "localhost", "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  }));
}

test("PATCH edits only the exact listed file in a linked global install", async (t) => {
  const name = "linked-global-toggle";
  const external = join(root, "linked-global-external");
  const realFile = await writeSkill(external, name);
  const installedDir = join(agentDir, "skills", name);
  const filePath = join(installedDir, "SKILL.md");
  await mkdir(join(agentDir, "skills"), { recursive: true });
  await symlink(join(external, name), installedDir, "junction");
  const original = await readFile(realFile, "utf8");
  const arbitrary = join(installedDir, "notes.md");
  await writeFile(arbitrary, original);
  const unlisted = await writeSkill(external, "unlisted-global-toggle");
  const unlistedBefore = await readFile(unlisted, "utf8");
  const listed = async () => (await (await GET(new Request("http://localhost/api/skills"))).json()).skills.find((skill) => skill.name === name);
  assert.equal((await listed()).filePath, filePath);
  const before = await stat(realFile);
  assert.equal((await patchSkills({ filePath, disableModelInvocation: false })).status, 200);
  assert.equal((await stat(realFile)).mtimeMs, before.mtimeMs);
  assert.equal(await readFile(realFile, "utf8"), original);
  assert.equal((await patchSkills({ filePath, disableModelInvocation: true })).status, 200);
  assert.equal(await readFile(realFile, "utf8"), original.replace("---\n", "---\ndisable-model-invocation: true\n"));
  assert.equal((await listed()).disableModelInvocation, true);
  const hiddenBody = await readFile(realFile, "utf8");
  const put = await PUT(new Request("http://localhost/api/skills", {
    method: "PUT", headers: { host: "localhost", "content-type": "application/json" },
    body: JSON.stringify({ filePath, showInSuggestions: false }),
  }));
  assert.equal(put.status, 200);
  assert.equal(await readFile(realFile, "utf8"), hiddenBody);
  assert.equal((await listed()).showInSuggestions, false);

  const response = await patchSkills({ filePaths: [arbitrary, realFile, unlisted, filePath], disableModelInvocation: false });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).results, [
    { filePath: arbitrary, error: "Access denied" },
    { filePath: realFile, error: "Access denied" },
    { filePath: unlisted, error: "Access denied" },
    { filePath },
  ]);
  assert.equal(await readFile(realFile, "utf8"), original);
  assert.equal(await readFile(arbitrary, "utf8"), original);
  assert.equal(await readFile(unlisted, "utf8"), unlistedBefore);
  const enabledSkill = await listed();
  assert.equal(enabledSkill.disableModelInvocation, false);
  assert.equal(enabledSkill.showInSuggestions, false);

  // Retarget the formerly authorized leaf. SDK inventory alone still lists it.
  const unrelatedDoc = join(external, "unrelated.md");
  await writeFile(unrelatedDoc, original);
  await rm(realFile);
  // A file symlink on Windows can require Developer Mode or elevation. A
  // hard link is also a redirect and exercises that boundary without either.
  const { link } = await import("node:fs/promises");
  await link(unrelatedDoc, realFile);
  assert.equal((await listed()).filePath, filePath);
  assert.equal((await patchSkills({ filePath, disableModelInvocation: true })).status, 403);
  assert.deepEqual((await (await patchSkills({ filePaths: [filePath], disableModelInvocation: true })).json()).results,
    [{ filePath, error: "Access denied" }]);
  assert.equal(await readFile(unrelatedDoc, "utf8"), original);

  await t.test("a file symlink is not a directory install link", async (leafTest) => {
    await rm(realFile);
    try {
      await symlink(unrelatedDoc, realFile, "file");
    } catch (error) {
      if (process.platform !== "win32" || error.code !== "EPERM") throw error;
      leafTest.skip("Windows file symlinks require Developer Mode or elevation; hard link tested above");
      return;
    }
    assert.equal((await listed()).filePath, filePath);
    assert.equal((await patchSkills({ filePath, disableModelInvocation: true })).status, 403);
    assert.equal(await readFile(unrelatedDoc, "utf8"), original);
  });
});

test("PATCH keeps the existing project boundary even when a project lists a linked skill", async () => {
  const cwd = join(root, "linked-project");
  const skillsDir = join(cwd, ".agents", "skills");
  const local = await writeSkill(skillsDir, "local-project-toggle");
  const name = "linked-project-toggle";
  const realFile = await writeSkill(join(root, "linked-project-external"), name);
  const before = await readFile(realFile, "utf8");
  const linked = join(skillsDir, name);
  const filePath = join(linked, "SKILL.md");
  await symlink(dirname(realFile), linked, "junction");
  allowFileRoot(cwd);
  const { trustProject } = await jiti.import("../../../lib/project-trust.ts");
  trustProject(cwd, agentDir);
  const inventory = await (await GET(new Request(`http://localhost/api/skills?cwd=${encodeURIComponent(cwd)}`))).json();
  assert.equal(inventory.skills.find((skill) => skill.name === name)?.filePath, filePath);
  const response = await patchSkills({ cwd, filePaths: [filePath, local], disableModelInvocation: true });
  assert.deepEqual((await response.json()).results, [{ filePath, error: "Access denied" }, { filePath: local }]);
  assert.equal(await readFile(realFile, "utf8"), before);
  assert.match(await readFile(local, "utf8"), /disable-model-invocation: true/);
});

test("PATCH rejects untrusted, non-JSON, and malformed single requests without editing", async () => {
  const filePath = await writeSkill(join(agentDir, "skills"), "patch-validation");
  const before = await readFile(filePath, "utf8");
  const valid = { filePath, disableModelInvocation: true };
  assert.equal((await patchSkills(valid, { origin: "http://localhost:1234" })).status, 403);
  assert.equal((await patchSkills(valid, { "content-type": "text/plain" })).status, 415);
  assert.equal((await PATCH(new Request("http://localhost/api/skills", {
    method: "PATCH", headers: { host: "localhost", "content-type": "application/json" }, body: "{",
  }))).status, 400);
  for (const malformed of [null, [], { filePath }, { ...valid, filePath: 1 },
    { ...valid, filePath: "relative.md" }, { ...valid, filePaths: [filePath] },
    { filePaths: [], disableModelInvocation: true }]) {
    assert.equal((await patchSkills(malformed)).status, 400);
  }
  assert.equal(await readFile(filePath, "utf8"), before);
});

function deleteSkill(body) {
  return DELETE(new Request("http://localhost/api/skills", {
    method: "DELETE",
    headers: { host: "localhost", "content-type": "application/json" },
    body: JSON.stringify(body),
  }));
}

test("a batch hides every listed skill and reports each file on its own", async () => {
  const skillsDir = join(agentDir, "skills");
  const visible = await writeSkill(skillsDir, "visible");
  const hidden = await writeSkill(skillsDir, "hidden", "disable-model-invocation: true\n");
  const outside = await writeSkill(join(root, "outside"), "outside");
  const missing = join(skillsDir, "missing", "SKILL.md");
  const hiddenBefore = await stat(hidden);
  const outsideBefore = await readFile(outside, "utf8");

  const response = await patchSkills({
    filePaths: [visible, hidden, outside, missing, visible],
    disableModelInvocation: true,
  });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    results: [
      { filePath: visible },
      { filePath: hidden },
      { filePath: outside, error: "Access denied" },
      { filePath: missing, error: "file not found" },
    ],
  });
  assert.equal(
    await readFile(visible, "utf8"),
    "---\ndisable-model-invocation: true\nname: visible\ndescription: visible skill\n---\n\n# visible\n",
  );
  // A skill already hidden is not rewritten, and a refused one is untouched.
  assert.equal((await stat(hidden)).mtimeMs, hiddenBefore.mtimeMs);
  assert.equal(await readFile(outside, "utf8"), outsideBefore);
});

test("a batch keeps going past a skill whose frontmatter cannot be edited", async () => {
  const hidden = await writeSkill(skillsDir, "to-show", "disable-model-invocation: true\n");
  const unsupported = join(skillsDir, "unsupported", "SKILL.md");
  await mkdir(join(skillsDir, "unsupported"), { recursive: true });
  // Parsed as frontmatter, but the key sits on a flow-mapping line the surgical
  // editor refuses to rewrite.
  await writeFile(unsupported, "---\n{ name: unsupported, description: flow, disable-model-invocation: true }\n---\nbody\n");

  const response = await patchSkills({ filePaths: [unsupported, hidden], disableModelInvocation: false });
  const { results } = await response.json();

  assert.equal(response.status, 200);
  assert.match(results[0].error, /unsupported frontmatter formatting/);
  assert.deepEqual(results[1], { filePath: hidden });
  assert.doesNotMatch(await readFile(hidden, "utf8"), /disable-model-invocation/);
});

test("a single-skill toggle keeps its original response shape", async () => {
  const skill = await writeSkill(join(agentDir, "skills"), "single");

  const response = await patchSkills({ filePath: skill, disableModelInvocation: true });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { success: true });
  assert.match(await readFile(skill, "utf8"), /disable-model-invocation: true/);

  const refused = await patchSkills({ filePath: join(root, "outside", "outside", "SKILL.md"), disableModelInvocation: true });
  assert.equal(refused.status, 403);
});


test("a malformed batch is rejected before any file is edited", async () => {
  const skill = await writeSkill(join(agentDir, "skills"), "untouched");
  const before = await readFile(skill, "utf8");

  assert.equal((await patchSkills({ filePaths: [skill, 42], disableModelInvocation: true })).status, 400);
  assert.equal((await patchSkills({ filePaths: skill, disableModelInvocation: true })).status, 400);
  assert.equal((await patchSkills({ filePaths: [skill], disableModelInvocation: "yes" })).status, 400);
  assert.equal(await readFile(skill, "utf8"), before);
});

test("a skill linked in from outside every allowed root can be toggled (#2003)", async () => {
  const target = join(root, "app-install", "bundled");
  const targetFile = await writeSkill(join(root, "app-install"), "bundled");
  await symlink(target, join(skillsDir, "bundled"));
  // The path the loader lists, and the panel sends, is the link's.
  const listed = join(skillsDir, "bundled", "SKILL.md");

  const single = await patchSkills({ filePath: listed, disableModelInvocation: true });
  assert.equal(single.status, 200);
  assert.match(await readFile(targetFile, "utf8"), /disable-model-invocation: true/);

  const batch = await patchSkills({ filePaths: [listed], disableModelInvocation: false });
  assert.deepEqual(await batch.json(), { results: [{ filePath: listed }] });
  assert.doesNotMatch(await readFile(targetFile, "utf8"), /disable-model-invocation/);
});

test("a read-only skill file is refused with a reason the panel can show", { skip: process.getuid?.() === 0 }, async () => {
  const skill = await writeSkill(skillsDir, "read-only");
  await chmod(skill, 0o444);
  const before = await readFile(skill, "utf8");
  try {
    const single = await patchSkills({ filePath: skill, disableModelInvocation: true });
    assert.equal(single.status, 409);
    assert.deepEqual(await single.json(), { error: "Skill file is read-only", code: "read_only" });

    const batch = await patchSkills({ filePaths: [skill], disableModelInvocation: true });
    assert.deepEqual(await batch.json(), {
      results: [{ filePath: skill, error: "Skill file is read-only", code: "read_only" }],
    });
    assert.equal(await readFile(skill, "utf8"), before);
  } finally {
    await chmod(skill, 0o644);
  }
});

test("only markdown files are edited, however they are named in the request", async () => {
  // auth.json and settings.json sit inside the agent dir, which the route
  // allows; a frontmatter block at their top would break them.
  const authPath = join(agentDir, "auth.json");
  const auth = JSON.stringify({ provider: { type: "api_key", key: "test" } });
  await mkdir(agentDir, { recursive: true });
  await writeFile(authPath, auth);

  const single = await patchSkills({ filePath: authPath, disableModelInvocation: true });
  assert.equal(single.status, 400);
  const batch = await patchSkills({ filePaths: [authPath], disableModelInvocation: true });
  assert.deepEqual(await batch.json(), { results: [{ filePath: authPath, error: "Not a skill file" }] });
  assert.equal(await readFile(authPath, "utf8"), auth);
});

test("DELETE removes a listed skill and refuses one the cwd does not list", async () => {
  const cwd = join(root, "project");
  await mkdir(cwd, { recursive: true });
  allowFileRoot(cwd);

  const filePath = await writeSkill(join(agentDir, "skills"), "deletable");
  const response = await deleteSkill({ cwd, filePath });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { success: true });
  assert.equal(existsSync(join(agentDir, "skills", "deletable")), false);

  // A path that exists but is not a loaded skill must not be deleted by
  // asking for it directly.
  const outside = await writeSkill(join(root, "outside"), "outside");
  const refused = await deleteSkill({ cwd, filePath: outside });
  assert.equal(refused.status, 404);
  assert.equal(existsSync(outside), true);
});

test("DELETE refuses a skill from a settings path and leaves it in place", async () => {
  const cwd = join(root, "project");
  await mkdir(cwd, { recursive: true });
  allowFileRoot(cwd);

  // A skill at an explicit `skills` path is listed, but only the standard
  // skills folders may be deleted here.
  const external = await writeSkill(join(root, "path-skills"), "external");
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({ skills: [join(root, "path-skills")] }),
  );

  const response = await deleteSkill({ cwd, filePath: external });
  assert.equal(response.status, 403);
  assert.equal(existsSync(external), true);
  await rm(join(agentDir, "settings.json"), { force: true });
});

test("DELETE needs a JSON body and a cwd Pi Web may open", async () => {
  const cwd = join(root, "project");
  await mkdir(cwd, { recursive: true });

  const plain = await DELETE(new Request("http://localhost/api/skills", {
    method: "DELETE",
    headers: { host: "localhost", "content-type": "text/plain" },
    body: JSON.stringify({ cwd, filePath: "x" }),
  }));
  assert.equal(plain.status, 415);

  const missing = await deleteSkill({ filePath: "x" });
  assert.equal(missing.status, 400);

  // A folder that no session or explicit choice allows is off limits even
  // when the body is well formed.
  const denied = await deleteSkill({ cwd: join(root, "not-allowed"), filePath: "x" });
  assert.equal(denied.status, 403);
});
