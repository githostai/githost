// The goal an agent's pull request answers, read for the pull request's own page (lib/goal-on-pull.ts).
//
// Bounds, in subrequests: 1 (the agent's goal), +1 for the title of the issue a goal called done was set as or, where they
// asked it to put the change online, for the question open in its session. None for anybody whose merge it isn't.
import * as GoalClient from "@githost/auth/goal-client";
import * as SessionClient from "@githost/auth/session-client";
import { isAgentId } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import type * as Issues from "@githost/repo/issues";
import type * as Pulls from "@githost/repo/pulls";
import { questionOf } from "../account/agent-state";
import { onAccount } from "../account/sessions";
import { goalOnPull, needsOf, type GoalOnPull } from "../goal-on-pull";
import type { Services } from "../services/request";
import { readStatusLinks } from "../status-links";
import { goalWords, onlyRef } from "../status-refs";

/**
 * What merging `pull` says, or said, of its agent's goal. Read only for whoever may be the one to say so: signed in,
 * and able to merge it (`writes`) or the one who did. Null where it can't be read now: the page then says nothing of it.
 */
export async function readGoalOnPull(
  s: Services,
  repo: string,
  repoId: number,
  number: number,
  pull: Pick<Pulls.Val, "issue" | "merged">,
  writes: boolean,
  /** What the page has of its conversation: an answer the reader gave there counts at once. */
  comments: readonly Pick<Issues.CommentVal, "author" | "createdAt">[],
): Promise<GoalOnPull | null> {
  const me = s.viewerId;
  const { author, state } = pull.issue;
  const { merged } = pull;
  const asks =
    merged === null
      ? writes && state === "open"
      : merged.method !== "push" &&
        "accountId" in merged.by &&
        merged.by.accountId === me;
  if (
    me === null ||
    !asks ||
    !("accountId" in author) ||
    !isAgentId(author.accountId)
  )
    return null;
  const { accountId } = author;
  try {
    const view = await onAccount(s, "auth goal", (a) =>
      GoalClient.getGoal(a, { accountId }),
    );
    const says = goalOnPull(
      view,
      me,
      {
        repo,
        repoId,
        number,
        saidAt: comments
          .filter((c) => "accountId" in c.author && c.author.accountId === me)
          .reduce<number | undefined>(
            (last, c) => Math.max(last ?? 0, c.createdAt),
            undefined,
          ),
        openedAt: pull.issue.createdAt,
        mergedAt: merged?.at ?? null,
        commit: merged?.oid ?? null,
      },
      (await s.env()).PUBLIC_ORIGIN,
    );
    // A question it asked in its session, such as whether it may start the workflow, isn't in what it rests on.
    if (says?.kind === "asked-online" && says.needs === undefined) {
      const live = await onAccount(s, "auth session", (a) =>
        SessionClient.getSession(a, { accountId }),
      ).catch((e: unknown) => {
        if (e instanceof HttpError) return undefined;
        throw e;
      });
      return { ...says, needs: needsOf(questionOf(live)) };
    }
    // Set as an issue alone, its words are only that issue's name: said by its title, as Home says it.
    const issue = says?.kind === "told" ? onlyRef(says.sentence) : null;
    if (says?.kind !== "told" || issue === null) return says;
    const links = await readStatusLinks(s, [{ text: "", issue }]);
    return { ...says, sentence: goalWords(says.sentence, links) };
  } catch (e) {
    if (e instanceof HttpError) return null;
    throw e;
  }
}
