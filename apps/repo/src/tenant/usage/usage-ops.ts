// The usage aspect's logic, run inside the payer's Tenant.
// Every function is synchronous SQL with no await, so each call is atomic in the
// object: two pushes reserving at once are handled one after the other, never interleaved.
//
// What a plan limits:
// - storage: everything kept for the payer's repositories, as each tells its total, the images it or
//   its agents put into comments in others' public repositories (countImages), plus what's reserved.
//   Refusing starts at the limit times the grace factor.
// - repositories: counted at create (a reservation with `repo` set), exact, with no grace.
// - CI seconds a monthly period (UTC). Past the limit times grace, a new dispatch is refused; a
//   running one is never stopped.
// A limit's number is where warnings start (80%, 100%). `unlimited` never refuses or warns.
// Recorded for the operator, never limited: engine seconds per push.

import { failureLine } from "@githost/lib/failure-line";
import type { SqlStorage } from "@cloudflare/workers-types";
import { HttpError, type PlanLimit } from "@githost/lib/http-error";
import * as PlanConfig from "@githost/lib/plan-config";
import { RESTORE_WINDOW_DAYS } from "@githost/lib/versions";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as DirectorySql from "../directory/directory-sql.ts";
import type * as Tenant from "../tenant.ts";
import type * as UsageActor from "./usage-actor.ts";
import * as UsageSql from "./usage-sql.ts";
import type * as Usage from "./usage.ts";
import { MAX_FETCHING } from "./usage.ts";

/**
 * A reservation not settled in this time holds nothing (a dead push's room comes back). Its row is
 * kept KEEP_MS more, so a settle later than this still finds it and counts (settle).
 */
const RESERVATION_TTL_MS = 24 * 3600_000;
/** Settle, engine and charge ids are kept this long; a repeat (a retried message) arrives within days. */
const KEEP_MS = 45 * 24 * 3600_000;
/** Rows a prune removes per table per call. */
const PRUNE_PAGE = 100;
/** Repositories the storage refusal names. */
const LARGEST = 3;

/** With no limits worked out, nothing is refused (self-host's default, with plans off). */
const NO_LIMITS: Usage.Limits = { unlimited: true, plan: "none" };

/**
 * The most repositories one account may own on this instance, whatever its plan, until a site
 * administrator raises it for that account (docs/using/limits.md). A deleted one stops counting
 * when it's deleted, and counts again if it's restored.
 */
const MAX_REPOSITORIES = 1_000;

const USES: readonly Usage.Use[] = [
  "push",
  "release-asset",
  "artifact",
  "cache-entry",
  "image",
];

const REPOS_CHANGES: readonly number[] = [-1, 0, 1];

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

/** A repository the refusal may name: its name now, under the account the refusal names, and its stored bytes. */
interface LargestRepo {
  readonly name: string;
  readonly bytes: number;
}

/** A CI notice to send through notify, once a period per level. */
interface CiNotice {
  readonly period: string;
  readonly level: 80 | 100;
}

/** Stored bytes that just crossed a level of the plan, as the notice says them. */
interface StorageCrossing {
  readonly level: 0 | 80 | 100;
  readonly used: number;
  readonly included: number;
  readonly plan: string;
}

/** What a CI charge did: the seconds applied (0 for a repeat), and the notice to send, if any. */
interface CiChargeResult {
  readonly applied: number;
  /** Whether its key was new. */
  readonly fresh: boolean;
  readonly notice: CiNotice | null;
}

// ---- periods and words ----

/** The usage period of `t`: its calendar month in UTC, "YYYY-MM". */
function periodOf(t: number): string {
  return new Date(t).toISOString().slice(0, 7);
}

/** The first instant of the month after `period`, in ms. */
function periodEnd(period: string): number {
  const [y, m] = period.split("-").map(Number);
  if (y === undefined || m === undefined)
    throw new Error("not a period: " + period);
  return Date.UTC(y, m, 1);
}

const monthName = (period: string): string =>
  MONTHS[Number(period.slice(5, 7)) - 1] ?? period;

const nextMonthDay = (period: string): string =>
  (MONTHS[new Date(periodEnd(period)).getUTCMonth()] ?? "") + " 1";

const pct = (used: number, of: number): number =>
  of > 0 ? Math.floor((used / of) * 100) : 100;

/** Where usage of `limit` is refused: the limit times the grace factor, rounded down. */
const refusedAt = (limit: number, grace: number): number =>
  Math.floor(limit * grace);

/** CI seconds as whole minutes, for people. */
const minutes = (seconds: number): number => Math.ceil(seconds / 60);

