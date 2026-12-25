// Everything the viewer and one agent have written to each other (pages/agents/[...name]/messages.astro):
// its timeline narrowed to the two of them, a page at a time, newest page first and each oldest first,
// as a conversation is read. Its home decides who reads it (timeline-ops.ts readersOf).
import { HttpError } from "@githost/lib/http-error";
import * as Tenant from "@githost/repo/tenant";
import { isAgentId, type DirectoryAgent } from "@githost/directory/read";
import { alreadyFound } from "../already-found";
import { peopleStanding } from "../repo/collab";
import { namedOf } from "../reviews/read";
import type { Services } from "../services/request";
import { aboutIds, aboutOf, readAbout } from "./agent-about";
import type { HeaderFacts } from "./agent-header";
import { answersUnder, toAsk, type Asked, type Under } from "./answers";
import { partOrNull } from "./page-parts";
import { readAnswers } from "./read-answers";
import { agentNamed } from "./sessions";

/** How many messages a page holds. */
const PAGE = 50;

export interface Said {
  readonly id: string;
  readonly at: number;
  /** The viewer wrote it; otherwise the agent did. */
  readonly mine: boolean;
  readonly text: string;
  /** The program the viewer wrote through, as its token names it. */
  readonly via: string | null;
  /** When the agent heard one of the viewer's, and in which session; null: not yet. */
  readonly heard: {
    readonly at: number;
    readonly session: string | null;
  } | null;
}

export interface Exchange {
  readonly about: HeaderFacts;
  /** Since when its first start waits for somewhere to run; null for none waiting. */
  readonly waitsToStart: number | null;
  /** Whether what the viewer sent before was refused a start, and it hasn't started since. */
  readonly refused: boolean;
  /** Oldest first. */
  readonly said: readonly Said[];
  /** What the agent said back to those it read, by the message's id (answers.ts). */
  readonly under: ReadonlyMap<string, Under>;
  /** The page before this one, by its key; null at the conversation's start. */
  readonly older: string | null;
}

/**
 * What `viewer` and the agent `login` have said to each other, before the key `before` (null: the newest).
 * 404 for an agent the viewer can't see; someone who's never written to one that isn't theirs reads none.
 *
 * Bounds, in subrequests: the directory 1, the agent itself 4 (readAbout), the messages 1, or 2 for a key
 * its home refuses (then the newest), the names 1, and what it answered to the newest 1: 9 at most.
 */
export async function exchange(
  s: Services,
  login: string,
  viewer: number,
  before: string | null,
  signedIn: boolean,
): Promise<Exchange> {
  const agent = await agentNamed(s, login, "retired-too");
  // Found: a read that fails from here on is an error to try again, never "Not found".
  return alreadyFound(signedIn, "Your messages with this agent", () =>
    exchangeWith(s, agent, viewer, before),
  );
}

/** exchange, with the agent found. */
async function exchangeWith(
  s: Services,
  agent: DirectoryAgent,
  viewer: number,
  before: string | null,
): Promise<Exchange> {
  const env = await s.env();
  const ask = (at: string | null) =>
    s.withSeal(async (on) => {
      s.budget.spend("tenant agent conversation");
      return Tenant.agentTimeline(
        { TenantDomain: env.TenantDomain, token: on ?? undefined },
        { tenantId: agent.ownerId },
        {
          accountId: agent.id,
          with: viewer,
          kinds: ["message"],
          steering: false,
          before: at,
          limit: PAGE,
        },
      );
    });
  const [read, page] = await Promise.all([
    readAbout(s, agent),
    ask(before)
      .catch((e: unknown) => {
        if (before !== null && e instanceof HttpError && e.status === 400)
          return ask(null);
        throw e;
      })
      .catch((e: unknown) => {
        if (e instanceof HttpError && (e.status === 403 || e.status === 404))
          return null;
        throw e;
      }),
  ]);
  const asked = (page?.events ?? []).flatMap((e): Asked[] =>
    e.kind === "message" && e.fromId === viewer
      ? [
          {
            id: e.id,
            fromId: viewer,
            byAgent: isAgentId(viewer),
            heard: e.heard,
          },
        ]
      : [],
  );
  const [{ who, personRevoked }, answers] = await Promise.all([
    peopleStanding(s, aboutIds(read)),
    readAnswers(s, agent.id, toAsk(asked)),
  ]);
  return {
    about: aboutOf(read, (id) => namedOf(who(id)).name, personRevoked),
    waitsToStart: partOrNull(read.page.sessions)?.waitsToStart ?? null,
    refused: (partOrNull(read.page.sessions)?.unstarted ?? null) !== null,
    said: (page?.events ?? [])
      .flatMap((e): Said[] =>
        e.kind === "message"
          ? [
              {
                id: e.id,
                at: e.at,
                mine: e.fromId === viewer,
                text: e.text,
                via: e.via,
                heard: e.heard,
              },
            ]
          : [],
      )
      .toReversed(),
    under: answersUnder(asked, answers, null, Date.now()),
    older: page?.next ?? null,
  };
}
