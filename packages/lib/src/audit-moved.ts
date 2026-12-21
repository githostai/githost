// An audit entry (audit.ts) carried to another instance by a backup and its restore. Every instance gives
// its own ids, so each id in an entry is turned into the one the same thing has there. One that has nothing there
// gets a number no account, repository, team or Project can have (`absent`), so it never names a
// stranger, and the name it had goes with it in audit_names.
//
// Which fields hold an id is listed by what the entry is about (STATE_IDS). An AuditWhat with no line
// there doesn't compile.
import type * as Audit from "./audit.ts";

/** What an id in an entry names. A key's, and a workflow's or a mirror's, has its repository's in it. */
type MovedKind = "account" | "repository" | "team" | "project";

/** What `id` is on the other instance, or the same id for a walk that only looks. */
type MovedId = (kind: MovedKind, id: number) => number;

/** How a field of `before` or `after` holds ids: one, or a list of them (a word, as "all", is left). */
interface StateIds {
  readonly one?: Readonly<Record<string, MovedKind>>;
  readonly list?: Readonly<Record<string, MovedKind>>;
  /** A field that holds another such state. */
  readonly within?: Readonly<Record<string, StateIds>>;
}

// Any field whose name ends in `By` is an account's id too, whatever the entry is about (moveState).
// Not here, since they aren't ids the instance gives in order: tokens, sessions, and a deleted run's or
// webhook's own number. A key's `restoredFrom` is a number on the instance it was first sealed at, which a restore
// never changes.
const NONE: StateIds = {};
const STATE_IDS: Readonly<Record<Audit.What, StateIds>> = {
  repository: { one: { ownerId: "account" } },
  computer: NONE,
  account: NONE,
  role: NONE,
  "shut-out": NONE,
  member: NONE,
  "base-role": NONE,
  team: NONE,
  "team-member": NONE,
  invitation: NONE,
  grant: { within: { grant: { list: { repos: "repository" } } } },
  "may-start": NONE,
  token: {
    one: { agentsOrg: "account" },
    list: { repositories: "repository" },
  },
  key: { one: { saverHome: "account" } },
  "key-use": { one: { from: "account" } },
  secret: NONE,
  "secret-use": NONE,
  mods: NONE,
  "computer-use": NONE,
  "computer-workflows": NONE,
  codespaces: NONE,
  "writers-bring": NONE,
  codespace: NONE,
  rule: {
    within: { rule: { list: { bypass: "account", bypassTeams: "team" } } },
  },
  bypass: NONE,
  webhook: NONE,
  visibility: NONE,
  owner: { one: { ownerId: "account" } },
  agent: {
    one: { owner: "account", creator: "account" },
    list: { chain: "account" },
  },
  stop: { one: { by: "account" } },
  funds: NONE,
  creator: { one: { creator: "account" } },
  goal: NONE,
  model: NONE,
  export: { one: { repository: "repository", project: "project" } },
  machine: NONE,
  "push-protection-bypass": NONE,
  import: NONE,
  run: NONE,
  "sign-in": NONE,
  "sign-in-method": NONE,
  "site-admin": NONE,
  app: NONE,
};

/** The numbers from here to 0 are the same on every instance: the ghost, and githost's own bots. */
const FIXED = -100;

/**
 * The number for an id whose thing isn't on this instance: always below FIXED, and never the same for
 * two ids, so a log restored again and again never has two people meet on one number, nor one of them
 * on an account's. An id that came positive lands on an even number and one already absent on an odd
 * one, counting down from FIXED. Undefined once it would be too large to hold exactly: each restore
 * about doubles it.
 */
function absent(id: number): number | undefined {
  if (id <= 0 && id >= FIXED) return id;
  const to = FIXED - (id > 0 ? 2 * id : 2 * (FIXED - id) - 1);
  return Number.isSafeInteger(to) ? to : undefined;
}

const isId = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v);

