// What one reader has of an agent's sessions and its goal, once they're known to be someone who may read them
// (session-ops.ts reads, which asks who they are). A session or a goal becomes an answer only with one of these,
// so a read that never asked what its caller's token may do doesn't compile.
import * as AccountOps from "../account/account-ops.ts";
import type * as Account from "../account/account.ts";
import type * as Goal from "../goal/goal.ts";
import type * as Session from "./session.ts";

/** Numbers, times and states are in every answer, whichever of these its reader has. */
interface Reading {
  /**
   * What was said of its work: the goal it was set, what a claim or a call on it says, why it was stopped, and what
   * else names a repository's things. It can be about any issue or pull request in any repository.
   */
  readonly words: boolean;
  /** What's in files of a repository, as a role's guide is. */
  readonly files: boolean;
}

/** The permissions a fine-grained token needs for `words`, by GitHub's names. */
const WORDS_ABOUT = ["issues", "pull_requests"] as const;

/**
 * What the caller's credential reads: a full one all of it, and so does the agent itself on any of its own, since
 * it was all said to it. Any other fine-grained token has `words` when it covers every repository and reads both
 * issues and pull requests, and never `files`: the repository they're in isn't asked here. A caller who is nobody,
 * as a service working for an account is, reads neither.
 */
function readingOf(access: Account.ContextAccess): Reading {
  const principal = AccountOps.principalOf(access);
  if (principal === undefined) return { words: false, files: false };
  const { token } = principal;
  // At a person's account, which lists their agents, the caller being that person says nothing of their token.
  const own = access.context.entity.type === "Bot" && AccountOps.isSelf(access);
  if (token === null || own) return { words: true, files: true };
  return {
    words:
      token.repos === "all" &&
      WORDS_ABOUT.every((p) => token.scopes[p] !== undefined),
    files: false,
  };
}

/**
 * A session as a reader has it. What `words` leaves out can each name a repository's things: what it was set on, what
 * set it off or woke it, what of it was saved, its guide's program, commit and files, and its runner's own sentences,
 * whose cause stays (`stopCause`). Its setup says what a repository's files ask for. test/workerd/reading.test.ts
 * lists every field, and who reads it.
 */
function sessionAs(
  view: Session.View,
  reading: Reading,
  brief: boolean,
): Session.View {
  return {
    ...view,
    ...(brief ? {} : { message: null }),
    ...(reading.files ? {} : { setup: null }),
    guide:
      view.guide === null
        ? null
        : {
            ...view.guide,
            ...(reading.files ? {} : { text: null }),
            ...(reading.words
              ? {}
              : { program: null, commit: null, files: null }),
          },
    ...(reading.words
      ? {}
      : {
          goal: null,
          goalWithheld: view.goal !== null,
          cause: null,
          wokenFrom: null,
          wokenAlso: null,
          kept: null,
          freshWhy: null,
          workdir: null,
          endedWhy: null,
          // That it was refused is a state, which null would deny.
          wakeRefused: view.wakeRefused === null ? null : "",
          failedTurn:
            view.failedTurn === null || view.failedTurn === undefined
              ? view.failedTurn
              : { ...view.failedTurn, why: "" },
        }),
  };
}

/** An agent's goal as a reader has it, its brief settled already: what's left out, `withheld` says. */
function goalAs(view: Goal.View, reading: Reading): Goal.View {
  return reading.words
    ? view
    : {
        goal:
          view.goal === null
            ? null
            : {
                ...view.goal,
                sentence: null,
                body: null,
                issue: null,
                claim: null,
              },
        lastCall: null,
        met: null,
        mayCall: view.mayCall,
        withheld: true,
      };
}

export type { Reading };
export { goalAs, readingOf, sessionAs };
