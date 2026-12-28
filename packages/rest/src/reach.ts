// What a comment box shows about an agent before someone writes to it (docs/api/runners.md,
// "Reaching an agent"), for api's GET /api/v3/users/:agent/reach and web's GET /-/read/reach.
//
// Judged for the viewer on the repository the comment is in. The agent's Account says what its own
// rows hold (its live session, whether its budget is spent, `manage`) and whether the viewer may
// read its sessions (`sees`); the repository's Tenant says whether the viewer reads the repository and
// whether the agent was given a role there (GET /reach/mentioned). Both take the front's `reach`
// service claim on the viewer's seal.
//
// Who is told: someone who reads the repository, of an agent that works there or whose sessions they
// may read. Anyone else is answered as for a name that's nobody's, so naming an agent on a public
// repository doesn't tell a stranger that it's asleep, or out of budget.
//
// The whole answer is for those whose words start the agent's turns as the Inbox judges it (repo's
// slots-ops.ts): its own tree, and whoever writes a repository where it works. Others read that it
// works here and whose it is, the same in every case: when it reads them depends on its budget,
// which is its owner's business.
//
// Asked about an issue or a review the agent was handed (githost#756), it says too whether it has read that.
//
// Subrequests, fixed (REACH_CALLS): the repository and the agent by name (one directory batch), the
// agent's Account (1), the names of its owner and creator with the repository's Tenant (one
// directory batch), the Tenant (1), the goal's title (1, only for an issue goal in this repository),
// and whether it read its assignment (1, only where an issue was asked about).
import type { AccountAccess } from "@githost/auth/client";
import { getReach as accountReach } from "@githost/auth/session-client";
import type * as Session from "@githost/auth/session";
import {
  accountsByIdsQuery,
  agentsByIdsQuery,
  agentsByLoginsQuery,
  batch,
  isAgentId,
  repoByNameQuery,
  repoTenantQuery,
} from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as IssuesClient from "@githost/repo/issues-client";
import * as TenantClient from "@githost/repo/tenant";
import type { Deps } from "./deps.ts";
import { signedIn } from "./names.ts";

/** Its subrequests past the caller's: two directory batches, the Account, the Tenant, the title, the assignment. */
const REACH_CALLS = 6;

/** The Account and Tenant objects on the front's `reach` service claim, acting on the viewer's seal. */
interface ReachAccess {
  readonly auth: () => Promise<AccountAccess>;
  readonly tenant: () => Promise<TenantClient.DomainAccess>;
}

/** `away`: asleep on a person's own machine, where githost can't wake it. */
type ReachState =
  | "working"
  | "elsewhere"
  | "asleep"
  | "away"
  | "stopped"
  | "exhausted";

interface AgentReach {
  /** The agent's whole name, `owner/name`, however the comment named it. */
  readonly login: string;
  readonly state: ReachState;
  readonly goal: {
    readonly repo: string;
    readonly number: number;
    readonly title: string | null;
  } | null;
  readonly owner: string;
  readonly funder: string;
  readonly manage: boolean;
  /**
   * The viewer could start it by hand, so assigning it something starts it: also for an owner of its organization outside
   * its chain, and no more for somebody in the chain who left the organization, where `manage` says otherwise.
   */
  readonly can_start: boolean;
  /** Its session is on its way up: it reads what's waiting as it starts. */
  readonly starting: boolean;
  /** `stopped` because someone stopped it, so it stays so until it's started again. */
  readonly halted: boolean;
  /** `stopped` because its last session was ended, and what the viewer writes to it starts it again. */
  readonly starts_again: boolean;
  /** What its start or its wake waits on its person for; null: nothing, or the viewer may not read its sessions. */
  readonly held: ReachHeld | null;
  /**
   * When the Claude usage limit it's waiting on resets, and it goes on by itself; null: none, or the viewer may not
   * read its sessions.
   */
  readonly limited_until: string | null;
  /**
   * Since when it runs with nothing taking what's sent to it, so it reads nothing until that's mended; null: it takes
   * messages, or the viewer may not read its sessions.
   */
  readonly unheard_since: string | null;
  /**
   * It sleeps on a computer that's offline, and goes on once that's back; `computer` is null to whoever isn't told its
   * name. Null: it doesn't, the viewer may not read its sessions, or the repository is another owner's, whose Tenant
   * doesn't know.
   */
  readonly offline: { readonly computer: string | null } | null;
  /** It waits for an answer to a question of its own, and reads nothing before; false too where that isn't the viewer's to know. */
  readonly asks: boolean;
  /**
   * Whether it has read the newest time it was handed what was asked about: `at` null while it hasn't. Null
   * where that isn't kept (it took the issue itself); left out where no issue was asked about, or that couldn't be read.
   */
  readonly read?:
    | { readonly at: string | null; readonly session: string | null }
    | null
    | undefined;
}

