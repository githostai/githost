// Where an agent runs, as its person chooses it (docs/using/agents.md "Choose where it runs"): on a computer of
// theirs, on githost, or on the computer and on githost when that's off or full. The start form and the
// agent's Sessions tab offer the same choices. Reading and keeping one: lib/account/place.ts.

import type * as Place from "@githost/auth/place";
import type { MachineState } from "@githost/lib/machine-state";

/** A computer, as far as this needs it (lib/sessions.ts Runner). */
export interface WhereRunner {
  readonly id: string;
  readonly name: string;
  readonly kind: string;
  readonly capacity: number;
  readonly online: boolean;
  /** What stands on it, as githost-runner last said it, a sentence each (lib/sessions.ts Runner). */
  readonly conditions: readonly string[];
  /** Whether Claude Code is signed in there, as githost-runner last said; null: it hasn't. */
  readonly claudeSignedIn: boolean | null;
}

/**
 * Whether this githost runs agents in its containers and, for one, whether its owner keeps a Claude credential for it.
 * `unsure`: the keys couldn't be read just now, so a start finds out.
 */
export interface ClaudeHere {
  readonly containers: boolean;
  readonly credential:
    | { readonly state: "kept" | "none" | "unsure" }
    | { readonly state: "not-chosen"; readonly secret: string }
    | null;
}

/** "githost": its owner's containers. Otherwise a computer's id, or EITHER. */
export const ON_GITHOST = "githost";

/** What a budget does, wherever the agent runs (githost and its computers alike). */
export const STOPS =
  "It stops once what it uses comes to this, at Anthropic's prices, with its work saved, and you can give it more.";
/** A computer, and githost when it's off or full: this alone for any of the owner's, or with ":" and the computer's id. */
const EITHER = "computer-or-githost";

/** Whether a form's choice can run it on githost, so what githost needs (its Claude API key) is said beside it. */
export const usesGithost = (value: string): boolean =>
  value === ON_GITHOST || value === EITHER || value.startsWith(`${EITHER}:`);
/** The same, as a choice names it. */
export const EITHER_PLACE = EITHER;
/** Any of a person's own codespaces where agents may work, and nowhere else. */
export const IN_CODESPACES = "codespaces";
/** Any of the owner's computers, their codespaces standing by among them: a line of its own when there are several. */
const ANY = "computer";

/**
 * Where a start that names none may go, in words: the owner's computers, and the viewer's own codespaces that are
 * standing by (auth's startLoads). One that isn't standing by gets a start only by name.
 */
const anyOf = (whose: string, computers: number, standing: number): string =>
  standing === 0
    ? `any of ${whose} computers`
    : computers === 0
      ? `any of ${whose} codespaces standing by`
      : `any of ${whose} computers and codespaces standing by`;

/**
 * Why a start waits where it was sent: a computer offline or running as many as it may, or a person's own codespace
 * that's waking, can't start Claude Code's sandbox (with the sandbox's own reason: nothing typed there fixes it, so
 * it's said first), isn't standing by (nobody has typed `githost-runner` there, or pressed for it), or has nobody
 * signed in to Claude. `name` is the place's name, or
 * "its computer" where the page doesn't know it; `running` and `capacity` say how full, where known.
 */
export type Held =
  | {
      readonly on: "computer";
      readonly name: string;
      readonly waits: "offline" | "full";
      /** The viewer's own computer: offline, it waits for them, said as "Waiting for you…". */
      readonly mine?: boolean | undefined;
      readonly running?: number | undefined;
      readonly capacity?: number | undefined;
    }
  | {
      readonly on: "codespace";
      readonly name: string;
      readonly waking: boolean;
      readonly standingBy: boolean;
      readonly signedIn: boolean;
    };

/** What a held start waits for, said once for every page: `head` for a header's state ("Waiting for studio"), `line`
 * for the sentence beside it, with what to do where the person can do something, and that it starts by itself. */
export interface HeldWords {
  readonly head: string;
  readonly line: string;
}

/**
 * A held start that gave up, for the page that said it was waiting: a start on a computer that never took it ends
 * after 15 minutes out of touch (repo's runner queue, `never-taken`). It didn't run, so it says so and what to do,
 * never what the computer "said": the computer said nothing.
 */
export function didntStartWords(name: string, mine: boolean): HeldWords {
  return {
    head: "Didn't start",
    line: `It didn't start: ${name} wasn't on within 15 minutes. Start it again once ${mine ? `you've turned ${name} on` : `${name} is back`}.`,
  };
}

