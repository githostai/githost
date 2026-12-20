// A segment of the event log restored (githost#197): the log past its 90-day window lies in R2, one
// JSONL object a page (events/events-window.ts), and an export carries those objects under the
// `{key}/events/` prefix. Its lines are repo_events rows, which name accounts and repositories by the
// source instance's ids, so a segment can't go into R2 as it came: each line is rewritten as the
// restore rewrites a repo_events row (restore-remap.ts remapRow), with the same ids map. RepoService
// does the rewriting, so the bytes never pass through the Domain. It first reads which accounts the
// segment names (accountsOf), then asks the Domain for those only (POST …/:id/segment), then
// rewrites (rewriteSegment).
import type { IdKind } from "./export.ts";
import { remapRow, type Remap } from "./restore-remap.ts";

/** The manifest prefix the segments lie under. */
const SEGMENT_PREFIX = "{key}/events/";

/** The most a segment sent whole may be: a page of SEGMENT_ROWS rows, read whole and rewritten. */
const SEGMENT_BYTES = 16 << 20;

/** Whether a manifest path is a segment of the log. */
function isSegmentPath(path: string): boolean {
  return path.startsWith(SEGMENT_PREFIX);
}

/** A segment's line by repo_events' column, as moveExpired writes it: each JSON field and its column. */
const FIELDS: readonly (readonly [field: string, column: string])[] = [
  ["seq", "seq"],
  ["type", "type"],
  ["actorId", "actor_id"],
  ["actorOwnerId", "actor_owner_id"],
  ["subjectKind", "subject_kind"],
  ["subjectId", "subject_id"],
  ["payload", "payload"],
  ["mentions", "mentions"],
  ["at", "at"],
  ["tenantId", "tenant_id"],
  ["epoch", "epoch"],
];
const COLUMNS = FIELDS.map(([, c]) => c);
/** The columns a segment's line holds as JSON values, which a row holds as text. */
const JSON_FIELDS = new Set(["payload", "mentions"]);

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Its lines as repo_events rows, in COLUMNS order. 400-worthy text throws, saying which line. */
function rowsOf(text: string): unknown[][] {
  const rows: unknown[][] = [];
  const lines = text.split("\n");
  for (const [i, line] of lines.entries()) {
    if (line === "") continue;
    let v: unknown;
    try {
      v = JSON.parse(line);
    } catch {
      throw new Error(`line ${String(i + 1)} isn't JSON`);
    }
    if (!isObject(v)) throw new Error(`line ${String(i + 1)} isn't an event`);
    const line_ = v;
    rows.push(
      FIELDS.map(([field]) => {
        const x = line_[field] ?? null;
        return JSON_FIELDS.has(field) && x !== null ? JSON.stringify(x) : x;
      }),
    );
  }
  return rows;
}

/** A row back as a segment's line. */
function lineOf(row: readonly unknown[]): string {
  const out: Record<string, unknown> = {};
  for (const [i, [field]] of FIELDS.entries()) {
    const x = row[i] ?? null;
    out[field] =
      JSON_FIELDS.has(field) && typeof x === "string"
        ? (JSON.parse(x) as unknown)
        : x;
  }
  return JSON.stringify(out);
}

/** Every account id the segment's rows name, as the restore's remap of repo_events would read them. */
function accountsOf(
  text: string,
  ids: Readonly<Record<string, IdKind>>,
): number[] {
  const seen = new Set<number>();
  const reading: Remap = {
    account: (n) => {
      seen.add(n);
      return n;
    },
    sourceRepo: 0,
    targetRepo: 0,
  };
  for (const row of rowsOf(text))
    remapRow(reading, "repo_events", COLUMNS, ids, row);
  return [...seen];
}

/** The segment with every row rewritten for this instance, as a staged repo_events row is. */
function rewriteSegment(
  text: string,
  remap: Remap,
  ids: Readonly<Record<string, IdKind>>,
): string {
  const lines: string[] = [];
  for (const row of rowsOf(text)) {
    const out = remapRow(remap, "repo_events", COLUMNS, ids, row);
    if (out !== undefined) lines.push(lineOf(out));
  }
  return lines.length === 0 ? "" : lines.join("\n") + "\n";
}

export {
  SEGMENT_BYTES,
  SEGMENT_PREFIX,
  accountsOf,
  isSegmentPath,
  rewriteSegment,
};
