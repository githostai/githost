// What an agent may do, for its page's section of that name: the grant auth holds for it, said in
// sentences: the two things a person decides, where it works and whether it starts agents, each with
// the limits on it, and behind them everything it can and can't do. The grant is a ceiling: in each repository
// something else holds the agent too (its role, or for an organization's agent the person its chain
// starts from), which one sentence says.
//
// Auth decides who reads a grant (the agent, its person, its chain, its organization's owners, an
// agent that may set it), so a refusal leaves the section out. The grant comes with the page's own
// read (@githost/auth/page), so it costs nothing here; the repositories it names join the page's
// batch of names.
import type * as Agents from "@githost/auth/agents";
import { startsOnWords } from "../runs-on.ts";
import { TOKEN_PERMISSIONS } from "../tokens.ts";

/** The grant as read: auth's answer; null where auth refuses the viewer. */
export type MayDoRead = Agents.GrantAnswer | null;

/** One thing it may or may not do. */
export interface MaySentence {
  readonly words: string;
  /** Repositories the words introduce, as `owner/name`: the viewer reads each. */
  readonly repos: readonly string[];
  /** How many more the words introduce, unnamed: past MAY_REPOS, hidden from the viewer, or gone. */
  readonly more: number;
  /** Refs or folders the words introduce, as they're written. */
  readonly code: readonly string[];
  /** The day the words end on; null for none. */
  readonly on: number | null;
  /** The words end on "its repositories", whose tab shows its role in each. */
  readonly roles: boolean;
  /** What follows the repositories the words introduce; empty for nothing. */
  readonly then: string;
  /** The words end on a link to how it's changed through the API, which no page does yet. */
  readonly api: boolean;
}

/** One thing a person decides: what it is now, and each limit on it. */
export interface MayPart {
  readonly says: MaySentence;
  readonly limits: readonly MaySentence[];
}

/** What the page shows; null for no section. */
export type MayDo = {
  readonly works: MayPart;
  /** Whether its grant lets it open pull requests with changes of its own, in every repository it names. */
  readonly opensPulls: boolean;
  /** Repositories it's meant to work in and has no role in yet, by name; empty for none, or where the page can't tell. */
  readonly noRole: readonly string[];
  /** The repositories its grant names that the viewer reads, by name: the whole list, as the sentence may not name them. */
  readonly named: readonly string[];
  /** Whether it makes and starts agents; null where its grant has ended or was never set, so nothing it says holds. */
  readonly starts: (MayPart & { readonly may: boolean }) | null;
  /** Everything it can and can't do; empty where `works` says it all. */
  readonly all: readonly MaySentence[];
  /** Whether a repository can be added to the list its grant keeps it to (githost#665): it has a list, set by someone. */
  readonly adds: boolean;
  /** Where `adds`, the repositories in that list the viewer reads, each of which can be taken away; empty otherwise. */
  readonly kept: readonly { readonly id: number; readonly name: string }[];
  /** The grant's version as read, which a change sends back (grant-change.ts). */
  readonly version: number;
} | null;

/** The most of a grant's repositories the page names; it counts the rest. */
export const MAY_REPOS = 10;

/** The repositories the page is to name, by id: the first MAY_REPOS a grant chooses. */
export const mayDoRepos = (read: MayDoRead): readonly number[] =>
  read === null || read.covers === null || read.covers.repos === "all"
    ? []
    : read.covers.repos.slice(0, MAY_REPOS);

const LABELS = new Map<string, string>(
  TOKEN_PERMISSIONS.map((p) => [p.key, p.label.toLowerCase()]),
);

