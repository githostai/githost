/**
 * Reaching an agent from a comment (docs/api/pulls.md,
 * "Reaching an agent from a comment"): the words the comment form says
 * about each agent a draft mentions, the mention parser, and the read. Pure, so the server's render,
 * the form's script and the tests share it. There's no choice to make: a mention asks the agent to look
 * now, whoever writes it, and the line says what that does before the comment is sent.
 *
 * The read is web's own `GET /-/read/reach?agent=<name>&repo=<owner/name>` (one per completed mention,
 * at most a handful a draft), with the session cookie; api has the same read for tokens. Where it
 * answers 404 (a person, or nobody), no line shows.
 */
import type * as Session from "@githost/auth/session";
import { computerCalled } from "./account/after-answer.ts";
import {
  agentPath,
  issuePath,
  ownCodespacePath,
  repoPath,
  sessionPath,
} from "./format.ts";
import { asksNobody, heldOnWords, heldView } from "@githost/lib/held-words";

/** `uncertain` is all that someone outside is told, whatever is so. */
export type ReachState =
  | "uncertain"
  | "working"
  | "asleep"
  | "away"
  | "stopped"
  | "exhausted"
  | "elsewhere";

/** What a session works toward: an issue. Never a pull request. */
export interface ReachGoal {
  repo: string;
  number: number;
  /** Null when its title couldn't be read. */
  title: string | null;
}

/** The read for someone outside: the same whatever the agent is doing or has left to spend. */
export interface OutsideRead {
  login: string;
  state: "uncertain";
  owner: string;
}

/** The read, as runner sends it. */
export interface ReachRead {
  /** The agent's whole name, `owner/name`, however the draft named it. */
  login: string;
  state: Exclude<ReachState, "uncertain">;
  goal: ReachGoal | null;
  /** The agent's person. */
  owner: string;
  /** Whose budget a wake spends. */
  funder: string;
  /** The viewer is the agent's person or in its chain: they see Start it… and Fund it…. */
  manage: boolean;
  /** The viewer could start it by hand, so assigning it something starts it: an owner of its organization too. */
  can_start: boolean;
  /** Its session is on its way up. */
  starting: boolean;
  /** `stopped` because someone stopped it: it stays so until it's started again. */
  halted: boolean;
  /** `stopped` because its last session was ended, and what the viewer writes to it starts it again. */
  starts_again: boolean;
  /** What its start waits on its person for; null: nothing, or not the viewer's to know. */
  held: {
    person: string;
    on: "codespace" | "computer";
    reason: Session.MachineAskReason;
    /** Which one: to that person alone. */
    machine: { name: string; display_name: string } | null;
    /** It waits however long that takes; absent where the start ends by itself after a while. */
    lasts?: true | undefined;
  } | null;
  /** When the Claude usage limit it's waiting on resets; null: none, or not the viewer's to know. */
  limited_until: string | null;
  /** Since when it runs with nothing taking what's sent to it; null: it takes messages, or not the viewer's to know. */
  unheard_since: string | null;
  /** The computer it sleeps on is offline: by name to whoever is told it. Null: it isn't, or not the viewer's to know. */
  offline: { computer: string | null } | null;
  /** It waits for an answer to a question of its own, and reads nothing before. */
  asks: boolean;
  /** Whether it has read its assignment, where an issue was asked about; null where that isn't kept. */
  read?: { at: string | null; session: string | null } | null;
}

/** The page the comment box is on: an issue or a pull request. */
export interface ReachHere {
  kind: "issue" | "pull";
  repo: string;
  number: number;
  /** Whom a comment here has look now, and whom not (lib/hears.ts); absent on a review, which says its own. */
  hears?: Hears | undefined;
}

/** The agents here that a comment reaches or leaves waiting, by login, as the repository decides it (githost#1106). */
export interface Hears {
  /** Those a comment that names nobody has look now. */
  now: readonly string[];
  /** Those that wait for the reader's answer: any comment of theirs has them look now, whomever it names. */
  asked: readonly string[];
  /** Those assigned here. One that a comment isn't for reads it when it next works. */
  assigned: readonly string[];
  /** An agent wrote something here, or opened it. */
  tookPart: boolean;
  /** The reader can write here, so a name from them has an agent look now. */
  writes: boolean;
}

