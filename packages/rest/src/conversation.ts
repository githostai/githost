// A session's conversation as somebody reads it, not as its harness logged it (githost/githost#402): the rows its
// page shows (@githost/lib/transcript), a page at a time for whoever has little room for them, an agent first of all.
// `GET /users/{agent}/sessions/{id}/conversation` and MCP's `transcript` answer with these; the page draws the
// same rows. auth decides who may read, on each read (GET /transcripts/:session, requireReader).
//
// What people asked of a transcript shaped it: its last few words ("what's it doing, is it stuck?"), and a word
// searched for, its row opened whole and read with its neighbors ("is what I was told true?"). So it starts from
// the end, each row says its `place` to come back to, and nothing is cut without saying how much there was.
import { iso } from "@githost/github-shapes/time";
import {
  endedAs,
  parse,
  SUBAGENT_TOOLS,
  subagentsRows,
  type Answer,
  type Row,
} from "@githost/lib/transcript";
import type { TranscriptPage } from "@githost/auth/session";
import { invalid } from "./body.ts";

/** A chunk of a transcript in whole lines. */
export interface Chunk {
  readonly from: number;
  readonly text: string;
  /** The `from` for the chunk after it; null: the end so far. */
  readonly next: number | null;
  /** The `before` for the one that ends where this one starts; null: nothing earlier is kept. */
  readonly before: number | null;
  /** The session closed it: nothing more will come. */
  readonly final: boolean;
  /** The byte this chunk reaches: where a live tail asks next once `next` is null. */
  readonly end: number;
  /** The rest isn't here: githost's plugin on the computer it ran on is too old to send it (#752). */
  readonly pluginOld: boolean;
}

const bytesOf = (text: string): number => new TextEncoder().encode(text).length;

/**
 * auth cuts a page at a character; a chunk ends at a line, so its next one starts a whole line (the lines past
 * the last newline come again with it). A page with no newline at all stays whole.
 */
export function chunkOf(page: TranscriptPage): Chunk {
  const { from, before, final, pluginOld } = page;
  const cut = page.next === null ? -1 : page.text.lastIndexOf("\n");
  if (page.next !== null && cut >= 0) {
    const next = page.next - bytesOf(page.text.slice(cut + 1));
    const text = page.text.slice(0, cut + 1);
    return { from, text, next, before, final, end: next, pluginOld };
  }
  return {
    from,
    text: page.text,
    next: page.next,
    before,
    final,
    // Where auth says the next page starts, else what this one holds.
    end: page.next ?? from + bytesOf(page.text),
    pluginOld,
  };
}

/** Where a chunk is read from: auth's GET /transcripts/:session, 1 call, each front with its own seal. */
export interface Read {
  (at: At): Promise<TranscriptPage>;
  /** It's what a subagent did, which has things of its own to leave out (subagentsRows). */
  readonly subagent?: true;
}

type At =
  | { readonly latest: true }
  | { readonly before: number }
  | { readonly from: number }
  | { readonly at: number };

/** What a subagent did, read as its session's conversation is: auth answers it whole, once, `text` in JSON lines. */
export function readIn(text: string): Read {
  const bytes = new TextEncoder().encode(text);
  const page = (from: number, to: number): Promise<TranscriptPage> =>
    Promise.resolve({
      from,
      text: new TextDecoder().decode(bytes.subarray(from, to)),
      next: null,
      before: null,
      final: true,
      pluginOld: false,
    });
  const read = (at: At) =>
    "before" in at
      ? page(0, Math.min(at.before, bytes.length))
      : page("from" in at ? Math.min(at.from, bytes.length) : 0, bytes.length);
  return Object.assign(read, { subagent: true as const });
}

/** What's asked for: one of these, the newest rows where it's none. */
export interface Asked {
  readonly before?: number | undefined;
  readonly from?: number | undefined;
  /** A moment, in milliseconds: from what was said then on. */
  readonly at?: number | undefined;
  /** One row whole, by its place, with the few before and after it. */
  readonly open?: number | undefined;
  /** Rows with these words, newest first, back from `before` where that's given too. */
  readonly find?: string | undefined;
  /** Rows a page. */
  readonly limit?: number | undefined;
}

