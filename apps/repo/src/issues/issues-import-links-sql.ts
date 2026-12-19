// What issues-import-links.ts reads and changes: every text someone wrote on an issue or a pull request,
// a page of one table at a time.
import type { SqlStorage } from "@cloudflare/workers-types";

/** Descriptions, comments on the conversation, reviews, and comments on lines of a diff. */
const TEXTS = ["issues", "comments", "reviews", "review-comments"] as const;
type ImportLinksTexts = (typeof TEXTS)[number];

/** What's read, in order. */
const PARTS = [...TEXTS, "statuses"] as const;
type ImportLinksPart = (typeof PARTS)[number];

/** Where a call starts: a part, after one of its rows. */
interface ImportLinksFrom {
  readonly part: ImportLinksPart;
  readonly after: number;
}

/** How many texts changed, and the next call's body: null when all are done. */
interface ImportLinks {
  readonly changed: number;
  readonly next: ImportLinksFrom | null;
}

const START: ImportLinksFrom = { part: PARTS[0], after: 0 };

/** Each part's table and its key. */
const TABLES: Readonly<
  Record<ImportLinksTexts, { readonly table: string; readonly key: string }>
> = {
  issues: { table: "issues", key: "number" },
  comments: { table: "issue_comments", key: "comment_id" },
  reviews: { table: "reviews", key: "review_id" },
  "review-comments": { table: "review_comments", key: "comment_id" },
};

type TextRow = {
  readonly id: number;
  /** Its issue or pull request. */
  readonly number: number;
  readonly text: string;
};

/** The `limit` after `after`, by id: one range of the table's key. */
function selectTexts(
  sql: SqlStorage,
  part: ImportLinksTexts,
  after: number,
  limit: number,
): readonly TextRow[] {
  const { table, key } = TABLES[part];
  return sql
    .exec<TextRow>(
      `SELECT ${key} AS id, number, body AS text FROM ${table} WHERE ${key} > ? ORDER BY ${key} LIMIT ?`,
      after,
      limit,
    )
    .toArray();
}

/** Its text, with its version and its issue's moved on, which their ETags are made from. */
function updateText(
  sql: SqlStorage,
  part: ImportLinksTexts,
  { id, number, text }: TextRow,
): void {
  const { table, key } = TABLES[part];
  sql.exec(
    `UPDATE ${table} SET body = ?, version = version + 1 WHERE ${key} = ?`,
    text,
    id,
  );
  if (part !== "issues")
    sql.exec(
      "UPDATE issues SET version = version + 1 WHERE number = ?",
      number,
    );
}

export type {
  ImportLinks as Links,
  ImportLinksFrom as From,
  ImportLinksTexts as Texts,
};
export { PARTS, START, TEXTS, selectTexts, updateText };