/** A start held on the agent's person: their codespace isn't ready for it, or their computer is off. */
interface ReachHeld {
  /** The person, by login; "" where that couldn't be read. */
  readonly person: string;
  readonly on: "codespace" | "computer";
  readonly reason: Session.MachineAskReason;
  /** Which one: to that person alone. */
  readonly machine: {
    readonly name: string;
    readonly display_name: string;
  } | null;
  /** It waits for that computer however long it takes; absent where the start ends by itself after a while. */
  readonly lasts?: true | undefined;
}

/** What someone outside is told, alike in every case. */
interface OutsideReach {
  readonly login: string;
  readonly state: "uncertain";
  readonly owner: string;
}

const lc = (s: string): string => s.toLowerCase();

/** How the agent stands, from what's stored and where the comment is (no I/O; exported for its tests). */
function stateOf(r: {
  readonly session: Session.Reach["session"];
  readonly exhausted: boolean;
  readonly here: string;
}): ReachState {
  const s = r.session;
  if (r.exhausted) return "exhausted";
  if (s === null) return "stopped";
  if (s.state === "asleep") return s.machine ? "away" : "asleep";
  // Words alone say nothing of where it works: taken as working here.
  return s.goal !== null && "repo" in s.goal && lc(s.goal.repo) !== lc(r.here)
    ? "elsewhere"
    : "working";
}

const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

/**
 * How the agent `login` stands for a comment in `here`, for the viewer. One 404 for a repository they
 * can't read, an agent they may not see there, and a name that's nobody's.
 * A name with no owner is the repository owner's agent of that name, as a comment's mention reads it
 * (bodies.ts candidates).
 */
