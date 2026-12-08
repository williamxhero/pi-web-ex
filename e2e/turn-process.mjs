// Real Ex UI and SDK, with a gated loopback model and an isolated agent directory.
// node e2e/turn-process.mjs test-results/turn-process-<run>
import './spec-10-windows-hide.cjs';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium, expect as playwrightExpect } from 'playwright/test';
import { closeOwnedBrowser, stopOwnedTree, withAcceptanceCleanup } from './owned-process.mjs';

const expect = playwrightExpect.configure({ timeout: 15_000 });
const root = fileURLToPath(new URL('..', import.meta.url));
const work = resolve(root, process.argv[2] ?? `test-results/turn-process-${Date.now()}`);
await mkdir(work, { recursive: true });
const agent = join(work, 'agent'), project = join(work, 'project'), home = join(work, 'home');
for (const dir of [agent, project, home]) await mkdir(dir);
const log = createWriteStream(join(work, 'next.log'));
const observations = [];
const mark = (text) => { observations.push(text); console.log(text); };

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}
function closeHttp(server) {
  return new Promise((done, fail) => {
    server.close((error) => error ? fail(error) : done());
    server.closeAllConnections();
  });
}

const completions = [];
const modelServer = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (req.url !== '/v1/chat/completions') { res.writeHead(404).end(); return; }
  const { model, messages } = JSON.parse(Buffer.concat(chunks));
  completions.push({
    messages,
    send(delta, finish_reason = null) {
      if (!res.headersSent) res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    },
    finish(reason = 'stop') { this.send({}, reason); res.end('data: [DONE]\n\n'); },
  });
});
let server, browser, page;
await withAcceptanceCleanup(async () => {
  mark(`head=${execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, windowsHide: true, encoding: 'utf8' }).trim()} next=${JSON.parse(await readFile(join(root, 'node_modules/next/package.json'))).version}`);
  const providerPort = await listen(modelServer);
  await writeFile(join(agent, 'settings.json'), JSON.stringify({ defaultProvider: 'fixture', defaultModel: 'process' }));
  await writeFile(join(agent, 'models.json'), JSON.stringify({ providers: { fixture: {
    baseUrl: `http://127.0.0.1:${providerPort}/v1`, api: 'openai-completions', apiKey: 'local-fixture',
    models: [{ id: 'process', name: 'Process fixture', input: ['text', 'image'] }],
  } } }));
  await writeFile(join(project, 'sample.txt'), 'Read result from the isolated project');
  const sessionDir = join(agent, 'sessions', 'fixture');
  await mkdir(sessionDir, { recursive: true });
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2MsAAAAASUVORK5CYII=';
  const image = { type: 'image', mimeType: 'image/png', data: png };
  const text = (text) => ({ type: 'text', text });
  const thinking = { type: 'thinking', thinking: 'Earlier reasoning' };
  const tool = { type: 'toolCall', id: 'history-read', name: 'read', arguments: { path: 'sample.txt' } };
  const cases = [
    ['plain', 'Plain question', [{ content: [text('Plain answer')] }]],
    ['image', 'Picture question', [{ content: [thinking, image] }]],
    ['tool', 'Tool question', [{ content: [tool], stopReason: 'toolUse' }]],
    ['attachment', [image], []],
    ['hidden', 'Hidden reasoning question', [{ content: [{ type: 'thinking', thinking: '' }, text('Answer without visible process')] }]],
    ...['error', 'aborted', 'length'].map((stopReason) => [stopReason, `${stopReason} question`, [
      { content: [text('Partial explanation before the tool'), tool], stopReason: 'toolUse' },
      { content: [], stopReason, errorMessage: 'Fixture provider failed' },
    ]]),
  ];
  for (const [id, prompt, replies] of cases) {
    const timestamp = '2026-08-23T00:00:00.000Z';
    const user = { role: 'user', content: prompt, timestamp: Date.parse(timestamp) };
    const messages = [user, ...replies.map((reply) => ({ role: 'assistant', provider: 'fixture', model: 'process', timestamp: Date.parse(timestamp), stopReason: 'stop', ...reply }))];
    const entries = [{ type: 'session', version: 3, id: `turn-${id}`, cwd: project, timestamp },
      ...messages.map((message, index) => ({ type: 'message', id: `e${index}`, parentId: index ? `e${index - 1}` : null, timestamp, message }))];
    await writeFile(join(sessionDir, `2026-08-23T00-00-00-000Z_turn-${id}.jsonl`), entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n');
  }
  const probe = createServer();
  const port = await listen(probe);
  await closeHttp(probe);
  const base = `http://127.0.0.1:${port}`;
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(?:path|pathext|systemroot|windir|comspec|programfiles.*|programdata|localappdata|appdata|temp|tmp|os|systemdrive)$/i.test(name)));
  const hide = join(root, 'e2e', 'spec-10-windows-hide.cjs').replaceAll('\\', '/');
  server = spawn(process.execPath, [join(root, 'node_modules/next/dist/bin/next'), 'dev', '-H', '127.0.0.1', '-p', String(port)], {
    cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...inherited, USERPROFILE: home, HOME: home, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: '1', PI_WEB_PASSWORD: '', NEXT_TELEMETRY_DISABLED: '1', NODE_OPTIONS: `--require "${hide}"` },
  });
  server.stdout.pipe(log, { end: false });
  server.stderr.pipe(log, { end: false });
  const readyBy = Date.now() + 90_000;
  while (true) {
    assert.equal(server.exitCode, null, 'Next exited; see next.log');
    const response = await fetch(`${base}/api/sessions`, { signal: AbortSignal.timeout(8_000) }).catch(() => null);
    if (response?.ok) break;
    assert.ok(Date.now() < readyBy, 'Next readiness timed out; see next.log');
    await delay(250);
  }
  browser = await chromium.launch({ headless: true, executablePath: process.env.PI_WEB_TEST_CHROMIUM || undefined, args: ['--disable-background-networking'] });
  mark(`browser=${browser.version()}`);
  const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1280, height: 800 }, colorScheme: 'light', serviceWorkers: 'block', permissions: ['clipboard-read', 'clipboard-write'] });
  await context.route((url) => url.origin !== base, (route) => route.abort());
  page = await context.newPage();
  await page.goto(`${base}/?cwd=${encodeURIComponent(project)}`, { waitUntil: 'domcontentloaded' });
  const composer = page.locator('textarea.chat-input-textarea');
  const group = page.getByRole('button', { name: /^Process details/ });
  let releasePrompt;
  const promptGate = new Promise((resolve) => { releasePrompt = resolve; });
  await page.route(/\/api\/agent\/[^/?]+$/, async (route) => {
    if (route.request().method() === 'POST' && route.request().postDataJSON()?.type === 'prompt') await promptGate;
    await route.continue();
  });
  await composer.fill('Inspect the isolated sample');
  await composer.press('Enter');
  try {
    await expect(group).toContainText('Sending');
    await expect(page.locator('.markdown-user-message').getByText('Inspect the isolated sample')).toBeVisible();
    assert.equal(completions.length, 0);
  } finally { releasePrompt(); }
  await expect.poll(() => completions.length).toBe(1);
  await expect(group).toContainText('Waiting for model');
  await expect(group).toHaveAttribute('aria-expanded', 'true');
  mark('PASS 1280×800 light: waiting for first output in the open Agent group');
  const first = completions[0];
  first.send({ role: 'assistant', reasoning_content: 'Inspecting the fixture internally' });
  await expect(group).toContainText('Thinking');
  await expect(page.getByText('Inspecting the fixture internally', { exact: true })).toBeVisible();
  await group.click();
  await expect(group).toHaveAttribute('aria-expanded', 'false');
  first.send({ content: 'I will read the sample.' });
  await expect(group).toContainText('Replying');
  const transcript = page.locator('.transcript-rows');
  const preface = transcript.getByText('I will read the sample.', { exact: true });
  await expect(preface).toHaveCount(1);
  await expect(preface).toBeVisible();
  await expect(group).toHaveAttribute('aria-expanded', 'false');
  mark('PASS 1280×800 light: thinking details and one live paragraph remain readable across a manual fold');
  first.send({ tool_calls: [{ index: 0, id: 'call_read', type: 'function', function: { name: 'read', arguments: '{"path":"sample.txt' } }] });
  await expect(group).toContainText('Preparing read');
  await expect(group).toHaveAttribute('aria-expanded', 'false');
  await expect(preface).toHaveCount(0);
  await group.press('Space');
  await expect(group).toBeFocused();
  await expect(group).toHaveAttribute('aria-expanded', 'true');
  const body = group.locator('..');
  await expect(body.getByText('I will read the sample.', { exact: true })).toBeVisible();
  await expect(body.getByText(/sample\.txt/)).toBeVisible();
  await expect(body.getByText('Generating parameters...')).toHaveCount(0);
  await expect(body.getByText('Read result from the isolated project')).toHaveCount(0);
  first.send({ tool_calls: [{ index: 0, function: { arguments: '"}' } }] });
  first.finish('tool_calls');
  await expect.poll(() => completions.length).toBe(2);
  await expect(group).toContainText('Waiting for model');
  await expect(group).toHaveAttribute('aria-expanded', 'true');
  await body.getByRole('button', { name: /read.*sample\.txt/ }).click();
  await expect(body.getByText('Read result from the isolated project', { exact: true })).toBeVisible();
  const final = completions[1];
  final.send({ role: 'assistant', content: 'The sample was read.' });
  await expect(group).toContainText('Replying');
  const answer = transcript.getByText('The sample was read.', { exact: true });
  await expect(answer).toHaveCount(1);
  await expect(answer).toBeVisible();
  await expect(body.getByText('The sample was read.', { exact: true })).toHaveCount(0);
  await expect(group).toHaveAttribute('aria-expanded', 'true');
  final.finish();
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0);
  await expect(group).toHaveAttribute('aria-expanded', 'false');
  await expect(answer).toHaveCount(1);
  await expect(answer).toBeVisible();
  mark('PASS 1280×800 light: sending, preparing partial arguments, tool result, next reply and automatic completion fold');
  await page.screenshot({ path: join(work, 'desktop-complete.png') });
  const userRow = transcript.getByText('Inspect the isolated sample', { exact: true }).locator('xpath=ancestor::div[@data-entry-id][1]');
  const userCopy = userRow.getByRole('button', { name: 'Copy', exact: true });
  await userRow.hover();
  await userCopy.click();
  await expect(userRow.getByRole('button', { name: 'Copied', exact: true })).toBeVisible();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'Inspect the isolated sample');
  await expect(userRow.getByRole('button', { name: 'New session', exact: true })).toBeVisible();
  const answerRow = answer.locator('xpath=ancestor::div[@data-message-role="assistant"][1]');
  await answerRow.hover();
  await answerRow.getByRole('button', { name: 'Copy', exact: true }).click();
  await expect(answerRow.getByRole('button', { name: 'Copied', exact: true })).toBeVisible();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'The sample was read.');
  assert.match(await userRow.innerText(), /\d{1,2}:\d{2}/);
  assert.match(await answerRow.innerText(), /\d{1,2}:\d{2}/);
  mark('PASS 1280×800 light: prompt and answer copy feedback, timestamps, and prompt New session control');

  const mobile = await browser.newContext({ locale: 'en-US', viewport: { width: 375, height: 812 }, colorScheme: 'dark', isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  await mobile.route((url) => url.origin !== base, (route) => route.abort());
  page = await mobile.newPage();
  const openHistory = async (id) => {
    await page.goto(`${base}/?session=turn-${id}`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('.transcript-rows > *').first()).toBeVisible();
    await expect(page.locator('html')).toHaveClass(/\bdark\b/);
    return page.locator('.transcript-rows');
  };
  const historyGroup = page.getByRole('button', { name: /^Process details/ });
  for (const [id, prose] of [['plain', 'Plain answer'], ['hidden', 'Answer without visible process']]) {
    await expect((await openHistory(id)).getByText(prose, { exact: true })).toBeVisible();
    await expect(historyGroup).toHaveCount(0);
  }
  await expect((await openHistory('attachment')).locator('img[src^="data:image/png"]').first()).toBeVisible();
  await expect(historyGroup).toHaveCount(0);
  const pictureTranscript = await openHistory('image');
  await expect(historyGroup).toHaveAttribute('aria-expanded', 'false');
  const picture = pictureTranscript.getByRole('img', { name: 'Assistant response image' });
  await expect(picture).toHaveCount(1);
  await expect(picture).toBeVisible();
  await historyGroup.tap();
  await expect(historyGroup).toHaveAttribute('aria-expanded', 'true');
  await expect(historyGroup.locator('..').getByRole('button', { name: /Earlier reasoning/ })).toBeVisible();
  await historyGroup.tap();
  await expect(historyGroup).toHaveAttribute('aria-expanded', 'false');
  const rect = await historyGroup.boundingBox();
  assert.ok(rect && rect.x >= 0 && rect.x + rect.width <= 375);
  await page.screenshot({ path: join(work, 'mobile-image.png') });
  await openHistory('tool');
  await expect(historyGroup).toHaveAttribute('aria-expanded', 'true');
  await expect(historyGroup.locator('..').getByRole('button', { name: /read.*sample\.txt/ })).toBeVisible();
  for (const [id, notice] of [['error', /Fixture provider failed/], ['aborted', 'Stopped'], ['length', /output limit was reached/i]]) {
    const history = await openHistory(id);
    await expect(historyGroup).toHaveAttribute('aria-expanded', 'true');
    await expect(historyGroup.locator('..').getByText('Partial explanation before the tool', { exact: true })).toBeVisible();
    await expect(history.getByText(notice, { exact: typeof notice === 'string' })).toBeVisible();
  }
  mark('PASS 375×812 dark: tap disclosure, one image answer, plain text, no visible process, tool-only, attachment-only, error, stop and truncation');
}, async () => {
  if (page && !page.isClosed()) await page.screenshot({ path: join(work, 'last.png'), timeout: 5000 }).catch(() => {});
  const cleanup = await Promise.allSettled([closeOwnedBrowser(browser), stopOwnedTree(server, log), closeHttp(modelServer)]);
  for (const result of cleanup) if (result.status === 'rejected') mark(`cleanup failed: ${result.reason}`);
  await writeFile(join(work, 'proof.log'), `${observations.join('\n')}\n`);
  log.end();
  await once(log, 'finish');
  for (const result of cleanup) if (result.status === 'rejected') throw result.reason;
});
