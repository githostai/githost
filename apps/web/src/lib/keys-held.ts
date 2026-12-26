// Who has a key kept for a person or an organization (Settings › Keys), what used it last, and which other key
// of the same name an agent uses in its place: what the list and a key's own page say. Pure, so it's tested
// without a Worker. The server decides which key an agent uses; nothing here works that out again.
import type * as Inbound from "@githost/lib/inbound";
import type * as KeyPlace from "@githost/lib/key-place";

/** Who did something to a key, and when. */
export interface KeyAct {
  readonly by: string | undefined;
  readonly byViewer: boolean;
  readonly at: number;
}

/** The last use of a key that ended: whose, who ended it, and when. */
export interface KeyTaken {
  readonly who: "agent" | "repository" | "workflows" | "mirror";
  /** The agent's `owner/name` and id; null for a repository, its workflows or its mirror. */
  readonly agent: {
    readonly id: number;
    readonly login: string | undefined;
  } | null;
  /** Who took it away; undefined for someone the directory has no more, or a transfer. */
  readonly by: string | undefined;
  readonly byViewer: boolean;
  readonly at: number;
  /** It ended when the repository changed hands, not because someone took it away. */
  readonly transferred: boolean;
  /** Everyone who lost it in that act, by name; null while an agent has the key. */
  readonly all: KeyLost | null;
}

/** Agents and repositories that lost a key together, by name: undefined for one that's gone, or that the reader can't open. */
export interface KeyLost {
  readonly agents: readonly (string | undefined)[];
  readonly repositories: readonly (string | undefined)[];
}

/** Whom a key was last taken from: both empty where it was only workflows or the mirror. */
export const takenFrom = (t: KeyTaken): KeyLost =>
  t.all ?? {
    agents: t.agent === null ? [] : [t.agent.login],
    repositories: [],
  };

/** Another key of the same name: whose, and its own page. */
export interface OtherKey {
  readonly level: "repository" | "organization" | "person";
  /** `ada/atlas`, or the organization's or person's login; undefined for one the reader can't open, or that's gone. */
  readonly of: string | undefined;
  readonly href: string | undefined;
}

/** Where an agent was working as it used a key: in a repository, in none, or in one the reader can't open. */
export type UsedIn =
  | { readonly kind: "repository"; readonly name: string }
  | { readonly kind: "none" }
  | { readonly kind: "hidden" };

/** Where an agent runs, as its last start had it. It can use no key on somebody's own computer. */
export type RunsOn = "githost" | "codespace" | "computer";

/** What the agent's machine said of a key given while it ran: `notSet` null, it's set there. */
export interface KeyThere {
  readonly at: number;
  readonly notSet: Inbound.KeyNotSet | null;
}

/**
 * Why an agent hasn't a key it was given, where somebody can do something about it or would wonder; undefined where
 * it has it, will have it by itself, or has used it since.
 */
export function notSetText(
  there: KeyThere | null,
  usedAt: number | null,
): string | undefined {
  if (there === null || (usedAt !== null && usedAt >= there.at))
    return undefined;
  switch (there.notSet) {
    case "name-taken":
      return "It was running with another key or secret of this name, which it keeps until it next starts.";
    case "no-room":
      return "It had keys for as many addresses as its machine takes. Take away one it doesn't need, and it has this one when it next starts.";
    case "no-host":
      return "It can't use this: it's only for addresses of githost's own or Claude's, and no saved key is sent there.";
    default:
      return undefined;
  }
}

/** An agent a key was given to. */
export interface KeyHolder {
  readonly agentId: number;
  /** `owner/name`; undefined when the directory has it no more. */
  readonly login: string | undefined;
  /** Who gave it. */
  readonly from: string | undefined;
  readonly fromViewer: boolean;
  /** The last moment it may use it; null: until it's taken away. */
  readonly until: number | null;
  /** It may let agents below it use the key too. */
  readonly mayPassOn: boolean;
  /** Stopped or paused by somebody: it uses no key until it's started again. */
  readonly stopped: boolean;
  readonly givenAt: number;
  /** At work this moment, as far as is known: said only on a key's own page. */
  readonly atWork: boolean;
  /** Undefined for one that has never started, or where that isn't known. */
  readonly runsOn: RunsOn | undefined;
  /** When it last sent a request with it in each place it was working, latest first. */
  readonly used: readonly { readonly at: number; readonly in: UsedIn }[];
  /** What its machine said of the key, where it was given while the agent ran. */
  readonly there: KeyThere | null;
  /** The agents below it that it passed the key on to: they have it for as long as it does. */
  readonly passedTo: readonly KeyPassed[];
  /** The keys of this name it uses in place of this one, each where it's nearer. */
  readonly instead: readonly OtherKey[];
}

