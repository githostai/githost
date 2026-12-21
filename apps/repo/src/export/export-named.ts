// Which accounts an export's rows name inside their JSON, so its `people` list everyone by login:
// an issue's assignee in its event, a mention, a comment's readers. Read by each column's shape
// (JSON_SHAPES), never guessed.

/** What no account's id is: an account that's gone (rendered "ghost"). */
const GHOST_ID = 0;

/** Keys whose number is an account id, wherever they sit in a JSON value. */
const ACCOUNT_KEYS = new Set([
  // A deleted issue's row as it was (issues_hidden.row), by the issues table's own column names.
  "author_id",
  "author_owner_id",
  "closed_by_id",
  "closed_by_owner_id",
  "accountId",
  "ownerId",
  "agentId",
  "byId",
  "from",
  "to",
  "assignee",
  "reviewer",
  "closedById",
  "closedByOwnerId",
  "resolvedById",
  "resolvedByOwnerId",
]);
/** Keys whose array of numbers is account ids. */
const ACCOUNT_LIST_KEYS = new Set(["bypass", "accounts", "mentions"]);

/** How a JSON column holds account ids. */
type Shape =
  /** An array of account ids, or null. */
  | "accounts"
  /** An object keyed by account id. */
  | "keyed"
  /** Any JSON: ids under the keys above, at any depth. */
  | "walk"
  /** An array of team ids, which name no account. */
  | "teams";

/**
 * Every JSON column of an exported table that embeds ids, by its shape (export-tables.ts JSON_IDS
 * says what each holds). A test checks this names every JSON_IDS column but the text ones
 * (watches_versions.thing_id, packs.key and merged).
 */
const JSON_SHAPES: Readonly<Record<string, Readonly<Record<string, Shape>>>> = {
  acts: { chain: "accounts" },
  ci_runs: { approvers: "accounts" },
  repo_events: { payload: "walk", mentions: "accounts" },
  issue_events: { data: "walk" },
  issue_comments: { reach: "keyed" },
  issues_versions: { prior: "walk" },
  issues_hidden: { row: "walk" },
  pulls: { waiting_on: "walk" },
  reviews: {
    teams: "teams",
    reach: "keyed",
  },
  review_comments: { reach: "keyed" },
  pulls_versions: { prior: "walk" },
  merge_versions: { prior: "walk" },
  protection: { rule: "walk" },
};

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const numbers = (v: readonly unknown[]): number[] =>
  v.filter((x) => typeof x === "number");

/** Every account id under a known key in `v`, at any depth. */
function walk(v: unknown): number[] {
  if (Array.isArray(v)) return v.flatMap(walk);
  if (!isObject(v)) return [];
  return Object.entries(v).flatMap(([k, x]) => {
    if (typeof x === "number") return ACCOUNT_KEYS.has(k) ? [x] : [];
    if (Array.isArray(x) && ACCOUNT_LIST_KEYS.has(k)) return numbers(x);
    return walk(x);
  });
}

function parse(text: string): unknown {
  try {
    const v: unknown = JSON.parse(text);
    return v;
  } catch {
    return undefined;
  }
}

/** The account ids a JSON column's text holds, by its shape; none for text that isn't JSON. */
function accountsIn(shape: Shape, text: string): number[] {
  const v = parse(text);
  switch (shape) {
    case "accounts":
      return Array.isArray(v) ? numbers(v) : [];
    case "keyed":
      return isObject(v)
        ? Object.keys(v)
            .filter((k) => /^\d+$/.test(k))
            .map(Number)
        : [];
    case "teams":
      return [];
    case "walk":
      return walk(v);
  }
}

/** An event of the log, as far as it names accounts: its JSON columns as the text they hold. */
interface NamingEvent {
  readonly actorId: number | null;
  readonly actorOwnerId: number | null;
  readonly subjectKind: string;
  readonly subjectId: string;
  readonly payload: string;
  readonly mentions: string | null;
}

/** Every account `events` name, once each: a segment's `people` (events/events-window.ts). */
function accountsOfEvents(events: readonly NamingEvent[]): number[] {
  const ids = new Set<number>();
  for (const e of events) {
    if (e.actorId !== null) ids.add(e.actorId);
    if (e.actorOwnerId !== null) ids.add(e.actorOwnerId);
    // A collaborator's change is about an account.
    if (e.subjectKind === "member") {
      const id = Number(e.subjectId);
      if (Number.isSafeInteger(id)) ids.add(id);
    }
    for (const id of accountsIn("walk", e.payload)) ids.add(id);
    if (e.mentions !== null)
      for (const id of accountsIn("accounts", e.mentions)) ids.add(id);
  }
  return [...ids];
}

export { GHOST_ID, JSON_SHAPES, accountsIn, accountsOfEvents };
