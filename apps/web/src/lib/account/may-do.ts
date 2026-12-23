// What an agent may do, for its page's section of that name: the role it has in each repository, whether it
// starts agents, and on what (githost#734). Nothing else limits it but its budget, which its page says elsewhere.
//
// Its roles come with its Repositories tab's read (its home's), and whether it starts agents with the page's own
// read (@githost/auth/page), so this costs nothing. Each decides who reads its part: a refusal leaves that part out.
import type * as Agents from "@githost/auth/agents";
import type { Role } from "@githost/lib/agent-roles";
import { ROLES } from "@githost/lib/agent-roles";
import { startsOnWords } from "../runs-on.ts";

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
