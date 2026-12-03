// SPEC #15 / ticket #23. Run: node e2e/tasks-sidebar.mjs [new-evidence-directory]
import './spec-10-windows-hide.cjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createWriteStream, existsSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from 'playwright/test';
import { closeOwnedBrowser, withAcceptanceCleanup } from './owned-process.mjs';
import { showSidebarFiles } from './sidebar.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
assert.ok(!existsSync(join(root, '.next/dev/lock')), 'Run only in an idle worktree without a Next dev lock');
const evidence = process.argv[2] ? resolve(process.argv[2]) : await mkdtemp(join(tmpdir(), 'pi-web-spec15-'));
if (process.argv[2]) await mkdir(evidence);
console.log(`evidence=${evidence}`);
const agent = join(evidence, 'agent');
const home = join(evidence, 'home');
const project = join(evidence, 'project');
const sessions = join(agent, 'sessions', 'e2e');
const extensions = join(agent, 'extensions');
const appData = join(home, 'AppData', 'Roaming');
const localAppData = join(home, 'AppData', 'Local');
for (const path of [home, project, sessions, extensions, appData, localAppData]) await mkdir(path, { recursive: true });
const fixtureFile = join(project, 'notes.txt');
await writeFile(fixtureFile, 'Independent file preview\n');

const A = 'tasks-fixture-a', B = 'tasks-fixture-b', EMPTY = 'tasks-fixture-empty';
const CHILD = 'tasks-fixture-child', SIDE = 'tasks-fixture-side';
const names = { [A]: 'A', [B]: 'B', [EMPTY]: 'empty', [CHILD]: 'child', [SIDE]: 'side' };
const transcript = (id) => `Tasks fixture ${names[id]} transcript`;
const timestamp = '2026-08-23T00:00:00.000Z';
const sessionFile = (id) => join(sessions, `2026-08-23T00-00-00-000Z_${id}.jsonl`);
const safeLink = 'https://example.invalid/tasks-proof';
for (const id of Object.keys(names)) {
  const relation = id === CHILD ? {
    customType: 'pi-web:subagent',
    data: { version: 1, parentSessionId: A, parentSessionPath: sessionFile(A), profile: 'Explore', description: 'Fixture child' },
  } : id === SIDE ? {
    customType: 'pi-web:side', data: { version: 1, parentSessionId: A, createdAt: timestamp },
  } : null;
  await writeFile(sessionFile(id), [
    { type: 'session', version: 3, id, cwd: project, timestamp, ...(relation && { parentSession: sessionFile(A) }) },
    ...(relation ? [{ type: 'custom', ...relation, id: '00000000', parentId: null, timestamp }] : []),
    ...(id === SIDE ? [{ type: 'custom_message', customType: 'pi-web:side-boundary', content: 'Fixture side boundary', display: false, id: '00000004', parentId: '00000000', timestamp }] : []),
    ...(id === B ? [{ type: 'message', id: '00000002', parentId: null, timestamp, message: { role: 'user', content: 'Alternate branch' } }] : []),
    { type: 'message', id: '00000001', parentId: id === SIDE ? '00000004' : relation ? '00000000' : null, timestamp: id === SIDE ? '2026-08-23T00:00:01.000Z' : timestamp, message: { role: 'user', content: transcript(id) } },
    ...(id === A ? Array.from({ length: 24 }, (_, i) => ({
      type: 'message', id: (i + 2).toString(16).padStart(8, '0'), parentId: (i + 1).toString(16).padStart(8, '0'),
      timestamp, message: { role: 'user', content: `Fixture history row ${i + 1}` },
    })) : []),
    ...(id === EMPTY ? [
      { type: 'message', id: '00000002', parentId: '00000001', timestamp, message: {
        role: 'assistant', content: [{ type: 'toolCall', id: 'fixture-task-create', name: 'TaskCreate', arguments: { title: 'Not a widget' } }],
        api: 'openai-completions', provider: 'fixture', model: 'fixture', stopReason: 'toolUse', timestamp: Date.parse(timestamp),
      } },
      { type: 'message', id: '00000003', parentId: '00000002', timestamp, message: {
        role: 'toolResult', toolCallId: 'fixture-task-create', toolName: 'TaskCreate', content: [{ type: 'text', text: 'TaskCreate fixture result' }], isError: false, timestamp: Date.parse(timestamp),
      } },
    ] : []),
  ].map((entry) => JSON.stringify(entry)).join('\n') + '\n');
}
await writeFile(join(extensions, 'tasks-fixture.js'), `export default function (pi) {
  const publish = (ctx, lines) => ctx.ui.setWidget('tasks', lines);
  pi.on('session_start', (_event, ctx) => {
    const name = ${JSON.stringify(names)}[ctx.sessionManager.getSessionId()];
    if (name && name !== 'empty') publish(ctx, ['Task ' + name + ': snapshot']);
    if (name === 'B') ctx.ui.setStatus('loop-to-done', '○ 自动续跑：已关闭');
    ctx.ui.setWidget('todo', ['Independent todo widget']);
    ctx.ui.setStatus('fixture', 'Independent fixture status');
  });
  pi.registerCommand('tasks-fixture', { handler: async (mode, ctx) => {
    if (mode === 'remove' || mode === 'remove-silent') publish(ctx, undefined);
    if (mode === 'blank') publish(ctx, ['\\x1b[31m \\t\\x1b[0m', '\\x1b_pi:c\\x07']);
    if (mode === 'live' || mode === 'live-silent') publish(ctx, ['Task live update']);
    if (mode === 'snapshot') publish(ctx, ['Task A: snapshot']);
    if (mode === 'unrelated') ctx.ui.setWidget('todo', ['Independent live widget']);
    if (mode === 'dialog') await ctx.ui.confirm('Tasks fixture dialog', 'Close this dialog first');
    if (mode === 'long') publish(ctx, [
      '\\x1b[31mColored task\\x1b[0m',
      '\\x1b]8;;${safeLink}\\x07Task reference\\x1b]8;;\\x07',
      '\\x1b]8;;javascript:void(0)\\x07Unsafe URL\\x1b]8;;\\x07',
      ...Array.from({ length: 150 }, (_, i) => 'Task row ' + (i + 1)),
    ]);
    if (!mode.endsWith('-silent')) ctx.ui.setStatus('fixture', 'Fixture update: ' + mode);
  } });
}`);

