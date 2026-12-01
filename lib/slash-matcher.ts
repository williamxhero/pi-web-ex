const SLASH_RANK = {
  exact: 0,
  prefix: 1,
  substring: 2,
  /** Separators dropped: "tospectodone". */
  compact: 3,
  /** One letter per segment: "tstd". */
  initials: 4,
  compactPrefix: 5,
  /** Any other subsequence: "todone". */
  subsequence: 6,
} as const;

/** No rank: the name does not match, and the palette searches descriptions instead. */
export const SLASH_RANK_NONE = 7;

const SKILL_SLASH_PREFIX = "skill:";

/** What separates the words of a command or skill name. */
const SLASH_NAME_SEPARATORS = /[\s._:/-]+/;

function compactSlashName(name: string): string {
  return name.split(SLASH_NAME_SEPARATORS).join("");
}

function slashNameInitials(name: string): string {
  return name.split(SLASH_NAME_SEPARATORS).map((part) => part[0] ?? "").join("");
}

/** Whether every character of `needle` appears in `haystack` in order. */
function isSubsequence(needle: string, haystack: string): boolean {
  let matched = 0;
  for (let i = 0; i < haystack.length && matched < needle.length; i += 1) {
    if (haystack[i] === needle[matched]) matched += 1;
  }
  return matched === needle.length;
}

/**
 * The abbreviation ranks, so `/tstd`, `/tospectodone` and `/todone` all find
 * `skill:to-spec-to-done`: the query is read as the name's characters without
 * its separators, then as its segments' initials, then as a subsequence of the
 * joined name. A single character is no abbreviation, so it matches nothing
 * here rather than returning every name that happens to hold it. A query that
 * spells the `skill:` prefix is not an abbreviation: the literal ranks above
 * answer it.
 */
function slashAbbreviationRank(bareName: string, query: string): number {
  if (query.length < 2) return SLASH_RANK_NONE;
  if (slashNameInitials(bareName) === query) return SLASH_RANK.initials;
  const compact = compactSlashName(bareName);
  if (compact === query) return SLASH_RANK.compact;
  if (compact.startsWith(query)) return SLASH_RANK.compactPrefix;
  if (isSubsequence(query, compact)) return SLASH_RANK.subsequence;
  return SLASH_RANK_NONE;
}

// The `skill:` namespace is not part of a skill's name: a query without its
// colon reads as a name fragment, so `/skill` finds `writing-great-skills`
// rather than every skill, and `/kill` no longer matches them all by substring.
// Only a query that spells the prefix with its colon compares full names, so
// `/skill:` still browses every skill and `/skill:to-` still filters by name.
export function slashMatchRank(command: { name: string; source: string }, query: string): number {
  const name = command.name.toLowerCase();
  const isSkill = command.source === "skill" && name.startsWith(SKILL_SLASH_PREFIX);
  const bareName = isSkill ? name.slice(SKILL_SLASH_PREFIX.length) : name;
  const matchName = isSkill && query.startsWith(SKILL_SLASH_PREFIX) ? name : bareName;
  if (matchName === query) return SLASH_RANK.exact;
  if (matchName.startsWith(query)) return SLASH_RANK.prefix;
  if (matchName.includes(query)) return SLASH_RANK.substring;
  return slashAbbreviationRank(bareName, query);
}

export function matchSlashItems<T extends { name: string; source: string }>(items: readonly T[], query: string, describe: (item: T) => string) {
  const ranked = items.map((command) => ({ command, rank: slashMatchRank(command, query) }));
  const byName = ranked.filter(({ rank }) => rank < SLASH_RANK_NONE);
  return byName.length ? byName : ranked.filter(({ command }) => describe(command).toLowerCase().includes(query));
}