/** Bytes for people: "920 MB", "1.2 GB" (decimal units, as the plans are written). */
function formatBytes(n: number): string {
  if (n < 1e6) return String(Math.ceil(n / 1e3)) + " kB";
  if (n < 1e9)
    return (n / 1e6).toFixed(n < 1e7 ? 1 : 0).replace(/\.0$/, "") + " MB";
  return (n / 1e9).toFixed(n < 1e10 ? 2 : 1).replace(/\.?0+$/, "") + " GB";
}

/** What the refusal calls a use: a push, or an upload. */
function useWords(use: Usage.Use): string {
  switch (use) {
    case "push":
      return "push";
    case "release-asset":
      return "release asset upload";
    case "artifact":
      return "artifact upload";
    case "cache-entry":
      return "cache entry upload";
    case "image":
      return "image upload";
  }
}

/**
 * "free space by deleting … (largest: a/b 600 MB, a/c 300 MB; a deleted one counts until …), or
 * upgrade". A deleted repository is kept to be restored, and counts while it is, so the words say
 * what does free its space.
 */
function freeSpace(
  largest: readonly LargestRepo[],
  imageBytes: number,
): string {
  const big = largest
    .filter((r) => r.bytes > 0)
    .toSorted((a, b) => b.bytes - a.bytes)
    .slice(0, LARGEST);
  const list =
    big.length > 0
      ? "largest: " +
        big.map((r) => r.name + " " + formatBytes(r.bytes)).join(", ") +
        "; "
      : "";
  return (
    "free space by deleting releases, artifacts or caches you no longer need, " +
    (imageBytes > 0
      ? "images you or your agents put in comments in others' public repositories (" +
        formatBytes(imageBytes) +
        "), "
      : "") +
    "or repositories (" +
    list +
    "a deleted one counts until it's deleted for good, in " +
    String(RESTORE_WINDOW_DAYS) +
    " days or when you do it sooner), or upgrade"
  );
}

/** The payer's limits when it has some. */
type Limited = Exclude<Usage.Limits, { readonly unlimited: true }>;

/** 403 `over-limit`: the sentence for people, and the same numbers for a program. */
function overLimit(
  limits: Limited,
  message: string,
  numbers: Pick<PlanLimit, "code" | "used" | "included" | "refusedAt">,
  /** When it lifts by itself; null: it doesn't. */
  until: number | null = null,
): HttpError {
  return new HttpError({
    status: 403,
    type: "over-limit",
    message,
    planLimit: {
      ...numbers,
      account: limits.account,
      plan: limits.plan,
      setBy: "plan",
      until,
      page: limits.page,
    },
  });
}

function contract(message: string): HttpError {
  return new HttpError({ status: 400, type: "contract", message });
}

// ---- limits and meters ----

/** The payer's limits, as last worked out from PLANS (followPlan). */
function limitsOf(sql: SqlStorage): Usage.Limits {
  return UsageSql.selectLimits(sql) ?? NO_LIMITS;
}

/** Hold the payer to `limits`, under the plan it was `assigned`, from this transaction on. */
function setLimits(
  sql: SqlStorage,
  assigned: string | null,
  limits: Usage.Limits,
): Usage.Limits {
  return UsageSql.upsertLimits(sql, assigned, limits);
}

function sameLimits(a: Usage.Limits, b: Usage.Limits): boolean {
  if (a.unlimited || b.unlimited)
    return a.unlimited === b.unlimited && a.plan === b.plan;
  return (
    a.plan === b.plan &&
    a.label === b.label &&
    a.account === b.account &&
    a.page === b.page &&
    a.grace === b.grace &&
    a.storageBytes === b.storageBytes &&
    a.repoCount === b.repoCount &&
    a.ciSeconds === b.ciSeconds
  );
}

/** Whose limits followPlan works out: the payer, and the settings they come from. */
interface Payer {
  readonly env: { readonly PLANS: string; readonly PUBLIC_ORIGIN: string };
  readonly login: string;
  readonly organization: boolean;
}

/** The payer `context`'s object is; its login is "" until Account has told it. */
function payerOf(context: Tenant.Kept): Payer {
  const { env, sql, entity } = context;
  return {
    env,
    login: DirectorySql.selectAccount(sql, entity.tenantId)?.login ?? "",
    organization: entity.kind === "Organization",
  };
}

/**
 * The limits `assigned` gives the payer now; `held` when PLANS can't be read, so a mistake in it
 * neither lifts a limit nor refuses anyone more.
 */