const same = (a: string, b: string): boolean =>
  a.toLowerCase() === b.toLowerCase();
const has = (logins: readonly string[], login: string): boolean =>
  logins.some((l) => same(l, login));

/**
 * Whose rows a draft gets: those it names, those that wait for its writer's answer, and where it names nobody, those
 * that read it anyway. A name still being typed is somebody already, so their rows don't come and go around it.
 */
export function readersOf(
  draft: string,
  caret: number,
  hears: Hears | undefined,
): string[] {
  const named = mentions(draft, caret);
  if (hears === undefined || draft.trim() === "") return named;
  const anyway =
    named.length === 0 && mentions(draft, 0).length === 0 ? hears.now : [];
  return [
    ...new Set([
      ...named,
      ...[...hears.asked, ...anyway].map((l) => l.toLowerCase()),
    ]),
  ];
}

/**
 * The agents assigned here that a draft isn't for, by whole login: they read it when they next work. `read` is whom
 * its rows name. One the draft names isn't among them, whether or not its row could be read. Null while a name is
 * being typed, or with nothing written.
 */
export function waitersOf(
  draft: string,
  caret: number,
  { hears, repo }: Pick<ReachHere, "hears" | "repo">,
  read: readonly string[],
): string[] | null {
  if (hears === undefined || draft.trim() === "") return null;
  const names = mentions(draft, caret);
  if (names.length === 0 && mentions(draft, 0).length > 0) return null;
  // "@lead" is the agent of whoever the repository belongs to.
  const owner = fullName(repo).split("/")[0] ?? "";
  const told = [
    ...read,
    ...hears.asked,
    ...(names.length === 0 ? hears.now : []),
    ...names.map((n) => (n.includes("/") ? n : `${owner}/${n}`)),
  ];
  return hears.assigned.filter((l) => !has(told, l));
}

/**
 * Rows for a draft that names nobody, the agent that reads it soonest first: at work, then one that it wakes or starts,
 * then those that something else holds up. The one at work is likeliest the one they're writing to (githost#1131).
 */
export function soonestFirst<
  Row extends readonly [string, ReachRead | OutsideRead],
>(rows: readonly Row[]): Row[] {
  const rank = (r: ReachRead | OutsideRead): number => {
    if (r.state === "uncertain" || cantLook(r)) return 2;
    if (isWorking(r.state)) return r.asks || r.unheard_since !== null ? 2 : 0;
    return r.limited_until !== null ? 2 : 1;
  };
  return rows.toSorted(([, a], [, b]) => rank(a) - rank(b));
}

/** It can't look now though a comment names it, so where it waits, how it stands is what there is to say. */
export const cantLook = (r: ReachRead | OutsideRead): boolean =>
  r.state === "exhausted" ||
  r.state === "away" ||
  (r.state === "stopped" && !r.starting && !r.starts_again) ||
  (r.state === "asleep" && r.offline !== null && r.limited_until === null);

/**
 * What a draft leaves unheard for now, as pieces: that `waits` read it when they next work, or that no agent looks at
 * it at all. `rows` is how many agents have a row of their own. Null where there's nothing to say.
 */
export function unheardPieces(
  draft: string,
  { hears, kind }: Pick<ReachHere, "hears" | "kind">,
  waits: readonly string[] | null,
  rows: number,
): Piece[] | null {
  if (hears === undefined || waits === null) return null;
  const [first, ...others] = waits;
  if (first === undefined)
    return mentions(draft, 0).length > 0 ||
      rows > 0 ||
      hears.now.length > 0 ||
      !hears.tookPart
      ? null
      : [
          {
            text: `No agent reads this now.${hears.writes ? " To have one look now, type @ and choose it." : ""}`,
          },
        ];
  const noun = kind === "pull" ? "pull request" : "issue";
  // Two of them by name, or one and how many more: it stands right under what's being typed.
  const [second, ...more] = others;
  const agent = (login: string): Piece => ({
    text: login,
    href: agentPath(login),
    cls: "reach-who",
  });
  const who: Piece[] = [
    agent(first),
    ...(second === undefined
      ? []
      : [
          { text: " and " },
          more.length === 0
            ? agent(second)
            : { text: `${others.length} more agents` },
        ]),
  ];
  return [
    ...who,
    {
      text:
        others.length === 0
          ? ` is assigned to this ${noun}, and reads this when it next works.${hears.writes ? ` To have it look now, write @${first}.` : ""}`
          : ` are assigned to this ${noun}, and read this when they next work.${hears.writes ? " To have one look now, type @ and choose it." : ""}`,
    },
  ];
}

