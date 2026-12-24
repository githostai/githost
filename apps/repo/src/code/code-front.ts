// The front page's answers, kept in the repository itself (githost#796): what the engine said of the
// default branch's latest commit for the README, the root's files, each one's last commit and the
// latest commit. Opening a repository then needs no engine, however long ago anybody last did. The
// engine sleeps after two idle minutes, and its start alone is one to three seconds.
//
// - In place of the code cache (code-cache.ts), whose values end after a day: these rows are replaced,
//   so they need no end. A repack leaves them be, since a branch's latest commit is always stored.
// - Given only where the engine would be asked (code-ops.ts engine), after can() has let the caller
//   read, for a commit a ref named: one named by its id carries the check for that (`readable`), and
//   is another read. The row has every param of its read and its version (code-cache.ts), and must match both.
// - Worked out (code/front, code-actor.ts) once the branch has been quiet for FRONT_QUIET_MS, while the
//   engine that took the push is still awake. A branch that keeps moving keeps its engine awake, which
//   answers meanwhile, and writes one queue row a push. A read of the latest commit that finds nothing
//   kept fills its own row, as after a change to its version.
// - A removal deletes them all in its own transaction (packs/removal-ops.ts release).
// - The README is kept with a mark in place of each link's address, and each reader's own go in as it's
//   given: a renamed repository, or an address typed in other letters, has the same README.
// - "No README" is kept, the one refusal that is: it's as true of a commit as a README would be, and
//   without it a repository that has none would ask the engine at every view.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import migration0001 from "../../migrations/code/0001-front.sql";
import type * as Engine from "../repo/engine-port.ts";
import { MAX_VALUE, settled, versionOf } from "./code-cache.ts";

const migrations: readonly Migration[] = [
  { aspect: "code", version: 1, name: "front", sql: migration0001 },
];

interface FrontMessage {
  readonly type: "code/front";
}

/**
 * How long the branch is quiet before its answers are worked out. A burst of pushes is one, and the engine that took
 * them is still awake. Not longer: asking starts its two idle minutes again, so each push keeps it up this much more.
 */
const FRONT_QUIET_MS = 10_000;

/** Most entries `tree` lists (code-ops.ts TREE_MAX): what the page asks for. */
const TREE_MAX = 10_000;

/** The front page's reads, by the engine's action. */
type FrontAction = "readme" | "tree" | "tree-commits" | "log";

/**
 * The marks a kept README has where a link's address goes. No document can hold its own: their nonce is made after it,
 * for this one filling, and kept in the row.
 */
interface Marks {
  readonly blob: string;
  readonly tree: string;
  readonly raw: string;
}

const marksOf = (nonce: string): Marks => ({
  blob: `front-${nonce}-b:{path}:`,
  tree: `front-${nonce}-t:{path}:`,
  raw: `front-${nonce}-r:{path}:`,
});

/** Each read's params at `commit`, as a front page's own come to the engine. */
function frontReads(
  commit: string,
  nonce: string,
): readonly { readonly action: FrontAction; readonly params: Engine.Params }[] {
  return [
    {
      action: "readme",
      params: { commit, path: "", file: true, links: { ...marksOf(nonce) } },
    },
    {
      action: "tree",
      params: { commit, path: "", recursive: false, limit: TREE_MAX },
    },
    { action: "tree-commits", params: { commit, path: "" } },
    { action: "log", params: { start: [commit], limit: 1, after: null } },
  ];
}

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** `links` when it's all three addresses, as every page's are. */
function linksOf(v: unknown): Marks | undefined {
  if (!isRecord(v)) return undefined;
  const { blob, tree, raw } = v;
  return typeof blob === "string" &&
    typeof tree === "string" &&
    typeof raw === "string" &&
    Object.keys(v).length === 3
    ? { blob, tree, raw }
    : undefined;
}

/** A front page's read, as an engine call asks it. */
interface Asked {
  readonly action: FrontAction;
  readonly commit: string;
  readonly params: Engine.Params;
  /** Every param of it (keyOf). */
  readonly key: string;
  /** The README's: where this reader's links go. */
  readonly links: Marks | undefined;
}

/** A read's params as its row keeps them: in one order, and a README's links as marks, which every reader's become. */
const keyOf = (params: Engine.Params): string =>
  JSON.stringify(
    sorted("links" in params ? { ...params, links: marksOf("") } : params),
  );

/** The front page's read these params are, or undefined for any other read. */
function askedOf(action: string, params: Engine.Params): Asked | undefined {
  const start: unknown = params["start"];
  const commit: unknown =
    action === "log" && Array.isArray(start) ? start[0] : params["commit"];
  if (typeof commit !== "string") return undefined;
  const links = action === "readme" ? linksOf(params["links"]) : undefined;
  if (action === "readme" && links === undefined) return undefined;
  // Every param, so one added to a read (a check, a filter) is another read.
  const key = keyOf(params);
  const front = frontReads(commit, "").find(
    (r) => r.action === action && keyOf(r.params) === key,
  );
  return front === undefined
    ? undefined
    : { action: front.action, commit, params, key, links };
}

const sorted = (v: unknown): unknown =>
  isRecord(v)
    ? Object.entries(v)
        .map(([k, x]): readonly [string, unknown] => [k, sorted(x)])
        .sort(([a], [b]) => (a < b ? -1 : 1))
    : v;