/** Whether a never-started session's detail is repo's "no runner took it", the end of a held start. */
export const neverTaken = (detail: string | null): boolean =>
  detail !== null && /^never started: no runner took it/i.test(detail);

export function heldWords(h: Held): HeldWords {
  const n = h.name;
  if (h.on === "computer" && h.waits === "offline" && h.mine === true)
    return {
      head: `Waiting for you to start ${n}`,
      line: `Waiting for you to start ${n}: turn it on and run githost-runner there. It starts by itself if ${n} connects within 15 minutes.`,
    };
  if (h.on === "computer")
    return h.waits === "offline"
      ? {
          head: `Waiting for ${n}`,
          line: `Waiting for ${n} to come back. It starts by itself if ${n} connects within 15 minutes.`,
        }
      : {
          head: `Waiting for room on ${n}`,
          line: `Waiting for room on ${n}${h.running !== undefined && h.capacity !== undefined ? `: ${String(h.running)} of ${String(h.capacity)} are running` : ""}. It starts by itself when one finishes.`,
        };
  if (h.waking)
    return {
      head: `Waking ${n}`,
      line: `Waking ${n}. It starts by itself then.`,
    };
  if (!h.standingBy)
    return {
      head: `Waiting for you to run githost-runner in ${n}`,
      line: `Waiting for you to run githost-runner in ${n}. Type githost-runner in its terminal, or press Let agents work here on its page. It starts by itself then.`,
    };
  if (!h.signedIn)
    return {
      head: `Waiting for you to sign in to Claude in ${n}`,
      line: `Waiting for you to sign in to Claude in ${n}. Type githost-runner in its terminal, which opens the sign-in. It starts by itself then.`,
    };
  return { head: `Starting in ${n}`, line: `Starting in ${n}.` };
}

/**
 * What a start in any of a person's own codespaces would do now, as auth picks one (program#474): go to one
 * (`wakes`: asleep, so it's woken first), or wait, and at which.
 */
export type InCodespaces =
  | { readonly state: "ready"; readonly wakes: boolean; readonly at: At }
  | {
      readonly state: "full" | "sign-in" | "not-standing-by";
      readonly at: At;
    }
  | { readonly state: "none" };

/** The codespace a start would go to, or wait at. */
interface At {
  readonly id: string;
  readonly displayName: string;
}

/**
 * The line for any of a person's own codespaces; null with none, which leaves nothing to choose. A ready one isn't
 * named: another start may take its place first.
 */
function inCodespacesChoice(now: InCodespaces): WhereChoice | null {
  if (now.state === "none") return null;
  const n = now.at.displayName;
  const does = {
    ready: `A start goes to one with room${now.state === "ready" && now.wakes ? ", and wakes it first" : ""}.`,
    full: `All of them are full now, so a start waits for room in ${n}.`,
    "sign-in": `Nobody is signed in to Claude there, so a start waits for you to sign in from ${n}'s terminal.`,
    "not-standing-by": `Agents can't work in any of them yet: press Let agents work here on ${n}'s page first.`,
  }[now.state];
  return {
    value: IN_CODESPACES,
    label: "In your codespaces",
    detail: `${does} Only there: never on your own computer, or in a container of githost's.`,
    spend: STOPS,
    onlyNamed: false,
  };
}

/** A form's value as the choice it makes; null for nothing a form offers. */
export function choiceOf(where: string): Place.Choice | null {
  if (where === "") return null;
  if (where === ON_GITHOST) return { place: "githost", runner: null };
  if (where === IN_CODESPACES) return { place: "codespaces", runner: null };
  if (where === ANY) return { place: "computer", runner: null };
  if (where === EITHER) return { place: EITHER, runner: null };
  if (where.startsWith(`${EITHER}:`))
    return { place: EITHER, runner: where.slice(EITHER.length + 1) };
  return { place: "computer", runner: where };
}

/** A choice as the forms' value. */
export function whereOf(choice: Place.Choice): string {
  if (choice.place === "githost") return ON_GITHOST;
  if (choice.place === "codespaces") return IN_CODESPACES;
  if (choice.place === "computer") return choice.runner ?? ANY;
  return choice.runner === null ? EITHER : `${EITHER}:${choice.runner}`;
}