/** `state` with each id it holds turned by `to`, its other fields as they were. */
function moveState(
  state: Audit.State,
  ids: StateIds,
  to: MovedId,
): Audit.State {
  return Object.fromEntries(
    Object.entries(state).map(([name, v]) => {
      const one = ids.one?.[name] ?? (name.endsWith("By") ? "account" : null);
      if (one !== null && isId(v)) return [name, to(one, v)];
      const list = ids.list?.[name];
      if (list !== undefined && Array.isArray(v))
        return [name, v.map((id: unknown) => (isId(id) ? to(list, id) : id))];
      const within = ids.within?.[name];
      if (
        within !== undefined &&
        typeof v === "object" &&
        v !== null &&
        !Array.isArray(v)
      )
        return [name, moveState(v as Audit.State, within, to)];
      return [name, v];
    }),
  );
}

/** `r12.3` or `r12`, a key or what may use it, by its repository; other text as it was. */
function moveScope(id: string, to: MovedId): string {
  const found = /^r(-?\d+)(\.\d+)?$/.exec(id);
  return found === null
    ? id
    : "r" + String(to("repository", Number(found[1]))) + (found[2] ?? "");
}

/** What a `who` or an `on` of each kind holds. `scope`: text with its repository's number in it. */
const REF_IDS: Readonly<
  Record<Audit.Who["kind"] | Audit.On["kind"], MovedKind | "scope" | "none">
> = {
  account: "account",
  agent: "account",
  organization: "account",
  everyone: "account",
  team: "team",
  repository: "repository",
  project: "project",
  key: "scope",
  workflows: "scope",
  mirror: "scope",
  // Nothing has written one yet.
  computer: "none",
};

function moveRef<T extends Audit.Who | Audit.On>(ref: T, to: MovedId): T {
  const holds = REF_IDS[ref.kind];
  if (holds === "none") return ref;
  if (holds === "scope") return { ...ref, id: moveScope(String(ref.id), to) };
  const id = Number(ref.id);
  return isId(id) ? { ...ref, id: to(holds, id) } : ref;
}

/** `entry` with every id in it turned by `to`, and everything else as it was written. */
function moveEntry(entry: Audit.Entry, to: MovedId): Audit.Entry {
  const { by, who, before, after } = entry;
  const account = (id: number): number => to("account", id);
  // An entry written by a later githost may be about something this one has no line for.
  const ids = (STATE_IDS as Readonly<Record<string, StateIds | undefined>>)[
    entry.what
  ];
  if (ids === undefined)
    throw new RangeError("no list of the ids in a " + entry.what + " entry");
  return {
    ...entry,
    by:
      by === null
        ? null
        : {
            ...by,
            id: account(by.id),
            owner: by.owner === null ? null : account(by.owner),
            chain: by.chain.map(account),
          },
    who: who === null ? null : moveRef(who, to),
    on: moveRef(entry.on, to),
    before: before === null ? null : moveState(before, ids, to),
    after: after === null ? null : moveState(after, ids, to),
  };
}

/** The id a kept name is under (audit_names, where ids are text), turned by `to`. */
function moveNamed(kind: Audit.Named, id: string, to: MovedId): string {
  // A token's id, and an identity's digest, are the same on every instance.
  if (kind === "token" || kind === "sign-in") return id;
  if (kind === "key") return moveScope(id, to);
  const n = Number(id);
  return isId(n) ? String(to(kind, n)) : id;
}

/** The ids `walk` comes to, by what they name, each once. */
function idsIn(
  walk: (to: MovedId) => unknown,
): Readonly<Record<MovedKind, ReadonlySet<number>>> {
  const found = {
    account: new Set<number>(),
    repository: new Set<number>(),
    team: new Set<number>(),
    project: new Set<number>(),
  };
  walk((kind, id) => {
    found[kind].add(id);
    return id;
  });
  return found;
}

export type { MovedId as To, MovedKind as Kind };
export { absent, moveEntry as entry, moveNamed as named, idsIn, STATE_IDS };
