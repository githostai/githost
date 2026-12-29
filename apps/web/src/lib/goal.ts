// A goal as the pages show it and a form takes it: an issue or words, an issue's
// with words too. Pure, with no imports, so
// a test reads it as it is; sessions.ts re-exports it with goalHref, which needs the pages' paths.

/** A goal: an issue (a number in a repository), which may carry words too, or words. */
export type Goal =
  | { repo: string; number: number; text?: string | undefined }
  | { text: string };

/**
 * The goal in words: `atlas#12`, or a goal said in words, cut to a line.
 */
export function goalWords(g: Goal): string {
  if (!("repo" in g)) {
    const line = g.text.replace(/\s+/g, " ").trim();
    return line.length > 80 ? line.slice(0, 79) + "…" : line;
  }
  const repo = g.repo.startsWith("acceptance/")
    ? g.repo.slice("acceptance/".length)
    : g.repo;
  return `${repo}#${g.number}`;
}

/**
 * A goal as auth keys its spend (goalKey): `owner/repo#12`, or its words in double
 * quotes; undefined if none of these.
 */
export function goalOfKey(key: string): Goal | undefined {
  const w = /^"(.+)"$/s.exec(key);
  if (w !== null) return { text: w[1]! };
  const n = /^([^/\s#:]+\/[^/\s#:]+)#(\d+)$/.exec(key);
  return n === null ? undefined : { repo: n[1]!, number: Number(n[2]) };
}

/**
 * The goal as typed in a form: an issue, `owner/repo#12`, with words after it if it has them
 * (`owner/repo#12: only the mobile half`), or words alone. Empty: no goal.
 * undefined: something that reads as an issue but isn't one (`owner/repo#x`), or words past the most.
 */
export function parseGoal(v: string): Goal | null | undefined {
  const t = v.trim();
  if (t === "") return null;
  const said = (rest: string | undefined) => {
    const w = (rest ?? "").replace(/^\s*[:—–-]?\s*/, "").trim();
    return w === "" ? {} : { text: w };
  };
  const n = /^([^/\s#]+\/[^/\s#]+)#(\d+)(?:(?=[\s:])([\s\S]*))?$/.exec(t);
  if (n !== null) return { repo: n[1]!, number: Number(n[2]), ...said(n[3]) };
  // One word with a slash or a # is an issue mistyped, not a goal in words.
  if (/^\S*[/#]\S*$/.test(t)) return undefined;
  return t.length > GOAL_TEXT_MAX ? undefined : { text: t };
}

/** An issue a link names for an agent to start on, `owner/repo#12`; null for anything else. */
export function issueNamed(v: string | null): string | null {
  const g = parseGoal(v ?? "");
  return g !== null && g !== undefined && "repo" in g && g.text === undefined
    ? `${g.repo}#${String(g.number)}`
    : null;
}

/** Most a goal's words may be, as auth takes them (Session.MAX_GOAL_TEXT). */
export const GOAL_TEXT_MAX = 2_000;

/**
 * What somebody asks an agent for in a box of its own, as a goal: its first line, and the rest as the brief. A first line
 * longer than a goal may be is cut, and all of it is the brief. Null where nothing was written.
 */
export function goalOfAsk(
  words: string,
): { readonly goal: Goal; readonly brief: string | null } | null {
  const all = words.trim();
  if (all === "") return null;
  const [first = ""] = all.split("\n", 1);
  const text = first.replace(/\s+/g, " ").trim();
  if (text.length > GOAL_TEXT_MAX)
    return {
      goal: { text: `${text.slice(0, GOAL_TEXT_MAX - 1).trimEnd()}…` },
      brief: all,
    };
  const brief = all.slice(first.length).trim();
  return { goal: { text }, brief: brief === "" ? null : brief };
}

/** What the start form posts where it said that the words become the goal of an agent that has none. */
export const SETS_GOAL = "new";

/**
 * What a start's words are to the agent: its goal and that goal's brief, or a message alone. They're its goal only as the
 * form `told` whoever wrote them, since everyone in an agent's organization reads a goal's first line: SETS_GOAL where the
 * agent had none, or the time of the goal it offered back to change, their own; "" where it said neither. `has` is the
 * goal it has as they're sent, which stays unless it's that one.
 */
export function wordsStart(
  what: string,
  told: string,
  has: { readonly setAt: number; readonly setBy: number | null } | null,
  viewer: number | null,
): { readonly goal: Goal | null; readonly message: string | null } {
  const asked = goalOfAsk(what);
  if (asked === null) return { goal: null, message: null };
  const sets =
    told !== "" &&
    (has === null ||
      (viewer !== null && has.setBy === viewer && told === String(has.setAt)));
  return sets
    ? { goal: asked.goal, message: asked.brief }
    : { goal: null, message: what };
}

/** A goal as a form shows it again: parseGoal reads it back the same. */
export const goalInput = (g: Goal | null) => {
  if (g === null) return "";
  if (!("repo" in g)) return g.text;
  const ref = `${g.repo}#${g.number}`;
  return g.text === undefined ? ref : `${ref}: ${g.text}`;
};