function limitsNow(
  payer: Payer,
  assigned: string | null,
  held: Usage.Limits,
): Usage.Limits {
  let plans: PlanConfig.Plans | undefined;
  try {
    plans = PlanConfig.plansOf(payer.env);
  } catch (e) {
    console.error(
      failureLine(
        "PLANS can't be read, so accounts keep the limits they had",
        e,
      ),
    );
    return held;
  }
  return plans === undefined
    ? { unlimited: true, plan: assigned ?? NO_LIMITS.plan }
    : PlanConfig.tenantLimits(plans, assigned, {
        login: payer.login,
        organization: payer.organization,
        origin: payer.env.PUBLIC_ORIGIN,
      });
}

/**
 * Bring the payer's limits up to PLANS and its login as they are now: run as its object wakes (an
 * edited PLANS arrives with new code) and when it's renamed. Writes only what differs, and answers whether
 * anything did.
 */
function followPlan(sql: SqlStorage, payer: Payer): boolean {
  const assigned = UsageSql.selectAssigned(sql);
  const held = limitsOf(sql);
  const now = limitsNow(payer, assigned, held);
  if (sameLimits(now, held)) return false;
  UsageSql.upsertLimits(sql, assigned, now);
  return true;
}

/** Apply Account's `account/plan`: the plan's limits are in force from this transaction on. */
function assignPlan(
  sql: SqlStorage,
  payer: Payer,
  assigned: string | null,
): void {
  UsageSql.upsertLimits(
    sql,
    assigned,
    limitsNow(payer, assigned, limitsOf(sql)),
  );
}

/** What the payer uses now, reservations included. */
interface Meters {
  readonly storageBytes: number;
  readonly imageBytes: number;
  readonly reservedBytes: number;
  readonly repoCount: number;
  readonly reservedRepos: number;
  readonly ciSeconds: number;
  readonly engineSeconds: number;
  readonly period: string;
}

/** Expired reservations each reading of the meters releases before it reads their total. */
const RELEASE = 10;

/**
 * Up to `limit` reservations that expired stop holding. Past that, `usage/expired` releases the
 * rest, PRUNE_PAGE at a time, so the total never counts room nobody holds for long, and no reading
 * of the meters touches more than RELEASE of them however many uploads were in flight.
 */
function releaseExpired(sql: SqlStorage, now: number, limit: number): void {
  if (UsageSql.releaseExpired(sql, now, limit) === limit)
    QueueSql.ensure<UsageActor.Message>(
      sql,
      { type: "usage/expired" },
      { priority: Queue.PRIORITY_BACKGROUND },
    );
}

function metersOf(sql: SqlStorage, now: number): Meters {
  releaseExpired(sql, now, RELEASE);
  const totals = UsageSql.selectTotals(sql);
  const reserved = UsageSql.selectReserved(sql);
  const period = periodOf(now);
  const time = UsageSql.selectPeriod(sql, period);
  return {
    storageBytes: totals.storageBytes,
    imageBytes: totals.imageBytes,
    reservedBytes: reserved.bytes,
    repoCount: totals.repoCount,
    reservedRepos: reserved.repos,
    ciSeconds: time.ciSeconds,
    engineSeconds: time.engineSeconds,
    period,
  };
}

/** The share of a limit where its warnings start. */
const WARNS_FROM = 0.8;

const levelOf = (used: number, limit: number): 0 | 80 | 100 =>
  used >= limit ? 100 : used >= limit * WARNS_FROM ? 80 : 0;

/** The most of `limit` that warns of nothing: what only fills spare room stops there (Usage.ReserveBody.spare). */
const quietUpTo = (limit: number): number =>
  Math.max(0, Math.ceil(limit * WARNS_FROM) - 1);

/** The payer's warnings: each limit it's past 80% or 100% of. None when unlimited. */
function warningsOf(limits: Usage.Limits, m: Meters): Usage.Warning[] {
  if (limits.unlimited) return [];
  const out: Usage.Warning[] = [];
  const meters = [
    ["storage", m.storageBytes + m.reservedBytes, limits.storageBytes],
    ["repos", m.repoCount + m.reservedRepos, limits.repoCount],
    ["ci", m.ciSeconds, limits.ciSeconds],
  ] as const;
  for (const [limit, used, of] of meters) {
    const level = levelOf(used, of);
    if (level !== 0) out.push({ limit, level });
  }
  return out;
}

/**
 * What a push says while the payer's stored bytes are past 80% of its plan; undefined below. What's
 * reserved is left out: a push of undeclared length holds far more than it stores.
 */
