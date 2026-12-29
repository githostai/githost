// What a session's page does with its transcript's rows (@githost/lib/transcript): draws their words, says how far in
// each is, and places what the agent did beside them. Pure, for the server and the Transcript island alike.
import type { Row } from "@githost/lib/transcript";

/** The words in a row that are Markdown, in order, and where to put each one's HTML. */
export function markdownOf(
  rows: readonly Row[],
): { text: string; set: (html: string | undefined) => void }[] {
  const out: { text: string; set: (html: string | undefined) => void }[] = [];
  for (const r of rows) {
    if (
      r.kind === "said" ||
      r.kind === "told" ||
      r.kind === "brief" ||
      r.kind === "goal" ||
      r.kind === "githost"
    ) {
      if (r.text.trim() !== "")
        out.push({
          text: r.text,
          set: (h) => {
            r.html = h;
          },
        });
      if (r.kind === "brief" && r.goal !== null && r.goal.trim() !== "") {
        const b = r;
        out.push({
          text: r.goal,
          set: (h) => {
            b.goalHtml = h;
          },
        });
      }
    } else if (r.kind === "delivery")
      for (const p of r.parts)
        if (p.kind === "message" ? p.text.trim() !== "" : p.quote !== undefined)
          out.push({
            text: p.kind === "message" ? p.text : (p.quote ?? ""),
            set: (h) => {
              p.html = h;
            },
          });
  }
  return out;
}

/** "0:42", "12:05", "1:02:05": how far into the session `at` is. */
export function into(at: number | null, start: number): string {
  if (at === null) return "";
  const d = Math.max(0, Math.round((at - start) / 1000));
  const h = Math.floor(d / 3600);
  const m = Math.floor((d % 3600) / 60);
  const sec = d % 60;
  const pad = (x: number) => String(x).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
}

/** An act of the session's, placed on the transcript after the row it follows (placeActs). */
export interface Act {
  at: number;
  /** "pushed", "commented on", … */
  verb: string;
  /** What it acted on, in words, and where it is. */
  what: string;
  href: string;
  /** A short commit id or a ref, shown in mono after it. */
  code?: string | undefined;
  /** What it said there, in a few words: a comment's or a review's opening, as plain text. */
  said?: string | undefined;
  icon:
    | "git-commit"
    | "comment"
    | "git-pull-request"
    | "issue-closed"
    | "issue-opened"
    | "check-circle"
    | "git-merge";
}

/**
 * Whether an act at `at` is this session's. A push made with a session token records its session
 * page as its provenance (docs/api/provenance.md "Provenance"), and that decides, whenever it came.
 * Anything else (a comment, a push naming no session or another kind of session) counts if it
 * happened while this session ran, by githost's clock.
 */
export function ownAct(
  at: number,
  session: string | null,
  s: { start: number; end: number | null; url: string },
): boolean {
  if (session !== null && SESSION_PAGE.test(pathOf(session)))
    return sameSession(session, s.url);
  return at >= s.start && (s.end === null || at <= s.end);
}

// A session's page, its agent's login either encoded (`ada%2Fada-runs`, as githost's web links it) or
// with its slash as is (`ada/ada-runs`, as provenance writes it): compared decoded.
const SESSION_PAGE = /^\/agents\/.+\/sessions\/[0-9a-f]{20}\/?$/;
const pathOf = (url: string): string => {
  try {
    return decodeURIComponent(new URL(url, "http://x").pathname).replace(
      /\/$/,
      "",
    );
  } catch {
    return "";
  }
};

/** Whether a session URL names this session's page (on whatever host wrote it). */
export function sameSession(url: string, page: string): boolean {
  const p = pathOf(url);
  return p !== "" && p === pathOf(page);
}

/**
 * Most of a transcript one page holds, read on from where it starts: past it the island stops reading
 * and links the page that goes on from there, so no page grows with its session.
 */
export const HOLD_BYTES = 4 << 20;

/** Whether a page that starts at byte `from` takes the chunk at byte `at`. */
export const holds = (from: number, at: number): boolean =>
  at - from < HOLD_BYTES;

/**
 * Where a page shows a session's acts, oldest first: each after the last row before it, by githost's
 * clock. `first`: those before the page's first row, from `since` on (the page before this one ended
 * there; null for none, since what came earlier is that page's). `more`: there are rows past these, so
 * an act after the last one waits for them rather than gathering at the end.
 */
export function placeActs<A extends { readonly at: number }>(
  rows: readonly Row[],
  acts: readonly A[],
  { since, more }: { readonly since: number | null; readonly more: boolean },
): { readonly first: A[]; readonly after: Map<Row, A[]> } {
  const sorted = [...acts].sort((a, b) => a.at - b.at);
  const first: A[] = [];
  const after = new Map<Row, A[]>();
  let i = 0;
  let last: Row | null = null;
  const put = (act: A) => {
    if (last === null) {
      if (since !== null && act.at >= since) first.push(act);
      return;
    }
    const there = after.get(last);
    if (there === undefined) after.set(last, [act]);
    else there.push(act);
  };
  for (const r of rows) {
    if (r.at === null) continue;
    while (i < sorted.length && sorted[i]!.at < r.at) put(sorted[i++]!);
    last = r;
  }
  if (last !== null && !more) while (i < sorted.length) put(sorted[i++]!);
  return { first, after };
}

/** How long after a session ended its computer may still be sending the last of it. */
const LAST_SENT_MS = 10 * 60_000;

/**
 * What a page read to its end says of a session that's over. `complete`: its computer closed the transcript, so
 * this is all of it. Never closed, its last words may be nowhere but on that computer (githost/githost#858).
 */
export function endedWords(
  complete: boolean,
  endedAt: number | null,
  part: boolean,
  now: number,
): string {
  const over = "The session has ended.";
  if (complete)
    return `${over} ${part ? "That's the end of it." : "This is all of it."}`;
  return endedAt !== null && now - endedAt > LAST_SENT_MS
    ? `${over} The end of the conversation may not have reached githost.`
    : over;
}