/**
 * What a person said of an agent's use of a key. The agent may have the same key from another agent too, which is a use
 * of its own, may be the older one, and never says no: so the first use found isn't the answer.
 */
export const personsUse = <
  U extends { readonly agentId: number; readonly fromId: number | null },
>(
  users: readonly U[],
  agentId: number,
): U | undefined =>
  users.find((u) => u.agentId === agentId && u.fromId === null);

/** The agents, by name, whose key an agent may pass on now, whatever a person said of the use they gave it. */
export const passableFrom = (
  passed: readonly Pick<
    KeyPassed,
    "agentId" | "from" | "until" | "mayPassOn"
  >[],
  agentId: number,
  now: number,
): readonly (string | undefined)[] =>
  passed
    .filter((u) => u.agentId === agentId && u.mayPassOn && !ended(u, now))
    .map((u) => u.from);

/**
 * Said right after an agent is given a key: whoever typed its name may not have known what it had before. `also`: the
 * agents it has the same key from and may pass on (passableFrom).
 */
export function passOnText(
  mayPassOn: boolean,
  also: readonly (string | undefined)[],
): string {
  if (mayPassOn) return "It may let agents below it use the key too.";
  if (also.length === 0) return "It may not let agents below it use the key.";
  return `It also has the key from ${names.format([...new Set(also.map((l) => l ?? "an agent that's gone"))])}, and may still let agents below it use the key that way.`;
}

/**
 * The same, beside an agent that has the key, for whoever comes back to check (githost#388). Said both ways: a page that
 * said it only of those that may left a no looking like nothing was known.
 */
export function passOnFact(
  mayPassOn: boolean,
  also: readonly (string | undefined)[],
): string {
  if (mayPassOn) return "May pass it on";
  if (also.length === 0) return "May not pass it on";
  return `May pass on the one it got from ${names.format([...new Set(also.map((l) => l ?? "an agent that's gone"))])}`;
}

/** An agent's use of a key, as far as who has it through whom goes: `fromId` null where a person gave it. */
export interface KeyUse {
  readonly agentId: number;
  readonly login: string | undefined;
  readonly fromId: number | null;
  readonly until: number | null;
  readonly mayPassOn: boolean;
}

/** Every use of an account's key, those passed on included. */
export const usesOf = (
  agents: readonly (Omit<KeyUse, "fromId"> & {
    readonly passedTo: readonly KeyUse[];
  })[],
): readonly KeyUse[] =>
  agents.flatMap((h) => [{ ...h, fromId: null }, ...h.passedTo]);

/**
 * The agents left without the key when `agentId` is given it again and may not pass it on, by name: what it passed on
 * ends, and so on down, except for one that has the key some other way too. The server does the same
 * (apps/repo/src/keys/keys-sql.ts settlePassed).
 */
export function losesBelow(
  uses: readonly KeyUse[],
  agentId: number,
  now: number,
): readonly string[] {
  const had = uses.filter((u) => !ended(u, now));
  let has = had.map((u) =>
    u.agentId === agentId && u.fromId === null ? { ...u, mayPassOn: false } : u,
  );
  const settle = (id: number): void => {
    if (has.some((u) => u.agentId === id && u.mayPassOn)) return;
    const gone = has.filter((u) => u.fromId === id);
    has = has.filter((u) => u.fromId !== id);
    for (const u of gone) settle(u.agentId);
  };
  settle(agentId);
  const left = new Set(has.map((u) => u.agentId));
  return [
    ...new Set(
      had
        .filter((u) => !left.has(u.agentId))
        .map((u) => u.login ?? "an agent that's gone"),
    ),
  ];
}

/** Names said at once; the rest are counted. */
const LOST_NAMED = 5;
export const namesOf = (all: readonly string[], total = all.length): string => {
  const named = all.slice(0, LOST_NAMED);
  const rest = total - named.length;
  return names.format(
    rest > 0 ? [...named, `${String(rest)} more`] : [...named],
  );
};