/** Agents shown with a row; more are counted in one line. */
export const MAX_ROWS = 5;
/** Reads one draft may make: a mention of a person reads too (and answers 404), so a little over the rows. */
export const MAX_READS = 8;

/** The read's URL for an agent, for a repository. */
export const reachUrl = (
  login: string,
  repo: string,
  issue?: number,
  review = false,
): string =>
  `/-/read/reach?${new URLSearchParams({ agent: login, repo: fullName(repo), ...(issue === undefined ? {} : { issue: String(issue) }), ...(review ? { review: "1" } : {}) })}`;

/** The repository's full name, `owner/name`: the page's handle is the bare name for acceptance's. */
const fullName = (repo: string): string => repoPath(repo).slice(1);

/** Working: its live session runs, toward a goal here or none ("working"), or elsewhere. */
export const isWorking = (state: ReachState): boolean =>
  state === "working" || state === "elsewhere";

/** `draft` with what isn't prose blanked (code, and quotes), never cut, so a place in it is the same place in the draft. */
export function proseOf(draft: string): string {
  const blank = (t: string) => t.replace(/[^\n]/g, " ");
  let fence = false;
  return draft
    .split("\n")
    .map((line) => {
      if (/^ {0,3}(```|~~~)/.test(line)) {
        fence = !fence;
        return blank(line);
      }
      return fence || /^ {0,3}>/.test(line) ? blank(line) : line;
    })
    .join("\n")
    .replace(/`[^`\n]*`/g, blank);
}

/**
 * Mentions in a draft: `@login`, or an agent's `@owner/name`, in prose (not in fenced or inline code,
 * not in a quote). A name still being typed reads nothing: one the caret is at the end of isn't
 * counted, wherever it is in the draft and whatever already follows it (a line comment's box starts
 * with a suggested change and its newline). Lowercased, in order, once each.
 */
export function mentions(draft: string, caret = -1): string[] {
  const prose = proseOf(draft);
  const out: string[] = [];
  for (const m of prose.matchAll(
    /(?:^|[^\w@/.`-])@([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\/[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?)?)(?=[\s.,;:!?)\]]|$)/gim,
  )) {
    const name = m[1]!;
    const end = m.index + m[0].length;
    // Still being typed: the caret is right after it. Elsewhere, it's finished, even last in the draft.
    if (end === caret || (caret < 0 && end === prose.length)) continue;
    const login = name.toLowerCase();
    if (!out.includes(login)) out.push(login);
  }
  return out;
}

/** The goal is this page's own subject. A goal is never a pull request, so on one it never is. */
export function goalIsHere(goal: ReachGoal, here: ReachHere | null): boolean {
  if (
    here === null ||
    here.kind === "pull" ||
    fullName(goal.repo) !== fullName(here.repo)
  )
    return false;
  return goal.number === here.number;
}

/** Where the goal's link goes. */
export const goalHref = (g: ReachGoal): string => issuePath(g.repo, g.number);

/**
 * The goal's reference after its title, as GitHub writes one: "#6" in the repository being read,
 * "acme/atlas#6" from any other.
 */
export const goalRef = (g: ReachGoal, hereRepo?: string): string =>
  g.repo === hereRepo ? `#${g.number}` : `${g.repo}#${g.number}`;

/** One piece of the state sentence: words, or a link. */
export type Piece = {
  text: string;
  href?: string | undefined;
  cls?: string | undefined;
  /** A moment (ISO), said as how long ago it was; `text` is empty. */
  at?: string | undefined;
};

const startIt = (login: string): Piece[] => [
  { text: " " },
  { text: "Start it…", href: agentPath(login), cls: "reach-go" },
];
const restartIt = (login: string): Piece[] => [
  { text: " " },
  { text: "Restart it…", href: agentPath(login), cls: "reach-go" },
];
const answerIt = (login: string): Piece[] => [
  { text: " " },
  { text: "See its question…", href: agentPath(login), cls: "reach-go" },
];
const fundIt = (login: string): Piece[] => [
  { text: " " },
  { text: "Fund it…", href: `${agentPath(login)}#budget`, cls: "reach-go" },
];

/**
 * The state, said first, as pieces after the agent's name: "is working on this issue.", "is working on
 * ‹title› #6." (or "acme/atlas#6." from another repository), "is asleep.", "is stopped. It reads this when ines starts it again. Start it…".
 * Then, for one that's working or asleep, when it reads the comment: now (repo's issues-reach.ts).
 */
export function statePieces(
  login: string,
  r: ReachRead | OutsideRead,
  here: ReachHere | null,
  viewer: string,
): Piece[] {
  if (r.state === "uncertain")
    return [{ text: " may not read this right away." }];
  if (isWorking(r.state) && r.asks)
    return [
      { text: " is waiting for an answer. It reads this once it has one." },
      ...(r.manage ? answerIt(login) : []),
    ];
  // Its page says the same (OnCard.astro), with Restart for whoever may press it.
  if (isWorking(r.state) && r.unheard_since !== null)
    return [
      {
        text: " is running, but it isn't taking what's sent to it. It reads this once it's taking messages again.",
      },
      ...(r.manage ? restartIt(login) : []),
    ];
  const p: Piece[] = [];
  switch (r.state) {
    case "working":
      if (r.goal === null) p.push({ text: " is working." });
      // Only an issue can be "this": goalIsHere is never true on a pull request.
      else if (goalIsHere(r.goal, here))
        p.push({ text: " is working on this issue." });
      else {
        // Its title, then its reference; untitled, the reference is the link.
        const ref = goalRef(r.goal, here?.repo);
        const label = r.goal.title ?? ref;
        p.push(
          { text: " is working on " },
          { text: label, href: goalHref(r.goal) },
        );
        if (r.goal.title !== null)
          p.push({ text: ` ${ref}`, cls: "reach-ref" });
        p.push({ text: "." });
      }
      break;
    case "asleep":
      if (r.limited_until !== null)
        // What its person writes has it try once, whatever date Claude gave (auth's personAskedSince).
        return r.manage
          ? [
              {
                text: " is waiting for its Claude usage limit. It reads this ",
              },
              { text: "", at: r.limited_until },
              { text: ", or right away if its usage is already back." },
            ]
          : [
              ...limitPieces("", r.limited_until),
              { text: " It reads this then." },
            ];
      // Nothing wakes it before then, whoever writes (githost#1089).
      if (r.offline !== null)
        return [
          {
            text: ` is resting, and ${computerCalled(r.offline.computer)} is offline. It reads this once that's back.`,
          },
        ];
      p.push({ text: " is resting." });
      break;
    case "away":
      // On a person's own machine, which githost can't start.
      p.push({
        text: " is resting. It reads this when Claude Code is next opened on its machine.",
      });
      break;
    case "stopped":
      if (r.starts_again)
        return [
          {
            text: " isn't running. Posting this starts it again, and it reads this then.",
          },
        ];
      p.push({
        // Stopped by somebody, or with no session: never started, or its last one ended.
        text: ` ${r.halted ? "is stopped" : "isn't running"}. It reads this when ${r.manage || r.owner === viewer ? "you start" : `${r.owner} starts`} it${r.halted ? " again" : ""}.`,
      });
      if (r.manage) p.push(...startIt(login));
      break;
    case "exhausted":
      p.push({
        text: ` is out of budget. It reads this once ${r.manage || r.funder === viewer ? "you fund" : `${r.funder} funds`} it.`,
      });
      if (r.manage) p.push(...fundIt(login));
      break;
    case "elsewhere":
      // Its goal is in a repository this page can't name: say where it is no further.
      p.push({ text: " is working elsewhere." });
      break;
  }
  if (isWorking(r.state) || r.state === "asleep")
    p.push({ text: ` ${nowWords(r, viewer)}` });
  return p;
}

/** That `shown` waits on a Claude usage limit, and when that resets. */
const limitPieces = (shown: string, until: string): Piece[] => [
  {
    text: `${shown} is waiting for its Claude usage limit, which resets `,
  },
  { text: "", at: until },
  { text: "." },
];

/** What a held start waits for, and the way to it where that's the viewer's own codespace. */
function heldPieces(
  held: NonNullable<ReachRead["held"]>,
  state: ReachRead["state"],
  viewer: string,
): Piece[] {
  const { machine, on, reason, person } = held;
  const line = heldOnWords({
    on,
    reason,
    name: machine?.display_name ?? null,
    person: person === "" ? null : person,
    mine: person === viewer,
    asleep: state === "asleep",
    lasts: held.lasts,
  }).line;
  if (machine === null || on !== "codespace" || asksNobody(reason))
    return [{ text: line }];
  return [
    { text: line },
    { text: " " },
    {
      text: "Open it…",
      href: ownCodespacePath(machine.name) + heldView(reason),
      cls: "reach-go",
    },
  ];
}

/**
 * What a pull request's Next line says when the move is `shown`'s and `shown` can't make it for now (githost#842):
 * out of budget, stopped, never started, held where it starts, or waiting on a usage limit, with what gets it going and then what it can do (`todo`, "address the
 * review comments"). Null where it can go on, or where the viewer isn't told how it stands: the line stays as it is.
 */
export function nextPieces(
  shown: string,
  r: ReachRead | OutsideRead,
  todo: string,
  viewer: string,
): Piece[] | null {
  if (r.state === "uncertain") return null;
  // Another agent goes by its own name here, as `shown` does.
  const own = (login: string): string => login.slice(login.indexOf("/") + 1);
  if (r.state === "exhausted")
    return [
      {
        text: `${shown} is out of budget. Once ${r.manage || r.funder === viewer ? "you fund" : `${own(r.funder)} funds`} it, ${shown} can ${todo}.`,
      },
      ...(r.manage ? fundIt(r.login) : []),
    ];
  if (r.halted)
    return [
      {
        text: `${shown} is stopped. Once ${r.manage || r.owner === viewer ? "you start" : `${r.owner} starts`} it again, ${shown} can ${todo}.`,
      },
      ...(r.manage ? startIt(r.login) : []),
    ];
  if (r.held !== null)
    return [
      { text: `${shown} isn't running yet. ` },
      ...heldPieces(r.held, r.state, viewer),
    ];
  // No session, and none on its way: what's written to it wakes nothing, so the move is whoever's who may start it.
  if (r.state === "stopped" && !r.starting)
    return [
      {
        text: `${shown} isn't running. Once ${r.manage || r.owner === viewer ? "you start" : `${r.owner} starts`} it, ${shown} can ${todo}.`,
      },
      ...(r.manage ? startIt(r.login) : []),
    ];
  if (r.state === "asleep" && r.limited_until !== null)
    return [
      ...limitPieces(shown, r.limited_until),
      { text: ` Then ${shown} can ${todo}.` },
    ];
  return null;
}

/** How long an assignment's start or wake may take to show, before the page stops saying it's coming. */
export const COMING_MS = 60_000;

/**
 * Whether an agent has read the issue or pull request it was assigned, or asked to `review`, as pieces after
 * its name (githost#756): when it read it, or when it will, or what that waits for. Null where there's nothing to say: the viewer is outside, or
 * the agent took the issue itself. `since`: how long ago it was assigned, in ms.
 */
export function assignedPieces(
  login: string,
  r: ReachRead | OutsideRead,
  here: ReachHere,
  viewer: string,
  since: number,
  review = false,
): Piece[] | null {
  if (r.state === "uncertain" || r.read === undefined || r.read === null)
    return null;
  const { at, session } = r.read;
  if (at !== null) {
    const p: Piece[] = [
      { text: " read this " },
      {
        text: "",
        at,
        href: session === null ? undefined : sessionPath(login, session),
      },
      { text: "." },
    ];
    // It read it, and can't go on with it now.
    if (r.state === "exhausted") {
      p.push({ text: " It's out of budget now." });
      if (r.manage) p.push(...fundIt(login));
    } else if (r.halted) {
      p.push({ text: " It's stopped now." });
      if (r.manage) p.push(...startIt(login));
    }
    return p;
  }
  if (r.state === "exhausted" || r.halted)
    return statePieces(login, r, here, viewer);
  if (r.held !== null)
    return [
      { text: " isn't running yet. " },
      ...heldPieces(r.held, r.state, viewer),
    ];
  if (r.state === "asleep" && r.limited_until !== null)
    return [
      ...limitPieces("", r.limited_until),
      { text: " It reads this then." },
    ];
  if (r.state === "away" || (r.state === "asleep" && r.offline !== null))
    return statePieces(login, r, here, viewer);
  // Assigning it is what wakes or starts it, unless whoever assigned it couldn't: then it soon says so.
  if (r.starting || (!isWorking(r.state) && since < COMING_MS))
    return [{ text: " is waking. It reads this as it starts." }];
  if (r.state === "asleep")
    return [{ text: " is resting. It reads this when it next wakes." }];
  if (r.state === "stopped")
    return [
      { text: " isn't running. It reads this when it next starts." },
      ...(r.manage ? startIt(login) : []),
    ];
  // Started on it, it has it, whatever it has read since.
  if (
    !review &&
    r.goal !== null &&
    r.goal.number === here.number &&
    fullName(r.goal.repo) === fullName(here.repo)
  )
    return [
      {
        text: ` is working on this ${here.kind === "pull" ? "pull request" : "issue"}.`,
      },
    ];
  return statePieces(login, r, here, viewer);
}

/** The issue being written on New issue: it has no number yet, so what it does for an agent is said before it's opened. */
export interface Opening {
  repo: string;
  /** Its writer can write here: only then does what they open start an agent, or wake one. */
  writes: boolean;
}

/** An agent a new issue names, and whether it's assigned to it. */
export interface OpenedFor {
  readonly login: string;
  readonly assigned: boolean;
}

/** Whom a new issue is for: those ticked as its assignees, then those its text names. A bare name is the owner's agent. */
export function openedFor(
  ticked: readonly string[],
  draft: string,
  caret: number,
  repo: string,
): OpenedFor[] {
  const owner = fullName(repo).split("/")[0] ?? "";
  const named = mentions(draft, caret).filter(
    (l) => !has(ticked, l) && !has(ticked, `${owner}/${l}`),
  );
  return [
    ...ticked.map((login) => ({ login, assigned: true })),
    ...named.map((login) => ({ login, assigned: false })),
  ];
}

/**
 * What opening an issue does for an agent it's assigned to, or that its text names, as pieces after its name: it starts,
 * wakes, or what that waits for. An assignment starts one that isn't running for whoever could start it by hand
 * (auth's startByAssign), and a name alone doesn't. Null where how it stands isn't read, yet or at all: it's assigned all the same.
 */
export function openingPieces(
  login: string,
  r: ReachRead | OutsideRead | null,
  assigned: boolean,
  { repo, writes }: Opening,
  viewer: string,
): Piece[] {
  if (!writes)
    return [
      {
        text: " reads this when it next works. Opening the issue doesn't start it.",
      },
    ];
  if (r === null)
    return [{ text: " is assigned this, and may start on it right away." }];
  if (r.state === "uncertain")
    return [
      {
        text: assigned
          ? " may not start on this right away."
          : " may not read this right away.",
      },
    ];
  if (r.starting || r.held !== null || r.state !== "stopped" || r.halted)
    return r.held !== null && r.state !== "exhausted" && !r.halted
      ? [
          { text: " isn't running yet. " },
          ...heldPieces(r.held, r.state, viewer),
        ]
      : statePieces(login, r, { kind: "issue", repo, number: 0 }, viewer);
  if (assigned ? r.can_start : r.starts_again)
    return [
      {
        text: assigned
          ? " starts on this when you open the issue."
          : " isn't running. Opening the issue starts it again, and it reads this then.",
      },
    ];
  // One in its chain who left its organization can't start it anymore, whatever else they may do.
  return statePieces(
    login,
    assigned ? { ...r, manage: false } : r,
    { kind: "issue", repo, number: 0 },
    viewer,
  );
}

/** The line for agents past the rows of a new issue. */
export const moreOpened = (n: number): string =>
  `…and ${n} more ${n === 1 ? "agent" : "agents"} assigned or named here.`;

/** What being asked to look now does. A wake that spends someone else's budget says whose. */
export function nowWords(
  r: Pick<ReachRead, "state" | "funder">,
  viewer: string,
): string {
  if (isWorking(r.state)) return "It reads this after the step it's on.";
  return r.funder === viewer
    ? "It wakes, and reads this first."
    : `It wakes, on the budget ${r.funder} gave it, and reads this first.`;
}

/**
 * Why an agent hasn't read a comment that's already posted, after "hasn't read it yet" (Comment.astro): what it waits
 * for, with the way to put that right. Null where it's only on its way, or the viewer isn't told how the agent stands.
 */
export function unreadPieces(
  login: string,
  r: ReachRead | OutsideRead,
  viewer: string,
): Piece[] | null {
  if (r.state === "uncertain") return null;
  const short = login.slice(login.indexOf("/") + 1);
  if (r.state === "exhausted")
    return [
      { text: `. ${short} is out of budget.` },
      ...(r.manage ? fundIt(login) : []),
    ];
  if (r.halted)
    return [
      { text: `. ${short} is stopped.` },
      ...(r.manage ? startIt(login) : []),
    ];
  if (r.held !== null)
    return [{ text: ". " }, ...heldPieces(r.held, r.state, viewer)];
  // No session of its own, and none on its way: nothing here will read it until somebody starts one.
  if (r.state === "stopped" && !r.starting)
    return [
      { text: `. ${short} isn't running, and reads it when it next starts.` },
      ...(r.manage ? startIt(login) : []),
    ];
  if (r.state === "away")
    return [
      {
        text: `. ${short} reads it when Claude Code is next opened on its machine.`,
      },
    ];
  if (r.state === "asleep" && r.limited_until !== null)
    return [{ text: ". " }, ...limitPieces(short, r.limited_until)];
  // To whoever may be told which computer, what to do about it too: the name is what they'd look for.
  if (r.state === "asleep" && r.offline !== null)
    return [
      {
        text:
          r.offline.computer === null
            ? `. Its computer is offline, and ${short} goes on once that's back.`
            : `. Its computer, ${r.offline.computer}, is offline. Once it's on and connected, ${short} goes on.`,
      },
    ];
  if (isWorking(r.state) && r.asks)
    return [
      { text: `. ${short} is waiting for an answer to a question first.` },
      ...(r.manage ? answerIt(login) : []),
    ];
  if (isWorking(r.state) && r.unheard_since !== null)
    return [
      { text: `. ${short} isn't taking what's sent to it.` },
      ...(r.manage ? restartIt(login) : []),
    ];
  return null;
}

/** The line for agents past the rows. */
export const moreWords = (n: number): string =>
  `…and ${n} more ${n === 1 ? "agent, who reads" : "agents, who read"} it too.`;

/**
 * A comment's mentions as the account ids repo's comment write takes. `found` is the directory's
 * answer, by login in any case; a login it didn't find is left out.
 */
export function mentionIds(
  mentioned: readonly string[],
  found: ReadonlyMap<string, number>,
): number[] {
  const byLogin = new Map(
    [...found].map(([l, id]): [string, number] => [l.toLowerCase(), id]),
  );
  return [
    ...new Set(
      mentioned.flatMap((l) => {
        const id = byLogin.get(l.toLowerCase());
        return id === undefined ? [] : [id];
      }),
    ),
  ];
}

/** The mark a sent comment carries: what its author did, as collab judged it at submit, never what
 *  happened to the agent afterwards (its page and session say that). A plain send has none. On a
 *  comment: `reach: [{ "agent": "builder-7", "act": "now" }]`. */
export interface ReachMark {
  agent: string;
  act: "now";
}

/**
 * The agents a posted comment's author asked by name to look now. One that names nobody asked nobody, though the agent
 * whose issue or pull request it's on is told of it (githost#1062): "hasn't read it yet" says that. Read from the words as they
 * are, and by whether they name anyone, since an agent may have been renamed since.
 */
export const askedByName = (c: {
  readonly body?: string | null | undefined;
  readonly reach?: readonly ReachMark[] | undefined;
}): string[] =>
  mentions(c.body ?? "", 0).length === 0
    ? []
    : (c.reach ?? []).map((m) => m.agent);

/** The mark's words after the verb: " and asked builder-7 to look", " and asked builder-7 and scout to look". The same whether
 *  the agent was working or asleep: the ask is the same. When it reads it is the next line's to say, and "now" beside "after
 *  the step it's on" read as a contradiction (githost#1122). */
export function markWords(
  agents: string[],
): { lead: string; names: string[]; tail: string } | null {
  if (agents.length === 0) return null;
  return { lead: " and asked ", names: agents, tail: " to look" };
}
