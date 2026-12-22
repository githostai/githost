// A transcript page read for people: the harness's lines parsed into the conversation's rows
// (lib/transcript.ts), and everything in it that's Markdown (what the agent said, its brief, the
// messages delivered to it) drawn as a status's words are (lib/status-html.ts), whatever the
// session's goal. A `#n` alone is its goal's repository's; with no goal there, it's left as words.
//
// Bounds, in subrequests: the drawing none; the goal's repository by name 1 (goalRepo) and its title
// 1 (goalTitle). A chunk is at most auth's PAGE_BYTES, most of it what tools answered, which isn't drawn.
import { repoByName } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as IssuesClient from "@githost/repo/issues-client";
import { onRepo } from "../repo/collab";
import type { Services } from "../services/request";
import { statusHtml } from "../status-html";
import { markdownOf, parse, type Answer, type Row } from "../transcript";
import type { SubagentRead, TranscriptChunk } from "./sessions";

/** A chunk of a transcript as the page and its tail show it. */
export interface TranscriptRows {
  readonly from: number;
  readonly rows: Row[];
  /** Answers to tools on earlier pages. */
  readonly answers: Answer[];
  /** Spans kept on the computer whose notes, on earlier pages too, say they were sent later. */
  readonly sentLater: number[];
  /** The number of the first line of the next chunk. */
  readonly line: number;
  readonly next: number | null;
  /** The `before` for the page that ends where this one starts; null: nothing earlier is kept. */
  readonly before: number | null;
  readonly final: boolean;
  readonly end: number;
}

/** The repository a session's goal is in, as the goal's title and the box to write to it need it. */
export interface GoalRepo {
  readonly repoId: number;
  readonly full: string;
}

/** `full` (`owner/name`) found in the directory, or null: 1 call. */
export async function goalRepo(
  s: Services,
  full: string | null,
): Promise<GoalRepo | null> {
  if (full === null || !/^[\w.-]+\/[\w.-]+$/.test(full)) return null;
  const [owner, name] = full.split("/");
  s.budget.spend("directory repo by name");
  const found = await repoByName(await s.directory(), owner ?? "", name ?? "");
  return found === undefined ? null : { repoId: found.id, full };
}

/** The title of issue `number` in `repo`, or null where the viewer can't read it: 1 call. */
export async function goalTitle(
  s: Services,
  repo: GoalRepo,
  number: number,
): Promise<string | null> {
  try {
    const issue = await onRepo(s, "repo issue", (a) =>
      IssuesClient.get(a, repo.repoId, number),
    );
    return issue.title;
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    return null;
  }
}

/** What a subagent did, as the page shows it under the call that started it (githost#612). */
export interface SubagentRows {
  readonly rows: Row[];
  /** Its session stopped before it finished. */
  readonly cutOff: boolean;
}

/**
 * What a subagent did, read into rows as the conversation it's in is. The pictures it looked at are named there
 * and not kept, and Claude Code's note that it was interrupted is its own, said here in the page's words.
 */
export function subagentRows(
  read: SubagentRead,
  home: string | null,
): SubagentRows {
  const rows = parse(read.text).rows.filter(
    (r) =>
      r.kind !== "told" || !r.text.startsWith("[Request interrupted by user"),
  );
  for (const r of rows)
    if (r.kind === "tool")
      r.pictures = r.pictures.map((x) => ({ ...x, id: null }));
  for (const w of markdownOf(rows)) w.set(statusHtml(w.text, { home }));
  return { rows, cutOff: read.state === "cut-off" };
}

/**
 * `chunk`'s rows, its lines numbered from `line`, its words drawn. `home` is the session goal's
 * repository, `owner/name`, where a `#n` alone is; null for none.
 */
export function rowsOf(
  chunk: TranscriptChunk,
  line: number,
  home: string | null,
): TranscriptRows {
  const parsed = parse(chunk.text, line, new Map(), chunk.from);
  for (const w of markdownOf(parsed.rows)) w.set(statusHtml(w.text, { home }));
  return {
    from: chunk.from,
    rows: parsed.rows,
    answers: parsed.answers,
    sentLater: parsed.sentLater,
    // A chunk ends at a line's end (transcriptPage), so nothing waits for the next.
    line: parsed.next,
    next: chunk.next,
    before: chunk.before,
    final: chunk.final,
    end: chunk.end,
  };
}
