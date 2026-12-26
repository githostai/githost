// Where an agent runs, as its person chooses it (docs/using/agents.md "Choose where it runs"): on a computer of
// theirs, on githost, or on the computer and on githost when that's off or full. The start form and the
// agent's Sessions tab offer the same choices. Reading and keeping one: lib/account/place.ts.

import type * as Session from "@githost/auth/session";
import type { CannotStart } from "@githost/lib/cannot-start";
import type * as Place from "@githost/auth/place";
import {
  IN_CODESPACES_LABEL,
  inCodespacesWords,
  type InCodespaces,
} from "@githost/lib/held-words";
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
  /** What stops every agent from starting there, as it last said; null: nothing it knows of, or it hasn't said. */
  readonly cannotStart: CannotStart | null;
}

/**
 * Whether this githost runs agents in its containers and, for one, whether its owner keeps a Claude credential for it.
 * `unsure`: the keys couldn't be read just now, so a start finds out.
 */
export interface ClaudeHere {
  readonly containers: boolean;
  readonly credential:
    | {
        readonly state: "kept";
        readonly secret?: string | undefined;
        /** An organization's, for some of its repositories only: an agent has it when it works in one. */
        readonly byRepo?: true | undefined;
      }
    | { readonly state: "none"; readonly elsewhere?: string | undefined }
    | { readonly state: "unsure" }
    | { readonly state: "not-chosen"; readonly secret: string }
    | null;
}

/** "githost": its owner's containers. Otherwise a computer's id, or EITHER. */
export const ON_GITHOST = "githost";

/** What a budget does, wherever the agent runs (githost and its computers alike). */
export const STOPS =
  "The agent stops after this much work, counted at what an API key would pay. The work is saved, and you can raise the budget.";
/** What work on a Claude plan costs. With usage credits on, Anthropic bills what goes past the plan's limits. */
const onAPlan = (whose: string): string =>
  `uses what ${whose} plan includes, as other work with Claude does. It costs more only if usage credits are turned on and the plan runs out.`;
/**
 * The same where the agent uses a Claude its person is signed in to: a budget there is a limit and not a bill, which
 * "up to $20" on the button once read as (githost#267). How that Claude is paid for is only known there, so a plan is an
 * "on". `free`: it's their own computer, where githost has nothing to charge for.
 */
export const stopsOn = (on: string, free: boolean): string =>
  `The agent uses the Claude signed in on ${on}. On a Claude plan, the work ${onAPlan("that")} ${free ? "githost charges nothing for it. " : ""}${STOPS}`;
/** The same before there's anywhere to run it, so whose Claude it will use isn't known: both, since either may be it. */
export const STOPS_EITHER_WAY = `On a Claude plan, the work ${onAPlan("your")} With an API key, Anthropic bills you for what's used. Either way, ${STOPS.replace("The agent", "the agent")}`;
/** A start's button. "Up to $20" read as a price, and it's the last thing read before it's pressed (githost/program#474). */
export const startLabel = (limit: string | null, adds = false): string =>
  `${adds ? "Add it and start" : "Start"}${limit === null ? "" : `, with a ${limit} limit`}`;
/** A computer, and githost when it's off or full: this alone for any of the owner's, or with ":" and the computer's id. */
const EITHER = "computer-or-githost";

/** Whether a form's choice can run it on githost, so what githost needs (its Claude API key) is said beside it. */
export const usesGithost = (value: string): boolean =>
  value === ON_GITHOST || value === EITHER || value.startsWith(`${EITHER}:`);
/**
 * `?on=` for a start that should have the agent's saved keys: a link that says "Start it on githost or in a codespace"
 * leads to a form with neither its own computer nor "whichever is on" picked (githost#1081).
 */
export const FOR_KEYS = "keys";

/** What that form has picked: the one place its keys work, or nothing where there's a choice to make. */
export function pickedForKeys(
  choices: readonly WhereChoice[],
  codespaces: readonly Pick<WhereCodespace, "id">[],
): string | null {
  const fit = choices.filter(
    (c) =>
      c.value === ON_GITHOST ||
      c.value === IN_CODESPACES ||
      codespaces.some((s) => s.id === c.value),
  );
  return fit.length === 1 ? (fit[0]?.value ?? null) : null;
}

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