const escaped = (s: string): string =>
  s.replaceAll("&", "&amp;").replaceAll('"', "&quot;");

/** A kept README's `html` with `links` where its own marks are: a link's kind, and its path as the engine percent-encoded it. */
function linked(html: string, nonce: string, links: Marks): string {
  const mark = new RegExp(
    `front-${nonce}-([btr]):([A-Za-z0-9\\-._~/%]*):`,
    "g",
  );
  return html.replaceAll(mark, (_, kind: string, path: string) => {
    const to =
      kind === "b" ? links.blob : kind === "t" ? links.tree : links.raw;
    return to.split("{path}").map(escaped).join(path);
  });
}

type FrontRow = {
  readonly params: string;
  readonly nonce: string;
  readonly version: number;
  readonly answer: string | null;
};

function selectRow(sql: SqlStorage, action: FrontAction): FrontRow | undefined {
  return sql
    .exec<FrontRow>(
      "SELECT params, nonce, version, answer FROM code_front WHERE action = ?",
      action,
    )
    .toArray()[0];
}

/**
 * What's kept for `asked`: `held` says there's a row for it, `answer` what it holds (absent for one that
 * isn't kept, which the engine answers).
 */
function kept<T>(
  sql: SqlStorage,
  asked: Asked,
): { readonly held: boolean; readonly answer?: Engine.Answer<T> | undefined } {
  const row = selectRow(sql, asked.action);
  if (
    row === undefined ||
    row.params !== asked.key ||
    row.version !== versionOf(asked.action)
  )
    return { held: false };
  if (row.answer === null) return { held: true };
  // Written by `fill`, from the engine's answer as its caller types it.
  return {
    held: true,
    answer: given(JSON.parse(row.answer) as Engine.Answer<T>, row.nonce, asked),
  };
}

/** An answer with this reader's own links, where it's a README's. */
function given<T>(
  answer: Engine.Answer<T>,
  nonce: string,
  asked: Asked,
): Engine.Answer<T> {
  if (!answer.ok || asked.links === undefined) return answer;
  const { value } = answer;
  if (!isRecord(value) || typeof value["html"] !== "string") return answer;
  return {
    ...answer,
    value: { ...value, html: linked(value["html"], nonce, asked.links) },
  };
}

/** Whether a refusal is one to give again: that there's no README at this commit. */
const noReadme = (action: FrontAction, answer: Engine.Answer<unknown>) =>
  !answer.ok &&
  action === "readme" &&
  answer.status === 404 &&
  answer.message.startsWith("README");

/**
 * The engine's answer to `asked`, kept in place of its action's row. Any other refusal, or an answer
 * that will be fuller next time, keeps nothing; one past MAX_VALUE leaves the row empty, and the code
 * cache has its reads. Nor is anything kept once `tip`, the default branch's commit now, is another:
 * a removal can end while the engine answers, and what it took away must not be written after it.
 */
async function fill<T>(
  sql: SqlStorage,
  asked: Asked,
  tip: () => string | undefined,
  ask: (params: Engine.Params) => Promise<Engine.Answer<T>>,
): Promise<Engine.Answer<T>> {
  const nonce = crypto.randomUUID().replaceAll("-", "");
  const answered = await ask(
    asked.links === undefined
      ? asked.params
      : { ...asked.params, links: { ...marksOf(nonce) } },
  );
  const { value, late } = answered.ok
    ? settled(answered.value)
    : { value: undefined, late: false };
  const answer =
    answered.ok && value !== undefined ? { ...answered, value } : answered;
  if (
    (answer.ok ? !late : noReadme(asked.action, answer)) &&
    tip() === asked.commit
  ) {
    const body = JSON.stringify(answer);
    sql.exec(
      "INSERT INTO code_front (action, params, nonce, version, answer) VALUES (?1, ?2, ?3, ?4, ?5) " +
        "ON CONFLICT (action) DO UPDATE SET params = ?2, nonce = ?3, version = ?4, answer = ?5",
      asked.action,
      asked.key,
      nonce,
      versionOf(asked.action),
      new TextEncoder().encode(body).length <= MAX_VALUE ? body : null,
    );
  }
  return given(answer, nonce, asked);
}

/** The page's reads at `commit` that nothing is kept for. */
function missing(sql: SqlStorage, commit: string): readonly Asked[] {
  return frontReads(commit, "").flatMap((r) => {
    const asked = askedOf(r.action, r.params);
    return asked === undefined || kept(sql, asked).held ? [] : [asked];
  });
}

/** Delete all that's kept: a removal's, in its transaction, as what they show may be what's removed. */
function dropAll(sql: SqlStorage): void {
  sql.exec("DELETE FROM code_front");
}

/** The default branch moved, or is another, in that change's transaction: its answers once it's quiet. */
function noteTip(sql: SqlStorage, now: number): void {
  QueueSql.replace<FrontMessage>(
    sql,
    { type: "code/front" },
    {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled: now + FRONT_QUIET_MS,
    },
  );
}

export type { Asked, FrontAction, FrontMessage as Message };
export {
  FRONT_QUIET_MS,
  TREE_MAX,
  askedOf,
  dropAll,
  fill,
  kept,
  migrations,
  missing,
  noteTip,
};
