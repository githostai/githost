// The session a pull request, its reviews and what's said on it were written in, on its page, where the reader may
// open it (acts-sessions.ts, githost#127).
import * as ActsSessions from "../acts/acts-sessions.ts";
import * as IssuesSessions from "../issues/issues-sessions.ts";
import type * as Repo from "../repo/repo.ts";
import * as PullsSql from "./pulls-sql.ts";
import type * as Pulls from "./pulls.ts";

/** A pull request's page with its sessions: one directory read at most for them all. */
async function page(
  access: Repo.ContextAccess,
  shown: Pulls.PageRead,
): Promise<Pulls.PageRead> {
  const { sql } = access.context;
  const own = PullsSql.selectAct(sql, shown.pull.number);
  const said = IssuesSessions.windowActs(access, shown.timeline);
  const reviews = PullsSql.selectReviewActs(
    sql,
    shown.reviews.map((r) => r.reviewId),
  );
  const lines = PullsSql.selectReviewCommentActs(
    sql,
    shown.threads.items.flatMap((t) => t.comments.map((c) => c.commentId)),
  );
  const open = await ActsSessions.openTo(access, [
    own,
    ...said.values(),
    ...reviews.values(),
    ...lines.values(),
  ]);
  if (open.size === 0) return shown;
  return {
    ...shown,
    pull: {
      ...shown.pull,
      issue: ActsSessions.withSession(shown.pull.issue, open, own),
    },
    timeline: IssuesSessions.inWindow(shown.timeline, open, said),
    reviews: shown.reviews.map((r) =>
      ActsSessions.withSession(r, open, reviews.get(r.reviewId)),
    ),
    threads: {
      ...shown.threads,
      items: shown.threads.items.map((t) => ({
        ...t,
        comments: t.comments.map((c) =>
          ActsSessions.withSession(c, open, lines.get(c.commentId)),
        ),
      })),
    },
  };
}

export { page };
