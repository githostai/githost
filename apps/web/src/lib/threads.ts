// Review comments grouped into threads (a first comment and its replies), as GitHub shows them.
import type * as Pulls from "@githost/repo/pulls";
import type * as Repo from "@githost/repo/repo";
import type { ReviewComment, User } from "./collab";
import { parsePatch } from "./diff.ts";
import { hasSuggestion } from "./markdown.ts";

export interface Thread {
  id: number;
  root: ReviewComment;
  comments: ReviewComment[];
  path: string;
  line: number | null;
  side: "LEFT" | "RIGHT";
  /** On the whole file, not one of its lines. */
  file: boolean;
  /** A later push changed its line, or took its file out of the pull request. */
  outdated: boolean;
  suggestion: boolean;
  /** Replies past the ones the read that brought it holds (repo's per-thread cap); absent when none. */
  later?: number | undefined;
  /** Marked resolved: by whom, and when unless it was on GitHub, which doesn't say. Absent while it's open. */
  resolved?: { at: number | null; by: User } | undefined;
}

/** The threads a read says are resolved, marked with when and by whom (`who` names them). */
export function withResolved(
  ts: Thread[],
  items: readonly {
    threadId: number;
    resolved: Pulls.ThreadResolved | null;
  }[],
  who: (by: Repo.Author) => User,
): Thread[] {
  const by = new Map(
    items.flatMap((t) =>
      t.resolved === null
        ? []
        : [
            [
              t.threadId,
              { at: t.resolved.at, by: who(t.resolved.by) },
            ] as const,
          ],
    ),
  );
  return ts.map((t) => {
    const r = by.get(t.root.id);
    return r === undefined ? t : { ...t, resolved: r };
  });
}

/** The threads whose roots `cut` names marked with how many later replies the read left out. */
export function withMore(
  ts: Thread[],
  cut: ReadonlyMap<number, number>,
): Thread[] {
  return ts.map((t) => {
    const later = cut.get(t.root.id);
    return later === undefined ? t : { ...t, later };
  });
}

/**
 * Each cut thread of a read, by its root, with the replies it left out: repo's `replies` (every live
 * reply) less those it carried, at least 1 since the read says there are more.
 */
export function laterReplies(
  items: readonly {
    threadId: number;
    more: boolean;
    replies: number;
    comments: readonly unknown[];
  }[],
): Map<number, number> {
  return new Map(
    items
      .filter((t) => t.more)
      .map((t): [number, number] => [
        t.threadId,
        Math.max(1, t.replies - (t.comments.length - 1)),
      ]),
  );
}

export function threads(comments: ReviewComment[]): Thread[] {
  const byId = new Map(comments.map((c) => [c.id, c]));
  const rootOf = (c: ReviewComment): ReviewComment => {
    let r = c;
    for (
      let i = 0;
      i < 50 && r.in_reply_to_id !== undefined && byId.has(r.in_reply_to_id);
      i++
    )
      r = byId.get(r.in_reply_to_id)!;
    return r;
  };
  const out = new Map<number, Thread>();
  for (const c of [...comments].sort(
    (a, b) => Date.parse(a.created_at) - Date.parse(b.created_at),
  )) {
    const root = rootOf(c);
    let t = out.get(root.id);
    if (t === undefined) {
      t = {
        id: root.id,
        root,
        comments: [],
        path: root.path,
        line: root.line ?? root.original_line,
        side: root.side,
        file: root.subject_type === "file",
        outdated: root.outdated,
        suggestion: false,
      };
      out.set(root.id, t);
    }
    t.comments.push(c);
    if (hasSuggestion(c.body)) t.suggestion = true;
  }
  return [...out.values()];
}

/**
 * The threads of each of a page's files, by its name now: a thread keeps the path it was written on, so
 * one from before a rename goes to the file that was moved, unless another file has that name here.
 */
export function threadsByFile(
  files: readonly {
    filename: string;
    status: string;
    previous_filename?: string | undefined;
  }[],
  ts: readonly Thread[],
): Map<string, Thread[]> {
  const out = new Map(files.map((f): [string, Thread[]] => [f.filename, []]));
  const moved = new Map(
    files.flatMap((f): [string, string][] =>
      f.status === "renamed" && f.previous_filename !== undefined
        ? [[f.previous_filename, f.filename]]
        : [],
    ),
  );
  for (const t of ts)
    (out.get(t.path) ?? out.get(moved.get(t.path) ?? ""))?.push(t);
  return out;
}

/** The lines a comment's anchor covers, from its diff hunk (the hunk ends at the commented line). */
export function anchoredLines(c: ReviewComment): string[] {
  if (c.diff_hunk === "") return [];
  const lines = parsePatch(c.diff_hunk).filter(
    (l) => l.t !== "hunk" && l.t !== "meta",
  ) as { t: string; text: string }[];
  const want =
    c.start_line !== null &&
    c.start_line !== 0 &&
    c.line !== null &&
    c.line !== 0
      ? c.line - c.start_line + 1
      : 1;
  return lines
    .filter((l) => (c.side === "LEFT" ? l.t !== "add" : l.t !== "del"))
    .slice(-want)
    .map((l) => l.text);
}
