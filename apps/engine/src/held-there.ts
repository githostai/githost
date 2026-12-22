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
//
// A saved key given to an agent at work comes to its running machine too, an agent's own as well as a codespace
// (githost/githost#757, ContainerDomain's give). So each start and launch notes what's set under each name, and where
// the agent works: both stay as they were settled then, until the next. In an agent's own machine too, each launch
// settles them again (githost/githost#815, ContainerDomain's launch).
import type * as AgentKeys from "./agent-keys.ts";
import type * as KeySwap from "./key-swap.ts";
import * as SecretUse from "./secret-use.ts";

/** Most hosts on a codespace's key door: Cloudflare's 64, less githost's own. */
const MAX_HOSTS = 56;
/** Most sessions kept: past it, the one launched longest ago goes, and gets its stand-ins again at its next launch. */
const MAX_SESSIONS = 32;

type Hosts = readonly (readonly [string, readonly KeySwap.StandIn[]])[];

/** What a start or a launch settled for its agent. */
interface Settled {
  /** Where it works, as githost said; null: in no one repository. */
  readonly repoId: number | null;
  /** What's set there, by variable: a key's or a held-back secret's id, or "" for a plain secret's value. */
  readonly names: Readonly<Record<string, string>>;
}

/** What a running machine's key door has. Plain data: ContainerDomain keeps it, afresh at each start. */
interface HeldThere {
  /** Those from the start: a codespace's person's own, or in an agent's own machine the agent's. */
  readonly persons: Hosts;
  /** An agent's own machine's; undefined: a codespace, or one started before this was kept. */
  readonly settled?: Settled | undefined;
  /** Every host opened since the start. */
  readonly opened: readonly string[];
  /** The last launched last. */
  readonly sessions: readonly {
    readonly session: string;
    readonly hosts: Hosts;
    /** undefined: launched before this was kept. */
    readonly settled?: Settled | undefined;
  }[];
}

const atStart = (
  persons: AgentKeys.AgentKeys,
  settled?: Settled,
): HeldThere => ({
  persons: [...persons.hosts],
  opened: [...persons.hosts.keys()],
  sessions: [],
  settled,
});

/** What's settled where `keys` were made of `held`, beside plain secrets called `plain`. */
const settledOf = (
  repoId: number | null,
  plain: readonly string[],
  held: readonly AgentKeys.HeldKey[],
  keys: AgentKeys.AgentKeys,
): Settled => ({
  repoId,
  names: Object.fromEntries([
    ...plain.map((name) => [name, ""] as const),
    ...held
      .filter(({ name }) => name in keys.env)
      .map(({ name, key }) => [name, key] as const),
  ]),
});

/** What was settled for `session`, or in an agent's own machine (null) for its agent. */
const settledFor = (
  there: HeldThere,
  session: string | null,
): Settled | undefined =>
  session === null
    ? there.settled
    : there.sessions.find((s) => s.session === session)?.settled;

/** Those of `held` there's room for, each with its id as `session`'s; in an agent's own machine (null), its own. */
function fitting(
  there: HeldThere,
  session: string | null,
  held: readonly AgentKeys.HeldKey[],
): AgentKeys.HeldKey[] {
  const opened = new Set(there.opened);
  return held.flatMap((k) => {
    const more = new Set(
      k.hosts.map((h) => h.toLowerCase()).filter((h) => !opened.has(h)),
    );
    if (opened.size + more.size > MAX_HOSTS) return [];
    for (const h of more) opened.add(h);
    return [
      session === null ? k : { ...k, key: SecretUse.ofSession(k.key, session) },
    ];
  });
}

/** An agent's own machine as its session is launched again: with `keys`, in place of what it had. */
const again = (
  there: HeldThere,
  keys: AgentKeys.AgentKeys,
  settled: Settled,
): HeldThere => ({
  ...there,
  persons: [...keys.hosts],
  opened: [...new Set([...there.opened, ...keys.hosts.keys()])],
  settled,
});

/** With `keys` as `session`'s, in place of what it had. */
function launched(
  there: HeldThere,
  session: string,
  keys: AgentKeys.AgentKeys,
  settled?: Settled,
): HeldThere {
  return {
    ...there,
    opened: [...new Set([...there.opened, ...keys.hosts.keys()])],
    sessions: [
      ...there.sessions.filter((s) => s.session !== session),
      { session, hosts: [...keys.hosts], settled },
    ].slice(-MAX_SESSIONS),
  };
}

/**
 * With `keys`, just given, beside what `session` has (null: the agent whose own machine it is). A stand-in it had
 * under the same name stays on the door until the machine stops, since a program started before may still send it.
 * Given again, the same key is there once.
 */
function given(
  there: HeldThere,
  session: string | null,
  key: AgentKeys.HeldKey,
  keys: AgentKeys.AgentKeys,
): HeldThere {
  const settle = (settled: Settled | undefined): Settled | undefined =>
    settled === undefined
      ? undefined
      : { ...settled, names: { ...settled.names, [key.name]: key.key } };
  const opened = [...new Set([...there.opened, ...keys.hosts.keys()])];
  const beside = (hosts: Hosts): Hosts => [
    ...hosts,
    ...[...keys.hosts].filter(
      ([host, standIns]) =>
        !standIns.every((s) =>
          hosts.some(
            ([h, there]) => h === host && there.some((t) => t.key === s.key),
          ),
        ),
    ),
  ];
  return session === null
    ? {
        ...there,
        opened,
        persons: beside(there.persons),
        settled: settle(there.settled),
      }
    : {
        ...there,
        opened,
        sessions: there.sessions.map((s) =>
          s.session === session
            ? {
                ...s,
                hosts: beside(s.hosts),
                settled: settle(s.settled),
              }
            : s,
        ),
      };
}

/** Every stand-in that goes to `host`. */
const standInsFor = (there: HeldThere, host: string): KeySwap.StandIn[] =>
  [there.persons, ...there.sessions.map((s) => s.hosts)].flatMap((hosts) =>
    hosts.flatMap(([h, standIns]) => (h === host ? standIns : [])),
  );

export type { HeldThere, Settled };
export {
  MAX_HOSTS,
  MAX_SESSIONS,
  again,
  atStart,
  fitting,
  given,
  launched,
  settledFor,
  settledOf,
  standInsFor,
};