async function agentReach(
  deps: Deps,
  access: ReachAccess,
  here: { readonly owner: string; readonly name: string },
  login: string,
  /** What was handed to the agent there and is asked about: an issue or pull request, or a review of one. */
  about?: { readonly number: number; readonly handed: "assigned" | "review" },
): Promise<AgentReach | OutsideReach> {
  const viewer = signedIn(deps);

  const [repos, agents] = await batch(deps.directory, [
    repoByNameQuery(here.owner, here.name),
    agentsByLoginsQuery([
      login.includes("/") ? login : here.owner + "/" + login,
    ]),
  ] as const);
  const repo = repos[0];
  const agent = agents[0];
  if (repo === undefined || agent === undefined) throw notFound();
  const full = repo.owner + "/" + repo.name;

  const agentView = await accountReach(await access.auth(), {
    accountId: agent.id,
  }).catch((e: unknown) => {
    // Retired or revoked: the same answer, whatever the Account's says.
    throw e instanceof HttpError && e.status === 404 ? notFound() : e;
  });

  const named = [
    agentView.ownerId,
    ...(agentView.creatorId === null ? [] : [agentView.creatorId]),
    ...(agentView.held === null ? [] : [agentView.held.person]),
  ];
  const [people, owned, tenants] = await batch(deps.directory, [
    accountsByIdsQuery(named.filter((id) => !isAgentId(id))),
    agentsByIdsQuery(named.filter(isAgentId)),
    repoTenantQuery(repo.id),
  ] as const);
  const tenantId = tenants[0]?.tenant ?? repo.owner_id;
  const loginOf = (id: number): string | undefined =>
    people.find((p) => p.id === id)?.login ??
    owned.filter((g) => g.id === id).map((g) => g.owner + "/" + g.name)[0];

  const { reads, works, writes, offline } = await TenantClient.mentioned(
    await access.tenant(),
    { tenantId },
    { repoId: repo.id, agentId: agent.id, chain: agentView.chain },
  );
  if (!reads || !(agentView.sees || works)) throw notFound();
  const whole = agent.owner + "/" + agent.name;
  const owner = loginOf(agentView.ownerId) ?? "";
  const own =
    agentView.manage ||
    viewer.accountId === agent.id ||
    viewer.accountId === agentView.ownerId ||
    agentView.chain.includes(viewer.accountId) ||
    viewer.ownerId === agentView.ownerId;
  if (!own && !(writes && works))
    return { login: whole, state: "uncertain", owner };

  const g = agentView.session?.goal ?? null;
  // A goal in words isn't shown here: its words are for those who answer for the agent.
  const on =
    g !== null && "repo" in g && lc(g.repo) === lc(full)
      ? { repo: g.repo, number: g.number }
      : null;
  const [title, heard] = await Promise.all([
    on === null
      ? null
      : IssuesClient.get(deps.collab, repo.id, on.number).then(
          (issue) => issue.title,
          () => null,
        ),
    // Left out where it can't be read: the rest still stands.
    about === undefined
      ? undefined
      : IssuesClient.getHanded(
          deps.collab,
          repo.id,
          about.number,
          about.handed,
          agent.id,
        ).catch(() => undefined),
  ]);
  const goal = on === null ? null : { ...on, title };
  const { held, limitedUntil, unheardAt } = agentView;

  const creator =
    agentView.creatorId !== null && isAgentId(agentView.creatorId)
      ? loginOf(agentView.creatorId)
      : undefined;
  return {
    login: whole,
    state: stateOf({
      session: agentView.session,
      exhausted: agentView.exhausted,
      here: full,
    }),
    goal,
    owner,
    // Whose budget it spends: the agent that made it, else its person or organization.
    funder: creator ?? owner,
    manage: agentView.manage,
    // Who may read its sessions and who may start it are one rule (auth's isReader and standingsOf), but for itself.
    can_start: agentView.sees && viewer.accountId !== agent.id,
    starting: agentView.session?.state === "starting",
    halted: agentView.halted,
    starts_again: agentView.startsAgain,
    held:
      held === null
        ? null
        : {
            person: loginOf(held.person) ?? "",
            on: held.on,
            reason: held.reason,
            machine:
              held.machine === null
                ? null
                : {
                    name: held.machine.name,
                    display_name: held.machine.displayName,
                  },
            ...(held.lasts === true ? { lasts: true } : {}),
          },
    // Past, it's on its way back.
    limited_until:
      limitedUntil !== null && limitedUntil > Date.now()
        ? new Date(limitedUntil).toISOString()
        : null,
    unheard_since:
      unheardAt === null ? null : new Date(unheardAt).toISOString(),
    offline: agentView.sees ? offline : null,
    asks: agentView.asks,
    ...(heard === undefined
      ? {}
      : {
          read:
            heard === null
              ? null
              : {
                  at:
                    heard.heard === null
                      ? null
                      : new Date(heard.heard.at).toISOString(),
                  // Its sessions are for whoever may read them.
                  session: agentView.sees
                    ? (heard.heard?.session ?? null)
                    : null,
                },
        }),
  };
}

export type { AgentReach, OutsideReach, ReachAccess, ReachHeld, ReachState };
export { REACH_CALLS, agentReach, stateOf };
