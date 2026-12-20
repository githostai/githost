// What an agent may do, for its page's section of that name: the grant auth holds for it, said in
// sentences, each limit that's in force. It only reads. The grant is a ceiling: in each repository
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
}

/** What the page shows: the sentences; null for no section. */
export type MayDo = readonly MaySentence[] | null;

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
  ...rest,
});

// What agents: write allows (docs/using/agents.md): making agents, and being a deputy of its owner's
// others (auth's deputy-ops.ts), which takes in setting their grants. An organization's agent is a
// deputy only while the person its chain starts from is one of the organization's owners.
const runsAgents = (org: boolean): readonly MaySentence[] =>
  org
    ? [
        said(
          "Can make agents, and start, steer, fund and retire those it made, and change what they may do",
        ),
        said(
          "Can do the same for its organization's other agents that aren't above it, while the person it acts for is an owner",
        ),
      ]
    : [
        said(
          "Can make agents, and start, steer, fund and retire any of its owner's agents that isn't above it, and change what they may do",
        ),
      ];

/**
 * The sentences for `read` at `now`. `org` is whether an organization owns the agent: there its grant
 * is its role, and only the person its chain starts from caps it. `nameOf` names a repository the viewer reads, and nothing else.
 *
 * `covers` is what the agent may do at most, where `grant` is only what was set: with none set, a
 * person's agent has no ceiling but its roles (covers null), and an organization's may only read.
 */
export function mayDo(
  read: MayDoRead,
  nameOf: (repoId: number) => string | undefined,
  org: boolean,
  now: number,
): MayDo {
  if (read === null) return null;
  const g = read.covers;
  if (g === null)
    return [
      said("Has no limits but its role in each of", { roles: true }),
      ...runsAgents(org),
    ];
  // Past its end, every request it signs is refused, reads of public repositories included (auth's
  // sealGrantVersion, repo's can), so nothing else the grant says is true any more. It isn't "can't do
  // anything": what's public reads signed out, and its session isn't ended by this.
  if (g.expiresAt !== null && g.expiresAt <= now)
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
      // Making and starting agents has its own sentence.
      .filter(([k, a]) => a === access && k !== "agents")
      .map(([k]) => LABELS.get(k) ?? k.replaceAll("_", " "));
  const writes = having("write");
  const reads = having("read");
  const runs = g.scopes["agents"] === "write";
  if (writes.length === 0 && reads.length === 0 && !runs)
    return [said("Has no permissions until its access is set")];
  const out: MaySentence[] = [];
  if (writes.length > 0)
    out.push(said(`Can read and change ${listed(writes)}`));
  if (reads.length > 0)
    out.push(said(`Can read ${listed(reads)}, but can't change them`));
  if (g.repos !== "all") {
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
  // These narrow what it writes, so they say nothing of one that only reads.
  if (g.scopes["contents"] === "write") {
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
    out.push(...runsAgents(org));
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
  if (g.expiresAt !== null)
    out.push(
      said("Its access ends, and githost refuses its requests, on", {
        on: g.expiresAt,
      }),
    );
  return out;
}