/** For the page after: who lost it, in its address, since the key no longer has them. */
export const lostQuery = (
  lost: readonly string[],
): Readonly<Record<string, string>> =>
  lost.length === 0
    ? {}
    : {
        lost: lost
          .filter((l) => LOGIN.test(l))
          .slice(0, LOST_NAMED)
          .join(","),
        of: String(lost.length),
      };
const LOGIN = /^[\w.-]+\/[\w.-]+$/;

/** What that page says of them, "" for nobody. One that has the key now isn't said to have lost it. */
export function lostText(
  q: URLSearchParams,
  uses: readonly KeyUse[],
  now: number,
): string {
  const has = new Set(
    uses.filter((u) => !ended(u, now)).map((u) => u.login ?? ""),
  );
  const lost = (q.get("lost") ?? "")
    .split(",")
    .filter((l) => LOGIN.test(l) && !has.has(l));
  if (lost.length === 0) return "";
  const of = Number(q.get("of"));
  return ` So ${namesOf(lost, Number.isSafeInteger(of) ? Math.max(of, lost.length) : lost.length)} can't use it anymore.`;
}

/** Beside the box, before it's pressed: each agent that passed the key on, and who loses it if that's taken back. */
export const passersOf = (
  uses: readonly KeyUse[],
  /** The agent named in the form; "" for none yet. */
  to: string,
  now: number,
): readonly { readonly login: string; readonly lose: string }[] =>
  uses.flatMap((u) => {
    if (u.fromId !== null || u.login === undefined || ended(u, now)) return [];
    if (to !== "" && u.login !== to) return [];
    const lose = losesBelow(uses, u.agentId, now);
    return lose.length === 0 ? [] : [{ login: u.login, lose: namesOf(lose) }];
  });

/** An agent another one passed the key on to. */
export interface KeyPassed {
  readonly agentId: number;
  /** The agent it got it from. */
  readonly fromId: number | null;
  readonly login: string | undefined;
  /** The agent it got it from; undefined when the directory has it no more. */
  readonly from: string | undefined;
  /** The last moment it may use it; null: for as long as the one it came from. */
  readonly until: number | null;
  /** It passed the key on in its turn, so others lose it with it. */
  readonly passedOn: boolean;
  /** It may pass the key on in its turn. */
  readonly mayPassOn: boolean;
  readonly stopped: boolean;
  readonly givenAt: number;
  readonly atWork: boolean;
  /** When it last sent a request with it in each place, latest first. */
  readonly used: KeyHolder["used"];
}

/** A repository an organization's key was given to: every agent that may write there has it, while it works there. */
export interface KeyRepository {
  readonly repoId: number;
  /** Undefined once it's gone. */
  readonly name: string | undefined;
  readonly from: string | undefined;
  readonly fromViewer: boolean;
  /** The last moment its agents may use it there; null: until it's taken away. */
  readonly until: number | null;
  /** Whether it's still the organization's: once it isn't, nobody has the key there. */
  readonly ours: boolean;
  /** How many agents may write there now; null when that wasn't counted. */
  readonly agents: number | null;
}

/** The last request anyone sent with a key. */
export interface KeyLastUse {
  readonly at: number;
  /** The agent; undefined when the directory has it no more. */
  readonly by: string | undefined;
  readonly in: UsedIn;
}

/** Everyone a key was given to. */
export interface KeyHeld {
  readonly agents: readonly KeyHolder[];
  /** Always empty for a person's. */
  readonly repositories: readonly KeyRepository[];
}

/** A key as the list has it: the first few that have it, and how many more do. */
export interface AccountKeyRow extends KeyHeld {
  /** Agents that have it, and repositories where any may, past those named here. */
  readonly moreAgents: number;
  readonly moreRepositories: number;
  readonly number: number;
  readonly name: string;
  readonly about: string;
  readonly hosts: readonly string[];
  readonly lastUsed: KeyLastUse | null;
}

/** How many of the repositories with keys of their own show before the rest fold away. */
export const KEEPING_SHOWN = 10;

/** The repositories that keep keys of their own, which the list of an account's keys hasn't. */
export interface KeysElsewhere {
  readonly repositories: readonly {
    /** `owner/name`. */
    readonly name: string;
    readonly keys: number;
  }[];
  /** How many more there are; null when that wasn't counted. */
  readonly more: number | null;
}

export interface AccountKey extends Omit<
  AccountKeyRow,
  "moreAgents" | "moreRepositories"