function storageNotice(limits: Usage.Limits, used: number): string | undefined {
  if (limits.unlimited || levelOf(used, limits.storageBytes) === 0)
    return undefined;
  const at = refusedAt(limits.storageBytes, limits.grace);
  return (
    "storage " +
    formatBytes(used) +
    " of " +
    formatBytes(limits.storageBytes) +
    " (" +
    String(pct(used, limits.storageBytes)) +
    "%) on the " +
    limits.label +
    " plan. " +
    // Past where refusing starts, it says pushes are refused now, not that they would be.
    (used >= at
      ? "Pushes and uploads are refused until it's under " + formatBytes(at)
      : "Over " + formatBytes(at) + ", pushes and uploads are refused") +
    ". Free space or upgrade: " +
    limits.page
  );
}

/** Apply Account's `account/caps`: the account's repository cap, from this transaction on. */
function setRepositoryCap(sql: SqlStorage, repositories: number): number {
  return UsageSql.upsertRepositoryCap(sql, repositories);
}

/** The account's repository cap on this instance: an administrator's, or the default. */
function repositoryCap(sql: SqlStorage): number {
  return UsageSql.selectRepositoryCap(sql) ?? MAX_REPOSITORIES;
}

// ---- reserve and settle ----

function checkReserve(body: Usage.ReserveBody): void {
  if (!Number.isSafeInteger(body.repoId) || body.repoId < 1)
    throw contract("repoId must be a positive integer");
  if (!Number.isSafeInteger(body.bytes) || body.bytes < 0)
    throw contract("bytes must be a non-negative integer");
  if (!USES.includes(body.use))
    throw contract("use must be one of " + USES.join(", "));
}

/**
 * Hold room for a push or an upload of `bytes` (and a repository's slot, with `repo`), or refuse
 * it: 403 `over-limit` with the readable text, naming the largest of `largest` (the payer's
 * repositories, from the directory and `largestRepos`), read only for a refusal.
 */
function reserve(
  sql: SqlStorage,
  body: Usage.ReserveBody,
  largest: () => readonly LargestRepo[],
  now: number,
): Usage.ReserveAnswer {
  checkReserve(body);
  const limits = limitsOf(sql);
  const before = metersOf(sql, now);
  if (body.fetching === true && UsageSql.countFetching(sql) >= MAX_FETCHING)
    throw new HttpError({
      status: 409,
      type: "fetching",
      message: `${String(MAX_FETCHING)} projects are on their way to this account already`,
    });
  let bytes = body.bytes;
  // The instance's own cap holds whatever the plan says, plans off included.
  const making = body.repo === true && body.restored !== true;
  if (making) {
    const count = before.repoCount + before.reservedRepos;
    const cap = repositoryCap(sql);
    if (count >= cap)
      throw new HttpError({
        status: 422,
        type: "too_many_repositories",
        message:
          "This account owns " +
          String(count) +
          " repositories, as many as one account may on this githost. Delete one you no longer " +
          "need, or ask a site administrator to raise the limit for this account.",
      });
  }
  if (!limits.unlimited) {
    if (making) {
      const count = before.repoCount + before.reservedRepos;
      if (count >= limits.repoCount)
        throw overLimit(
          limits,
          limits.account +
            " owns " +
            String(count) +
            " repositories, as many as the " +
            limits.label +
            " plan allows. Delete one you no longer need, or upgrade.",
          {
            code: "repositories_limit",
            used: count,
            included: limits.repoCount,
            refusedAt: limits.repoCount,
          },
        );
    }
    // A create's slot alone takes no storage, nor does a push that only deletes refs; anything else
    // is refused once storage is past where refusing starts, or when its bytes would take it past.
    if (body.deletes !== true && (body.repo !== true || body.bytes > 0)) {
      const used = before.storageBytes + before.reservedBytes;
      const isSpare = body.spare === true;
      const at = isSpare
        ? quietUpTo(limits.storageBytes)
        : refusedAt(limits.storageBytes, limits.grace);
      const numbers = {
        code: "storage_limit",
        used,
        included: limits.storageBytes,
        refusedAt: at,
      } as const;
      // Past the limit is judged by what's stored and what other pushes hold, never by this push's
      // own hold (`along`), which its size answers for below. A guess is judged by what's stored
      // alone: room only held by other guesses isn't storage, and their commits settle it. What only fills spare
      // room leaves them theirs.
      const past =
        body.guess === true && !isSpare
          ? before.storageBytes
          : used - (body.along ?? 0);
      if (isSpare && past >= at)
        throw overLimit(
          limits,
          `${limits.account}'s storage is ${formatBytes(used)} of the ${formatBytes(limits.storageBytes)} the ${limits.label} plan includes, so there's no spare room for this.`,
          numbers,
        );
      if (past >= at)
        throw overLimit(
          limits,
          limits.account +
            "'s storage is " +
            formatBytes(used) +
            " of the " +
            formatBytes(limits.storageBytes) +
            " the " +
            limits.label +
            " plan includes (" +
            String(pct(used, limits.storageBytes)) +
            "%), past " +
            formatBytes(at) +
            ", so pushes and uploads are refused. To push again, " +
            freeSpace(largest(), before.imageBytes) +
            ". Nothing stored has been removed; clones, fetches and the API keep working.",
          numbers,
        );
      // A guess holds no more than what's left, maybe nothing: the commit asks for the rest with the
      // size it stored, and is refused then, in its true numbers, if it doesn't fit.
      if (body.guess === true)
        bytes = Math.max(0, Math.min(body.bytes, at - used));
      else if (used + body.bytes > at)
        throw overLimit(
          limits,
          "This " +
            useWords(body.use) +
            " would add " +
            formatBytes(body.bytes + (body.along ?? 0)) +
            " to " +
            limits.account +
            "'s " +
            formatBytes(used - (body.along ?? 0)) +
            " of storage, past " +
            formatBytes(at) +
            ", where the " +
            limits.label +
            " plan (" +
            formatBytes(limits.storageBytes) +
            ") refuses new storage. To store it, " +
            freeSpace(largest(), before.imageBytes) +
            ". Nothing of it was kept.",
          numbers,
        );
    }
  }
  const notice = storageNotice(limits, before.storageBytes);
  if (
    body.counted === true &&
    body.fetching !== true &&
    (limits.unlimited ||
      levelOf(
        before.storageBytes + before.reservedBytes + bytes,
        limits.storageBytes,
      ) === 0)
  )
    return {
      reservationId: "",
      // Nothing is held, so the commit asks for everything it stored, and `along` is nothing.
      bytes: 0,
      warnings: warningsOf(limits, before),
      notice,
    };
  const held = UsageSql.insertReservation(sql, {
    reservationId: randomId(),
    repoId: body.repoId,
    bytes,
    repo: body.repo === true,
    use: body.use,
    fetching: body.fetching === true,
    createdAt: now,
    expiresAt: now + RESERVATION_TTL_MS,
  });
  return {
    reservationId: "r" + String(held.reservationId),
    bytes,
    warnings: warningsOf(limits, metersOf(sql, now)),
    notice,
  };
}

