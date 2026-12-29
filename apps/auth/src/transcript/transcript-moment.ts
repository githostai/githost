// Where in a transcript a moment is (githost/githost#801), so a reader can open a long one there.
//
// Its lines say when each was written, and follow one another, so the place is found by halving what's
// left: each step reads a little of the middle, up to the first whole line that has a time. Nothing is
// kept for it, so it works on every transcript there is. READS bounds it, whatever the length.
import type { R2Bucket, SqlStorage } from "@cloudflare/workers-types";
import * as Transcript from "./transcript.ts";
import * as TranscriptSql from "./transcript-sql.ts";

/**
 * Near enough: a page from LEAD before here (PAGE_BYTES) has the moment in it, or, where that's in more pieces than
 * the looks left it to read (PAGE_PARTS), the page after it has.
 */
const NEAR = 256 << 10;
/** How much of what led there comes before it, at least, where there's that much. */
const LEAD = 128 << 10;
/** What one look reads first: most lines are far shorter. */
const LOOK = 64 << 10;
/**
 * R2 reads at most. MAX_BYTES halves to NEAR in 11 looks, a look at a long line takes a second read, and the
 * last goes back by LEAD.
 * Out of reads, it answers the nearest place it knows to be before the moment.
 */
const READS = 15;
const NEWLINE = 10;

/** When a transcript's line was written; undefined where it doesn't say. */
function writtenAt(line: string): number | undefined {
  if (!line.includes('"timestamp"')) return undefined;
  let entry: unknown;
  try {
    entry = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof entry !== "object" || entry === null) return undefined;
  const text: unknown = Reflect.get(entry, "timestamp");
  const at = typeof text === "string" ? Date.parse(text) : Number.NaN;
  return Number.isNaN(at) ? undefined : at;
}

/** The first whole line in `bytes` that says when it was written, past the end of the one they start in. */
function firstDated(
  bytes: Uint8Array,
): { readonly offset: number; readonly at: number } | undefined {
  let start = bytes.indexOf(NEWLINE) + 1;
  if (start === 0) return undefined;
  for (;;) {
    const end = bytes.indexOf(NEWLINE, start);
    if (end === -1) return undefined;
    const at = writtenAt(new TextDecoder().decode(bytes.subarray(start, end)));
    if (at !== undefined) return { offset: start, at };
    start = end + 1;
  }
}

/**
 * The byte a line starts at, before the first one written at `moment` or after, by some of what led there; and the R2
 * reads that took.
 */
async function byteAt(
  sql: SqlStorage,
  bucket: R2Bucket,
  t: Transcript.Val,
  moment: number,
): Promise<{ readonly from: number; readonly reads: number }> {
  let reads = 0;
  /** At most `length` bytes from `from`, as far as the part that holds it goes. */
  const read = async (from: number, length: number): Promise<Uint8Array> => {
    const part = TranscriptSql.selectPartAt(sql, t, from);
    if (part === undefined || part.start > from) return new Uint8Array();
    reads++;
    const object = await bucket.get(part.objectKey, {
      range: {
        offset: from - part.start,
        length: Math.min(length, part.start + part.length - from),
      },
    });
    return object === null
      ? new Uint8Array()
      : new Uint8Array(await object.arrayBuffer());
  };
  // `low` starts a line written before the moment, or the first kept.
  let low = t.keptFrom;
  let high = t.bytes;
  while (high - low > NEAR && reads < READS - 1) {
    const middle = low + Math.floor((high - low) / 2);
    let bytes = await read(middle, LOOK);
    let line = firstDated(bytes);
    if (line === undefined && bytes.length > 0 && reads < READS - 1) {
      const more = await read(middle + bytes.length, Transcript.PAGE_BYTES);
      const both = new Uint8Array(bytes.length + more.length);
      both.set(bytes);
      both.set(more, bytes.length);
      bytes = both;
      line = firstDated(bytes);
    }
    // Nothing there says when: before it is the side that can't miss the moment.
    if (line === undefined || line.at >= moment || middle + line.offset >= high)
      high = middle;
    else low = middle + line.offset;
  }
  if (low - LEAD <= t.keptFrom) return { from: t.keptFrom, reads };
  const back = low - LEAD;
  const line = (await read(back, LEAD)).indexOf(NEWLINE);
  return { from: line === -1 ? low : back + line + 1, reads };
}

export { byteAt, LEAD, NEAR, READS };
