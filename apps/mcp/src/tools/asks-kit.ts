// What an agent asked with `asks: true`, told its account as it's asked and as the answer is handed to it
// (githost/githost#157): its turn may go on for an hour after either, and its person's lists and its page say
// that it waits for them from the one to the other. The turn's end says all of it anew (turn_end), so a call
// that fails here is logged and costs a page some time, never the agent its words or its delivery.
import * as GoalClient from "@githost/auth/goal-client";
import type * as Goal from "@githost/auth/goal";
import * as Inbound from "@githost/lib/inbound";
import { errorText } from "@githost/lib/http-error";
import type { Taken } from "@githost/repo/inbox";
import type { ToolContext } from "./tool.ts";

/** auth's goal routes take the session front. */
export const ASKS_PURPOSE = "session";

/** Said with every `asks: false` that names somebody: one passed by habit would end a question unnoticed (githost#886). */
export const TAKEN_BACK =
  ". Anything you had asked them here is taken back; if you still need the answer, ask again with asks: true";

/** Whom the agent just asked, or (`asks` false) whose answer it needs no more, `at` when it wrote that: 1 call, for an agent. */
export async function tellAsked(
  ctx: ToolContext,
  what: readonly Goal.Ask[],
  asks: boolean,
  at: number,
): Promise<void> {
  const others = what.filter((w) => w.account !== ctx.principal.id);
  if (ctx.principal.kind !== "agent" || others.length === 0) return;
  await quietly("asked", () =>
    ctx.call(
      "auth",
      (token) =>
        GoalClient.askedOnGoal(
          { AccountDomain: ctx.bindings.AccountDomain, token },
          { accountId: ctx.principal.id },
          { what: others.slice(0, MAX_ASKED), asks, at },
        ),
      ASKS_PURPOSE,
    ),
  );
}

/** The most named in one ask: auth keeps as many things waited on (its MAX_REST_ON). */
const MAX_ASKED = 16;

/** What others wrote in a delivery the agent is being handed: 1 call, where it holds any. */
export async function tellAnswered(
  ctx: ToolContext,
  taken: Taken | null,
): Promise<void> {
  if (ctx.principal.kind !== "agent" || taken === null) return;
  const wrote = wroteIn(taken.threads, ctx.principal.id);
  if (wrote.length === 0) return;
  await quietly("answered", () =>
    ctx.call(
      "auth",
      (token) =>
        GoalClient.answeredOnGoal(
          { AccountDomain: ctx.bindings.AccountDomain, token },
          { accountId: ctx.principal.id },
          { wrote },
        ),
      ASKS_PURPOSE,
    ),
  );
}

/**
 * What each other account wrote last in each conversation of a delivery, or did by closing it, the newest first:
 * what a wake says of the lines that wait (repo's wake-ops.ts wroteOn).
 */
export function wroteIn(
  threads: Taken["threads"],
  self: number,
): readonly Inbound.WakeWrote[] {
  return threads
    .flatMap((t): Inbound.WakeWrote[] => {
      if (t.subject.type === "Message")
        return t.actor === null
          ? []
          : [{ by: t.actor.accountId, at: t.updatedAt, on: null }];
      const { number } = t.subject;
      if (t.repo === null || number === undefined) return [];
      const on = { repoId: t.repo.repoId, number };
      const last = new Map<number, number>();
      const says = (by: number, at: number): void => {
        if (at > (last.get(by) ?? 0)) last.set(by, at);
      };
      for (const c of t.change?.items ?? []) {
        if (c.kind === "wrote") says(c.by, c.at);
        // The line names only its newest event's actor, so someone's closing it counts until another acts there.
        if (c.kind === "state" && c.to !== "open" && t.actor !== null)
          says(t.actor.accountId, t.updatedAt);
      }
      return [...last].map(([by, at]) => ({ by, at, on }));
    })
    .filter((w) => w.by !== self)
    .toSorted((a, b) => b.at - a.at)
    .slice(0, Inbound.WAKE_WROTE);
}

async function quietly(what: string, call: () => Promise<void>): Promise<void> {
  try {
    await call();
  } catch (error) {
    console.error(
      what + ": the agent's account couldn't be told: " + errorText(error),
    );
  }
}
