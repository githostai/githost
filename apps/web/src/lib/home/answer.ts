// Home's opening line and what it rests on: how the work is going, in a sentence, from what stopped
// the agents the viewer answers for and what they spent (@githost/rest/home). No reads, so tests run
// it as it is.
//
// What's the reader's to put right comes from their own Tenant, told by every organization they have agents in
// (GET /user/home/needs), so it covers all of them. What another agent can put right is that agent's, and isn't here.
//
// It says only what those reads know. A default branch failing in a repository the work is in
// (./failing.ts) comes first. Those it didn't read may fail too, so it never says all is well; a read
// that failed is said, and never read as nothing wrong.

import { isCause } from "@githost/lib/causes";
import type { Needs, Spend } from "@githost/rest/home";
import { failingTitle, type Failing } from "./failing.ts";

/** The agents one cause has, as Home says it. */
export interface Incident {
  /** What they need, as GET /user/home/needs names it, so a page can list just those; null for one about a lead and whoever waits for it. */
  readonly need: string | null;
  /** One of lib's causes; null where it isn't known, or it's a lead somebody stopped. */
  readonly cause: string | null;
  /** Who could put it right; a null login where that isn't the reader's to know. */
  readonly about: {
    readonly type: "Bot" | "User";
    readonly login: string | null;
  };
  /** The computer that has to be put right, by id, where it's one for all of them: the reader's own (`owner` null), or an organization's. */
  readonly machine: {
    readonly id: string;
    readonly owner: string | null;
  } | null;
  /** Whom they belong to, where it's one person or organization. */
  readonly owner: string | null;
  readonly since: string;
  readonly until: string | null;
  /** They go on by themselves. */
  readonly by_itself: boolean;
  readonly agents_count: number;
  /** The one agent, by login, where it's one and it's named. */
  readonly agent: string | null;
}

/** A part of the page that failed to read. */
export type Failed = null;

const KINDS = ["wrong", "idle", "unheard", "waits"] as const;

/** One thing that went wrong: one cause, however many agents it stopped. */
export interface Trouble {
  readonly incident: Incident;
  /** What happened, as a sentence without its period: "21 agents are out of budget". */
  readonly title: string;
  /** Why, or what happens next by itself; null where the title says it all. */
  readonly detail: string | null;
  /** Theirs to put right, then stopped with a goal not done, which nothing is wrong with, then not getting messages, which may still be at work, then going on by itself: the entries' order. */
  readonly kind: (typeof KINDS)[number];
  /** The one agent it happened to, by login, where the incident is about one; else null. */
  readonly agent: string | null;
  /** What a person can do about it: the words, and whom or what it's done to. */
  readonly act:
    | {
        readonly kind: "fund" | "restart" | "renew" | "wake" | "write";
        readonly agent: string;
      }
    /** Where the account's keys are saved: `org`, or null for the reader's own. */
    | { readonly kind: "key"; readonly org: string | null }
    /** Where the reader's own sign-in for Remote Control is saved. */
    | { readonly kind: "sign-in" }
    /** A computer by id, the reader's own or `org`'s: its page names it and says what's wrong there. */
    | {
        readonly kind: "computer";
        readonly id: string;
        readonly org: string | null;
      }
    | { readonly kind: "agents" }
    | null;
}

const shortOf = (login: string): string => login.split("/").at(-1) ?? login;
const agents = (n: number): string =>
  n === 1 ? "An agent" : `${String(n)} agents`;

/** What an agent's own failure is, after its name, and after a count of several; the cause's own words (@githost/auth's ending.ts) said of them. */
const OWN: Readonly<Record<string, readonly [string, string]>> = {
  "fetch-failed": [
    "stopped: it couldn't fetch its repository",
    "stopped: they couldn't fetch their repositories",
  ],
  "role-unread": [
    "stopped: it couldn't read its role",
    "stopped: they couldn't read their roles",
  ],
  "memory-failed": [
    "stopped: its memory couldn't be restored or saved",
    "stopped: their memory couldn't be restored or saved",
  ],
  "turn-refused": [
    "stopped: Claude refused its last turn",
    "stopped: Claude refused their last turns",
  ],
  unanswered: [
    "didn't answer after its last start",
    "didn't answer after their last starts",
  ],
  "no-model": [
    "stopped: its model wasn't found",
    "stopped: their models weren't found",
  ],
  "no-key": [
    "stopped: there's no Claude secret for it to use",
    "stopped: there's no Claude secret for them to use",
  ],
  "not-theirs": [
    "can't start: its machine isn't one you can start agents on",
    "can't start: their machines aren't ones you can start agents on",
  ],
  "wake-refused": [
    "stopped, and couldn't be woken",
    "stopped, and couldn't be woken",
  ],
  "start-failed": ["couldn't start", "couldn't start"],
};

