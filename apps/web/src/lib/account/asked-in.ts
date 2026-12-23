// Where the agents on a list that wait for the viewer asked them in a comment, and what they asked: each
// repository's name as the viewer reads it, and each agent's question in its own words, from the viewer's
// Inbox, whether or not they've read it (githost#653, #666, #681). A row links the issue or pull request it asked
// on, and says nothing of a repository the viewer can't read.
//
// Bounds, in subrequests: the Inbox's words on those issues and pull requests and in those
// messages (1), and which of their repositories the viewer reads (1, only where one asked in a comment); none where no
// row asked.
import { readableRepos } from "../home/read";
import type { Services } from "../services/request";
import { asksYou, type Spoke } from "./spoke-words";
import {
  askWords,
  onOf,
  overOn,
  type AskedThere,
  type AskWords,
} from "./ask-words.ts";
import { askedWords, NOTHING_ASKED } from "./asked-there.ts";

export { askShown, atWrote } from "./ask-words.ts";

/** Where the rows asked the viewer: repositories by id, named as they read them, and each agent's question by login. */
export interface AskedIn {
  readonly names: ReadonlyMap<number, string>;
  /** By the agent's login, lowercased: what it asked, in its words, and the comment it asked in. */
  readonly words: ReadonlyMap<string, AskWords>;
  /** By the agent's login, lowercased: what the reader has answered or put away, which the agent hasn't heard yet. */
  readonly over: ReadonlyMap<string, NonNullable<AskedThere["over"]>>;
}

export const NONE_ASKED: AskedIn = {
  names: new Map(),
  words: new Map(),
  over: new Map(),
};

/**
 * A row as the reader left it: a question they've answered or put away isn't theirs any more, whether or not the
 * agent has read that (githost#388).
 */
export function asLeft(r: Spoke, asked: AskedIn, self: number | null): Spoke {
  const over = asked.over.get(r.login.toLowerCase());
  return over === undefined || self === null
    ? r
    : {
        ...r,
        asks: null,
        wroteBack: { id: self, at: over.at, answered: over.answered },
      };
}

/** Where `rows` asked the viewer, `reader` by login, in a comment, and what. */
export async function askedIn(
  s: Services,
  rows: readonly Spoke[],
  reader: string,
): Promise<AskedIn> {
  const { viewerId: accountId } = s;
  if (accountId === null) return NONE_ASKED;
  const asking = rows.flatMap((r) => {
    const on = asksYou(r, accountId)
      ? onOf(r.asks?.repoId ?? null, r.asks?.thing ?? null)
      : null;
    return on === null ? [] : [{ agent: r, on }];
  });
  // Its question's id comes with the reader's own conversation with it.
  const inMessage = rows.flatMap((r) => {
    const id =
      asksYou(r, accountId) && r.asks?.on === "message"
        ? r.withMe?.asked?.id
        : undefined;
    return id === undefined ? [] : [{ agent: r, id }];
  });
  if (asking.length + inMessage.length === 0) return NONE_ASKED;
  const [{ asked: there, answered }, repos] = await Promise.all([
    // Without the words, a row still says where it asked.
    askedWords(
      s,
      asking.map((a) => a.on),
      inMessage.map((a) => a.id),
    ).catch(() => NOTHING_ASKED),
    asking.length === 0
      ? null
      : readableRepos(s, [...new Set(asking.map((a) => a.on.repoId))]).catch(
          () => null,
        ),
  ]);
  const names = repos?.names ?? new Map<number, string>();
  const words = new Map<string, AskWords>();
  const over = new Map<string, NonNullable<AskedThere["over"]>>();
  for (const { agent, on } of asking) {
    const ended = overOn(there, on, agent.asks?.since ?? 0);
    if (ended !== null) over.set(agent.login.toLowerCase(), ended);
    const w = names.has(on.repoId)
      ? askWords(there, agent.id, on, reader)
      : null;
    if (w !== null) words.set(agent.login.toLowerCase(), w);
  }
  for (const { agent, id } of inMessage) {
    const at = answered.get(id);
    if (at !== undefined)
      over.set(agent.login.toLowerCase(), { at, answered: true });
  }
  return { names, words, over };
}

/** Where a comment it asked in is: an issue's or a pull request's page, or null for anything else. */
export function askedHref(repo: string, thing: string | null): string | null {
  const m = /^(issue|pull)\/(\d+)$/.exec(thing ?? "");
  if (m === null) return null;
  return `/${repo}/${m[1] === "pull" ? "pull" : "issues"}/${m[2] ?? ""}`;
}
