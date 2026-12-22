// Where the agents on a list that wait for the viewer asked them in a comment, and what they asked: each
// repository's name as the viewer reads it, and each agent's question in its own words, from the viewer's
// Inbox, whether or not they've read it (githost#653, #666, #681). A row links the issue or pull request it asked
// on, and says nothing of a repository the viewer can't read.
//
// Bounds, in subrequests: the Inbox's words on those issues and pull requests (1), and which of their
// repositories the viewer reads (1); none where no row asked in a comment.
import * as InboxClient from "@githost/repo/inbox";
import { readableRepos } from "../home/read";
import type { Services } from "../services/request";
import { asksYou, type Spoke } from "./spoke-words";
import { askWords, onOf } from "./ask-words.ts";

export { askShown } from "./ask-words.ts";

/** Where the rows asked the viewer: repositories by id, named as they read them, and each agent's question by login. */
export interface AskedIn {
  readonly names: ReadonlyMap<number, string>;
  /** By the agent's login, lowercased: what it asked, in its words. */
  readonly words: ReadonlyMap<string, string>;
}

export const NONE_ASKED: AskedIn = { names: new Map(), words: new Map() };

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
  if (asking.length === 0) return NONE_ASKED;
  const [there, repos] = await Promise.all([
    // Without the words, a row still says where it asked.
    s
      .withSeal(async (on) => {
        s.budget.spend("inbox asked");
        return InboxClient.asked(
          (await s.rest(on)).inbox,
          { accountId },
          asking.map((a) => a.on),
        );
      })
      .catch(() => ({ asked: [] })),
    readableRepos(s, [...new Set(asking.map((a) => a.on.repoId))]).catch(
      () => null,
    ),
  ]);
  const names = repos?.names ?? new Map<number, string>();
  const words = new Map<string, string>();
  for (const { agent, on } of asking) {
    const w = names.has(on.repoId)
      ? askWords(there.asked, agent.id, on, reader)
      : null;
    if (w !== null) words.set(agent.login.toLowerCase(), w);
  }
  return { names, words };
}

/** Where a comment it asked in is: an issue's or a pull request's page, or null for anything else. */
export function askedHref(repo: string, thing: string | null): string | null {
  const m = /^(issue|pull)\/(\d+)$/.exec(thing ?? "");
  if (m === null) return null;
  return `/${repo}/${m[1] === "pull" ? "pull" : "issues"}/${m[2] ?? ""}`;
}
