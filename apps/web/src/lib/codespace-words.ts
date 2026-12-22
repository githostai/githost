// How a codespace of a person's own stands, on every page that shows one: the list, a repository's Code
// button, the page of terminals and the space itself. A codespace is a computer of theirs that can have no
// agents, one or several, and stands by for them once its person has run githost-runner there. The words and
// colors are StateLabel's (components/states.ts, kind "codespace"). Nothing here touches the server, so an
// island can use it too.
import type { MachineState } from "@githost/lib/machine-state";

/** What a codespace's standing depends on. */
export interface CodespaceFacts {
  readonly state: MachineState;
  /** Whether Claude Code there says it's signed in; null while it hasn't said. */
  readonly signedIn: boolean | null;
  /** Whether its person last chose to let agents work there; sleep leaves it alone. */
  readonly standingBy: boolean;
  /** How many agents are there now, asleep or at work. */
  readonly agents: number;
  /** How many of them run, start or wake there now; null while its runner hasn't said. */
  readonly working: number | null;
  /** Those its person's Stop cut off there, waiting for them; null: nobody. */
  readonly held: { readonly count: number } | null;
  /** Since when its person's access to its repository has been over; null while it lasts. */
  readonly accessEndedAt: number | null;
  /** Not null while it's stopped until its person starts it: the token that made it was revoked. */
  readonly locked: object | null;
}

export type CodespaceStanding =
  | "queued"
  | "starting"
  | "sign_in"
  | "standing_by"
  | "working"
  | "awake"
  | "stopping"
  | "asleep"
  | "failed"
  | "access_ended"
  | "locked";

/**
 * It answers "can an agent start here?" first: one that stands by says so asleep too, since a start wakes it.
 * But not one its person stopped with agents held there: it waits for them, so it reads asleep, never ready.
 * A sign-in is asked for only where agents were let in; its person may never want Claude there. Once its
 * person's access to its repository ends, nothing about the machine matters: it won't open or wake for them. Nor
 * while it's locked, but as they start it.
 */
export function codespaceStanding(c: CodespaceFacts): CodespaceStanding {
  if (c.accessEndedAt !== null) return "access_ended";
  if (c.locked !== null) return "locked";
  switch (c.state) {
    case "Queued":
      return "queued";
    case "Starting":
      return "starting";
    case "ShuttingDown":
      return "stopping";
    case "Shutdown":
      if (!c.standingBy || (c.held?.count ?? 0) > 0) return "asleep";
      return c.signedIn === false ? "sign_in" : "standing_by";
    case "Failed":
      return "failed";
    case "Available":
      if (!c.standingBy) return "awake";
      if (c.signedIn === false) return "sign_in";
      if (c.working !== null) return c.working > 0 ? "working" : "standing_by";
      // Its runner hasn't said. Any there who aren't waiting for their person may be at work, so it isn't said to be
      // only standing by.
      return c.agents > (c.held?.count ?? 0) ? "awake" : "standing_by";
  }
}

/**
 * The same ones while a limit for the month keeps their person's machines from starting: one asleep is only asleep,
 * since neither a sign-in nor an agent can wake it. At a limit on cost what's up sleeps within minutes too
 * (limit-words.ts), so it's only awake, with nothing to sign in for. The page says the limit, once.
 */
export const whileLimited = <
  C extends Pick<CodespaceFacts, "state"> & {
    readonly standing: CodespaceStanding;
  },
>(
  of: readonly C[],
  limit: "minutes" | "cost",
): C[] =>
  of.map((c) => {
    if (c.state === "Shutdown")
      return c.standing === "sign_in" || c.standing === "standing_by"
        ? { ...c, standing: "asleep" }
        : c;
    return limit === "cost" && c.standing === "sign_in"
      ? { ...c, standing: "awake" }
      : c;
  });

/**
 * What may still be offered of one under that limit: nothing that starts a machine, and agents only where it stays up
 * for them. Letting them into one asleep starts nothing, and holds for when it can; letting those its person stopped
 * there go on starts it (LetGo).
 */
export const offeredAt = (
  limit: "minutes" | "cost" | undefined,
  state: MachineState,
): {
  readonly start: boolean;
  readonly agents: boolean;
  readonly letGo: boolean;
} => ({
  start: limit === undefined,
  agents: limit !== "cost" || state === "Shutdown",
  letGo: limit === undefined || (limit === "minutes" && state === "Available"),
});

/**
 * The machine's reason as a sentence on a page: some come from the engine as a log line would say them
 * ("this githost runs no containers"), so the first letter is raised and a period ends it.
 */
export function whyAsSentence(why: string): string {
  const t = why.trim();
  if (t === "") return t;
  const raised = t.charAt(0).toUpperCase() + t.slice(1);
  return /[.!?]$/.test(raised) ? raised : raised + ".";
}

/**
 * Whether one can change with nobody pressing anything: it's up, or it's asleep with agents, whom a message wakes.
 * One that's locked or that its person can't open any more waits for them.
 */
export const changesItself = (c: {
  readonly state: MachineState;
  readonly agents: number;
  readonly accessEnded: number | null;
  readonly locked: unknown;
}): boolean =>
  c.state === "Available" ||
  (c.agents > 0 && c.accessEnded === null && c.locked === null);
