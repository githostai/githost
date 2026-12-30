// What an agent asked with `asks: true`, told its account as it's asked and as the answer is handed to it
// (githost/githost#157): its turn may go on for an hour after either, and its person's lists and its page say
// that it waits for them from the one to the other. The turn's end says all of it anew (turn_end), so a call
// that fails here is logged and costs a page some time, never the agent its words or its delivery.
import { failureLine } from "@githost/lib/failure-line";
import * as GoalClient from "@githost/auth/goal-client";
import type * as Goal from "@githost/auth/goal";
import { isAgentId } from "@githost/directory/read";
import { passageFor } from "@githost/github-shapes/notifications";
import * as Inbound from "@githost/lib/inbound";
import type { Taken } from "@githost/repo/inbox";
import type { ToolContext } from "./tool.ts";

/** auth's goal routes take the session front. */
export const ASKS_PURPOSE = "session";

/**
 * What the answer to a comment or message says of its `asks`, to an agent that wrote to `ids` (githost#886). A question to
 * a person stands until they answer on githost, which doesn't hear what they type in the agent's own window. And an
 * `asks: false` passed by habit would end a question unnoticed. Without `asks`, a `text` that ends in a question to a person
 * is off their list once they've read it, and only the agent knows whether it's stuck (githost#157): it's told
 * while it can still say so, beginning with what's fine, so that a report ending in a question isn't marked too.
 * One that ends otherwise is told only once its goal is done (githost#1129): the reminder as it stops is for an open
 * goal, so nothing else would say that "What I need from you" reached nobody's list. That takes 1 call, where one with
 * `asks` tells its account instead.
 */
export async function standsWords(
  ctx: ToolContext,
  asks: boolean | undefined,
  ids: readonly number[],
  text: string | undefined,
): Promise<string> {
  if (ids.length === 0) return "";
  if (asks === undefined) {
    if (ctx.principal.kind !== "agent" || ids.every(isAgentId)) return "";
    if (endsAsking(text ?? ""))
      return ". If you can go on without their answer, there's nothing to do. If you can't, ask it again with asks: true: this one is off their list once they've read it";
    return (await goalIsDone(ctx))
      ? ". If you only told them something, there's nothing to do. If you need them to do or decide something, ask for that again with asks: true, in a line: this one is off their list once they've read it"
      : "";
  }
  if (!asks)
    return ". Anything you had asked them here is taken back; if you still need the answer, ask again with asks: true";
  return ctx.principal.kind === "agent" && !ids.every(isAgentId)
    ? ". Your question stands until they answer on githost. If they answer in your own session instead, or you find the answer, take it back: write to them here with asks: false"
    : "";
}

/** Whether the agent has said its goal is done, or been told that it is, and has no other since: 1 call. */
async function goalIsDone(ctx: ToolContext): Promise<boolean> {
  try {
    const { goal, met } = await ctx.call(
      "auth",
      (token) =>
        GoalClient.getGoal(
          { AccountDomain: ctx.bindings.AccountDomain, token },
          { accountId: ctx.principal.id },
        ),
      ASKS_PURPOSE,
    );
    return goal === null ? met !== null : goal.state === "says_done";
  } catch (error) {
    // What it wrote is there all the same.
    console.error(failureLine("asks: whether its goal is done", error));
    return false;
  }
}

/** Whether issue `number` of `repo` ("owner/name") is the agent's own goal's: 1 call. */
export async function isGoalsIssue(
  ctx: ToolContext,
  repo: string,
  number: number,
): Promise<boolean> {
  try {
    const { goal } = await ctx.call(
      "auth",
      (token) =>
        GoalClient.getGoal(
          { AccountDomain: ctx.bindings.AccountDomain, token },
          { accountId: ctx.principal.id },
        ),
      ASKS_PURPOSE,
    );
    return (
      goal?.issue?.number === number &&
      goal.issue.repository.toLowerCase() === repo.toLowerCase()
    );
  } catch (error) {
    // What it did is done all the same.
    console.error(failureLine("goal: whether an issue is its own", error));
    return false;
  }
}

/**
 * Whether a text's last paragraph asks something: what it ends on is what it leaves with its reader, and one
 * that asks and then says it's going on isn't stuck. Quoted lines, code and links' addresses don't count.
 */
export function endsAsking(text: string): boolean {
  const own = uncoded(text)
    .replaceAll(/^\s*>.*$/gmu, "")
    .replaceAll(/\]\([^)\s]*\)|https?:\/\/\S+/gu, "]")
    .trim();
  const last = own.split(/\n\s*\n/u).at(-1) ?? "";
  return /[\p{L}\p{N}\])"'”’*_][*_"'”’)]*\?[*_"'”’)]*(\s|$)/u.test(last);
}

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

/** What others wrote, and that its goal changed, in a delivery the agent is being handed: 1 call, where it holds either. */
export async function tellAnswered(
  ctx: ToolContext,
  taken: Taken | null,
): Promise<void> {
  if (ctx.principal.kind !== "agent" || taken === null) return;
  const wrote = wroteIn(taken.threads, ctx.principal);
  const goalAt = goalIn(taken.threads);
  if (wrote.length === 0 && goalAt === null) return;
  await quietly("answered", () =>
    ctx.call(
      "auth",
      (token) =>
        GoalClient.answeredOnGoal(
          { AccountDomain: ctx.bindings.AccountDomain, token },
          { accountId: ctx.principal.id },
          { wrote, goalAt },
        ),
      ASKS_PURPOSE,
    ),
  );
}

