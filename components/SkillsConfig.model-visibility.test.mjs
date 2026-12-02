import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");
const { SkillDetail, SkillGroupModelSwitch, modelToggleEligible } = await jiti.import("./SkillsConfig.tsx");
const { getLocalePlugin } = await jiti.import("@/lib/i18n/registry.ts");
const { translateMessage } = await jiti.import("@/lib/i18n/format.ts");

const h = React.createElement;
const messages = getLocalePlugin("en").messages;
const zhMessages = { "zh-CN": getLocalePlugin("zh-CN").messages };
const zh = (key) => translateMessage("zh-CN", key, zhMessages);

function render(element) {
  return renderToStaticMarkup(h(I18nProvider, null, element));
}

/** The text of the markup, tags dropped, entities decoded. */
function text(html) {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

const skill = (overrides = {}) => ({
  name: "linked-global",
  description: "Fixture skill",
  filePath: "/agent/skills/linked-global/SKILL.md",
  baseDir: "/agent/skills/linked-global",
  disableModelInvocation: true,
  showInSuggestions: undefined,
  sourceInfo: { source: "user", scope: "user" },
  ...overrides,
});

function detail(overrides, { cwd = null } = {}) {
  return render(h(SkillDetail, {
    skill: skill(overrides),
    cwd,
    onToggle() {},
    onToggleSuggestions() {},
    savingSuggestions: false,
    suggestionError: null,
    toggling: false,
    saveError: null,
    deleteError: null,
    checkingUpdate: false,
    updating: false,
    updateError: null,
    onCheckUpdate() {},
    onUpdate() {},
  }));
}

/** The switches of a rendered detail, in document order. */
function switches(html) {
  return [...html.matchAll(/<button[^>]*role="switch"[^>]*>/g)].map((match) => match[0]);
}

test("one compact strip contains two independently labelled controls and no status copy", () => {
  const html = detail({});
  assert.equal(switches(html).length, 2);
  const strip = html.match(/<div class="skill-toggle-strip">(.*?)<\/div><\/div>/s)?.[1];
  assert.ok(strip, "both settings share a compact strip");
  const controls = strip.split('<div class="skill-toggle-control">').slice(1);
  const labels = [messages["skills.modelPrompt"], messages["skills.hideFromSuggestions"]];
  assert.equal(controls.length, 2);
  assert.equal(text(strip), labels.join(" "));
  for (const [index, markup] of controls.entries()) {
    assert.equal(switches(markup).length, 1);
    const id = markup.match(/<span class="skill-toggle-label" id="([^"]+)"/)?.[1];
    assert.ok(id, `${labels[index]} labels its switch through a visible element`);
    assert.match(switches(markup)[0], new RegExp(`aria-labelledby="${id}"`));
  }
  assert.doesNotMatch(html, /skill-detail-status-row|Manual invocation is still available/);
});

test("both switches start off and move independently", () => {
  // Hidden from the model prompt and not hidden from slash suggestions: the defaults of a fresh skill.
  const off = detail({ disableModelInvocation: true, showInSuggestions: undefined });
  const [modelOff, slashOff] = switches(off);
  assert.match(modelOff, /aria-checked="false"/);
  assert.match(slashOff, /aria-checked="false"/);

  // Model on: the slash setting is untouched.
  const [modelOn, slashAfterModel] = switches(detail({ disableModelInvocation: false }));
  assert.match(modelOn, /aria-checked="true"/);
  assert.match(slashAfterModel, /aria-checked="false"/);

  // An explicit previous choice to hide from slash suggestions survives, and is independent of the model flag.
  const [modelStillOff, slashHidden] = switches(detail({ disableModelInvocation: true, showInSuggestions: false }));
  assert.match(modelStillOff, /aria-checked="false"/);
  assert.match(slashHidden, /aria-checked="true"/);
});

test("the model switch is offered only where the route can save it", () => {
  assert.equal(modelToggleEligible(skill(), null), true, "a global inventory skill saves without a session");
  assert.equal(modelToggleEligible(skill(), "/repo"), true);
  assert.equal(modelToggleEligible(skill({ sessionOnly: true }), "/repo"), false, "a session-only skill has no file to edit");
  assert.equal(modelToggleEligible(skill({ sessionOnly: true }), null), false);
  const project = skill({ filePath: "/repo/.pi/skills/x/SKILL.md", sourceInfo: { source: "project", scope: "project" } });
  assert.equal(modelToggleEligible(project, "/repo"), true);
  assert.equal(modelToggleEligible(project, null), false, "without a session only the global inventory is offered");

  // The detail pane follows the same rule: no model row without a cwd outside the global inventory.
  const labels = (html) => [...html.matchAll(/<span class="skill-toggle-label"[^>]*>([^<]*)<\/span>/g)].map((match) => match[1]);
  assert.deepEqual(labels(detail({}, { cwd: "/repo" })), [messages["skills.modelPrompt"], messages["skills.hideFromSuggestions"]]);
  assert.deepEqual(labels(detail({ sessionOnly: true }, { cwd: "/repo" })), [messages["skills.hideFromSuggestions"]]);
});

test("the two labels use plain language in English and Chinese", () => {
  assert.equal(zh("skills.modelPrompt"), "AI 主动发现");
  assert.equal(zh("skills.modelShort"), "模型");
  assert.equal(zh("skills.hideFromSuggestions"), "斜杠建议中隐藏");
  assert.equal(messages["skills.modelPrompt"], "Let AI discover");
  assert.equal(messages["skills.modelShort"], "Model");
});

test("a group heading says its switch is a model control, and counts only savable skills", () => {
  const group = render(h(SkillGroupModelSwitch, {
    label: "global",
    cwd: null,
    skills: [skill(), skill({ filePath: "/agent/skills/b/SKILL.md", disableModelInvocation: false })],
    onChange() {},
  }));
  assert.equal(text(group), `${messages["skills.modelShort"]} 1/2`);
  assert.equal(switches(group).length, 1);
  assert.match(group, /aria-label="Show every skill in global in the model prompt"/);
  assert.match(switches(group)[0], /aria-checked="false"/);

  // A skill a group switch cannot change never holds the heading off or pads its count.
  const sessionOnly = render(h(SkillGroupModelSwitch, {
    label: "global",
    cwd: "/repo",
    skills: [skill({ sessionOnly: true })],
    onChange() {},
  }));
  assert.equal(sessionOnly, "");
});