const listed = (xs: readonly string[]): string =>
  xs.length < 2
    ? xs.join("")
    : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1] ?? ""}`;

const said = (
  words: string,
  rest: Partial<Omit<MaySentence, "words">> = {},
): MaySentence => ({
  words,
  repos: [],
  more: 0,
  code: [],
  on: null,
  roles: false,
  then: "",
  api: false,
  ...rest,
});

// What may start agents allows (docs/using/agents.md, githost#530): making agents, and starting and
// steering those it made. It's this agent's alone: those it made keep their own.
const runsAgents = (): readonly MaySentence[] => [
  said(
    "Can make agents, and start, steer, fund and retire those it made, and change what they may do",
  ),
];

/**
 * The sentences for `read` at `now`. `org` is whether an organization owns the agent: there its grant
 * is its role, and only the person its chain starts from caps it. `nameOf` names a repository the viewer reads, and nothing else.
 *
 * `without` says of a repository its grant names that it has no role there, and so can't see it (`private`) or
 * push to it (`public`); undefined where it has one, or the page can't tell.
 *
 * `covers` is what the agent may do at most, where `grant` is only what was set: with none set, a
 * person's agent has no ceiling but its roles (covers null), and an organization's may only read.
 */
export function mayDo(
  read: MayDoRead,
  nameOf: (repoId: number) => string | undefined,
  org: boolean,
  now: number,
  without: (repoId: number) => "private" | "public" | undefined = () =>
    undefined,
): MayDo {
  if (read === null) return null;
  const g = read.covers;
  const { version } = read;
  const all = everything(g, read.mayStart, nameOf, org, now);
  const only = all[0];
  const named =
    g === null || g.repos === "all"
      ? []
      : g.repos.slice(0, MAY_REPOS).flatMap((id) => nameOf(id) ?? []);
  if (
    only !== undefined &&
    g !== null &&
    (hasEnded(g, now) || hasNothing(g, read.mayStart))
  )
    return {
      works: { says: only, limits: [] },
      opensPulls: false,
      noRole: [],
      named,
      starts: null,
      all: [],
      adds: false,
      kept: [],
      version,
    };
  const may = read.mayStart;
  const on =
    may && g !== null
      ? startsOnWords({ models: g.models ?? null, effortMax: g.effort ?? null })
      : null;
  return {
    works:
      g === null
        ? {
            says: said(
              "Works everywhere it has a role, and can do whatever that role allows",
            ),
            limits: [said("Nobody has limited it"), ROLE_IN_EACH],
          }
        : worksIn(g, read.grant === null, nameOf, org, without),
    named,
    noRole:
      g === null || g.repos === "all"
        ? []
        : g.repos
            .slice(0, MAY_REPOS)
            .filter((id) => without(id) !== undefined)
            .flatMap((id) => nameOf(id) ?? []),
    opensPulls:
      g !== null &&
      (g.repos === "all" || g.repos.length > 0) &&
      g.scopes["contents"] === "write" &&
      g.scopes["pull_requests"] === "write",
    starts: {
      may,
      says: said(
        may
          ? "Can make agents, and start and steer them"
          : "Can't make or start agents",
      ),
      limits: on === null ? [] : [said(on.replace(/\.$/, ""))],
    },
    all,
    adds: g !== null && read.grant !== null && g.repos !== "all",
    kept:
      g === null || read.grant === null || g.repos === "all"
        ? []
        : g.repos.slice(0, MAY_REPOS).flatMap((id) => {
            const repo = nameOf(id);
            return repo === undefined ? [] : [{ id, name: repo }];
          }),
    version,
  };
}

type Covers = NonNullable<Agents.GrantAnswer["covers"]>;

const hasEnded = (g: Covers, now: number): boolean =>
  g.expiresAt !== null && g.expiresAt <= now;

/** Nothing it may do: no permission, and it may not start agents either. */
const hasNothing = (g: Covers, mayStart: boolean): boolean =>
  Object.keys(g.scopes).length === 0 && !mayStart;

// An agent needs a role too, which is set on each repository (its Access settings), never here.
const ROLE_IN_EACH = said("Its role is set in each of", { roles: true });

/** What it changes, in the words people use; past the first three kinds, "and more". */
function changes(g: Covers): string | null {
  const named = [
    ["contents", "code"],
    ["issues", "issues"],
    ["pull_requests", "pull requests"],
  ] as const;
  const kinds: string[] = named.flatMap(([k, w]) =>
    g.scopes[k] === "write" ? [w] : [],
  );
  const more = Object.entries(g.scopes).some(
    ([k, a]) =>
      a === "write" && k !== "agents" && !named.some(([n]) => n === k),
  );
  if (kinds.length === 0) return more ? "some settings" : null;
  return listed(more ? [...kinds, "more"] : kinds);
}

/** It writes code, and can't propose it: said outright, since that's what whoever gave it code expects of it. */
const cantOpenPulls = (g: Covers): boolean =>
  g.scopes["contents"] === "write" && g.scopes["pull_requests"] !== "write";
const CANT_OPEN_PULLS = said("Can't open pull requests");

/** Where it works and what it can do there, with the limits on that. `unset`: an organization's agent nobody set a grant for. */
function worksIn(
  g: Covers,
  unset: boolean,
  nameOf: (repoId: number) => string | undefined,
  org: boolean,
  without: (repoId: number) => "private" | "public" | undefined,
): MayPart {
  if (unset)
    return {
      says: said("Can only read, and only what its organization's members can"),
      limits: [said("Nobody has set what it may do")],
    };
  const limits: MaySentence[] = [];
  const what = changes(g);
  // Named in its grant and with no role there: what it's given to do there, it can't.
  if (g.repos !== "all") {
    const of = (seen: "private" | "public") =>
      (g.repos === "all" ? [] : g.repos.slice(0, MAY_REPOS))
        .filter((id) => without(id) === seen)
        .flatMap((id) => nameOf(id) ?? []);
    const hidden = of("private");
    const open = of("public");
    if (hidden.length > 0)
      limits.push(
        said("Has no role yet in", {
          repos: hidden,
          then: `, so it can't see ${hidden.length === 1 ? "it" : "them"}`,
        }),
      );
    if (open.length > 0)
      limits.push(
        said("Has no role yet in", {
          repos: open,
          then: `, so it can't push there`,
        }),
      );
  }
  if (cantOpenPulls(g)) limits.push(CANT_OPEN_PULLS);
  const can =
    what !== null
      ? `and can change ${what} there`
      : Object.keys(g.scopes).some((k) => k !== "agents")
        ? "and can only read there"
        : "but can't read or change anything private there";
  let says: MaySentence;
  // An organization's agent's list gave it its first roles; where it works is where it has one (githost#609).
  if (org || g.repos === "all")
    says = said(`Works everywhere it has a role, ${can}`);
  else if (g.repos.length === 0) says = said("Works in no repository yet");
  else {
    const repos = g.repos.slice(0, MAY_REPOS).flatMap((id) => nameOf(id) ?? []);
    const more = g.repos.length - repos.length;
    says =
      repos.length === 0
        ? said(
            `Works only in ${more === 1 ? "1 repository" : `${String(more)} repositories`} you can't see, ${can}`,
          )
        : said("Works only in", { repos, more, then: `, ${can}` });
  }
  if (g.scopes["contents"] === "write") limits.push(...kept(g));
  limits.push(ROLE_IN_EACH);
  // Its list is changed on this page, a repository added or taken away (githost#665); what an organization's own agent
  // may do there is changed through the API.
  if (org)
    limits.push(
      said("The most it can do is changed through the API", { api: true }),
    );
  if (g.expiresAt !== null) limits.push(ends(g.expiresAt));
  return { says, limits };
}