const serverLog = createWriteStream(join(evidence, 'next.log'));
const probe = createServer();
probe.listen(0, '127.0.0.1');
await once(probe, 'listening');
const { port } = probe.address();
await new Promise((done, fail) => probe.close((error) => error ? fail(error) : done()));
assert.ok(![30141, 30147].includes(port));
const origin = `http://127.0.0.1:${port}`;
const hostEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(?:path|pathext|systemroot|windir|comspec|programfiles.*|programdata|temp|tmp|os|systemdrive)$/i.test(name)));
const windows = process.platform === 'win32';
const preloads = ['spec-10-windows-hide.cjs', ...(windows ? ['tasks-sidebar-pty.cjs'] : [])]
  .map((file) => `--require "${join(root, 'e2e', file).replaceAll('\\', '/')}"`).join(' ');
const next = join(root, 'node_modules/next/dist/bin/next');
const launcher = windows
  ? join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe')
  : process.execPath;
const args = windows
  ? ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(root, 'e2e/tasks-sidebar-windows-job.ps1'), process.execPath, next, String(port), evidence]
  : [next, 'dev', '-H', '127.0.0.1', '-p', String(port)];
let server, serverClosed, browser, page;
let serverStarts = 0;

async function startServer() {
  // A forced process-tree stop can leave Turbopack's dev cache inconsistent.
  // Keep the prior cache rather than reusing it across fixture restarts.
  const cache = join(root, '.next', 'dev');
  if (existsSync(cache)) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        // Leave any cache that predated the proof parked and untouched. Only
        // clear generated caches from this proof's own stopped processes.
        if (serverStarts === 0) await rename(cache, join(root, '.next', `tasks-proof-cache-${process.pid}`));
        else await rm(cache, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
        break;
      } catch (error) {
        if (!['EPERM', 'EBUSY'].includes(error.code) || attempt >= 20) throw error;
        await delay(250);
      }
    }
  }
  serverStarts += 1;
  const child = spawn(launcher, args, {
    cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    // A detached process group on Unix gives cleanup a precise target.
    detached: !windows,
    env: { ...hostEnv, HOME: home, USERPROFILE: home, APPDATA: appData, LOCALAPPDATA: localAppData, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: '1', PI_WEB_PASSWORD: '', PI_WEB_SKIP_VERSION_CHECK: '1', NEXT_TELEMETRY_DISABLED: '1', GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never', NODE_OPTIONS: preloads },
  });
  server = child;
  serverClosed = new Promise((done) => child.once('close', (code, signal) => done({ code, signal })));
  let spawnError;
  child.once('error', (error) => { spawnError = error; });
  child.stdin.on('error', (error) => serverLog.write(`Launcher stdin: ${error.message}\n`));
  server.stdout.pipe(serverLog, { end: false });
  server.stderr.pipe(serverLog, { end: false });
  console.log(`server=${server.pid} origin=${origin}`);
  const readyBy = Date.now() + 120_000;
  while (Date.now() < readyBy) {
    if (spawnError) throw spawnError;
    assert.equal(server.exitCode, null, 'Next exited before readiness; see next.log');
    const response = await fetch(`${origin}/api/sessions`, { signal: AbortSignal.timeout(5000) }).catch(() => null);
    if (response?.ok && (await response.json()).sessions.some((session) => session.id === A)) return;
    await delay(300);
  }
  throw new Error('Isolated Next readiness timed out; see next.log');
}