/** One incident in a person's words. `viewer` is the reader's login. */
function troubleOf(
  i: Incident,
  viewer: string | null,
  when: (ms: number) => string,
): Trouble {
  const n = i.agents_count;
  // The one agent it stopped, where it stopped one and the read names it.
  const one = n === 1 ? i.agent : null;
  const who = one !== null ? shortOf(one) : agents(n);
  const is = n === 1 ? "is" : "are";
  const it = n === 1 ? "it" : "they";
  // One is named again: "it" could be the money, the computer or the agent that waits for this one.
  const they = n > 1 ? "They" : one !== null ? shortOf(one) : "The agent";
  const bot = i.about.type === "Bot" ? i.about.login : null;
  const goes = n === 1 ? "goes" : "go";
  const self = n === 1 ? "itself" : "themselves";
  const until = i.until === null ? null : Date.parse(i.until);
  // A key or sign-in that was refused: asleep, a new one wakes it; refused as it started, it needs starting again (githost#470).
  const saveNew =
    n === 1
      ? "Save a new one. If the agent was working, it goes on by itself; if the agent couldn't start, start it again."
      : "Save a new one. Agents that were working go on by themselves; agents that couldn't start need starting again.";
  const base = {
    incident: i,
    kind: i.by_itself ? ("waits" as const) : ("wrong" as const),
    agent: one,
  };
  const many: Trouble["act"] = { kind: "agents" };
  // Of several on one computer, that's where somebody has to go. One agent's own page says which it's on.
  const there: Trouble["act"] =
    n > 1 && i.machine !== null
      ? { kind: "computer", id: i.machine.id, org: i.machine.owner }
      : many;
  switch (i.cause) {
    case "budget":
      // `about` is the agent whose budget they spend, or whoever funds them: the read doesn't say
      // which, so this says only what holds for both.
      return {
        ...base,
        title: `${who} ${is} out of budget`,
        detail:
          bot !== null
            ? `The money comes from ${shortOf(bot)}. ${they} ${n === 1 ? "goes" : "go"} on from where ${it} stopped once there's more.`
            : i.about.login !== null && i.about.login === viewer
              ? `The money comes from you. ${they} ${n === 1 ? "goes" : "go"} on from where ${it} stopped once there's more.`
              : i.about.login !== null
                ? // Another person or an organization: named, so two budgets that ran out read apart.
                  `The money comes from ${i.about.login}. ${they} ${n === 1 ? "goes" : "go"} on from where ${it} stopped once there's more.`
                : `${they} ${n === 1 ? "goes" : "go"} on from where ${it} stopped once there's more.`,
        // Whoever funds it funds it: the agent whose budget it spends, or the reader's own agent.
        act:
          bot !== null
            ? { kind: "fund", agent: bot }
            : one !== null && i.about.login !== null && i.about.login === viewer
              ? { kind: "fund", agent: one }
              : many,
      };
    case "limit":
      return i.by_itself
        ? {
            ...base,
            title: `${who} ${n === 1 ? "waits" : "wait"} until ${i.about.type === "User" && i.about.login !== null ? "your" : n === 1 ? "its" : "their"} Claude limit lifts${until === null ? "" : ` ${when(until)}`}`,
            detail: `${they} ${goes} on by ${self}.`,
            act: null,
          }
        : {
            ...base,
            title: `${who} ${is} out of Claude usage`,
            detail: `${they} won't start again by ${self}.`,
            act: many,
          };
    case "no-place":
      return {
        ...base,
        title: `${who} ${n === 1 ? "waits" : "wait"} for a place to run`,
        detail: `As many agents are running as may at once. ${they} ${n === 1 ? "starts" : "start"} when another finishes.`,
        act: i.by_itself ? null : many,
      };
    case "machine-lost":
      return {
        ...base,
        title: `${who} stopped with ${n === 1 ? "its" : "their"} computer`,
        detail: `The ${n === 1 ? "computer" : "computers"} stopped answering.`,
        agent: one,
        act: one !== null ? { kind: "restart", agent: one } : many,
      };
    case "computer-removed":
      return {
        ...base,
        title: `${who} ended with ${n === 1 ? "its" : "their"} computer`,
        detail: `The computer was removed from githost. Start the ${n === 1 ? "agent" : "agents"} on another one.`,
        agent: one,
        act: one !== null ? { kind: "restart", agent: one } : many,
      };
    case "credential":
      return {
        ...base,
        title: `${who} can't use ${n === 1 ? "its" : "their"} Claude login`,
        detail: `The computer ${n === 1 ? "it's" : "they're"} on isn't signed in to Claude.`,
        act: there,
      };
    case "key-refused":
      return {
        ...base,
        title: `Claude refused the key or sign-in of ${one !== null ? shortOf(one) : n === 1 ? "an agent" : `${String(n)} agents`}`,
        detail: saveNew,
        // An agent on githost's own machine runs on a key its owner saved, whoever started it. Starting it
        // again on the one that was refused would be refused again.
        act:
          i.owner === null
            ? many
            : { kind: "key", org: i.owner === viewer ? null : i.owner },
      };
    case "sign-in-refused":
      return {
        ...base,
        title: `${who} can't use the Claude sign-in saved for Remote Control`,
        detail: saveNew,
        // It's one person's own. For an organization's agent that may be somebody else, whom its page names.
        act: i.owner === viewer ? { kind: "sign-in" } : many,
      };
    case "disk-full":
      return {
        ...base,
        title: `${who} stopped on a full disk`,
        detail: `The computer ${n === 1 ? "it's" : "they're"} on has no room left.`,
        act: there,
      };
    case "machine-limit":
      return {
        ...base,
        title: `${who} ${is} waiting: this month's limit on cloud machines is reached`,
        detail: `${they} ${n === 1 ? "carries" : "carry"} on by ${n === 1 ? "itself" : "themselves"} when the month turns or the limit is raised.`,
        // Its page says who raises it, and where.
        act: many,
      };
    case "machine-minutes":
      return {
        ...base,
        title: `${who} ${is} waiting: this month's machine minutes are used up`,
        detail:
          (i.about.login === null
            ? ""
            : `The minutes are ${i.about.login === viewer ? "your own" : `${i.about.login}'s`}. `) +
          `${they} ${n === 1 ? "carries" : "carry"} on by ${n === 1 ? "itself" : "themselves"} when the month turns or the plan has more.`,
        act: many,
      };
    case "no-machine":
    case "never-taken":
      return {
        ...base,
        title: `${who} couldn't start`,
        detail:
          i.cause === "no-machine"
            ? "No computer was free."
            : `The computer ${n === 1 ? "it runs" : "they run"} on was off.`,
        act: many,
      };
    default:
      // Held on a machine that's full (githost#157): no cause, since nothing went wrong.
      if (i.cause === null && i.by_itself)
        return {
          ...base,
          title: `${who} ${n === 1 ? "waits" : "wait"} for room on a machine`,
          detail: `${they} ${n === 1 ? "starts" : "start"} when another agent there finishes.`,
          act: null,
        };
      // Asleep or still up, it goes on in the same conversation: Wake is on its page (githost#915).
      if (i.cause === "turn-refused")
        return {
          ...base,
          title: `${who} ${OWN[i.cause]?.[n === 1 ? 0 : 1] ?? "stopped"}`,
          detail: `Wake, or a message, has ${n > 1 ? "each of them" : one !== null ? shortOf(one) : "the agent"} try again in the same conversation.`,
          act: one !== null ? { kind: "wake", agent: one } : many,
        };
      return {
        ...base,
        title: `${who} ${OWN[i.cause ?? ""]?.[n === 1 ? 0 : 1] ?? "stopped"}`,
        detail: null,
        act: one !== null ? { kind: "restart", agent: one } : many,
      };
  }
}

/** A group as an incident: `agent` names the one it's about, where it's one and the read names it. */
function incidentOf(
  g: Needs["groups"][number],
  n: number,
  agent: string | null,
  viewer: string | null,
): Incident {
  return {
    need: g.need,
    cause: g.why,
    about: g.yours
      ? { type: "User", login: viewer }
      : { type: "Bot", login: g.about?.login ?? null },
    machine: g.machine,
    owner: g.owner,
    since: g.since,
    until: g.until,
    by_itself: g.need === "waits",
    agents_count: n,
    agent,
  };
}

/** Theirs to put right, or to answer: what the opening line counts as wrong. */
export const isWrong = (t: Trouble): boolean =>
  t.kind === "wrong" || t.kind === "idle";

/** The most agents an entry about several names. */
const SOME = 3;
/** Who several agents are, the longest first: "tide-lead, scout and 13 more. "; "" where the read names none. */
function someOf(named: Needs["agents"], n: number): string {
  const names = named
    .flatMap((a) => (a.agent.login === null ? [] : [shortOf(a.agent.login)]))
    .slice(0, SOME);
  if (names.length === 0) return "";
  const more = n - names.length;
  const last = more > 0 ? `${String(more)} more` : names.pop();
  return `${names.length === 0 ? "" : `${names.join(", ")} and `}${last ?? ""}. `;
}

/** What it is that an agent isn't getting messages (session.ts unheardAt): it may still be working, and saying so. */
function noMessages(n: number, login: string | null): string {
  if (n > 1)
    return "The agents are running, but take nothing that's sent to them. Their computers may have stopped answering, or githost's plugin there.";
  const who = login === null ? "The agent" : shortOf(login);
  return `${who} is running, but takes nothing that's sent. ${login === null ? "Its" : `${who}'s`} computer may have stopped answering, or githost's plugin there.${login === null ? "" : ` Restarted, ${who} goes on with the same conversation and reads what was sent.`}`;
}

/** Of those that stopped hearing minutes ago (lib's unheard.ts): most hear again, so nothing is asked of anybody yet. */
const soonBack = (n: number): string =>
  n === 1
    ? "It may still be working, and most hear again by themselves within minutes."
    : "They may still be working, and most hear again by themselves within minutes.";

/** Agents that wait for a lead that can't act now, and how many. */
interface Under {
  readonly lead: string;
  readonly count: number;
  readonly since: string;
  /** The one that waits, where it's one and it's named. */
  readonly one: string | null;
}

/**
 * Who waits for whom, by the lead's login. With every agent named (`whole`) each says its lead; past the names, only
 * the groups that share one do. A lead that itself waits for one is on that one's line, with those under it: the one at
 * the top is the one to put right.
 */
function underLeads(needs: Needs, whole: boolean): ReadonlyMap<string, Under> {
  const by = new Map<string, Under>();
  const waitsFor = (from: {
    readonly need: string;
    readonly lead: { readonly login: string | null } | null;
  }): string | null =>
    from.need === "stuck" || from.need === "asks" || from.need === "idle"
      ? (from.lead?.login ?? null)
      : null;
  const above = new Map(
    needs.agents.flatMap((a) => {
      const lead = waitsFor(a);
      return a.agent.login === null || lead === null
        ? []
        : [[a.agent.login, lead] as const];
    }),
  );
  const topOf = (lead: string): string => {
    const seen = new Set<string>();
    let top = lead;
    for (
      let next = above.get(top);
      next !== undefined && !seen.has(next);
      next = above.get(top)
    ) {
      seen.add(next);
      top = next;
    }
    return top;
  };
  const add = (
    waited: string | null,
    count: number,
    since: string,
    one: string | null,
  ): void => {
    if (waited === null) return;
    const lead = topOf(waited);
    const had = by.get(lead);
    by.set(
      lead,
      had === undefined
        ? { lead, count, since, one }
        : {
            lead,
            count: had.count + count,
            since: had.since < since ? had.since : since,
            one: null,
          },
    );
  };
  if (whole)
    for (const a of needs.agents) add(waitsFor(a), 1, a.since, a.agent.login);
  else
    for (const g of needs.groups)
      add(waitsFor(g), g.agents_count, g.since, null);
  return by;
}

/**
 * What's the reader's to put right, most agents first, then what goes on by itself: one entry a cause, but the
 * agents that wait for a lead that can't act are one entry about that lead, with what's wrong with it, since putting
 * that right is what they need. `when` says a moment after "lifts": "at 5:00 AM".
 */
export function troublesOf(
  needs: Needs,
  viewer: string | null,
  when: (ms: number) => string,
): Trouble[] {
  const whole =
    needs.agents.length ===
    needs.groups.reduce((n, g) => n + g.agents_count, 0);
  const under = underLeads(needs, whole);
  const groupFor = (a: Needs["agents"][number]) => {
    const alike = needs.groups.filter(
      (g) => g.need === a.need && g.why === whyOf(a),
    );
    return alike.find((g) => g.lead?.login === a.lead?.login) ?? alike[0];
  };
  const troubles = needs.groups.flatMap((g): Trouble[] => {
    if (g.need === "asks" || !isOwnNeed(g)) return [];
    // Those that wait for a lead are on its line, and so is a lead that others wait for.
    const named = needs.agents.filter(
      (a) =>
        a.need === g.need &&
        whyOf(a) === g.why &&
        ((a.need !== "stuck" && a.need !== "idle") ||
          a.lead?.id === g.lead?.id) &&
        !under.has(a.agent.login ?? ""),
    );
    const n = whole ? named.length : g.agents_count;
    if (n === 0) return [];
    const one = n === 1 && named.length === 1 ? named[0] : undefined;
    if (g.need === "idle") {
      const agent = one?.agent.login ?? null;
      const who = agent === null ? agents(n) : shortOf(agent);
      return [
        {
          incident: incidentOf(g, n, agent, viewer),
          kind: "idle",
          title: `${who} stopped with ${n === 1 ? "its goal" : "their goals"} not done`,
          detail:
            agent === null
              ? `${someOf(named, n)}githost sees nothing in their way. Write to each of them, or change their goals.`
              : `githost sees nothing in the way. Write to ${who}, or change the goal.`,
          agent,
          act: agent === null ? { kind: "agents" } : { kind: "write", agent },
        },
      ];
    }
    if (g.need === "unheard") {
      const agent = one?.agent.login ?? null;
      const late = g.why === "late";
      const who = agent === null ? agents(n) : shortOf(agent);
      return [
        {
          incident: incidentOf(g, n, agent, viewer),
          kind: late ? "wrong" : "unheard",
          title: late
            ? `${who} ${n === 1 ? "isn't" : "aren't"} getting messages`
            : `${who} just stopped getting messages`,
          detail: late ? noMessages(n, agent) : soonBack(n),
          agent,
          act: agent === null ? { kind: "agents" } : { kind: "renew", agent },
        },
      ];
    }
    return [
      troubleOf(
        incidentOf(g, n, one?.agent.login ?? null, viewer),
        viewer,
        when,
      ),
    ];
  });
  const leads = [...under.values()].map((u): Trouble => {
    const ill = needs.agents.find((a) => a.agent.login === u.lead);
    const group = ill === undefined ? undefined : groupFor(ill);
    const recent = ill?.need === "unheard" && ill.why === "recent";
    const own =
      group === undefined || ill === undefined || ill.need === "unheard"
        ? null
        : troubleOf(incidentOf(group, 1, u.lead, viewer), viewer, when);
    const who =
      u.one !== null
        ? `${shortOf(u.one)} is`
        : u.count === 1
          ? "an agent is"
          : `${String(u.count)} agents are`;
    const says =
      own?.title ??
      `${shortOf(u.lead)} ${
        ill?.need === "unheard"
          ? recent
            ? "just stopped getting messages"
            : "isn't getting messages"
          : // Named or not, it can't act; that somebody stopped it is known only where every agent is named.
            whole
            ? "is stopped"
            : "can't go on"
      }`;
    return {
      incident: {
        need: null,
        cause: own?.incident.cause ?? null,
        about: { type: "Bot", login: u.lead },
        machine: null,
        owner: null,
        since: ill?.since ?? u.since,
        until: own?.incident.until ?? null,
        by_itself: own?.incident.by_itself ?? false,
        agents_count: u.count + 1,
        agent: u.lead,
      },
      title: `${says}, and ${who} waiting for ${shortOf(u.lead)}`,
      detail:
        own?.detail ??
        (recent
          ? soonBack(1)
          : ill?.need === "unheard"
            ? noMessages(1, u.lead)
            : null),
      agent: u.lead,
      act:
        own !== null
          ? own.act
          : ill?.need === "unheard"
            ? { kind: "renew", agent: u.lead }
            : { kind: "agents" },
      kind: own?.kind ?? (recent ? "unheard" : "wrong"),
    };
  });
  return [...leads, ...troubles].toSorted((a, b) =>
    a.kind === b.kind
      ? b.incident.agents_count - a.incident.agents_count
      : KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind),
  );
}

/** The agents that need one thing for one cause, as Home's entry about them says it, with how many there are. */
export interface NeedSaid {
  readonly title: string;
  readonly detail: string | null;
  readonly count: number;
  /** The one place to put it right for all of them, where there is one: a computer, or where a key or sign-in is saved. */
  readonly at: Extract<
    Trouble["act"],
    { readonly kind: "computer" | "key" | "sign-in" }
  > | null;
}

/** Whether it's on the entry about its own need, not on one about a lead it waits for. */
export const isOwnNeed = (x: {
  readonly need: string;
  readonly lead: { readonly login: string | null } | null;
}): boolean =>
  !((x.need === "stuck" || x.need === "idle") && x.lead?.login != null);

/**
 * One need and cause, whoever could put it right: what a list of just those agents is called (pages/agents/needs.astro).
 * Undefined where nobody has it now, and for `asks`, whose questions are first on Agents.
 */
export function needSaid(
  needs: Needs,
  of: { readonly need: string; readonly why: string | null },
  viewer: string | null,
  when: (ms: number) => string,
): NeedSaid | undefined {
  const groups = needs.groups.filter(
    (g) => g.need === of.need && g.why === of.why && isOwnNeed(g),
  );
  const [first] = groups;
  if (first === undefined) return undefined;
  const count = groups.reduce((n, g) => n + g.agents_count, 0);
  const alone = groups.length === 1;
  const { machine } = first;
  const ends = groups.flatMap((g) => (g.until === null ? [] : [g.until]));
  const group: Needs["groups"][number] = {
    ...first,
    agents_count: count,
    since: groups.map((g) => g.since).toSorted()[0] ?? first.since,
    until:
      ends.length === groups.length ? (ends.toSorted().at(-1) ?? null) : null,
    // What isn't the same for all of them isn't said of them.
    yours: groups.every((g) => g.yours),
    about: alone ? first.about : null,
    lead: null,
    machine: groups.every((g) => g.machine?.id === machine?.id)
      ? machine
      : null,
    owner: groups.every((g) => g.owner === first.owner) ? first.owner : null,
  };
  const [said] = troublesOf(
    {
      ...needs,
      groups: [group],
      agents: needs.agents
        .filter((a) => a.need === of.need && isOwnNeed(a))
        .map((a) => ({ ...a, lead: null })),
    },
    viewer,
    when,
  );
  if (said === undefined) return undefined;
  const { title, detail, act } = said;
  return {
    title,
    detail,
    count,
    at:
      group.machine !== null
        ? { kind: "computer", id: group.machine.id, org: group.machine.owner }
        : act?.kind === "key" || act?.kind === "sign-in"
          ? act
          : null,
  };
}

/** What the entries past the first few are, for the press that shows them: "Also: 5 agents not getting messages, 2 waiting for a limit". */
export function moreWords(more: readonly Trouble[]): string {
  const wrong = more.filter(isWrong).length;
  const parts = (
    [
      [more.filter((t) => t.kind === "unheard"), "not getting messages"],
      [
        more.filter((t) => t.kind === "waits" && t.incident.cause === "limit"),
        "waiting for a limit",
      ],
      [
        more.filter((t) => t.kind === "waits" && t.incident.cause !== "limit"),
        "waiting for room to run",
      ],
    ] as const
  ).flatMap(([of, words]) => {
    const n = of.reduce((sum, t) => sum + t.incident.agents_count, 0);
    return n === 0 ? [] : [{ n, words }];
  });
  return `Also: ${[
    ...(wrong === 0
      ? []
      : [`${String(wrong)} more ${wrong === 1 ? "thing" : "things"} wrong`]),
    ...parts.map(
      ({ n, words }, k) =>
        `${String(n)} ${k > 0 ? "" : n === 1 ? "agent " : "agents "}${words}`,
    ),
  ].join(", ")}`;
}

/** Why an agent needs it, as its group has it: null for a cause that isn't in lib's table. */
const whyOf = (a: Needs["agents"][number]): string | null =>
  a.need === "unheard" || (a.why !== null && isCause(a.why)) ? a.why : null;

/** The failing default branches, where nothing else went wrong: "3 main branches are failing". */
function branchesWords(failing: readonly Failing[]): string {
  const [first] = failing;
  if (first === undefined) return "";
  // One is named; more are counted, and their cards name them (the line stays short on a phone).
  if (failing.length === 1) return failingTitle(first);
  const same = failing.every((f) => f.branch === first.branch);
  return `${String(failing.length)} ${same ? `${first.branch} branches` : "default branches"} are failing`;
}

/** A day's spend this many times the usual is worth saying first. */
const HIGH = 2;
/** Under this many dollars a day, no multiple of it is worth a word. */
const SMALL_USD = 1;

/** As many days as say what a usual one costs. */
const USUAL_DAYS = 7;

export interface Usual {
  /** A usual whole day, in dollars: the middle of the last seven that weren't high. */
  readonly usd: number;
  /** Today so far, in usual days. */
  readonly times: number;
  /** Today is high already. */
  readonly high: boolean;
  /** The first of the high days in a row that yesterday ends, as YYYY-MM-DD: null where yesterday wasn't one. */
  readonly since: string | null;
}

const middle = (usd: readonly number[]): number =>
  usd.toSorted((a, b) => a - b)[Math.floor((usd.length - 1) / 2)] ?? 0;

/**
 * What a usual day costs, and since when they've been high; null until seven whole days are counted, or where there's
 * nothing to compare. A high day is never part of the usual, so spend that stays high is still said to be high, for as
 * long as a day from before it is kept (githost#388).
 */
export function usualOf(spend: Spend): Usual | null {
  const { month, since: counted } = spend;
  if (counted === null) return null;
  // The first day anything was spent may be half counted, and so may the one counting began in.
  const first = month.findIndex((d) => d.usd > 0);
  const whole = month
    .slice(first + 1, -1)
    .filter((d) => d.date > dayIn(counted, spend.time_zone));
  if (first < 0 || whole.length < USUAL_DAYS) return null;
  const highAt = (day: number, usual: number): boolean =>
    usual > 0 && day >= HIGH * usual && day >= SMALL_USD;
  const begins = middle(whole.slice(0, USUAL_DAYS).map((d) => d.usd));
  let kept: readonly number[] = whole
    .slice(0, USUAL_DAYS)
    .map((d) => d.usd)
    .filter((usd) => !highAt(usd, begins));
  let since: string | null = null;
  whole.forEach((d, i) => {
    if (highAt(d.usd, middle(kept))) since ??= d.date;
    else {
      since = null;
      if (i >= USUAL_DAYS) kept = [...kept, d.usd].slice(-USUAL_DAYS);
    }
  });
  const usd = middle(kept);
  if (usd <= 0) return null;
  return {
    usd,
    times: spend.today_usd / usd,
    high: highAt(spend.today_usd, usd),
    since,
  };
}

/** The reader's day a moment is in, as YYYY-MM-DD. */
const dayIn = (at: string, zone: string): string =>
  new Intl.DateTimeFormat("en-CA", { timeZone: zone }).format(new Date(at));

const NUMBERS = ["", "", "twice", "three", "four", "five", "six", "seven"];
/** "twice the usual", "three times the usual", "over ten times the usual". */
export function timesWords(times: number): string {
  const n = Math.floor(times);
  if (n === 2) return "twice the usual";
  if (n > 10) return "over ten times the usual";
  return `${NUMBERS[n] ?? String(n)} times the usual`;
}

export interface Answer {
  /** The answer itself. */
  readonly lead: string;
  /** What goes after it, quieter; "" for nothing. */
  readonly rest: string;
  /** The sentence in either that says who waits for the reader, which the page makes a link to them; "" for none. */
  readonly waits: string;
  /** The sentence in either that says spend is far past usual, which the page makes a link to who spent it; "" for none. */
  readonly spends: string;
  /** It's about something gone wrong. */
  readonly bad: boolean;
}

/** Of somebody whose agents have all yet to be started: that none is stuck would sound as if they were at work. */
function notBegun(names: readonly string[]): string | undefined {
  const [only] = names;
  if (only === undefined) return undefined;
  return names.length === 1
    ? `githost hasn't started ${only} yet.`
    : "githost hasn't started any of your agents yet.";
}

/** Who waits for the reader, or how much: the page's list under it holds as many. */
function waitsWords(w: Parameters<typeof answerOf>[0]["waiting"]): string {
  const n = w?.names.length ?? 0;
  if (w === undefined || n === 0) return "";
  if (n === 1) return `${w.names[0] ?? "One thing"} is waiting for you.`;
  if (w.agents)
    return `${String(n)} ${w.yours ? "of your agents" : "agents"} are waiting for you.`;
  // More may wait than were read.
  return `${w.whole ? "" : "At least "}${String(n)} things are waiting for you.`;
}

/**
 * The opening line. What's the reader's to put right is the answer, its cause first; then who waits for the reader;
 * then what goes on by itself, with when. Spend joins it when it's far past usual. It says that none is stuck only
 * where every agent of theirs was counted, in every organization, and each was heard from (githost#157).
 */
export function answerOf(i: {
  readonly needs: Needs | Failed;
  readonly spend: Spend | Failed;
  readonly troubles: readonly Trouble[];
  /** The repositories the work is in whose default branch is failing, the longest first. */
  readonly failing?: readonly Failing[] | undefined;
  /** Whether the viewer answers for any agent. */
  readonly anyAgents: boolean;
  /** Every agent of the viewer's, where githost has started none of them yet: by name. Empty otherwise. */
  readonly unstarted?: readonly string[] | undefined;
  /** What waits for the viewer, as the page lists it, and whether the viewer has other agents (githost#388). */
  readonly waiting?:
    | {
        /** Who waits, by name, one for each thing in the list; null where nobody is known to. */
        readonly names: readonly (string | null)[];
        /** Only agents wait: else a review, an invitation or a person's question does too. */
        readonly agents: boolean;
        /** They're all the viewer's own; else some are other people's, who asked the viewer. */
        readonly yours: boolean;
        readonly others: boolean;
        /** Everything asked of the viewer was read: without it, one that waits may be missing. */
        readonly whole: boolean;
      }
    | undefined;
}): Answer {
  const { needs, spend, troubles, anyAgents } = i;
  const usual = spend === null ? null : usualOf(spend);
  const spends =
    usual?.high === true ? `Spend is ${timesWords(usual.times)}.` : "";
  if (needs === null)
    return {
      lead: "Home couldn't read how your agents are doing just now.",
      rest: spends,
      waits: "",
      spends,
      bad: true,
    };
  const waits = waitsWords(i.waiting);
  const goesOn = troubles
    .filter((t) => t.kind === "waits")
    .map(
      (t) =>
        `${t.title}. ${t.incident.agents_count === 1 ? "It goes on by itself." : "They go on by themselves."}`,
    )
    .join(" ");
  const unheard = troubles
    .filter((t) => t.kind === "unheard")
    .map((t) => `${t.title}.`)
    .join(" ");
  const news = [waits, unheard, goesOn].filter((x) => x !== "");
  const failing = i.failing ?? [];
  const stuck = troubles.filter(isWrong);
  if (stuck.length > 0 || failing.length > 0) {
    // One thing is said whole. Several are counted, and each has its entry right under the line, a failing branch's
    // first: named up here too, they'd be the same words twice, and most of a phone's screen (githost#157).
    const [only] = stuck;
    const lead =
      only === undefined
        ? `${branchesWords(failing)}.`
        : failing.length + stuck.length === 1
          ? `${only.title}.`
          : `${String(failing.length + stuck.length)} things have gone wrong.`;
    return {
      lead: spends === "" ? lead : `${lead} ${spends}`,
      // Those that wait for a limit, or aren't getting messages, have entries under this: said here too, it's a paragraph.
      rest: waits,
      waits,
      spends,
      bad: true,
    };
  }
  // More than are counted, or not everything asked of the viewer was read: it speaks only for those counted.
  const past = needs.more || i.waiting?.whole === false;
  const others =
    // Beside agents that wait for a limit, it would seem to say they aren't waiting.
    i.waiting?.others !== true || goesOn !== ""
      ? ""
      : past
        ? "None of the others counted here is stuck."
        : "None of the others is stuck.";
  // One that waits isn't at work, and nobody can say it of one that isn't getting messages, so with one it's never said that none is stuck.
  const fine =
    news.length > 0
      ? others
      : past
        ? "None of the agents counted here is stuck."
        : anyAgents
          ? (notBegun(i.unstarted ?? []) ?? "None of your agents is stuck.")
          : "No agents at work yet.";
  const said = [
    spends,
    ...news,
    fine,
    ...(spends === "" && anyAgents && usual !== null
      ? ["Spend is within the usual."]
      : []),
  ].filter((x) => x !== "");
  return {
    lead: said[0] ?? "",
    rest: said.slice(1).join(" "),
    waits,
    spends,
    bad: spends !== "" || unheard !== "",
  };
}