const ends = (on: number): MaySentence =>
  said("Its access ends, and githost refuses its requests, on", { on });

/** The branches and folders its writes are kept to: said as they're written. */
function kept(g: Covers): MaySentence[] {
  const out: MaySentence[] = [];
  if (g.refs !== null)
    out.push(
      g.refs.length === 0
        ? said("Can't push")
        : said("Pushes and merges only to", { code: g.refs }),
    );
  if (g.paths !== null)
    out.push(
      g.paths.length === 0
        ? said("Can't change any file")
        : said("Changes files only in", { code: g.paths }),
    );
  return out;
}

/** Everything `g` lets it do and doesn't, a sentence each. */
function everything(
  g: Covers | null,
  runs: boolean,
  nameOf: (repoId: number) => string | undefined,
  org: boolean,
  now: number,
): readonly MaySentence[] {
  if (g === null)
    return [
      said("Has no limits but its role in each of", { roles: true }),
      ...(runs ? runsAgents() : []),
    ];
  // Past its end, every request it signs is refused, reads of public repositories included (auth's
  // sealGrantVersion, repo's can), so nothing else the grant says is true any more. It isn't "can't do
  // anything": what's public reads signed out, and its session isn't ended by this.
  if (hasEnded(g, now))
    return [
      said(
        "githost refuses every request it makes as itself: its access ended on",
        {
          on: g.expiresAt,
        },
      ),
    ];
  const having = (access: "read" | "write") =>
    Object.entries(g.scopes)
      .filter(([, a]) => a === access)
      .map(([k]) => LABELS.get(k) ?? k.replaceAll("_", " "));
  const writes = having("write");
  const reads = having("read");
  if (writes.length === 0 && reads.length === 0 && !runs)
    return [said("Has no permissions until its access is set")];
  const out: MaySentence[] = [];
  if (writes.length > 0)
    out.push(said(`Can read and change ${listed(writes)}`));
  if (reads.length > 0)
    out.push(said(`Can read ${listed(reads)}, but can't change them`));
  if (org) out.push(said("Works everywhere it has a role"));
  else if (g.repos !== "all") {
    const repos = g.repos.slice(0, MAY_REPOS).flatMap((id) => nameOf(id) ?? []);
    const more = g.repos.length - repos.length;
    out.push(
      g.repos.length === 0
        ? said("Works in no repository yet")
        : repos.length === 0
          ? said(
              more === 1
                ? "Works only in 1 repository, which isn't shown to you"
                : `Works only in ${String(more)} repositories, which aren't shown to you`,
            )
          : said("Works only in", { repos, more }),
    );
  }
  // Outside its list it reads what's public as a signed-out visitor does.
  if (g.repos !== "all")
    out.push(said("Can read any public repository, as anyone can"));
  if (cantOpenPulls(g)) out.push(CANT_OPEN_PULLS);
  // These narrow what it writes, so they say nothing of one that only reads.
  if (g.scopes["contents"] === "write") {
    out.push(...kept(g));
    // Changing contents reads as changing every file, and these take a permission of their own
    // (repo's path-gate.ts, HELD_PATHS).
    if (g.paths?.length !== 0) {
      if (g.scopes["workflows"] !== "write")
        out.push(said("Can't change workflow files or hooks"));
      if (g.scopes["administration"] !== "write")
        out.push(said("Can't change githost's settings file, .githost/config"));
    }
  }
  out.push(
    said(
      !g.makesRepos
        ? "Can't make repositories"
        : g.repos === "all"
          ? "Can make repositories"
          : "Can make repositories, and works in those it makes",
    ),
  );
  if (runs) {
    out.push(...runsAgents());
    const on = startsOnWords({
      models: g.models ?? null,
      effortMax: g.effort ?? null,
    });
    if (on !== null) out.push(said(on.replace(/\.$/, "")));
  } else out.push(said("Can't make or start agents"));
  out.push(
    org
      ? said("Never does more than the person it acts for could, in each of", {
          roles: true,
        })
      : said("Is also held to its role in each of", { roles: true }),
  );
  if (g.expiresAt !== null) out.push(ends(g.expiresAt));
  return out;
}
