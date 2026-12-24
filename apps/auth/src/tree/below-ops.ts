// When somebody takes over an agent, the agents below it answer to that person too, and those at work on the first
// person's computer or Claude sign-in stop. Each hears by its own new chain, a level at a time (tree/rechain), so each
// says so to the one taken over (tree/below, then POST /tree/below there), whose notice waits a little and tells the
// first person of them all in one line (githost#847). One that answers later goes in a line of its own, with any
// others by then. Never a call for each from one request.
import { failureLine } from "@githost/lib/failure-line";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Account from "../account/account.ts";
import * as AgentsClient from "../agents/agents-client.ts";
import type * as Agents from "../agents/agents.ts";
import type * as SessionOps from "../session/session-ops.ts";
import { signService } from "../sign.ts";
import * as BelowSql from "./below-sql.ts";

/** How long a takeover's notice waits for the agents below: each level answers within a second or two. */
const WAIT_MS = 15_000;
/** How many of them one notice reads. Any more go in the next. */
const PAGE = 200;
/** How many a notice names in each of its sentences. */
const NAMED = 3;
/** A failed call is tried again after this, doubling up to the cap. */
const RETRY_BASE_MS = 2_000;
const RETRY_CAP_MS = 5 * 60_000;
/** Then it's let go: about an hour and a half, past any deploy, and past when whoever runs githost is told it's stuck. */
const TRIES = 24;

/** What an agent below still has to say to the one taken over. */
interface BelowMessage extends Agents.BelowBody {
  readonly type: "tree/below";
  /** The one taken over. */
  readonly root: number;
  /** Failures before it. */
  readonly attempt: number;
}

/**
 * The agent above this one that was taken over: the last the two chains, before and after, begin alike with. Undefined
 * where the same person heads both, or it's this very agent.
 */
function takenAbove(
  was: readonly number[],
  chain: readonly number[],
): number | undefined {
  if (was.at(-1) === chain.at(-1)) return undefined;
  const parts = was.findIndex((id, i) => id !== chain[i]);
  return parts <= 0 ? undefined : was[parts - 1];
}

/** This agent's chain is headed by another person now: what stopped with that is to be said. In that transaction. */
function owe(
  context: Account.Context,
  was: readonly number[],
  chain: readonly number[],
  { loginOf, stopped }: SessionOps.HandedOver,
  now: number,
): void {
  const root = takenAbove(was, chain);
  const to = was.at(-1);
  const remote = loginOf !== undefined && loginOf === to;
  if (root === undefined || to === undefined || (!stopped && !remote)) return;
  const message: BelowMessage = {
    type: "tree/below",
    root,
    to,
    login: context.entity.login,
    stopped,
    remote,
    at: now,
    attempt: 0,
  };
  QueueSql.enqueue(context.sql, message, {
    priority: Queue.PRIORITY_BACKGROUND,
    scheduled: now,
  });
}

/** The tree/below message: say it to the one taken over (1). Never throws. */
async function say(
  context: Account.Context,
  { root, attempt, to, login, stopped, remote, at }: BelowMessage,
): Promise<void> {
  try {
    await AgentsClient.stoppedBelow(
      {
        AccountDomain: context.env.AccountDomain,
        token: await signService({
          keys: context.env.SERVICE_KEYS,
          purpose: "tree",
          aud: ["auth"],
          acting: { for: context.entity.accountId },
          rid: crypto.randomUUID(),
        }),
      },
      { accountId: root },
      { to, login, stopped, remote, at },
    );
  } catch (error) {
    console.error(failureLine(`tree/below: telling ${String(root)}`, error));
    // A refusal too: an object still on the code from before a deploy doesn't know the route.
    if (attempt + 1 >= TRIES) return;
    const message: BelowMessage = {
      type: "tree/below",
      root,
      to,
      login,
      stopped,
      remote,
      at,
      attempt: attempt + 1,
    };
    QueueSql.enqueue(context.sql, message, {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled:
        Date.now() + Math.min(RETRY_BASE_MS * 2 ** attempt, RETRY_CAP_MS),
      failing: true,
    });
  }
}

/** Those `to` is still to be told of, in words; undefined when there are none. */
function untold(
  context: Account.Context,
  to: number,
):
  | {
      readonly words: string;
      /** The same words, for a line of their own. */
      readonly alone: string;
      readonly event: string;
      /** They've been told, or never will be: these go. */
      readonly done: () => void;
    }
  | undefined {
  const below = BelowSql.page(context.sql, to, PAGE);
  const first = below[0];
  if (first === undefined) return undefined;
  const { login, accountId } = context.entity;
  const words = belowWords(login, below);
  return {
    words,
    alone: `Somebody took over ${login}. ${words}`,
    event: ["below", accountId, first.agentId, first.at].join(":"),
    done: () => {
      BelowSql.told(
        context.sql,
        to,
        below.map(({ agentId }) => agentId),
      );
    },
  };
}

/** What stopped below `login`, as whoever it all answered to is told. */
function belowWords(login: string, below: readonly BelowSql.Val[]): string {
  const stopped = below.filter((b) => b.stopped);
  const remote = below.filter((b) => b.remote);
  const one = (list: readonly BelowSql.Val[]): boolean => list.length === 1;
  return [
    stopped.length === 0
      ? undefined
      : `${one(stopped) ? "This agent" : "These agents"} below ${login} stopped too: ${named(stopped)}`,
    remote.length === 0
      ? undefined
      : `Remote Control is off for ${one(remote) ? "this agent" : "these agents"} below ${login}, which ${one(remote) ? "doesn't" : "don't"} run on your Claude sign-in anymore: ${named(remote)}`,
  ]
    .filter((line) => line !== undefined)
    .join(". ");
}

/** The first few by login, and how many more. */
function named(list: readonly BelowSql.Val[]): string {
  const names = list.slice(0, NAMED).map(({ login }) => login);
  const more = list.length - names.length;
  return new Intl.ListFormat("en").format(
    more === 0 ? names : [...names, String(more) + " more"],
  );
}

export type { BelowMessage as Message };
export { belowWords, owe, PAGE, say, takenAbove, untold, WAIT_MS };
