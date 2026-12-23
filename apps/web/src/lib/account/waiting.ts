// The agents that start by themselves once there's a way to run them (githost#870), named where that way is set up: the
// key's form, a computer being added and a new codespace. Somebody wrote to each, or assigned it, days ago perhaps, and
// what they set up now may be for something else.
//
// Calls: 1 (auth's list at the owner), and 1 more for their budgets where any waits.
import * as AgentsClient from "@githost/auth/agents-client";
import type * as Budget from "@githost/auth/budget";
import type * as WaitingStart from "@githost/auth/waiting-start";
import * as WaitingClient from "@githost/auth/waiting-start-client";
import { HttpError } from "@githost/lib/http-error";
import { agentPath } from "../format.ts";
import { usdExact } from "../money.ts";
import type { Services } from "../services/request";

/** As many of the owner's agents as one call lists, for the budgets of those named. */
const BUDGETS_READ = 100;

export interface WillStart {
  readonly login: string;
  /** What it starts on, and who asked. */
  readonly on: string;
  /** The issue, or what was written to it, on its page. */
  readonly href: string;
  readonly message: boolean;
  readonly at: number;
  /** What may be spent; undefined where that wasn't read. */
  readonly spend: string | undefined;
  /** Nothing limits it, so its reader is offered a budget to give it. */
  readonly unlimited: boolean;
}

export interface Waiting {
  readonly total: number;
  readonly starts: readonly WillStart[];
}

/** What it starts on: "your message", "mona's message", "harbor/host#12, which you assigned". */
export function onWords(
  w: Pick<WaitingStart.Val, "by" | "on">,
  viewer: string,
): string {
  const mine = w.by.login.toLowerCase() === viewer.toLowerCase();
  if (w.on === null) return mine ? "your message" : `${w.by.login}'s message`;
  return `${w.on.repo}#${String(w.on.number)}, which ${mine ? "you" : w.by.login} assigned`;
}

/** What's left of a budget of its own, in micro-dollars; null with none. */
const leftOf = (b: Budget.State | null): number | null =>
  b === null || b.budget === null ? null : b.budget - b.spent - b.allotted;

/** What it may spend: what's left of its own budget in micro-dollars, or, with none, whether a person made it. */
export const spendWords = (
  login: string,
  left: number | null,
  byPerson: boolean,
): string =>
  left !== null
    ? `It can spend ${usdExact(Math.max(0, left) / 1e6)}.`
    : byPerson
      ? `Nothing limits what ${shortName(login)} can spend.`
      : "It has no budget of its own, so it spends from the agents above it.";

const shortName = (login: string): string => login.split("/")[1] ?? login;

/** Those that wait at `ownerId`, the longest waiting first; null where the viewer may not read them. */
export async function waitingAt(
  s: Services,
  ownerId: number,
  viewer: string,
): Promise<Waiting | null> {
  const access = async (on: string | null) => ({
    AccountDomain: (await s.env()).AccountDomain,
    token: on ?? undefined,
  });
  const refusedIsNull = (e: unknown): null => {
    if (e instanceof HttpError && (e.status === 403 || e.status === 404))
      return null;
    throw e;
  };
  const list = await s
    .withSeal(async (on) => {
      s.budget.spend("auth waiting starts");
      return WaitingClient.list(await access(on), { accountId: ownerId });
    })
    .catch(refusedIsNull);
  if (list === null) return null;
  if (list.total === 0) return { total: 0, starts: [] };
  const agents = await s
    .withSeal(async (on) => {
      s.budget.spend("auth agents");
      return AgentsClient.listAgents(
        await access(on),
        { accountId: ownerId },
        { after: null, limit: BUDGETS_READ, creator: null },
      );
    })
    .catch(refusedIsNull);
  const listed = new Map(agents?.agents.map((a) => [a.key.accountId, a]));
  return {
    total: list.total,
    starts: list.starts.map((w) => {
      const a = listed.get(w.agentId);
      return {
        login: w.login,
        on: onWords(w, viewer),
        href:
          w.on === null
            ? agentPath(w.login)
            : `/${w.on.repo}/${w.on.pull ? "pull" : "issues"}/${String(w.on.number)}`,
        message: w.on === null,
        at: w.at,
        spend:
          a === undefined || a.spendWithheld
            ? undefined
            : spendWords(w.login, leftOf(a.budget), a.depth === 0),
        unlimited:
          a !== undefined &&
          !a.spendWithheld &&
          a.depth === 0 &&
          leftOf(a.budget) === null,
      };
    }),
  };
}