/** A random row key, of 53 bits: never one given before. */
function randomId(): number {
  const [high = 0, low = 0] = crypto.getRandomValues(new Uint32Array(2));
  return (high >>> 11) * 2 ** 32 + low;
}

/** A reservation id's row key ("r12" → 12); undefined when it isn't one. */
function reservationKey(id: string): number | undefined {
  if (!/^r[1-9][0-9]{0,15}$/.test(id)) return undefined;
  const n = Number(id.slice(1));
  return Number.isSafeInteger(n) ? n : undefined;
}

/** 400 unless it's what a repository tells: whole bytes from 0, and the time they became that. */
function checkStored(stored: Usage.Stored): void {
  if (!Number.isSafeInteger(stored.bytes) || stored.bytes < 0)
    throw contract("stored.bytes must be a non-negative integer");
  if (!Number.isSafeInteger(stored.at) || stored.at < 0)
    throw contract("stored.at must be a time in milliseconds");
}

function checkSettle(body: Usage.SettleBody): void {
  if (!Number.isSafeInteger(body.repoId) || body.repoId < 1)
    throw contract("repoId must be a positive integer");
  if (body.stored !== undefined) checkStored(body.stored);
  if (body.repos !== undefined && !REPOS_CHANGES.includes(body.repos))
    throw contract("repos must be -1, 0 or 1");
  const names = body.repos !== undefined && body.reservationId === undefined;
  if (
    names &&
    (body.id === undefined || body.id === "" || body.id.length > 200)
  )
    throw contract("id must be a non-empty string of at most 200 characters");
}

/**
 * What a repository tells, applied: its reservation (if any) released, its bytes here set to its
 * stored total, and its slot counted or released. With `repos` left out, a reservation that held a
 * slot counts it. A deleted repository's bytes stay counted, since they're kept for a restore, until
 * it's `gone`: then all it counted is released. Answers the notice to send when the payer's stored
 * bytes just crossed 80% or 100% of its plan: once a crossing, so again only after they went back
 * under.
 *
 * What makes a repeat a no-op: a total is set, not added, and one older than the last is ignored. A
 * slot is counted once: a reservation is there until its settle takes it, and no two settles name the
 * same one, so a settle that doesn't find it was applied before; one with no reservation is recorded
 * by its `id`.
 */
