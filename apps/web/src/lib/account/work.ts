// An agent's work in people's terms (journey 3, "Its work"): what it merged, opened, reviewed and
// said on pull requests and issues, and the branches it pushed to, folded; never ref plumbing (the
// land queue's refs, hashes). From the events its page already read.
import { withoutMention } from "./ask-words.ts";
import type { GitEvent } from "../api";
import { queueRef } from "../feed.ts";
import {
  branchesPath,
  commitsPath,
  issuePath,
  pullPath,
  ZERO,
} from "../format.ts";
import { statusWords } from "../status-html.ts";

export interface WorkRow {
  /** What it did, in a word: Merged, Opened, Approved, Commented, Pushed, Deleted… */
  readonly kind: string;
  /** The tone of the word: done for merged, accent for the rest. */
  readonly tone: "done" | "default";
  /** What it did it to: a pull request's or issue's title, or a branch. */
  readonly title: string;
  readonly href: string;
  readonly repo: string;
  /** What it said, for a comment: its first words, without their Markdown's marks. */
  readonly said?: string | undefined;
  /** The comment whole, in its Markdown, where `said` is only its start: the row opens it in place. */
  readonly whole?: string | undefined;
  /** The pull request's or issue's number; undefined for a branch. */
  readonly number?: number | undefined;
  /** For a fold: how many times ("4 pushes"). */
  readonly times: number;
  readonly at: number;
}

/** How many rows "Its work" shows. */
export const WORK_SHOWN = 8;

