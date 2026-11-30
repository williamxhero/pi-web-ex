// Ticket #14 / SPEC #10. Run: node e2e/global-session-defaults.mjs [evidence-dir]
import './spec-10-windows-hide.cjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createWriteStream } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from 'playwright/test';
import { closeOwnedBrowser, stopOwnedTree, withAcceptanceCleanup } from './owned-process.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const work = process.argv[2] ? resolve(process.argv[2]) : await mkdtemp(join(tmpdir(), 'pi-web-spec10-'));
const replay = process.argv[3];
assert.ok(!replay || ['duplicate-provider-label', 'late-get', 'preload'].includes(replay), 'Unknown proof case');
if (process.argv[2]) await mkdir(work); // Don't overwrite an earlier run's evidence.
const agent = join(work, 'agent'), project = join(work, 'overridden'), neutral = join(work, 'neutral');
const projectPi = join(project, '.pi'), home = join(work, 'home');
for (const p of [agent, join(projectPi, 'extensions'), neutral, home]) await mkdir(p, { recursive: true });
const settings = join(agent, 'settings.json'), models = join(agent, 'models.json');
const writeJson = (path, value) => writeFile(path, JSON.stringify(value, null, 2));
const disk = async () => JSON.parse(await readFile(settings, 'utf8'));
const modelValue = (provider, id) => JSON.stringify([provider, id]);
const pinnedProject = { defaultProvider: 'alpha', defaultModel: 'deep', defaultThinkingLevel: 'medium', enabledModels: ['project-only/*', 'alpha/deep:low'] };
await writeJson(join(projectPi, 'settings.json'), pinnedProject);
await writeJson(settings, { enabledModels: ['alpha/*', 'beta/*'] });
const projectBefore = await readFile(join(projectPi, 'settings.json'), 'utf8');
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
  const args = [join(root, 'node_modules', 'next', 'dist', 'bin', 'next'), 'dev', '-H', '127.0.0.1', '-p', String(port)];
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
  const projectChoices = await api(`/api/models?cwd=${encodeURIComponent(project)}`);
  assert.ok(projectChoices.modelList.some((m) => m.provider === 'project-only'), 'warm real project registration before global read');

  browser = await chromium.launch({ headless: true, args: ['--disable-background-networking'] });
  const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1440, height: 1000 }, serviceWorkers: 'block' });
  // The UI is real; never send requests to third-party origins in this proof.
  await context.route((url) => url.origin !== base, (route) => route.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  const changedActive = [];
  context.on('response', (response) => {
    if (!response.url().includes('/api/models') || !response.url().includes('scope=global')) return;
    void response.json().then((body) => {
      if (body.error || body.modelError) mark(`global response ${response.status()}: ${body.error ?? body.modelError}`);
    }).catch(() => {});
  });
  context.on('request', (request) => {
    const { pathname } = new URL(request.url());
    if (request.method() === 'POST' && /^\/api\/agent\/[^/]+$/u.test(pathname)) {
      const command = request.postDataJSON()?.type;
      if (command === 'set_model' || command === 'set_thinking_level') changedActive.push(command);
    }
  });
  const openSettings = async (tab) => {
    const trigger = tab.getByRole('button', { name: 'Settings', exact: true });
    const dialog = tab.getByRole('dialog', { name: 'Settings' });
    // Next dev can paint the server-rendered toolbar before click handlers attach.
    await expect(async () => {
      if (!await dialog.isVisible()) await trigger.click({ timeout: 2500 });
      await expect(dialog).toBeVisible({ timeout: 1200 });
    }).toPass({ timeout: 20_000 });
    await dialog.getByRole('button', { name: 'General', exact: true }).click();
    const group = dialog.getByRole('region', { name: 'Global default model' });
    await expect(group).toHaveAttribute('aria-busy', 'false', { timeout: 30_000 });
    return group;
  };
  const closeSettings = (tab) => tab.getByRole('dialog', { name: 'Settings' }).getByRole('button', { name: 'Close', exact: true }).click();
  const modelSelect = (group) => group.getByRole('combobox', { name: 'Model', exact: true });
  const thinkingSelect = (group) => group.getByRole('combobox', { name: 'Thinking' });
  const save = async (tab, select, value, status = 200) => {
    await expect(select).toBeEnabled();
    const options = await select.locator('option:not([disabled])').evaluateAll((nodes) => nodes.map((node) => node.value));
    assert.ok(options.includes(value), `Expected ${value} in ${options.join(', ')}`);
    const [response] = await Promise.all([
      tab.waitForResponse((res) => res.request().method() === 'PUT' && res.url() === `${base}/api/models/default?scope=global`),
      select.selectOption(value),
    ]);
    assert.equal(response.status(), status, `save ${value}: ${await response.text()}`);
    await expect(select).toBeEnabled();
  };
  const start = async (tab, expected, message) => {
    const before = prompts.length;
    const response = tab.waitForResponse((res) => res.request().method() === 'POST' && res.url() === `${base}/api/agent/new`);
    await tab.locator('textarea.chat-input-textarea').fill(message);
    await tab.getByRole('button', { name: 'Send', exact: true }).click();
    const created = await response;
    assert.equal(created.status(), 200, await created.text());
    const detail = await created.json();
    assert.ok(detail.sessionId);
    assert.deepEqual([detail.model.provider, detail.model.modelId, detail.thinkingLevel], expected);
    await expect(tab.getByText(`Fixture reply ${before + 1}`, { exact: true })).toBeVisible({ timeout: 30_000 });
    assert.equal(prompts[before].model, expected[1]);
    assert.equal(prompts[before].reasoning_effort, expected[2] === 'off' ? undefined : expected[2]);
    return { id: detail.sessionId, request: created.request().postDataJSON() };
  };
  const draftUrl = (cwd) => `${base}/?cwd=${encodeURIComponent(cwd)}`;
  async function duplicateProviderLabel() {
    const tab = await context.newPage();
    await writeJson(models, { providers: { ...providers, beta: { ...providers.beta, name: providers.alpha.name } } });
    try {
      await tab.goto(draftUrl(neutral));
      const group = await openSettings(tab);
      const options = await modelSelect(group).locator('optgroup option').evaluateAll((nodes) => nodes.map((node) => ({
        value: node.value, label: `${node.parentElement.label} / ${node.label}`,
      })));
      assert.deepEqual(options.map((option) => option.value), [modelValue('alpha', 'deep'), modelValue('beta', 'plain')]);
      assert.equal(new Set(options.map((option) => option.label)).size, 2, `identical labels cannot distinguish the two values: ${JSON.stringify(options)}`);
      await tab.screenshot({ path: join(work, 'duplicate-provider-label.png') });
      mark('PASS duplicate provider and model names remain distinguishable');
    } finally {
      await tab.close();
      await writeJson(models, { providers });
    }
  }
  async function lateGet() {
    const tab = await context.newPage();
    const oldSnapshot = Promise.withResolvers();
    const deliver = Promise.withResolvers();
    const delivered = Promise.withResolvers();
    const endpoint = `${base}/api/models?scope=global`;
    let held = false;
    const delayRead = async (route) => {
      if (held) return route.continue();
      held = true;
      try {
        const response = await route.fetch();
        oldSnapshot.resolve(await response.json());
        await deliver.promise;
        // The request can be aborted by the real component on close.
        await route.fulfill({ response }).catch(() => {});
        delivered.resolve();
      } catch (error) { oldSnapshot.reject(error); delivered.reject(error); }
    };
    await tab.goto(draftUrl(neutral));
    try {
      const group = await openSettings(tab);
      await closeSettings(tab);
      await tab.route(endpoint, delayRead);
      const visibleGroup = tab.getByRole('region', { name: 'Global default model' });
      await tab.getByRole('button', { name: 'Settings', exact: true }).click();
      await expect(visibleGroup).toHaveAttribute('aria-busy', 'false');
      assert.equal((await oldSnapshot.promise).savedDefaultModel, null);
      await closeSettings(tab);
      await tab.getByRole('button', { name: 'Settings', exact: true }).click();
      await save(tab, modelSelect(group), modelValue('beta', 'plain'));
      assert.equal((await disk()).defaultProvider, 'beta');
      deliver.resolve();
      await delivered.promise;
      // Flush rendering after delivery, without starting a read that would hide a stale overwrite.
      await tab.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
      await expect(modelSelect(group)).toHaveValue(modelValue('beta', 'plain'));
      mark('PASS late old GET cannot replace the persisted PUT in the real form');
    } finally {
      deliver.resolve();
      await tab.close();
      await writeJson(settings, { enabledModels: ['alpha/*', 'beta/*'] });
    }
  }
  async function preloadedDefaults() {
    const tab = await context.newPage();
    const endpoint = `${base}/api/models?scope=global`;
    const reads = new Set();
    tab.on('request', (req) => { if (req.url() === endpoint) reads.add(req); });
    tab.on('requestfinished', (req) => reads.delete(req));
    tab.on('requestfailed', (req) => reads.delete(req));
    await writeJson(settings, { enabledModels: ['alpha/*', 'beta/*'], defaultProvider: 'alpha', defaultModel: 'deep', defaultThinkingLevel: 'high' });
    try {
      const [preloaded] = await Promise.all([
        tab.waitForResponse((res) => res.url() === endpoint, { timeout: 40_000 }),
        tab.goto(draftUrl(neutral)),
      ]);
      assert.equal(preloaded.status(), 200, 'page fetches defaults before Settings opens');
      const group = await openSettings(tab);
      await expect(modelSelect(group)).toHaveValue(modelValue('alpha', 'deep'));
      await expect(thinkingSelect(group)).toHaveValue('high');
      for (const width of [1440, 390]) {
        await tab.setViewportSize({ width, height: 900 });
        await expect(group).toBeVisible();
        const [model, thinking] = await Promise.all([modelSelect(group).boundingBox(), thinkingSelect(group).boundingBox()]);
        assert.ok(model && thinking && Math.abs(model.y - thinking.y) < 2 && model.x < thinking.x, `controls share one row at ${width}px`);
        assert.ok(thinking.x + thinking.width <= width, `thinking control fits at ${width}px`);
      }
      await tab.setViewportSize({ width: 1440, height: 1000 });
      await closeSettings(tab);
      // The first open may share the preload or start its own refresh. Let
      // either settle so the next open starts the request this case delays.
      await expect.poll(() => reads.size).toBe(0);
      const deliver = Promise.withResolvers();
      await tab.route(endpoint, async (route) => {
        try { await deliver.promise; await route.continue(); } catch { /* tab closed */ }
      });
      try {
        await Promise.all([
          tab.waitForRequest((req) => req.url() === endpoint, { timeout: 10_000 }),
          openSettings(tab),
        ]);
        await expect(modelSelect(group)).toHaveValue(modelValue('alpha', 'deep'));
        await expect(thinkingSelect(group)).toHaveValue('high');
        await expect(modelSelect(group)).toBeEnabled();
      } finally { deliver.resolve(); }
      mark('PASS preloaded selections shown on first open and while re-opening with delayed refresh; same row on desktop and phone');
      for (const [locale, general, heading] of [['zh-CN', '常规', '全局默认模型'], ['zh-TW', '一般', '全域預設模型']]) {
        await tab.evaluate((language) => localStorage.setItem('pi-locale', language), locale);
        await tab.reload();
        await tab.getByRole('button', { name: '設定', exact: true }).or(tab.getByRole('button', { name: '设置', exact: true })).click();
        const dialog = tab.getByRole('dialog', { name: locale === 'zh-CN' ? '设置' : '設定', exact: true });
        await dialog.getByRole('button', { name: general, exact: true }).click();
        const localized = dialog.getByRole('region', { name: heading, exact: true });
        await expect(localized.getByRole('combobox', { name: '模型', exact: true })).toHaveValue(modelValue('alpha', 'deep'));
        await expect(localized.getByRole('combobox', { name: '思考', exact: true })).toHaveValue('high');
      }
      mark('PASS Simplified and Traditional Chinese labels');
    } finally {
      if (tab.url().startsWith(base)) await tab.evaluate(() => localStorage.removeItem('pi-locale'));
      await tab.close();
      await writeJson(settings, { enabledModels: ['alpha/*', 'beta/*'] });
    }
  }
  if (!replay || replay === 'preload') await preloadedDefaults();
  if (!replay || replay === 'duplicate-provider-label') await duplicateProviderLabel();
  if (!replay || replay === 'late-get') await lateGet();
  if (replay) return;
  await page.goto(draftUrl(project));
  const existing = await start(page, ['alpha', 'deep', 'low'], 'create project chat before saving');
  const activeBefore = await api(`/api/sessions/${existing.id}/state`);
  const activeLength = (await api('/api/sessions')).sessions.length;
  let group = await openSettings(page);
  assert.equal(await modelSelect(group).inputValue(), '');
  await expect(group.getByText(/Startup fallback: Same model name · Alpha local/)).toBeVisible();
  assert.deepEqual(await modelSelect(group).locator('optgroup').evaluateAll((nodes) => nodes.map((node) => node.label)), ['Alpha local', 'Beta local']);
  assert.equal((await api('/api/sessions')).sessions.length, activeLength, 'opening settings never creates a session');
  assert.deepEqual(await disk(), { enabledModels: ['alpha/*', 'beta/*'] });
  await save(page, modelSelect(group), modelValue('alpha', 'deep'));
  await expect(modelSelect(group)).toHaveValue(modelValue('alpha', 'deep'));
  await save(page, thinkingSelect(group), 'high');
  await expect(thinkingSelect(group)).toHaveValue('high');
  assert.deepEqual(await disk(), { enabledModels: ['alpha/*', 'beta/*'], defaultProvider: 'alpha', defaultModel: 'deep', defaultThinkingLevel: 'high' });
  await closeSettings(page);
  assert.deepEqual(changedActive, []);
  const activeAfter = await api(`/api/sessions/${existing.id}/state`);
  assert.deepEqual([activeAfter.state.model, activeAfter.state.thinkingLevel], [activeBefore.state.model, activeBefore.state.thinkingLevel]);
  assert.equal(await readFile(join(projectPi, 'settings.json'), 'utf8'), projectBefore);
  group = await openSettings(page);
  await expect(modelSelect(group)).toHaveValue(modelValue('alpha', 'deep'));
  await expect(thinkingSelect(group)).toHaveValue('high');
  await closeSettings(page);
  mark('PASS project context, same-name groups, persisted fields, reopen, unaffected active chat');

  const draft = await context.newPage();
  draft.setDefaultTimeout(30_000);
  await draft.goto(draftUrl(neutral));
  await draft.locator('.new-session-hero').waitFor();
  const plain = await start(draft, ['alpha', 'deep', 'high'], 'ordinary new chat after settings');
  assert.equal(plain.request.provider, undefined, 'startup model was not an explicit choice');
  assert.equal(plain.request.thinkingLevel, undefined);
  const anotherProject = await context.newPage();
  await anotherProject.goto(draftUrl(project));
  await start(anotherProject, ['alpha', 'deep', 'low'], 'project pin after global save');
  await anotherProject.close();
  mark('PASS real plain and project-overridden new sessions without server restart');

  // On a separate project with no scope pin, verify the model-specific level
  // against both the real new-session response and the provider request.
  const perModelCwd = join(work, 'project-model-level');
  const perModelPi = join(perModelCwd, '.pi');
  await mkdir(perModelPi, { recursive: true });
  await writeJson(join(perModelPi, 'settings.json'), {
    defaultThinkingLevel: 'low', modelThinkingLevels: { 'alpha/deep': 'medium' },
  });
  await api('/api/cwd/validate', { cwd: perModelCwd });
  assert.equal((await api('/api/project-trust', { cwd: perModelCwd })).trusted, true);
  const perModelPage = await context.newPage();
  await perModelPage.goto(draftUrl(perModelCwd));
  const perModel = await start(perModelPage, ['alpha', 'deep', 'medium'], 'model level wins without a project scope pin');
  assert.equal(perModel.request.thinkingLevel, undefined);
  await perModelPage.close();
  mark('PASS model-specific project thinking priority in real startup and provider request, without a scope pin');

  const hand = await context.newPage();
  await hand.goto(draftUrl(neutral));
  hand.setDefaultTimeout(30_000);
  const modelTrigger = hand.locator('.model-selector.is-toolbar > button');
  const autoDraft = await context.newPage();
  await autoDraft.goto(draftUrl(neutral));
  await autoDraft.locator('.model-selector.is-toolbar > button').filter({ hasText: 'Same model name' }).waitFor();
  await modelTrigger.filter({ hasText: 'Same model name' }).waitFor();
  await modelTrigger.click();
  await hand.getByRole('listbox').getByRole('option', { name: 'Same model name' }).first().click();
  await hand.getByRole('button', { name: 'Change reasoning level' }).click();
  await hand.getByRole('option', { name: /low.*Low reasoning/u }).click();
  await hand.locator('textarea.chat-input-textarea').fill('explicit draft stays put');
  group = await openSettings(hand);
  await save(hand, modelSelect(group), modelValue('beta', 'plain'));
  await expect(group.getByText('Effective thinking level: off')).toBeVisible();
  await expect(thinkingSelect(group).locator('option:checked')).toHaveText('Unavailable: high');
  assert.deepEqual(await thinkingSelect(group).locator('option:not([disabled])').evaluateAll((nodes) => nodes.map((node) => node.value)), ['off']);
  assert.equal((await disk()).defaultThinkingLevel, 'high', 'model save did not rewrite thinking');
  await hand.screenshot({ path: join(work, 'unsupported-level.png') });
  // Hold a real, successful PUT response while closing Settings. The next
  // instance may not take an old snapshot, and the other control cannot submit.
  const saveEndpoint = `${base}/api/models/default?scope=global`;
  const inFlight = Promise.withResolvers();
  const deliver = Promise.withResolvers();
  const delayWriteResponse = async (route) => {
    try {
      const response = await route.fetch();
      inFlight.resolve(response.status());
      await deliver.promise;
      await route.fulfill({ response });
    } catch (error) { inFlight.reject(error); throw error; }
  };
  await hand.route(saveEndpoint, delayWriteResponse);
  try {
    await thinkingSelect(group).selectOption('off');
    assert.equal(await inFlight.promise, 200);
    await expect(modelSelect(group)).toBeDisabled();
    await closeSettings(hand);
    await hand.getByRole('button', { name: 'Settings', exact: true }).click();
    const reopened = hand.getByRole('region', { name: 'Global default model' });
    await expect(reopened).toHaveAttribute('aria-busy', 'true');
    deliver.resolve();
    await expect(thinkingSelect(reopened)).toHaveValue('off');
    await expect(thinkingSelect(reopened)).toBeEnabled();
  } finally {
    deliver.resolve();
    await hand.unroute(saveEndpoint, delayWriteResponse);
  }
  await closeSettings(hand);
  await start(autoDraft, ['beta', 'plain', 'off'], 'an untouched draft uses the new non-reasoning default');
  await autoDraft.close();
  await expect(hand.locator('textarea.chat-input-textarea')).toHaveValue('explicit draft stays put');
  assert.equal(changedActive.length, 0, 'global writes issued no model or level commands');
  const manual = await start(hand, ['alpha', 'deep', 'low'], 'manual choices outrank a settings save');
  assert.equal(manual.request.provider, 'alpha');
  assert.equal(manual.request.thinkingLevel, 'low');
  mark('PASS model leaves unsupported saved thinking intact; non-reasoning off; manual draft survives; reopened form waits for a real in-flight save');

  // The chat star still persists the shared pair and picks it for this chat.
  const activeChangesBeforeStar = changedActive.length;
  await modelTrigger.click();
  const option = hand.getByRole('listbox').getByRole('option', { name: 'Same model name' }).first();
  await option.hover();
  const star = option.locator('..').getByRole('button', { name: 'Use and save as default for new chats' });
  const starred = hand.waitForResponse((res) => res.request().method() === 'PUT' && res.url() === `${base}/api/models/default`);
  await star.click();
  assert.equal((await starred).status(), 200);
  // Saving the current Alpha requires no switch. Star Beta to prove that the
  // legacy control still applies a different saved model to the existing chat.
  assert.equal(changedActive.length, activeChangesBeforeStar);
  await modelTrigger.click();
  const betaOption = hand.getByRole('listbox').getByRole('option', { name: 'Same model name' }).nth(1);
  await betaOption.hover();
  const selected = hand.waitForResponse((res) => res.request().method() === 'POST'
    && res.url() === `${base}/api/agent/${manual.id}` && res.request().postDataJSON()?.type === 'set_model');
  await betaOption.locator('..').getByRole('button', { name: 'Use and save as default for new chats' }).click();
  assert.equal((await selected).status(), 200);
  assert.equal((await api(`/api/sessions/${manual.id}/state`)).state.model.id, 'plain');
  group = await openSettings(hand);
  await expect(modelSelect(group)).toHaveValue(modelValue('beta', 'plain'));
  await expect(thinkingSelect(group)).toHaveValue('off');
  await closeSettings(hand);
  await hand.reload({ waitUntil: 'domcontentloaded' });
  group = await openSettings(hand);
  await expect(modelSelect(group)).toHaveValue(modelValue('beta', 'plain'));
  await expect(thinkingSelect(group)).toHaveValue('off');
  mark('PASS chat star writes shared preference; actual page refresh still shows it');

  // The settings remain valid and readable, but the OS rejects the SDK write.
  const saved = await readFile(settings, 'utf8');
  const savedThinking = (await disk()).defaultThinkingLevel;
  if (process.getuid?.() === 0) {
    mark('SKIP read-only settings write check (running as root)');
    await save(hand, modelSelect(group), modelValue('alpha', 'deep'));
  } else {
    await chmod(settings, 0o444);
    try {
      await save(hand, modelSelect(group), modelValue('alpha', 'deep'), 500);
      await expect(group.getByRole('alert')).toContainText('Could not save');
      await expect(modelSelect(group)).toHaveValue(modelValue('beta', 'plain'));
      assert.equal(await readFile(settings, 'utf8'), saved);
    } finally {
      await chmod(settings, 0o600);
    }
    await group.getByRole('button', { name: 'Retry save' }).click();
    mark('PASS OS write denial preserves both fields; same model edit succeeds on retry');
  }
  await expect(modelSelect(group)).toHaveValue(modelValue('alpha', 'deep'));
  assert.equal((await disk()).defaultProvider, 'alpha');
  assert.equal((await disk()).defaultThinkingLevel, savedThinking);
  const beforeInvalid = await readFile(settings, 'utf8');
  await closeSettings(hand);
  await writeFile(models, '{');
  group = await openSettings(hand);
  await expect(group.getByRole('alert')).toContainText('Could not load');
  await expect(group.getByText('No globally available models.')).toHaveCount(0);
  await writeJson(models, { providers: {} });
  await group.getByRole('button', { name: 'Reload defaults' }).click();
  await expect(group.getByText('No globally available models.')).toBeVisible();
  await expect(modelSelect(group)).toBeDisabled();
  await expect(thinkingSelect(group)).toBeDisabled();
  await expect(modelSelect(group).locator('option:checked')).toHaveText('Unavailable: alpha/deep');
  assert.equal(await readFile(settings, 'utf8'), beforeInvalid);
  await closeSettings(hand);
  await writeJson(models, { providers: { beta: providers.beta } });
  group = await openSettings(hand);
  await expect(group.getByText(/Startup fallback: Same model name · Beta local/)).toBeVisible();
  await expect(modelSelect(group).locator('option:checked')).toHaveText('Unavailable: alpha/deep');
  assert.equal(await readFile(settings, 'utf8'), beforeInvalid);
  const fallback = await api('/api/agent/new', { cwd: neutral, type: 'ensure_session' });
  assert.deepEqual([fallback.model.provider, fallback.model.modelId, fallback.thinkingLevel], ['beta', 'plain', 'off']);
  assert.equal(await readFile(settings, 'utf8'), beforeInvalid);
  mark('PASS load error differs from empty choices; an invalid saved model is never backfilled');
  await closeSettings(hand);
  await writeJson(models, { providers });
  const restoredPage = await context.newPage();
  await restoredPage.goto(draftUrl(neutral));
  const restored = await start(restoredPage, ['alpha', 'deep', 'off'], 'restored model automatically used by a new chat');
  assert.equal(restored.request.provider, undefined);
  assert.equal(await readFile(settings, 'utf8'), beforeInvalid);
  mark('PASS restored model is used by an actual new prompt without resaving');

  const extensionDir = join(agent, 'extensions');
  await mkdir(extensionDir, { recursive: true });
  const broken = join(extensionDir, 'load-proof.ts');
  const dependency = join(agent, 'synthetic-extension-dependency.ts');
  const failure = 'fixture-do-not-echo-extension-failure';
  const dependencyImport = JSON.stringify(dependency.replaceAll('\\', '/'));
  const observed = [];
  for (const kind of ['import', 'factory']) {
    await writeFile(dependency, `export function validate() { throw new Error(${JSON.stringify(failure)}); }`);
    await writeFile(broken, `import { validate } from ${dependencyImport}; ${kind === 'import' ? 'validate(); export default () => {};' : 'export default () => validate();'}`);
    const extensionGroup = await openSettings(restoredPage);
    const error = extensionGroup.getByRole('alert').filter({ hasText: 'Could not load' });
    await expect(error).toBeVisible();
    await expect(modelSelect(extensionGroup)).toBeDisabled();
    const failed = await error.isVisible();
    const disabled = await modelSelect(extensionGroup).isDisabled();
    const rendered = await extensionGroup.textContent();
    // The shared SDK catalog does not force a reload of imported modules.
    await rm(broken, { force: true });
    if (failed) {
      await extensionGroup.getByRole('button', { name: 'Reload defaults' }).click();
      await expect(modelSelect(extensionGroup)).toHaveValue(modelValue('alpha', 'deep'));
    }
    await closeSettings(restoredPage);
    observed.push({ kind, failed, disabled, hidesErrorDetail: !rendered.includes(failure) });
  }
  assert.deepEqual(observed, ['import', 'factory'].map((kind) => ({ kind, failed: true, disabled: true, hidesErrorDetail: true })));
  mark('PASS extension errors render a safe retry and recover after removing the broken entrypoint');
  await context.close();
}, async () => {
  // Disconnect browser streams before stopping the isolated Next tree.
  const [browserResult] = await Promise.allSettled([
    closeOwnedBrowser(browser).then(() => mark('cleanup: browser closed')),
  ]);
  const results = await Promise.allSettled([
    (async () => {
      if (process.platform === 'win32') await stopOwnedTree(server, nextLog);
      else if (server?.exitCode === null && server.signalCode === null) {
        const finished = once(server, 'exit');
        server.kill('SIGTERM');
        await finished;
      }
      mark(`cleanup: next pid=${server?.pid} exit=${server?.exitCode} signal=${server?.signalCode}`);
      if (base) await assert.rejects(fetch(base, { signal: AbortSignal.timeout(2000) }), 'Next listener is closed');
    })(),
    modelServer.listening ? closeHttp(modelServer).then(() => mark('cleanup: provider listener closed')) : Promise.resolve(),
  ]);
  const errors = [browserResult, ...results].filter((result) => result.status === 'rejected').map((result) => result.reason);
  await Promise.all([nextLog, events].map((stream) => new Promise((done) => stream.end(done))));
  if (errors.length) throw new AggregateError(errors, 'Proof cleanup failed');
});
console.log('PASS global session defaults proof');
