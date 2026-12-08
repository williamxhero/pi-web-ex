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
import { closeBrowserAndStopOwnedTree, withAcceptanceCleanup } from './owned-process.mjs';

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
  const installed = async (name) => JSON.parse(await readFile(join(root, 'node_modules', name, 'package.json'))).version;
  mark(`head=${execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, windowsHide: true, encoding: 'utf8' }).trim()} next=${await installed('next')} sdk=${await installed('@earendil-works/pi-coding-agent')}`);
  const providerPort = await listen(modelServer);
  await writeFile(join(agent, 'settings.json'), JSON.stringify({ defaultProvider: 'fixture', defaultModel: 'process', notices: { cacheMisses: true } }));
  await writeFile(join(agent, 'models.json'), JSON.stringify({ providers: { fixture: {
    baseUrl: `http://127.0.0.1:${providerPort}/v1`, api: 'openai-completions', apiKey: 'local-fixture',
    models: [
      { id: 'process', name: 'Process fixture', input: ['text', 'image'], cost: { input: 2, output: 4, cacheRead: 3, cacheWrite: 8 } },
      { id: 'final', name: 'Final fixture', input: ['text'] },
    ],
  } } }));
  await writeFile(join(project, 'sample.txt'), 'Read result from the isolated project');
  const sessionDir = join(agent, 'sessions', 'fixture');
  await mkdir(sessionDir, { recursive: true });
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2MsAAAAASUVORK5CYII=';
  const image = { type: 'image', mimeType: 'image/png', data: png };
  const text = (text) => ({ type: 'text', text });
  const thinking = { type: 'thinking', thinking: 'Earlier reasoning' };
  const tool = { type: 'toolCall', id: 'history-read', name: 'read', arguments: { path: 'sample.txt' } };
  const usage = (input, output, cacheRead, cacheWrite, total) => ({ input, output, cacheRead, cacheWrite, totalTokens: input + output + cacheRead + cacheWrite, cost: { total } });
  const nested = { type: 'toolCall', id: 'nested', name: 'codemode', arguments: { code: 'return [];' } };
  const write = { type: 'toolCall', id: 'written', name: 'write', arguments: { path: 'written.txt', content: 'OK' } };
  const cases = [
    ['metrics', 'Metrics question', [
      { content: [nested], usage: usage(12, 3, 0, 62_000, 0.5001), durationMs: 2000, stopReason: 'toolUse' },
      { role: 'toolResult', toolCallId: nested.id, toolName: nested.name, content: [text('Nested result')], durationMs: 390, details: { calls: [{ name: 'read', durationMs: 100 }, { name: 'find', durationMs: 200 }, { name: 'ls', durationMs: 90 }] } },
      { content: [write], usage: usage(40, 7, 0, 64_000, 0.6002), durationMs: 5000, stopReason: 'toolUse' },
      { role: 'toolResult', toolCallId: write.id, toolName: write.name, content: [text('Successfully wrote written.txt')] },
      { model: 'final', content: [text('Metrics answer')], usage: usage(17, 29, 530, 97, 0.0123), durationMs: 7000 },
    ]],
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
  mark(`nextPid=${server.pid} nextPort=${port} providerPort=${providerPort}`);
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
  await context.addInitScript(() => {
    const NativeEventSource = window.EventSource;
    window.EventSource = class extends NativeEventSource {
      constructor(url, options) {
        super(url, options);
        if (/\/api\/agent\/[^/]+\/events/.test(url)) window.latestAgentEventSource = this;
      }
    };
  });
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
  const count = group.getByTitle('Estimated token count while streaming');
  const rate = group.getByText(/\d+\.\d t\/s/);
  await expect(count).toHaveCount(0);
  await expect(rate).toHaveCount(0);
  await expect(group).toHaveAttribute('aria-expanded', 'true');
  mark('PASS 1280×800 light: waiting for first output in the open Agent group');
  const first = completions[0];
  first.send({ role: 'assistant', reasoning_content: 'Inspecting the fixture internally' });
  await expect(group).toContainText('Thinking');
  await expect(group.getByText('Process fixture', { exact: true })).toBeVisible();
  await expect(count).toHaveText('8');
  await expect(rate).toHaveCount(0);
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
  await expect(count).toHaveText('14');
  await expect(rate).toBeVisible();
  await expect(transcript.getByTitle('Estimated token count while streaming')).toHaveCount(1);
  const desktopCount = await count.boundingBox();
  first.send({ content: ` ${'宽'.repeat(125)} ${'long preview '.repeat(10)}` });
  await expect(count).toHaveText(/^\d{3}$/);
  assert.deepEqual(await count.boundingBox(), desktopCount);
  assert.ok(await group.evaluate((button) => {
    const preview = button.querySelector('strong').parentElement;
    return getComputedStyle(preview).whiteSpace === 'nowrap' && button.scrollWidth === button.clientWidth;
  }));
  await page.setViewportSize({ width: 375, height: 812 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('html')).toHaveClass(/\bdark\b/);
  await expect(count).toBeVisible();
  await expect(rate).toBeHidden();
  const narrowCount = await count.boundingBox();
  assert.ok(narrowCount && narrowCount.x >= 0 && narrowCount.x + narrowCount.width <= 375);
  await page.screenshot({ path: join(work, 'narrow-streaming.png') });
  await group.click();
  await expect(group.getByText('Process fixture', { exact: true })).toBeVisible();
  await group.click();
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(rate).toBeVisible();
  assert.equal((await count.boundingBox()).width, desktopCount.width);
  assert.ok(await group.evaluate((button) => {
    const metric = button.querySelector('[title="Estimated token count while streaming"]');
    const last = metric.parentElement.lastElementChild;
    return getComputedStyle(metric).fontVariantNumeric === 'tabular-nums'
      && getComputedStyle(metric, '::before').borderInlineStartWidth === '1px'
      && getComputedStyle(metric.parentElement.firstElementChild, '::before').content === 'none'
      && Math.abs(button.getBoundingClientRect().right - last.getBoundingClientRect().right) < 1;
  }));
  mark('PASS live metrics: actual model, one estimate, sampled rate, fold and width changes');
  await page.screenshot({ path: join(work, 'desktop-streaming.png') });
  mark('PASS 1280×800 light: thinking details and one live paragraph remain readable across a manual fold');
  first.send({ tool_calls: [{ index: 0, id: 'call_read', type: 'function', function: { name: 'read', arguments: '{"path":"sample.txt' } }] });
  await expect(group).toContainText('Preparing read');
  await expect(group).toHaveAttribute('aria-expanded', 'false');
  await expect(preface).toHaveCount(0);
  await group.press('Space');
  await expect(group).toBeFocused();
  await expect(group).toHaveAttribute('aria-expanded', 'true');
  const body = group.locator('..');
  await expect(body.getByText(/^I will read the sample\./)).toBeVisible();
  await expect(body.getByText(/sample\.txt/)).toBeVisible();
  await expect(body.getByText('Generating parameters...')).toHaveCount(0);
  await expect(body.getByText('Read result from the isolated project')).toHaveCount(0);
  first.send({ tool_calls: [{ index: 0, function: { arguments: '"}' } }] });
  first.finish('tool_calls');
  await expect.poll(() => completions.length).toBe(2);
  await expect(group).toContainText('Waiting for model');
  await expect(count).toHaveCount(0);
  await expect(rate).toHaveCount(0);
  await expect(group).toHaveAttribute('aria-expanded', 'true');
  await body.getByRole('button', { name: /read.*sample\.txt/ }).click();
  await expect(body.getByText('Read result from the isolated project', { exact: true })).toBeVisible();
  const final = completions[1];
  final.send({ role: 'assistant', content: 'The sample was read.' });
  await expect(group).toContainText('Replying');
  await expect(count).toHaveText('5');
  await expect(rate).toHaveCount(0);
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
  await expect(count).toHaveCount(0);
  await expect(rate).toHaveCount(0);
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

  // Exercise a reconnect in a separate turn so its catch-up cannot affect the tool/fold proof.
  const sessionHref = await page.getByRole('link', { name: /Inspect the isolated sample/ }).getAttribute('href');
  const sessionId = new URL(sessionHref, base).searchParams.get('session');
  const selected = await context.request.post(`${base}/api/agent/${sessionId}`, { data: { type: 'set_model', provider: 'fixture', modelId: 'final' } });
  assert.ok(selected.ok());
  await composer.fill('Stream another response');
  await composer.press('Enter');
  await expect.poll(() => completions.length).toBe(3);
  const reconnectReply = completions[2];
  const liveRow = group.last();
  const liveRate = liveRow.getByText(/\d+\.\d t\/s/);
  const liveCount = liveRow.getByTitle('Estimated token count while streaming');
  reconnectReply.send({ role: 'assistant', content: 'A separate reply streams slowly.' });
  await expect(liveRow.getByText('Final fixture', { exact: true })).toBeVisible();
  await expect(liveCount).toHaveText('8');
  await expect(liveRate).toHaveCount(0);
  await expect(liveRate).toBeVisible();
  let allowReconnect;
  const reconnectGate = new Promise((resolve) => { allowReconnect = resolve; });
  await page.route(/\/api\/agent\/[^/]+\/events\?/, async (route) => {
    await reconnectGate;
    await route.continue();
  });
  try {
    await page.evaluate(() => window.latestAgentEventSource.dispatchEvent(new Event('error')));
    await expect(liveRate).toHaveCount(0);
    await expect(liveCount).toBeVisible();
  } finally { allowReconnect(); }
  await expect.poll(() => page.evaluate(() => window.latestAgentEventSource.readyState)).toBe(1);
  await expect(liveCount).toHaveText('8');
  await expect(liveRate).toHaveCount(0);
  await expect(liveRate).toBeVisible();
  mark('PASS live reconnect: rate stops during interruption and the same reply acquires a fresh baseline after the real SSE replay');
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(liveRate).toHaveCount(0);
  await expect(liveCount).toHaveCount(0);
  reconnectReply.finish();
  mark('PASS live stop: count and rate clear after stopping the active reply');

  async function checkHistoryMetrics(target, mobile) {
    await target.goto(`${base}/?session=turn-metrics`, { waitUntil: 'domcontentloaded' });
    const row = target.getByRole('button', { name: /^Process details/ });
    await expect(row).toHaveAttribute('aria-expanded', 'false');
    await expect(row).toContainText('2 tool calls');
    await expect(row).toContainText('took 7s');
    await expect(row).toContainText('$1.1003');
    if (!mobile) await expect(row).toContainText(/cache miss/i);
    const answer = target.getByText('Metrics answer', { exact: true }).locator('xpath=ancestor::div[@data-message-role="assistant"][1]');
    await expect(answer).toContainText('Final fixture');
    await expect(answer).toContainText(/17.*29.*R530.*W97.*\$0\.0123/);
    await expect(answer.getByText('written.txt', { exact: true })).toBeVisible();
    const bounds = await row.boundingBox();
    assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= target.viewportSize().width);
    assert.ok(await row.evaluate((button) => button.scrollWidth === button.clientWidth));
    await target.screenshot({ path: join(work, mobile ? 'mobile-history-metrics.png' : 'desktop-history-metrics.png') });
    if (mobile) await row.tap(); else await row.click();
    await expect(row).not.toContainText('$1.1003');
    await expect(row.locator('..').getByText('$0.5001', { exact: true })).toHaveCount(1);
    await expect(row.locator('..').getByText('$0.6002', { exact: true })).toHaveCount(1);
    await expect(row.locator('..').getByText(/cache miss/i)).toHaveCount(1);
    mark(`PASS ${mobile ? '375px dark' : '1280px light'}: folded aggregate, two top-level calls, step-owned cache miss, separate answer usage and written file`);
  }
  await checkHistoryMetrics(page, false);
  const mobile = await browser.newContext({ locale: 'en-US', viewport: { width: 375, height: 812 }, colorScheme: 'dark', isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  await mobile.route((url) => url.origin !== base, (route) => route.abort());
  page = await mobile.newPage();
  const openHistory = async (id) => {
    await page.goto(`${base}/?session=turn-${id}`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('.transcript-rows > *').first()).toBeVisible();
    await expect(page.locator('html')).toHaveClass(/\bdark\b/);
    return page.locator('.transcript-rows');
  };
  await checkHistoryMetrics(page, true);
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
  await expect(historyGroup).toContainText('1 tool call');
  await expect(historyGroup).not.toContainText(/took|\$|t\/s/);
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
  const cleanup = await Promise.allSettled([closeBrowserAndStopOwnedTree(browser, server, log, { quietPeriod: 3000 }), closeHttp(modelServer)]);
  for (const result of cleanup) if (result.status === 'rejected') mark(`cleanup failed: ${result.reason}`);
  await writeFile(join(work, 'proof.log'), `${observations.join('\n')}\n`);
  log.end();
  await once(log, 'finish');
  for (const result of cleanup) if (result.status === 'rejected') throw result.reason;
});