/** The line for any of a person's own codespaces; null with none, which leaves nothing to choose. */
function inCodespacesChoice(now: InCodespaces): WhereChoice | null {
  if (now.state === "none") return null;
  const open = (name: string): string =>
    `/codespaces/${encodeURIComponent(name)}`;
  const letIn =
    now.left ?? (now.state === "not-standing-by" ? now.at : undefined);
  return {
    value: IN_CODESPACES,
    label: IN_CODESPACES_LABEL,
    detail: `${inCodespacesWords(now)} The agent never runs anywhere else.`,
    link:
      letIn !== undefined
        ? {
            href: open(letIn.name),
            label: `Let agents work in ${letIn.displayName}`,
          }
        : now.state === "sign-in"
          ? { href: open(now.at.name), label: `Open ${now.at.displayName}` }
          : now.state === "full" && !now.back
            ? {
                href: "/codespaces/new?agents=1",
                label: "Make another codespace",
              }
            : null,
    spend: stopsOn("your codespace", false),
    onlyNamed: false,
    ...(now.state === "not-standing-by" && !now.back
      ? { refused: true as const }
      : {}),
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
  /** Where the person goes to change what the detail says; null where there's nothing to change. */
  readonly link: { readonly href: string; readonly label: string } | null;
  readonly spend: string;
  /** A codespace that isn't standing by: a start goes there only when it's the one chosen. */
  readonly onlyNamed: boolean;
  /** A start there is refused until the person has followed the link, so no form marks it for them. */
  readonly refused?: true | undefined;
}

/**
 * A person's own codespace, as a start can go to it (auth's Runner.CodespaceEntry). Auth lists them only to their own
 * person, so a form that shows one is always its person's.
 */
export interface WhereCodespace {
  /** As its runner's, which a session there has. */
  readonly id: string;
  /** What its address has. */
  readonly name: string;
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
    link: null,
    spend: stopsOn(c.displayName, false),
    onlyNamed: !c.standingBy,
  };
}

/** Who pays for a start on githost, by the name its Claude credential is kept under; "" where that isn't known. */
function paysWords(state: ClaudeHere["credential"], whose: string): string {
  const secret =
    state?.state === "kept" || state?.state === "not-chosen"
      ? state.secret
      : // None yet: the form asks for a key.
        state?.state === "none"
        ? "ANTHROPIC_API_KEY"
        : undefined;
  if (secret === "CLAUDE_CODE_OAUTH_TOKEN")
    return `The agent runs on ${whose} Claude plan. The work ${onAPlan("that")} `;
  if (secret === "ANTHROPIC_API_KEY")
    return `Anthropic bills ${whose} Claude API key for what the agent uses. `;
  return "";
}

/**
 * A computer where no agent can start now (githost#639): what's wrong there, and that a start waits for it. githost-runner
 * looks again by itself.
 */
const CANNOT_START: Readonly<Record<CannotStart, string>> = {
  "claude-missing":
    "No agent can start there now: Claude Code is missing, too old or won't start. A start waits until that's put right.",
  "not-trusted":
    "No agent can start there now: Claude Code doesn't trust the agents' folder. A start waits until `githost-runner trust` is run on it.",
  "signing-in":
    "No agent can start there now: a sign-in to Claude is open in its terminal. A start waits until that's finished.",
};

/** Those an agent can start on now come first, then those that are on, then the rest. */
const readiness = (r: WhereRunner): number =>
  !r.online ? 0 : r.cannotStart === null ? 2 : 1;

