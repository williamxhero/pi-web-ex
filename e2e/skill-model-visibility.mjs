// Skills panel model/slash switches, produced by the UI ticket for the
// "invisible switches" report. Run headlessly on loopback with a production
// build: node e2e/skill-model-visibility.mjs [new-evidence-dir]
import './spec-10-windows-hide.cjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium, expect as playwrightExpect } from 'playwright/test';
import { closeOwnedBrowser, stopOwnedTree, withAcceptanceCleanup } from './owned-process.mjs';

const expect = playwrightExpect.configure({ timeout: 45_000 });

const root = fileURLToPath(new URL('..', import.meta.url));
// PI_WEB_TEST_APP_DIR serves an already-built copy of these sources, so the
// proof needs no rebuild in a checkout that is also being used for development.
const appDir = process.env.PI_WEB_TEST_APP_DIR ? resolve(process.env.PI_WEB_TEST_APP_DIR) : root;
const work = process.argv[2] ? resolve(process.argv[2]) : await mkdtemp(join(tmpdir(), 'pi-web-skill-model-'));
if (process.argv[2]) await mkdir(work); // Don't overwrite an earlier run's evidence.
const agent = join(work, 'agent'), home = join(work, 'home'), project = join(work, 'project');
// The reported live layout: a global skill folder outside every authorized root,
// linked into the agent's skills dir. `.agents/skills` is pre-authorized, so the
// link target uses a tool's own skills folder instead.
const linkedRealDir = join(home, '.cc-switch', 'skills', 'linked-global');
const linkedSkill = join(linkedRealDir, 'SKILL.md');
const plainSkill = join(agent, 'skills', 'plain-global', 'SKILL.md');
const linkedLink = join(agent, 'skills', 'linked-global');
for (const p of [agent, home, project, linkedRealDir, join(agent, 'skills'), join(agent, 'skills', 'plain-global')]) {
  await mkdir(p, { recursive: true });
}
const writeJson = (path, value) => writeFile(path, JSON.stringify(value, null, 2));
const skillFile = (name, marker) =>
  `---\nname: ${name}\ndescription: Fixture ${name}\ndisable-model-invocation: true\n---\n${marker}\n`;
await writeFile(linkedSkill, skillFile('linked-global', 'LINKED_MARKER'));
await writeFile(plainSkill, skillFile('plain-global', 'PLAIN_MARKER'));
// The reported live layout: a global skill folder linked into the agent's skills dir.
await symlink(linkedRealDir, linkedLink, 'junction');
await writeJson(join(agent, 'settings.json'), { enabledModels: ['alpha/*'] });

