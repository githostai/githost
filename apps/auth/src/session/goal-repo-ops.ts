// The repository a goal's issue is in, asked as an agent is given the goal, by a start or without one: whether the
// agent can open it at all (githost/githost#1002), and how long it keeps its sessions' transcripts.
import { failureLine } from "@githost/lib/failure-line";
import { repoByName } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as StartsClient from "@githost/repo/starts-client";
import type * as Account from "../account/account.ts";
import { signService } from "../sign.ts";
import * as SessionOps from "./session-ops.ts";

/** What a goal's repository says to an agent. */
interface GoalRepo {
  /**
   * Whether the agent can read it now, as its roles stand: a public one always. False too where there's no such
   * repository, and nobody is told which.
   */
  readonly opens: boolean;
  /** Its transcripts' setting, where it's of the agent's own owner; undefined for anybody else's, which decides nothing. */
  readonly kept: Omit<StartsClient.Transcripts, "opens"> | undefined;
}

/** Ask `goalRepo` ("owner/name") for the agent (2: its id, then its Repo). Throws where it doesn't answer. */
async function ask(
  access: Account.ContextAccess,
  goalRepo: string,
): Promise<GoalRepo> {
  const { context } = access;
  const [owner = "", name = ""] = goalRepo.split("/");
  const repo = await repoByName(context.directory, owner, name);
  if (repo === undefined) return { opens: false, kept: undefined };
  const agent = SessionOps.refreshAgent(context);
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "session",
    aud: ["repo"],
    acting: { for: agent.accountId },
    rid: access.rid,
  });
  try {
    const { opens, ...kept } = await StartsClient.readTranscripts(
      { RepoDomain: context.env.RepoDomain, token },
      repo.id,
      { ownerId: agent.ownerId, chain: SessionOps.chainOf(context) },
    );
    return {
      opens,
      kept: repo.ownerId === agent.ownerId ? kept : undefined,
    };
  } catch (error) {
    // Gone since the directory named it.
    if (error instanceof HttpError && error.status === 404)
      return { opens: false, kept: undefined };
    throw error;
  }
}

/** One answer for a repository that's private to the agent and one that isn't there. */
const unread = (login: string, goalRepo: string): HttpError =>
  new HttpError({
    status: 422,
    type: "goal-unread",
    message:
      login +
      " can't open " +
      goalRepo +
      ": it has no access there, or there's no such repository. Nothing was changed: give it access first",
  });

/**
 * How long the goal's repository keeps its sessions' transcripts (2): 0 for none, null for the default. Only a
 * repository of the agent's own owner decides it: whoever answers for the agent decides whether it's recorded, so
 * naming a stranger's repository that says off changes nothing. One that doesn't answer (503), or whose config doesn't
 * parse (422, its line), refuses the start: recording against its setting can't be taken back, and the start can be
 * asked again. So does one the agent can't open: nothing could come of the start.
 */
async function keptDays(
  access: Account.ContextAccess,
  goalRepo: string,
): Promise<number | null> {
  let said: GoalRepo;
  try {
    said = await ask(access, goalRepo);
  } catch (error) {
    console.error(failureLine("session/start: the goal's repository", error));
    throw new HttpError({
      status: 503,
      type: "unavailable",
      message:
        goalRepo +
        " didn't say how its transcripts are kept, so nothing was started: try again",
    });
  }
  if (!said.opens) throw unread(access.context.entity.login, goalRepo);
  if (said.kept === undefined) return null;
  if (said.kept.error !== null)
    throw new HttpError({
      status: 422,
      type: "bad-config",
      message:
        goalRepo +
        "'s .githost/config doesn't parse, so it can't say whether to keep a transcript, and nothing was started: " +
        said.kept.error,
    });
  return said.kept.days;
}

/** Refuse a goal set on an issue the agent can't open (2). One whose repository doesn't answer is set all the same. */
async function requireOpens(
  access: Account.ContextAccess,
  goalRepo: string,
): Promise<void> {
  let said: GoalRepo;
  try {
    said = await ask(access, goalRepo);
  } catch (error) {
    console.error(failureLine("goal: the goal's repository", error));
    return;
  }
  if (!said.opens) throw unread(access.context.entity.login, goalRepo);
}

export { ask, keptDays, requireOpens };