async function stopServer() {
  if (!server) return;
  if (server.pid && server.exitCode === null && server.signalCode === null) {
    if (windows) server.stdin.end();
    else process.kill(-server.pid, 'SIGTERM');
  }
  let timer;
  try {
    const result = await Promise.race([serverClosed, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Isolated launcher ${server.pid} did not close`)), 10_000);
    })]);
    serverLog.write(`Server stop: pid=${server.pid} code=${result.code} signal=${result.signal}\n`);
    assert.ok(result.code === 0 || (!windows && result.signal === 'SIGTERM'), 'unexpected launcher exit');
    const stopped = await new Promise((done) => {
      const socket = createConnection({ host: '127.0.0.1', port });
      socket.once('error', (error) => done(error.code === 'ECONNREFUSED'));
      socket.once('connect', () => { socket.destroy(); done(false); });
      socket.setTimeout(2000, () => { socket.destroy(); done(false); });
    });
    assert.ok(stopped, `isolated listener ${origin} must refuse connections after stop`);
    console.log(`STOP: launcher ${server.pid} closed; ${origin} refused connections`);
    server = undefined;
  } finally { clearTimeout(timer); }
}

await withAcceptanceCleanup(async () => {
  await startServer();
  browser = await chromium.launch({ headless: true, executablePath: process.env.PI_WEB_TEST_CHROMIUM || undefined, args: ['--disable-background-networking'] });
  const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  await context.route((url) => url.origin !== origin, (route) => route.abort());
  page = await context.newPage();
  console.log(`browser=${browser.version()}`);
  page.setDefaultTimeout(15_000);
  page.setDefaultNavigationTimeout(60_000);
  // Delay the existing connection snapshot until an actual widget SSE event.
  const mountState = `${origin}/api/sessions/${A}/state`;
  const connectedState = `${origin}/api/agent/${A}?systemPrompt=0`;
  const chatInput = page.locator('textarea.chat-input-textarea');
  const changeWidget = async (mode) => {
    await chatInput.fill(`/tasks-fixture ${mode}`);
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(page.getByText(`Fixture update: ${mode}`, { exact: true })).toBeVisible({ timeout: 20_000 });
  };
  const tasksControl = page.getByRole('button', { name: 'Tasks', exact: true });
  for (const mode of ['unrelated', 'remove-silent']) {
    await page.route(mountState, (route) => route.fulfill({ json: { running: false } }));
    let releaseSnapshot, finishSnapshot;
    const snapshotGate = new Promise((done) => { releaseSnapshot = done; });
    const snapshotFinished = new Promise((done) => { finishSnapshot = done; });
    let snapshotCaptured = false;
    let snapshotError;
    await page.route(connectedState, async (route) => {
      try {
        const response = await route.fetch();
        assert.ok(response.ok(), `connection snapshot HTTP ${response.status()}`);
        const body = await response.json();
        assert.ok(body.state.extensionWidgets.some(({ key }) => key === 'tasks'), 'connection snapshot contains Tasks');
        if (mode === 'remove-silent') body.state.extensionStatuses.push({ key: 'snapshot-sentinel', text: 'Held snapshot arrived' });
        snapshotCaptured = true;
        await snapshotGate;
        await route.fulfill({ json: body });
      } catch (error) { snapshotError = error; }
      finally { finishSnapshot(); }
    }, { times: 1 });
    try {
      await page.goto(`${origin}/?session=${A}`);
      await expect.poll(() => snapshotCaptured || Boolean(snapshotError), { timeout: 45_000 }).toBe(true);
      if (snapshotError) throw snapshotError;
      if (mode === 'unrelated') await changeWidget(mode);
      else {
        const send = async (command) => {
          await chatInput.fill(command);
          await page.getByRole('button', { name: 'Send', exact: true }).click();
        };
        await send('/tasks-fixture live-silent');
        await expect(page.getByText('Task live update', { exact: true })).toBeVisible();
        await send('/tasks-fixture remove-silent');
        await expect(tasksControl).toBeHidden();
      }
    } finally { releaseSnapshot(); }
    await snapshotFinished;
    await page.unroute(mountState);
    if (snapshotError) throw snapshotError;
    console.log(`SETUP: Tasks startup snapshot released after real ${mode} widget update`);
    if (mode === 'unrelated') {
      await expect(tasksControl, 'An unrelated widget event must not discard the Tasks snapshot').toBeVisible();
    } else {
      await expect(page.getByText('Held snapshot arrived', { exact: true })).toBeVisible();
      await expect(tasksControl, 'An in-flight snapshot must not resurrect removed Tasks').toBeHidden();
    }
  }
  await changeWidget('snapshot');
  await page.reload();
  await expect(page.getByText('Tasks fixture A transcript', { exact: true })).toBeVisible({ timeout: 45_000 });
  await expect(page.getByText('Fixture update: snapshot', { exact: true })).toBeVisible({ timeout: 45_000 });
  console.log('PASS: startup snapshot survives unrelated widget events but cannot resurrect Tasks after removal');
  await expect(page.getByRole('button', { name: /\btodo, 1 line/ })).toBeVisible();
  console.log('Fixture transcript, status, and independent widget are visible');

  const tasksToggle = (tab) => tab.getByRole('button', { name: 'Tasks', exact: true });
  const tasksPane = (tab) => tab.getByRole('region', { name: 'Tasks', exact: true });
  let toggle = tasksToggle(page);
  let pane = tasksPane(page);
  await expect(toggle, 'A single-line tasks snapshot must offer a direct Tasks control').toBeVisible();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(pane.getByText('Task A: snapshot', { exact: true })).toBeVisible();
  await expect(page.locator('.extension-status-shelf').getByRole('button', { name: /\btasks,/ })).toHaveCount(0);
  await expect(toggle).toHaveCount(1);
  const dock = await pane.boundingBox();
  const composer = await chatInput.boundingBox();
  const tools = await page.getByRole('button', { name: 'Tool definitions', exact: true }).boundingBox();
  const button = await toggle.boundingBox();
  assert.ok(Math.abs(dock.width - 320) <= 1 && composer.x + composer.width <= dock.x && Math.abs(button.x + button.width - dock.x) <= 1 && tools.x + tools.width <= button.x,
    '320px dock is beside the chat; Tasks ends the main toolbar to the right of Tools');
  await chatInput.click();
  await expect(chatInput).toBeFocused();
  console.log('PASS: one-line snapshot opens in the main Tasks region without a footer duplicate');

  await page.setViewportSize({ width: 641, height: 900 });
  await expect(page.getByRole('button', { name: 'Hide sidebar', exact: true })).toBeInViewport();
  await expect(pane).toBeInViewport();
  await expect(toggle, 'Tasks stays fully visible with both desktop docks open').toBeInViewport({ ratio: 1 });
  const compactTools = page.getByRole('button', { name: 'Tool definitions', exact: true });
  await compactTools.scrollIntoViewIfNeeded();
  await expect(compactTools).toBeInViewport({ ratio: 1 });
  await expect(toggle).toBeInViewport({ ratio: 1 });
  await compactTools.click();
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 1440, height: 900 });
  console.log('PASS: compact desktop keeps Tasks fixed and left controls reachable');

  const route = (id) => `/?session=${id}`;
  const current = async (id) => {
    await expect(page.locator('.transcript-rows').getByText(transcript(id), { exact: true })).toBeVisible({ timeout: 45_000 });
    await expect(page.getByRole('button', { name: /\btodo, 1 line/ })).toBeVisible({ timeout: 45_000 });
  };
  const pick = async (id) => {
    await page.locator(`.session-tree-row a[href="?session=${id}"]`).click();
    await expect(page).toHaveURL(`${origin}${route(id)}`, { timeout: 15_000 });
    await current(id);
  };
  const shown = async (id, open) => {
    await expect(toggle).toHaveAttribute('aria-expanded', String(open));
    if (open) await expect(pane.getByText(`Task ${names[id]}: snapshot`, { exact: true })).toBeVisible();
    else await expect(pane).toBeHidden();
  };
  for (const open of [false, true]) {
    await toggle.press(open ? 'Space' : 'Enter');
    await shown(A, open);
    await pick(B);
    await shown(B, open);
    await expect(page.getByText('Task A: snapshot', { exact: true })).toBeHidden();
    await pick(EMPTY);
    await expect(page.getByText(/TaskCreate/).first()).toBeVisible();
    await expect(toggle).toBeHidden();
    await expect(pane).toBeHidden();
    await pick(A);
    await shown(A, open);
    await page.reload();
    await current(A);
    await shown(A, open);
    // End this page's streams before stopping the process tree, but keep its browser profile.
    await page.goto('about:blank');
    await stopServer();
    await startServer();
    await page.goto(`${origin}${route(A)}`);
    await current(A);
    await shown(A, open);
    console.log(`PASS: explicit ${open ? 'open' : 'closed'} survives A → B → empty → A, refresh and a restarted Next process at ${origin}`);
  }

  await changeWidget('live');
  await expect(pane.getByText('Task live update', { exact: true })).toBeVisible();
  await changeWidget('blank');
  await expect(toggle).toBeHidden();
  await expect(pane).toBeHidden();
  await page.getByRole('button', { name: 'Show file panel', exact: true }).click();
  await changeWidget('live');
  await expect(toggle, 'Opening the workspace before Tasks arrive still takes priority').toHaveAttribute('aria-expanded', 'false');
  await expect(pane).toBeHidden();
  await toggle.click();
  await expect(pane.getByText('Task live update', { exact: true })).toBeVisible();
  await toggle.click();
  await changeWidget('remove');
  await expect(toggle).toBeHidden();
  await changeWidget('live');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(pane).toBeHidden();
  console.log('PASS: live updates, ANSI-only blanking and removals honor the last explicit choice');

  await toggle.click();
  await changeWidget('long');
  const scroll = pane.locator('pre');
  const colorful = pane.getByText('Colored task', { exact: true });
  assert.notEqual(await colorful.evaluate((el) => getComputedStyle(el).color), await scroll.evaluate((el) => getComputedStyle(el).color));
  const reference = pane.getByRole('link', { name: 'Task reference', exact: true });
  await expect(reference).toHaveAttribute('href', safeLink);
  await expect(reference).toHaveAttribute('rel', 'noopener noreferrer');
  await expect(pane.getByRole('link', { name: 'Unsafe URL', exact: true })).toHaveCount(0);
  const popupReady = page.waitForEvent('popup');
  await reference.click();
  await (await popupReady).close();
  await expect(page).toHaveURL(`${origin}${route(A)}`);
  const transcriptScroll = page.locator('.transcript-rows').locator('xpath=ancestor::*[contains(@class,"overflow-y-auto")][1]');
  const scrollTop = (target) => target.evaluate((el) => el.scrollTop);
  await transcriptScroll.evaluate((el) => { el.scrollTop = 0; });
  await transcriptScroll.hover();
  await page.mouse.wheel(0, 150);
  await expect.poll(() => scrollTop(transcriptScroll), { message: 'The transcript must actually move down on wheel' }).toBeGreaterThan(0);
  const chatBefore = await scrollTop(transcriptScroll);
  assert.ok(await transcriptScroll.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop > 150), 'the transcript can still move downward');
  await scroll.hover();
  await page.mouse.wheel(0, 5000);
  await expect.poll(() => scrollTop(scroll)).toBeGreaterThan(100);
  await expect.poll(() => scrollTop(transcriptScroll)).toBe(chatBefore);
  console.log('PASS: desktop dock geometry, ANSI, safe links and independent wheel scrolling');

  await showSidebarFiles(page);
  const file = page.getByRole('region', { name: 'Files', exact: true }).getByTitle(fixtureFile.replaceAll('\\', '/'), { exact: true });
  await file.click();
  const panel = page.locator('#file-panel');
  const preview = panel.getByText('Independent file preview', { exact: true });
  await expect(preview).toBeVisible();
  await expect(pane).toBeHidden();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const desktopSettings = page.getByRole('dialog', { name: 'Settings', exact: true });
  const cacheMisses = desktopSettings.getByRole('switch', { name: 'Cache misses', exact: true });
  await expect(cacheMisses).toHaveAttribute('aria-checked', 'false');
  const beforeRemount = await chatInput.elementHandle();
  await cacheMisses.click();
  await expect(cacheMisses).toHaveAttribute('aria-checked', 'true');
  await expect.poll(() => beforeRemount.evaluate((el) => el.isConnected)).toBe(false);
  await beforeRemount.dispose();
  await page.keyboard.press('Escape');
  await expect(desktopSettings).toBeHidden();
  await expect(page).toHaveURL(`${origin}${route(A)}`);
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(pane).toBeHidden();
  await expect(preview).toBeVisible();
  console.log('PASS: saving a notice remounts the same chat without losing right workspace priority');
  await toggle.click();
  await expect(pane).toBeVisible();
  await expect(preview, 'Tasks should replace, not sit beside, the existing viewer').toBeHidden();
  await toggle.click();
  await expect(preview).toBeVisible();
  const expand = panel.getByRole('button', { name: 'Expand file panel', exact: true });
  await expand.click();
  const restore = panel.getByRole('button', { name: 'Restore file panel width', exact: true });
  await expect(restore).toHaveAttribute('aria-pressed', 'true');
  assert.equal(Math.round((await panel.boundingBox()).width), 1440);
  await expect(toggle.locator('xpath=ancestor::*[@inert]')).toHaveCount(1);
  await restore.click();

  const agents = page.getByRole('button', { name: 'Agents', exact: true });
  const childRow = page.getByRole('option', { name: /^Fixture child/ });
  await agents.click();
  await page.getByRole('button', { name: 'Open side chat in side panel', exact: true }).click();
  await expect(panel.getByRole('button', { name: /\btasks, 1 line/ })).toBeVisible({ timeout: 45_000 });
  await expect(panel.getByText(transcript(SIDE), { exact: true })).toBeVisible();
  await expect(pane).toBeHidden();
  await page.getByRole('button', { name: 'View sub-agent work in side panel', exact: true }).click();
  await expect(panel.getByText(transcript(CHILD), { exact: true })).toBeVisible({ timeout: 45_000 });
  await agents.click();
  await page.getByRole('button', { name: 'Open workspace terminal', exact: true }).click();
  const rows = panel.locator('.xterm-rows');
  const runTerminal = async (command) => {
    await expect(panel.locator('.terminal-panel .is-ready')).toBeVisible({ timeout: 30_000 });
    await panel.locator('.xterm-helper-textarea').focus();
    await page.keyboard.type(command);
    await page.keyboard.press('Enter');
  };
  if (windows) await expect(rows).toContainText('Welcome to Node.js', { timeout: 30_000 });
  await runTerminal(windows ? "var v='persistent'; console.log('TASKS-'+v+'-'+process.pid)" : "v=persistent; printf 'TASKS-%s-%s\\n' \"$v\" \"$$\"");
  await expect(rows).toContainText(/TASKS-persistent-\d+/);
  const token = (await rows.innerText()).match(/TASKS-persistent-(\d+)/)[1];
  const tabs = panel.getByRole('tab');
  const tabLabels = await tabs.allTextContents();
  const selectedTab = panel.getByRole('tab', { selected: true });
  const activeLabel = await selectedTab.textContent();
  assert.equal(tabLabels.length, 4, 'file, terminal, side chat and child agent tabs');
  await toggle.click();
  await expect(pane).toBeVisible();
  await expect(tabs).toHaveCount(0);
  await toggle.click();
  await expect(pane).toBeHidden();
  assert.deepEqual(await tabs.allTextContents(), tabLabels);
  await expect(selectedTab).toHaveText(activeLabel);
  await runTerminal(windows ? "console.log('AFTER-'+v+'-'+process.pid)" : "printf 'AFTER-%s-%s\\n' \"$v\" \"$$\"");
  await expect(rows).toContainText(`AFTER-persistent-${token}`);

  const hidePanel = panel.getByRole('button', { name: 'Hide file panel', exact: true });
  const showPanel = page.getByRole('button', { name: 'Show file panel', exact: true });
  await hidePanel.click();
  await toggle.click();
  await expect(pane).toBeVisible();
  await toggle.click();
  await expect(showPanel).toHaveAttribute('aria-expanded', 'false');
  await showPanel.click();
  assert.deepEqual(await tabs.allTextContents(), tabLabels);
  await expect(selectedTab).toHaveText(activeLabel);

  await toggle.click();
  await expect(pane).toBeVisible();
  await file.click();
  await expect(preview).toBeVisible();
  await expect(pane).toBeHidden();
  await agents.click();
  await childRow.click();
  await expect(page).toHaveURL(`${origin}${route(CHILD)}`);
  await shown(CHILD, true);
  await expect(pane.getByText('Colored task', { exact: true })).toBeHidden();
  await pick(A);
  await expect(pane.getByText('Colored task', { exact: true })).toBeVisible();
  console.log(`PASS: right-tab order/selection, open and closed states, ${windows ? 'fixture Node REPL in a real PTY' : 'live test terminal'}, child/side isolation and non-persistent yield`);

  await pick(B);
  await shown(B, true);
  await page.getByRole('button', { name: 'Search conversations', exact: true }).click();
  const search = page.getByRole('searchbox', { name: 'Search all conversations...', exact: true });
  await search.fill('fixture side transcript');
  await page.getByRole('button', { name: /Tasks fixture side transcript/i }).click();
  await expect(page).toHaveURL(`${origin}${route(A)}`);
  await expect(panel.getByText(transcript(SIDE), { exact: true })).toBeVisible({ timeout: 45_000 });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(pane).toBeHidden();
  if (await search.isVisible()) await search.fill('');
  await pick(B);
  await shown(B, true);
  console.log('PASS: cross-session side search reveals its tab without closing the global Tasks preference');

  // Start the real fork on A, but deliver its response after choosing a child
  // in the same family. Its tab opens beside the current selection, not A.
  await pick(A);
  await expect(pane).toBeVisible();
  let releaseFork;
  const forkGate = new Promise((done) => { releaseFork = done; });
  let forkCaptured = false;
  await page.route(`${origin}/api/sessions/${A}/fork`, async (route) => {
    const response = await route.fetch();
    forkCaptured = response.ok();
    await forkGate;
    await route.fulfill({ response });
  }, { times: 1 });
  try {
    await chatInput.first().fill('/side');
    await page.getByRole('button', { name: 'Send', exact: true }).first().click();
    await expect.poll(() => forkCaptured).toBe(true);
    await agents.click();
    await childRow.click();
    await expect(page).toHaveURL(`${origin}${route(CHILD)}`);
    await shown(CHILD, true);
  } finally { releaseFork(); }
  await expect(panel.getByRole('tab', { selected: true, name: /Side chat/i })).toBeVisible();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(pane).toBeHidden();
  console.log('PASS: /side resolving into the current family workspace yields on that selection');

  const phoneContext = await browser.newContext({ locale: 'en-US', viewport: { width: 320, height: 640 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  await phoneContext.route((url) => url.origin !== origin, (route) => route.abort());
  page = await phoneContext.newPage();
  page.setDefaultNavigationTimeout(60_000);
  toggle = tasksToggle(page);
  pane = tasksPane(page);
  await page.goto(`${origin}${route(B)}`);
  await current(B);
  await shown(B, true);
  await page.setViewportSize({ width: 481, height: 640 });
  const wideToolbar = page.locator('[data-mobile-toolbar]');
  const actions = wideToolbar.locator('[data-mobile-toolbar-action], [data-mobile-toolbar-stats], [data-mobile-toolbar-file]');
  await expect(wideToolbar.getByRole('button', { name: 'Branches', exact: true })).toBeVisible();
  await expect(wideToolbar.getByRole('button', { name: /^Auto-continue/ })).toBeVisible();
  await expect(actions).toHaveCount(10);
  const fixedTasks = await toggle.boundingBox();
  assert.ok(Math.abs(fixedTasks.x + fixedTasks.width - 481) <= 1, 'Tasks is fully visible at the right edge');
  for (const action of await actions.all()) {
    await action.scrollIntoViewIfNeeded();
    await expect(action).toBeInViewport({ ratio: 1 });
    await action.tap({ trial: true });
    assert.equal((await toggle.boundingBox()).x, fixedTasks.x, 'scrolling actions must not move Tasks');
  }
  assert.ok(await wideToolbar.evaluate((el) => el.scrollLeft > 0), 'the last action is reached by scrolling the toolbar');

  const files = wideToolbar.locator('[data-mobile-toolbar-file]');
  const rewindToolbar = () => wideToolbar.evaluate((el) => el.scrollTo({ left: 0, behavior: 'instant' }));
  await rewindToolbar();
  await wideToolbar.locator('[data-mobile-toolbar-stats]').evaluate((el) => el.focus({ preventScroll: true }));
  await page.keyboard.press('Tab');
  await expect(files).toBeFocused();
  await expect(files).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('Tab');
  await expect(toggle).toBeFocused();
  assert.equal((await toggle.boundingBox()).x, fixedTasks.x, 'keyboard reveal must not move Tasks');

  console.log('PASS: at 481px with Branches and Auto-continue, every toolbar control is reachable and Tasks stays fixed, including keyboard reveal of Files');
  await page.setViewportSize({ width: 320, height: 640 });

  const more = page.getByRole('button', { name: 'More controls', exact: true }).and(page.locator('[aria-controls="mobile-toolbar-actions"]'));
  const moreToolbar = page.getByRole('toolbar', { name: 'More controls' });
  await more.tap();
  await expect(moreToolbar.getByRole('button', { name: 'Tool definitions' })).toBeVisible();
  await expect(moreToolbar.getByRole('button', { name: 'Tasks', exact: true })).toHaveCount(0);
  const toolbarBoxes = await Promise.all([toggle.boundingBox(), moreToolbar.boundingBox()]);
  assert.ok(toolbarBoxes[0].x + toolbarBoxes[0].width >= 319 && toolbarBoxes[1].x + toolbarBoxes[1].width <= toolbarBoxes[0].x + 1, 'Tasks remains rightmost outside More');
  await moreToolbar.getByRole('button', { name: 'Debug', exact: true }).scrollIntoViewIfNeeded();
  await expect(moreToolbar.getByRole('button', { name: 'Debug', exact: true })).toBeInViewport();
  await page.keyboard.press('Escape');
  await expect(moreToolbar).toBeHidden();
  await expect(pane).toBeVisible();
  const box = await pane.boundingBox();
  const toggleBox = await toggle.boundingBox();
  assert.ok(box.x >= 0 && box.x + box.width <= 321 && box.y >= toggleBox.y + toggleBox.height - 1 && box.y + box.height <= 641,
    'Tasks drawer stays below the accessible toolbar and inside the mobile viewport');
  const close = pane.getByRole('button', { name: 'Close', exact: true });
  await close.focus();
  for (const ime of [{ isComposing: true }, { keyCode: 229 }]) {
    await close.evaluate((el, options) => {
      const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, ...options });
      el.dispatchEvent(event);
      if (event.defaultPrevented) throw new Error('IME Escape should be left to composition');
    }, ime);
    await expect(pane).toBeVisible();
  }
  console.log('PASS: composing and keyCode 229 Escape leave the Tasks drawer open and are not consumed');
  await page.getByRole('button', { name: 'Show sidebar', exact: true }).tap();
  await page.getByRole('button', { name: 'Settings', exact: true }).tap();
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
  await expect(settings).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(settings).toBeHidden();
  await expect(pane).toBeVisible();
  const hideSidebar = page.getByRole('button', { name: 'Hide sidebar', exact: true });
  if (await hideSidebar.isVisible()) await hideSidebar.press('Enter');
  await page.locator('textarea.chat-input-textarea').fill('/tasks-fixture dialog');
  await page.getByRole('button', { name: 'Send', exact: true }).press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Tasks fixture dialog', exact: true });
  await expect(dialog).toBeVisible();
  await close.focus(); // A request can appear while focus is on the drawer.
  await page.keyboard.press('Escape');
  await expect(pane).toBeVisible();
  await dialog.getByRole('button', { name: 'Confirm', exact: true }).focus();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(pane).toBeVisible();
  await close.focus();
  await page.keyboard.press('Escape');
  await expect(pane).toBeHidden();
  await expect(toggle).toBeFocused();
  await toggle.tap();
  await expect(pane).toBeVisible();
  await close.tap();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(pane).toBeHidden();
  const cdp = await phoneContext.newCDPSession(page);
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 20, left: 12, right: 16, bottom: 24 } });
  await toggle.tap();
  await expect(pane).toBeVisible();
  const insetBox = await pane.boundingBox();
  assert.ok(insetBox.x >= 12 && insetBox.x + insetBox.width <= 305 && insetBox.y >= 20 && insetBox.y + insetBox.height <= 641);
  const scrollBox = await pane.locator('pre').boundingBox();
  assert.ok(scrollBox.y + scrollBox.height <= 617, 'the scrolling task content leaves the bottom safe area free');
  console.log('PASS: 320px direct toolbar entry, scrollable More, safe-area insets and keyboard/touch drawer dismissal');

  // Run the swipe last so compositor touch inertia can't affect later taps.
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 0, left: 0, right: 0, bottom: 0 } });
  await page.setViewportSize({ width: 481, height: 640 });
  await expect(actions).toHaveCount(10);
  await rewindToolbar();
  const scrollport = await wideToolbar.boundingBox();
  const swipeStart = scrollport.x + scrollport.width * 0.75;
  const swipeY = scrollport.y + scrollport.height / 2;
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: swipeStart, y: swipeY }] });
  for (let step = 1; step <= 8; step += 1) {
    const x = swipeStart - step * scrollport.width / 16;
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: swipeY }] });
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await expect(files).toBeInViewport({ ratio: 1 });
  await files.tap({ trial: true });
  assert.equal((await toggle.boundingBox()).x, fixedTasks.x, 'touch scrolling must not move Tasks');
  await cdp.detach();
  console.log('PASS: at 481px a touch swipe fully reveals Files without moving Tasks');
}, async () => {
  try { await page?.screenshot({ path: join(evidence, 'browser.png'), timeout: 5000 }); }
  catch (error) { serverLog.write(`Screenshot: ${error.message}\n`); }
  try {
    await closeOwnedBrowser(browser);
    if (browser) console.log('STOP: owned browser closed');
  } finally {
    try { await stopServer(); }
    finally { await new Promise((done) => serverLog.end(done)); }
  }
});
