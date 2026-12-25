// What an agent may do, for its page's section of that name: the role it has in each repository, whether it
// starts agents, and on what (githost#734). Nothing else limits it but its budget, which its page says elsewhere.
//
// Its roles come with its Repositories tab's read (its home's), and whether it starts agents with the page's own
// read (@githost/auth/page), so this costs nothing. Each decides who reads its part: a refusal leaves that part out.
import type * as Agents from "@githost/auth/agents";
import type { Role } from "@githost/lib/agent-roles";
import { ROLES } from "@githost/lib/agent-roles";
import type * as Tenant from "@githost/repo/tenant";
import { startsOnWords } from "../runs-on.ts";
import { names } from "./removal.ts";

/** One thing it may or may not do. */
export interface MaySentence {
  readonly words: string;
  /** Repositories the words introduce, as `owner/name`: the viewer reads each. */
  readonly repos: readonly string[];
  /** How many more the words introduce, unnamed: past MAY_REPOS. */
  readonly more: number;
}

/** One thing a person decides: what it is now, and what follows from it. */
export interface MayPart {
  readonly says: MaySentence;
  readonly limits: readonly MaySentence[];
}

/** Its roles as the page read them; null where its home doesn't show them to the viewer. */
export interface RolesRead {
  /** Its role on every repository of its owner's, those made later too; null for none. */
  readonly every: Role | null;
  /** The first page of those it has a role in that the viewer reads. */
  readonly rows: readonly { readonly name: string; readonly role: Role }[];
  /** There are others: on a later page, or that the viewer doesn't read. */
  readonly more: boolean;
}

const same = (a: string, b: string): boolean =>
  a.toLowerCase() === b.toLowerCase();

/** Whether an agent of `owner`'s has one of `roles` in `repo`: its own there, or one for all of its owner's. */
export const holdsIn = (
  roles: RolesRead,
  repo: string,
  owner: string,
): boolean =>
  (roles.every !== null && same(repo.split("/")[0] ?? "", owner)) ||
  roles.rows.some((r) => same(r.name, repo));

/** What the page shows; null for no section. */
export interface MayDo {
  /** Its role on every repository of its owner's; null for none, or where the viewer isn't shown it. */
  readonly every: Role | null;
  readonly works: MayPart | null;
  /** Whether it makes and starts agents. */
  readonly starts: (MayPart & { readonly may: boolean }) | null;
}

/** The most repositories a sentence or the section names; past them, its Repositories tab has the rest. */
export const MAY_REPOS = 10;

/** What write lets an agent change, said wherever write is given or held: nothing in the repository is kept back. */
export const WRITE_REACHES =
  "Can change any file, workflow files and hooks included";

/**
 * The roles "Add a repository…" gives, the one it starts on first (githost#894): those somebody with write may bring
 * their own agent at. Whoever may give Maintain or Admin has the repository's Collaborators page for it.
 */
export const ADD_ROLES = [
  {
    key: "write",
    label: "Write",
    does: "change any file, workflow files and hooks included",
  },
  {
    key: "triage",
    label: "Triage",
    does: "read, and manage issues and pull requests",
  },
  { key: "read", label: "Read", does: "read and comment" },
] as const satisfies readonly {
  readonly key: Role;
  readonly label: string;
  readonly does: string;
}[];
export type AddRole = (typeof ADD_ROLES)[number]["key"];

/** Names in a sentence: "a, b and c". */
export const listed = (xs: readonly string[]): string =>
  xs.length < 2
    ? xs.join("")
    : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1) ?? ""}`;

/** What an agent holds once a role is given or changed: "wren now has Read in harbor/books". */
export const nowHas = (
  short: string,
  role: AddRole,
  repos: readonly string[],
): string => {
  const label = ADD_ROLES.find((r) => r.key === role)?.label ?? role;
  return `${short} now has ${label} in ${listed(repos)}`;
};

/** The role a form sent, or undefined where it isn't one the form offers. */
export const addRole = (sent: string): AddRole | undefined =>
  ADD_ROLES.find((r) => r.key === sent)?.key;

/** Where it works, when the list beside it may not be all of them: nothing says there are others. */
export const ADDED_TO = "Works in the repositories it was added to";

export const NO_REPO = "Has no repository to work in yet";

/** Each role as a sentence says what the agent does with it. */
const DOES: Readonly<Record<Role, string>> = {
  read: "Reads",
  triage: "Triages",
  write: "Writes in",
  maintain: "Maintains",
  admin: "Administers",
};

export const writes = (role: Role): boolean =>
  ROLES.indexOf(role) >= ROLES.indexOf("write");

export const said = (
  words: string,
  repos: readonly string[] = [],
): MaySentence => ({
  words,
  repos: repos.slice(0, MAY_REPOS),
  more: Math.max(0, repos.length - MAY_REPOS),
});

/** Its role on every repository of `owner`'s, in words. */
export const everyWords = (role: Role, owner: string): string =>
  `${DOES[role]} every repository of ${owner}'s, new ones included`;