const nextLog = createWriteStream(join(work, 'next.log'));
const events = createWriteStream(join(work, 'proof.log'));
const mark = (message) => { console.log(message); events.write(`${message}\n`); };
let server, browser, base;
const prompts = [];
// A loopback-only provider, so an exact manual invocation can be observed without credentials.
const modelServer = createServer(async (req, res) => {
  try {
    assert.equal(req.url, '/v1/chat/completions');
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const { model, messages } = JSON.parse(raw);
    const content = messages.findLast((message) => message.role === 'user').content;
    prompts.push({ model, content });
    mark(`provider request: ${JSON.stringify(prompts.at(-1))}`);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const reply = { role: 'assistant', content: `Fixture reply ${prompts.length}` };
    res.write(`data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', model, choices: [{ index: 0, delta: reply, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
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
  return new Promise((done) => { http.close(() => done()); http.closeAllConnections(); });
}

await withAcceptanceCleanup(async () => {
  mark(`evidence=${work} node=${process.version}`);
  const providerPort = await portOf(modelServer);
  await writeJson(join(agent, 'models.json'), { providers: { alpha: {
    name: 'Alpha local', baseUrl: `http://127.0.0.1:${providerPort}/v1`, api: 'openai-completions', apiKey: 'local-fixture-only',
    models: [{ id: 'deep', name: 'Deep local' }],
  } } });
  const probe = createServer();
  const port = await portOf(probe);
  await closeHttp(probe);
  base = `http://127.0.0.1:${port}`;
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(?:path|pathext|systemroot|windir|comspec|programfiles.*|programdata|localappdata|appdata|temp|tmp|os|systemdrive)$/i.test(name)));
  const hide = join(root, 'e2e', 'spec-10-windows-hide.cjs').replaceAll('\\', '/');
  const args = [join(appDir, 'node_modules', 'next', 'dist', 'bin', 'next'), 'start', '-H', '127.0.0.1', '-p', String(port)];
  server = spawn(process.execPath, args, {
    cwd: appDir, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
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
      assert.deepEqual((await (await fetch(`${base}/api/sessions`)).json()).sessions, []);
      break;
    } catch (error) { lastReadyError = error; }
    if (Date.now() >= readyBy) throw new Error('Next readiness timed out; see next.log', { cause: lastReadyError });
    await delay(350);
  }
  // The panel's own listing, so the assertions below describe what is stored.
  const listed = (await (await fetch(`${base}/api/skills`)).json()).skills;
  assert.deepEqual(listed.map((skill) => skill.name).sort(), ['linked-global', 'plain-global']);
  const linkedFile = listed.find((skill) => skill.name === 'linked-global').filePath;
  assert.equal(linkedFile, join(linkedLink, 'SKILL.md'), 'the linked folder is listed through its agent-dir path');
  mark(`global inventory without a cwd: ${JSON.stringify(listed.map((skill) => [skill.name, skill.filePath, skill.disableModelInvocation]))}`);

  browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PI_WEB_TEST_CHROMIUM || undefined,
    args: ['--disable-background-networking'],
  });
  // The report came from a phone-width, Chinese UI: both are part of the proof.
  const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  await context.route((url) => url.origin !== base, (route) => route.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(45_000);
  const calls = [];
  /** Clicks a switch, capturing the request it makes and the method that reached the route. */
  const clickSaving = async (locator, method) => {
    const response = page.waitForResponse((res) => res.request().method() === method && res.url() === `${base}/api/skills`);
    await locator.click();
    const answered = await response;
    const call = { method, body: answered.request().postDataJSON(), status: answered.status() };
    calls.push(call);
    assert.equal(call.status, 200, await answered.text());
    return call.body;
  };
  const openSettings = async () => {
    const dialog = page.getByRole('dialog', { name: '设置' });
    const showSidebar = page.getByRole('button', { name: '显示侧边栏', exact: true });
    await expect(async () => {
      if (!await dialog.isVisible()) {
        // A phone keeps the sidebar, and its Settings button, in a drawer.
        if (await showSidebar.isVisible().catch(() => false)) await showSidebar.click({ timeout: 2000 });
        await page.getByRole('button', { name: '设置', exact: true }).click({ timeout: 2500 });
      }
      await expect(dialog).toBeVisible({ timeout: 1200 });
    }).toPass({ timeout: 20_000 });
    // A phone opens Settings on its list of sections; a wider dialog shows the section tabs.
    const homeSection = dialog.locator('.settings-phone-home').getByRole('button', { name: '技能', exact: true });
    if (await homeSection.count()) await homeSection.click();
    else await dialog.locator('.settings-section-tabs').getByRole('button', { name: '技能', exact: true }).click();
    return dialog;
  };
  const closeSettings = () => page.getByRole('dialog', { name: '设置' }).getByRole('button', { name: '关闭', exact: true }).click();
  /** A phone shows the panel's list and detail one at a time. */
  const backToList = () => page.getByRole('dialog', { name: '设置' }).getByRole('button', { name: '返回技能', exact: true }).click();
  const globalFiles = (body) => [...body.filePaths].sort();

  await page.goto(base, { waitUntil: 'domcontentloaded', timeout: 90_000 });
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');
  let dialog = await openSettings();
  const row = (name) => dialog.getByRole('button', { name, exact: true });
  const group = () => dialog.locator('.config-sidebar-group').filter({ hasText: '全局' });
  const groupSwitch = () => group().getByRole('switch');
  const groupCount = () => group().locator('.config-sidebar-group-count');
  const modelSwitch = () => dialog.getByRole('switch', { name: 'AI 主动发现', exact: true });
  const slashSwitch = () => dialog.getByRole('switch', { name: '斜杠建议中隐藏', exact: true });

  // No session, no cwd: the group control must still say it changes the model prompt.
  await expect(group().locator('.config-sidebar-group-model')).toHaveText('模型');
  await expect(groupCount()).toHaveText('0/2');
  await expect(groupSwitch()).toHaveAttribute('aria-checked', 'false');
  await expect(groupSwitch()).toHaveAttribute('aria-label', '在模型提示词中显示「全局」中的所有技能');
  await expect(groupSwitch()).not.toBeDisabled();
  await row('linked-global').click();
  const strip = dialog.locator('.skill-toggle-strip');
  const labels = strip.locator('.skill-toggle-label');
  await expect(labels).toHaveText(['AI 主动发现', '斜杠建议中隐藏']);
  const positions = await strip.locator('.skill-toggle-control').evaluateAll(controls => controls.map(control => {
    const label = control.querySelector('.skill-toggle-label').getBoundingClientRect();
    const toggle = control.querySelector('[role="switch"]').getBoundingClientRect();
    return { y: toggle.top, x: label.left, gap: toggle.left - label.right };
  }));
  assert.ok(Math.abs(positions[0].y - positions[1].y) <= 1, 'both controls fit on one line at phone width');
  assert.ok(positions[0].x < positions[1].x && positions.every(({ gap }) => gap >= 0 && gap <= 8), 'each label is close to its own switch');
  await expect(modelSwitch()).toHaveAttribute('aria-checked', 'false');
  await expect(slashSwitch()).toHaveAttribute('aria-checked', 'false');
  await page.screenshot({ path: join(work, 'skill-model-visibility-phone.png') });
  mark('phone-width zh-CN panel without a session: two adjacent switch pairs');

  // Model on: a real PATCH that persists, independently of the slash preference.
  assert.deepEqual(await clickSaving(modelSwitch(), 'PATCH'), { filePath: linkedFile, disableModelInvocation: false });
  await expect(modelSwitch()).toHaveAttribute('aria-checked', 'true');
  await expect(slashSwitch()).toHaveAttribute('aria-checked', 'false');
  assert.doesNotMatch(await readFile(linkedSkill, 'utf8'), /disable-model-invocation/);
  assert.match(await readFile(plainSkill, 'utf8'), /disable-model-invocation: true/);
  mark(`model switch PATCH ${JSON.stringify(calls.at(-1))}; linked file updated, the other skill untouched`);

  // Slash on: a real PUT of this skill's own preference, with no PATCH alongside it.
  assert.deepEqual(await clickSaving(slashSwitch(), 'PUT'), { filePath: linkedFile, showInSuggestions: false });
  await expect(slashSwitch()).toHaveAttribute('aria-checked', 'true');
  await expect(modelSwitch()).toHaveAttribute('aria-checked', 'true');
  assert.deepEqual(calls.map((call) => call.method), ['PATCH', 'PUT']);
  mark(`slash switch PUT ${JSON.stringify(calls.at(-1))}; the model flag stayed on`);

  // Independent round trip: each switch returns to what its own file holds.
  assert.deepEqual(await clickSaving(slashSwitch(), 'PUT'), { filePath: linkedFile, showInSuggestions: true });
  await expect(slashSwitch()).toHaveAttribute('aria-checked', 'false');
  assert.deepEqual(await clickSaving(modelSwitch(), 'PATCH'), { filePath: linkedFile, disableModelInvocation: true });
  await expect(modelSwitch()).toHaveAttribute('aria-checked', 'false');
  assert.match(await readFile(linkedSkill, 'utf8'), /disable-model-invocation: true/);
  await backToList();
  await expect(groupCount()).toHaveText('0/2');
  mark('both switches round-tripped: the second click of each restored its own flag');

  // The group control, without a cwd, over the whole confirmed global inventory.
  const shown = await clickSaving(groupSwitch(), 'PATCH');
  assert.deepEqual(globalFiles(shown), [linkedFile, plainSkill].sort());
  assert.equal(shown.disableModelInvocation, false);
  await expect(groupCount()).toHaveText('2/2');
  await expect(groupSwitch()).toHaveAttribute('aria-checked', 'true');
  assert.doesNotMatch(await readFile(plainSkill, 'utf8'), /disable-model-invocation/);
  mark(`group switch PATCH ${JSON.stringify(calls.at(-1))}; the heading counts the linked and plain global skills`);

  // Hide them again, so the manual-invocation proof below runs on a hidden skill.
  const hidden = await clickSaving(groupSwitch(), 'PATCH');
  assert.deepEqual(globalFiles(hidden), [linkedFile, plainSkill].sort());
  assert.equal(hidden.disableModelInvocation, true);
  await expect(groupCount()).toHaveText('0/2');
  await row('linked-global').click();
  await expect(modelSwitch()).toHaveAttribute('aria-checked', 'false');
  await expect(dialog.locator('.skill-detail-status-row')).toHaveCount(0);
  await closeSettings();

  // Reload at phone width: the panel reads the stored flags back without a session.
  await page.reload({ waitUntil: 'domcontentloaded' });
  dialog = await openSettings();
  await expect(group().locator('.config-sidebar-group-model')).toHaveText('模型');
  await expect(groupCount()).toHaveText('0/2');
  await row('linked-global').click();
  await expect(modelSwitch()).toHaveAttribute('aria-checked', 'false');
  await expect(slashSwitch()).toHaveAttribute('aria-checked', 'false');
  await page.screenshot({ path: join(work, 'skill-model-visibility-after-reload.png') });
  mark('the phone panel read both stored flags back after a reload with no session');

  // Hidden from the model prompt, the exact command still invokes the skill. A
  // session-less page has no composer at any width, so this step picks a folder
  // first; the panel proof above stays phone-width and session-less.
  await page.setViewportSize({ width: 1280, height: 900 });
  const validated = await fetch(`${base}/api/cwd/validate`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify({ cwd: project }),
  });
  assert.equal(validated.status, 200, await validated.text());
  await page.goto(`${base}/?cwd=${encodeURIComponent(project)}`, { waitUntil: 'domcontentloaded', timeout: 90_000 });
  const composer = page.locator('textarea.chat-input-textarea');
  await expect(composer).toBeVisible();
  const created = page.waitForResponse((res) => res.request().method() === 'POST' && res.url() === `${base}/api/agent/new`);
  await composer.fill('start fixture session');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  assert.equal((await created).status(), 200);
  await expect(page.getByText('Fixture reply 1', { exact: true })).toBeVisible();
  mark('a fixture session started over the loopback provider');
  await composer.fill('/skill:link');
  await expect(page.getByRole('button', { name: /^\/skill:linked-global(?![-\w])/ })).toBeVisible();
  mark('a skill hidden from the model prompt still offers its exact slash suggestion');
  await composer.fill('/skill:linked-global');
  const sent = page.waitForRequest((request) => request.method() === 'POST' && /\/api\/agent\/[^/]+$/.test(request.url()) && request.postDataJSON()?.type === 'prompt');
  await composer.press('Enter');
  assert.equal((await sent).postDataJSON().message, '/skill:linked-global');
  await expect(page.getByText('Fixture reply 2', { exact: true })).toBeVisible();
  assert.match(JSON.stringify(prompts.at(-1).content), /LINKED_MARKER/);
  assert.doesNotMatch(JSON.stringify(prompts.at(-1).content), /PLAIN_MARKER/);
  mark('the exact manual invocation reached the model with the hidden skill, and only that skill');

  mark(`PASS skill model/slash switches ${JSON.stringify(calls.map(({ method, body, status }) => [method, status, body]))}`);
}, async () => {
  try { if (browser) await closeOwnedBrowser(browser); }
  finally {
    if (server) await stopOwnedTree(server, nextLog);
    await closeHttp(modelServer);
    await rm(join(home, '.cc-switch'), { recursive: true, force: true });
    nextLog.end();
    events.end();
  }
});
