import assert from "node:assert/strict";

export const EARLIER_PROMPT = "e2e-earlier-prompt";
const answer = "E2E answer below a long earlier prompt";

export function earlierPromptEntries(message) {
  const prompt = `<skill name="example">\n${"A long skill instruction for this turn. ".repeat(160)}\n</skill>`;
  return [
    message("e0", null, "user", prompt),
    ...Array.from({ length: 51 }, (_, i) =>
      message(`e${i + 1}`, `e${i}`, "assistant", i === 50 ? answer : `E2E step ${i + 1}`)),
  ];
}

export async function checkEarlierPrompt(page, base) {
  // A short, folded transcript can automatically load its older prompt on mount.
  // Keep the initial page in place until both disclosure states are checked.
  const olderContext = `**/api/sessions/${EARLIER_PROMPT}/context?*`;
  let releaseOlder;
  const holdOlder = new Promise((resolve) => { releaseOlder = resolve; });
  const holdOlderPage = async (route) => {
    if (new URL(route.request().url()).searchParams.has("before")) await holdOlder;
    await route.continue().catch(() => {});
  };
  await page.route(olderContext, holdOlderPage);
  try {
    await checkEarlierPromptLayout(page, base);
  } finally {
    releaseOlder();
    await page.unroute(olderContext, holdOlderPage);
  }
}

async function checkEarlierPromptLayout(page, base) {
  await page.goto(`${base}/?session=${EARLIER_PROMPT}`, { waitUntil: "domcontentloaded" });
  const prompt = page.locator("[data-earlier-prompt]");
  const summary = prompt.locator("summary");
  const reply = page.getByText(answer, { exact: true });
  await summary.waitFor();
  await reply.waitFor({ state: "attached" });

  for (const open of [false, true]) {
    assert.equal(await prompt.evaluate((element) => element.open), open);
    const promptBox = await prompt.boundingBox();
    assert.ok(promptBox && promptBox.x + promptBox.width <= page.viewportSize().width + 1,
      "the earlier prompt must stay inside the viewport");
    const replyBox = await reply.boundingBox();
    assert.ok(replyBox && replyBox.width > 0 && replyBox.x >= promptBox.x &&
      replyBox.x + replyBox.width <= promptBox.x + promptBox.width + 1,
    "the latest reply must have visible horizontal space beneath the prompt");
    if (!open) await summary.click();
  }
}