/** One line of a form: what it posts, what it says, and who pays. */
export interface WhereChoice {
  readonly value: string;
  readonly label: string;
  readonly detail: string;
  readonly spend: string;
  /** A codespace that isn't standing by: a start goes there only when it's the one chosen. */
  readonly onlyNamed: boolean;
}

/**
 * A person's own codespace, as a start can go to it (auth's Runner.CodespaceEntry). Auth lists them only to their own
 * person, so a form that shows one is always its person's.
 */
export interface WhereCodespace {
  readonly id: string;
  readonly displayName: string;
  readonly capacity: number;
  readonly standingBy: boolean;
  readonly state: MachineState;
  /** Whether Claude is signed in there, as it last said; null: it hasn't said. */
  readonly signedIn: boolean | null;
}

/** What holds of agents in a person's own codespace, which is otherwise as their own computer is: they act as themselves. */
export const CODESPACE_NAMES = "Agents there work under their own names.";

/**
 * A codespace's line on a form: what a start there does now, in the order a held start's words are (heldWords), then
 * that agents there act as themselves. A start that names one brings it up and runs githost-runner there (auth's askUp), so not standing by
 * isn't a wait.
 */
export function codespaceChoice(c: WhereCodespace): WhereChoice {
  const now = !c.standingBy
    ? `A start ${c.state === "Available" ? "" : "brings it up and "}runs githost-runner there${c.signedIn === false ? ", then waits for you to sign in to Claude" : ""}.`
    : c.signedIn === false
      ? "Nobody is signed in to Claude there, so a start waits for you to sign in from its terminal."
      : `With the Claude signed in there. Standing by, up to ${String(c.capacity)} at once.`;
  return {
    value: c.id,
    label: `On ${c.displayName}, your codespace`,
    detail: `${now} ${CODESPACE_NAMES}`,
    spend: STOPS,
    onlyNamed: !c.standingBy,
  };
}

/** What a form offers: any of several computers and codespaces standing by, githost, the one and then the other, then each computer, one that's on first, then the viewer's own codespaces. */
export function whereChoices(of: {
  readonly runners: readonly WhereRunner[];
  readonly codespaces: readonly WhereCodespace[];
  /** What a start in any of them would do; null where it isn't the viewer's own agent. */
  readonly inCodespaces: InCodespaces | null;
  /** Whether it could run on githost; null where the viewer can't read that. */
  readonly claude: ClaudeHere | null;
  /** Whether the viewer may set the owner's Claude credential. */
  readonly maySet: boolean;
  /** "your", or "ada's". */
  readonly whose: string;
  /** For a start: what an offline computer means for it, and what's missing is set on the same form. */
  readonly starting: boolean;
}): readonly WhereChoice[] {
  const { claude, whose, starting } = of;
  const below = starting ? ", below" : "";
  const computers = of.runners
    .filter((r) => r.kind !== "container")
    .sort((x, y) => Number(y.online) - Number(x.online));
  const state =
    claude?.containers === true ? (claude.credential ?? null) : null;
  // githost is a choice when a start there would go, or when the viewer can make it go in another tab first.
  const missing =
    state?.state === "none"
      ? `${whose} Claude API key is set`
      : state?.state === "not-chosen"
        ? `${state.secret} is for it`
        : null;
  const githost = state !== null && (missing === null || of.maySet);
  // One budget, said the same wherever it runs: what githost stops it at. Who Anthropic bills is said only where it's
  // githost's key and githost's start; on a computer, how its Claude is paid for is that computer's own.
  const bills = ` Anthropic bills ${whose} Claude API key for what it uses.`;
  const credit = STOPS + bills;
  const one = computers.length === 1 ? computers[0] : undefined;
  const standing = of.codespaces.filter((c) => c.standingBy).length;
  const any = anyOf(whose, computers.length, standing);
  const on = one?.name ?? any;
  const inThem =
    of.inCodespaces === null ? null : inCodespacesChoice(of.inCodespaces);
  return [
    ...(computers.length + standing > 1
      ? [
          {
            value: ANY,
            label: `On ${any}`,
            detail:
              "The one its last conversation is on, else one that's standing by. With the Claude Code signed in there.",
            spend: STOPS,
            onlyNamed: false,
          },
        ]
      : []),
    ...(githost
      ? [
          {
            value: ON_GITHOST,
            label: "On githost",
            detail:
              missing === null
                ? `With ${whose} saved Claude credential. No computer to keep on.`
                : `Once ${missing}${below}. No computer to keep on.`,
            spend: credit,
            onlyNamed: false,
          },
        ]
      : []),
    ...(githost && computers.length > 0
      ? [
          {
            value: one === undefined ? EITHER : `${EITHER}:${one.id}`,
            label: `On ${on}, or on githost when ${one === undefined ? "they're" : "it's"} off or full`,
            detail: `Decided at each start. A start on githost is a new conversation${missing === null ? "" : `, once ${missing}${below}`}.`,
            spend: `${STOPS} On githost,${bills}`,
            onlyNamed: false,
          },
        ]
      : []),
    ...computers.map((r) => ({
      value: r.id,
      label: `On ${r.name}`,
      detail:
        r.online && r.claudeSignedIn === false
          ? `Standing by, up to ${r.capacity} at once. githost-runner couldn't find a Claude Code sign-in there: if agents don't work there, run \`claude auth login\` on it.`
          : r.online
            ? `With the Claude Code signed in there. Standing by, up to ${r.capacity} at once.`
            : starting
              ? `Offline. It starts if ${r.name} connects within 15 minutes.`
              : "Offline now.",
      spend: STOPS,
      onlyNamed: false,
    })),
    ...(inThem === null ? [] : [inThem]),
    ...of.codespaces.map(codespaceChoice),
  ];
}

