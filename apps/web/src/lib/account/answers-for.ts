// A commit's page opened to say whether an agent's work is done (to-answer.ts, githost/githost#1142). Pure.
import { agentPath } from "../format.ts";

/** The question on the agent's own page, which can always take an answer. */
export const answeredOnIts = (login: string): string =>
  `${agentPath(login)}#goal`;

/** The agent whose goal a commit's page was opened to answer (`?answer=`): undefined for none, or for what can't be one. */
export const answersFor = (url: URL): string | undefined =>
  /^[\w.-]{1,100}\/[\w.-]{1,100}$/.exec(
    url.searchParams.get("answer") ?? "",
  )?.[0];

/** Whether a commit's page asks the reader about the work of agent `login`. */
export const takesAnswer = (
  straight:
    | { readonly by: string; readonly answer: object | undefined }
    | undefined,
  login: string,
): boolean =>
  straight?.answer !== undefined &&
  straight.by.toLowerCase() === login.toLowerCase();