/** What a form offers: any of several computers and codespaces standing by, githost, the one and then the other, then each computer, one an agent can start on first, then the viewer's own codespaces. */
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
    .sort((x, y) => readiness(y) - readiness(x));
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
  // One budget, said the same wherever it runs: what githost stops it at. Who pays is said only where it's githost's
  // credential and githost's start; on a computer, how its Claude is paid for is that computer's own.
  const bills = paysWords(state, whose);
  const credit = bills + STOPS;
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
            link: null,
            spend: stopsOn(
              standing === 0
                ? "the computer it runs on"
                : "the computer or codespace it runs on",
              standing === 0,
            ),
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
                ? `With ${whose} saved Claude credential${state.state === "kept" && state.byRepo === true ? ", if the agent works in a repository it's for" : ""}. No computer to keep on.`
                : `Once ${missing}${below}. No computer to keep on.`,
            link: null,
            spend: credit,
            onlyNamed: false,
          },
        ]
      : []),
    ...(githost && computers.length > 0
      ? [
          {
            value: one === undefined ? EITHER : `${EITHER}:${one.id}`,
            label: `On ${on}, or on githost when ${one === undefined ? "they're" : "it's"} off, full or can't start agents`,
            detail: `Decided at each start. One whose conversation is on ${one === undefined ? "a computer" : one.name} waits for a place there when it's full. A start on githost is a new conversation${missing === null ? "" : `, once ${missing}${below}`}.`,
            link: null,
            spend:
              bills === ""
                ? STOPS
                : `On githost, ${bills.replace(/^The agent/, "the agent")}${STOPS}`,
            onlyNamed: false,
          },
        ]
      : []),
    ...computers.map((r) => ({
      value: r.id,
      label: `On ${r.name}`,
      detail:
        r.online && r.cannotStart !== null
          ? CANNOT_START[r.cannotStart]
          : r.online && r.claudeSignedIn === false
            ? `Standing by, up to ${r.capacity} at once. githost-runner couldn't find a Claude Code sign-in there: if agents don't work there, run \`claude auth login\` on it.`
            : r.online
              ? `With the Claude Code signed in there. Standing by, up to ${r.capacity} at once.`
              : starting
                ? `Offline. It starts if ${r.name} connects within 15 minutes.`
                : "Offline now.",
      link: null,
      spend: stopsOn(r.name, true),
      onlyNamed: false,
    })),
    ...(inThem === null ? [] : [inThem]),
    ...of.codespaces.map(codespaceChoice),
  ];
}

/**
 * Where a new lead would run, when nobody has said: githost when it can, else a computer that's on, else a person's own
 * codespaces, which they may have made from this form a moment ago. A githost still without its key comes after those.
 * Never a place that would refuse it: the form then asks.
 */
export function usualPlace(
  choices: readonly WhereChoice[],
  claude: ClaudeHere | null,
  online: readonly string[],
): string {
  const githost = choices.some((c) => c.value === ON_GITHOST);
  if (githost && claude?.credential?.state === "kept") return ON_GITHOST;
  const on =
    choices.find((c) => online.includes(c.value)) ??
    choices.find((c) => c.value === IN_CODESPACES && c.refused !== true);
  return (
    on?.value ??
    (githost
      ? ON_GITHOST
      : (choices.find((c) => c.refused !== true)?.value ?? ""))
  );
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
    return `on ${standing[0].displayName}, your codespace${choice.place === "computer" ? "" : ", or on githost when it's off, full or can't start agents"}`;
  const name = (named ?? (alone ? computers[0] : undefined))?.name;
  const on = name ?? anyOf(whose, computers.length, standing.length);
  return choice.place === "computer"
    ? `on ${on}`
    : `on ${on}, or on githost when ${name === undefined ? "they're" : "it's"} off, full or can't start agents`;
}

/**
 * Where a start would go now, after "Sending this starts it" (githost#969): "on laptop", or "on laptop once it's
 * online". Null where it has nowhere to go, which the page says in other words.
 */
export function startsWhere(
  view: Place.View,
  runners: readonly WhereRunner[],
  codespaces: readonly WhereCodespace[],
  whose: string,
): string | null {
  const next = view.next;
  if (next === "no-computer") return null;
  const on = placeWords(next, runners, codespaces, whose);
  if (next.place !== "computer") return on;
  if (
    codespaces.some((c) =>
      next.runner === null ? c.standingBy : c.id === next.runner,
    )
  )
    return on;
  const could = runners.filter(
    (r) =>
      r.kind !== "container" && (next.runner === null || r.id === next.runner),
  );
  if (could.length === 0 || could.some((r) => r.online)) return on;
  return `${on} once ${could.length === 1 ? "it's" : "one is"} online`;
}

/**
 * Whether a start would go to somebody's own computer, where saved keys don't work (ways.ts keysAtStart): `surely`, or
 * `maybe` where it could go to a codespace or to githost too. Null where it can't go to one.
 */
export function startsOnComputer(
  { next }: Pick<Place.View, "next">,
  runners: readonly WhereRunner[],
  codespaces: readonly WhereCodespace[],
): "surely" | "maybe" | null {
  if (
    next === "no-computer" ||
    next.place === "githost" ||
    next.place === "codespaces" ||
    codespaces.some((c) => c.id === next.runner) ||
    !runners.some((r) => r.kind !== "container")
  )
    return null;
  return next.place === "computer" &&
    (next.runner !== null || !codespaces.some((c) => c.standingBy))
    ? "surely"
    : "maybe";
}

