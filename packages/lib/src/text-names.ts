// What a text of Markdown might name: issues, people, agents, teams and commits, found by their shape alone.
// Whoever writes one resolves the names once, in the directory (packages/rest/src/bodies.ts renders with them too).

/** At most this many references, mentions and commit ids are taken from one text. */
export const MAX_REFS = 20;
export const MAX_MENTIONS = 20;
export const MAX_SHAS = 20;

/** `#n` and `owner/repo#n`; cloned before each use, since it is /g. */
const REF =
  /(?<![\w/#&@.-])(?:([A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}))?#(\d{1,9})\b/g;
/**
 * `@login`, not inside a word or a code span's backtick, and not the owner's half of an
 * `@owner/name`: naming someone's agent (or an org's team) doesn't mention its owner.
 */
export const MENTION =
  /(?:^|[^\w`])@([A-Za-z0-9][A-Za-z0-9._-]{0,99})(?![A-Za-z0-9._-]|\/[A-Za-z0-9])/g;
/** `@owner/name` (an owned agent; GitHub's `@org/team` has the same shape), owner's and slug characters. */
export const SLASHED =
  /(?:^|[^\w`])@([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9][A-Za-z0-9._-]{0,99})/g;
/** At most this many `@owner/name` mentions are taken from one text. */
export const MAX_SLASHED = 10;
/** Commit ids (7 to 40 hex digits) in prose. */
const SHA = /(?<![\w@/&#.-])([0-9a-f]{7,40})(?![\w-])/g;

/** Text with code (fenced blocks and inline spans) blanked out: references in code aren't links. */
export const prose = (t: string): string =>
  t.replace(/```[\s\S]*?(```|$)/g, " ").replace(/`[^`\n]*`/g, " ");

export interface Candidates {
  readonly numbers: readonly number[];
  readonly logins: readonly string[];
  /**
   * The repository owner's teams the text may mention: `@<owner>/<slug>`'s slugs, lowercased, from
   * the same slashed candidates (so within MAX_SLASHED). A write passes them to Repo as `teams`,
   * which expands them through the org's Tenant; a slug that names no team, or an agent, is left out there.
   */
  readonly teams: readonly string[];
  readonly shas: readonly string[];
}

/** What one text might link: its issue numbers here, the logins it mentions, its commit id prefixes. */
export function candidates(text: string, full: string): Candidates {
  const t = prose(text);
  const here = full.toLowerCase();
  const numbers = new Set<number>();
  for (const m of t.matchAll(new RegExp(REF.source, "g"))) {
    const repo = m[1];
    const n = Number(m[2]);
    if (n > 0 && (repo === undefined || repo.toLowerCase() === here))
      numbers.add(n);
    if (numbers.size >= MAX_REFS) break;
  }
  const bare = new Set<string>();
  for (const [, login] of t.matchAll(MENTION)) {
    if (login !== undefined) bare.add(login.replace(/[._-]+$/, ""));
    if (bare.size >= MAX_MENTIONS) break;
  }
  // A bare `@name` in the owner's repository may be the owner's agent of that name, which wins
  // over a person's: the engine links it as the agent when `owner/name` is a Bot.
  const owner = full.slice(0, full.indexOf("/"));
  const slashed = new Set<string>();
  for (const [, o, name] of t.matchAll(SLASHED)) {
    if (o !== undefined && name !== undefined)
      slashed.add(`${o}/${name.replace(/[._-]+$/, "")}`.toLowerCase());
    if (slashed.size >= MAX_SLASHED) break;
  }
  const logins = [
    ...bare,
    ...slashed,
    ...(owner !== "" ? [...bare].map((l) => `${owner}/${l}`) : []),
  ];
  const shas = [...new Set([...t.matchAll(SHA)].map((m) => m[1] ?? ""))]
    .filter((s) => s !== "")
    .slice(0, MAX_SHAS);
  const prefix = owner.toLowerCase() + "/";
  const teams =
    owner === ""
      ? []
      : [...slashed]
          .filter((l) => l.startsWith(prefix))
          .map((l) => l.slice(prefix.length));
  return { numbers: [...numbers], logins, teams, shas };
}