const branchOf = (ref: string): string => ref.replace(/^refs\/heads\//, "");

/**
 * Its newest work first, one row per thing it touched, at most `limit`. The branches it deleted in a repository are
 * one row, and what it pushed to one before that has none: there's nothing there to look at (githost/githost#879).
 */
export function workOf(
  events: readonly GitEvent[],
  limit = WORK_SHOWN,
): WorkRow[] {
  const rows = new Map<string, WorkRow>();
  /** The branches it deleted, by repository, and each by repository and ref. */
  const deleted = new Map<string, Set<string>>();
  // Newest first: the page reads them oldest first.
  for (const e of [...events].sort((a, b) => b.at - a.at)) {
    const row = rowOf(e);
    if (row === null) continue;
    if (e.type === "ref.updated") {
      const gone = deleted.get(e.repo) ?? new Set<string>();
      if (row.kind === "Deleted") deleted.set(e.repo, gone.add(row.title));
      else if (gone.has(row.title)) continue;
    }
    const key = `${row.kind}\u0000${row.href}`;
    const had = rows.get(key);
    rows.set(key, had === undefined ? row : { ...had, times: had.times + 1 });
  }
  for (const [key, row] of rows) {
    const n = row.kind === "Deleted" ? (deleted.get(row.repo)?.size ?? 1) : 1;
    if (row.kind === "Deleted")
      rows.set(key, {
        ...row,
        title: n === 1 ? row.title : `${String(n)} branches`,
        times: 1,
      });
  }
  // A merge closes too, and says whoever merged it approved it: one row, Merged.
  const merged = new Set(
    [...rows.values()].filter((r) => r.kind === "Merged").map((r) => r.href),
  );
  // An approval's event can come without its pull's title, which another row may have.
  const titles = new Map(
    [...rows.values()]
      .filter((r) => r.number !== undefined)
      .map((r) => [r.href, r]),
  );
  return [...rows.values()]
    .filter(
      (r) =>
        !((r.kind === "Closed" || r.kind === "Approved") && merged.has(r.href)),
    )
    .map((r) => {
      const named = r.number === undefined ? titles.get(r.href) : undefined;
      return named === undefined
        ? r
        : { ...r, title: named.title, number: named.number };
    })
    .slice(0, limit);
}

/** How much of a comment a row quotes. */
const SAID_CHARS = 160;

/**
 * A comment's first paragraph as one line of plain words, cut at a word, and the whole comment where that's less
 * than all of it (a closing "but I haven't checked X" is what a cut loses, so it's one press away);
 * undefined for none.
 */
function saidOf(
  body: string | null,
): { said: string; whole: string | undefined } | undefined {
  if (body === null) return undefined;
  const all = body.trim();
  const line = (text: string): string =>
    statusWords(text).replace(/\s+/g, " ").trim();
  const first = line(all.split(/\n\s*\n/)[0] ?? "");
  if (first === "") return undefined;
  const cut =
    first.length <= SAID_CHARS
      ? first
      : `${first.slice(0, SAID_CHARS).slice(0, Math.max(first.slice(0, SAID_CHARS).lastIndexOf(" "), SAID_CHARS / 2))}…`;
  return { said: cut, whole: cut === line(all) ? undefined : all };
}

function rowOf(e: GitEvent): WorkRow | null {
  const at = e.at;
  const repo = e.repo;
  if (e.type === "ref.updated") {
    // Only branches: the land queue's refs and tags say nothing to a person.
    if (queueRef(e.ref) || !e.ref.startsWith("refs/heads/")) return null;
    const branch = branchOf(e.ref);
    if (e.new === ZERO)
      return {
        kind: "Deleted",
        tone: "default",
        title: branch,
        href: branchesPath(repo),
        repo,
        times: 1,
        at,
      };
    return {
      kind: "Pushed",
      tone: "default",
      title: branch,
      href: commitsPath(repo, { ref: branch }),
      repo,
      times: 1,
      at,
    };
  }
  const href = e.pull ? pullPath(repo, e.number) : issuePath(repo, e.number);
  const on = (kind: string, tone: WorkRow["tone"] = "default"): WorkRow => ({
    kind,
    tone,
    // A review's event can come without its pull's title: its number names it then.
    title: e.title.trim() !== "" ? e.title : `#${String(e.number)}`,
    number: e.title.trim() !== "" ? e.number : undefined,
    href,
    repo,
    times: 1,
    at,
  });
  switch (e.type) {
    case "pull_request":
      if (e.action === "opened") return on("Opened");
      if (e.action === "closed")
        return e.merged === true ? on("Merged", "done") : on("Closed");
      if (e.action === "reopened") return on("Reopened");
      return null;
    case "issues":
      return on(
        e.action === "opened"
          ? "Opened"
          : e.action === "closed"
            ? "Closed"
            : "Reopened",
      );
    case "pull_request_review":
      if (e.action !== "submitted") return null;
      return on(
        e.state === "APPROVED"
          ? "Approved"
          : e.state === "CHANGES_REQUESTED"
            ? "Asked for changes"
            : "Reviewed",
      );
    case "pull_request_review_comment":
    case "issue_comment": {
      if (e.action !== "created") return null;
      const said = saidOf(e.body);
      return said === undefined
        ? on("Commented")
        : { ...on("Said"), said: said.said, whole: said.whole };
    }
  }
}

/** A question it put to the viewer: a comment of its that mentions them, whole, where it was said. */
export interface AskRow {
  readonly title: string;
  readonly href: string;
  readonly repo: string;
  readonly number: number;
  /** The comment whole, as it wrote it. */
  readonly words: string;
  readonly at: number;
}

/** `@login`, not inside a longer name. */
const mentionOf = (login: string): RegExp =>
  new RegExp(
    `(^|[^\\w/-])@${login.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w/-])`,
    "i",
  );

/** How far apart a comment's time and its question's may be: they're kept one after the other. */
const ASKED_WITHIN_MS = 5_000;

/**
 * What it asked the viewer at `since` on the issue or pull request `href` links, in its words, without the mention
 * they open with: that comment's own, never one it added later. Null where the events don't reach back to it.
 */
export function askedAt(
  events: readonly GitEvent[],
  viewer: string,
  href: string,
  since: number,
): string | null {
  const mention = mentionOf(viewer);
  const said = events.flatMap((e) =>
    (e.type === "issue_comment" || e.type === "pull_request_review_comment") &&
    e.action === "created" &&
    e.body !== null &&
    mention.test(e.body) &&
    Math.abs(e.at - since) < ASKED_WITHIN_MS &&
    (e.pull ? pullPath(e.repo, e.number) : issuePath(e.repo, e.number)) === href
      ? [{ words: e.body, off: Math.abs(e.at - since) }]
      : [],
  );
  const [it] = said.toSorted((a, b) => a.off - b.off);
  return it === undefined ? null : withoutMention(it.words.trim(), viewer);
}

/** How many of its asks of the viewer the overview shows. */
export const ASKS_SHOWN = 3;

/**
 * Its comments that mention the viewer (`@login`, not inside a longer name), newest first, one per
 * conversation: what it put in front of them, in its own words. From the events the page already
 * read, so it's what it said lately, not whether anyone answered.
 */
export function asksOf(
  events: readonly GitEvent[],
  viewer: string,
  limit = ASKS_SHOWN,
): AskRow[] {
  const mention = mentionOf(viewer);
  const rows = new Map<string, AskRow>();
  for (const e of [...events].sort((a, b) => b.at - a.at)) {
    if (e.type !== "issue_comment" && e.type !== "pull_request_review_comment")
      continue;
    if (e.action !== "created" || e.body === null || !mention.test(e.body))
      continue;
    const href = e.pull
      ? pullPath(e.repo, e.number)
      : issuePath(e.repo, e.number);
    if (rows.has(href)) continue;
    rows.set(href, {
      title: e.title,
      href,
      repo: e.repo,
      number: e.number,
      words: e.body.trim(),
      at: e.at,
    });
  }
  return [...rows.values()].slice(0, limit);
}
