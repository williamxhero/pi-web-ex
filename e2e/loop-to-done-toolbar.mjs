// Tickets #24 and #25. Run in an idle worktree: node e2e/loop-to-done-toolbar.mjs [new evidence directory]
// Uses the Tasks proof's owned Next job on Windows and an isolated Pi home, with no model.
import './spec-10-windows-hide.cjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createWriteStream, existsSync } from 'node:fs';
import { mkdir, mkdtemp, rename, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from 'playwright/test';
import { closeOwnedBrowser, withAcceptanceCleanup } from './owned-process.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
assert.ok(!existsSync(join(root, '.next/dev/lock')), 'Run in an idle worktree');
const evidence = process.argv[2] ? resolve(process.argv[2]) : await mkdtemp(join(tmpdir(), 'pi-web-loop-toolbar-'));
if (process.argv[2]) await mkdir(evidence);
console.log(`evidence=${evidence}`);
const home = join(evidence, 'home');
const agent = join(evidence, 'agent');
const project = join(evidence, 'project');
const sessions = join(agent, 'sessions', 'fixture');
const extensions = join(agent, 'extensions');
const appData = join(home, 'AppData/Roaming');
const localAppData = join(home, 'AppData/Local');
for (const path of [project, sessions, extensions, appData, localAppData]) await mkdir(path, { recursive: true });
await writeFile(join(agent, 'auth.json'), '{}');
const main = 'loop-fixture-main';
const chat = 'loop-fixture-chat-only';
const assistant = 'loop-fixture-assistant';
const background = 'loop-fixture-background';
const timestamp = '2026-08-23T00:00:00.000Z';
for (const id of [main, chat, assistant, background]) {
  const text = `Saved conversation: ${id}`;
  const message = id === assistant
    ? { role: 'assistant', content: [{ type: 'text', text }], api: 'openai-completions', provider: 'fixture', model: 'fixture', stopReason: 'stop', timestamp: Date.parse(timestamp) }
    : { role: 'user', content: text, timestamp: Date.parse(timestamp) };
  await writeFile(join(sessions, `2026-08-23T00-00-00-000Z_${id}.jsonl`), [
    { type: 'session', version: 3, id, cwd: project, timestamp },
    ...(id === chat ? [{ type: 'custom', customType: 'pi-web:tool-selection', data: { version: 1, tools: [] }, id: '00000001', parentId: null, timestamp }] : []),
    { type: 'message', id: '00000002', parentId: id === chat ? '00000001' : null, timestamp, message },
  ].map((value) => JSON.stringify(value)).join('\n') + '\n');
}
const extensionFile = join(extensions, 'loop-fixture.js');
await writeFile(extensionFile, `import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export default function (pi) {
  const publish = (ctx, enabled, phase) => {
    ctx.ui.setStatus('loop-to-done.phase', phase);
    ctx.ui.setStatus('loop-to-done', enabled ? '● 自动续跑：已开启' : '○ 自动续跑：已关闭');
  };
  pi.on('session_start', (_event, ctx) => {
    publish(ctx, true, 'judging');
    ctx.ui.setStatus('fixture', 'Fixture startup status');
  });
  pi.registerCommand('loop-to-done', { handler: (_args, ctx) => publish(ctx, true, 'judging') });
  pi.registerCommand('stop-loop-to-done', { handler: (_args, ctx) => publish(ctx, false, 'stopped') });
  pi.registerCommand('loop-fixture', { handler: (phase, ctx) => {
    ctx.ui.setStatus('fixture', undefined);
    if (phase !== 'unrelated') publish(ctx, phase === 'judging', phase);
  } });
  // Hold two real wrappers busy without a model, subprocess, or browser stream
  // for the background session. Test-owned marker files drive only this fixture.
  pi.on('user_bash', async ({ command, cwd }, ctx) => {
    if (!['fixture-spinner-background', 'fixture-spinner-ordinary'].includes(command)) throw new Error('Unexpected shell command');
    const marked = (name) => existsSync(join(cwd, 'spinner-' + name));
    publish(ctx, false, 'off');
    let enabled = false;
    const deadline = Date.now() + 60_000;
    while (!marked('release') && Date.now() < deadline) {
      const next = command === 'fixture-spinner-background' && marked('on') && !marked('off');
      if (next !== enabled) {
        enabled = next;
        publish(ctx, enabled, enabled ? 'judging' : 'stopped');
      }
      await delay(50);
    }
    return { result: { output: 'Fixture only', exitCode: 0, cancelled: false, truncated: false } };
  });
  pi.on('before_agent_start', () => { throw new Error('This proof must not start a model'); });
}`);

const reservation = createServer().listen(0, '127.0.0.1');
await once(reservation, 'listening');
const { port } = reservation.address();
await new Promise((done, fail) => reservation.close((error) => error ? fail(error) : done()));
const origin = `http://127.0.0.1:${port}`;
const windows = process.platform === 'win32';
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(?:path|pathext|systemroot|windir|comspec|programfiles.*|programdata|temp|tmp|os|systemdrive)$/i.test(name)));
const hide = join(root, 'e2e/spec-10-windows-hide.cjs').replaceAll('\\', '/');
const next = join(root, 'node_modules/next/dist/bin/next');
const launcher = windows ? join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe') : process.execPath;
const args = windows
  ? ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(root, 'e2e/tasks-sidebar-windows-job.ps1'), process.execPath, next, String(port), evidence]
  : [next, 'dev', '-H', '127.0.0.1', '-p', String(port)];