/** A page's rows, and the most asked for. Its room (ROOM) usually ends it first. */
const ROWS = 30;
export const MAX_ROWS = 100;
/** Characters of a page's rows: a page is short, since most of its readers have to hold it. */
const ROOM = 10_000;
/** Characters of a row's words, of what a tool was used on, and of what it answered: more where it failed. */
const WORDS = 2_000;
const WITH = 300;
const ANSWER = 300;
const FAILED = 900;
const THOUGHT = 300;
/** Characters of each field of a row opened whole: past it, the transcript is saved to a file. */
const WHOLE = 30_000;
/** The rows shown each side of an opened one. */
const BESIDE = 3;
/** The chunks (1 MiB each) one search reads, and what it answers with at most. */
const FIND_CHUNKS = 4;
const HITS = 20;
/** Characters each side of what was found. */
const AROUND = 120;

/** Its subrequests at most: a search's chunks. */
export const BOUNDS = { conversation: FIND_CHUNKS } as const;

/** A row and the byte its line starts at, which never changes. An answer whose call is on an earlier page is a row of its own. */
interface Placed {
  readonly place: number;
  readonly row: Row | ({ readonly kind: "answer" } & Answer);
}

function placed(chunk: Chunk, { subagent }: Read): readonly Placed[] {
  const { rows, answers, starts } = parse(chunk.text, 1, new Map(), chunk.from);
  const at = (n: number): number => starts[n - 1] ?? chunk.from;
  const own = subagent === true ? subagentsRows(rows) : rows;
  return [...own, ...answers.map((a) => ({ kind: "answer" as const, ...a }))]
    .toSorted((x, y) => x.n - y.n)
    .map((row) => ({ place: at(row.n), row }));
}

/** Text to at most `most` characters, never through a surrogate pair, and its whole length where it was cut. */
function cutTo(text: string, most: number): [string, number | null] {
  if (text.length <= most) return [text, null];
  const end = /[\uD800-\uDBFF]/.test(text.charAt(most - 1)) ? most - 1 : most;
  return [text.slice(0, end) + "…", text.length];
}

/** What a row says, as the answer has it: `cut` names each field that's shorter than it was, with how long it was. */
function shaped(
  { place, row }: Placed,
  whole: boolean,
  /** The page ends before what came after it: a call with no answer here may have one there. */
  ends: "at-the-end" | "before-more",
): Record<string, unknown> {
  const cut: Record<string, number> = {};
  const said = (field: string, text: string, most: number): string => {
    const [shown, was] = cutTo(text, whole ? WHOLE : most);
    if (was !== null) cut[field] = was;
    return shown;
  };
  const answered = (a: {
    readonly name: string;
    readonly error: boolean;
    readonly result: string | null;
    readonly pictures: readonly { readonly id: string | null }[];
  }): Record<string, unknown> => {
    const ended = endedAs(a);
    return {
      answer:
        a.result === null
          ? null
          : said("answer", a.result, ended === null ? ANSWER : FAILED),
      ...(ended === null ? {} : { ended }),
      ...(a.pictures.length === 0
        ? {}
        : { pictures: a.pictures.map((p) => p.id) }),
    };
  };
  const words = (): Record<string, unknown> => {
    switch (row.kind) {
      case "brief":
        return {
          by: row.by,
          again: row.again,
          goal: row.goal === null ? null : said("goal", row.goal, WORDS),
          text: said("text", row.text, WORDS),
        };
      case "delivery":
        return {
          delivery: row.id,
          parts: row.parts.map((p, i) =>
            p.kind === "message"
              ? {
                  from: p.from,
                  who: p.who,
                  text: said("parts." + String(i), p.text, WORDS),
                }
              : {
                  about: p.text,
                  url: p.href,
                  ...(p.quote === undefined
                    ? {}
                    : { quote: said("parts." + String(i), p.quote, WORDS) }),
                },
          ),
        };
      case "tool":
        return {
          tool: row.name,
          with: whole
            ? said("with", row.input, WITH)
            : said("with", row.what, WITH),
          ...answered(row),
          // What it did itself is read with this.
          ...(SUBAGENT_TOOLS.includes(row.name) ? { subagent: row.id } : {}),
          ...(row.result === null
            ? {
                no_answer:
                  ends === "at-the-end" ? "none yet" : "after this page",
              }
            : {}),
        };
      case "answer":
        // Its call is on an earlier page.
        return { call: "earlier", ...answered({ ...row, name: "" }) };
      case "back":
        return {
          text: "Its machine stopped here, and came back with an older copy of the conversation: the agent may not remember what's above.",
          remembers_to: iso(row.to),
        };
      case "thought":
        return { text: said("text", row.text, THOUGHT) };
      case "githost":
      case "goal":
      case "told":
      case "said":
      case "note":
        return { text: said("text", row.text, WORDS) };
    }
  };
  const says = words();
  return {
    place,
    at: iso(row.at),
    kind: row.kind,
    ...says,
    ...(Object.keys(cut).length === 0 ? {} : { cut }),
  };
}

