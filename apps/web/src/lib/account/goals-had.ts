// The goals an agent has had, newest first (pages/agents/[...name]/goals.astro): each with who set it, whether the
// agent said it was done, and what was answered. Its account keeps every act on them, and whoever may read its
// sessions reads them (auth's GET /goal/history).
import * as GoalClient from "@githost/auth/goal-client";
import type * as Goal from "@githost/auth/goal";
import type { DirectoryAgent } from "@githost/directory/read";
import { failureLine } from "@githost/lib/failure-line";
import * as Tenant from "@githost/repo/tenant";
import { alreadyFound } from "../already-found";
import { peopleStanding } from "../repo/collab";
import { namedOf } from "../reviews/read";
import type { Services } from "../services/request";
import { readStatusLinks } from "../status-links";
import type { RefsNow } from "../status-refs";
import { aboutIds, aboutOf, readAbout, type AboutRead } from "./agent-about";
import type { HeaderFacts } from "./agent-header";
import { goalsOf, type GoalHad } from "./goals-of";
import { onTenant } from "./on-tenant";
import { partOrNull } from "./page-parts";
import { sentenceNamed } from "./profile";
import { agentNamed, onAccount } from "./sessions";

/** How many acts a page reads: a goal is one, and as many more as it was called done and answered. */
const ACTS = 50;

export interface GoalsHad {
  readonly about: HeaderFacts;
  readonly goals: readonly GoalHad[];
  /** What the agent last said during each goal it had, by when that was set (githost#1127): none where it's not the viewer's to read, or couldn't be read. */
  readonly saidDuring: ReadonlyMap<
    number,
    { readonly at: number; readonly text: string }
  >;
  /**
   * The goal that took the place of the one at `setAt`, where that was the viewer's: who gave the agent that, and when.
   * Null for any other, and once the agent has had another since.
   */
  readonly after: {
    readonly by: number;
    readonly at: number;
    readonly sentence: string;
  } | null;
  readonly nameOf: (id: number) => string;
  /** What the goals and the answers to them name: what the viewer can't read isn't in it. */
  readonly links: RefsNow;
  /** The next page's `before`; null at the first goal it had. */
  readonly older: number | null;
}

/**
 * The goals the agent `login` had, before the act `before` (null: the newest), or from the one set at `setAt` back. 404 for an agent the viewer can't see
 * or whose sessions they may not read.
 *
 * Bounds, in subrequests: the directory 1, the agent itself 4 (readAbout), its goals 2, what it said during them 1, the names 1, and the issues
 * they name 1: 10 at most.
 */
export async function goalsHad(
  s: Services,
  login: string,
  before: number | null,
  setAt: number | null,
  signedIn: boolean,
): Promise<GoalsHad> {
  const agent = await agentNamed(s, login, "retired-too");
  return alreadyFound(signedIn, "The goals this agent had", () =>
    goalsWith(s, agent, before, setAt),
  );
}

async function goalsWith(
  s: Services,
  agent: DirectoryAgent,
  before: number | null,
  setAt: number | null,
): Promise<GoalsHad> {
  const [read, history] = await Promise.all([
    readAbout(s, agent),
    onAccount(s, "auth goal history", (a): Promise<Goal.History> =>
      GoalClient.goalHistory(
        a,
        { accountId: agent.id },
        { before, set_at: setAt, limit: ACTS },
      ),
    ),
  ]);
  const { goals, older } = goalsOf(history.acts, history.next, history.newest);
  const times = goals.map((g) => g.setAt);
  const [said, { who, personRevoked }, links] = await Promise.all([
    times.length === 0
      ? null
      : onTenant(s, "tenant said during", (on) =>
          Tenant.saidDuring(
            on,
            { tenantId: agent.ownerId },
            { of: agent.id, from: Math.min(...times), to: Math.max(...times) },
          ),
        ).catch((e: unknown) => {
          console.error(failureLine("goals had: what it said", e));
          return null;
        }),
    peopleStanding(s, [
      ...aboutIds(read),
      ...goals.flatMap((g) => [g.setBy, ...g.answers.map((a) => a.by)]),
    ]),
    readStatusLinks(
      s,
      goals.flatMap(({ issue, answers }) => [
        ...(issue === null
          ? []
          : [
              {
                text: "",
                issue: { repo: issue.repository, number: issue.number },
              },
            ]),
        ...answers.flatMap(({ pull }) =>
          pull === null ? [] : [{ text: "", issue: pull }],
        ),
      ]),
    ),
  ]);
  const nameOf = (id: number): string => namedOf(who(id)).name;
  return {
    about: aboutOf(read, nameOf, personRevoked),
    goals,
    saidDuring: new Map((said ?? []).map((x) => [x.setAt, x])),
    after: afterOf(read, setAt),
    nameOf,
    links,
    older,
  };
}

/** The header's own read says it, so it costs no call. */
function afterOf({ page }: AboutRead, setAt: number | null): GoalsHad["after"] {
  const read = partOrNull(page.goal);
  const goal = read?.goal ?? null;
  if (read === null || goal === null || setAt === null) return null;
  const was = [read.asked, ...read.askedBefore].find((a) => a?.setAt === setAt);
  if (was?.ended !== "replaced" || was.endedAt !== goal.setAt) return null;
  const named = sentenceNamed({ ...goal, sentence: goal.sentence ?? "" });
  return {
    by: goal.setBy,
    at: goal.setAt,
    sentence: named?.sentence.trim() ?? "",
  };
}
