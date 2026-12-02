// Ticket #21 / SPEC #13: an existing session's empty draft continues the chat.
// The composer's public seam only: the button a user sees and presses, the
// normal prompt request it makes, and the transcript it leaves. The model is a
// loopback fixture (no credentials, no real model) and no build is needed.
//
//   node e2e/composer-continue.mjs [new-evidence-dir]
import './spec-10-windows-hide.cjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium, expect as playwrightExpect } from 'playwright/test';
import { closeOwnedBrowser, stopOwnedTree, withAcceptanceCleanup } from './owned-process.mjs';

const expect = playwrightExpect.configure({ timeout: 60_000 });
const root = fileURLToPath(new URL('..', import.meta.url));
const work = process.argv[2] ? resolve(process.argv[2]) : await mkdtemp(join(tmpdir(), 'pi-web-ticket21-'));
if (process.argv[2]) await mkdir(work); // Don't overwrite an earlier run's evidence.
const agent = join(work, 'agent'), project = join(work, 'project'), home = join(work, 'home');
for (const dir of [agent, project, home]) await mkdir(dir, { recursive: true });
await writeFile(join(agent, 'settings.json'), JSON.stringify({ defaultProvider: 'alpha', defaultModel: 'plain' }, null, 2));
const nextLog = createWriteStream(join(work, 'next.log'));
const events = createWriteStream(join(work, 'proof.log'));
const mark = (message) => { console.log(message); events.write(`${message}\n`); };
const deferred = () => {
  const box = {};
  box.promise = new Promise((done) => { box.resolve = done; });
  return box;
};
let server, browser, base;
/** Every ordinary prompt request any tab made, in order. */
const promptRequests = [];

