# CI and browser regression tests

Adapted from @Nuctori's CI/E2E proposal in #617 and #599. The performance
scanner, reverse reader, sidebar changes, and timing benchmarks are not included.

```sh
npm ci
npx playwright install chromium
npm run test:e2e
```

The script starts and stops its own Turbopack dev server on an available
loopback port. Run it in a checkout without an active dev server; Next.js
shares `.next/dev/lock` within a checkout. All fixtures are created before
startup in a temporary `PI_CODING_AGENT_DIR` and removed on completion.
No model credentials or existing Pi sessions are needed. Git is required for
the linked-worktree fixture.

CI runs lint, type checking, and unit tests in one job. A separate job builds
the application in a clean checkout and runs the same browser tests with
`E2E_SERVER_MODE=start` against `next start`. Do not build in a checkout used
for development.

### Focused proof: global new-session defaults (SPEC #10)

Run from a checkout with its own installed dependencies and no active dev server:

```sh
node --test app/api/models/global-defaults.test.mjs
node e2e/global-session-defaults.mjs
```

The standalone proof uses headless Chromium, a fresh agent directory, a temporary
project with overrides and a loopback-only model provider. It exercises the actual
browser, endpoints, settings files and new sessions; neither a build nor real
credentials are needed. It retains the printed evidence directory (Next/cleanup
logs, proof log, scratch settings and screenshot). Pass a new directory path as
an optional argument to choose where to retain the evidence.

### Focused proof: composer Continue (SPEC #13 / ticket #21)

Run from a checkout with its own installed dependencies and no active dev server:

```sh
node e2e/composer-continue.mjs
```

The same standalone shape as the proof above: headless Chromium, a fresh agent
directory, a loopback-only model provider, no build and no credentials. It opens
a first session through the composer, then checks the existing session's send
slot: Continue for an empty draft in English on desktop, in zh-CN and zh-TW, and
at phone width (zh-TW), while the English desktop run also clears a
whitespace-only draft to Continue; text, image or quoted-session drafts keep the
ordinary Send; an image alone clicks that enabled Send and leaves exactly one
ordinary prompt with the original image and no text, one image row in the
transcript and no `continue`; a quoted session alone sends one ordinary
reference-only prompt (the provider may expand the token) with a new transcript
row and no `continue`; a click and the focused button's native Enter/Space each
send exactly one ordinary `continue`; opening a history edit's prefilled draft
keeps the enabled Send, clearing it keeps the disabled Send with no Continue, no
prompt, no new row and no branch change, and cancelling returns the empty draft
to Continue; Enter in the blank textarea sends nothing; Enter during a
controlled IME composition sends nothing (synthetic browser events, not a
physical IME); in Ctrl+Enter mode a plain Enter stays a line break and the
shortcut sends a typed draft; a session whose folder is gone shows its banner
with no Continue and a disabled Send; an image still being read keeps the
disabled Send without Continue; Steer / Follow-up stay in the slot during a run;
and a failed send returns the text to the composer as before. Set
`PI_WEB_TEST_CHROMIUM` to a Chrome executable
to run it without `npx playwright install chromium`. Pass a new directory path as
an optional argument to choose where to retain the evidence.

### Focused proof: auto-continue toolbar (SPEC #8 / ticket #24)

```sh
node e2e/loop-to-done-toolbar.mjs [new-evidence-directory]
```

Run in an idle checkout with Turbopack-resolvable dependencies and headless
Chromium (`PI_WEB_TEST_CHROMIUM` can point to an installed executable). This
standalone proof uses an isolated Pi home, saved sessions and a status-only
extension: no models, credentials or CPA. It checks cold open, the enable-only
unknown state, live updates and terminal phases, stale usage reads, hidden
stream release/reconnect, mobile, Chat only, and a missing extension. It keeps
its printed evidence directory. If dependencies are junctioned outside the
checkout, Next may need both `outputFileTracingRoot` and `turbopack.root` set
locally to the common ancestor of the checkout and the dependency targets.

### Full suite coverage

- A 5,000-message session opens with exactly the last 50 entries, bounded
  detail/context responses, and no browser errors.
- Desktop and mobile scrolling load two consecutive older pages. Each response
  has the expected IDs, no gaps or duplicates, and the messages appear once in
  the chat. A small session checks pagination through the root.
