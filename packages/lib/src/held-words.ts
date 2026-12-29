// Why an agent's start waits, or can't go where it was sent, in the words every page and every chat says it with. Each
// speaks to the person whose agent it is; a chat's tool adds what Claude should do about it.

import { type CodespaceShut, isCodespaceShut } from "./codespace-shut.ts";
import { type CannotStart, cannotStartOf } from "./cannot-start.ts";

/** Why a start waits for a computer: it's offline, runs as many as it may, or no agent can start there now. */
export type ComputerWaits = "offline" | "full" | CannotStart;

export const isComputerWaits = (v: unknown): v is ComputerWaits =>
  v === "offline" || v === "full" || cannotStartOf(v) !== null;

/**
 * Why a start waits where it was sent: on a computer (ComputerWaits), or in a person's own codespace
 * that's waking, can't start Claude Code's sandbox (with the sandbox's own reason: nothing typed there fixes it, so
 * it's said first), isn't standing by (nobody has typed `githost-runner` there, or pressed for it), or has nobody
 * signed in to Claude. `name` is the place's name, or
 * "its computer" where the page doesn't know it; `running` and `capacity` say how full, where known.
 */
export type Held =
  | {
      readonly on: "computer";
      readonly name: string;
      readonly waits: ComputerWaits;
      /** The viewer's own computer: unless it's only full, it waits for them, said as "Waiting for you…". */
      readonly mine?: boolean | undefined;
      readonly running?: number | undefined;
      readonly capacity?: number | undefined;
      /** Its last conversation is there, which is why it waits rather than start elsewhere: said where it's full. */
      readonly back?: boolean | undefined;
      /** It's asleep there, and its wake is what waits: that has no end, as an agent's start has after 15 minutes. */
      readonly asleep?: boolean | undefined;
      /** Its person asked for it, so it waits however long that takes (githost/githost#1156). */
      readonly lasts?: boolean | undefined;
    }
  | {
      readonly on: "codespace";
      readonly name: string;
      readonly waking: boolean;
      readonly standingBy: boolean;
      readonly signedIn: boolean;
      /** It's up, and still being set up: its repository, or its setup's commands. */
      readonly settingUp?: boolean | undefined;
      /** It runs as many as it may; only said of one that's ready otherwise. */
      readonly full: boolean;
      /** They stopped it, and what this agent had under way waits until they let it go on. */
      readonly stopped?: boolean | undefined;
      /** It's asleep, and a limit for the month on its person's cloud machines keeps it so: said before the rest. */
      readonly limited?: boolean | undefined;
      /** It's shut to them, and why: said before anything they'd do there. */
      readonly shut?: CodespaceShut | undefined;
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

/**
 * A start on a computer where no agent can start now: what's wrong there, and, to the person whose it is, what
 * puts it right. githost-runner looks again by itself, so nothing has to be started again.
 */
const CANNOT_START: Readonly<
  Record<CannotStart, (n: string, mine: boolean) => HeldWords>
> = {
  "claude-missing": (n, mine) => ({
    head: `Waiting for Claude Code on ${n}`,
    line: `Waiting for Claude Code on ${n}: it's missing, too old or won't start there. ${mine ? "The computer's page says which. Once you've put that right, it starts by itself." : "It starts by itself once that's put right."}`,
  }),
  "not-trusted": (n, mine) =>
    mine
      ? {
          head: `Waiting for you to trust the agents' folder on ${n}`,
          line: `Waiting for you to trust the agents' folder on ${n}: run githost-runner trust there. It starts by itself then.`,
        }
      : {
          head: `Waiting for ${n}`,
          line: `Waiting for ${n}, where Claude Code doesn't trust the agents' folder. It starts by itself once githost-runner trust is run there.`,
        },
  "signing-in": (n, mine) =>
    mine
      ? {
          head: `Waiting for you to sign in to Claude on ${n}`,
          line: `Waiting for you to sign in to Claude on ${n}: finish the sign-in that's open in its terminal. It starts by itself then.`,
        }
      : {
          head: `Waiting for ${n}`,
          line: `Waiting for ${n}, where a sign-in to Claude is open in the terminal. It starts by itself once that's finished.`,
        },
};

export function heldWords(h: Held): HeldWords {
  const n = h.name;
  const cannot = h.on === "computer" ? cannotStartOf(h.waits) : null;
  if (cannot !== null)
    return CANNOT_START[cannot](n, h.on === "computer" && h.mine === true);
  // Never "It", which would read as the computer the words before it are about.
  const then =
    h.on === "computer" && h.asleep === true
      ? "The agent carries on by itself then."
      : h.on === "computer" && h.lasts === true
        ? "The agent starts by itself then, even days from now, and is told when it was asked."
        : `The agent starts by itself if ${n} connects within 15 minutes. After that, start it again.`;
  if (h.on === "computer" && h.waits === "offline" && h.mine === true)
    return {
      head: `Waiting for you to start ${n}`,
      line: `Waiting for you to start ${n}: wake it or turn it on. If it stays offline, open a terminal there and run githost-runner. ${then}`,
    };
  if (h.on === "computer")
    return h.waits === "offline"
      ? {
          head: `Waiting for ${n}`,
          line: `Waiting for ${n} to come back. ${then}`,
        }
      : {
          head: `Waiting for room on ${n}`,
          line: `Waiting for room on ${n}${h.back === true ? ", where its conversation is" : ""}${h.running !== undefined && h.capacity !== undefined ? `: ${String(h.running)} of ${String(h.capacity)} are running` : ""}. It starts by itself when another agent there finishes or has rested for a while.`,
        };
  if (h.shut === "access-ended")
    return {
      head: `Waiting for ${n}`,
      line: `Waiting for ${n}, which can't open: your access to its repository ended. It starts by itself if you're given access again before ${n} is deleted.`,
    };
  if (h.shut === "locked")
    return {
      head: `Waiting for you to put ${n} back`,
      line: `Waiting for you to put ${n} back as it was: it has been shut since you were signed out everywhere, or since the token that made it was revoked.`,
    };
  if (h.limited === true)
    return {
      head: `Waiting for ${n}`,
      line: `Waiting for ${n}, which can't start: your cloud machines have reached this month's limit. It can start when the month turns, or once the limit is raised.`,
    };
  if (h.stopped === true)
    return {
      head: `Waiting for you to let it go on in ${n}`,
      line: `${n} was put to sleep, so it waits for you there. Let it go on from Your codespaces, or write to it.`,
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
  // Nothing tells a sign-in that never was from one Claude has since refused, so the line is true of both.
  if (!h.signedIn)
    return {
      head: `Waiting for you to sign in to Claude in ${n}`,
      line: `Claude needs you to sign in, in ${n}'s terminal. Type githost-runner there if the sign-in isn't open. It starts by itself then.`,
    };
  if (h.settingUp === true)
    return {
      head: `Waiting for ${n} to finish setting up`,
      line: `Waiting for ${n} to finish setting up. It starts by itself then.`,
    };
  if (h.full)
    return {
      head: `Waiting for room in ${n}`,
      line: `Waiting for room in ${n}. It starts by itself when another agent there finishes or has rested for a while.`,
    };
  return { head: `Starting in ${n}`, line: `Starting in ${n}.` };
}

/**
 * Whether what holds a start is nobody's to do anything about: room, which comes as another agent finishes, or a
 * codespace's setup, which ends by itself, or its person's access to its repository, which is its owners' to give. No
 * list says "waiting for you" of one.
 */
export const asksNobody = (reason: string | null): boolean =>
  saysToAll(reason) || reason === "access-ended";

/** Whether anybody who hears that a start is held is told this reason too: it says nothing of its person. */
export const saysToAll = (reason: string | null): boolean =>
  reason === "full" || reason === "setup";

/** What of a codespace's own page a held start is moved from: its terminal, or, while it's shut, what the page itself says. */
export const heldView = (reason: string | null): string =>
  isCodespaceShut(reason) ? "" : "?view=terminal";

/**
 * A start held on the agent's person: their codespace not ready for it, or their computer off or unable to start it. To that person
 * `name` is the machine's, with what to do; to anyone else it's null, and only that it waits on them is said, since
 * the machine and why are theirs. Their organization's computer is named to them all and is nobody's in particular
 * (`mine` false; githost#763). One that's full, or still being set up, asks nothing of anybody, so everyone is told that's what it waits for.
 */
export function heldOnWords(h: {
  readonly on: "codespace" | "computer";
  readonly reason:
    | "runner"
    | "sign-in"
    | "limit"
    | "setup"
    | "offline"
    | "stopped"
    | "full"
    | CodespaceShut
    | CannotStart;
  readonly name: string | null;
  readonly person: string | null;
  readonly mine: boolean;
  /** Its session is asleep, so a wake is what's held, and no start. */
  readonly asleep: boolean;
  /** Its person asked for it, so it waits however long that takes. */
  readonly lasts?: boolean | undefined;
}): HeldWords {
  const unnamed = h.name === null || (!h.mine && h.on === "codespace");
  if (unnamed && h.reason === "full")
    return {
      head: "Waiting for room",
      line: "Waiting for room where it runs. It starts by itself when another agent there finishes or has rested for a while.",
    };
  if (unnamed && h.reason === "setup")
    return {
      head: "Waiting for its codespace to finish setting up",
      line: "Waiting for its codespace to finish setting up. It starts by itself then.",
    };
  if (h.name === null || unnamed)
    return {
      head: "Waiting",
      line: `Waiting for ${h.person ?? "its person"} before it can start. It starts by itself then.`,
    };
  return h.on === "computer"
    ? heldWords({
        on: "computer",
        name: h.name,
        waits:
          h.reason === "full" ? "full" : (cannotStartOf(h.reason) ?? "offline"),
        mine: h.mine,
        asleep: h.asleep,
        lasts: h.lasts,
      })
    : heldWords({
        on: "codespace",
        name: h.name,
        waking: false,
        standingBy: h.reason !== "runner",
        signedIn: h.reason !== "sign-in",
        settingUp: h.reason === "setup",
        full: h.reason === "full",
        stopped: h.reason === "stopped",
        limited: h.reason === "limit",
        shut: isCodespaceShut(h.reason) ? h.reason : undefined,
      });
}

/**
 * An agent that left a codespace its person stopped, to start somewhere else: what stays behind. `name` is null to
 * anyone but that person.
 */
export const leftFilesWords = (name: string | null): string =>
  `It begins a new conversation there. Work it hadn't pushed is still in ${name ?? "the codespace it left"}.`;

/** The choice of any of a person's own codespaces, as a form and a chat name it (githost/program#474). */
export const IN_CODESPACES_LABEL = "In your codespaces";

/** A codespace, by its address and by what its person calls it. */
export interface CodespaceNamed {
  readonly name: string;
  readonly displayName: string;
}

/**
 * How a start in a person's own codespaces stands now (auth's in-codespaces.ts): it goes to `at` (`wakes`: asleep, so
 * it's woken first), waits there, or can't go to any.
 */
export type InCodespaces = (
  | {
      readonly state: "ready";
      readonly wakes: boolean;
      readonly at: CodespaceNamed;
    }
  | {
      readonly state: "full" | "sign-in" | "not-standing-by";
      readonly at: CodespaceNamed;
    }
  | { readonly state: "none" }
) & {
  /** It goes back to `at`, where its last conversation is. */
  readonly back: boolean;
  /** Its last conversation is in this one, where its person has stopped agents, so a start of theirs leaves it. */
  readonly left: CodespaceNamed | null;
};

/** What a start there does now. One with room isn't named, unless it goes back there: another start may take its place first. */
export function inCodespacesWords(now: InCodespaces): string {
  if (now.state === "none") return noCodespaceWords(null);
  const n = now.at.displayName;
  // The form links the one to let them work in, beside this.
  if (now.state === "not-standing-by")
    return "Agents can't work in any of them now.";
  const waking =
    now.state === "ready" && now.wakes ? ", and wakes it first" : "";
  if (now.back) {
    const back = `It goes back to ${n}, where its last conversation is`;
    if (now.state === "full") return `${back}, and waits for room there.`;
    if (now.state === "sign-in")
      return `${back}, and waits for you to sign in to Claude from its terminal.`;
    return `${back}${waking}.`;
  }
  const left =
    now.left === null
      ? ""
      : `Its last conversation is in ${now.left.displayName}, where you've stopped agents. It'll start a new one in another codespace. `;
  if (now.state === "full")
    return `${left}All of them are full now, so a start waits for room in ${n}.`;
  if (now.state === "sign-in")
    return `${left}Nobody is signed in to Claude there, so a start waits for you to sign in from ${n}'s terminal.`;
  return `${left}A start goes to one with room${waking}.`;
}

/** Why a start can't go to any of them (auth's `no-codespace`): `name` is one agents could work in; null: there are none. */
export const noCodespaceWords = (name: string | null): string =>
  name === null
    ? "You have no codespaces it could start in. Make one first."
    : `Agents can't work in any of them now: press Let agents work here on ${name}'s page first.`;
