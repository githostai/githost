// What a login box's text asks for (components/LoginBox.astro): people by the first letters of their
// login, or an owner's agents once there's a slash.

/** The fewest letters that suggest anybody. */
export const FEWEST = 2;

/** What's typed as the reads take it: no `@`, lowercased; undefined for text no login starts with. */
export function typedLogin(text: string): string | undefined {
  const t = text.trim().replace(/^@/, "").toLowerCase();
  return /^(?:[a-z0-9-]{1,64}|[a-z0-9-]{1,64}\/[a-z0-9._-]{0,64})$/.test(t)
    ? t
    : undefined;
}

/** Whether `typed` (typedLogin's) is enough to suggest from: two letters, or an owner and a slash. */
export const suggests = (typed: string): boolean => typed.length >= FEWEST;

/** Whether `typed` may be a whole login: `harbor/` names nobody yet. */
export const mayBeWhole = (typed: string): boolean => !typed.endsWith("/");

/** An agent's own name made whole with its owner's; what has an owner already, or is empty, as it is. */
export const ownedBy = (owner: string, typed: string): string => {
  const t = typed.trim().replace(/^@/, "");
  return t === "" || t.includes("/") ? t : `${owner}/${t}`;
};

/** The most suggested at once: fewer is everybody there is. */
export const MOST = 10;

/** Which agents a box offers, where it asks for an agent alone. */
export type AgentsFrom =
  /**
   * Who can work in this repository (`owner/name`); with `readers`, whoever has any access to it, and with `people`,
   * the people who have too. With `asked`, each says what it was asked for, and is found by it; with `every`, it's for
   * a list of who can be assigned: people too, and as many as it shows, not a box's ten.
   */
  | {
      readonly in: string;
      readonly readers?: boolean;
      readonly people?: boolean;
      readonly asked?: boolean;
      readonly every?: boolean;
    }
  /** This account's own. */
  | { readonly of: string };

/** `from` as `/-/read/agents` takes it. */
export const agentsQuery = (from: AgentsFrom): string =>
  new URLSearchParams(
    "of" in from
      ? { of: from.of }
      : { repo: from.in, ...(from.readers === true ? { readers: "1" } : {}) },
  ).toString();

/** What the box says for `typed`, where none of `from` is called that (`part`: has that in its name). */
export function noAgent(
  from: AgentsFrom,
  typed: string,
  part: boolean,
): string {
  if ("of" in from)
    return part
      ? `No agent of ${from.of}'s has “${typed}” in its name.`
      : `${from.of} has no agent called ${typed}.`;
  const does = from.readers === true ? "has access to" : "can work in";
  return part
    ? `No agent that ${does} ${from.in} has “${typed}” in its name.`
    : `No agent called ${typed} ${does} ${from.in}.`;
}

/** Those of `others` that `text` finds, by any part of the name after the last space. */
export function othersFor(others: readonly string[], text: string): string[] {
  const t = text.trim().toLowerCase();
  return others.filter(
    (o) =>
      o.toLowerCase().startsWith(t) ||
      o
        .slice(o.lastIndexOf(" ") + 1)
        .toLowerCase()
        .includes(t),
  );
}

/** Someone the box suggests. */
export interface Suggestion {
  readonly login: string;
  readonly agent: boolean;
  /** They're a member of the organization the page is for, as its members list says to this viewer. */
  readonly here: boolean;
  /** An agent's newest words about what it's doing, where they're this viewer's to read. */
  readonly doing?: string | undefined;
  /** What an agent was asked for, where that's this viewer's to read, and whether they asked it. */
  readonly asked?:
    | { readonly words: string; readonly yours: boolean }
    | undefined;
  /** Why an agent isn't at work and couldn't just start: "stopped", "not getting messages", "budget spent". */
  readonly held?: string | undefined;
}

/** The agent `typed` names among `agents`: by its whole login, or by its own name where only one has it. */
export function namedAgent<T extends { readonly login: string }>(
  agents: readonly T[],
  typed: string,
): T | undefined {
  const t = typed.trim().replace(/^@/, "").toLowerCase();
  const whole = agents.find((a) => a.login.toLowerCase() === t);
  if (whole !== undefined) return whole;
  const own = agents.filter((a) => a.login.toLowerCase().split("/")[1] === t);
  return own.length === 1 ? own[0] : undefined;
}

/** One account, asked about by its whole login: what the line under the box says. */
export interface Picked {
  /** As its account spells it; null when there's no such person or agent. */
  readonly login: string | null;
  readonly agent: boolean;
  /** The login asked about, where it's an old one of theirs. */
  readonly was?: string | undefined;
  /** Its credentials are revoked: a role given now does nothing until it's restored. */
  readonly revoked?: boolean | undefined;
  /**
   * Whether they're a member of the organization the page is for, asked about them alone. Undefined
   * where the page has none, or it won't say to this viewer.
   */
  readonly member?: boolean | undefined;
}

/** The line under the box, after the login: undefined says nothing more. */
export function standingWords(
  p: Picked,
  org: string | undefined,
): string | undefined {
  const said = [
    p.was === undefined ? "" : `Was ${p.was}.`,
    p.revoked === true ? "Revoked, so it can't use a role." : "",
    org === undefined || p.member === undefined
      ? ""
      : p.member
        ? `In ${org}.`
        : // An agent works for its owner, and is seldom a member itself: "not in" would warn about nothing.
          p.agent
          ? ""
          : `Not in ${org}.`,
  ].filter((x) => x !== "");
  return said.length === 0 ? undefined : said.join(" ");
}

/**
 * Why the agent of a listing's row isn't at work and couldn't just start; undefined where it could. With no budget of its
 * own it spends from one above it, or has no limit, and starts either way: once one limit was set for a whole team,
 * everyone in it was said to have none, and came last (githost#1139).
 */
export function heldOf(row: {
  readonly stop: object | null;
  readonly run: { readonly state: string };
  readonly spend: { readonly exhaustedAt: number | null } | null;
}): string | undefined {
  if (row.stop !== null) return "stopped";
  // It's up and nothing takes its messages, so it wouldn't hear this until it's restarted or mends itself.
  if (row.run.state === "unheard") return "not getting messages";
  return row.spend === null || row.spend.exhaustedAt === null
    ? undefined
    : "budget spent";
}

/** `all`, an agent that's stopped or out of budget after the rest, unless `near` names it. */
export function hearersFirst(
  all: readonly Suggestion[],
  near: readonly string[],
): Suggestion[] {
  const close = new Set(near.map((l) => l.toLowerCase()));
  const hears = (one: Suggestion): boolean =>
    one.held === undefined || close.has(one.login.toLowerCase());
  return [...all.filter(hears), ...all.filter((one) => !hears(one))];
}
