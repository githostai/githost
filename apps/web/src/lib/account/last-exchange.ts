// What one of the agents in the viewer's codespace was started with, the last thing they wrote to it, and what it
// answered, for its place there
// (islands/Following.tsx): the machine tells only what an agent says while the page is open.
import * as SessionClient from "@githost/auth/session-client";
import { HttpError } from "@githost/lib/http-error";
import * as Tenant from "@githost/repo/tenant";
import { messagesPath, sessionAtPath, sessionPath } from "../format";
import type { SaidBefore } from "../machine-view";
import type { Services } from "../services/request";
import { onTenant } from "./on-tenant";
import { readAnswers } from "./read-answers";
import { agentNamed, onAccount } from "./sessions";
import { answersUnder, toAsk } from "./answers";

/** Newest messages looked through for the viewer's last: an agent may have written several since. */
const LOOKED = 10;

/** What its session was started with: null where that can't be read, or it was neither told nor given words for a goal. */
async function startedWith(
  s: Services,
  accountId: number,
  session: string,
): Promise<string | null> {
  try {
    const { message, goal } = await onAccount(s, "auth session by id", (a) =>
      SessionClient.getSessionById(a, { accountId }, session),
    );
    return message ?? goal?.text ?? null;
  } catch (e) {
    if (e instanceof HttpError) return null;
    throw e;
  }
}

/**
 * What they wrote last, its answer, and the newest message the agent has sent them since, oldest first: none where
 * they've written nothing lately. Undefined where it can't be read: its place does without. Bounds, in subrequests: 4.
 */
export async function lastExchange(
  s: Services,
  login: string,
  session: string,
): Promise<SaidBefore | undefined> {
  const viewer = s.viewerId;
  if (viewer === null) return undefined;
  try {
    const agent = await agentNamed(s, login);
    const [started, page] = await Promise.all([
      startedWith(s, agent.id, session),
      onTenant(s, "tenant agent conversation", (access) =>
        Tenant.agentTimeline(
          access,
          { tenantId: agent.ownerId },
          {
            accountId: agent.id,
            with: viewer,
            kinds: ["message"],
            steering: false,
            before: null,
            limit: LOOKED,
          },
        ),
      ),
    ]);
    const all = messagesPath(login);
    const newest = (page?.events ?? []).flatMap((e) =>
      e.kind === "message" ? [e] : [],
    );
    const theirs = newest.findIndex((e) => e.fromId === viewer);
    const wrote = newest[theirs];
    if (wrote === undefined) return { started, all, said: [] };
    const asked = [
      { id: wrote.id, fromId: viewer, byAgent: false, heard: wrote.heard },
    ];
    const under = answersUnder(
      asked,
      await readAnswers(s, agent.id, toAsk(asked)),
      null,
      Date.now(),
    ).get(wrote.id);
    // Its last words are what the turn came to; its first, said before it began, are only where there are no others.
    const answer = under?.kind === "said" ? under.words.at(-1) : undefined;
    const since = newest.slice(0, theirs).at(0);
    return {
      started,
      all,
      said: [
        {
          id: wrote.id,
          by: "you",
          text: wrote.text,
          at: wrote.at,
          rest: null,
          unread: wrote.heard === null,
        },
        ...(answer === undefined || under?.kind !== "said"
          ? []
          : [
              {
                id: `answer-${wrote.id}`,
                by: "agent" as const,
                text: answer.text,
                at: answer.at,
                rest: !answer.cut
                  ? null
                  : answer.at === null
                    ? sessionPath(login, under.session)
                    : sessionAtPath(login, under.session, answer.at, "answer"),
                unread: false,
              },
            ]),
        ...(since === undefined
          ? []
          : [
              {
                id: since.id,
                by: "agent" as const,
                text: since.text,
                at: since.at,
                rest: null,
                unread: false,
              },
            ]),
      ],
    };
  } catch (e) {
    if (e instanceof HttpError) return undefined;
    throw e;
  }
}
