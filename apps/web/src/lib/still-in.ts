// Who can still get into a repository once a person's own role there, or a team's, is taken away (githost/githost#1071).
// Roles add up, so somebody may keep theirs through a team, the organization's base permissions or owning it: "ruth no
// longer has direct access" leaves whoever pressed it to work that out. It's worked out from who can reach the
// repository after the change, never carried in the address, so an old address can't say what's no longer so.

import { ROLE_NAME, type ExactRole, type PersonSource } from "./people.ts";

/** Somebody who can still get in: what they may do, and every way they have, highest first. */
export interface StillIn {
  readonly login: string;
  readonly role: ExactRole;
  readonly sources: readonly PersonSource[];
}

/** One of those the page lists, as far as this needs them. */
export interface Reaching {
  readonly login: string;
  readonly type: "User" | "Bot";
  readonly sources: readonly PersonSource[];
}

const RANK: Record<ExactRole, number> = {
  read: 1,
  triage: 2,
  write: 3,
  maintain: 4,
  admin: 5,
};

const same = (a: string, b: string): boolean =>
  a.toLowerCase() === b.toLowerCase();

/** A person's way in, from their row; undefined with none. */
export function stillIn(row: Reaching | undefined): StillIn | undefined {
  const role = row?.sources[0]?.role;
  return row === undefined || role === undefined
    ? undefined
    : { login: row.login, role, sources: row.sources };
}

/** `login`'s row among `rows`. */
export const rowOf = <T extends { readonly login: string }>(
  rows: readonly T[],
  login: string,
): T | undefined => rows.find((r) => same(r.login, login));

/** What's left once a team's role is gone. */
export interface TeamLeft {
  /** What the organization's base permissions give every member; undefined where they give nothing, or nobody listed shows it. */
  readonly base: ExactRole | undefined;
  /** Those of the team who can still get in, or with `base`, those who can do more than it gives. */
  readonly people: readonly StillIn[];
  /** Not everyone was looked at, so there may be more. */
  readonly more: boolean;
}

/**
 * Who on a team can still get in. Only its people: a team gives an agent nothing, so an agent on it loses nothing.
 * `whole`: `rows` is everyone who can reach the repository, and `team` everyone on the team.
 */
export function teamLeft(
  team: readonly { readonly login: string; readonly type: "User" | "Bot" }[],
  rows: readonly Reaching[],
  whole: boolean,
): TeamLeft {
  const base = rows
    .filter((r) => r.type === "User")
    .flatMap((r) => r.sources)
    .find((s) => s.kind === "org" && s.owns !== true)?.role;
  const people = team
    .filter((m) => m.type === "User")
    .flatMap((m) => stillIn(rowOf(rows, m.login)) ?? [])
    .filter((p) => base === undefined || RANK[p.role] > RANK[base]);
  return { base, people, more: !whole };
}

/** "Write": a role as the page's headings spell it. */
export const roleName = (role: ExactRole): string => ROLE_NAME[role];

/** Those a sentence names: past this many, the rest are counted, and the list below has them. */
export const NAMED = 5;