- Branch context follows the selected leaf and excludes the other branch.
- Markdown, code blocks, and real tool-call/tool-result blocks render.
- Chat width and font size persist, existing drafts resize, and short settings
  panels keep every language option reachable on desktop and mobile.
- Interface/chat and monospace font lists and weights apply live, survive
  refresh, sync between tabs and reset independently without changing width or
  font size. Headings and Markdown emphasis retain their weights.
- On a desktop the sidebar shows the files below the sessions; Settings ›
  General › File browser brings back the Sessions | Files tabs and returns,
  without remounting the file tree (its file search keeps its query).
- Unknown sessions and paths outside the fixture project are rejected.
- Settings › General's theme swatches (`themes.mjs`, a desktop and two phone
  widths, each in its own context): every theme applies its palette, class and
  `color-scheme`, is stored, and its name fits its swatch. The desktop run also
  checks each palette's text contrast (WCAG AA), a reload keeping the choice,
  System following the browser's scheme, and the arrow keys.
- Sidebar sessions open in browser tabs (`session-navigation.mjs`, desktop
  Chromium, one context so tabs share storage): a plain click and Enter
  select in place without a page load; Ctrl+click, middle-click and the row
  menu's Open in new tab (right-click, ⋯, T; just before Delete) open the clicked row's session in
  a new tab while the original keeps its own; both tabs keep their session
  through reloads; pinned and archived rows link the same way; nothing
  creates, copies or prompts a session; a missing session's link selects none
  in a fresh profile; a keyboard Fork puts focus on the copy row's link.
- Project groups offer Open in new tab (`project-navigation.mjs`, desktop
  and mobile Chromium): the current linked worktree, another project's root,
  and a pinned project without sessions open as fresh composers. Reload keeps
  that destination, not a remembered session. The original tab keeps its
  session, directory, draft, files and group expansion; + still opens in the
  same tab, and no session is created, copied, prompted or stopped. An
  unavailable directory shows the validation error instead of another session.
- The model picker, with a synthetic catalog: on a phone, a simulated keyboard
  (visual viewport shrink, pan, a late height with no event) keeps the same
  filter focused and the list in the visible viewport, sideways pan included.
  Native phone keyboards and iOS auto-zoom still need real-device verification.
- Settings › Models drags a custom provider's models within it (never into
  another provider) and moves them with Alt+↑/↓, keeps the moved row focused,
  keeps the selected model open and its row mounted while it is edited, sorts
  shown names once with A–Z, appends later additions, and saves only the changed array order
  while preserving rename tracking (`model-order.mjs`, desktop and phone widths,
  mocked config routes).
- `/compact` leaves the composer focused and accepts the next draft while its
  POST is pending, on desktop and phone widths. The compaction response is mocked;
  no model is called (`composer-focus.mjs`).
- Text typed at full speed reaches the composer with no character lost
  (`composer-focus.mjs`).
- A local extension checks dialog keyboard navigation, Esc cancellation,
  collapse/expand draft preservation, countdown display, server-side expiry,
  and that `setEditorText` replaces the composer's draft while `pasteToEditor`
  inserts at the caret.
- A session whose folder is gone shows the "Project folder not found" banner
  with Fork into another folder…; the directory picker's choice forks it there
  (pi 1.5.2's Fork), the copy opens with the refused prompt still in its
  composer, and the source stays (`missing-cwd-fork.mjs`, 1280 and 390px). A
  chat in a removed worktree, whose models load from its repository, shows the
  banner too, before any prompt.
- A new session never starts in a folder the sidebar knows is gone
  (`missing-cwd-new-session.mjs`, 1280 and 390px): from a removed
  `<repo>-worktrees/` worktree's session, New starts in the repository at
  once; from a removed plain project folder's session, New (its tooltip says
  the folder is gone), the project's "+" and Ctrl+Alt+N open "Select
  directory". Cancel keeps the session selected and gives focus back; the
  chosen folder gets the fresh composer. Another project's "+" and New in a
  folder that exists start at once. No session is created.
- The production assistant header keeps its height and numeric columns when streaming metrics appear, update and disappear. Static component renders cover digit boundaries with proportional and monospace fonts, without a live model. Run this check alone with `node e2e/streaming-metrics.mjs` (1280, 390 and 320px).

Model prompts, live model streaming, and agent execution are outside this suite.
Failures save a screenshot, Playwright trace, and server log under
`test-results/e2e/`; CI uploads that directory. Open a trace with
`npx playwright show-trace test-results/e2e/trace.zip`.