function settle(
  sql: SqlStorage,
  body: Usage.SettleBody,
  now: number,
): StorageCrossing | null {
  checkSettle(body);
  const key =
    body.reservationId === undefined
      ? undefined
      : reservationKey(body.reservationId);
  const held =
    key === undefined ? undefined : UsageSql.deleteReservation(sql, key);
  const repos =
    key !== undefined
      ? held === undefined
        ? 0
        : (body.repos ?? held.repo)
      : body.repos !== undefined &&
          body.id !== undefined &&
          UsageSql.insertApplied(sql, "settle", body.id, now)
        ? body.repos
        : 0;
  const bytes =
    body.gone === true
      ? -UsageSql.deleteRepoBytes(sql, body.repoId)
      : body.stored === undefined
        ? 0
        : UsageSql.setRepoBytes(sql, body.repoId, body.stored);
  if (bytes === 0 && repos === 0) return null;
  const before = UsageSql.selectTotals(sql).storageBytes;
  return crossing(
    sql,
    before,
    UsageSql.addTotals(sql, bytes, repos).storageBytes,
  );
}

/**
 * The images this payer or its agents have in the comments of a public repository of someone
 * else's are now `bytes`: a total, so hearing it again changes nothing, and 0 once they're
 * deleted or the repository is purged. Releases the upload's reservation with it. Answers the
 * notice to send, as settle does.
 */
function countImages(
  sql: SqlStorage,
  body: Usage.ImagesBody,
): StorageCrossing | null {
  if (!Number.isSafeInteger(body.repoId) || body.repoId < 1)
    throw contract("repoId must be a positive integer");
  if (!Number.isSafeInteger(body.bytes) || body.bytes < 0)
    throw contract("bytes must be a non-negative integer");
  const key =
    body.reservationId === undefined
      ? undefined
      : reservationKey(body.reservationId);
  if (key !== undefined) UsageSql.deleteReservation(sql, key);
  const delta = body.bytes - UsageSql.selectImageBytes(sql, body.repoId);
  if (delta === 0) return null;
  UsageSql.setImageBytes(sql, body.repoId, body.bytes);
  const before = UsageSql.selectTotals(sql).storageBytes;
  return crossing(
    sql,
    before,
    UsageSql.addImageTotals(sql, delta).storageBytes,
  );
}

/**
 * The notice to send when stored bytes went from `before` to `used`: the level just crossed, or 0 when
 * they went back under one, so what its people were told is settled.
 */
function crossing(
  sql: SqlStorage,
  before: number,
  used: number,
): StorageCrossing | null {
  const limits = limitsOf(sql);
  if (limits.unlimited) return null;
  const level = levelOf(used, limits.storageBytes);
  const was = levelOf(before, limits.storageBytes);
  if (level === was) return null;
  return {
    level: level > was ? level : 0,
    used,
    included: limits.storageBytes,
    plan: limits.label,
  };
}

/** What a plan's numbers became, where they ease what its people were told. */
interface Eased {
  readonly metric: "storage" | "ci";
  readonly period: string;
  readonly used: number;
  readonly included: number | null;
  readonly plan: string;
}

/**
 * The payer's limits were `before` and just changed: the storage, and this month's CI minutes, that are
 * now under a level they were past, so what its people were told of them is settled. A CI level it's
 * under now is told again if it's crossed again. In the caller's transaction.
 */
function eased(sql: SqlStorage, before: Usage.Limits, now: number): Eased[] {
  const limits = limitsOf(sql);
  const period = periodOf(now);
  const plan = limits.unlimited ? limits.plan : limits.label;
  // A plan may limit one and not the other.
  const included = (of: number): number | null =>
    of === PlanConfig.NO_LIMIT ? null : of;
  const out: Eased[] = [];
  const { storageBytes } = UsageSql.selectTotals(sql);
  const stored = (l: Usage.Limits): number =>
    l.unlimited ? 0 : levelOf(storageBytes, l.storageBytes);
  if (stored(limits) < stored(before))
    out.push({
      metric: "storage",
      period,
      used: storageBytes,
      included: limits.unlimited ? null : included(limits.storageBytes),
      plan,
    });
  const { ciSeconds } = UsageSql.selectPeriod(sql, period);
  const level = limits.unlimited ? 0 : levelOf(ciSeconds, limits.ciSeconds);
  if (UsageSql.deleteNoticesAbove(sql, period, level))
    out.push({
      metric: "ci",
      period,
      used: Math.ceil(ciSeconds / 60),
      included:
        limits.unlimited || included(limits.ciSeconds) === null
          ? null
          : Math.ceil(limits.ciSeconds / 60),
      plan,
    });
  return out;
}

/**
 * A listed repository's stored total, as its facts bring it: set, unless a later one was heard.
 * Answers the notice to send, as settle does.
 */
