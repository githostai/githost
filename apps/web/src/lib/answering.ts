// Somebody who comes to an issue or pull request to answer an agent's question there (githost#1089): a link beside the
// question, on Home or an agent's row, says so in the page's address, by the comment the question is in. The page then
// has a way from the question to the box, and the box says whom it answers. Any other way in, it's the box as ever.
import { ms, type User } from "./collab.ts";

/** The address's word for the comment whose question is being answered. */
export const ANSWER = "answer";

/** `href`, for somebody who comes to answer: said only where it's a comment of the conversation's own. */
export const toAnswer = (href: string): string =>
  href.replace(
    /^([^?#]+)#issuecomment-(\d+)$/,
    (_all, page: string, id: string) =>
      `${page}?${ANSWER}=${id}#issuecomment-${id}`,
  );

interface Said {
  readonly id: number;
  readonly user: User;
  readonly created_at: string | null;
}

/**
 * The comment `me` came to answer, of those the page has: an agent's, with nothing of theirs after it. The address is
 * only a number, so whom the box names is whoever wrote that comment here.
 */
export function answering<C extends Said>(
  url: URL,
  comments: readonly C[],
  me: string | undefined,
): C | undefined {
  const id = url.searchParams.get(ANSWER);
  const asked = comments.find((c) => String(c.id) === id);
  if (asked === undefined || me === undefined || asked.created_at === null)
    return undefined;
  const at = ms(asked.created_at);
  return asked.user.type === "Bot" &&
    asked.user.login !== me &&
    !comments.some(
      (c) =>
        c.user.login === me &&
        c.id !== asked.id &&
        c.created_at !== null &&
        ms(c.created_at) >= at,
    )
    ? asked
    : undefined;
}
