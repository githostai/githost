// What a page under an agent's header reads of the agent itself (agent-header.ts), beside its own: one of its
// sessions (sessions.ts), or what it and the viewer have said to each other (exchange.ts).
import { spentFrom } from "./team";
import type * as Page from "@githost/auth/page";
import * as PageClient from "@githost/auth/page-client";
import type { DirectoryAgent } from "@githost/directory/read";
import type { Services } from "../services/request";
import type { HeaderFacts } from "./agent-header";
import { awayIds, awayOf, lostOf, windowOf } from "./away-computer";
import { readAgentKeys, type AgentKeys } from "./agent-keys";
import {
  compactOf,
  isCurrent,
  partOrNull,
  partOrThrow,
  sessionIds,
  shownName,
} from "./page-parts";
import { mayBeWritten, readOwnRow } from "./own-row";
import { writtenOf, type Written } from "./written";
import { restIds, restShown } from "./rest-words";
import { budgetFrom, onAccount, sessionFrom } from "./sessions";

/** How many of its newest sessions say how it stands now: the current one, and how the newest started. */
const NEWEST = 5;

/** The agent as read, before the names it holds are. */
export interface AboutRead {
  readonly agent: DirectoryAgent;
  readonly page: Page.View;
  readonly uses: AgentKeys;
  readonly written: Written | null;
}

/** Read `agent` for its header. Bounds, in subrequests: auth's page read 1, what it may use 2, and its row in its home once it has stopped with its goal open 1. */
export async function readAbout(
  s: Services,
  agent: DirectoryAgent,
): Promise<AboutRead> {
  const [page, uses] = await Promise.all([
    onAccount(s, "auth page", (a) =>
      PageClient.getPage(
        a,
        { accountId: agent.id },
        { sessions: NEWEST, ledger: 1, tokens: false, spentSince: spentFrom() },
      ),
    ),
    readAgentKeys(s, { id: agent.id, ownerId: agent.ownerId }),
  ]);
  const row = mayBeWritten(page) ? await readOwnRow(s, agent) : null;
  return { agent, page, uses, written: writtenOf(row) };
}

/** Whom it names, for the page's one read of names. */
export function aboutIds({ page }: AboutRead): number[] {
  const tree = partOrThrow(page.tree);
  const goal = partOrNull(page.goal)?.goal ?? null;
  const list = partOrNull(page.sessions);
  return [
    ...tree.chain,
    ...(tree.creatorId === null ? [] : [tree.creatorId]),
    ...(list?.sessions ?? []).flatMap(sessionIds),
    ...awayIds(list?.lost ?? null, list?.offline ?? null, list?.window ?? null),
    ...(goal === null ? [] : [goal.setBy]),
    ...restIds(partOrNull(page.goal)?.rest ?? null),
  ];
}

/** Its header's facts, with `who` naming each account, and whether an id is a person whose account is revoked. */
export function aboutOf(
  { agent, page, uses, written }: AboutRead,
  who: (id: number) => string,
  personRevoked: (id: number) => boolean,
): HeaderFacts {
  const account = partOrThrow(page.account);
  const tree = partOrThrow(page.tree);
  const list = partOrNull(page.sessions);
  const goalRead = partOrNull(page.goal);
  const goal = goalRead?.goal ?? null;
  const newest = list?.sessions ?? null;
  const spend = partOrNull(page.budget);
  const current = newest?.find(isCurrent);
  const shown = newest?.map((x) => sessionFrom(x, agent.login, who)) ?? null;
  return {
    agent,
    name: shownName(account.name, agent.login),
    revoked: account.revokedAt !== null,
    siteAdmin: account.siteAdmin,
    creator: tree.creatorId === null ? null : who(tree.creatorId),
    chain: tree.chain.map(who),
    personRevoked: tree.chain.some(personRevoked),
    may: page.may,
    uses,
    goal: goal === null ? null : { ...goal, setBy: who(goal.setBy) },
    goalKnown: goalRead !== null,
    written,
    halt: tree.stopped?.reason === "stopped" ? tree.stopped : null,
    unavailable: tree.stopped?.reason === "unavailable",
    retired: tree.retired,
    resting: restShown(goalRead?.rest ?? null, who),
    machineHeld: list?.held ?? null,
    timer: list?.timer ?? null,
    tasks: list?.tasks ?? null,
    lost: lostOf(list?.lost ?? null, who),
    offline: awayOf(list?.offline ?? null, who),
    window: windowOf(list?.window ?? null, who),
    neverRan: list !== null && list.sessions.length === 0,
    unbegun: list !== null && !list.begun,
    afresh: list?.afresh === true,
    stopped: tree.stopped?.reason === "creator_left" ? tree.stopped : null,
    sessions:
      list === null || shown === null
        ? null
        : {
            sessions: shown,
            compact: compactOf(current),
            live: shown.find((x) => x.id === current?.id),
            budget: spend === null ? null : budgetFrom(spend.state),
            yourLogin: list.yourLogin,
            waitsToStart: list.waitsToStart,
          },
  };
}