type Shaped = ReturnType<typeof shaped>;

/**
 * As many of `rows` as a page holds, one line at least: from the start, or the end. A line may hold several rows (words,
 * then a call), and a page goes on from a line's start, so they stay together.
 */
function fit(
  rows: readonly Shaped[],
  limit: number,
  end: "first" | "last",
): readonly Shaped[] {
  const inOrder = end === "first" ? rows : rows.toReversed();
  let room = ROOM;
  const held: Shaped[] = [];
  for (const r of inOrder) {
    room -= JSON.stringify(r).length;
    const last = held.at(-1);
    if (
      last !== undefined &&
      last["place"] !== r["place"] &&
      (room < 0 || held.length >= limit)
    )
      break;
    held.push(r);
  }
  return end === "first" ? held : held.toReversed();
}

/** Where a page goes on: back with `before`, and on with `from`, which at the end so far is where new rows will be. */
interface Sides {
  readonly earlier: {
    readonly before: number;
    /** How many rows were read and not shown; with `more`, there are others before those. */
    readonly rows?: number;
    readonly more: boolean;
  } | null;
  readonly later: { readonly from: number; readonly more: boolean };
}

/** The page that ends where `chunk` does. */
function lastOf(read: Read, chunk: Chunk, limit: number, atEnd: boolean) {
  const all = placed(chunk, read).map((p) =>
    shaped(p, false, atEnd ? "at-the-end" : "before-more"),
  );
  const rows = fit(all, limit, "last");
  const left = all.length - rows.length;
  const first = rows[0]?.["place"] as number | undefined;
  const sides: Sides = {
    earlier:
      left > 0 && first !== undefined
        ? { before: first, rows: left, more: chunk.before !== null }
        : chunk.before !== null
          ? { before: chunk.before, more: true }
          : null,
    later: { from: chunk.end, more: !atEnd },
  };
  return { rows, ...sides, complete: chunk.final && atEnd };
}

/** The page that starts where `chunk` does, or at the first row from `since` on. */
function firstOf(
  read: Read,
  chunk: Chunk,
  limit: number,
  since: number | undefined,
) {
  const every = placed(chunk, read);
  const start =
    since === undefined
      ? 0
      : every.findIndex(({ row }) => row.at !== null && row.at >= since);
  const atEnd = chunk.next === null;
  const all = (start === -1 ? [] : every.slice(start)).map((p) =>
    shaped(p, false, atEnd ? "at-the-end" : "before-more"),
  );
  const rows = fit(all, limit, "first");
  const after = all[rows.length]?.["place"] as number | undefined;
  const first = (rows[0]?.["place"] as number | undefined) ?? chunk.end;
  const sides: Sides = {
    earlier:
      first > chunk.from || chunk.before !== null
        ? { before: first, more: true }
        : null,
    later: { from: after ?? chunk.end, more: after !== undefined || !atEnd },
  };
  return {
    rows,
    ...sides,
    complete: chunk.final && atEnd && after === undefined,
  };
}

/** Everything in a row somebody may search for, by the field it's in. */
function searched({ row }: Placed): readonly (readonly [string, string])[] {
  switch (row.kind) {
    case "tool":
      return [
        ["with", row.name + " " + row.input],
        ["answer", row.result ?? ""],
      ];
    case "answer":
      return [["answer", row.result]];
    case "brief":
      return [
        ["goal", row.goal ?? ""],
        ["text", row.text],
      ];
    case "delivery":
      return row.parts.map((p) => [
        "parts",
        p.kind === "message"
          ? p.from + ": " + p.text
          : p.text + " " + (p.quote ?? ""),
      ]);
    case "back":
      return [];
    default:
      return [["text", row.text]];
  }
}