// A loopback OpenAI-compatible fixture: records the prompt it is given and
// answers at once, or holds the run open so the composer stays in its
// streaming state.
const prompts = [];
let holdPrompt = null;
let heldRunStarted = null, heldReleased = null;
const modelServer = createServer(async (req, res) => {
  try {
    assert.equal(req.url, '/v1/chat/completions');
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const { model, messages } = JSON.parse(raw);
    // pi sends a user prompt as content blocks; a bare text block is the message.
    const lastUser = messages.findLast((message) => message.role === 'user').content;
    const blocks = typeof lastUser === 'string' ? [] : lastUser;
    const content = typeof lastUser === 'string'
      ? lastUser
      : blocks.map((block) => block.type === 'text' ? block.text : `<${block.type}>`).join('');
    const imageUrls = blocks.filter((block) => block.type === 'image_url').map((block) => block.image_url?.url ?? '');
    prompts.push({ model, content, imageUrls });
    mark(`provider request ${prompts.length}: ${JSON.stringify(content)}`);
    if (holdPrompt !== null && content === holdPrompt) {
      heldRunStarted.resolve();
      await heldReleased.promise;
    }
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
  // The fixture provider runs on loopback only; pi reaches it over HTTP.
  await writeFile(join(agent, 'models.json'), JSON.stringify({
    providers: {
      alpha: {
        name: 'Alpha local', baseUrl: `http://127.0.0.1:${providerPort}/v1`, api: 'openai-completions', apiKey: 'local-fixture-only',
        models: [{ id: 'plain', name: 'Plain local', input: ['text', 'image'] }],
      },
    },
  }, null, 2));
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
  const readyBy = Date.now() + 120_000;
  while (true) {
    assert.equal(server.exitCode, null, 'Next exited before readiness; see next.log');
    try {
      assert.deepEqual((await api('/api/sessions')).sessions, []);
      break;
    } catch (error) { lastReadyError = error; }
    if (Date.now() >= readyBy) throw new Error('Next readiness timed out; see next.log', { cause: lastReadyError });
    await delay(350);
  }
  await api('/api/cwd/validate', { cwd: project });

  // A session whose project folder is gone: the model list's read reports the
  // refusal, so the composer has its banner before any prompt (#1422).
  const missingCwdSessionId = 'e2e-missing-continue';
  const missingCwd = join(agent, 'gone-project');
  const fixtureSessions = join(agent, 'sessions', 'e2e');
  await mkdir(fixtureSessions, { recursive: true });
  await writeFile(join(fixtureSessions, `2026-08-23T00-00-00-000Z_${missingCwdSessionId}.jsonl`), [
    { type: 'session', version: 3, id: missingCwdSessionId, timestamp: '2026-08-23T00:00:00.000Z', cwd: missingCwd },
    { type: 'message', id: 'gone-user', parentId: null, timestamp: '2026-08-23T00:00:00.000Z', message: { role: 'user', content: 'A session of a folder that is gone' } },
    { type: 'message', id: 'gone-answer', parentId: 'gone-user', timestamp: '2026-08-23T00:00:01.000Z', message: { role: 'assistant', content: 'Earlier answer' } },
  ].map((entry) => JSON.stringify(entry)).join('\n') + '\n');

  browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PI_WEB_TEST_CHROMIUM || undefined,
    args: ['--disable-background-networking'],
  });
  /** A fresh browser profile: its own storage, language and viewport. */
  const openPage = async ({ locale = 'en-US', viewport = { width: 1440, height: 1000 }, mobile = false, init } = {}) => {
    const context = await browser.newContext({ locale, viewport, serviceWorkers: 'block', ...(mobile ? { isMobile: true, hasTouch: true } : {}) });
    if (init) await context.addInitScript(init);
    // The UI is real; never send requests to third-party origins in this proof.
    await context.route((url) => url.origin !== base, (route) => route.abort());
    const tab = await context.newPage();
    tab.setDefaultTimeout(60_000);
    tab.on('request', (request) => {
      if (request.method() === 'POST' && /\/api\/agent\/[^/]+$/u.test(request.url()) && request.postDataJSON()?.type === 'prompt') {
        promptRequests.push(request.postDataJSON());
      }
    });
    return tab;
  };
  const composer = (tab) => tab.locator('textarea.chat-input-textarea');
  const sendSlot = (tab, label) => tab.getByRole('button', { name: label, exact: true });
  const userTexts = (tab) => tab.locator('.markdown-user-message').allTextContents();
  const openSession = async (tab, suffix) => {
    await tab.goto(`${base}/${suffix}`, { waitUntil: 'domcontentloaded', timeout: 120_000 });
    await composer(tab).waitFor();
  };
  /** Runs one activation and requires exactly one ordinary prompt request. */
  const sendsOnePrompt = async (action) => {
    const before = promptRequests.length;
    await action();
    await expect.poll(() => promptRequests.length, { message: 'one prompt request per activation' }).toBe(before + 1);
    const request = promptRequests.at(-1);
    assert.equal(request.message, 'continue');
    await expect.poll(() => prompts.at(-1)?.content).toBe('continue');
    await expect.poll(() => promptRequests.length).toBe(before + 1);
    return request;
  };

  // ── English, desktop: the existing session's empty draft ──────────────────
  const page = await openPage();
  await openSession(page, `?cwd=${encodeURIComponent(project)}`);
  // A fresh composer keeps its disabled Send: Continue never opens a session.
  await expect(sendSlot(page, 'Continue')).toHaveCount(0);
  await expect(sendSlot(page, 'Send')).toBeDisabled();
  mark('fresh composer: no Continue, Send still disabled');

  await composer(page).fill('start fixture session');
  await sendSlot(page, 'Send').click();
  await expect.poll(() => prompts.at(-1)?.content).toBe('start fixture session');
  await expect.poll(() => userTexts(page)).toEqual(['start fixture session']);
  const session = (await api('/api/sessions')).sessions[0];
  assert.ok(session?.id, 'the first send created the session');
  mark(`existing session ${session.id} created by the first send`);

  // The existing session's empty draft: the send slot is Continue, with one
  // localized value for its text, title and accessible name, and enabled.
  const continueButton = sendSlot(page, 'Continue');
  await expect(continueButton).toBeVisible();
  await expect(continueButton).toBeEnabled();
  await expect(sendSlot(page, 'Send')).toHaveCount(0);
  assert.equal(await continueButton.getAttribute('title'), 'Continue');
  assert.equal(await continueButton.getAttribute('aria-label'), 'Continue');
  assert.equal((await continueButton.textContent()).trim(), 'Continue');
  await expect(composer(page)).toHaveValue('');
  mark('existing session, empty draft: enabled Continue with matching text, title and aria');

  // Click: one ordinary message whose body is exactly "continue", with no draft
  // written into the composer and no second transcript row.
  await sendsOnePrompt(() => continueButton.click());
  await expect.poll(() => userTexts(page)).toEqual(['start fixture session', 'continue']);
  await expect(composer(page)).toHaveValue('');
  await expect(sendSlot(page, 'Continue')).toBeVisible();
  mark('click sent one prompt whose body is exactly "continue"; the composer stayed empty');

  // Native keyboard activation of the focused button: Enter, then Space. Each
  // run ends with a fresh button, so focus is taken again for every key.
  const focusIdleContinue = async () => {
    await expect(sendSlot(page, 'Steer')).toHaveCount(0);
    await expect(continueButton).toBeVisible();
    await expect(continueButton).toBeEnabled();
    await continueButton.focus();
    assert.equal(await continueButton.evaluate((el) => document.activeElement === el), true,
      'the button must hold focus for a native key to activate it');
  };
  await focusIdleContinue();
  await sendsOnePrompt(() => page.keyboard.press('Enter'));
  await expect.poll(() => userTexts(page)).toEqual(['start fixture session', 'continue', 'continue']);
  await focusIdleContinue();
  await sendsOnePrompt(() => page.keyboard.press('Space'));
  await expect.poll(() => userTexts(page)).toEqual(['start fixture session', 'continue', 'continue', 'continue']);
  await expect(composer(page)).toHaveValue('');
  mark('focused button: Enter and Space each sent one prompt, exactly "continue"');

  // The session file holds that exact body, not a command and not a padded one.
  const userMessageBodies = async () => {
    const entries = await readdir(join(agent, 'sessions'), { recursive: true, withFileTypes: true });
    const bodies = [];
    // pi stores a prompt's text as a block when it carries anything else.
    const flatten = (content) => typeof content === 'string'
      ? content
      : (content ?? []).map((block) => block.type === 'text' ? block.text : `<${block.type}>`).join('');
    for (const entry of entries) {
      // The missing-folder fixture is another session's file.
      if (!entry.isFile() || !entry.name.endsWith(`_${session.id}.jsonl`)) continue;
      const file = join(entry.parentPath ?? entry.path, entry.name);
      for (const line of (await readFile(file, 'utf8')).split('\n')) {
        if (!line.trim()) continue;
        const saved = JSON.parse(line);
        if (saved.type === 'message' && saved.message?.role === 'user') bodies.push(flatten(saved.message.content));
      }
    }
    return bodies;
  };
  await expect.poll(userMessageBodies).toEqual(['start fixture session', 'continue', 'continue', 'continue']);
  mark('session file: three user messages whose content is exactly "continue"');

  // A real draft keeps the ordinary Send, which sends the user's own words.
  await composer(page).fill('  own words  ');
  await expect(continueButton).toHaveCount(0);
  await expect(sendSlot(page, 'Send')).toBeEnabled();
  const beforeOwnWords = promptRequests.length;
  await composer(page).press('Enter');
  await expect.poll(() => promptRequests.length).toBe(beforeOwnWords + 1);
  assert.equal(promptRequests.at(-1).message, 'own words');
  await expect.poll(() => prompts.at(-1)?.content).toBe('own words');
  await expect.poll(async () => (await userTexts(page)).at(-1)).toBe('own words');
  mark('a text draft keeps Send and submits the trimmed draft, not "continue"');

  // Whitespace is empty: Continue again, and the spaces are not sent.
  await composer(page).fill('   ');
  await expect(continueButton).toBeVisible();
  await expect(sendSlot(page, 'Send')).toHaveCount(0);
  await sendsOnePrompt(() => continueButton.click());
  await expect(composer(page)).toHaveValue('');
  await expect.poll(async () => (await userTexts(page)).at(-1)).toBe('continue');
  mark('a whitespace-only draft offered Continue and sent "continue", leaving no spaces behind');

  // A quoted session alone is content: the ordinary Send is enabled and sends
  // its reference token. The server may expand that token before the provider
  // sees it, so only the browser's ordinary request is checked for the token.
  await composer(page).fill('#');
  // The # menu offers the session once its list has loaded; its rows are what Tab accepts.
  const tabHint = page.getByText('Tab / Enter', { exact: true });
  await tabHint.waitFor();
  await tabHint.locator('xpath=../..').getByRole('button').first().waitFor();
  await composer(page).press('Tab');
  await expect(composer(page)).toHaveValue('');
  await expect(page.getByRole('button', { name: 'Remove this reference', exact: true })).toBeVisible();
  await expect(continueButton).toHaveCount(0);
  const referenceSend = sendSlot(page, 'Send');
  await expect(referenceSend).toBeVisible();
  await expect(referenceSend).toBeEnabled();
  mark('a quoted session alone keeps an enabled Send instead of Continue');

  const beforeReferenceRequests = promptRequests.length;
  const beforeReferenceRows = (await userTexts(page)).length;
  const beforeReferencePrompts = prompts.length;
  await referenceSend.click();
  await expect.poll(() => promptRequests.length, { message: 'one prompt request for the reference' })
    .toBe(beforeReferenceRequests + 1);
  const referenceRequest = promptRequests.at(-1);
  assert.match(referenceRequest.message,
    new RegExp(`^\\[[^\\]\\r\\n]+\\]\\(#session:${session.id}\\)$`, 'u'),
    'the ordinary request carries exactly the quoted session token');
  assert.notEqual(referenceRequest.message, 'continue');
  await expect.poll(() => prompts.length, { message: 'the provider is called once for the reference' })
    .toBe(beforeReferencePrompts + 1);
  assert.notEqual(prompts.at(-1)?.content, 'continue');
  // The reference-only message has no plain text segment: its expanded block is
  // the new row. A new text row would be a spurious "continue".
  const referenceLink = page.locator(`.transcript-rows a[href="?session=${encodeURIComponent(session.id)}"]`);
  await expect.poll(() => referenceLink.count(), { message: 'one new transcript row for the reference' }).toBe(1);
  assert.match((await referenceLink.textContent()) ?? '', /start fixture session/u,
    'the expanded quote names the session');
  await expect.poll(async () => (await userTexts(page)).length)
    .toBe(beforeReferenceRows);
  assert.equal((await userTexts(page)).at(-1), 'continue');
  await expect(composer(page)).toHaveValue('');
  await expect(page.getByRole('button', { name: 'Remove this reference', exact: true })).toHaveCount(0);
  mark('a quoted session alone sent one ordinary reference-only prompt; its new row is the quote, not "continue"');

  // Sending consumed the chip, and the empty draft offers Continue again.
  await expect(continueButton).toBeVisible();

  // While a run is under way the send slot stays Steer / Follow-up.
  holdPrompt = 'hold the run';
  heldRunStarted = deferred();
  heldReleased = deferred();
  await composer(page).fill('hold the run');
  await sendSlot(page, 'Send').click();
  await heldRunStarted.promise;
  await expect(sendSlot(page, 'Steer')).toBeVisible();
  await expect(sendSlot(page, 'Follow-up')).toBeVisible();
  await expect(continueButton).toHaveCount(0);
  mark('a running session keeps Steer and Follow-up, with no Continue');
  heldReleased.resolve();
  await expect(continueButton).toBeVisible();
  await expect(sendSlot(page, 'Steer')).toHaveCount(0);
  holdPrompt = null;
  mark('the run ended and the empty draft offered Continue again');

  // A failed normal send keeps the ordinary recovery: the text comes back to
  // the composer, and nothing is sent a second time.
  const failedUrl = `${base}/api/agent/${encodeURIComponent(session.id)}`;
  const failPrompt = (route) => route.request().postDataJSON()?.type === 'prompt'
    ? route.fulfill({ status: 500, json: { error: 'fixture failure' } })
    : route.fallback();
  await page.route(failedUrl, failPrompt);
  const beforeFailure = promptRequests.length;
  const userCountBeforeFailure = (await userTexts(page)).length;
  await continueButton.click();
  await expect.poll(() => promptRequests.length).toBe(beforeFailure + 1);
  await expect(composer(page)).toHaveValue('continue');
  await expect(sendSlot(page, 'Send')).toBeVisible();
  await expect.poll(async () => (await userTexts(page)).length).toBe(userCountBeforeFailure);
  await page.unroute(failedUrl, failPrompt);
  await composer(page).fill('');
  await expect(continueButton).toBeVisible();
  mark('a failed continue returned "continue" to the composer without a second send');

  // Enter in the blank textarea is the ordinary send's own no-op: it must not
  // become a second way to continue.
  const beforeBlankEnter = promptRequests.length;
  const beforeBlankRows = (await userTexts(page)).length;
  await composer(page).focus();
  await composer(page).press('Enter');
  await delay(300);
  assert.equal(promptRequests.length, beforeBlankEnter, 'blank Enter must not send a prompt');
  assert.equal((await userTexts(page)).length, beforeBlankRows);
  assert.equal(await composer(page).inputValue(), '');
  await expect(continueButton).toBeVisible();
  mark('textarea blank Enter sent nothing; Continue stayed');

  // IME: Enter that confirms a composition is never a send. Compose a character
  // with controlled browser events, press Enter while it is still composing,
  // then let compositionend deliver the character as an ordinary draft.
  const beforeIme = promptRequests.length;
  const beforeImeRows = (await userTexts(page)).length;
  await composer(page).focus();
  await composer(page).evaluate((textarea) => {
    textarea.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: 'に' }));
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setValue.call(textarea, 'に');
    textarea.dispatchEvent(new InputEvent('input', { bubbles: true, data: 'に', inputType: 'insertCompositionText', isComposing: true }));
    textarea.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Enter', code: 'Enter', keyCode: 13, which: 13,
      bubbles: true, cancelable: true, isComposing: true,
    }));
  });
  await delay(300);
  assert.equal(promptRequests.length, beforeIme, 'Enter during IME composition must not send');
  assert.equal((await userTexts(page)).length, beforeImeRows);
  assert.equal(await composer(page).inputValue(), 'に');
  await expect(continueButton).toHaveCount(0);
  await expect(sendSlot(page, 'Send')).toBeEnabled();
  await composer(page).evaluate((textarea) => {
    textarea.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: 'に' }));
  });
  await composer(page).fill('');
  await expect(continueButton).toBeVisible();
  mark('IME composition Enter sent nothing; the committed character stayed a draft');

  // An image alone is content too: Send, and no Continue. The enabled button
  // must send exactly one ordinary prompt carrying the picked image itself,
  // with no text (no "continue") and one image row of its own in the chat.
  // A real, resizable PNG: pi keeps a 32x32 within its inline limits, so both
  // the provider request and the stored transcript row carry the image.
  const pixel = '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';
  const lastTextBeforeImage = (await userTexts(page)).at(-1);
  const rowsBeforeImage = (await userTexts(page)).length;
  const requestsBeforeImage = promptRequests.length;
  const promptsBeforeImage = prompts.length;
  const imageRow = page.locator(`.transcript-rows img[src="data:image/png;base64,${pixel}"]`);
  await expect(imageRow).toHaveCount(0);
  await page.locator('fieldset.chat-input-shell input[type="file"]').setInputFiles({
    name: 'pixel.png', mimeType: 'image/png', buffer: Buffer.from(pixel, 'base64'),
  });
  await expect(sendSlot(page, 'Send')).toBeEnabled();
  await expect(continueButton).toHaveCount(0);
  await composer(page).fill('');
  mark('an image alone keeps Send instead of Continue');
  await sendSlot(page, 'Send').click();
  await expect.poll(() => promptRequests.length, { message: 'one ordinary prompt for the image' })
    .toBe(requestsBeforeImage + 1);
  const imageRequest = promptRequests.at(-1);
  assert.equal(imageRequest.message, '', 'an image-only send has no text to inject');
  assert.notEqual(imageRequest.message, 'continue');
  assert.equal(imageRequest.images?.length, 1, 'exactly the one picked image');
  assert.equal(imageRequest.images[0].data, pixel, 'the original image, unmodified');
  assert.equal(imageRequest.images[0].mimeType, 'image/png');
  await expect.poll(() => prompts.length, { message: 'the provider is called once for the image' })
    .toBe(promptsBeforeImage + 1);
  assert.equal(prompts.at(-1)?.content, '<image_url>', 'the model got the image alone, no text');
  assert.equal(prompts.at(-1)?.imageUrls.length, 1, 'the provider request has exactly one image');
  assert.match(prompts.at(-1).imageUrls[0], /^data:image\/png;base64,[A-Za-z0-9+/=]+$/u, 'the image is the picked PNG');
  await expect.poll(() => imageRow.count(), { message: 'one transcript image row for the send' }).toBe(1);
  await expect.poll(async () => (await userTexts(page)).length).toBe(rowsBeforeImage);
  assert.equal((await userTexts(page)).at(-1), lastTextBeforeImage, 'no text row was injected');
  await expect(continueButton).toBeVisible();
  mark('the enabled Send sent one ordinary image-only prompt with the original image, no text, and one image row');

  // ── A history edit's cleared draft ───────────────────────────────────────────
  // "Edit from here" prefills the composer and holds the ordinary submit. Once
  // the prefilled text is cleared, Continue must stay away: it is an ordinary
  // non-edit send, and pressing it here would move the branch before prompting.
  const editRow = page.locator('.transcript-rows [data-entry-id]').filter({
    has: page.locator('.markdown-user-message', { hasText: 'start fixture session' }),
  });
  const rowsBeforeEdit = (await userTexts(page)).length;
  const requestsBeforeEdit = promptRequests.length;
  const leafBeforeEdit = (await api(`/api/sessions/${encodeURIComponent(session.id)}`)).leafId;
  assert.ok(leafBeforeEdit, 'the fixture session has a leaf before the edit');
  await editRow.hover();
  await editRow.getByRole('button', { name: 'Edit from here', exact: true }).click();
  await expect(composer(page)).toHaveValue('start fixture session');
  await expect(sendSlot(page, 'Send')).toBeEnabled();
  await expect(continueButton).toHaveCount(0);
  mark('history edit: the prefilled message keeps the ordinary Send');

  await composer(page).fill('');
  await expect(sendSlot(page, 'Continue')).toHaveCount(0);
  await expect(sendSlot(page, 'Send')).toBeDisabled();
  await delay(300);
  assert.equal(promptRequests.length, requestsBeforeEdit, 'a cleared edit must not send');
  const editedLeaf = (await api(`/api/sessions/${encodeURIComponent(session.id)}`)).leafId;
  assert.equal(editedLeaf, leafBeforeEdit, 'clearing an edit must not move the branch');
  await expect.poll(async () => (await userTexts(page)).length).toBe(rowsBeforeEdit);
  await page.screenshot({ path: join(work, 'continue-history-edit.png') });
  mark('a cleared history edit: no Continue, no prompt, no new row, leaf unchanged');

  // Cancel ends the edit: the now-empty draft offers Continue again.
  await editRow.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(continueButton).toBeVisible();
  await expect(continueButton).toBeEnabled();
  await expect(composer(page)).toHaveValue('');
  assert.equal((await api(`/api/sessions/${encodeURIComponent(session.id)}`)).leafId, leafBeforeEdit,
    'cancelling an edit must not move the branch');
  await expect.poll(async () => (await userTexts(page)).length).toBe(rowsBeforeEdit);
  mark('cancelling the edit returned the empty draft to Continue, still with no send and no branch');

  await page.screenshot({ path: join(work, 'continue-desktop.png') });
  await page.context().close();

  // ── Shortcut regression: Ctrl/Cmd+Enter mode ───────────────────────────────
  // A plain Enter in the blank textarea is a line break there, not a send; the
  // configured shortcut still sends a typed draft as the ordinary Send would.
  const shortcutPage = await openPage({ init: () => localStorage.setItem('pi-enter-send-mode', 'ctrlEnter') });
  await openSession(shortcutPage, `?session=${encodeURIComponent(session.id)}`);
  const shortcutContinue = sendSlot(shortcutPage, 'Continue');
  await expect(shortcutContinue).toBeVisible();
  const beforeShortcut = promptRequests.length;
  await composer(shortcutPage).focus();
  await composer(shortcutPage).press('Enter');
  await delay(300);
  assert.equal(promptRequests.length, beforeShortcut, 'a plain Enter is not the send shortcut');
  await expect(shortcutContinue).toBeVisible();
  await composer(shortcutPage).fill('shortcut words');
  await expect(sendSlot(shortcutPage, 'Send')).toBeEnabled();
  await composer(shortcutPage).press('Control+Enter');
  await expect.poll(() => promptRequests.length).toBe(beforeShortcut + 1);
  assert.equal(promptRequests.at(-1).message, 'shortcut words');
  await expect.poll(() => prompts.at(-1)?.content).toBe('shortcut words');
  await expect.poll(async () => (await userTexts(shortcutPage)).at(-1)).toBe('shortcut words');
  await expect(shortcutContinue).toBeVisible();
  await shortcutPage.screenshot({ path: join(work, 'continue-shortcut.png') });
  await shortcutPage.context().close();
  mark('Ctrl+Enter mode: blank Enter sent nothing, the shortcut sent the typed draft');

  // ── Unavailable: a session whose project folder is gone ─────────────────────
  // The banner reports the server's refusal. Continue must not offer a send
  // that would be rejected, and a whitespace draft changes nothing.
  const missingPage = await openPage();
  await openSession(missingPage, `?session=${encodeURIComponent(missingCwdSessionId)}`);
  await missingPage.locator('.markdown-user-message').filter({ hasText: 'A session of a folder that is gone' }).waitFor();
  const missingBanner = missingPage.getByRole('alert').filter({ hasText: 'Project folder not found' });
  await missingBanner.waitFor();
  assert.ok((await missingBanner.textContent()).includes(`${missingCwd} no longer exists`));
  await expect(sendSlot(missingPage, 'Continue')).toHaveCount(0, { timeout: 5000 });
  await expect(sendSlot(missingPage, 'Send')).toBeDisabled();
  await composer(missingPage).fill('   ');
  await expect(sendSlot(missingPage, 'Continue')).toHaveCount(0, { timeout: 5000 });
  await expect(sendSlot(missingPage, 'Send')).toBeDisabled();
  await composer(missingPage).fill('');
  const beforeMissing = promptRequests.length;
  await composer(missingPage).focus();
  await composer(missingPage).press('Enter');
  await delay(300);
  assert.equal(promptRequests.length, beforeMissing, 'an unavailable composer must not send');
  await expect(sendSlot(missingPage, 'Continue')).toHaveCount(0, { timeout: 5000 });
  await expect(sendSlot(missingPage, 'Send')).toBeDisabled();
  await missingPage.screenshot({ path: join(work, 'continue-missing-cwd.png') });
  await missingPage.context().close();
  mark('missing project folder: banner shown, no Continue, disabled Send, blank Enter sent nothing');

  // ── A pending image ─────────────────────────────────────────────────────────
  // Ordinary Send is disabled until the FileReader returns. Continue must not
  // slip a prompt out meanwhile, dropping the image the user just picked.
  const pendingPage = await openPage();
  await openSession(pendingPage, `?session=${encodeURIComponent(session.id)}`);
  await expect(sendSlot(pendingPage, 'Continue')).toBeVisible();
  await pendingPage.evaluate(() => {
    const original = FileReader.prototype.readAsDataURL;
    window.__releasePendingImageRead = null;
    FileReader.prototype.readAsDataURL = function (blob) {
      window.__releasePendingImageRead = () => original.call(this, blob);
    };
  });
  await pendingPage.locator('fieldset.chat-input-shell input[type="file"]').setInputFiles({
    name: 'pending.png', mimeType: 'image/png',
    buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==', 'base64'),
  });
  await expect.poll(() => pendingPage.evaluate(() => typeof window.__releasePendingImageRead === 'function')).toBe(true);
  const beforePending = promptRequests.length;
  await expect(sendSlot(pendingPage, 'Continue')).toHaveCount(0, { timeout: 5000 });
  await expect(sendSlot(pendingPage, 'Send')).toBeDisabled();
  assert.equal(promptRequests.length, beforePending, 'a pending image must not send a prompt');
  mark('an image still being read: no Continue while Send is disabled');
  await pendingPage.evaluate(() => {
    const release = window.__releasePendingImageRead;
    window.__releasePendingImageRead = null;
    release();
  });
  await expect(sendSlot(pendingPage, 'Send')).toBeEnabled();
  await expect(sendSlot(pendingPage, 'Continue')).toHaveCount(0, { timeout: 5000 });
  await pendingPage.screenshot({ path: join(work, 'continue-pending-image.png') });
  await pendingPage.context().close();
  mark('the image attached: disabled Send became enabled, still no Continue');

  // ── Locales: the same value in text, title and aria, and "continue" in body ─
  for (const [locale, label] of [['zh-CN', '继续'], ['zh-TW', '繼續']]) {
    const localized = await openPage({ locale });
    await openSession(localized, `?session=${encodeURIComponent(session.id)}`);
    const button = sendSlot(localized, label);
    await expect(button).toBeVisible();
    await expect(button).toBeEnabled();
    assert.equal(await button.getAttribute('title'), label);
    assert.equal(await button.getAttribute('aria-label'), label);
    assert.equal((await button.textContent()).trim(), label);
    if (locale === 'zh-CN') {
      // The language only changes the interface: the message body is still "continue".
      await button.click();
      await expect.poll(() => prompts.at(-1)?.content).toBe('continue');
      await expect.poll(() => promptRequests.at(-1)?.message).toBe('continue');
      await localized.screenshot({ path: join(work, 'continue-zh-CN.png') });
    }
    await localized.context().close();
    mark(`${locale}: "${label}" in the visible label, title and aria`);
  }

  // ── A narrow phone: the label stays visible text and the button is pressable ─
  const phone = await openPage({ locale: 'zh-TW', viewport: { width: 390, height: 844 }, mobile: true });
  await openSession(phone, `?session=${encodeURIComponent(session.id)}`);
  const phoneButton = sendSlot(phone, '繼續');
  await expect(phoneButton).toBeVisible();
  const box = await phoneButton.boundingBox();
  assert.ok(box && box.width >= 44 && box.height >= 24, `the label needs room on a phone: ${JSON.stringify(box)}`);
  assert.equal((await phoneButton.textContent()).trim(), '繼續');
  await phoneButton.click();
  await expect.poll(() => prompts.at(-1)?.content).toBe('continue');
  await expect.poll(() => promptRequests.at(-1)?.message).toBe('continue');
  await phone.screenshot({ path: join(work, 'continue-phone.png') });
  await phone.context().close();
  mark(`390px phone: the label stayed visible at ${Math.round(box.width)}x${Math.round(box.height)} and pressed once`);

  // Next dev may still be starting a worker for the last page as the proof
  // ends; let the tree settle so the harness's taskkill cannot race it.
  await delay(1500);
  mark('PASS composer continue acceptance');
}, async () => {
  try { if (browser) await closeOwnedBrowser(browser); }
  finally {
    if (server) await stopOwnedTree(server, nextLog);
    await closeHttp(modelServer);
    nextLog.end();
    events.end();
  }
});
