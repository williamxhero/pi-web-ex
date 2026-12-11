// Real Ex UI and SDK, with a gated loopback model and an isolated agent directory.
// node e2e/turn-process.mjs test-results/turn-process-<run>
import './spec-10-windows-hide.cjs';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { extensionSource, cardModuleSource, checkExtensionDialogs } from './extension-dialog.mjs';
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
const repairFailures = [];
async function checkRepair(name, check) {
  try {
    await check();
    mark(`PASS repair: ${name}`);
  } catch (error) {
    repairFailures.push(error);
    mark(`FAIL repair: ${name}\n${error.message}`);
  }
}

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
  const installed = async (name) => JSON.parse(await readFile(join(root, 'node_modules', name, 'package.json'))).version;
  const head = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: root, shell: false, windowsHide: true, encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never' },
  }).trim();
  mark(`head=${head} next=${await installed('next')} sdk=${await installed('@earendil-works/pi-coding-agent')}`);
  providerPort = await listen(modelServer);
  await writeFile(join(agent, 'settings.json'), JSON.stringify({
    defaultProvider: 'fixture', defaultModel: 'process', notices: { cacheMisses: true },
    compaction: { keepRecentTokens: 12 }, retry: { enabled: true, maxRetries: 1, baseDelayMs: 2500 },
  }));
  await writeFile(join(agent, 'models.json'), JSON.stringify({ providers: { fixture: {
    baseUrl: `http://127.0.0.1:${providerPort}/v1`, api: 'openai-completions', apiKey: 'local-fixture',
    models: [
      { id: 'process', name: 'Process fixture', input: ['text', 'image'], cost: { input: 2, output: 4, cacheRead: 3, cacheWrite: 8 } },
      { id: 'long-name', name: 'Process fixture with a very long model name', input: ['text'] },
      { id: 'final', name: 'Final fixture', input: ['text'] },
    ],
  } } }));
  await writeFile(join(project, 'sample.txt'), 'Read result from the isolated project');
  const extensions = join(agent, 'extensions');
  await mkdir(join(extensions, 'cards'), { recursive: true });
  await mkdir(join(extensions, 'e2e-web'), { recursive: true });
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
          if (label === 'throws') {
            update?.({ content: [{ type: 'text', text: 'Latest output before throw' }], details: {} });
            throw new Error('Fixture really threw');
          }
          while (!existsSync(join(ctx.cwd, label + '.release'))) await setTimeout(30, undefined, { signal });
          if (label === 'first') {
            update?.({ content: [{ type: 'text', text: 'Partial output from first' }], details: {} });
            return { content: [{ type: 'text', text: 'Partial output from first\\nFailure from first' }], details: {}, isError: true };
          }
          return { content: [{ type: 'text', text: 'Result from ' + label }], details: {} };
        },
      });
    }
  `);
  await writeFile(join(extensions, 'e2e-dialog.ts'), extensionSource);
  await writeFile(join(extensions, 'e2e-web/card.js'), cardModuleSource);
  await writeFile(join(extensions, 'process-operation.ts'), `import { setTimeout as delay } from 'node:timers/promises';
  export default function (pi) {
    pi.registerCommand('process-confirmations', {
      handler: async (_args, ctx) => {
        const answers = await Promise.all([
          ctx.ui.confirm('First process confirmation', 'Confirm first'),
          ctx.ui.confirm('Second process confirmation', 'Confirm second'),
        ]);
        ctx.ui.notify('Confirmation results: ' + answers.join(', '));
      },
    });
    pi.on('user_bash', () => ({ operations: {
      async exec(_command, _cwd, { onData }) {
        onData(Buffer.from('Manual fixture output before exit\\n'));
        await delay(1800);
        onData(Buffer.from('Manual fixture command finished\\n'));
        return { exitCode: 0 };
      },
    } }));
    pi.registerTool({
      name: 'process_choice', label: 'Process choice', description: 'Ask for a choice',
      parameters: { type: 'object', properties: {} },
      async execute(toolCallId, _params, _signal, _update, ctx) {
        const chosen = await ctx.ui.custom(() => {
          pi.events.emit('pi-web/v1/claim-ui', { toolCallId });
          return { render: () => ['Fallback choice'], invalidate() {} };
        });
        return { content: [{ type: 'text', text: 'Choice received: ' + chosen }] };
      },
    });
    pi.events.emit('pi-web/v1/tool-card', { tool: 'process_choice', entry: './cards/choice.js' });
  }`);
  await writeFile(join(extensions, 'cards/choice.js'), `export default function (card) {
    const button = document.createElement('button');
    button.textContent = 'Answer the waiting tool';
    button.onclick = () => card.done('selected');
    card.el.append(button);
  }`);
  const sessionDir = join(agent, 'sessions', 'fixture');
  await mkdir(sessionDir, { recursive: true });
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAAAWSURBVChTY3DMfPgfH2ZAF0DHw0MBAHmlooHA5OB1AAAAAElFTkSuQmCC';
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
    ['notice-duration', 'Notice-only process question', [
      { content: [], usage: usage(12, 0, 0, 62_000, 0.5001), durationMs: 1000 },
      { content: [], usage: usage(40, 0, 0, 62_000, 0.6002), durationMs: 2000 },
      { content: [text('Answer with notice-only process')], durationMs: 7000 },
    ]],
    ...['error', 'aborted'].map((stopReason) => [`unrun-${stopReason}`, `Unrun edit after ${stopReason}`, [
      { content: [{ type: 'toolCall', id: `unrun-${stopReason}`, name: 'edit', arguments: {
        path: 'unrun.txt', oldText: 'Before the edit', newText: 'After the edit',
      } }], stopReason, errorMessage: 'Interrupted while generating edit' },
    ]]),
    ['reading', 'Reading position fixture', [
      { content: [text('Before the indexed block.'), tool, text('Unique nested search phrase.')], stopReason: 'toolUse' },
      { content: [text('First reading answer')] },
      { role: 'user', content: 'Second reading question' },
      { content: [text('Second process paragraph'), tool], stopReason: 'toolUse' },
      { content: [text('Second reading answer')] },
      { role: 'user', content: 'Long reading question' },
      { content: [text(Array.from({ length: 45 }, (_, index) => `Reading paragraph ${index + 1}`).join('\n\n'))] },
      { role: 'user', content: 'Last reading question' },
      { content: [text('Last reading answer')] },
    ]],
    ['steps', 'Step history question', [
      { content: [
        { type: 'thinking', thinking: 'Long reasoning ' + 'reason '.repeat(50) },
        text('先检查收到的参数。'.repeat(30) + '\n\n[Independent link](https://example.com/)'),
        tool,
        { ...tool, id: 'history-failed', name: 'bash', arguments: { command: 'short' } },
      ], usage: usage(8400, 1300, 133000, 0, 0.25), durationMs: 3000, stopReason: 'toolUse' },
      { role: 'toolResult', toolCallId: 'history-read', toolName: 'read', content: [image, text('Only the read output')], durationMs: 500, isError: false },
      { model: 'long-name', content: [{ ...tool, id: 'history-diff', name: 'edit', arguments: { path: 'sample.txt' } }], usage: usage(300, 70, 118000, 1400, 0.015), stopReason: 'toolUse' },
      { role: 'toolResult', toolCallId: 'history-diff', toolName: 'edit', content: [text('Edited sample.txt')], durationMs: 1200, details: { diff: '--- a/sample.txt\n+++ b/sample.txt\n@@ -1 +1 @@\n-Before change\n+After change\n' }, isError: false },
      { role: 'toolResult', toolCallId: 'history-failed', toolName: 'bash', content: [text('Partial output before failure\nFixture tool failed')], isError: true },
      { role: 'custom', customType: 'fixture-notice', content: 'Notification between tools and answer', display: true },
      { content: [text('Continued to the final answer')] },
    ]],
    ['child', 'Child question', [{ content: [text('Child reply')] }]],
    ['notification', 'Parent question', [
      { content: [tool], stopReason: 'toolUse' },
      { role: 'toolResult', toolCallId: tool.id, toolName: tool.name, content: [text('Parent tool result')] },
      { content: [text('Parent answer before child completion')] },
      { role: 'custom', customType: 'pi-web:subagent-notification', display: true, content: 'Child finished independently', details: { kind: 'pi-web-subagent', sessionId: 'turn-child', description: 'Child inspection', profile: 'worker' } },
      { role: 'toolResult', toolCallId: 'prior-result', toolName: 'read', content: [text('Prior tool result')] },
      { content: [text('Parent picked up the notification')] },
    ]],
    ['late-child', 'Late child question', [
      { content: [text('Answer before the late child')] },
      { role: 'custom', customType: 'pi-web:subagent-notification', display: true, content: 'Later child finished separately' },
      { role: 'custom', customType: 'pi-web:subagent-notification', display: false, content: 'Hidden child marker' },
    ]],
    ['summary', 'Compaction between tools', [
      { content: [tool], stopReason: 'toolUse' },
      { role: 'toolResult', toolCallId: tool.id, toolName: tool.name, content: [text('Tool before compaction')] },
      { summary: 'Compaction kept the important details.\n\n<read-files>\nsample.txt\n</read-files>\n\n<modified-files>\nchanged.txt\n</modified-files>', tokensBefore: 511337 },
      { content: [write], stopReason: 'toolUse' },
      { role: 'toolResult', toolCallId: write.id, toolName: write.name, content: [text('Tool after compaction')] },
      { content: [text('Answer after compaction')] },
    ]],
    ['standalone-summary', 'Standalone compaction', [
      { content: [text('Answer before manual compaction')] },
      { summary: 'Manual summary from an older session.' },
    ]],
    ['image', 'Picture question', [{ content: [thinking, image] }]],
    ['tool', 'Tool question', [{ content: [tool], stopReason: 'toolUse' }]],
    ['paged-search', 'Paged search fixture', [
      { content: [tool, text('Unique older process search phrase.')], stopReason: 'toolUse' },
      { content: [text('Older process answer')] },
      ...Array.from({ length: 30 }, (_, index) => [
        { role: 'user', content: `Filler question ${index + 1}` },
        { content: [text(`Filler answer ${index + 1}`)] },
      ]).flat(),
    ]],
    ['attachment', [image], []],
    ['partial-length', 'Partially answered question', [{ content: [text('A partial answer at the output limit.')], stopReason: 'length' }]],
    ['hidden', 'Hidden reasoning question', [{ content: [{ type: 'thinking', thinking: '' }, text('Answer without visible process')] }]],
    ...['error', 'aborted', 'length'].map((stopReason) => [stopReason, `${stopReason} question`, [
      { content: [text('Partial explanation before the tool'), tool], stopReason: 'toolUse' },
      { content: [], stopReason, errorMessage: 'Fixture provider failed' },
    ]]),
  ];
  for (const [id, prompt, replies] of cases) {
    const timestamp = '2026-08-23T00:00:00.000Z';
    const user = { role: 'user', content: prompt, timestamp: Date.parse(timestamp) };
    const messages = [user, ...replies.map((reply) => ({
      role: 'assistant', provider: 'fixture', model: 'process', timestamp: Date.parse(timestamp),
      stopReason: 'stop', usage: usage(0, 0, 0, 0, 0), ...reply,
    }))];
    const entries = [{ type: 'session', version: 3, id: `turn-${id}`, cwd: project, timestamp },
      ...messages.map((message, index) => {
        const link = { id: `e${index}`, parentId: index ? `e${index - 1}` : null, timestamp };
        if (message.summary) {
          return { ...link, type: 'compaction', summary: message.summary, tokensBefore: message.tokensBefore, firstKeptEntryId: 'e0' };
        }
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

  async function checkHistoryFixes(mobile) {
    const width = mobile ? 375 : 1280;
    const theme = mobile ? 'dark' : 'light';
    const context = await browser.newContext({
      viewport: { width, height: 812 }, colorScheme: theme, locale: 'en-US',
      timezoneId: 'Asia/Singapore', isMobile: mobile, hasTouch: mobile,
      permissions: ['clipboard-read', 'clipboard-write'], serviceWorkers: 'block',
    });
    await context.route((url) => url.origin !== base, (route) => route.abort());
    page = await context.newPage();
    const transcript = page.locator('.transcript-rows').first();
    const group = transcript.getByRole('button', { name: /^Process details/ });
    const activate = (button) => mobile ? button.tap() : button.click();
    const open = async (id, answer) => {
      await page.goto(`${base}/?session=turn-${id}`, { waitUntil: 'domcontentloaded' });
      await expect(transcript.getByText(answer, { exact: true })).toBeVisible();
      if (mobile) await expect(page.locator('html')).toHaveClass(/\bdark\b/);
    };
    async function checkRow(row, selectors) {
      const layout = await row.evaluate((button, parts) => {
        const { left, right, top, bottom } = button.getBoundingClientRect();
        return {
          left, right, height: bottom - top, overflows: button.scrollWidth > button.clientWidth,
          children: parts.map((selector) => {
            const child = button.querySelector(selector);
            const box = child.getBoundingClientRect();
            return { left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width };
          }),
        };
      }, selectors);
      assert.ok(layout.left >= 0 && layout.right <= width && !layout.overflows && layout.height <= 38, JSON.stringify(layout));
      for (const child of layout.children) {
        assert.ok(child.width > 0 && child.left >= layout.left && child.right <= layout.right, JSON.stringify(layout));
      }
      const centers = layout.children.map(({ top, bottom }) => (top + bottom) / 2);
      assert.ok(Math.max(...centers) - Math.min(...centers) < 4, JSON.stringify(layout));
    }

    await open('steps', 'Continued to the final answer');
    await activate(group);
    const steps = group.locator('..');
    const replyRow = steps.getByRole('button', { name: /Long reasoning/ });
    const explanation = steps.getByRole('button', { name: /^先检查收到的参数/ });
    await expect(explanation).toBeVisible();
    if (!mobile) await explanation.hover();
    await expect(steps.getByTitle('Copy message')).toHaveCount(0);
    await activate(explanation);
    await expect(steps.getByTitle('Copy message')).toHaveCount(0);
    await activate(explanation);
    const replyMetrics = replyRow.locator('[data-process-step-metrics]');
    const editRow = steps.getByRole('button', { name: /edit.*sample\.txt/ });
    await expect(editRow.locator('.process-step-meta > .process-step-metric')).toHaveText('1.2s');
    await expect(steps.getByRole('button', { name: /read.*sample\.txt/ }).locator('.process-step-meta')).toHaveText('0.5s');
    for (const row of [replyRow, editRow]) {
      await checkRow(row, ['.process-step-preview', '.process-step-meta']);
      assert.ok(await row.evaluate((button) => {
        const strip = button.querySelector('.process-step-meta');
        const css = getComputedStyle(strip);
        return css.borderTopWidth === '1px' && parseFloat(css.fontSize) < parseFloat(getComputedStyle(button).fontSize)
          && strip.scrollWidth <= strip.clientWidth && strip.getBoundingClientRect().height <= 20;
      }));
    }
    if (mobile) {
      await checkRow(replyRow, ['.process-step-preview']);
      assert.ok(await replyRow.locator('.process-step-preview').evaluate((preview) => preview.clientWidth > 90));
      await expect(replyMetrics).toBeHidden();
      await activate(replyRow);
      const details = replyRow.locator('..').locator('.process-step-details-metrics');
      await expect(details).toBeVisible();
      await expect(details).toContainText(/Process fixture.*8\.4k.*1\.3k.*R133k/);
      assert.ok(await details.evaluate((el) => el.scrollWidth <= el.clientWidth));
      await expect(replyRow.locator('..').locator('.process-step-thinking')).toContainText('Long reasoning');
      await page.screenshot({ path: join(work, 'mobile-step-details.png') });
      await activate(replyRow);
    } else {
      await expect(replyMetrics).toContainText(/Process fixture.*8\.4k.*1\.3k.*R133k/);
      await checkRow(replyRow, ['.process-step-preview', '[data-process-step-metrics]']);
      assert.equal(await replyMetrics.locator(':scope > span').nth(1).evaluate((part) => getComputedStyle(part).borderInlineStartWidth), '1px');
      await expect(editRow.locator('.process-step-meta')).toContainText(/Process fixture.*R118k.*W1\.4k.*1\.2s/);
      const longModel = editRow.locator('.process-step-model');
      await expect(longModel).toHaveAttribute('title', 'Process fixture with a very long model name');
      assert.ok(await longModel.evaluate((model) => model.scrollWidth > model.clientWidth && getComputedStyle(model).textOverflow === 'ellipsis'));
      assert.ok(await editRow.evaluate((button) => {
        const step = button.closest('.process-step');
        const original = step.style.cssText;
        try {
          step.style.width = '541px';
          step.style.setProperty('--chat-font-size-offset', '10px');
          return button.scrollWidth <= button.clientWidth && button.querySelector('.process-step-preview').clientWidth > 50;
        } finally { step.style.cssText = original; }
      }));
    }
    await expect(steps.getByText('$0.2500', { exact: true })).toHaveCount(1);
    await page.screenshot({ path: join(work, `history-steps-${width}.png`) });

    await open('metrics', 'Metrics answer');
    const bubble = transcript.locator('[data-assistant-answer-bubble]');
    const answerMetrics = bubble.locator('[data-answer-metrics]');
    await expect(answerMetrics).toContainText(/Final fixture.*17.*29.*R530.*W97.*0\.0123/);
    await expect(bubble.getByText('written.txt', { exact: true })).toBeVisible();
    const checkBubble = async () => {
      const layout = await bubble.evaluate((el) => {
        const css = getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        const themeColor = document.createElement('span');
        themeColor.style.background = 'var(--assistant-bg)';
        el.append(themeColor);
        const expected = getComputedStyle(themeColor).backgroundColor;
        themeColor.remove();
        return { background: css.backgroundColor, expected, radius: css.borderTopLeftRadius, border: css.borderTopWidth, padding: css.paddingLeft, left: rect.left, right: rect.right, overflows: el.scrollWidth > el.clientWidth };
      });
      assert.equal(layout.background, layout.expected);
      assert.equal(layout.border, '1px');
      assert.equal(layout.radius, '12px');
      assert.equal(layout.padding, '14px');
      assert.ok(layout.left >= 0 && layout.right <= width && !layout.overflows, JSON.stringify(layout));
    };
    await checkBubble();
    const timestamp = bubble.locator('[data-answer-time]');
    await expect(timestamp).toContainText(/08:00\s*AM/);
    const copy = bubble.getByTitle('Copy message');
    await expect(copy).toHaveCount(1);
    assert.ok(await timestamp.evaluate((el) => el.getBoundingClientRect().right <= el.closest('[data-assistant-answer-bubble]').getBoundingClientRect().right));
    assert.equal(await answerMetrics.evaluate((el) => getComputedStyle(el).whiteSpace), 'nowrap');
    if (!mobile) {
      await bubble.hover();
      await copy.click();
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'Metrics answer');
    }
    await page.screenshot({ path: join(work, `history-answer-${width}.png`) });
    await page.goto(`${base}/?session=turn-image`, { waitUntil: 'domcontentloaded' });
    const image = bubble.getByRole('img', { name: 'Assistant response image' });
    await expect(image).toBeVisible();
    await expect.poll(() => image.evaluate((el) => el.naturalWidth)).toBeGreaterThan(0);
    await checkBubble();

    await open('summary', 'Answer after compaction');
    await expect(group).toContainText('3 messages');
    await activate(group);
    const summary = group.locator('..').locator('.compaction-row__toggle');
    await expect(summary).toContainText(/compaction.*08:00.*Conversation compacted.*511,337/);
    await checkRow(summary, ['.compaction-row__label', '.compaction-row__time', '.process-step-preview', '.compaction-row__tokens']);
    for (const part of ['.process-step-preview', '.compaction-row__tokens']) {
      const dimensions = await summary.locator(part).evaluate((el) => ({ width: el.clientWidth, scrollWidth: el.scrollWidth }));
      assert.ok(dimensions.width >= dimensions.scrollWidth, `${width}px ${part}: ${JSON.stringify(dimensions)}`);
    }
    await page.screenshot({ path: join(work, `history-compaction-${width}.png`) });
    if (mobile) await summary.tap(); else await summary.press('Enter');
    const summaryBody = summary.locator('..').locator('.process-step-body');
    await expect(summaryBody.getByText('Compaction kept the important details.')).toBeVisible();
    await activate(summaryBody.locator('summary'));
    await expect(summaryBody.getByText('sample.txt', { exact: true })).toBeVisible();
    await expect(summaryBody.getByText('changed.txt', { exact: true })).toBeVisible();
    await page.reload();
    await expect(summary).toHaveAttribute('aria-expanded', 'true');
    await activate(summary);
    await expect(summaryBody).toHaveCount(0);
    await activate(group);
    await open('standalone-summary', 'Answer before manual compaction');
    await expect(group).toHaveCount(0);
    await expect(transcript.locator('.compaction-row__tokens')).toHaveCount(0);

    await open('notification', 'Parent answer before child completion');
    await expect(transcript.getByText('Parent picked up the notification', { exact: true })).toBeVisible();
    await expect(group).toContainText('2 messages');
    await activate(group);
    const completion = group.locator('..').getByRole('button', { name: /Child finished independently/ });
    await expect(completion).toHaveCount(1);
    await activate(completion);
    await expect(group.locator('..').locator('.markdown-custom-message')).toContainText('Child finished independently');
    await activate(group.locator('..').getByRole('button', { name: 'View sub-agent work in side panel' }));
    await expect(page.getByText('Child reply', { exact: true })).toBeVisible();
    await open('late-child', 'Answer before the late child');
    await expect(group).toContainText('1 message');
    await activate(group);
    await expect(group.locator('..').getByRole('button', { name: /Later child finished separately/ })).toBeVisible();
    await expect(transcript.getByText('Hidden child marker', { exact: true })).toHaveCount(0);
    if (!mobile) {
      for (const phrase of ['Compaction kept the important details', 'changed.txt', 'Child finished independently']) {
        const toggle = page.getByRole('button', { name: 'Search conversations', exact: true });
        if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
        await page.getByRole('searchbox', { name: 'Search all conversations...' }).fill(`"${phrase}"`);
        await page.getByRole('button', { name: new RegExp(`(Compaction between tools|Parent question).*${phrase}`) }).click();
        const hit = transcript.getByText(phrase === 'Compaction kept the important details' ? `${phrase}.` : phrase, { exact: true });
        const detail = hit.and(transcript.locator('.process-step-body *, .markdown-custom-message *'));
        await expect(detail).toBeInViewport();
      }
    }
    mark(`PASS ${width}px ${theme}: reply metrics, text/image bubbles, compaction layout and persistence, parent notifications and follow-up`);
    await context.close();
  }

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
  if (process.argv.includes('--history-fixes')) {
    for (const mobile of [false, true]) {
      await checkHistoryFixes(mobile);
    }
    return;
  }
  const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1280, height: 800 }, colorScheme: 'light', permissions: ['clipboard-read', 'clipboard-write'] });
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
  const mainTranscript = page.locator('.transcript-rows').first();
  const group = mainTranscript.getByRole('button', { name: /^Process details/ });
  let releasePrompt;
  const promptGate = new Promise((resolve) => { releasePrompt = resolve; });
  await page.route(/\/api\/agent\/[^/?]+$/, async (route) => {
    if (route.request().method() === 'POST' && route.request().postDataJSON()?.type === 'prompt') await promptGate;
    await route.continue();
  });
  await page.locator('fieldset input[type="file"]').setInputFiles({
    name: 'sample.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64'),
  });
  const composerImages = composer.locator('xpath=ancestor::fieldset').locator('img[src^="blob:"], img[src^="data:image/png;base64,"]');
  await expect(composerImages).toBeVisible();
  await composer.fill('Inspect the isolated sample');
  await composer.press('Enter');
  try {
    await expect(group).toContainText('Sending');
    const promptRow = page.locator('.transcript-rows > div').filter({ hasText: 'Inspect the isolated sample' });
    await expect(promptRow.getByText('Inspect the isolated sample', { exact: true })).toBeVisible();
    const attachment = promptRow.locator('img[src^="data:image/png;base64,"]');
    await expect(attachment).toBeVisible();
    await expect.poll(() => attachment.evaluate((img) => img.naturalWidth)).toBeGreaterThan(0);
    assert.equal(completions.length, 0);
  } finally { releasePrompt(); }
  await expect.poll(() => completions.length).toBe(1);
  const modelPrompt = completions[0].messages.findLast((message) => message.role === 'user');
  assert.ok(Array.isArray(modelPrompt?.content), 'The model prompt contains multipart content');
  const modelImage = modelPrompt.content.find((part) => part.type === 'image_url');
  assert.match(modelImage?.image_url.url ?? '', /^data:image\/[^;]+;base64,[A-Za-z0-9+/]+=*$/, 'The SDK passes the image to the model after normalization');
  mark('PASS 1280×800 light: a real image attachment renders with the optimistic prompt during Sending and reaches the model');
  await expect(group).toContainText('Waiting for model');
  const count = group.getByTitle('Estimated token count while streaming');
  const rate = group.getByText(/\d+\.\d t\/s/);
  await expect(count).toHaveCount(0);
  await expect(rate).toHaveCount(0);
  const pending = group.locator('..').locator('.process-pending-activity');
  await expect(group).toHaveAttribute('aria-expanded', 'false');
  await expect(pending).toHaveCount(0);
  await group.click();
  await expect(pending).toHaveText(/Waiting for model/);
  await expect(pending).toBeVisible();
  mark('PASS 1280×800 light: new Agent starts folded and mirrors the waiting phase when opened');
  const first = completions[0];
  first.send({ role: 'assistant', reasoning_content: 'Inspecting the fixture internally' });
  await expect(group).toContainText('Thinking');
  await expect(group.getByText('Process fixture', { exact: true })).toBeVisible();
  await expect(count).toHaveText('8');
  await expect(rate).toHaveCount(0);
  await expect(pending).toHaveCount(0);
  const reasoning = group.locator('..').getByRole('button', { name: /Inspecting the fixture internally/ });
  await expect(reasoning).toHaveAttribute('aria-expanded', 'false');
  await reasoning.click();
  await expect(reasoning).toHaveAttribute('aria-expanded', 'true');
  await expect(group.locator('..').locator('.process-step-thinking')).toContainText('Inspecting the fixture internally');
  await group.click();
  await expect(group).toHaveAttribute('aria-expanded', 'false');
  first.send({ content: 'I will read the sample.' });
  await expect(group).toContainText('Replying');
  const transcript = mainTranscript;
  const preface = transcript.getByText('I will read the sample.', { exact: true });
  await expect(preface).toHaveCount(1);
  await expect(preface).toBeVisible();
  await expect(group).toHaveAttribute('aria-expanded', 'false');
  await expect(count).toHaveText('14');
  await expect(rate).toBeVisible();
  await expect(transcript.getByTitle('Estimated token count while streaming')).toHaveCount(1);
  const desktopCount = await count.boundingBox();
  const previewSuffix = ` ${'宽'.repeat(125)} ${'long preview '.repeat(10)}`;
  first.send({ content: previewSuffix });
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
  const earlierProse = body.getByRole('button', { name: /I will read the sample\./ });
  await expect(earlierProse).toHaveAttribute('aria-expanded', 'false');
  await earlierProse.press('Enter');
  await expect(earlierProse).toBeFocused();
  await expect(earlierProse).toHaveAttribute('aria-expanded', 'true');
  await expect(body.locator('.markdown-body').getByText(`I will read the sample.${previewSuffix.trimEnd()}`, { exact: true })).toBeVisible();
  await earlierProse.press('Space');
  await expect(earlierProse).toHaveAttribute('aria-expanded', 'false');
  const preparing = body.getByRole('button', { name: /read.*Generating parameters/ });
  await expect(preparing).toHaveAttribute('aria-expanded', 'false');
  await expect(preparing.locator('.sidebar-spin')).toBeVisible();
  await expect(pending).toHaveCount(0);
  await preparing.click();
  await expect(body.getByText(/sample\.txt/)).toBeVisible();
  await preparing.click();
  await expect(body.getByText('Read result from the isolated project')).toHaveCount(0);
  first.send({ tool_calls: [{ index: 0, function: { arguments: '"}' } }] });
  first.finish('tool_calls');
  await expect.poll(() => completions.length).toBe(2);
  await expect(group).toContainText('Waiting for model');
  await expect(count).toHaveCount(0);
  await expect(rate).toHaveCount(0);
  await expect(group).toHaveAttribute('aria-expanded', 'true');
  await expect(pending).toContainText('Waiting for model');
  assert.ok(await pending.evaluate((row) => row === row.parentElement.lastElementChild));
  await page.screenshot({ path: join(work, 'waiting-after-tool.png') });
  await body.getByRole('button', { name: /read.*sample\.txt/ }).click();
  await expect(body.getByText('Read result from the isolated project', { exact: true })).toBeVisible();
  const final = completions[1];
  final.send({ role: 'assistant', content: 'The sample was read.' });
  await expect(group).toContainText('Replying');
  await expect(pending).toHaveCount(0);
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
  await expect(parallelGroup).toHaveAttribute('aria-expanded', 'false');
  await parallelGroup.click();
  const firstCall = parallelBody.getByRole('button', { name: /^Running.*fixture_step.*first/i });
  const secondCall = parallelBody.getByRole('button', { name: /^Running.*fixture_step.*second/i });
  try {
    await expect(firstCall).toBeVisible();
    await expect(firstCall).toHaveAttribute('aria-expanded', 'false');
    await expect(firstCall.locator(':scope > :first-child .sidebar-spin')).toBeVisible();
    await expect(parallelBody.locator('.process-pending-activity')).toHaveCount(0);
    await expect(secondCall).toBeVisible();
    await firstCall.click();
    await expect(parallelBody.getByText('Progress from first', { exact: true })).toBeVisible();
    await expect(parallelBody.getByText('Progress from second', { exact: true })).toHaveCount(0);
    await writeFile(join(project, 'first.release'), '');
    await expect(parallelBody.getByRole('button', { name: /^Failed.*fixture_step.*first/i })).toBeVisible();
    await expect(secondCall).toBeVisible();
    await expect(parallelGroup).toContainText('1 of 2 tools finished');
    await expect(parallelBody.locator('.process-tool-status[data-status="failed"] circle')).toBeVisible();
    await page.screenshot({ path: join(work, 'parallel-status.png') });
    await expect(parallelBody.getByText(/Partial output from first/)).toBeVisible();
    await expect(parallelBody.getByText(/Failure from first/)).toBeVisible();
    await expect(parallelBody.getByText(/Partial output from first/)).toHaveCount(1);
    const secondClock = secondCall.getByText(/^\d+\.\d+s$/);
    await expect(secondClock).toBeVisible();
    const clockBefore = await secondClock.innerText();
    await expect(secondClock).not.toHaveText(clockBefore);
    await checkRepair('expanded group shows one clock per call', () => expect(parallelBody.getByText(/^\d+\.\d+s$/)).toHaveCount(2));
    await parallelGroup.click();
    await expect(parallelGroup.getByText(/^\d+\.\d+s$/)).toBeVisible();
    await parallelGroup.click();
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
  const completedSecond = parallelBody.getByRole('button', { name: /^Complete.*fixture_step.*second/i });
  await expect(completedSecond).toHaveAttribute('aria-expanded', 'false');
  await completedSecond.click();
  await expect(parallelBody.getByText('Result from second', { exact: true })).toBeVisible();
  await completedSecond.click();
  await parallelGroup.click();
  mark('PASS 1280×800 light: two real tools run in parallel, show their own progress, and one failure preserves the other call and final answer');

  await composer.fill('Ask via the isolated tool card');
  await composer.press('Enter');
  await expect.poll(() => completions.length).toBe(5);
  const blocked = completions[4];
  const activeGroup = group.last();
  await expect(activeGroup).toHaveAttribute('aria-expanded', 'false');
  blocked.send({ tool_calls: [{ index: 0, id: 'call_choice', type: 'function', function: { name: 'process_choice', arguments: '{}' } }] });
  blocked.finish('tool_calls');
  await expect(activeGroup).toHaveAttribute('aria-expanded', 'false');
  await expect(activeGroup).toContainText('process_choice');
  const choice = page.frameLocator('iframe[title="process_choice"]').getByRole('button', { name: 'Answer the waiting tool' });
  await expect(choice).toBeVisible();
  await checkRepair('folded group identifies blocking tool-card input', () => expect(activeGroup).toContainText('Waiting for your response'));
  await choice.click();
  await expect.poll(() => completions.length).toBe(6);
  assert.match(JSON.stringify(completions[5].messages), /Choice received: selected/);
  completions[5].send({ role: 'assistant', content: 'The waiting tool resumed.' });
  completions[5].finish();
  await expect(transcript.getByText('The waiting tool resumed.', { exact: true })).toBeVisible();
  await expect(activeGroup).toHaveAttribute('aria-expanded', 'false');
  mark('PASS 1280×800: the real blocking tool card accepts an answer while its process stays folded');

  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0);
  const toolMetric = activeGroup.getByText('1 tool call', { exact: true });
  await expect(toolMetric).toBeVisible();
  const groupsBeforeManual = await group.count();
  await composer.fill('!fixture-manual');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByText('Manual fixture output before exit', { exact: true })).toBeVisible();
  await expect(page.getByText('Manual fixture command finished', { exact: true })).toHaveCount(0);
  await expect(activeGroup).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByText(/fixture-manual/).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0);
  const manualResult = transcript.getByRole('button', { name: 'bash fixture-manual', exact: true });
  await expect(manualResult).toHaveAttribute('aria-expanded', 'false');
  await manualResult.click();
  await expect(transcript.getByText(/Manual fixture command finished/)).toBeVisible();
  await expect(group).toHaveCount(groupsBeforeManual);
  await expect(toolMetric).toBeVisible();
  mark('PASS 1280×800: a manual ! command streams independently and leaves the folded Agent tool count unchanged');

  await checkExtensionDialogs(page, work, 1280);
  await expect(activeGroup).toHaveAttribute('aria-expanded', 'false');
  mark('PASS 1280×800: ordinary dialogs and the long-lived card operate with the Agent process folded');
  for (const [command, title, result] of [
    ['/process-confirmations', 'First process confirmation', 'Confirmation results: true, false'],
    ['/e2e-dialog input', 'E2E input', 'E2E input result: Typed response'],
    ['/e2e-dialog editor', 'E2E editor', 'E2E editor result: Edited response'],
  ]) {
    await composer.fill(command);
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: title, exact: true });
    await expect(dialog).toBeVisible();
    const waitingGroup = group.filter({ hasText: 'Waiting for your response' });
    await expect(waitingGroup).toBeVisible();
    await dialog.getByRole('button', { name: 'Collapse', exact: true }).click();
    if (await waitingGroup.getAttribute('aria-expanded') === 'true') await waitingGroup.click();
    await page.getByRole('button', { name: new RegExp(`Awaiting response.*${title}`) }).click();
    await expect(waitingGroup).toHaveAttribute('aria-expanded', 'false');
    if (command === '/process-confirmations') {
      await expect(dialog.getByText('+1 more', { exact: true })).toBeVisible();
      await dialog.getByRole('button', { name: 'Confirm', exact: true }).click();
      const second = page.getByRole('dialog', { name: 'Second process confirmation', exact: true });
      await expect(second).toBeVisible();
      await expect(waitingGroup).toHaveAttribute('aria-expanded', 'false');
      await second.getByRole('button', { name: 'Cancel', exact: true }).click();
    } else {
      const field = dialog.getByRole('textbox');
      const editor = title === 'E2E editor';
      await field.fill(editor ? 'Edited response' : 'Typed response');
      await field.press(editor ? 'Control+Enter' : 'Enter');
    }
    await expect(dialog).toBeHidden();
    await expect(page.getByText(result, { exact: true })).toBeVisible();
    await expect(waitingGroup).toHaveCount(0);
  }
  mark('PASS 1280×800: concurrent confirmations resolve in order, and text input and editor submit, with the Agent group folded');

  await composer.fill('/compact');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  const stopCompaction = page.getByRole('button', { name: 'Stop compaction', exact: true }).first();
  await expect(stopCompaction).toBeVisible();
  await expect.poll(() => completions.length).toBe(7);
  await composer.fill('Follow up after this compaction');
  await composer.press('Alt+Enter');
  await expect(page.locator('fieldset').getByText('Follow up after this compaction', { exact: true })).toBeVisible();
  await expect(page.locator('fieldset').getByText('Follow-up', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Recall to input' }).click();
  await expect(composer).toHaveValue('Follow up after this compaction');
  await expect(activeGroup).toHaveAttribute('aria-expanded', 'false');
  await stopCompaction.click();
  await expect(page.getByRole('status').filter({ hasText: 'Compaction cancelled' })).toBeVisible();
  await expect(stopCompaction).toHaveCount(0);
  mark('PASS 1280×800: queue and recall during actual SDK compaction, then cancel and restore the composer');

  await composer.fill('/compact');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect.poll(() => completions.length).toBe(8);
  completions[7].send({ role: 'assistant', content: 'Fixture summary of prior context.' });
  completions[7].finish();
  await expect(stopCompaction).toHaveCount(0);
  await expect(page.locator('fieldset').getByText(/Compacted .*tokens/)).toBeVisible();
  const summary = transcript.getByRole('button', { name: 'Conversation compacted' });
  await summary.click();
  await expect(transcript.getByText('Fixture summary of prior context.', { exact: true })).toBeVisible();
  mark('PASS 1280×800: SDK compaction saves the summary and shows the independent transcript entry');

  await composer.fill('Recover from an isolated tool failure');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect.poll(() => completions.length).toBe(9);
  const failing = completions[8];
  failing.send({ role: 'assistant', content: 'Checking a missing file.' });
  failing.send({ tool_calls: [
    { index: 0, id: 'call_missing', type: 'function', function: { name: 'read', arguments: '{"path":"missing.txt"}' } },
    { index: 1, id: 'call_throws', type: 'function', function: { name: 'fixture_step', arguments: '{"label":"throws"}' } },
  ] });
  failing.finish('tool_calls');
  await expect.poll(() => completions.length).toBe(10);
  assert.match(JSON.stringify(completions[9].messages), /ENOENT|not found|no such file/i);
  completions[9].send({ role: 'assistant', content: 'The tool failed, so I continued without the file.' });
  completions[9].finish();
  await expect(transcript.getByText('The tool failed, so I continued without the file.', { exact: true })).toBeVisible();
  await expect(group.last()).toHaveAttribute('aria-expanded', 'false');
  await group.last().click();
  await group.last().locator('..').getByRole('button', { name: /read.*missing\.txt/ }).click();
  await expect(group.last().locator('..').getByText(/ENOENT|not found|no such file/i)).toBeVisible();
  const threw = group.last().locator('..').getByRole('button', { name: /^Failed.*fixture_step.*throws/i });
  await threw.click();
  const thrownStep = threw.locator('xpath=../..');
  await expect(thrownStep.getByText(/Fixture really threw/)).toBeVisible();
  await checkRepair('canonical failure shows only the latest progress on its own call', async () => {
    await expect(thrownStep.getByText(/Latest output before throw/)).toBeVisible();
    await expect(thrownStep.getByText(/Progress from throws/)).toHaveCount(0);
    await expect(group.last().locator('..').getByText(/Latest output before throw/)).toHaveCount(1);
  });
  mark('PASS 1280×800: the failing tool retains its error while the same run proceeds to an answer');

  // Exercise a reconnect in a separate turn so its catch-up cannot affect the tool/fold proof.
  const sessionHref = await page.getByRole('link', { name: /Inspect the isolated sample/ }).getAttribute('href');
  const sessionId = new URL(sessionHref, base).searchParams.get('session');
  const selected = await context.request.post(`${base}/api/agent/${sessionId}`, { data: { type: 'set_model', provider: 'fixture', modelId: 'final' } });
  assert.ok(selected.ok());
  await composer.fill('Stream another response');
  await composer.press('Enter');
  await expect.poll(() => completions.length).toBe(11);
  const reconnectReply = completions[10];
  const liveRow = group.last();
  const liveRate = liveRow.getByText(/\d+\.\d t\/s/);
  const liveCount = liveRow.getByTitle('Estimated token count while streaming');
  reconnectReply.send({ role: 'assistant', content: 'A separate reply streams slowly.' });
  await expect(liveRow.getByText('Final fixture', { exact: true })).toBeVisible();
  await expect(liveCount).toHaveText('8');
  await expect(liveRate).toHaveCount(0);
  await expect(liveRate).toBeVisible();
  await expect(liveRow).toHaveAttribute('aria-expanded', 'false');
  await liveRow.click();
  await expect(liveRow).toHaveAttribute('aria-expanded', 'true');
  await liveRow.click();
  await expect(liveRow).toHaveAttribute('aria-expanded', 'false');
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
    await expect(liveRow).toHaveAttribute('aria-expanded', 'false');
  } finally { allowReconnect(); }
  await expect.poll(() => page.evaluate(() => window.latestAgentEventSource.readyState)).toBe(1);
  await expect(liveCount).toHaveText('8');
  await expect(liveRate).toHaveCount(0);
  await expect(liveRate).toBeVisible();
  await expect(liveRow).toHaveAttribute('aria-expanded', 'false');
  mark('PASS live reconnect: manual fold stays closed during interruption and real SSE replay; rate acquires a fresh baseline');
  const liveProse = transcript.getByText('A separate reply streams slowly.', { exact: true });
  await expect(liveProse).toBeVisible();
  reconnectReply.send({ reasoning_content: 'Reasoning after the visible answer began' });
  await expect(liveRow).toContainText('Thinking');
  await checkRepair('later thinking leaves streamed prose visible', () => expect(liveProse).toBeVisible());
  await composer.fill('Steer the gated reply');
  await page.getByRole('button', { name: 'Steer', exact: true }).click();
  await composer.fill('Follow up on the gated reply');
  await composer.press('Alt+Enter');
  const queue = page.locator('fieldset').filter({ has: page.getByRole('button', { name: 'Recall to input' }) });
  await expect(queue.getByText('Steer the gated reply', { exact: true })).toBeVisible();
  await expect(queue.getByText('Follow up on the gated reply', { exact: true })).toBeVisible();
  await queue.getByRole('button', { name: 'Recall to input' }).click();
  await expect(composer).toHaveValue(/Steer the gated reply\s+Follow up on the gated reply/);
  await expect(queue).toHaveCount(0);
  mark('PASS 1280×800: simultaneous steering and follow-up appear in the composer queue and can be recalled');

  await composer.fill('Ask independently in the side chat');
  await page.getByRole('button', { name: 'Side chat', exact: true }).click();
  const sideTab = page.getByRole('tab', { name: 'Side chat', exact: true });
  await expect(sideTab).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByText('Side chat starts here', { exact: true })).toBeVisible();
  await expect.poll(() => completions.length).toBe(12);
  assert.match(JSON.stringify(completions[11].messages.at(-1)), /Ask independently in the side chat/);
  completions[11].send({ role: 'assistant', content: 'Answer from the independent side chat.' });
  completions[11].finish();
  await expect(page.getByText('Answer from the independent side chat.', { exact: true })).toBeVisible();
  await expect(liveRow).toHaveAttribute('aria-expanded', 'false');
  await expect(liveCount).toBeVisible();
  await sideTab.getByRole('button', { name: /^Close / }).click();
  await expect(sideTab).toHaveCount(0);
  mark('PASS 1280×800: Side chat opens and answers while the original live Agent group stays folded');
  const stop = page.getByRole('button', { name: 'Stop', exact: true });
  await stop.click();
  await expect(liveRate).toHaveCount(0);
  await expect(liveCount).toHaveCount(0);
  reconnectReply.finish();
  await expect(stop).toHaveCount(0);
  mark('PASS live stop: count and rate clear after stopping the active reply');

  await composer.fill('Exercise provider retry exhaustion');
  await composer.press('Enter');
  await expect.poll(() => completions.length).toBe(13);
  completions[12].finish('error');
  const retryBanner = page.getByText(/Retrying \(1\/1\)/);
  await expect(retryBanner).toBeVisible();
  await expect.poll(() => completions.length).toBe(14);
  await expect(retryBanner).toHaveCount(0);
  completions[13].finish('network_error');
  await expect(transcript.getByText(/provider finish_reason: network_error/i)).toBeVisible();
  await expect(retryBanner).toHaveCount(0);
  await expect(stop).toHaveCount(0);
  assert.equal(completions.length, 14);
  mark('PASS 1280×800: real SDK backoff displays the retry, restarting clears it, and exhaustion shows the provider error');

  await expect(group.first()).toHaveAttribute('aria-expanded', 'false');
  await userRow.hover();
  await userRow.getByRole('button', { name: 'New session', exact: true }).click();
  await expect.poll(() => {
    const forkId = new URL(page.url()).searchParams.get('session');
    return Boolean(forkId && forkId !== sessionId);
  }).toBe(true);
  await expect(composer).toHaveValue('Inspect the isolated sample');
  await expect(composerImages).toBeVisible();
  await expect(transcript.getByText('The sample was read.', { exact: true })).toHaveCount(0);
  mark('PASS 1280×800: New session on a prompt above a folded group restores its text and attachment in an independent draft');

  await page.locator(`a[href="${sessionHref}"]`).click();
  await expect.poll(() => new URL(page.url()).searchParams.get('session')).toBe(sessionId);
  await expect(group.first()).toHaveAttribute('aria-expanded', 'false');
  const branchPrompt = transcript.getByText('Run two isolated tools', { exact: true }).locator('xpath=ancestor::div[@data-entry-id][1]');
  await branchPrompt.hover();
  await branchPrompt.getByRole('button', { name: 'Edit from here', exact: true }).click();
  await expect(composer).toHaveValue('Run two isolated tools');
  await expect(group.first()).toHaveAttribute('aria-expanded', 'false');
  await composer.fill('Use the edited prompt in a new branch');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect.poll(() => completions.length).toBe(15);
  assert.match(JSON.stringify(completions[14].messages.at(-1)), /Use the edited prompt in a new branch/);
  completions[14].send({ role: 'assistant', content: 'Answer in the edited branch.' });
  completions[14].finish();
  await expect(transcript.getByText('Answer in the edited branch.', { exact: true })).toBeVisible();
  await expect(transcript.getByText('Parallel experiment finished.', { exact: true })).toHaveCount(0);
  assert.equal(new URL(page.url()).searchParams.get('session'), sessionId);
  await expect(group.first()).toHaveAttribute('aria-expanded', 'false');
  mark('PASS 1280×800: Edit from here sends a new branch in the same session while the preceding process stays folded');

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
  const switchSession = async (id) => {
    const link = page.locator(`a[href*="session=turn-${id}"]`);
    if (!(await link.isVisible())) await page.getByRole('button', { name: /^Show more/ }).click();
    await link.click();
  };
  await switchSession('reading');
  const readingGroups = page.getByRole('button', { name: /^Process details/ });
  const firstGroup = readingGroups.nth(0);
  const secondGroup = readingGroups.nth(1);
  const firstSteps = firstGroup.locator('..');
  const secondSteps = secondGroup.locator('..');
  const firstStep = firstSteps.getByRole('button', { name: /Unique nested search phrase/ });
  const secondStep = secondSteps.getByRole('button', { name: /Second process paragraph/ });
  await firstGroup.click();
  await firstStep.click();
  await firstStep.click();
  await firstGroup.click();
  await expect(firstGroup).toHaveAttribute('aria-expanded', 'false');
  await secondGroup.click();
  await secondStep.click();
  await expect(secondStep).toHaveAttribute('aria-expanded', 'true');
  await page.getByText('Last reading answer', { exact: true }).scrollIntoViewIfNeeded();
  await expect(firstGroup).not.toBeInViewport();
  const searchToggle = page.getByRole('button', { name: 'Search conversations', exact: true });
  await searchToggle.click();
  await page.getByRole('searchbox', { name: 'Search all conversations...' }).fill('Unique nested search phrase');
  await page.getByRole('button', { name: /Reading position fixture.*Unique nested search phrase/ }).click();
  const searchHit = firstSteps.locator('[data-message-text]').filter({ hasText: 'Unique nested search phrase.' });
  await expect(firstGroup).toHaveAttribute('aria-expanded', 'true');
  await expect(firstStep).toHaveAttribute('aria-expanded', 'true');
  await expect(searchHit).toBeInViewport();
  const highlightedHit = await searchHit.evaluate((element) => {
    let scroller = element.parentElement;
    while (getComputedStyle(scroller).overflowY !== 'auto') scroller = scroller.parentElement;
    return { highlighted: element.getAnimations().length > 0, offset: Math.round(element.getBoundingClientRect().top - scroller.getBoundingClientRect().top) };
  });
  assert.deepEqual(highlightedHit, { highlighted: true, offset: 16 });
  await expect(firstSteps.getByRole('button', { name: /Before the indexed block/ })).toHaveAttribute('aria-expanded', 'false');
  await searchToggle.click();
  await expect(page.locator('.transcript-rows > [data-entry-id="e6"]')).toHaveCount(1);
  const measure = (action, entryId, offset) => page.locator('.transcript-rows').evaluate((rows, options) => {
    let scroller = rows.parentElement;
    while (getComputedStyle(scroller).overflowY !== 'auto') scroller = scroller.parentElement;
    const row = rows.querySelector(`:scope > [data-entry-id="${options.entryId}"]`);
    if (options.action === 'anchor') scroller.scrollTop += row.getBoundingClientRect().top - scroller.getBoundingClientRect().top - options.offset;
    if (options.action === 'tail') scroller.scrollTop = scroller.scrollHeight;
    return {
      offset: Math.round(row.getBoundingClientRect().top - scroller.getBoundingClientRect().top),
      tailGap: Math.round(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop),
    };
  }, { action, entryId, offset });
  mark(`PASS nested search: assistant entry e1, block 2 opens the group and step and highlights the text at ${highlightedHit.offset}px`);
  await firstGroup.click();
  await expect(firstGroup).toHaveAttribute('aria-expanded', 'false');
  await measure('anchor', 'e6', -31);
  const anchored = await measure('read', 'e6');
  assert.equal(anchored.offset, -31);
  await switchSession('tool');
  await expect(transcript.getByText('Tool question', { exact: true })).toBeVisible();
  await expect(readingGroups).toHaveCount(1);
  await expect(firstGroup).toHaveAttribute('aria-expanded', 'false');
  await switchSession('reading');
  const checkAnchoredReading = async () => {
    await expect(firstGroup).toHaveAttribute('aria-expanded', 'false');
    await expect(secondGroup).toHaveAttribute('aria-expanded', 'true');
    await expect(secondStep).toHaveAttribute('aria-expanded', 'true');
    await expect.poll(async () => (await measure('read', 'e6')).offset).toBe(anchored.offset);
  };
  await checkAnchoredReading();
  await page.reload({ waitUntil: 'domcontentloaded' });
  await checkAnchoredReading();
  mark(`PASS switch and reload: e6 restored at ${anchored.offset}px, first group folded and second group and step expanded`);
  await measure('tail', 'e6');
  await switchSession('plain');
  await expect(page.getByText('Plain answer', { exact: true })).toBeVisible();
  await switchSession('reading');
  await expect.poll(async () => (await measure('read', 'e6')).tailGap).toBeLessThanOrEqual(1);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect.poll(async () => (await measure('read', 'e6')).tailGap).toBeLessThanOrEqual(1);
  mark('PASS switch and reload: tail remains within 1px of the scroll end');
  const olderPages = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname === '/api/sessions/turn-paged-search/context' && url.searchParams.has('before')) olderPages.push(url.searchParams.get('tail'));
  });
  await searchToggle.click();
  await page.getByRole('searchbox', { name: 'Search all conversations...' }).fill('Unique older process search phrase');
  await expect(page.getByRole('button', { name: /Paged search fixture.*Unique older process search phrase/ })).toBeVisible();
  await page.getByRole('button', { name: /Paged search fixture.*Unique older process search phrase/ }).click();
  const olderHit = page.locator('[data-entry-id="e1"] [data-message-text]').filter({ hasText: 'Unique older process search phrase.' });
  await expect(olderHit).toBeInViewport();
  assert.ok(await olderHit.evaluate((element) => element.getAnimations().length > 0));
  assert.deepEqual(olderPages, ['200']);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(olderHit).toBeInViewport();
  mark('PASS paged search: one existing 200-entry fetch resolves e1 block 1, and reload restores the revealed historical position');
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
  const steps = await openHistory('steps');
  await historyGroup.tap();
  const stepList = historyGroup.locator('..');
  const english = stepList.getByRole('button', { name: /Long reasoning/ });
  const chinese = stepList.getByRole('button', { name: /先检查收到的参数/ });
  const read = stepList.getByRole('button', { name: /read.*sample\.txt/ });
  const failed = stepList.getByRole('button', { name: /failed.*bash.*short/i });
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
  await expect(parentTranscript.getByText('Parent answer before child completion', { exact: true })).toBeVisible();
  await expect(parentTranscript.getByText('Parent picked up the notification', { exact: true })).toBeVisible();
  const notificationGroup = parentTranscript.getByRole('button', { name: /^Process details/ });
  await expect(notificationGroup).toHaveAttribute('aria-expanded', 'false');
  await notificationGroup.tap();
  await expect(notificationGroup).toHaveAttribute('aria-expanded', 'true');
  const childNotification = notificationGroup.locator('..').getByRole('button', { name: /Child finished independently/ });
  await expect(childNotification).toHaveAttribute('aria-expanded', 'false');
  const openChild = notificationGroup.locator('..').getByRole('button', { name: 'View sub-agent work in side panel' });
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
  await expect(historyGroup).toHaveAttribute('aria-expanded', 'false');
  await historyGroup.tap();
  await expect(historyGroup).toContainText('1 tool call');
  await expect(historyGroup).not.toContainText(/took|\$|t\/s/);
  await expect(historyGroup.locator('..').getByRole('button', { name: /read.*sample\.txt/ })).toBeVisible();
  for (const [id, notice] of [['error', /Fixture provider failed/], ['aborted', 'Stopped'], ['length', /output limit was reached/i]]) {
    const history = await openHistory(id);
    await expect(historyGroup).toHaveAttribute('aria-expanded', 'false');
    await expect(history.getByText(notice, { exact: typeof notice === 'string' })).toBeVisible();
    await historyGroup.tap();
    const explanation = historyGroup.locator('..').getByRole('button', { name: /Partial explanation before the tool/ });
    await expect(explanation).toHaveAttribute('aria-expanded', 'false');
    await expect(explanation.getByText('Partial explanation before the tool', { exact: true })).toBeVisible();
    await expect(history.getByText(notice, { exact: typeof notice === 'string' })).toBeVisible();
    await expect(history.getByRole('button', { name: 'Compact context', exact: true })).toHaveCount(id === 'length' ? 1 : 0);
  }
  for (const [severity, notice] of [['error', /Interrupted while generating edit/], ['aborted', 'Stopped']]) {
    const history = await openHistory(`unrun-${severity}`);
    await expect(historyGroup).toHaveAttribute('aria-expanded', 'false');
    await historyGroup.tap();
    const edit = history.getByRole('button', { name: /edit.*unrun\.txt/ });
    await checkRepair(`${severity}: unexecuted edit reports it did not run`, () => expect(edit.getByRole('img', { name: 'Did not run' })).toBeVisible());
    await edit.click();
    await checkRepair(`${severity}: expanded edit has arguments and one interruption notice`, async () => {
      const editStep = edit.locator('xpath=../..');
      await expect(editStep.getByText('Before the edit', { exact: true })).toBeVisible();
      await expect(editStep.getByText(/Old text|oldText/i)).toBeVisible();
      await expect(history.getByText(notice, { exact: typeof notice === 'string' })).toHaveCount(1);
    });
  }
  const noticeOnly = await openHistory('notice-duration');
  await expect(noticeOnly.getByText(/cache miss/i)).toBeVisible();
  await expect(historyGroup).toHaveCount(0);
  await checkRepair('duration stays with the answer when only notices precede it', () => expect(noticeOnly.getByText('took 7s', { exact: true })).toBeVisible());
  const partialLength = await openHistory('partial-length');
  await expect(partialLength.getByText('A partial answer at the output limit.', { exact: true })).toBeVisible();
  await expect(partialLength.getByRole('button', { name: 'Compact context', exact: true })).toHaveCount(0);
  mark('PASS 375×812 dark: disclosure and history regressions, error, stop, truncation with partial content, and conditional recovery');
  await openHistory('image');
  const mobileComposer = page.locator('textarea.chat-input-textarea');
  await mobileComposer.fill('/e2e-dialog select');
  await page.getByRole('button', { name: 'Send', exact: true }).tap();
  await page.getByRole('dialog', { name: 'E2E select' }).getByText('Option 1', { exact: true }).tap();
  await expect(page.getByText('E2E select result: Option 1', { exact: true })).toBeVisible();
  await expect(historyGroup).toHaveAttribute('aria-expanded', 'false');
  mark('PASS 375×812: a touch selection settles while the process group stays folded');
  if (repairFailures.length) throw new AggregateError(repairFailures, 'Turn process repair assertions failed');
}, async () => {
  if (page && !page.isClosed()) await page.screenshot({ path: join(work, 'last.png'), timeout: 5000 }).catch(() => {});
  const cleanup = await Promise.allSettled([closeBrowserAndStopOwnedTree(browser, server, log, { quietPeriod: 3000 }), closeHttp(modelServer)]);
  for (const result of cleanup) if (result.status === 'rejected') mark(`cleanup failed: ${result.reason}`);
  await writeFile(join(work, 'proof.log'), `${observations.join('\n')}\n`);
  log.end();
  await once(log, 'finish');
  for (const result of cleanup) if (result.status === 'rejected') throw result.reason;
});