/**
 * The line a form marks for what's chosen; null when no line is that place, and the form then asks rather than mark
 * another: what's chosen never turns into spending money. A computer that's gone is any of them, as a start has it,
 * and never a codespace that isn't standing by.
 */
export function heldIn(
  choices: readonly WhereChoice[],
  held: Place.Choice | null,
): string | null {
  if (held === null) return null;
  const where = whereOf(held);
  const line =
    choices.find((c) => c.value === where) ??
    choices.find((c) => c.value === held.place) ??
    choices.find(
      (c) => !c.onlyNamed && choiceOf(c.value)?.place === held.place,
    );
  return line?.value ?? null;
}

/**
 * The line both forms mark: where its next start goes, as its owner's account says it (Place.nextOf), chosen or not. Null
 * where the viewer can't read that, it runs on a computer and there's none, or the form has no such line: the form then asks.
 */
export const markedIn = (
  choices: readonly WhereChoice[],
  view: Place.View | null,
): string | null =>
  view === null || view.next === "no-computer"
    ? null
    : heldIn(choices, view.next);

/** Said where it runs on a computer and its owner has none now: only a person sends it to githost. */
export const noComputerWords = (view: Place.View): string =>
  view.holds?.place === "codespaces"
    ? "It runs in codespaces, and there are none now."
    : view.holds === null
      ? "The computer it ran on was removed."
      : "It runs on a computer, and there are none now.";

/** Where it runs, after "Runs". */
export function placeWords(
  choice: Place.Choice,
  runners: readonly WhereRunner[],
  /** The viewer's own codespaces, which a choice may name as it names a computer. */
  codespaces: readonly WhereCodespace[],
  /** "your", or "ada's". */
  whose: string,
): string {
  if (choice.place === "codespaces")
    return whose === "your" ? "in your codespaces" : `in ${whose} codespaces`;
  const codespace = codespaces.find((c) => c.id === choice.runner);
  if (codespace !== undefined && choice.place === "computer")
    return `on ${codespace.displayName}, your codespace`;
  const computers = runners.filter((r) => r.kind !== "container");
  if (choice.place === "githost") return "on githost";
  const standing = codespaces.filter((c) => c.standingBy);
  const named = computers.find((r) => r.id === choice.runner);
  const alone = computers.length + standing.length === 1;
  if (named === undefined && alone && standing[0] !== undefined)
    return `on ${standing[0].displayName}, your codespace${choice.place === "computer" ? "" : ", or on githost when it's off or full"}`;
  const name = (named ?? (alone ? computers[0] : undefined))?.name;
  const on = name ?? anyOf(whose, computers.length, standing.length);
  return choice.place === "computer"
    ? `on ${on}`
    : `on ${on}, or on githost when ${name === undefined ? "they're" : "it's"} off or full`;
}

/** Why it's on githost rather than on its computer, after where it ran. */
export const overflowWords = (
  short: "offline" | "full" | "removed",
  /** On another computer, not on githost: the one its conversation was on was offline (githost#237). */
  computer = false,
): string =>
  short === "removed"
    ? "because the computer it ran on was removed"
    : computer
      ? "in a new conversation, because the computer its last one is on was offline"
      : short === "offline"
        ? "because its computer was offline"
        : "because its computer was full";
