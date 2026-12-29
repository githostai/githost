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

import { nextWords, type Next } from "../account/after-answer.ts";
import { timesWords, usualOf } from "../account/usual-day.ts";
import { causeRow, isCause } from "@githost/lib/causes";
import { LEFT_MS } from "@githost/lib/unheard";
import type { Needs, Spend } from "@githost/rest/home";
import { windowWords } from "../account/spoke-words.ts";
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
  /** Theirs to put right, then those whose turn ended with a goal not done, which nothing is wrong with, then not getting messages, which may still be at work, then going on by itself: the entries' order. */
  readonly kind: (typeof KINDS)[number];
  /** The one agent it happened to, by login, where the incident is about one; else null. */
  readonly agent: string | null;
  /** What a person can do about it: the words, and whom or what it's done to. */
  readonly act:
    | {
        readonly kind:
          | "fund"
          | "restart"
          | "renew"
          | "start-fresh"
          | "give-way"
          | "wake";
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
  "no-way-to-run": [
    "can't start yet: it has no way to use Claude",
    "can't start yet: they have no way to use Claude",
  ],
  "fetch-failed": [
    "can't go on: it couldn't fetch its repository",
    "can't go on: they couldn't fetch their repositories",
  ],
  "role-unread": [
    "can't go on: it couldn't read its role",
    "can't go on: they couldn't read their roles",
  ],
  "memory-failed": [
    "can't go on: its memory couldn't be restored or saved",
    "can't go on: their memory couldn't be restored or saved",
  ],
  "turn-refused": [
    "can't go on: Claude refused its last turn",
    "can't go on: Claude refused their last turns",
  ],
  unanswered: [
    "didn't answer after its last start",
    "didn't answer after their last starts",
  ],
  "no-model": [
    "can't go on: its model wasn't found",
    "can't go on: their models weren't found",
  ],
  "no-plugin": [
    "can't go on: its session came up without githost's plugin",
    "can't go on: their sessions came up without githost's plugin",
  ],
  "no-githost": [
    "can't work: it couldn't sign in to githost where it runs",
    "can't work: they couldn't sign in to githost where they run",
  ],
  "no-key": [
    "can't go on: there's no Claude secret for it to use",
    "can't go on: there's no Claude secret for them to use",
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
  "secrets-unread": [
    "couldn't start: the secrets chosen for it couldn't be read",
    "couldn't start: the secrets chosen for them couldn't be read",
  ],
  "machine-stopped": [
    "can't go on: its machine kept stopping in the middle of its turn",
    "can't go on: their machines kept stopping in the middle of their turns",
  ],
  "provider-away": [
    "stopped: its model provider wasn't answering",
    "stopped: their model provider wasn't answering",
  ],
  "harness-failed": [
    "can't go on: Claude Code kept crashing in the middle of its turn",
    "can't go on: Claude Code kept crashing in the middle of their turns",
  ],
  "githost-away": [
    "stopped: Claude Code on its computer couldn't reach githost",
    "stopped: Claude Code on their computers couldn't reach githost",
  ],
  "goal-unasked": [
    "stopped: it couldn't reach githost as its turn ended",
    "stopped: they couldn't reach githost as their turns ended",
  ],
  "command-stopped": [
    "stopped: a command it left running reached the two-hour limit",
    "stopped: commands they left running reached the two-hour limit",
  ],
  ended: [
    "can't go on: its session ended on its machine",
    "can't go on: their sessions ended on their machines",
  ],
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
        // Somebody whose laptop is off in a drawer reads this too, and turning it on is the first thing they'd try (githost#1156).
        detail: `The computer was removed from githost, so turning it on won't bring ${n === 1 ? "the agent" : "them"} back. Add it again, or start the ${n === 1 ? "agent" : "agents"} on another one.`,
        agent: one,
        act: one !== null ? { kind: "restart", agent: one } : many,
      };
    case "credential":
      return {
        ...base,
        title: `${who} can't use ${n === 1 ? "its" : "their"} Claude login`,
        detail: `The computer ${n === 1 ? "it's" : "they're"} on isn't signed in to Claude. Sign in there, in Claude Code.`,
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
    case "no-githost":
      // The computer may only have been slow, so waking it comes first: it has what it was asked, which a new session
      // wouldn't. Where that doesn't help, something there keeps its tools from githost-runner, and a new
      // githost-runner is what to try (githost#1009).
      return {
        ...base,
        title: `${who} ${OWN[i.cause]?.[n === 1 ? 0 : 1] ?? "can't go on"}`,
        detail:
          i.machine === null
            ? null
            : `Wake, or a message, has ${n === 1 ? "it" : "each of them"} try again. If this happens again, update githost-runner on ${n === 1 ? "its" : "their"} computer.`,
        act:
          i.machine === null && one !== null
            ? { kind: "wake", agent: one }
            : there,
      };
    case "no-way-to-run":
      // Started, and it goes by itself once there's one: starting it again would only wait again (githost#1194).
      return {
        ...base,
        title: `${who} ${OWN[i.cause]?.[n === 1 ? 0 : 1] ?? "can't start yet"}`,
        detail: `A computer, a codespace or an API key will do. Then ${n > 1 ? "they start by themselves" : `${one !== null ? shortOf(one) : "the agent"} starts by itself`}.`,
        act: one !== null ? { kind: "give-way", agent: one } : many,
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
        // Why is in the title, which is all a phone shows beside Start: pressed with the computer still off, it only waits again.
        title: `${who} couldn't start: ${i.cause === "no-machine" ? "no computer was free" : n === 1 ? "its computer was off" : i.machine !== null ? "their computer was off" : "their computers were off"}`,
        detail:
          i.cause === "no-machine"
            ? `Start ${n > 1 ? "them" : one !== null ? "it" : "the agent"} again.`
            : `Once ${n > 1 && i.machine === null ? "those are" : "that's"} on, start ${n > 1 ? "them" : one !== null ? shortOf(one) : "the agent"} again.`,
        act: one !== null ? { kind: "restart", agent: one } : many,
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
      // Asleep or still up, it goes on in the same conversation: Wake is on its page (githost#915). So does whatever a
      // message wakes: a new session wouldn't have what it was asked (githost#1009).
      if (
        i.cause === "turn-refused" ||
        (i.cause !== null &&
          isCause(i.cause) &&
          causeRow(i.cause).messageWakes === true)
      )
        return {
          ...base,
          title: `${who} ${OWN[i.cause]?.[n === 1 ? 0 : 1] ?? "can't go on"}`,
          detail: `Wake, or a message, has ${n > 1 ? "each of them" : one !== null ? shortOf(one) : "the agent"} try again in the same conversation.`,
          act: one !== null ? { kind: "wake", agent: one } : many,
        };
      // Its computer won't wake that session, and a message can't either (githost#468).
      if (i.cause === "no-plugin")
        return {
          ...base,
          title: `${who} ${OWN[i.cause]?.[n === 1 ? 0 : 1] ?? "can't go on"}`,
          detail: `The plugin keeps ${n === 1 ? "an agent" : "agents"} to ${n === 1 ? "its" : "their"} budget. Renewed, ${n > 1 ? "each of them" : one !== null ? shortOf(one) : "the agent"} goes on in a fresh session that has it.`,
          act: one !== null ? { kind: "start-fresh", agent: one } : many,
        };
      return {
        ...base,
        title: `${who} ${OWN[i.cause ?? ""]?.[n === 1 ? 0 : 1] ?? "can't go on"}`,
        detail:
          i.cause === "secrets-unread"
            ? `Start ${n === 1 ? "it" : "them"} again. If the same happens, look at the secrets ${n === 1 ? "it was" : "they were"} given.`
            : null,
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
export const isWrong = (t: Trouble): boolean => t.kind === "wrong";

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

/** What moves several whose turns ended: Done or a word to each, which some of them read only once a window is open. */
function closedOf(named: Needs["agents"], n: number): string {
  const closed = named.filter((a) => (a.window ?? null) !== null).length;
  if (closed === 0)
    return "Their goals are still open. Each one's page has what it said last, and is where you say whether it's done.";
  return closed === n
    ? "Their goals are still open. githost can't hear from Claude Code on their computers: what you write to them waits until it's open there."
    : `Their goals are still open: say on each one's page whether it's done. ${closed === 1 ? "One is" : `${String(closed)} are`} on a computer where githost can't hear from Claude Code: what you write there waits until it's open.`;
}

/**
 * What it is that an agent isn't getting messages (session.ts unheardAt): it may still be working, and saying so. Its
 * computer isn't why: one that goes offline puts its agents to sleep within minutes, and they wait for it (githost#944).
 */
function noMessages(n: number, login: string | null): string {
  if (n > 1)
    return "The agents are running, but take nothing that's sent to them. githost's plugin may have stopped there.";
  const who = login === null ? "The agent" : shortOf(login);
  return `${who} is running, but takes nothing that's sent. githost's plugin may have stopped there.${login === null ? "" : ` Restarted, ${who} goes on with the same conversation and reads what was sent.`}`;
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

/** The agent that started one that's stuck and was left it to put right, where that has come to the reader; null for any other. */
const leftBy = (a: Needs["agents"][number]): string | null =>
  a.need === "stuck" &&
  a.lead === null &&
  a.why !== null &&
  a.why !== "budget" &&
  isCause(a.why) &&
  causeRow(a.why).move === "maker"
    ? (a.started_by?.login ?? null)
    : null;

/** The group an agent is counted in. */
function groupOf(
  groups: Needs["groups"],
  a: Needs["agents"][number],
): Needs["groups"][number] | undefined {
  const alike = groups.filter((g) => g.need === a.need && g.why === whyOf(a));
  return alike.find((g) => g.lead?.login === a.lead?.login) ?? alike[0];
}

/**
 * Without those of `over`, by id, that only ended their turn with their goal not done: what the goal is has been closed
 * since, so nothing is wrong, whatever they've said of it (githost#1094).
 */
export function lessOver(needs: Needs, over: ReadonlySet<number>): Needs {
  const isOver = (a: Needs["agents"][number]): boolean =>
    a.need === "idle" && over.has(a.agent.id);
  const gone = needs.agents.filter(isOver);
  if (gone.length === 0) return needs;
  const from = gone.map((a) => groupOf(needs.groups, a));
  return {
    ...needs,
    agents: needs.agents.filter((a) => !isOver(a)),
    idle_count: needs.idle_count - gone.length,
    groups: needs.groups.flatMap((g) => {
      const left = g.agents_count - from.filter((x) => x === g).length;
      return left <= 0 ? [] : [{ ...g, agents_count: left }];
    }),
  };
}

/** Whether every agent the needs count is named. */
const allNamed = (needs: Needs): boolean =>
  needs.agents.length === needs.groups.reduce((n, g) => n + g.agents_count, 0);

/**
 * Those that stopped with their goals open, for the reader to say whether they're done: nothing is wrong with them, so
 * each has its row in what waits for the reader (githost#1199). One that others wait for is on the line about them.
 * `unnamed`: how many more there are.
 */
export function toCheck(needs: Needs): {
  readonly agents: Needs["agents"];
  readonly unnamed: number;
} {
  const under = underLeads(needs, allNamed(needs));
  const idle = <T extends Parameters<typeof isOwnNeed>[0]>(x: T): boolean =>
    x.need === "idle" && isOwnNeed(x);
  const named = needs.agents.filter(idle);
  const count = needs.groups
    .filter(idle)
    .reduce((n, g) => n + g.agents_count, 0);
  return {
    agents: named.filter((a) => !under.has(a.agent.login ?? "")),
    unnamed: Math.max(0, count - named.length),
  };
}

/**
 * What's the reader's to put right, most agents first, then what goes on by itself: one entry a cause, but the
 * agents that wait for a lead that can't act are one entry about that lead, with what's wrong with it, since putting
 * that right is what they need. `when` says a moment after "lifts": "at 5:00 AM". Those that only stopped with their
 * goals open aren't among them: `toCheck`.
 */
export const troublesOf = (
  ...of: Parameters<typeof entriesOf>
): readonly Trouble[] => entriesOf(...of).filter((t) => t.kind !== "idle");

/** An entry for each need and cause, those that only stopped too. */
function entriesOf(
  needs: Needs,
  viewer: string | null,
  when: (ms: number) => string,
): Trouble[] {
  const whole = allNamed(needs);
  const under = underLeads(needs, whole);
  const groupFor = (a: Needs["agents"][number]) => groupOf(needs.groups, a);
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
      // An answer from the version before doesn't say (githost#931).
      const window = one?.window ?? null;
      return [
        {
          incident: incidentOf(g, n, agent, viewer),
          kind: "idle",
          // Its goal is open, and it may have done all of it and said so in its own words (githost#1199).
          title: `${who} stopped, and ${n === 1 ? "waits" : "wait"} for you to check`,
          detail:
            agent === null
              ? `${someOf(named, n)}${closedOf(named, n)}`
              : window === null
                ? "Its goal is still open. Look at what it said last, and say whether it's done."
                : `Its goal is still open. ${windowWords(who, window)}`,
          agent,
          act: { kind: "agents" },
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
    const said = troubleOf(
      incidentOf(g, n, one?.agent.login ?? null, viewer),
      viewer,
      when,
    );
    // Left to its lead at first (repo's needs-ops.ts): it's theirs once the hour has passed, or before, because it hasn't
    // heard what they wrote.
    const lead = one === undefined ? null : leftBy(one);
    const left =
      one === undefined || lead === null
        ? null
        : Date.parse(needs.as_of) - Date.parse(one.since) >= LEFT_MS
          ? `${shortOf(lead)}, which started it, hasn't put it right.`
          : "It hasn't read your message.";
    return [
      left === null
        ? said
        : {
            ...said,
            detail: said.detail === null ? left : `${left} ${said.detail}`,
          },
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
  readonly at:
    | Extract<Trouble["act"], { readonly kind: "computer" | "key" | "sign-in" }>
    /** A computer that was removed has no page: the list it was on says when it went, and why, and adds one. */
    | {
        readonly kind: "computers";
        readonly id: string;
        readonly org: string | null;
      }
    | null;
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
  const [said] = entriesOf(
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
        ? group.why === "computer-removed"
          ? {
              kind: "computers",
              id: group.machine.id,
              org: group.machine.owner,
            }
          : { kind: "computer", id: group.machine.id, org: group.machine.owner }
        : act?.kind === "key" || act?.kind === "sign-in"
          ? act
          : null,
  };
}

/** How many entries show before the rest fold. */
const TROUBLES_SHOWN = 3;

/**
 * The entries shown, and those a press away. One alone is never folded: the line that says there's one more takes a
 * phone as much room as the entry, and hid the one agent its reader had asked for something (githost#1130).
 */
export function foldedOf(
  entries: readonly Trouble[],
): readonly [readonly Trouble[], readonly Trouble[]] {
  const shown =
    entries.length === TROUBLES_SHOWN + 1 ? entries.length : TROUBLES_SHOWN;
  return [entries.slice(0, shown), entries.slice(shown)];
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

export interface Answer {
  /** The answer itself. */
  readonly lead: string;
  /** What goes after it, quieter; "" for nothing. */
  readonly rest: string;
  /** The sentence in either that says who waits for the reader, which the page makes a link to them; "" for none. */
  readonly waits: string;
  /** The words in either that say how much is ready to use, which the page makes a link to those; "" for none. */
  readonly tries: string;
  /** The sentence in either that says who hasn't finished since the reader last wrote to it, which the page makes a link to those; "" for none. */
  readonly written: string;
  /** The sentence in either that says finished work left the reader something to do, which the page makes a link to it; "" for none. */
  readonly left: string;
  /** The sentence in either that says spend is far past usual, which the page makes a link to who spent it; "" for none. */
  readonly spends: string;
  /** The sentence in `lead` that says what's gone wrong, which the page makes a link to that; "" for none. */
  readonly wrong: string;
  /** It's about something gone wrong. */
  readonly bad: boolean;
}

/** Of somebody whose agents have all yet to be started: that none waits would sound as if they were at work. */
function notBegun(names: readonly string[]): string | undefined {
  const [only] = names;
  if (only === undefined) return undefined;
  return names.length === 1
    ? `${only} hasn't started yet.`
    : "None of your agents has started yet.";
}

/** The agents the reader leads directly that don't wait for them: how many are in a turn or on their way up. */
export interface Moving {
  readonly working: number;
  readonly not: number;
  /** When one last stopped, in words ("20 minutes ago"); null where nothing says. */
  readonly last: string | null;
  /** The one, by name, where it's one. */
  readonly name: string | null;
  /** Others stopped or were done a day ago or more, and aren't in the counts. */
  readonly quiet: boolean;
  /** Whether any agent that those not at work started, at any depth, is: "unknown" where Home can't tell; null for none started. */
  readonly team: "working" | "still" | "unknown" | null;
  /** Whether that's every agent of theirs, or some that Home doesn't read were started by those. */
  readonly all: boolean;
  /** An agent of theirs waits for the reader, so these are "the others": beside a computer's question they aren't (githost#981). */
  readonly others: boolean;
}

/** One the reader wrote back to, by name, and what comes of that. */
export interface Replied {
  readonly name: string;
  readonly next: Next;
  /** Its computer, as a sentence calls it. */
  readonly computer: string;
  /** It runs on githost's own machine, and not on somebody's computer. */
  readonly onGithost: boolean;
}

/** Whether they have anything to do about those they wrote back to: only for one that should have begun (githost#1089). */
function repliedWords(replied: readonly Replied[]): string {
  const [only] = replied;
  if (only === undefined) return "";
  const all = (next: Next) => replied.every((r) => r.next === next);
  if (replied.length === 1)
    return `You wrote back to ${only.name}, and it ${nextWords(only.next, only.computer, only.onGithost)}.${only.next !== "late" ? "" : only.onGithost ? " Write to it if it stays that way." : " Its computer may be off."}`;
  const them = `You wrote back to ${String(replied.length)} of your agents`;
  return all("soon")
    ? `${them}, and they go on by themselves${replied.every((r) => r.onGithost) ? "" : replied.some((r) => r.onGithost) ? ", unless a computer one runs on is off" : ", unless their computers are off"}.`
    : all("late")
      ? `${them}, and they haven't gone on yet.`
      : `${them}.`;
}

/**
 * Whether anything is moving, and nothing about who waits (githost#1129). An agent often writes what it needs without
 * marking it as a question, so that none is marked doesn't say that none waits, and people left on that sentence. Nor can
 * githost tell one that's done from one that stopped halfway, so it never says that none is stuck, nor that one rests
 * (githost#157). A calm page has nothing under Waiting for you, and needs no sentence that vouches for it.
 */
function movingWords(
  m: Moving | undefined,
  /** Those said to have been answered or written to last, right before this. */
  written: readonly string[],
  /** What's theirs to do has been named: who works is left to the rows, as the line is all a phone's first screen holds. */
  brief: boolean,
): readonly string[] {
  if (m === undefined || brief) return [];
  const { working, name, last } = m;
  const n = working + m.not;
  // It's the only one the count has, and it has been spoken of.
  if (n === 1 && name !== null && written.includes(name)) return [];
  if (!m.all)
    return [
      ...ofThoseLed(m, false),
      working === 0 && (m.team === "working" || m.team === "unknown")
        ? `${n === 1 && name !== null ? SEE_TEAM : SEE_TEAMS}.`
        : "",
    ];
  if (n === 1 && !m.quiet)
    return working === 1
      ? [`${name ?? "Your agent"} is working now.`]
      : [
          `${name ?? "Your agent"} isn't working now.`,
          last === null ? "" : `It stopped ${last}.`,
        ];
  if (working === 0)
    return n === 0 && !m.quiet
      ? []
      : [
          "None of your agents is working now.",
          last === null ? "" : `The last one stopped ${last}.`,
        ];
  return [
    m.quiet || m.not > 0
      ? `${String(working)} of your agents ${working === 1 ? "is" : "are"} working now${m.quiet ? "" : `, and ${String(m.not)} ${m.not === 1 ? "isn't" : "aren't"}`}.`
      : `All ${String(working)} of your agents are working now.`,
  ];
}

/** Where Home has nothing to say of them all: how each stands is right under it. */
const NOTHING_SAID = "Here's how your agents stand.";

const areWorking = (n: number): string =>
  `${String(n)} ${n === 1 ? "is" : "are"} working now`;

/** "3 are working now, and 2 aren't." */
const countsWords = ({ working, not }: Moving): string =>
  not === 0
    ? `All ${String(working)} are working now.`
    : `${areWorking(working)}, and ${String(not)} ${not === 1 ? "isn't" : "aren't"}.`;

/** Links to the page that shows who works under whom, where the line says that somebody there does. */
export const SEE_TEAM = "See the team";
export const SEE_TEAMS = "See their teams";

/** After one or several that don't work: a lead rests while its team works, and "it stopped" alone would say it all had. */
const teamWords = (team: Moving["team"], they: "it" | "they"): string =>
  team === "working"
    ? `, but agents ${they} started are`
    : team === "unknown"
      ? `, but agents ${they} started may be`
      : team === "still"
        ? `, and neither is any agent ${they} started`
        : "";

/** Of somebody whose agents started others, only what those they lead do: a single lead by its name. */
function ofThoseLed(m: Moving, others: boolean): readonly string[] {
  const { working, last, name } = m;
  const n = working + m.not;
  if (n === 0 && m.team === null) return [];
  if (n === 1 && name !== null)
    return working === 1
      ? [`${name} is working now.`]
      : [
          `${name} isn't working now${teamWords(m.team, "it")}.`,
          last === null || m.team !== null ? "" : `It stopped ${last}.`,
        ];
  if (working === 0)
    return [
      `None of ${others ? "the others" : "those"} you lead yourself is working now${teamWords(m.team, "they")}.`,
      last === null || m.team !== null ? "" : `The last one stopped ${last}.`,
    ];
  return [
    `Of ${m.quiet ? (others ? "the others" : "those") : `the ${String(n)}${others ? " others" : ""}`} you lead yourself, ${areWorking(working)}.`,
  ];
}

/** The same of the others, beside those that wait for the reader. */
function othersMoving(m: Moving | undefined): string {
  if (m === undefined || m.working + m.not === 0) return "";
  const { working, not } = m;
  if (!m.all) return ofThoseLed(m, m.others)[0] ?? "";
  if (!m.others)
    return working + not === 1 && !m.quiet
      ? `${m.name ?? "Your agent"} ${working === 1 ? "is" : "isn't"} working now.`
      : working === 0
        ? "None of your agents is working now."
        : m.quiet
          ? `Of your agents, ${areWorking(working)}.`
          : not === 0
            ? "Your agents are working now."
            : `Of your agents, ${countsWords(m)}`;
  if (working + not === 1 && !m.quiet)
    return working === 1
      ? "The other one is working now."
      : "The other one isn't working now.";
  if (working === 0) return "None of the others is working now.";
  if (m.quiet) return `Of the others, ${areWorking(working)}.`;
  return not === 0
    ? "The others are working now."
    : `Of the others, ${countsWords(m)}`;
}

/** One that rests on the reader's word, and what comes of it (led.ts YourWord). */
interface Written {
  readonly name: string;
  /** `wrote`: it wrote to the reader, and rests until they write to it (led.ts wroteAndRests). */
  readonly then: "wrote" | "but" | "read" | null;
}

/**
 * Of those that rest on the reader's word with their goals not done (githost#1067): the first line is often all that's
 * read, so it can't leave out a job that's still open between the two of them. It says only what githost knows.
 */
function writtenWords(
  all: readonly Written[],
  /** Said after who waits for the reader. */
  also: boolean,
): string {
  // Beside one that's the reader's turn, the others are left to their rows: said together, they'd hide it.
  const turns = all.filter((w) => w.then === "but" || w.then === "wrote");
  const written = turns.length > 0 ? turns : all;
  const n = written.length;
  const [first] = written;
  if (first === undefined) return "";
  const who = n === 1 ? first.name : `${String(n)} of your agents`;
  // Never that it "stopped": that reads as if it had given up, or broken.
  if (turns.length > 0 && turns.every((w) => w.then === "wrote"))
    return `${who} ${also ? "also " : ""}wrote to you, and ${n === 1 ? "rests until you write to it" : "rest until you write to them"}.`;
  if (turns.some((w) => w.then === "wrote"))
    return `${who} rest until you write to them.`;
  if (turns.length > 0)
    return `${who} read what you wrote, and ${n === 1 ? "rests until you write to it" : "rest until you write to them"} again.`;
  if (written.every((w) => w.then === "read"))
    return `${who} read what you wrote, and ${n === 1 ? "its goal isn't" : "their goals aren't"} done yet.`;
  return n === 1
    ? `${who} hasn't finished, and you wrote to it last.`
    : `${who} haven't finished, and you wrote to them last.`;
}

/**
 * That a merge left the reader something to do (githost#1084), and whose: no agent waits for it, so it's neither a wait
 * nor counted. It comes before whether anybody waits, which read alone says that nothing's left (githost#1067).
 */
function leftWords(names: readonly string[]): string {
  const [first, second] = names;
  if (first === undefined) return "";
  const who =
    second === undefined
      ? first
      : `${first} and ${names.length === 2 ? second : `${String(names.length - 1)} more`}`;
  return `${who} finished, and left you something to do.`;
}

/** Who waits for the reader, or how much: the page's list under it holds as many. */
function waitsWords(w: Parameters<typeof answerOf>[0]["waiting"]): string {
  if (w === undefined || w.names.length === 0) return "";
  const n = w.names.length + (w.unnamed ?? 0);
  if (n === 1) return `${w.names[0] ?? "One thing"} is waiting for you`;
  if (w.agents)
    return `${String(n)} ${w.yours ? "of your agents" : "agents"} are waiting for you`;
  // More may wait than were read.
  return `${w.whole ? "" : "At least "}${String(n)} things are waiting for you`;
}

/**
 * The opening line. What's the reader's to put right is the answer, its cause first; then who waits for the reader;
 * then who they wrote to last and hasn't finished; then what a merge left them to do; then what goes on by itself, with when, or else whether anything is
 * moving. Spend joins it when it's far past usual.
 * It says how many work only where every agent of theirs was read, and each says whether it does (githost#157).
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
  /** What waits for the viewer, as the page lists it, (githost#388). */
  readonly waiting?:
    | {
        /** Who waits, by name, one for each thing in the list; null where nobody is known to. */
        readonly names: readonly (string | null)[];
        /** Only agents wait: else a review, an invitation or a person's question does too. */
        readonly agents: boolean;
        /** They're all the viewer's own; else some are other people's, who asked the viewer. */
        readonly yours: boolean;
        /** Everything asked of the viewer was read: without it, one that waits may be missing. */
        readonly whole: boolean;
        /** How many more agents wait than have a row, or are named (githost#1124). */
        readonly unnamed?: number | undefined;
      }
    | undefined;
  /** Those that don't wait for them; undefined where not every agent was read. */
  readonly moving?: Moving | undefined;
  /** How many things their agents finished stand under Ready to use, but for what they merged themselves (githost#1085). */
  readonly tries?: number | undefined;
  /** Who rests on the reader's word with its goal not done (led.ts `word`), or wrote to them lately and rests. */
  readonly written?: readonly Written[] | undefined;
  /** Who they wrote back to, where it hasn't gone on since (led.ts `answeredYet`). */
  readonly answered?: readonly Replied[] | undefined;
  /** Whose merged work left them something to do lately, by name (led.ts LEFT_SAID_MS). */
  readonly left?: readonly string[] | undefined;
  /** What nobody has moved for an hour, in words (./still.ts stillWords); "" for nothing. */
  readonly still?: string | undefined;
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
      tries: "",
      written: "",
      left: "",
      spends,
      wrong: "",
      bad: true,
    };
  const waits = waitsWords(i.waiting);
  // On a phone, what waits can take the whole first screen: that something is ready to use is said up here too (githost#157).
  const n = i.tries ?? 0;
  const things = i.waiting?.agents === false && i.waiting.names.length > 1;
  const tries =
    n === 0
      ? ""
      : `${String(n)} ${waits !== "" && things ? "" : n === 1 ? "thing " : "things "}${n === 1 ? "is" : "are"} ready to use`;
  /** What's the reader's: who waits for them, then what they can try. */
  const theirs =
    waits === "" && tries === ""
      ? ""
      : `${[waits, tries].filter((x) => x !== "").join(", and ")}.`;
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
  const failing = i.failing ?? [];
  const stuck = troubles.filter(isWrong);
  // These are here so that nobody leaves believing there's nothing to do. Where something waits for them or has gone
  // wrong, nobody does, and with these the line fills a phone: their rows say it (githost#1084).
  const calm =
    waits === "" &&
    unheard === "" &&
    failing.length === 0 &&
    stuck.length === 0;
  const wrote = calm ? (i.written ?? []) : [];
  // One that wrote to them and rests is held up as much as one that asked, which it only didn't say: beside those that wait,
  // a reader who looks at them alone would feel done (githost#1129).
  const alsoWrote =
    waits === "" || stuck.length > 0 || failing.length > 0
      ? []
      : (i.written ?? []).filter((w) => w.then === "wrote");
  const written =
    alsoWrote.length > 0
      ? writtenWords(alsoWrote, true)
      : writtenWords(wrote, false);
  // Right after a yes, that it "isn't working now" reads as if the yes were lost (githost#1089).
  const replied = calm ? (i.answered ?? []) : [];
  const lefts = calm ? (i.left ?? []) : [];
  const left = leftWords(lefts);
  const news = [
    waits === "" ? "" : theirs,
    repliedWords(replied),
    written,
    left,
    calm ? (i.still ?? "") : "",
    unheard,
    goesOn,
  ].filter((x) => x !== "");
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
      rest: theirs,
      waits,
      tries,
      written,
      left,
      spends,
      wrong: lead,
      bad: true,
    };
  }
  // More than are counted, or not everything asked of the viewer was read: nobody can say it of the rest.
  const past = needs.more || i.waiting?.whole === false;
  const others =
    // What rests with the reader says more than that the others aren't at work, and is in `news` already.
    alsoWrote.length > 0 ||
    // Beside agents that wait for a limit, it would seem to say they aren't waiting. And beside what's ready to use, the
    // line is long enough for a phone.
    waits === "" ||
    goesOn !== "" ||
    past ||
    tries !== ""
      ? ""
      : othersMoving(i.moving);
  const begun = notBegun(i.unstarted ?? []);
  const fine =
    waits !== "" || unheard !== "" || goesOn !== ""
      ? [others]
      : !anyAgents && !past
        ? ["No agents at work yet."]
        : begun !== undefined && !past
          ? [begun]
          : movingWords(
              i.moving,
              [...[...replied, ...wrote].map((r) => r.name), ...lefts],
              wrote.length > 0 || lefts.length > 0,
            );
  const nothing = [spends, theirs, ...news, ...fine].every((x) => x === "");
  const said = [
    nothing ? NOTHING_SAID : "",
    spends,
    ...news,
    ...fine,
    ...(waits === "" ? [theirs] : []),
    ...(spends === "" &&
    tries === "" &&
    written === "" &&
    replied.length === 0 &&
    left === "" &&
    anyAgents &&
    usual !== null
      ? ["Spend is within the usual."]
      : []),
  ].filter((x) => x !== "");
  return {
    lead: said[0] ?? "",
    rest: said.slice(1).join(" "),
    waits,
    tries,
    written,
    left,
    spends,
    wrong: "",
    bad: spends !== "" || unheard !== "",
  };
}
