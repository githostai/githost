// Where the agents on a list that wait for the viewer asked them in a comment, and what they asked: each
// repository's name as the viewer reads it, and each agent's question in its own words where the viewer's
// Inbox quotes it (githost#653, #681). A row links the issue or pull request it asked on, and says nothing of
// a repository the viewer can't read.
//
// Bounds, in subrequests: what's ready for the viewer (3, lib/home/ready.ts), and which repositories they
// read (1) only where what's ready doesn't name one a row asked in; none where no row asked in a comment.
import { readReady } from "../home/ready";
import { readableRepos } from "../home/read";
import type { Services } from "../services/request";
import { asksYou, type Spoke } from "./spoke-words";
import { askWords } from "./ask-words.ts";

export { askWords, type Quoted } from "./ask-words.ts";

/** Where the rows asked the viewer: repositories by id, named as they read them, and each agent's question by login. */
export interface AskedIn {
  readonly names: ReadonlyMap<number, string>;
  /** By the agent's login, lowercased: what it asked, in its words. */
  readonly words: ReadonlyMap<string, string>;
}

export const NONE_ASKED: AskedIn = { names: new Map(), words: new Map() };

/** Where `rows` asked the viewer in a comment, and what, from what's ready for them. */
export async function askedIn(
  s: Services,
  rows: readonly Spoke[],
): Promise<AskedIn> {
  const asking = rows.filter(
    (r) => asksYou(r, s.viewerId) && r.asks !== null && r.asks.repoId !== null,
  );
  if (asking.length === 0) return NONE_ASKED;
  const ready = (await readReady(s).catch(() => null)) ?? { lines: [] };
  const names = new Map<number, string>();
  for (const l of ready.lines)
    if (l.repoId !== null && l.repo !== null) names.set(l.repoId, l.repo);
  const missing = [
    ...new Set(
      asking.flatMap((r) =>
        r.asks?.repoId === undefined ||
        r.asks.repoId === null ||
        names.has(r.asks.repoId)
          ? []
          : [r.asks.repoId],
      ),
    ),
  ];
  if (missing.length > 0)
    for (const [id, name] of (await readableRepos(s, missing).catch(() => null))
      ?.names ?? [])
      names.set(id, name);
  const words = new Map<string, string>();
  for (const r of asking) {
    const w = askWords(
      ready.lines,
      r.login,
      r.asks?.repoId ?? null,
      r.asks?.thing ?? null,
    );
    if (w !== null) words.set(r.login.toLowerCase(), w);
  }
  return { names, words };
}

/** Where a comment it asked in is: an issue's or a pull request's page, or null for anything else. */
export function askedHref(repo: string, thing: string | null): string | null {
  const m = /^(issue|pull)\/(\d+)$/.exec(thing ?? "");
  if (m === null) return null;
  return `/${repo}/${m[1] === "pull" ? "pull" : "issues"}/${m[2] ?? ""}`;
}