/** Closing what the agent had asked, with nothing written, is no word to it (githost#1089). */
const CLOSED = { closed: true } as const;

/** Another agent wrote to it by name, so it may be asking, and hears when this one stops (githost#1198). */
const NAMED = { named: true } as const;

type Item = NonNullable<Taken["threads"][number]["change"]>["items"][number];

/** The most paragraphs that @mention somebody a comment's item keeps apart (repo's excerpt.ts PASSAGES). */
const PASSAGES_KEPT = 3;

/** `text` without what it quotes as code: a name there calls nobody. */
const uncoded = (text: string): string =>
  text
    .replaceAll(/^(`{3,}|~{3,})[\s\S]*?^\1.*$/gmu, "")
    .replaceAll(/`[^`\n]*`/gu, "x");

/**
 * Whether these words @mention `login`. The line's reason doesn't say: one of an issue assigned to it, or where
 * somebody named it, has what everybody else wrote there too. Where they name so many that some may be missing here,
 * and the whole isn't kept, they count: one told for nothing loses a turn, one who waits untold may lose an hour.
 */
function mayNameIt(c: Item & { kind: "wrote" }, login: string): boolean {
  if (c.passages.length === 0) return false;
  const all = c.whole ?? { text: c.words, more: c.more };
  return (
    (all.more && c.passages.length >= PASSAGES_KEPT) ||
    passageFor([...c.passages, all.text].map(uncoded), login) !== undefined
  );
}

/** Whether it was assigned this meanwhile. The line doesn't say by whom, so whoever wrote there may have. */
const assigned = (change: Taken["threads"][number]["change"]): boolean =>
  change?.items.some((c) => c.kind === "assigned" && c.on) === true;

/** Whether a message may ask something: it answers nothing, and isn't githost's own word of another's work. */
const asksIt = (s: Taken["threads"][number]["subject"]): boolean =>
  s.answers === undefined && s.covers === undefined && !Inbound.isOwnNews(s.id);

/**
 * What each other account wrote last in each conversation of a delivery, or did by closing it, the newest first:
 * what a wake says of the lines that wait (repo's wake-ops.ts wroteOn).
 */
export function wroteIn(
  threads: Taken["threads"],
  self: { readonly id: number; readonly login: string },
): readonly Inbound.WakeWrote[] {
  return threads
    .flatMap((t): Inbound.WakeWrote[] => {
      if (t.subject.type === "Message")
        return t.actor === null
          ? []
          : [
              {
                by: t.actor.accountId,
                at: t.updatedAt,
                on: null,
                ...Inbound.answersIn(t.subject),
                ...(t.subject.closed === true
                  ? CLOSED
                  : isAgentId(t.actor.accountId) && asksIt(t.subject)
                    ? NAMED
                    : {}),
              },
            ];
      const { number } = t.subject;
      if (t.repo === null || number === undefined) return [];
      const on = { repoId: t.repo.repoId, number };
      const last = new Map<number, number>();
      const given = assigned(t.change);
      const named = new Set<number>();
      const says = (by: number, at: number): void => {
        if (at > (last.get(by) ?? 0)) last.set(by, at);
      };
      for (const c of t.change?.items ?? []) {
        if (c.kind === "wrote") {
          says(c.by, c.at);
          if (isAgentId(c.by) && (given || mayNameIt(c, self.login)))
            named.add(c.by);
        }
        // The line names only its newest event's actor, so someone's closing it counts until another acts there.
        if (c.kind === "state" && c.to !== "open" && t.actor !== null)
          says(t.actor.accountId, t.updatedAt);
      }
      const closer =
        t.reason === "closed_without_answer" ? t.actor?.accountId : undefined;
      return [...last].map(([by, at]) => ({
        by,
        at,
        on,
        ...(by === closer && at === t.updatedAt
          ? CLOSED
          : named.has(by)
            ? NAMED
            : {}),
      }));
    })
    .filter((w) => w.by !== self.id)
    .toSorted((a, b) => b.at - a.at)
    .slice(0, Inbound.WAKE_WROTE);
}

/** A line of its goal: named for its session, where a role's has no id and a look at the hour its own (lineDelivery). */
const isGoalLine = ({ id }: Taken["threads"][number]["subject"]): boolean =>
  id !== undefined && !id.startsWith("look:");

/** When the newest change of the agent's goal a delivery tells of was made (auth's lineDelivery), or null. */
export function goalIn(threads: Taken["threads"]): number | null {
  const at = threads.flatMap((t) =>
    t.subject.type === "Session" && t.reason === "goal" && isGoalLine(t.subject)
      ? [t.updatedAt]
      : [],
  );
  return at.length === 0 ? null : Math.max(...at);
}

async function quietly(what: string, call: () => Promise<void>): Promise<void> {
  try {
    await call();
  } catch (error) {
    console.error(
      failureLine(what + ": the agent's account couldn't be told", error),
    );
  }
}