function works(read: RolesRead, owner: string): MayPart {
  const { every, rows, more } = read;
  const all = [...(every === null ? [] : [every]), ...rows.map((r) => r.role)];
  const some = all.some(writes);
  const limits = [
    ...(some
      ? [
          said(
            all.every(writes) && !more
              ? WRITE_REACHES
              : `Where it writes, it ${WRITE_REACHES.charAt(0).toLowerCase()}${WRITE_REACHES.slice(1)}`,
          ),
        ]
      : []),
    ...(every !== null && writes(every) ? [said("Can make repositories")] : []),
    said("Can read any public repository, as anyone can"),
  ];
  return {
    says: said(
      every !== null
        ? everyWords(every, owner)
        : more
          ? ADDED_TO
          : all.length > 0
            ? "Works in the repositories below"
            : NO_REPO,
    ),
    limits,
  };
}

/** The sentences for what was read; `owner` is the login of whose agent it is. */
export function mayDo(
  roles: RolesRead | null,
  starts: Agents.Starts | null,
  owner: string,
): MayDo | null {
  if (roles === null && starts === null) return null;
  const on =
    starts?.mayStart === true
      ? startsOnWords({ models: starts.models, effortMax: starts.effort })
      : null;
  return {
    every: roles?.every ?? null,
    works: roles === null ? null : works(roles, owner),
    starts:
      starts === null
        ? null
        : {
            may: starts.mayStart,
            says: said(
              starts.mayStart
                ? "Can make agents, and start and steer them"
                : "Can't make or start agents",
            ),
            limits: on === null ? [] : [said(on.replace(/\.$/, ""))],
          },
  };
}

/** Where the agents below lose a role, and how many do: one is named. */
export interface LosesAt {
  readonly where: string;
  readonly words: string;
}

/** The question before an agent's role on every repository goes, in what it changes: what the agent keeps, and where those below lose a role. */
export function takingWords(
  taking: Tenant.Reach.LosingAnswer,
  short: string,
  owner: string,
): {
  readonly keeps: string;
  /** Whether its role in a repository (`owner/name`) goes; null where not every one it keeps is known. */
  readonly goes: ((repo: string) => boolean) | null;
  /** Those it goes in, as a sentence after `keeps` calls them. */
  readonly there: string;
  readonly at: readonly LosesAt[];
} {
  const { agents, by } = taking;
  const [only] = agents;
  const one =
    agents.length === 1 && taking.next === null ? (only?.login ?? null) : null;
  const lose = (n: number): string =>
    n > 1
      ? `${String(n)} agents lose their role`
      : `${one ?? "1 agent"} loses its role`;
  const every = agents.filter((a) => a.role !== null).length;
  const kept = (by?.keeps ?? []).map((name) => `${owner}/${name}`);
  const stays = new Set(kept.map((name) => name.toLowerCase()));
  return {
    goes:
      by === null || by.keepsMore
        ? null
        : (repo) => {
            const name = repo.toLowerCase();
            return (
              name.startsWith(`${owner.toLowerCase()}/`) && !stays.has(name)
            );
          },
    there: kept.length === 0 ? "there" : "in the others",
    keeps:
      by === null
        ? `${short} has a role only where it was added by name`
        : kept.length === 0
          ? `${short} has no role in any of ${owner}'s repositories`
          : by.keepsMore
            ? `${short} keeps its role only where it was added by name, in more than ${String(kept.length)} repositories`
            : `${short} keeps its role only in ${names(kept)}`,
    at: [
      ...(every > 0 ? [{ where: "Every repository", words: lose(every) }] : []),
      ...(by?.loses ?? []).map((l) => ({
        where: `${owner}/${l.name}`,
        words: lose(l.agents),
      })),
    ],
  };
}

/** What an agent below loses when one above it no longer has a role on every repository: "Write on every repository". */
export function losesWords(loser: {
  readonly role: Role | null;
  readonly repositories: number;
}): string {
  const { role, repositories: n } = loser;
  const own =
    n === 0
      ? ""
      : `its role in ${n >= 100 ? "100 or more repositories" : n === 1 ? "1 repository" : `${String(n)} repositories`}`;
  if (role === null) return own;
  const every = `${role.charAt(0).toUpperCase()}${role.slice(1)} on every repository`;
  return own === "" ? every : `${every}, and ${own}`;
}

/** How long an agent's list may still have a repository just taken away: one of another owner's hears of it a moment later. */
const LIST_LAGS_MS = 60_000;

/**
 * The repository just taken away (`took`, at `at`, as the page's address has them), and the agent's repositories
 * without it, so nobody who ended an agent's access reads that it's gone and sees it listed (githost#902). Past that
 * time the list is right: with the repository in it, it was added again, and nothing says it's gone.
 */
export function justTaken<T extends { readonly name: string }>(
  rows: readonly T[],
  took: string | null,
  at: number,
  now: number,
): { readonly took: string | null; readonly rows: readonly T[] } {
  if (took === null) return { took, rows };
  const kept = rows.filter((r) => !same(r.name, took));
  return kept.length < rows.length && !(now - at < LIST_LAGS_MS)
    ? { took: null, rows }
    : { took, rows: kept };
}