/** Where `find` is in a row: the words around it; null where it isn't. */
function hitOf(p: Placed, find: string): Shaped | null {
  for (const [field, text] of searched(p)) {
    const at = text.toLowerCase().indexOf(find);
    if (at === -1) continue;
    const from = Math.max(0, at - AROUND);
    const to = at + find.length + AROUND;
    return {
      place: p.place,
      at: iso(p.row.at),
      kind: p.row.kind,
      ...(p.row.kind === "tool" ? { tool: p.row.name } : {}),
      in: field,
      found:
        (from > 0 ? "…" : "") +
        text.slice(from, to) +
        (to < text.length ? "…" : ""),
    };
  }
  return null;
}

/** Rows with `find`, newest first: at most FIND_CHUNKS reads back. */
async function search(read: Read, find: string, before: number | undefined) {
  const wanted = find.trim().toLowerCase();
  if (wanted.length < 2) throw invalid("find: two characters or more");
  const found: Shaped[] = [];
  let back = before;
  let to: string | null = null;
  for (let i = 0; i < FIND_CHUNKS; i++) {
    const chunk = chunkOf(
      await read(back === undefined ? { latest: true } : { before: back }),
    );
    for (const p of placed(chunk, read).toReversed()) {
      to = iso(p.row.at) ?? to;
      // Full: this line's other rows are in it, and what's before them is still to be searched.
      if (found.length >= HITS && found.at(-1)?.["place"] !== p.place)
        return {
          found,
          searched_back_to: to,
          earlier: { before: Number(found.at(-1)?.["place"]), more: true },
        };
      const hit = hitOf(p, wanted);
      if (hit !== null) found.push(hit);
    }
    if (chunk.before === null)
      return { found, searched_back_to: to, earlier: null };
    back = chunk.before;
  }
  return {
    found,
    searched_back_to: to,
    earlier: { before: back ?? 0, more: true },
  };
}

/** One line whole, by its place, with the rows either side of it: 2 reads. */
async function opened(read: Read, place: number) {
  const [here, earlier] = await Promise.all([
    read({ from: place }),
    read({ before: place }),
  ]);
  const chunk = chunkOf(here);
  const rows = placed(chunk, read);
  const ends = chunk.next === null ? "at-the-end" : "before-more";
  const these = rows.filter((p) => p.place === place);
  if (these.length === 0)
    throw invalid(
      "open: nothing starts at " +
        String(place) +
        " (a row's `place`, as an answer gave it)",
    );
  const short = (p: Placed) => shaped(p, false, ends);
  return {
    before_it: placed(chunkOf(earlier), read)
      .slice(-BESIDE)
      .map((p) => shaped(p, false, "before-more")),
    rows: these.map((p) => shaped(p, true, ends)),
    after_it: rows
      .filter((p) => p.place > place)
      .slice(0, BESIDE)
      .map(short),
  };
}

/** What `conversation` answers. */
export type Conversation = Awaited<ReturnType<typeof conversation>>;

/**
 * A session's conversation, oldest row first: the newest page of it, or the page before or from a place or a
 * moment; one row whole with those beside it; or the rows with some words. At most BOUNDS.conversation reads.
 */
export async function conversation(read: Read, asked: Asked) {
  const { before, from, at, open, find } = asked;
  const ways = [from, at, open, find ?? before].filter((x) => x !== undefined);
  if (ways.length > 1)
    throw invalid("one of before, from, at, open or find (with before)");
  const limit = Math.min(asked.limit ?? ROWS, MAX_ROWS);
  if (find !== undefined) return await search(read, find, before);
  if (open !== undefined) return await opened(read, open);
  if (from !== undefined)
    return firstOf(read, chunkOf(await read({ from })), limit, undefined);
  if (at !== undefined) {
    const near = chunkOf(await read({ at }));
    const there = firstOf(read, near, limit, at);
    // It starts a little before the moment, and in many small pieces can end before it too: the next has it.
    return there.rows.length > 0 || near.next === null
      ? there
      : firstOf(read, chunkOf(await read({ from: near.next })), limit, at);
  }
  if (before !== undefined)
    return lastOf(read, chunkOf(await read({ before })), limit, false);
  const latest = chunkOf(await read({ latest: true }));
  return lastOf(read, latest, limit, latest.next === null);
}
