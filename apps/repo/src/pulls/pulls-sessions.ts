// The session a pull request, its reviews and what's said on it were written in, on its page, where the reader may
// open it (acts-sessions.ts, githost#127).
import * as ActsSessions from "../acts/acts-sessions.ts";
import type * as Acts from "../acts/acts.ts";
import * as IssuesSessions from "../issues/issues-sessions.ts";
import type * as Repo from "../repo/repo.ts";
import * as PullsSql from "./pulls-sql.ts";
import type * as Pulls from "./pulls.ts";

/** The acts of threads' comments. */
const threadActs = (
  threads: readonly Pulls.ReviewThreadVal[],
): readonly Acts.Id[] =>
  ActsSessions.actsIn(threads.flatMap((t) => t.comments));

/** `threads`, their comments with their sessions among those `open`. */
const inThreads = (
  threads: readonly Pulls.ReviewThreadVal[],
  open: ActsSessions.Open,
): readonly Pulls.ReviewThreadVal[] =>
  threads.map((t) => ({
    ...t,
    comments: t.comments.map((c) => ActsSessions.withSession(c, open, c.act)),
  }));

/** A page of threads with their comments' sessions: one directory read at most. */
async function threads(
  access: Repo.ContextAccess,
  shown: Repo.Page<Pulls.ReviewThreadVal>,
): Promise<Repo.Page<Pulls.ReviewThreadVal>> {
  if (!ActsSessions.mayOpenAny(access)) return shown;
  const open = await ActsSessions.openTo(access, threadActs(shown.items));
  return open.size === 0
    ? shown
    : { ...shown, items: inThreads(shown.items, open) };
}

/** A pull request's page with its sessions: one directory read at most for them all. */
async function page(
  access: Repo.ContextAccess,
  shown: Pulls.PageRead,
): Promise<Pulls.PageRead> {
  if (!ActsSessions.mayOpenAny(access)) return shown;
  const { sql } = access.context;
  const own = PullsSql.selectAct(sql, shown.pull.number);
  const open = await ActsSessions.openTo(access, [
    own,
    ...IssuesSessions.windowActs(shown.timeline),
    ...ActsSessions.actsIn(shown.reviews),
    ...threadActs(shown.threads.items),
  ]);
  if (open.size === 0) return shown;
  return {
    ...shown,
    pull: {
      ...shown.pull,
      issue: ActsSessions.withSession(shown.pull.issue, open, own),
    },
    timeline: IssuesSessions.inWindow(shown.timeline, open),
    reviews: shown.reviews.map((r) => ActsSessions.withSession(r, open, r.act)),
    threads: {
      ...shown.threads,
      items: inThreads(shown.threads.items, open),
    },
  };
}

export { page, threads };
