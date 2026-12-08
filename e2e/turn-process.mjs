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
let server, browser, page, nextPort, providerPort;
await withAcceptanceCleanup(async () => {
  mark(`head=${execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, windowsHide: true, encoding: 'utf8' }).trim()} next=${JSON.parse(await readFile(join(root, 'node_modules/next/package.json'))).version}`);
  providerPort = await listen(modelServer);
  await writeFile(join(agent, 'settings.json'), JSON.stringify({ defaultProvider: 'fixture', defaultModel: 'process' }));
  await writeFile(join(agent, 'models.json'), JSON.stringify({ providers: { fixture: {
    baseUrl: `http://127.0.0.1:${providerPort}/v1`, api: 'openai-completions', apiKey: 'local-fixture',
    models: [{ id: 'process', name: 'Process fixture', input: ['text', 'image'] }],
  } } }));
  await writeFile(join(project, 'sample.txt'), 'Read result from the isolated project');
  const extensions = join(agent, 'extensions');
  await mkdir(extensions);
  await writeFile(join(extensions, 'process-fixture.js'), `
    import { existsSync } from 'node:fs';
    import { join } from 'node:path';
    import { setTimeout } from 'node:timers/promises';
    export default function (pi) {
      pi.registerTool({
        name: 'fixture_step', label: 'Fixture step', description: 'Run a gated tool step',
        parameters: { type: 'object', properties: { label: { type: 'string' } }, required: ['label'] },
        async execute(_id, { label }, signal, update, ctx) {
          update?.({ content: [{ type: 'text', text: 'Progress from ' + label }], details: {} });
          while (!existsSync(join(ctx.cwd, label + '.release'))) await setTimeout(30, undefined, { signal });
          if (label === 'first') return {
            content: [{ type: 'text', text: 'Partial output from first\\nFailure from first' }], details: {}, isError: true,
          };
          return { content: [{ type: 'text', text: 'Result from ' + label }], details: {} };
        },
      });
    }
  `);
  const sessionDir = join(agent, 'sessions', 'fixture');
  await mkdir(sessionDir, { recursive: true });
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2MsAAAAASUVORK5CYII=';
  const image = { type: 'image', mimeType: 'image/png', data: png };
  const text = (text) => ({ type: 'text', text });
  const thinking = { type: 'thinking', thinking: 'Earlier reasoning' };
  const tool = { type: 'toolCall', id: 'history-read', name: 'read', arguments: { path: 'sample.txt' } };
  const cases = [
    ['plain', 'Plain question', [{ content: [text('Plain answer')] }]],
    ['steps', 'Step history question', [
      { content: [
        { type: 'thinking', thinking: 'Long reasoning ' + 'reason '.repeat(50) },
        text('先检查收到的参数。'.repeat(30) + '\n\n[Independent link](https://example.com/)'),
        tool,
        { ...tool, id: 'history-failed', name: 'bash', arguments: { command: 'short' } },
      ], stopReason: 'toolUse' },
      { role: 'toolResult', toolCallId: 'history-read', toolName: 'read', content: [image, text('Only the read output')], isError: false },
      { content: [{ ...tool, id: 'history-diff', name: 'edit', arguments: { path: 'sample.txt' } }], stopReason: 'toolUse' },
      { role: 'toolResult', toolCallId: 'history-diff', toolName: 'edit', content: [text('Edited sample.txt')], details: { diff: '--- a/sample.txt\n+++ b/sample.txt\n@@ -1 +1 @@\n-Before change\n+After change\n' }, isError: false },
      { role: 'toolResult', toolCallId: 'history-failed', toolName: 'bash', content: [text('Partial output before failure\nFixture tool failed')], isError: true },
      { role: 'custom', customType: 'fixture-notice', content: 'Notification between tools and answer', display: true },
      { content: [text('Continued to the final answer')] },
    ]],
    ['child', 'Child question', [{ content: [text('Child reply')] }]],
    ['notification', 'Parent question', [
      { role: 'custom', customType: 'pi-web:subagent-notification', display: true, content: 'Child finished independently', details: { kind: 'pi-web-subagent', sessionId: 'turn-child', description: 'Child inspection', profile: 'worker' } },
      { content: [text('Parent picked up the notification')] },
    ]],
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
      ...messages.map((message, index) => {
        const link = { id: `e${index}`, parentId: index ? `e${index - 1}` : null, timestamp };
        if (message.role === 'custom') {
          const { customType, content, display, details } = message;
          return { ...link, type: 'custom_message', customType, content, display, details };
        }
        return { ...link, type: 'message', message };
      })];
    await writeFile(join(sessionDir, `2026-08-23T00-00-00-000Z_turn-${id}.jsonl`), entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n');
  }
  const probe = createServer();
  nextPort = await listen(probe);
  await closeHttp(probe);
  const base = `http://127.0.0.1:${nextPort}`;
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(?:path|pathext|systemroot|windir|comspec|programfiles.*|programdata|localappdata|appdata|temp|tmp|os|systemdrive)$/i.test(name)));
  const hide = join(root, 'e2e', 'spec-10-windows-hide.cjs').replaceAll('\\', '/');
  server = spawn(process.execPath, [join(root, 'node_modules/next/dist/bin/next'), 'dev', '-H', '127.0.0.1', '-p', String(nextPort)], {
    cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...inherited, USERPROFILE: home, HOME: home, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: '1', PI_WEB_PASSWORD: '', NEXT_TELEMETRY_DISABLED: '1', NODE_OPTIONS: `--require "${hide}"` },
  });
  mark(`serverPid=${server.pid} nextPort=${nextPort} providerPort=${providerPort}`);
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
  const earlierProse = body.getByRole('button', { name: /I will read the sample\./ });
  await expect(earlierProse).toHaveAttribute('aria-expanded', 'false');
  await earlierProse.press('Enter');
  await expect(earlierProse).toBeFocused();
  await expect(earlierProse).toHaveAttribute('aria-expanded', 'true');
  await expect(body.locator('.markdown-body').getByText('I will read the sample.', { exact: true })).toBeVisible();
  await earlierProse.press('Space');
  await expect(earlierProse).toHaveAttribute('aria-expanded', 'false');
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

  await composer.fill('Run two isolated tools');
  await composer.press('Enter');
  await expect.poll(() => completions.length).toBe(3);
  const parallel = completions[2];
  parallel.send({ role: 'assistant', tool_calls: [
    { index: 0, id: 'call_first', type: 'function', function: { name: 'fixture_step', arguments: '{"label":"first"}' } },
    { index: 1, id: 'call_second', type: 'function', function: { name: 'fixture_step', arguments: '{"label":"second"}' } },
  ] });
  parallel.finish('tool_calls');
  const parallelGroup = group.last();
  const parallelBody = parallelGroup.locator('..');
  const firstCall = parallelBody.getByRole('button', { name: /fixture_step.*first.*Running/i });
  const secondCall = parallelBody.getByRole('button', { name: /fixture_step.*second.*Running/i });
  try {
    await expect(firstCall).toBeVisible();
    await expect(secondCall).toBeVisible();
    await firstCall.click();
    await expect(parallelBody.getByText('Progress from first', { exact: true })).toBeVisible();
    await expect(parallelBody.getByText('Progress from second', { exact: true })).toHaveCount(0);
    await writeFile(join(project, 'first.release'), '');
    await expect(parallelBody.getByRole('button', { name: /fixture_step.*first.*Failed/i })).toBeVisible();
    await expect(secondCall).toBeVisible();
    await expect(parallelGroup).toContainText('1 of 2 tools finished');
    await expect(parallelBody.getByText(/Partial output from first/)).toBeVisible();
    await expect(parallelBody.getByText(/Failure from first/)).toBeVisible();
    await expect.poll(() => completions.length).toBe(3);
  } finally {
    await writeFile(join(project, 'first.release'), '');
    await writeFile(join(project, 'second.release'), '');
  }
  await expect.poll(() => completions.length).toBe(4);
  completions[3].send({ role: 'assistant', content: 'Parallel experiment finished.' });
  completions[3].finish();
  await expect(page.getByText('Parallel experiment finished.', { exact: true })).toBeVisible();
  await expect(parallelGroup).toHaveAttribute('aria-expanded', 'false');
  await parallelGroup.click();
  const completedSecond = parallelBody.getByRole('button', { name: /fixture_step.*second.*Complete/i });
  await expect(completedSecond).toHaveAttribute('aria-expanded', 'false');
  await completedSecond.click();
  await expect(parallelBody.getByText('Result from second', { exact: true })).toBeVisible();
  await completedSecond.click();
  await parallelGroup.click();
  mark('PASS 1280×800 light: two real tools run in parallel, show their own progress, and one failure preserves the other call and final answer');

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
  const steps = await openHistory('steps');
  await historyGroup.tap();
  const stepList = historyGroup.locator('..');
  const english = stepList.getByRole('button', { name: /Long reasoning/ });
  const chinese = stepList.getByRole('button', { name: /先检查收到的参数/ });
  const read = stepList.getByRole('button', { name: /read.*sample\.txt/ });
  const failed = stepList.getByRole('button', { name: /bash.*short.*failed/i });
  for (const button of [english, chinese, read, failed]) {
    await expect(button).toHaveAttribute('aria-expanded', 'false');
    const box = await button.boundingBox();
    assert.ok(box && box.width <= 375 && box.height <= 38, JSON.stringify(box));
  }
  const notification = stepList.getByRole('button', { name: /Notification between tools and answer/ });
  await expect(notification).toHaveAttribute('aria-expanded', 'false');
  await notification.tap();
  await expect(stepList.locator('.markdown-custom-message').getByText('Notification between tools and answer', { exact: true })).toBeVisible();
  await notification.tap();
  const toolImage = stepList.locator('img[src*="/tool-result-image?"]');
  await expect(toolImage).toHaveCount(0);
  await chinese.tap();
  await expect(stepList.getByRole('link', { name: 'Independent link' })).toHaveAttribute('href', 'https://example.com/');
  await chinese.tap();
  await expect(chinese).toHaveAttribute('aria-expanded', 'false');
  await read.tap();
  await expect(stepList.getByText('Only the read output', { exact: true })).toBeVisible();
  await expect(toolImage).toBeVisible();
  await expect.poll(() => toolImage.evaluate((img) => img.naturalWidth)).toBeGreaterThan(0);
  await read.tap();
  const edit = stepList.getByRole('button', { name: /edit.*sample\.txt/ });
  await edit.tap();
  await expect(stepList.getByText('Before change', { exact: true })).toBeVisible();
  await expect(stepList.getByText('After change', { exact: true })).toBeVisible();
  await edit.tap();
  await failed.tap();
  await expect(stepList.getByText(/Partial output before failure/)).toBeVisible();
  await expect(stepList.getByText('Only the read output', { exact: true })).toHaveCount(0);
  await expect(steps.getByText('Continued to the final answer', { exact: true })).toBeVisible();
  const layout = await steps.evaluate((rows) => {
    const footer = document.querySelector('textarea.chat-input-textarea');
    const answer = [...rows.querySelectorAll('[data-message-text]')].at(-1);
    return { width: document.documentElement.scrollWidth, answerBottom: answer?.getBoundingClientRect().bottom, composerTop: footer?.getBoundingClientRect().top };
  });
  assert.ok(layout.width <= 375 && layout.answerBottom <= layout.composerTop, JSON.stringify(layout));
  await failed.tap();
  await expect(failed).toHaveAttribute('aria-expanded', 'false');
  await page.screenshot({ path: join(work, 'mobile-steps.png') });
  mark('PASS 375×812 dark: long English and Chinese previews, short tool row, separate result and failure disclosures, notification, image, link, and footer clearance');
  const parentTranscript = await openHistory('notification');
  const childNotification = parentTranscript.getByRole('button', { name: /Child finished independently/ });
  await expect(childNotification).toHaveAttribute('aria-expanded', 'false');
  const openChild = parentTranscript.getByRole('button', { name: 'View sub-agent work in side panel' });
  await expect(openChild).toBeVisible();
  await openChild.tap();
  await expect(page.getByText('Child reply', { exact: true })).toBeVisible();
  await expect(childNotification).toHaveAttribute('aria-expanded', 'false');
  mark('PASS 375×812 dark: child notification opens its sub-agent independently of disclosure');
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
    await expect(historyGroup.locator('..').getByRole('button', { name: /Partial explanation before the tool/ })).toHaveAttribute('aria-expanded', 'false');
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
