// Ticket #20 / SPEC #12. Build first with next build --turbopack in this worktree.
// Run headlessly on loopback: node e2e/skill-suggestions.mjs [new-evidence-dir]
import './spec-10-windows-hide.cjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium, expect as playwrightExpect } from 'playwright/test';
import { closeOwnedBrowser, stopOwnedTree, withAcceptanceCleanup } from './owned-process.mjs';

const expect = playwrightExpect.configure({ timeout: 45_000 });
const root = fileURLToPath(new URL('..', import.meta.url));
const work = process.argv[2] ? resolve(process.argv[2]) : await mkdtemp(join(tmpdir(), 'pi-web-spec12-'));
if (process.argv[2]) await mkdir(work); // Don't overwrite an earlier run's evidence.
const agent = join(work, 'agent'), project = join(work, 'overridden'), neutral = join(work, 'neutral');
const projectPi = join(project, '.pi'), home = join(work, 'home');
for (const p of [agent, join(projectPi, 'extensions'), neutral, home]) await mkdir(p, { recursive: true });
const settings = join(agent, 'settings.json'), models = join(agent, 'models.json');
const writeJson = (path, value) => writeFile(path, JSON.stringify(value, null, 2));
const pinnedProject = { defaultProvider: 'alpha', defaultModel: 'deep', defaultThinkingLevel: 'medium', enabledModels: ['project-only/*', 'alpha/deep:low'] };
await writeJson(join(projectPi, 'settings.json'), pinnedProject);
// Keep the configured skill outside the fixture's authorized roots.
const externalDir = await mkdtemp(join(tmpdir(), 'pi-web-external-skill-'));
const externalSkill = join(externalDir, 'SKILL.md');
const outsideSkill = join(work, 'outside', 'SKILL.md');
const externalSource = '---\nname: external-fixture\ndescription: Configured external skill\ndisable-model-invocation: true\n---\nExternal fixture\n';
await writeFile(externalSkill, externalSource);
await writeJson(settings, { enabledModels: ['alpha/*', 'beta/*'], skills: [externalSkill] });
for (const [dir, name, description, marker] of [
  [agent, 'zulu-guide', 'Examples for skill:alpha-beta with orchard', 'GUIDE_MARKER'],
  [projectPi, 'alpha-beta', 'Manage the orchard', 'ALPHA_MARKER'],
  [projectPi, 'alpha-start', 'Prepare the orchard', 'START_MARKER'],
]) {
  const folder = join(dir, 'skills', name);
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'SKILL.md'), `---\nname: ${name}\ndescription: '${description}'\n${name === 'alpha-beta' ? 'disable-model-invocation: true\n' : ''}---\n
${marker}\n`);
}
const discovered = join(work, 'discovered', 'SKILL.md');
await mkdir(join(work, 'discovered'));
await writeFile(discovered, "---\nname: discovered\ndescription: Session extension fixture\n---\nDISCOVERED_MARKER\n");
await writeFile(join(projectPi, 'extensions', 'discover.ts'), `export default pi => pi.on('resources_discover', () => ({ skillPaths: [${JSON.stringify(discovered)}] }));`);
const nextLog = createWriteStream(join(work, 'next.log'));
const events = createWriteStream(join(work, 'proof.log'));
const mark = (message) => { console.log(message); events.write(`${message}\n`); };
let server, browser, base;
const prompts = [];
const modelServer = createServer(async (req, res) => {
  try {
    assert.equal(req.url, '/v1/chat/completions');
    assert.equal(req.headers.authorization, 'Bearer local-fixture-only');
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const { model, messages, reasoning_effort } = JSON.parse(raw);
    const content = messages.findLast((message) => message.role === 'user').content;
    prompts.push({ model, content, reasoning_effort });
    mark(`provider request: ${JSON.stringify(prompts.at(-1))}`);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const [delta, finish_reason] of [[{ role: 'assistant', content: `Fixture reply ${prompts.length}` }, null], [{}, 'stop']]) {
      res.write(`data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    }
    res.end('data: [DONE]\n\n');
  } catch (error) {
    mark(`provider error: ${error.stack}`);
    res.writeHead(500).end();
  }
});
async function portOf(http) {
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const port = http.address().port;
  assert.notEqual(port, 30141);
  return port;
}
function closeHttp(http) {
  return new Promise((done, fail) => { http.close((error) => error ? fail(error) : done()); http.closeAllConnections(); });
}
async function api(path, body) {
  const response = await fetch(`${base}${path}`, {
    signal: AbortSignal.timeout(20000),
    ...(body ? { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify(body) } : {}),
  });
  const data = await response.text();
  assert.ok(response.ok, `${path}: ${response.status} ${data.slice(0, 800)}`);
  return JSON.parse(data);
}

await withAcceptanceCleanup(async () => {
  mark(`evidence=${work} node=${process.version}`);
  const providerPort = await portOf(modelServer);
  const provider = (name, id, reasoning = false, apiKey = 'local-fixture-only') => ({
    name, baseUrl: `http://127.0.0.1:${providerPort}/v1`, api: 'openai-completions', apiKey,
    models: [{ id, name: 'Same model name', reasoning }],
  });
  const providers = { alpha: provider('Alpha local', 'deep', true), beta: provider('Beta local', 'plain'), excluded: provider('Out of scope', 'excluded'), locked: provider('No key', 'locked', true, '$PI_WEB_FIXTURE_NO_KEY') };
  await writeJson(models, { providers });
  await writeFile(join(projectPi, 'extensions', 'models.ts'), `export default pi => pi.registerProvider('project-only', ${JSON.stringify(provider('Project local', 'project-model'))});`);
  const probe = createServer();
  const port = await portOf(probe);
  await closeHttp(probe);
  base = `http://127.0.0.1:${port}`;
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(?:path|pathext|systemroot|windir|comspec|programfiles.*|programdata|localappdata|appdata|temp|tmp|os|systemdrive)$/i.test(name)));
  const hide = join(root, 'e2e', 'spec-10-windows-hide.cjs').replaceAll('\\', '/');
  const nextMode = process.env.PI_WEB_TEST_NEXT_DEV === '1' ? ['dev', '--webpack'] : ['start'];
  const args = [join(root, 'node_modules', 'next', 'dist', 'bin', 'next'), ...nextMode, '-H', '127.0.0.1', '-p', String(port)];
  server = spawn(process.execPath, args, {
    cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...env, USERPROFILE: home, HOME: home, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: '1', PI_WEB_PASSWORD: '', NEXT_TELEMETRY_DISABLED: '1', GH_PROMPT_DISABLED: '1', NODE_OPTIONS: `--require "${hide}"` },
  });
  server.stdout.pipe(nextLog, { end: false });
  server.stderr.pipe(nextLog, { end: false });
  mark(`server=${server.pid} ${JSON.stringify(args)} provider=${providerPort}`);
  let lastReadyError;
  const readyBy = Date.now() + 70_000;
  while (true) {
    assert.equal(server.exitCode, null, 'Next exited before readiness; see next.log');
    try {
      assert.deepEqual((await api('/api/sessions')).sessions, []);
      break;
    } catch (error) { lastReadyError = error; }
    if (Date.now() >= readyBy) throw new Error('Next readiness timed out; see next.log', { cause: lastReadyError });
    await delay(350);
  }
  for (const cwd of [project, neutral]) await api('/api/cwd/validate', { cwd });
  assert.equal((await api('/api/project-trust', { cwd: project })).trusted, true);


  browser = await chromium.launch({ headless: true, executablePath: process.env.PI_WEB_TEST_CHROMIUM || undefined, args: ['--disable-background-networking'] });
  const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1440, height: 1000 }, serviceWorkers: 'block' });
  // The UI is real; never send requests to third-party origins in this proof.
  await context.route((url) => url.origin !== base, (route) => route.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  const openSettings = async (tab) => {
    const trigger = tab.getByRole('button', { name: 'Settings', exact: true });
    const dialog = tab.getByRole('dialog', { name: 'Settings' });
    // Next dev can paint the server-rendered toolbar before click handlers attach.
    await expect(async () => {
      if (!await dialog.isVisible()) await trigger.click({ timeout: 2500 });
      await expect(dialog).toBeVisible({ timeout: 1200 });
    }).toPass({ timeout: 20_000 });
    await dialog.getByRole('button', { name: 'Skills', exact: true }).click();
    return dialog;
  };
  const closeSettings = (tab) => tab.getByRole('dialog', { name: 'Settings' }).getByRole('button', { name: 'Close', exact: true }).click();

  await page.goto(base, { waitUntil: 'domcontentloaded', timeout: 90_000 });
  const globalDialog = await openSettings(page);
  await globalDialog.getByRole('button', { name: 'zulu-guide', exact: true }).click();
  await expect(globalDialog.getByRole('button', { name: 'alpha-beta', exact: true })).toHaveCount(0);
  await expect(globalDialog.getByRole('button', { name: 'Delete skill', exact: true })).toHaveCount(0);
  const globalToggle = globalDialog.getByRole('switch', { name: 'Hide from slash suggestions' });
  await expect(globalToggle).toHaveAttribute('aria-checked', 'false');
  await expect(globalDialog.getByText('Hide from slash suggestions', { exact: true })).toBeVisible();
  const globalSave = page.waitForRequest((req) => req.method() === 'PUT' && req.url() === `${base}/api/skills`);
  await globalToggle.click();
  assert.deepEqual((await globalSave).postDataJSON(), {
    filePath: join(agent, 'skills', 'zulu-guide', 'SKILL.md'), showInSuggestions: false,
  });
  await expect(globalToggle).toHaveAttribute('aria-checked', 'true');
  await closeSettings(page);
  await openSettings(page);
  await globalDialog.getByRole('button', { name: 'zulu-guide', exact: true }).click();
  await expect(globalToggle).toHaveAttribute('aria-checked', 'true');
  await globalToggle.click();
  await expect(globalToggle).toHaveAttribute('aria-checked', 'false');
  await closeSettings(page);
  mark('global skill suggestions saved and reloaded without a session');

  await page.goto(`${base}/?cwd=${encodeURIComponent(project)}`, { waitUntil: 'domcontentloaded', timeout: 90_000 });
  const draftDialog = await openSettings(page);
  await expect(draftDialog.getByRole('button', { name: 'zulu-guide', exact: true })).toBeVisible();
  await expect(draftDialog.getByRole('button', { name: 'alpha-beta', exact: true })).toHaveCount(0);
  await draftDialog.getByRole('button', { name: 'zulu-guide', exact: true }).click();
  for (const [checked, visible] of [['true', false], ['false', true]]) {
    const saved = page.waitForResponse((res) => res.request().method() === 'PUT' && res.url() === `${base}/api/skills`);
    await globalToggle.click();
    const response = await saved;
    assert.equal(response.status(), 200);
    const body = response.request().postDataJSON();
    assert.equal(body.cwd, undefined);
    assert.equal(body.showInSuggestions, visible);
    await expect(globalToggle).toHaveAttribute('aria-checked', checked);
  }
  mark('global suggestion saves ignore the draft folder');
  await closeSettings(page);
  const composer = page.locator('textarea.chat-input-textarea');
  await composer.fill('start fixture session');
  const created = page.waitForResponse((res) => res.request().method() === 'POST' && res.url() === `${base}/api/agent/new`, { timeout: 60_000 });
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  const createdResponse = await created;
  assert.equal(createdResponse.status(), 200, await createdResponse.text());
  await expect(page.getByText('Fixture reply 1', { exact: true })).toBeVisible();
  const discoveredSuggestion = page.getByRole('button', { name: /^\/skill:discovered / });
  const visibleSkillSuggestion = page.getByRole('button', { name: /^\/skill:alpha-start / });
  const openSkillSuggestions = async () => {
    await composer.fill('/skill:');
    await expect(visibleSkillSuggestion).toBeVisible();
  };
  const expectDiscoveredHidden = async () => {
    await openSkillSuggestions();
    await expect(discoveredSuggestion).toHaveCount(0);
    await composer.clear();
  };
  await openSkillSuggestions();
  await expect(discoveredSuggestion).toBeVisible();
  await composer.clear();
  let dialog = await openSettings(page);
  const row = (name) => dialog.getByRole('button', { name, exact: true });
  /** Clicks a switch, requiring the model-visibility save it makes to succeed. */
  const promptSave = async (locator) => {
    const response = page.waitForResponse((res) => res.request().method() === 'PATCH' && res.url() === `${base}/api/skills`);
    await locator.click();
    const answered = await response;
    assert.equal(answered.status(), 200, await answered.text());
    return answered.request().postDataJSON();
  };
  const staleInstructions = (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.get('filePath') !== externalSkill) return route.fallback();
    url.searchParams.set('cwd', join(work, 'missing-cwd'));
    return route.continue({ url: url.href });
  };
  await page.route('**/api/skills/content?*', staleInstructions);
  await row('external-fixture').click();
  await expect(dialog.getByRole('alert').filter({ hasText: 'Could not load skill instructions: Access denied' })).toBeVisible();
  await page.unroute('**/api/skills/content?*', staleInstructions);
  const externalHide = dialog.getByRole('switch', { name: 'Hide from slash suggestions' });
  const modelVisibility = dialog.getByRole('switch', { name: 'Let AI discover', exact: true });
  await expect(modelVisibility).toHaveAttribute('aria-checked', 'false');
  await expect(externalHide).toHaveAttribute('aria-checked', 'false');
  // Simulate a stale/unauthorized cwd on the actual selected session's save.
  const staleCwd = async (route) => {
    if (route.request().method() !== 'PUT') return route.fallback();
    const body = route.request().postDataJSON();
    assert.equal(body.cwd, project);
    assert.ok(body.sessionId);
    return route.continue({ postData: JSON.stringify({ ...body, cwd: join(work, 'missing-cwd') }) });
  };
  await page.route('**/api/skills', staleCwd);
  const suggestionSave = page.waitForResponse((res) => res.request().method() === 'PUT' && res.url() === `${base}/api/skills`);
  await externalHide.click();
  assert.equal((await suggestionSave).status(), 200);
  await page.unroute('**/api/skills', staleCwd);
  await expect(externalHide).toHaveAttribute('aria-checked', 'true');
  await expect(modelVisibility).toHaveAttribute('aria-checked', 'false');
  assert.equal(await readFile(externalSkill, 'utf8'), externalSource);
  mark('selected session saved an explicit-path global skill preference with a stale cwd; model flag unchanged');
  const detailStatus = dialog.locator('.skill-detail-status-row');
  // A registered explicit SKILL.md is an exactly allowed leaf, so its model flag now saves for real.
  assert.deepEqual(await promptSave(modelVisibility), { filePath: externalSkill, disableModelInvocation: false });
  await expect(modelVisibility).toHaveAttribute('aria-checked', 'true');
  const savedModelFlag = await readFile(externalSkill, 'utf8');
  assert.doesNotMatch(savedModelFlag, /disable-model-invocation/);
  assert.match(savedModelFlag, /description: Configured external skill/);
  await expect(detailStatus).toHaveCount(0);
  mark('prompt visibility saved the registered explicit skill and left its other frontmatter alone');
  // A path outside every authorized root is still refused, and the error stays on that skill.
  const refusedPatch = async (route) => {
    if (route.request().method() !== 'PATCH') return route.fallback();
    const body = route.request().postDataJSON();
    return route.continue({ postData: JSON.stringify({ ...body, filePath: outsideSkill }) });
  };
  await mkdir(join(work, 'outside'), { recursive: true });
  await writeFile(outsideSkill, '---\nname: outside\n---\nOUTSIDE_MARKER\n');
  await page.route('**/api/skills', refusedPatch);
  const refusal = page.waitForResponse((res) => res.request().method() === 'PATCH' && res.url() === `${base}/api/skills`);
  await modelVisibility.click();
  const refused = await refusal;
  assert.equal(refused.status(), 403);
  assert.deepEqual(await refused.json(), { error: 'Access denied' });
  await page.unroute('**/api/skills', refusedPatch);
  await expect(detailStatus).toContainText('Could not save model visibility: Access denied');
  await expect(modelVisibility).toHaveAttribute('aria-checked', 'true');
  assert.match(await readFile(externalSkill, 'utf8'), /^description: Configured external skill$/m);
  await row('alpha-beta').click();
  await expect(dialog.getByRole('switch', { name: 'Let AI discover', exact: true })).toHaveAttribute('aria-checked', 'false');
  await expect(detailStatus).toHaveCount(0);
  mark('prompt visibility refusal stays on the skill that produced it');
  // Restore the fixture's flag for the rest of the proof.
  await row('external-fixture').click();
  assert.deepEqual(await promptSave(modelVisibility), { filePath: externalSkill, disableModelInvocation: true });
  await expect(modelVisibility).toHaveAttribute('aria-checked', 'false');
  assert.match(await readFile(externalSkill, 'utf8'), /disable-model-invocation: true/);
  mark('prompt visibility restored the registered explicit skill');
  await row('alpha-beta').click();
  const toggle = () => dialog.getByRole('switch', { name: 'Hide from slash suggestions' });
  await expect(toggle()).toHaveAttribute('aria-checked', 'false');
  await toggle().click();
  await expect(toggle()).toHaveAttribute('aria-checked', 'true');
  await page.route('**/api/skills', (route) => route.request().method() === 'PUT'
    ? route.fulfill({ status: 500, json: { error: 'fixture write failure' } }) : route.fallback());
  await toggle().click();
  await expect(dialog.getByRole('alert').filter({ hasText: 'Could not save slash suggestion preference: fixture write failure' })).toBeVisible();
  await expect(toggle()).toHaveAttribute('aria-checked', 'true');
  await page.unroute('**/api/skills');
  const filter = dialog.getByRole('searchbox', { name: 'Filter skills' });
  for (const query of ['alpha-beta', '/alpha-beta', 'skill:alpha-beta', '/skill:alpha-beta', 'ab']) {
    await filter.fill(query);
    await expect(row('alpha-beta')).toBeVisible();
  }
  const groupedRows = () => dialog.locator('.config-sidebar-group').evaluateAll((groups) => groups.map((group) => ({
    label: group.querySelector('.config-sidebar-group-label-text').textContent.trim(),
    rows: [...group.querySelectorAll('button.config-sidebar-item')].map((button) => button.textContent.trim()),
  })).filter((group) => group.rows.length));
  await filter.clear();
  const originalGroups = await groupedRows();
  const orchard = new Set(['alpha-beta', 'alpha-start', 'zulu-guide']);
  const expectedGroups = originalGroups.map(({ label, rows }) => ({ label, rows: rows.filter((name) => orchard.has(name)) })).filter(({ rows }) => rows.length);
  assert.equal(expectedGroups.flatMap(({ rows }) => rows).length, 3);
  assert.ok(expectedGroups.length > 1, 'fixture spans project and global groups');
  await filter.fill('orchard');
  await expect.poll(groupedRows).toEqual(expectedGroups);
  await expect(row('alpha-beta')).toBeVisible();
  await expect(row('zulu-guide')).toBeVisible();
  await filter.fill('nonexistent-fixture-query');
  await expect(dialog.getByText('No matching skills')).toBeVisible();
  await expect(dialog.getByText('ALPHA_MARKER', { exact: true })).toBeVisible();
  let deletePath;
  await page.route('**/api/skills', (route) => {
    if (route.request().method() !== 'DELETE') return route.fallback();
    deletePath = route.request().postDataJSON().filePath;
    return route.fulfill({ status: 409, json: { error: 'intercepted without deletion' } });
  });
  await dialog.getByRole('button', { name: 'Delete skill', exact: true }).click();
  await expect.poll(() => deletePath).toBe(join(projectPi, 'skills', 'alpha-beta', 'SKILL.md'));
  await page.unroute('**/api/skills');
  await filter.clear();
  await expect.poll(groupedRows).toEqual(originalGroups);
  await filter.fill('Session extension fixture');
  await row('discovered').click();
  await expect(toggle()).toHaveAttribute('aria-checked', 'false');
  await toggle().click();
  await expect(toggle()).toHaveAttribute('aria-checked', 'true');
  await filter.clear();
  await expect(row('alpha-start')).toBeVisible();
  await expect(row('zulu-guide')).toBeVisible();
  await closeSettings(page);
  await expectDiscoveredHidden();
  mark('session-discovered skill disappeared from chat suggestions after hiding');
  for (const [index, [prefix, suffix]] of [['', ''], ['', ' fixture arguments'], ['  ', ''], ['  ', ' fixture arguments']].entries()) {
    const command = prefix + '/skill:alpha-beta';
    await composer.fill(command);
    const fallback = page.getByRole('button', { name: /^\/skill:zulu-guide / });
    await expect(fallback).toBeVisible();
    await expect(page.getByText(/Slash commands · 1 match/)).toBeVisible();
    if (suffix) {
      await composer.fill(command + suffix);
      await composer.press('Home');
      for (let i = 0; i < command.length; i++) await composer.press('ArrowRight');
      await expect(fallback).toBeVisible();
    }
    const sent = page.waitForRequest((request) => request.method() === 'POST' && request.url().startsWith(`${base}/api/agent/`) && request.postDataJSON()?.type === 'prompt');
    await composer.press('Enter');
    assert.equal((await sent).postDataJSON().message, (command + suffix).trim());
    await expect(page.getByText(`Fixture reply ${index + 2}`, { exact: true })).toBeVisible();
    const user = JSON.stringify(prompts.at(-1).content);
    assert.match(user, /ALPHA_MARKER/);
    assert.doesNotMatch(user, /GUIDE_MARKER/);
    if (suffix) assert.ok(user.includes(suffix.trim()));
  }
  await page.reload();
  await expectDiscoveredHidden();
  dialog = await openSettings(page);
  await row('discovered').click();
  await expect(toggle()).toHaveAttribute('aria-checked', 'true');
  mark('session-discovered skill stayed hidden in chat and Settings after reload');
  await row('alpha-beta').click();
  await expect(toggle()).toHaveAttribute('aria-checked', 'true');
  await page.screenshot({ path: join(work, 'skill-suggestions.png') });
  mark('PASS skill suggestions browser acceptance');
}, async () => {
  try { if (browser) await closeOwnedBrowser(browser); }
  finally {
    if (server) await stopOwnedTree(server, nextLog);
    await closeHttp(modelServer);
    await rm(externalDir, { recursive: true, force: true });
    nextLog.end();
    events.end();
  }
});
