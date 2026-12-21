// An agent suspended with everyone below it, or all of a person's own (githost#428), as REST and MCP
// answer it: the act, how many stand how, and a page of the agents, named.
import type * as StopWalk from "@githost/auth/stop-walk";
import { namedByIds, type Reads } from "@githost/directory/read";
import { iso } from "@githost/github-shapes/time";

/** Where an agent stands: `waiting` until it's reached; the rest are Walk.State, in REST's words. */
const STATE = {
  stopping: "suspending",
  stopped: "suspended",
  started: "unsuspended",
  spared: "spared",
} as const satisfies Record<StopWalk.State, string>;

function agentShape(m: StopWalk.Member, login: string | null) {
  const { stands } = m;
  return {
    login: stands?.login ?? login,
    state: m.waiting || stands === null ? "waiting" : STATE[stands.state],
    // Its last try's failure while it isn't reached; it's tried again until it answers.
    failed: m.waiting ? m.failed : null,
    ending:
      stands === null || stands.ending === null
        ? null
        : { since: iso(stands.ending.since), place: stands.ending.place },
    was_working: stands?.working ?? false,
    outside: stands?.outside ?? false,
    own:
      stands === null || stands.own === null
        ? null
        : { by: stands.own.by, at: iso(stands.own.at) },
    not_resumed: stands?.refused ?? null,
  };
}

/** The view as a front answers it: at most one directory read, for agents not reached yet. */
export async function suspensionShape(r: Reads, view: StopWalk.View) {
  const unnamed = view.agents.filter((m) => m.stands === null);
  const { agents: names } = await namedByIds(
    r,
    unnamed.map((m) => m.memberId),
  );
  const { counts } = view;
  return {
    suspended: { by: view.by, at: iso(view.at), reason: view.why },
    unsuspended:
      view.started === null
        ? null
        : { by: view.started.by, at: iso(view.started.at) },
    going: view.going === "stop" ? "suspending" : "unsuspending",
    done: view.done,
    counts: {
      agents: counts.agents,
      waiting: counts.waiting,
      suspending: counts.stopping,
      suspended: counts.stopped,
      unsuspended: counts.started,
      were_working: counts.working,
      outside: counts.outside,
      own: counts.own,
      not_resumed: counts.refused,
      spared: counts.spared,
    },
    agents: view.agents.map((m) =>
      agentShape(m, names.get(m.memberId)?.login ?? null),
    ),
    next: view.next,
  };
}

export type Suspension = Awaited<ReturnType<typeof suspensionShape>>;