function told(
  sql: SqlStorage,
  repoId: number,
  stored: Usage.Stored,
): StorageCrossing | null {
  const bytes = UsageSql.setRepoBytes(sql, repoId, stored);
  if (bytes === 0) return null;
  const before = UsageSql.selectTotals(sql).storageBytes;
  return crossing(sql, before, UsageSql.addTotals(sql, bytes, 0).storageBytes);
}

/**
 * A repository left this payer's list for good (another owner's now, or purged): it counts nothing here.
 * Answers the notice to send, as settle does.
 */
function forget(sql: SqlStorage, repoId: number): StorageCrossing | null {
  const bytes = UsageSql.deleteRepoBytes(sql, repoId);
  if (bytes === 0) return null;
  const before = UsageSql.selectTotals(sql).storageBytes;
  return crossing(sql, before, UsageSql.addTotals(sql, -bytes, 0).storageBytes);
}

/** The payer's largest repositories by stored bytes, for the directory to name. */
function largestRepos(sql: SqlStorage): UsageSql.RepoBytesRow[] {
  return UsageSql.selectLargest(sql, LARGEST);
}

// ---- CI ----

/** May a new CI dispatch start? 403 `over-limit` past the period's limit times grace. */
function ciAdmit(
  sql: SqlStorage,
  body: Usage.CiAdmitBody,
  now: number,
): Usage.CiAdmitAnswer {
  if (!Number.isSafeInteger(body.repoId) || body.repoId < 1)
    throw contract("repoId must be a positive integer");
  const refused = ciMinutesRefusal(sql, now);
  if (refused !== null) throw refused;
  return { warnings: warningsOf(limitsOf(sql), metersOf(sql, now)) };
}

/** Why no CI job may start now over the month's minutes; null when one may. A running one is never stopped. */
function ciMinutesRefusal(sql: SqlStorage, now: number): HttpError | null {
  const period = periodOf(now);
  const { ciSeconds } = UsageSql.selectPeriod(sql, period);
  return minutesRefusal(limitsOf(sql), { period, ciSeconds }, CI_WORDS);
}

/** What a refusal over the month's minutes says of what it refuses. */
interface MinutesWords {
  readonly unit: string;
  readonly refused: string;
  readonly going: string;
}

const CI_WORDS: MinutesWords = {
  unit: "CI minutes",
  refused: "no workflow job starts on githost's machines",
  going:
    "Jobs already running finish; pushes, clones and the API keep working.",
};

/** The session's cause is read from these words too (auth's ending.ts, `machine-minutes`). */
const MACHINE_WORDS: MinutesWords = {
  unit: "minutes of machine time and CI",
  refused: "no agent or codespace starts on githost's machines",
  going: "What's already running goes on, and nothing saved is lost.",
};

/**
 * Why no agent's or codespace's machine may start now over the month's minutes, which it shares with CI;
 * null when one may. One running now is never stopped for it.
 */
function machineMinutesRefusal(sql: SqlStorage, now: number): HttpError | null {
  const period = periodOf(now);
  const { ciSeconds } = UsageSql.selectPeriod(sql, period);
  return minutesRefusal(limitsOf(sql), { period, ciSeconds }, MACHINE_WORDS);
}

/** 403 `over-limit` past the period's minutes, until the next period; null within them. */
function minutesRefusal(
  limits: Usage.Limits,
  m: { readonly period: string; readonly ciSeconds: number },
  words: MinutesWords,
): HttpError | null {
  if (limits.unlimited) return null;
  const at = refusedAt(limits.ciSeconds, limits.grace);
  if (m.ciSeconds < at) return null;
  return overLimit(
    limits,
    limits.account +
      " has used " +
      String(minutes(m.ciSeconds)) +
      " " +
      words.unit +
      " in " +
      monthName(m.period) +
      ", past " +
      String(minutes(at)) +
      " (the " +
      limits.label +
      " plan includes " +
      String(minutes(limits.ciSeconds)) +
      "), so " +
      words.refused +
      " until " +
      nextMonthDay(m.period) +
      " (UTC). Upgrade to run sooner. " +
      words.going,
    {
      code: "ci_minutes_limit",
      used: minutes(m.ciSeconds),
      included: minutes(limits.ciSeconds),
      refusedAt: minutes(at),
    },
    Date.UTC(Number(m.period.slice(0, 4)), Number(m.period.slice(5, 7)), 1),
  );
}

const PERIOD = /^[0-9]{4}-(0[1-9]|1[0-2])$/;

/**
 * Whether charge `chargeKey` is new here: kept, so the next with it isn't. Counted in no meter. Each forgets
 * two old ones for the one it keeps, so they go even where nothing else is charged.
 */