> {
  readonly version: number;
  readonly where: KeyPlace.Place;
  readonly saved: KeyAct;
  readonly changed: KeyAct;
  /** The last use that ended; null: none has. */
  readonly taken: KeyTaken | null;
  readonly restored: boolean;
}

/** Why an agent that runs on somebody's own computer can't use a key it's given; undefined where it can. */
export const outOfReach = (on: RunsOn | undefined): string | undefined =>
  on === "computer"
    ? "Runs on a computer, where agents can't use keys"
    : undefined;

const names = new Intl.ListFormat("en", { type: "conjunction" });

/** The agents one passed a key on to, by name while they're few: "rhea/docs and rhea/fixer", or "5 agents". */
export function passedText(to: readonly Pick<KeyPassed, "login">[]): string {
  const known = to.flatMap((a) => (a.login === undefined ? [] : [a.login]));
  return known.length === to.length && to.length <= 3
    ? names.format(known)
    : `${String(to.length)} agents`;
}

/** Whether a time with a key has run out. */
export const ended = (h: Pick<KeyHolder, "until">, now: number): boolean =>
  h.until !== null && h.until <= now;

/** Who has the key now: agents whose time hasn't run out, and repositories where any agent may write. */
export function whoHas(held: KeyHeld, now: number) {
  const agents = held.agents.filter((h) => !ended(h, now));
  const repositories = held.repositories.filter(
    (r) => r.ours && r.agents !== 0 && !ended(r, now),
  );
  return {
    agents,
    repositories,
    nobody: agents.length === 0 && repositories.length === 0,
    /** Agents whose time with it ran out, the latest first. */
    had: held.agents
      .filter((h) => ended(h, now))
      .toSorted((a, b) => (b.until ?? 0) - (a.until ?? 0)),
  };
}

const DAY = 24 * 60 * 60_000;
const WEEK = 7 * DAY;
/** How long the record of a key's use goes back. */
const RECORD = 90 * DAY;

/** Whether nothing in the record since `givenAt` means it was never used since: past the record, only that long. */
export const recordHasAll = (givenAt: number, now: number): boolean =>
  givenAt > now - RECORD;

/** Agents by name while they're few, then how many more. */
function fewNamed(agents: readonly { readonly login: string | undefined }[]) {
  const shown = agents
    .slice(0, agents.length > 5 ? 4 : 5)
    .map((a) => a.login ?? "an agent that's gone");
  const more = agents.length - shown.length;
  return names.format([
    ...shown,
    ...(more > 0 ? [`${String(more)} more`] : []),
  ]);
}

/** Whose work stops when a key goes, for somebody who'd warn them. */
export interface Lately {
  /** Those at work now; undefined where none is, as far as githost knows. */
  readonly atWork: string | undefined;
  /** Those that used it in the last week, latest first; undefined where none did. */
  readonly used: string | undefined;
  /** Some have it through a repository alone, and who they are isn't known here. */
  readonly through: boolean;
}

/** Whose work stops, named while they're few (KeyLately.astro says it). Undefined where no agent has the key by name. */
export function latelyOf(
  agents: readonly {
    readonly login: string | undefined;
    readonly at: number | null;
    readonly atWork: boolean;
  }[],
  now: number,
  through = false,
): Lately | undefined {
  if (agents.length === 0) return undefined;
  const used = agents
    .flatMap((a) =>
      a.at === null || a.at <= now - WEEK ? [] : [{ ...a, at: a.at }],
    )
    .toSorted((a, b) => b.at - a.at);
  const busy = agents.filter((a) => a.atWork);
  return {
    atWork: busy.length === 0 ? undefined : fewNamed(busy),
    used: used.length === 0 ? undefined : fewNamed(used),
    through,
  };
}

/** What somebody about to take the key from everyone, or remove it, wants to know: whose work stops, and what that leaves alone. */
export function beforeTakingAll(
  agents: readonly KeyHolder[],
  now: number,
  through: boolean,
) {
  return {
    lately: latelyOf(
      agents
        .flatMap((h) => [h, ...h.passedTo])
        .map((h) => ({
          login: h.login,
          at: h.used[0]?.at ?? null,
          atWork: h.atWork,
        })),
      now,
      through,
    ),
    /** Whose other keys of the same name some of them use instead, each once. */
    others: [
      ...new Set(
        agents.flatMap((h) =>
          h.instead.map(
            (k) =>
              k.of ??
              (k.level === "repository"
                ? "a repository you can't open"
                : "another account"),
          ),
        ),
      ),
    ],
  };
}
