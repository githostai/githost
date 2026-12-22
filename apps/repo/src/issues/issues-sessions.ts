// The session each issue and comment was written in, on what a reader is shown of them, where they may open it
// (acts-sessions.ts, githost#127).
import * as ActsSessions from "../acts/acts-sessions.ts";
import type * as Acts from "../acts/acts.ts";
import type * as Repo from "../repo/repo.ts";
import * as IssuesSql from "./issues-sql.ts";
import type * as Issues from "./issues.ts";

/** `comments` with their sessions: a seek an act, and one directory read at most. */
async function comments<T extends Issues.CommentVal>(
  access: Repo.ContextAccess,
  shown: readonly T[],
): Promise<readonly T[]> {
  if (!ActsSessions.mayOpenAny(access)) return shown;
  const open = await ActsSessions.openTo(access, ActsSessions.actsIn(shown));
  return shown.map((c) => ActsSessions.withSession(c, open, c.act));
}

/** An issue with its session. A pull request's issue part has none here: its act is on the pull. */
async function issue(
  access: Repo.ContextAccess,
  shown: Issues.Val,
): Promise<Issues.Val> {
  if (!ActsSessions.mayOpenAny(access)) return shown;
  const act = IssuesSql.selectAct(access.context.sql, shown.number);
  if (act === undefined) return shown;
  const open = await ActsSessions.openTo(access, [act]);
  return ActsSessions.withSession(shown, open, act);
}

/** The acts of a timeline window's comments. */
const windowActs = (t: Issues.TimelineWindow): readonly Acts.Id[] =>
  ActsSessions.actsIn(
    [...t.head, ...(t.middle?.items ?? []), ...t.tail].flatMap((i) =>
      i.kind === "comment" ? [i.comment] : [],
    ),
  );

/** A timeline window, its comments with their sessions among those `open`. */
function inWindow(
  t: Issues.TimelineWindow,
  open: ActsSessions.Open,
): Issues.TimelineWindow {
  if (open.size === 0) return t;
  const items = (list: readonly Issues.TimelineItem[]) =>
    list.map((i): Issues.TimelineItem =>
      i.kind === "comment"
        ? {
            kind: "comment",
            comment: ActsSessions.withSession(i.comment, open, i.comment.act),
          }
        : i,
    );
  return {
    ...t,
    head: items(t.head),
    middle:
      t.middle === null ? null : { ...t.middle, items: items(t.middle.items) },
    tail: items(t.tail),
  };
}

/** An issue's page, the issue and its comments with their sessions: one directory read at most for them all. */
async function page(
  access: Repo.ContextAccess,
  shown: Issues.PageRead,
): Promise<Issues.PageRead> {
  if (!ActsSessions.mayOpenAny(access)) return shown;
  const own = IssuesSql.selectAct(access.context.sql, shown.issue.number);
  const open = await ActsSessions.openTo(access, [
    ...(own === undefined ? [] : [own]),
    ...windowActs(shown.timeline),
  ]);
  return {
    ...shown,
    issue: ActsSessions.withSession(shown.issue, open, own),
    timeline: inWindow(shown.timeline, open),
  };
}

export { comments, inWindow, issue, page, windowActs };