function isFirst(
  sql: SqlStorage,
  chargeKey: string,
  seconds: number,
  now: number,
): boolean {
  UsageSql.pruneCharges(sql, now - KEEP_MS, 2);
  return UsageSql.insertCharge(sql, chargeKey, periodOf(now), seconds, now);
}

/**
 * Apply a CI charge once by its key, in the period it was incurred. Returns the seconds applied,
 * and the notice to send if this period's seconds crossed 80% or 100% of the limit (once a period
 * each; only the highest new one is sent).
 */
function ciCharge(
  sql: SqlStorage,
  body: Usage.CiChargeBody,
  now: number,
): CiChargeResult {
  if (
    typeof body.chargeKey !== "string" ||
    body.chargeKey === "" ||
    body.chargeKey.length > 200
  )
    throw contract(
      "chargeKey must be a non-empty string of at most 200 characters",
    );
  if (typeof body.period !== "string" || !PERIOD.test(body.period))
    throw contract('period must be a month, "YYYY-MM"');
  if (!Number.isFinite(body.seconds) || body.seconds < 0)
    throw contract("seconds must be a non-negative number");
  const seconds = Math.ceil(body.seconds);
  let applied = 0;
  const first = UsageSql.insertCharge(
    sql,
    body.chargeKey,
    body.period,
    seconds,
    now,
  );
  if (first) {
    if (seconds > 0) UsageSql.addCiSeconds(sql, body.period, seconds);
    applied = seconds;
  }
  UsageSql.pruneCharges(sql, now - KEEP_MS, PRUNE_PAGE);
  const limits = limitsOf(sql);
  if (limits.unlimited) return { applied, fresh: first, notice: null };
  const period = periodOf(now);
  const level = levelOf(
    UsageSql.selectPeriod(sql, period).ciSeconds,
    limits.ciSeconds,
  );
  if (level === 0) return { applied, fresh: first, notice: null };
  // Both levels are recorded; only the highest new one is sent.
  const levels: readonly (80 | 100)[] = [80, 100];
  const fresh = levels.filter(
    (l) => l <= level && UsageSql.insertNotice(sql, period, l, now),
  );
  const top = fresh[fresh.length - 1];
  return {
    applied,
    fresh: first,
    notice: top === undefined ? null : { period, level: top },
  };
}

// ---- engine ----

/** Record a push's engine seconds, once by `id`, in this period. For the operator; never limited. */
function recordEngine(
  sql: SqlStorage,
  body: Usage.EngineBody,
  now: number,
): void {
  if (typeof body.id !== "string" || body.id === "" || body.id.length > 200)
    throw contract("id must be a non-empty string of at most 200 characters");
  if (!Number.isFinite(body.seconds) || body.seconds < 0)
    throw contract("seconds must be a non-negative number");
  if (!UsageSql.insertApplied(sql, "engine", body.id, now)) return;
  const seconds = Math.ceil(body.seconds);
  if (seconds > 0) UsageSql.addEngineSeconds(sql, periodOf(now), seconds);
}

// ---- the answer, and retention ----

/** Limits, this period's counters and the warnings (Account's billing, the owners' page). */
function usage(sql: SqlStorage, now: number): Usage.UsageAnswer {
  const limits = limitsOf(sql);
  const m = metersOf(sql, now);
  return {
    limits,
    usage: {
      storageBytes: m.storageBytes,
      reservedBytes: m.reservedBytes,
      repoCount: m.repoCount,
      ciSeconds: m.ciSeconds,
      period: m.period,
      engineSeconds: m.engineSeconds,
    },
    warnings: warningsOf(limits, m),
  };
}

/** Reservations long expired, and ids past the keep, forgotten: a bounded page each. */
function prune(sql: SqlStorage, now: number): void {
  UsageSql.pruneReservations(sql, now - KEEP_MS, PRUNE_PAGE);
  UsageSql.pruneApplied(sql, now - KEEP_MS, PRUNE_PAGE);
  UsageSql.pruneCharges(sql, now - KEEP_MS, PRUNE_PAGE);
}

export type { Payer, LargestRepo, CiNotice, CiChargeResult, StorageCrossing };
export {
  MAX_REPOSITORIES,
  USES,
  repositoryCap,
  setRepositoryCap,
  RESERVATION_TTL_MS,
  KEEP_MS,
  PRUNE_PAGE,
  releaseExpired,
  periodOf,
  formatBytes,
  limitsOf,
  setLimits,
  payerOf,
  followPlan,
  assignPlan,
  eased,
  reserve,
  countImages,
  settle,
  told,
  forget,
  largestRepos,
  ciAdmit,
  ciMinutesRefusal,
  machineMinutesRefusal,
  ciCharge,
  isFirst,
  recordEngine,
  usage,
  prune,
};
