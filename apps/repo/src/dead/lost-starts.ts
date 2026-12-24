// A start somebody asked for that auth failed on every try (githost-mod-start, over two hours), as githost-dead finds
// it. Nothing else would say so: the agent stays assigned, or has the message, and doesn't run. So whoever asked is
// told in Notifications what didn't happen and what they can do, and a hook's start is answered on its run.
import { failureLine } from "@githost/lib/failure-line";
import { reads } from "@githost/directory/d1";
import { agentsByIdsNow, type DirectoryAgent } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as Inbound from "@githost/lib/inbound";
import type { Env } from "../cloudflare.ts";
import * as InboxClient from "../inbox/inbox-client.ts";
import * as AccountNotice from "../notify/account-notice.ts";
import * as PushHooksClient from "../pushhooks/pushhooks-client.ts";
import { mintRepoSeal } from "../repo/mint.ts";

type AskedByHand =
  | Inbound.AssignStartMessage
  | Inbound.MessageStartMessage
  | Inbound.AskedStartMessage;
type Start = AskedByHand | Inbound.ModStartMessage;

const isStart = (body: unknown): body is Start =>
  Inbound.isModStartMessage(body) ||
  Inbound.isAssignStartMessage(body) ||
  Inbound.isMessageStartMessage(body) ||
  Inbound.isAskedStartMessage(body);

/** A refusal a retry would meet again: their Inbox, or the repository, is gone. */
const isFinal = (error: unknown): boolean =>
  error instanceof HttpError &&
  error.status >= 400 &&
  error.status < 500 &&
  error.status !== 408 &&
  error.status !== 429;

const TRIED = "githost tried for over two hours";

/**
 * What whoever asked is told. Someone who only wrote to the agent may not know how it stands, so theirs says nothing
 * of that.
 */
function lineOf(
  start: AskedByHand,
  agent: string,
): { readonly title: string; readonly url: string } {
  const page = "/agents/" + agent;
  switch (start.kind) {
    case "assign-start": {
      return {
        title: `${agent} wasn't started on ${start.repo.name}#${String(start.issue)}: ${TRIED}. To try again, unassign ${agent} and assign it again`,
        url: `/${start.repo.name}/${start.pull ? "pull" : "issues"}/${String(start.issue)}`,
      };
    }
    case "message-start":
      return {
        title: `${agent} has your message, but may not have been started to read it. If ${agent} isn't running, somebody who can start it can press Start on its page`,
        url: page + "?tab=sessions",
      };
    case "asked-start":
      return {
        title: `${agent} wasn't started: ${TRIED}. Press Start again to try again`,
        url: page + "?tab=sessions&start=1",
      };
  }
}

/** Tells whoever asked for each start; whether each was told, or never can be. */
type Tell = (starts: readonly Start[]) => Promise<readonly boolean[]>;

/** The real port: the agents, once (1), then one call a start. A failure is logged. */
function tellPort(env: Env): Tell {
  const seal = (purpose: string): Promise<string> =>
    mintRepoSeal(env.SERVICE_KEYS, {
      sub: { kind: "service", purpose, anonymous: true },
      rid: crypto.randomUUID(),
    });
  const one = async (start: Start, agent: string): Promise<void> => {
    if (start.kind === "mod-start")
      return PushHooksClient.startAnswer(
        { RepoDomain: env.RepoDomain, token: await seal("pushhooks/start") },
        start.repo.repoId,
        {
          key: start.key,
          session: null,
          // It began, if only this answer was what failed.
          why: `${TRIED}, and can't say whether ${agent} started`,
        },
      );
    await InboxClient.deliver(
      { InboxDomain: env.InboxDomain, token: await seal("deliver") },
      { accountId: start.by.id },
      AccountNotice.delivery(
        {
          event: `start-lost:${String(start.agentId)}:${start.key}:${String(start.at)}`,
          ...lineOf(start, agent),
        },
        Date.now(),
      ),
    );
  };
  return async (starts) => {
    let agents: ReadonlyMap<number, DirectoryAgent>;
    try {
      agents = await agentsByIdsNow(
        reads(env.directory),
        starts.map((s) => s.agentId),
      );
    } catch (error) {
      console.error(
        failureLine("githost-dead: the agents of lost starts not read", error),
      );
      return starts.map(() => false);
    }
    return Promise.all(
      starts.map(async (start) => {
        const agent = agents.get(start.agentId);
        // Gone since: there's nothing to start.
        if (agent === undefined || agent.retiredAt !== undefined) return true;
        try {
          await one(start, agent.login);
          return true;
        } catch (error) {
          console.error(
            failureLine(
              `githost-dead: agent ${String(start.agentId)}'s lost start not told`,
              error,
            ),
          );
          return isFinal(error);
        }
      }),
    );
  };
}

export type { Start, Tell };
export { isStart, lineOf, tellPort };