/** Where a session is or was, after "started by ada"; null where the viewer isn't told of that computer. */
export function ranWhere(
  session: { readonly runner: string; readonly place: string | null },
  runners: readonly WhereRunner[],
  codespaces: readonly WhereCodespace[],
): string | null {
  const at = ranAt(session, runners, codespaces);
  return at === null ? null : `on ${at}`;
}

/** The same place by its name alone: "githost", a codespace's or a computer's. */
export function ranAt(
  session: { readonly runner: string; readonly place: string | null },
  runners: readonly WhereRunner[],
  codespaces: readonly WhereCodespace[],
): string | null {
  if (session.place === "githost") return "githost";
  return (
    codespaces.find((c) => c.id === session.runner)?.displayName ??
    runners.find((r) => r.id === session.runner && r.kind !== "container")
      ?.name ??
    null
  );
}

/**
 * Whether an agent waiting for its computer `lost` has anywhere else to go now, by where it runs (`held`; null: nobody
 * has chosen, so anywhere of its owner's). `claude` null: not known here, so it may.
 */
export function mayGoElsewhere(
  held: Place.Choice | null,
  lost: string,
  of: {
    readonly runners: readonly WhereRunner[];
    readonly codespaces: readonly WhereCodespace[];
    readonly claude: ClaudeHere | null;
  },
): boolean {
  const named = held?.runner ?? null;
  const standing = of.codespaces.some(
    (c) => c.id !== lost && (named === null ? c.standingBy : c.id === named),
  );
  if (held?.place === "codespaces") return standing;
  const computer = of.runners.some(
    (r) =>
      r.kind !== "container" &&
      r.id !== lost &&
      (named === null || r.id === named) &&
      r.online &&
      r.cannotStart === null,
  );
  const state = of.claude?.credential?.state;
  const githost =
    of.claude === null ||
    (of.claude.containers && state !== "none" && state !== "not-chosen");
  if (held?.place === "githost") return githost;
  if (held?.place === "computer") return computer || standing;
  return computer || standing || githost;
}

/**
 * What a session's page says when it isn't where its agent now runs: a choice holds from the next start, so a session
 * asleep on a laptop still wakes there. Null where it's within the choice, and for a runner the viewer isn't shown.
 */
export function stillThere(
  choice: Place.Choice,
  session: { readonly runner: string; readonly asleep: boolean },
  runners: readonly WhereRunner[],
  codespaces: readonly WhereCodespace[],
): string | null {
  const codespace = codespaces.find((c) => c.id === session.runner);
  const runner = runners.find((r) => r.id === session.runner);
  const on =
    codespace !== undefined
      ? "codespace"
      : runner?.kind === "container"
        ? "githost"
        : runner?.kind === "local"
          ? "computer"
          : null;
  if (on === null) return null;
  const named = choice.runner === null || choice.runner === session.runner;
  const within =
    choice.place === "codespaces"
      ? on === "codespace"
      : choice.place === "githost"
        ? on === "githost"
        : on === "githost"
          ? choice.place === EITHER
          : named;
  if (within) return null;
  const there =
    codespace?.displayName ?? (on === "githost" ? null : runner?.name);
  const at =
    there === null || there === undefined
      ? "on githost"
      : on === "codespace"
        ? `in ${there}`
        : `on ${there}`;
  return session.asleep
    ? `It's resting ${at}, and goes on there. To move it, stop it, then start it again.`
    : `The session it has now is ${at}, and stays there. To move it, stop it, then start it again.`;
}

/** Why it's on githost rather than on its computer, after where it ran. */
export const overflowWords = (
  short: Session.Overflow,
  /** On another computer, not on githost: the one its conversation was on was offline (githost#237). */
  computer = false,
): string =>
  short === "removed"
    ? "because the computer it ran on was removed"
    : computer
      ? "in a new conversation, because the computer its last one is on was offline"
      : short === "offline"
        ? "because its computer was offline"
        : short === "full"
          ? "because its computer was full"
          : short === "claude-missing"
            ? "because Claude Code was missing, too old or wouldn't start on its computer"
            : "because Claude Code didn't trust the agents' folder on its computer";