const log = createWriteStream(join(evidence, 'next.log'));
const server = spawn(launcher, args, {
  cwd: root, windowsHide: true, detached: !windows, stdio: ['pipe', 'pipe', 'pipe'],
  env: { ...env, HOME: home, USERPROFILE: home, APPDATA: appData, LOCALAPPDATA: localAppData,
    PI_CODING_AGENT_DIR: agent, PI_OFFLINE: '1', PI_WEB_PASSWORD: '', PI_WEB_DISABLE_MCP: '1', PI_WEB_SKIP_VERSION_CHECK: '1',
    NEXT_TELEMETRY_DISABLED: '1', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never', GH_PROMPT_DISABLED: '1', NODE_OPTIONS: `--require "${hide}"` },
});
server.stdout.pipe(log, { end: false });
server.stderr.pipe(log, { end: false });
server.stdin.on('error', (error) => log.write(`Launcher stdin: ${error.message}\n`));
let launchError;
server.on('error', (error) => { launchError = error; });
const closed = new Promise((done) => server.once('close', (code, signal) => done({ code, signal })));
console.log(`server=${server.pid} origin=${origin}`);
const statusUrl = (id) => `${origin}/api/agent/${id}?systemPrompt=0`;
const selected = (id) => `${origin}/?session=${id}`;
const loop = (tab) => tab.getByRole('button', { name: /^Auto-continue · / });
const saved = (tab, id) => tab.locator('.transcript-rows').getByText(`Saved conversation: ${id}`, { exact: true });
const assertLoop = async (tab, on, label) => {
  await expect(loop(tab)).toHaveAttribute('aria-pressed', String(on));
  await expect(loop(tab)).toHaveAttribute('title', label);
};
async function command(id, body, timeout = 20_000) {
  const response = await fetch(`${origin}/api/agent/${id}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeout),
  });
  const result = await response.json();
  assert.ok(response.ok && result.success, JSON.stringify(result));
}
const publish = (phase) => command(main, { type: 'prompt', message: `/loop-fixture ${phase}` });
const cold = Promise.withResolvers();
const stale = Promise.withResolvers();
let browser, page;

await withAcceptanceCleanup(async () => {
  await expect.poll(async () => {
    if (launchError) throw launchError;
    assert.equal(server.exitCode, null, 'Next exited before readiness; see next.log');
    const response = await fetch(`${origin}/api/sessions`, { signal: AbortSignal.timeout(3000) }).catch(() => null);
    if (!response) return false;
    assert.ok(response.ok, `Fixture sessions HTTP ${response.status}; see Next log`);
    return (await response.json()).sessions.some(({ id }) => id === main);
  }, { timeout: 90_000 }).toBe(true);
  const executablePath = process.env.PI_WEB_TEST_CHROMIUM || process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || process.env.CHROME_EXECUTABLE_PATH;
  browser = await chromium.launch({ headless: true, executablePath, args: ['--disable-background-networking'] });
  const context = await browser.newContext({ locale: 'en-US', colorScheme: 'light', viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' });
  await context.route((url) => url.origin !== origin, (route) => route.abort());
  await context.addInitScript(() => {
    // Headless tabs don't reliably hide each other. Drive the real page's
    // visibility listener, and record closes on its real EventSource objects.
    window.loopProof = { visibility: 'visible', opens: 0, closes: 0 };
    Object.defineProperty(document, 'visibilityState', { get: () => window.loopProof.visibility });
    window.EventSource = class extends EventSource {
      constructor(url, config) {
        super(url, config);
        if (String(url).includes('/events?holder=')) window.loopProof.opens++;
      }
      close() {
        if (this.url.includes('/events?holder=') && this.readyState !== EventSource.CLOSED) window.loopProof.closes++;
        super.close();
      }
    };
  });
  page = await context.newPage();
  page.setDefaultTimeout(15_000);
  page.setDefaultNavigationTimeout(45_000);
  const commands = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === `/api/agent/${main}`) {
      const body = request.postDataJSON();
      if (body.type === 'prompt') commands.push(body.message);
    }
  });
  await page.route(`**/api/agent/${main}/events?holder=*`, async (route) => {
    await cold.promise;
    await route.continue();
  }, { times: 1 });
  await page.goto(selected(main));
  await expect(saved(page, main)).toBeVisible({ timeout: 35_000 });
  await assertLoop(page, false, 'Auto-continue: off');
  assert.deepEqual(await (await fetch(statusUrl(main))).json(), { running: false });
  const models = await (await fetch(`${origin}/api/models?cwd=${encodeURIComponent(project)}`)).json();
  assert.deepEqual(models.modelList, [], 'no usable model or credentials');
  console.log('PASS: first saved message renders the off button while the runtime is still cold; no models');

  // Clicking before any authoritative status can only ask for the idempotent
  // enable command, even though startup sets the real wrapper to on.
  await loop(page).click();
  await expect.poll(() => commands).toEqual(['/loop-to-done']);
  await expect(loop(page)).toBeEnabled();
  let staleBody;
  await page.route(statusUrl(main), async (route) => {
    const response = await route.fetch({ timeout: 20_000 });
    staleBody = await response.json();
    await stale.promise;
    await route.fulfill({ json: staleBody });
  }, { times: 1 });
  cold.resolve();
  await assertLoop(page, true, 'Checking the next step');
  await expect(page.getByText('Fixture startup status', { exact: true })).toBeVisible();
  await expect.poll(() => staleBody?.state?.extensionStatuses?.some(({ key, text }) => key === 'loop-to-done' && text.includes('已开启'))).toBe(true);
  await publish('unrelated');
  await expect(page.getByText('Fixture startup status', { exact: true })).toBeHidden();
  await assertLoop(page, true, 'Checking the next step');
  await loop(page).click();
  await assertLoop(page, false, 'Manually stopped');
  assert.deepEqual(commands, ['/loop-to-done', '/stop-loop-to-done']);
  const delivered = page.waitForResponse((response) => response.url() === statusUrl(main));
  stale.resolve();
  await (await delivered).finished();
  // Let the fulfilled fetch's state updates commit before inspecting the UI.
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  await assertLoop(page, false, 'Manually stopped');
  await expect(page.getByText('Fixture startup status', { exact: true })).toBeHidden();
  for (const [phase, label] of [['blocked', 'External blocker'], ['completed', 'Verified complete']]) {
    await publish(phase);
    await assertLoop(page, false, label);
  }
  console.log('PASS: startup snapshot, enable-only click, live stop/terminal phases, unrelated removal, stale usage ignored');

  const row = (id) => page.locator(`[data-row-key="session:group:${id}"]`);
  const spinner = (id) => row(id).locator('.session-tree-meta .sidebar-spin');
  const mark = (name) => writeFile(join(project, `spinner-${name}`), '');
  const palette = await page.evaluate(() => {
    const swatch = document.body.appendChild(document.createElement('span'));
    const resolveColor = (token) => {
      swatch.style.color = `var(${token})`;
      return getComputedStyle(swatch).color;
    };
    const colors = { blue: resolveColor('--accent'), green: resolveColor('--success') };
    swatch.remove();
    return colors;
  });
  assert.notEqual(palette.blue, palette.green);
  for (const [color, channel] of [['blue', 2], ['green', 1]]) {
    const rgb = /^rgb\((\d+), (\d+), (\d+)\)$/.exec(palette[color])?.slice(1).map(Number);
    assert.ok(rgb && rgb.every((value, i) => i === channel || value < rgb[channel]), `${color} token must resolve to ${color}, got ${palette[color]}`);
  }
  const expectStroke = async (id, color) => {
    await expect(spinner(id)).toBeVisible({ timeout: 12_000 });
    await expect(spinner(id).locator('path')).toHaveCSS('stroke', color, { timeout: 8_000 });
  };
  const unexpectedRequests = [];
  const recordUnexpectedRequest = (request) => {
    if (request.isNavigationRequest() || new URL(request.url()).pathname === `/api/agent/${background}/events`) {
      unexpectedRequests.push(request.url());
    }
  };
  page.on('request', recordUnexpectedRequest);
  await publish('judging');
  await assertLoop(page, true, 'Checking the next step');
  await expect(row(main)).toBeVisible();
  await expect(spinner(main)).toHaveCount(0);
  const hold = (id, kind) => command(id, { type: 'bash', command: `fixture-spinner-${kind}` }, 70_000).catch((error) => error);
  const running = [hold(main, 'ordinary'), hold(background, 'background')];
  try {
    await expectStroke(main, palette.blue);
    await expectStroke(background, palette.blue);
    await mark('on');
    await expectStroke(background, palette.green);
    await expectStroke(main, palette.blue);
    await page.screenshot({ path: join(evidence, 'row-colors.png') });
    const group = page.locator('.session-tree-group-toggle').filter({ hasText: 'project' });
    await group.click();
    await expect(row(background)).toHaveCount(0);
    await expect(group.locator('.session-tree-summary-running svg path')).toHaveCSS('stroke', palette.blue);
    await group.click();
    await expectStroke(background, palette.green);
    await mark('off');
    await expectStroke(background, palette.blue);
    await expectStroke(main, palette.blue);
    assert.equal(new URL(page.url()).searchParams.get('session'), main);
    assert.deepEqual(unexpectedRequests, [], 'the poll updated the row without navigation or a background stream');
  } finally {
    page.off('request', recordUnexpectedRequest);
    await mark('release');
    assert.deepEqual(await Promise.all(running), [undefined, undefined]);
  }
  await expect(spinner(background)).toHaveCount(0);
  await expect(spinner(main)).toHaveCount(0);
  await publish('completed');
  await assertLoop(page, false, 'Verified complete');
  console.log(`PASS: background row blue → green → blue (${palette.blue} → ${palette.green}); ordinary row stays blue, collapsed row resumes green, idle stays idle`);

  const visibility = (value) => page.evaluate((state) => {
    window.loopProof.visibility = state;
    document.dispatchEvent(new Event('visibilitychange'));
  }, value);
  const streamCount = async () => {
    const snapshot = await (await fetch(`${origin}/api/agent/debug?session=${main}`, { signal: AbortSignal.timeout(5000) })).json();
    return snapshot.session.eventStreams.length;
  };
  await expect.poll(streamCount).toBe(1);
  await page.clock.install();
  const beforeHide = await page.evaluate(() => ({ opens: window.loopProof.opens, closes: window.loopProof.closes }));
  await visibility('hidden');
  await page.clock.fastForward(31_000);
  await expect.poll(() => page.evaluate(() => window.loopProof.closes)).toBe(beforeHide.closes + 1);
  // Wait for the abort to reach Next, not just the local close() call.
  await expect.poll(streamCount).toBe(0);
  await publish('judging');
  await assertLoop(page, false, 'Verified complete');
  await visibility('visible');
  await expect.poll(() => page.evaluate(() => window.loopProof.opens)).toBe(beforeHide.opens + 1);
  await assertLoop(page, true, 'Checking the next step');
  console.log('PASS: hidden page releases its stream and the reconnect snapshot picks up a missed change');

  // Leave the observing tab selected while another client crosses the pin
  // boundary twice. No visibility change or transcript reload rescues it.
  const opens = await page.evaluate(() => window.loopProof.opens);
  await command(main, { type: 'set_tools', toolNames: [] });
  await page.clock.runFor(2_000);
  await expect.poll(() => page.evaluate(() => window.loopProof.opens)).toBeGreaterThan(opens);
  await expect(loop(page)).toHaveCount(0);
  await expect(saved(page, main)).toBeVisible();
  await command(main, { type: 'set_tools' });
  await page.clock.runFor(2_000);
  await assertLoop(page, true, 'Checking the next step');
  console.log('PASS: an idle observing tab follows both same-ID Chat-only pin crossings');

  const fork = await fetch(`${origin}/api/sessions/${main}/fork`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ side: true }),
    signal: AbortSignal.timeout(20_000),
  });
  const { sessionId: side } = await fork.json();
  assert.ok(fork.ok && side, 'created a real side chat without its own prompt');
  const sideDetail = await (await fetch(`${origin}/api/sessions/${side}`, { signal: AbortSignal.timeout(20_000) })).json();
  assert.equal(sideDetail.stats.userMessages, 0);
  assert.equal(sideDetail.stats.assistantMessages, 0);
  const sideCold = Promise.withResolvers();
  await page.route(`**/api/agent/${side}/events?holder=*`, async (route) => {
    await sideCold.promise;
    await route.continue();
  }, { times: 1 });
  try {
    await page.goto(selected(side));
    await expect(saved(page, main)).toBeVisible();
    await assertLoop(page, false, 'Auto-continue: off');
  } finally {
    sideCold.resolve();
  }
  await assertLoop(page, true, 'Checking the next step');
  await page.goto(selected(main));
  await assertLoop(page, true, 'Checking the next step');
  console.log('PASS: a cold side chat shows auto-continue from inherited visible history without counting it as usage');

  // Exercise the mobile toolbar and an actual saved Chat-only pin.
  await page.setViewportSize({ width: 390, height: 844 });
  const more = page.locator('[aria-controls="mobile-toolbar-actions"]');
  const mobileToolbar = page.getByRole('toolbar', { name: 'More controls' });
  const openMobileToolbar = async () => {
    await more.click();
    await expect(mobileToolbar).toBeVisible();
  };
  await page.reload();
  await expect(saved(page, main)).toBeVisible();
  await openMobileToolbar();
  await assertLoop(page, true, 'Checking the next step');
  await expect(loop(page)).toHaveAttribute('data-mobile-toolbar-action', 'loop-to-done');
  await page.goto(selected(chat));
  await expect(saved(page, chat)).toBeVisible();
  await openMobileToolbar();
  await expect(loop(page)).toHaveCount(0);
  await page.goto(`${origin}/?cwd=${encodeURIComponent(project)}`);
  await page.locator('textarea.chat-input-textarea').fill('Unsent draft only');
  await openMobileToolbar();
  await expect(loop(page)).toHaveCount(0);
  await page.setViewportSize({ width: 1280, height: 900 });
  console.log('PASS: mobile, Chat only and draft-only visibility');

  await rename(extensionFile, join(evidence, 'loop-fixture.js.disabled'));
  await page.goto(selected(main));
  await assertLoop(page, true, 'Checking the next step');
  await command(main, { type: 'reload' });
  await assertLoop(page, false, 'Auto-continue: off');
  await page.goto(selected(assistant));
  await expect(saved(page, assistant)).toBeVisible();
  await assertLoop(page, false, 'Auto-continue: off');
  await loop(page).click();
  await expect(page.getByText(/Could not confirm the auto-continue change/)).toBeVisible();
  console.log('PASS: reload clears removed status; assistant-only history still shows a button and missing-extension feedback');
}, async () => {
  cold.resolve();
  stale.resolve();
  try {
    if (page) await page.screenshot({ path: join(evidence, 'browser.png'), timeout: 4000 }).catch((error) => log.write(`Screenshot: ${error.message}\n`));
    await closeOwnedBrowser(browser);
  } finally {
    try {
      if (server.pid && server.exitCode === null && server.signalCode === null) {
        if (windows) server.stdin.end();
        else process.kill(-server.pid, 'SIGTERM');
      }
      let timer;
      try {
        const result = await Promise.race([closed, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Owned Next job did not close')), 10_000); })]);
        console.log('STOP: owned server', result);
        assert.ok(result.code === 0 || (!windows && result.signal === 'SIGTERM'));
        await delay(100);
        await assert.rejects(fetch(`${origin}/api/sessions`, { signal: AbortSignal.timeout(2000) }), (error) => error.cause?.code === 'ECONNREFUSED');
      } finally { clearTimeout(timer); }
    } finally { await new Promise((done) => log.end(done)); }
  }
});
