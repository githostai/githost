// The held-back secrets of the agents working in a person's own codespace (githost/githost#272), on its key door
// (key-egress.ts). The codespace started for its person, so an agent's come as its session is launched there
// (codespace-secrets.ts forAgent), while the container runs:
//
// - Each session has stand-ins of its own, whose id names it (secret-use.ts ofSession), so each use is asked about
//   that session and ends with it. The id is kept here, and nothing the codespace says changes it.
// - Registering a host again replaces its door, so a door always gets every stand-in for its host: the person's, and
//   each session's.
// - An intercept can't be removed, and Cloudflare allows 64 hosts, so a host once opened counts until the codespace
//   stops. A secret whose hosts don't fit isn't given, and its agent is told.
import type * as AgentKeys from "./agent-keys.ts";
import type * as KeySwap from "./key-swap.ts";
import * as SecretUse from "./secret-use.ts";

/** Most hosts on a codespace's key door: Cloudflare's 64, less githost's own. */
const MAX_HOSTS = 56;
/** Most sessions kept: past it, the one launched longest ago goes, and gets its stand-ins again at its next launch. */
const MAX_SESSIONS = 32;

type Hosts = readonly (readonly [string, readonly KeySwap.StandIn[]])[];

/** What a running codespace's key door has. Plain data: ContainerDomain keeps it, afresh at each start. */
interface HeldThere {
  /** The person's own, from the start. */
  readonly persons: Hosts;
  /** Every host opened since the start. */
  readonly opened: readonly string[];
  /** The last launched last. */
  readonly sessions: readonly {
    readonly session: string;
    readonly hosts: Hosts;
  }[];
}

const atStart = (persons: AgentKeys.AgentKeys): HeldThere => ({
  persons: [...persons.hosts],
  opened: [...persons.hosts.keys()],
  sessions: [],
});

/** Those of `held` there's room for, each with its id as `session`'s. */
function fitting(
  there: HeldThere,
  session: string,
  held: readonly AgentKeys.HeldKey[],
): AgentKeys.HeldKey[] {
  const opened = new Set(there.opened);
  return held.flatMap((k) => {
    const more = new Set(
      k.hosts.map((h) => h.toLowerCase()).filter((h) => !opened.has(h)),
    );
    if (opened.size + more.size > MAX_HOSTS) return [];
    for (const h of more) opened.add(h);
    return [{ ...k, key: SecretUse.ofSession(k.key, session) }];
  });
}

/** With `keys` as `session`'s, in place of what it had. */
function launched(
  there: HeldThere,
  session: string,
  keys: AgentKeys.AgentKeys,
): HeldThere {
  return {
    persons: there.persons,
    opened: [...new Set([...there.opened, ...keys.hosts.keys()])],
    sessions: [
      ...there.sessions.filter((s) => s.session !== session),
      { session, hosts: [...keys.hosts] },
    ].slice(-MAX_SESSIONS),
  };
}

/** Every stand-in that goes to `host`. */
const standInsFor = (there: HeldThere, host: string): KeySwap.StandIn[] =>
  [there.persons, ...there.sessions.map((s) => s.hosts)].flatMap((hosts) =>
    hosts.flatMap(([h, standIns]) => (h === host ? standIns : [])),
  );

export type { HeldThere };
export { MAX_HOSTS, MAX_SESSIONS, atStart, fitting, launched, standInsFor };
