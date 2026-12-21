#!/usr/bin/env node
// `pnpm backup`: export, restore and back up githost repositories (docs/selfhost/backup.md).
//
//   GITHOST_URL=https://git.example.com GITHOST_TOKEN=<admin token> pnpm backup <command> …
//
//   export  <owner/name> <dir>      one repository into <dir> (made, or emptied first)
//   backup  <dir>                   every repository the token can administer, one after another,
//                                   each into <dir>/<owner>/<name> (replaced only once complete)
//                                   (with an administrator's token, the accounts first, into
//                                   <dir>/accounts.jsonl)
//   accounts <file>                 the instance's accounts only (an administrator's token)
//   verify  <dir>                   check an export's files against its contents.json
//   compare <backup> <copy>         a backup against one of the instance it was restored onto
//   upload <dir> <host> [sha] | download <host> <dir> [backups/<stamp>-<sha12>]
//                                   a copy of a backup into a bucket, or out of one to keep elsewhere
//
// A restore reads only the instance's own bucket, beside it: a site administrator starts one
// (POST /api/admin/restore), and the engine runs restore-run.ts in a Container (docs/selfhost/
// backup.md, "Restoring"). A copy kept elsewhere goes back into the bucket first (upload).
//   pitr <repo|account> <name> --at <ISO time> | --bookmark <b>
//                                   point-in-time recovery of one Durable Object (Cloudflare keeps
//                                   30 days); prints the bookmark that undoes it. The directory is
//                                   D1: `wrangler d1 time-travel restore` recovers it.
//
// Every step is one bounded request (the charter's rule: no request's work grows with the data),
// so a large repository is many small requests, never one large one. Node built-ins only.
import { createHash } from "node:crypto";
import {
  appendFileSync,
  createReadStream,
  createWriteStream,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  download as downloadCopy,
  pool,
  targetFromEnv,
  upload as uploadCopy,
  type Target,
} from "./backup-upload.ts";
import {
  backupProjects,
  peopleOf,
  projectDir,
  restoreProject,
} from "./backup-projects.ts";
import {
  auditOwners,
  backupAudit,
  restoreAudit,
  type AuditBack,
  type AuditBackedUp,
} from "./backup-audit.ts";
import {
  backupStatuses,
  restoreStatuses,
  speakersOf,
  statusOwners,
  type StatusesBackedUp,
} from "./backup-statuses.ts";
import { env } from "./env.ts";
import type {
  JoinWas,
  RestoreCounts,
  RestoreFailure,
  RestoreHome,
  RestoreLater,
  RestoreProgressBody,
  RestoreRepoState,
} from "../packages/lib/src/restore-run.ts";

/** What a request takes besides its method and path: a JSON body or a raw one, headers, the statuses that are fine. */
export interface ReqOptions {
  body?: unknown;
  raw?: Buffer;
  headers?: Record<string, string>;
  ok?: number[];
  /**
   * A POST that does the same thing when sent twice: sent again as a GET is when its answer is lost,
   * and when the server fails (500), since what it had done by then stands and the rest is done again.
   */
  again?: boolean;
}
export interface Client {
  base: string;
  req: (method: string, path: string, opts?: ReqOptions) => Promise<Response>;
  json: <T = unknown>(
    method: string,
    path: string,
    opts?: ReqOptions,
  ) => Promise<T>;
}
/** One object of an export, as contents.json lists it. */
export interface ObjectEntry {
  path: string;
  size: number;
  sha256: string;
}
/** An export's contents.json. */
export interface Contents {
  tables: Record<string, { rows: number; sha256: string }>;
  objects: ObjectEntry[];
  /** Packs that came as the server has them and fail git's own checksum: damaged before the backup. */
  damaged?: string[];
  gone?: string[];
  /** grants.json's sha256: the repository's direct grants and team grants, by login and slug. */
  grants?: { sha256: string };
  /** keys.json's sha256 and how many of each it holds: the repository's saved keys (program#364). */
  keys?: { sha256: string; keys: number; users: number; used: number };
  complete?: boolean;
  seconds?: number;
  /** It was deleted, and could still be undeleted: the manifest says when, by whom and for how long. */
  deleted?: true;
}
/** An export's manifest.json (the fields read here). */
interface Manifest {
  id: string;
  /** The repository as the export's githost had it. */
  repo: { id: number; visibility: string };
  /**
   * That it was deleted then and could still be undeleted: when, by whom (their login), and how long it
   * had left. Null where it was there; absent from a backup made before deleted ones were kept.
   */
  deleted?: { at: string; by: string | null; left_ms: number } | null;
  /** Each pack's key and its length, which its download must come to. */
  packs: { key: string; bytes: number }[];
  /** `unknown`: githost didn't know the table; its rows are in the copy, and a restore leaves them there. */
  tables: {
    name: string;
    columns: string[];
    rows: number;
    unknown?: true;
    /** Id columns githost expects and the table lacks: ids it holds under other names won't be mapped. */
    missing_ids?: string[];
  }[];
  prefixes: unknown[];
  /** Tables the export left out because githost doesn't know them, each with its rows. */
  unlisted?: Record<string, number>;
}
/** An account as the accounts file holds it (GET /api/admin/accounts/:name, plus what exportAccounts adds). */
interface Member {
  login: string;
  role?: string;
}
/** A member as an organization's lists answer it: a retired account stays one, and `login` is null for an id the directory can't name. */
interface ListedMember {
  id: number;
  login: string | null;
  role: string;
  retired: boolean;
}
/**
 * Those who can come back. The accounts file holds only live accounts, and a retired one's login may be
 * another's by now, which would take the retired one's role. One with no name may be live, so it's said.
 */
const restorable = (rows: readonly ListedMember[]): Member[] =>
  rows.flatMap(({ id, login, role, retired }) => {
    if (retired) return [];
    if (login !== null) return [{ login, role }];
    log(
      `accounts: an organization's member (account ${String(id)}) has no name in the directory, so this backup leaves it out`,
    );
    return [];
  });
interface Team {
  slug: string;
  name: string;
  members: string[];
  /** Of `members`, the team's maintainers. A backup from before team roles has none: each restores a member. */
  maintainers?: string[];
}
interface Account {
  login: string;
  type: string;
  /** Its id on the instance the backup came from. */
  id?: number;
  /** Its ids on the instances before that, oldest first (#197): a restore adds `id` to them. */
  formerIds?: number[];
  name?: string;
  bio?: string;
  baseRole?: string;
  siteAdmin?: boolean;
  owner?: string | null;
  creator?: string | null;
  grant?: unknown;
  /** The ceiling a person chose for an agent (#105): {by: login, or null for one gone since; at: ISO; grant}, in the grant's names. */
  chosen?: unknown;
  /** Whether an agent may make and start agents (githost#530). */
  may_start?: boolean;
  /**
   * The stop that stood on an agent (#197): {by: login then, at: ISO, rank, why}, or null for none.
   * Absent: a backup from before stops were carried, which can't say.
   */
  stopped?: unknown;
  /**
   * When an agent's access last ended (#188): an ISO time, or null for never, which a restore keeps at
   * its home so what it was given before stays over. Absent: the backup can't say, and the restore is
   * taken as the end (fail closed).
   */
  endedAt?: unknown;
  /**
   * What someone set for a person or an organization (#197): the limits a site administrator did, and
   * an organization's issue types. Absent: an agent, or a backup from before they were carried.
   */
  limits?: unknown;
  issueTypes?: unknown;
  /** When it was made, in ms. Absent: a backup from before it was put back, which can't say. */
  createdAt?: number;
  plan?: { plan: string } | null;
  /** An organization's: those to join it that nobody had answered (#197). Absent: a backup from before. */
  invitations?: Invitation[];
  members?: Member[];
  teams?: Team[];
  rateLimit?: unknown;
  identities?: { provider: string }[];
  revoked?: boolean;
  /**
   * A person's or organization's agents holding "all of" its repositories, as each holds it now: giverRoot
   * the first agent of the agent's own tree that gave it, or null. A backup from before it has none.
   */
  agentsAll?: AllOf[];
}
/** "All of <owner>'s repositories", as an owner's account line holds it. */
interface AllOf {
  login: string;
  role: string;
  giverRoot: string | null;
}
interface Signin {
  name: string;
  join: unknown;
  domains: unknown;
  verifiedEmail: unknown;
  invites?: { email: string }[];
}
/** A step of a restore that failed, by account. */
export interface AccountFailure {
  login: string;
  step: string;
  error: string;
}
/** A failure as backup.json and restoreAll report it. */
export interface Failure {
  error: string;
  accounts?: boolean;
  repo?: string;
  /** A Project, as `owner/number`. */
  project?: string;
  /** Whose statuses: an owner, or every one's. */
  statuses?: string;
  /** Whose audit log: every one's. */
  audit?: string;
  account?: string;
  step?: string;
  grant?: string;
  team?: string;
  /** An agent shut out of the repository that couldn't be shut out again. */
  shutOut?: string;
  /** Whom an invitation that didn't come back was to. */
  invitation?: string;
  /** An agent that made the repository, which isn't said again. */
  maker?: string;
}
/** An agent's grant to give back once its repositories are restored. */
export interface AgentGrant {
  login: string;
  grant: unknown;
  /** The choice a person made of it, as exported (null or absent: none), put back with its grant. */
  chosen?: unknown;
}
export interface AccountsRestored {
  made: string[];
  existing: string[];
  /** The acceptance interface's own accounts, left out: the interface makes them (INTERFACE_OWN). */
  leftOut: string[];
  failed: AccountFailure[];
  grants: AgentGrant[];
  /** Each made owner's agents' "all of" rows, given back once the agents' repositories are. */
  agentsAll: (AllOf & { owner: string })[];
  /** Each agent made here, with its end as its line has it, set at its home last (restoreHomes). */
  homes: RestoreHome[];
}

/**
 * Repository names that mustn't reach a published log, each with what stands in for it. A
 * Container's output is Cloudflare's logs whatever the logging setting says, so the scheduled run
 * treats its log as published: a private repository's name is its owner's
 * business. Its lines carry counts and stand-ins; the names stay in backup.json, in the bucket.
 */
const unnamed = new Map<string, string>();
let published = false;

/** From here on this process's log is published: repository names are replaced as they're met. */
export function logPublished(): void {
  published = true;
}

/**
 * `s` as a published log may have it: every repository name met so far (and its URL form) replaced by
 * its stand-in, an account's or a team's in a request's path by `*`, and an answer's text, which may
 * name anyone, cut to its status. The report has them whole.
 */
export function redact(s: string): string {
  let out = s
    .replace(/(\/(?:accounts|orgs|teams|users)\/)[^/?\s]+/g, "$1*")
    .replace(/(→ \d{3})\b[\s\S]*/, "$1");
  for (const [name, as] of unnamed)
    out = out.replaceAll(encodeURIComponent(name), as).replaceAll(name, as);
  return out;
}

/** A line for the operator, with names hidden where the output is published. */
export const log = (s: string): void => {
  process.stderr.write(`${published ? redact(s) : s}\n`);
};
const die: (s: string) => never = (s) => {
  log(`backup: ${s}`);
  process.exit(1);
};

/**
 * How long a request may go without an answer (its status and headers): a minute, plus its body's
 * time at 64 KiB/s. Without a limit, one stalled upload hangs a restore for good and nothing says so.
 */
export const answerWithin = (bytes: number): number =>
  60_000 + Math.ceil(bytes / 65_536) * 1000;

/** Methods that do the same thing when sent twice, so a request that never answered can be sent again. */
const SAFE_AGAIN = new Set(["GET", "HEAD", "PUT", "DELETE"]);

/** Statuses from in front of githost, not its own: what it was asked never reached it, or its answer was lost. */
const LOST_AT_EDGE = new Set([502, 504, 520, 521, 522, 523, 524]);

/**
 * How many times a body that's cut off partway, or comes short, is asked for. A deploy restarts the
 * objects that were sending it, and a run takes an hour: without this, one such moment failed the
 * repository being read and, with it, the run.
 */
const BODY_TRIES = 4;
const bodyWait = (attempt: number): Promise<void> =>
  new Promise((d) => setTimeout(d, 250 * 2 ** attempt));

/**
 * The response, with a body that fails rather than hangs when no bytes come for `ms`: a big
 * object's download reads its body long after the answer, and can stall there too. The caller
 * that reads it sees the abort as an error, and a backup says what it didn't get.
 */
function quiet(r: Response, stop: AbortController, ms: number): Response {
  if (r.body === null) return r;
  let timer = setTimeout(() => stop.abort(), ms);
  // A body nobody reads mustn't keep the process alive.
  timer.unref();
  const body = r.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, out) {
        clearTimeout(timer);
        timer = setTimeout(() => stop.abort(), ms);
        timer.unref();
        out.enqueue(chunk);
      },
      flush() {
        clearTimeout(timer);
      },
    }),
  );
  return new Response(body, {
    status: r.status,
    statusText: r.statusText,
    headers: r.headers,
  });
}

/**
 * An error and the causes under it, each with its code: undici's bare "fetch failed" says what failed
 * only in its cause (ECONNRESET, UND_ERR_SOCKET, a refused connection), which a printed message drops.
 */
export function told(e: unknown): string {
  const parts: string[] = [];
  for (
    let at: unknown = e, n = 0;
    at !== undefined && at !== null && n < 5;
    n++
  ) {
    if (at instanceof Error) {
      const code: unknown = Reflect.get(at, "code");
      const said =
        (typeof code === "string" ? `${code} ` : "") +
        `${at.name}: ${at.message}`;
      // fetchSaying's message holds its causes already: each is said once.
      if (!parts.some((p) => p.includes(said))) parts.push(said);
      at = at.cause;
    } else {
      parts.push(typeof at === "string" ? at : JSON.stringify(at));
      break;
    }
  }
  return parts.join(" <- ");
}

/**
 * fetch, whose failure to get an answer names the request, how long it waited, and why
 * (gate run 982: "TypeError: fetch failed", and nothing more, from two suites at once).
 */
export async function fetchSaying(
  url: string,
  init: RequestInit = {},
): Promise<Response> {
  const t0 = Date.now();
  try {
    return await fetch(url, init);
  } catch (e) {
    throw new Error(
      `${init.method ?? "GET"} ${url}: no answer after ${String(Date.now() - t0)} ms: ${told(e)}`,
      { cause: e },
    );
  }
}

export function client(
  base: string,
  token: string,
  within: (bytes: number) => number = answerWithin,
  /**
   * At most this many requests begun a second, tries included; none when undefined. What the
   * server counts against a credential is requests begun, so this, not how many are in flight, is
   * what keeps a run that works several at a time inside its limit (BACKUP_PER_SECOND).
   */
  perSecond?: number,
): Client {
  base = base.replace(/\/+$/, "");
  let nextStart = 0;
  async function paced(): Promise<void> {
    if (perSecond === undefined) return;
    const now = Date.now();
    const at = Math.max(now, nextStart);
    nextStart = at + 1000 / perSecond;
    if (at > now) await new Promise((d) => setTimeout(d, at - now));
  }
  async function req(
    method: string,
    path: string,
    { body, raw, headers = {}, ok = [200, 201, 204], again }: ReqOptions = {},
  ): Promise<Response> {
    const safe = again === true || SAFE_AGAIN.has(method);
    for (let attempt = 0; ; attempt++) {
      await paced();
      const limit = within(raw?.length ?? 0);
      const stop = new AbortController();
      const timer = setTimeout(() => stop.abort(), limit);
      let r: Response;
      try {
        r = await fetchSaying(base + path, {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            ...(body !== undefined
              ? { "content-type": "application/json" }
              : {}),
            ...headers,
          },
          body: raw ?? (body === undefined ? null : JSON.stringify(body)),
          ...(raw !== undefined ? { duplex: "half" } : {}),
          signal: stop.signal,
        });
      } catch (error) {
        // No answer in time, or the connection failed: again, a few times, where sending twice is safe.
        if (safe && attempt < 5) {
          log(
            `${method} ${path}: ${stop.signal.aborted ? `no answer in ${limit / 1000} s` : told(error)}; trying again`,
          );
          await new Promise((d) => setTimeout(d, 1000 * 2 ** attempt));
          continue;
        }
        throw error;
      } finally {
        // The answer came, or didn't: from here its body has a limit of its own (quiet).
        clearTimeout(timer);
      }
      // Busy (503, 429): wait as told and try again, a few times. A raw body is a Buffer, so an
      // upload can be sent again as it is.
      if ((r.status === 503 || r.status === 429) && attempt < 5) {
        await r.arrayBuffer();
        await new Promise((d) =>
          setTimeout(
            d,
            1000 * Number(r.headers.get("retry-after") ?? 2 ** attempt),
          ),
        );
        continue;
      }
      if (
        (LOST_AT_EDGE.has(r.status) || (again === true && r.status === 500)) &&
        !ok.includes(r.status) &&
        safe &&
        attempt < 5
      ) {
        await r.arrayBuffer();
        log(`${method} ${path}: ${String(r.status)}; trying again`);
        await new Promise((d) => setTimeout(d, 1000 * 2 ** attempt));
        continue;
      }
      if (!ok.includes(r.status)) {
        const t = await r.text();
        throw new StatusError(
          r.status,
          `${method} ${path} → ${r.status} ${t.slice(0, 500)}`,
        );
      }
      return quiet(r, stop, within(0));
    }
  }
  const json = async <T = unknown>(
    method: string,
    path: string,
    opts?: ReqOptions,
  ): Promise<T> => {
    // The body is held to the digest api sends with an export's pages (RFC 9530 Content-Digest), and a
    // read that doesn't match is fetched once more: r112's commit_pushes page arrived its full length
    // and not JSON (2026-12-17), and nothing told whether the bytes changed on the way or were made so.
    // Logged as counts only: the digests' starts, the lengths, and where the two answers first differ.
    let wrong: Buffer | undefined;
    for (let cut = 0; ;) {
      const r = await req(method, path, opts);
      if (r.status === 204) return null as T;
      let bytes: Buffer;
      try {
        bytes = Buffer.from(await r.arrayBuffer());
      } catch (e) {
        // Cut off partway (a deploy restarts what was sending it): read again, where that's safe.
        if ((method !== "GET" && opts?.again !== true) || ++cut >= BODY_TRIES)
          throw e;
        log(`${method} ${path}: cut off: ${told(e)}; trying again`);
        await bodyWait(cut);
        continue;
      }
      const how = `${method} ${path} → ${String(r.status)}, ${String(bytes.length)} bytes (content-length ${r.headers.get("content-length") ?? "unset"}, content-encoding ${r.headers.get("content-encoding") ?? "none"})`;
      const sent = /sha-256=:([A-Za-z0-9+/=]+):/.exec(
        r.headers.get("content-digest") ?? "",
      )?.[1];
      const got = createHash("sha256").update(bytes).digest("base64");
      if (sent !== undefined && got !== sent) {
        // The engine's egress states what reached it from api (backup-egress.ts EGRESS_DIGEST): equal to
        // what api sent, the change came after it, on the way to this Container; unequal, before it.
        const relayed = /sha-256=:([A-Za-z0-9+/=]+):/.exec(
          r.headers.get("x-egress-digest") ?? "",
        )?.[1];
        const hop =
          relayed === undefined
            ? "the egress stated none"
            : relayed === sent
              ? "the egress got what api sent, so it changed after the egress"
              : `the egress got ${relayed.slice(0, 12)}…, so it changed before the egress`;
        const said = `${how}: digest ${sent.slice(0, 12)}… sent, ${got.slice(0, 12)}… arrived; ${shapeOf(bytes)}; ${hop}`;
        // A read only: a start or a delete isn't asked twice (exportRepo starts an export once more).
        if (wrong !== undefined || method !== "GET")
          throw new DigestMismatch(said, bytes);
        log(`${said}; fetching it again`);
        wrong = bytes;
        continue;
      }
      if (wrong !== undefined) {
        let at = 0;
        while (
          at < wrong.length &&
          at < bytes.length &&
          wrong[at] === bytes[at]
        )
          at++;
        log(
          `${how}: the second answer matched its digest; the first differed from it at byte ${String(at)} of ${String(bytes.length)}, its length ${String(wrong.length)}`,
        );
      }
      const text = bytes.toString("utf8");
      try {
        return JSON.parse(text) as T;
      } catch (e) {
        // A body that isn't JSON says which call answered it, and how: on 2026-12-17 one arrived
        // missing its start, and the error alone named none of this.
        // V8's message quotes the page around where it failed, and a page's text isn't the log's: only
        // the error's name and where it was, if V8 says.
        const error = e instanceof Error ? e : new Error(String(e));
        const at = /\bposition (\d+)/.exec(error.message)?.[1];
        throw new Error(
          `${how}, digest ${sent === undefined ? "not sent" : "matched"}: ${error.name}${at === undefined ? "" : ` at position ${at}`}`,
        );
      }
    }
  };
  return { base, req, json };
}

/** An answer outside what the call takes, with its status, so a caller can tell a 404 from the rest. */
export class StatusError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "StatusError";
    this.status = status;
  }
}

/**
 * A repository the run listed that was deleted for good before its export was whole: the export answered
 * 404. One deleted that can still be undeleted isn't gone: it's saved, as deleted. Counted apart from
 * the failures, named in the report, and out of the run's N of M
 * (selfhost-lead: "1 deleted during the run", githost/scratch-size-bar at 11:59 on 2026-12-17).
 */
export class RepoGone extends Error {
  /** The 404's own message, which is the failure if the repository turns out to be listed still. */
  readonly answer: string;
  constructor(full: string, answer: string) {
    super(`${full}: deleted during the run`);
    this.name = "RepoGone";
    this.answer = answer;
  }
}

/** A body that didn't match the digest it was sent with, kept so its caller can read what's left of it. */
export class DigestMismatch extends Error {
  readonly bytes: Buffer;
  constructor(message: string, bytes: Buffer) {
    super(message);
    this.name = "DigestMismatch";
    this.bytes = bytes;
  }
}

/**
 * The offset of the first byte that doesn't start a well-formed UTF-8 sequence, or -1: its lead, the second byte's
 * tighter range where Unicode sets one (no overlongs, no surrogates, nothing past U+10FFFF), and continuations.
 */
export function firstInvalidUtf8(b: Uint8Array): number {
  let i = 0;
  while (i < b.length) {
    const c = b[i] ?? 0;
    if (c < 0x80) {
      i++;
      continue;
    }
    const n =
      c >= 0xc2 && c <= 0xdf
        ? 1
        : c >= 0xe0 && c <= 0xef
          ? 2
          : c >= 0xf0 && c <= 0xf4
            ? 3
            : -1;
    if (n < 0 || i + n >= b.length) return i;
    const second = b[i + 1] ?? 0;
    const [lo, hi] =
      c === 0xe0
        ? [0xa0, 0xbf]
        : c === 0xed
          ? [0x80, 0x9f]
          : c === 0xf0
            ? [0x90, 0xbf]
            : c === 0xf4
              ? [0x80, 0x8f]
              : [0x80, 0xbf];
    if (second < lo || second > hi) return i;
    for (let k = 2; k <= n; k++)
      if (((b[i + k] ?? 0) & 0xc0) !== 0x80) return i;
    i += n + 1;
  }
  return -1;
}

/**
 * What a body that missed its digest looks like, as counts only: whether it parses, and where V8 stopped if not (a
 * broken start says a hop cut or prefixed it; a body that parses says it was made differently); the first NUL; the
 * first byte that isn't UTF-8.
 */
export function shapeOf(bytes: Buffer): string {
  let parse = "parses";
  try {
    JSON.parse(bytes.toString("utf8"));
  } catch (e) {
    const at = /\bposition (\d+)/.exec(
      e instanceof Error ? e.message : "",
    )?.[1];
    parse = `doesn't parse${at === undefined ? "" : ` (stops at char ${at})`}`;
  }
  const nul = bytes.indexOf(0);
  const bad = firstInvalidUtf8(bytes);
  return `${parse}, first NUL ${nul < 0 ? "none" : `at byte ${String(nul)}`}, first invalid UTF-8 ${bad < 0 ? "none" : `at byte ${String(bad)}`}`;
}

const repoPath = (full: string) =>
  `/api/repos/${full.split("/").map(encodeURIComponent).join("/")}`;

/**
 * How often an export's manifest is read while its objects download. The server keeps a snapshot
 * (and the packs it pins) for 30 minutes after its last read (docs/selfhost/backup.md), and one big
 * pack can take longer than that to come down; a pack collected under a download cuts it short.
 */
const HOLD_EVERY_MS = 10 * 60_000;

/** How often a repository's download says how far it has come: a long silence reads as stuck. */
const PROGRESS_EVERY_MS = 60_000;

/**
 * How fast a backup works. Almost all of it is small requests, each a round trip of about 230 ms
 * through a Container's egress (the 2026-12-17 upload's measure), so one after another a backup of
 * 89 repositories took 55 minutes. So repositories go REPO_WIDTH at once, and each one's packs,
 * tables and objects EXPORT_WIDTH at a time: at most REPO_WIDTH × EXPORT_WIDTH in flight. What bounds
 * it is the server's limit on requests begun (500 each 10 s for a credential, and for a scheduled
 * backup's own key), so the client begins at most PER_SECOND a second, under it, whatever is in
 * flight; BACKUP_PER_SECOND moves it.
 */
const REPO_WIDTH = 4;
const EXPORT_WIDTH = 6;
export const PER_SECOND = Number(env("BACKUP_PER_SECOND") ?? 40);

/**
 * The exports this process holds open, by id, each with how to drop it. A signal (a Container
 * stopped, a run timed out, Ctrl-C) ends Node without running exportRepo's `finally`, and an export
 * left open keeps its snapshot's triggers on the repository: on 2026-12-16 one left open by a run
 * that died mid-download made every write to githost/program fail once a deploy added a column.
 * So a signal drops them first. A SIGKILL
 * can't be caught: the server's lease on a snapshot is the guard for that.
 */
const openExports = new Map<string, () => Promise<unknown>>();

/** The signals dropExportsOnSignal answers, with the exit code each would have given. */
const SIGNALS = [
  ["SIGTERM", 143],
  ["SIGINT", 130],
  ["SIGHUP", 129],
] as const;

/**
 * Drop every export this process holds open, waiting at most `ms` for the server. For whatever ends
 * a run with process.exit rather than by returning: exportRepo's `finally` doesn't run then.
 */
export async function dropOpenExports(ms = 20_000): Promise<void> {
  if (openExports.size === 0) return;
  log(`dropping ${openExports.size} open export(s) first`);
  await Promise.race([
    Promise.allSettled([...openExports.values()].map((drop) => drop())),
    new Promise<void>((done) => setTimeout(done, ms).unref()),
  ]);
}

/**
 * On SIGTERM, SIGINT or SIGHUP: drop every export this process holds open (dropOpenExports), then
 * exit with the signal's code. Install it once, where a run starts.
 */
export function dropExportsOnSignal(ms = 20_000): void {
  let dropping = false;
  for (const [signal, code] of SIGNALS)
    process.on(signal, () => {
      if (dropping) return;
      dropping = true;
      log(`${signal}`);
      void dropOpenExports(ms).finally(() => process.exit(code));
    });
}

/** `owner/name` split; a bare name is the acceptance organization's. */
function ownerAndName(full: string): { owner: string; name: string } {
  const [owner = "", name = ""] = full.includes("/")
    ? full.split("/")
    : ["acceptance", full];
  if (owner === "" || name === "")
    throw new Error(`${full}: a repository is named owner/name`);
  return { owner, name };
}

/** Whether the export in `dir` is a repository's wiki: by its own row (`wiki_of`), never by its name. */
function isWikiExport(dir: string): boolean {
  const file = join(dir, "tables", "repo.jsonl");
  if (!existsSync(file)) return false;
  const [head, row] = readFileSync(file, "utf8").split("\n").filter(Boolean);
  if (head === undefined || row === undefined) return false;
  const { columns } = JSON.parse(head) as { columns: string[] };
  const at = columns.indexOf("wiki_of");
  return at !== -1 && ((JSON.parse(row) as unknown[])[at] ?? null) !== null;
}

/** GitHub's REST path of a repository. */
const v3Path = ({ owner, name }: { owner: string; name: string }) =>
  `/api/v3/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;

/**
 * A repository's grants as grants.json holds them. They're the owner's Tenant's, not the
 * repository's own tables, so the snapshot doesn't carry them: they're read by login and slug.
 */
export interface Grants {
  collaborators: {
    login: string;
    role: string;
    refs: string[] | null;
    paths: string[] | null;
    /**
     * An agent's row an agent of its own tree gave: that tree's first agent, so the agent still counts
     * as its maker in a required review. Null for one a person gave; absent in a backup from before it
     * was carried, which restores as a person's.
     */
    giverRoot?: string | null;
  }[];
  teams: { slug: string; role: string }[];
  /** Agents kept out of it though their maker is in; absent in a backup from before they were. */
  shutOut?: string[];
  /** Invitations to it nobody had answered; absent, with `makers`, in a backup from before they were kept (#197). */
  invitations?: Invitation[];
  /** The owner's agents that made it, which reach it besides what their grants name. */
  makers?: string[];
}

/** An invitation nobody had answered, to a repository or an organization, its people by login. */
export interface Invitation {
  login: string;
  role: string;
  refs: string[] | null;
  paths: string[] | null;
  by: string;
  createdAt: number;
  expiresAt: number;
}

/** Every invitation at `path`, a page at a time. */
async function exportInvitations(
  c: Client,
  path: string,
  what: string,
): Promise<Invitation[]> {
  const rows: Invitation[] = [];
  for (let after: number | null = 0; after !== null;) {
    const page: {
      invitations: Invitation[];
      unnamed: number[];
      next: number | null;
    } = await c.json("GET", `${path}?after=${after}`);
    rows.push(...page.invitations);
    for (const account of page.unnamed)
      log(
        `backup: ${what}: an invitation to account ${account}, where one side has no account here any more, isn't in the backup`,
      );
    after = page.next;
  }
  return rows;
}

/**
 * The repository's direct grants (people and agents), its teams' and who is shut out, as they stand, from the export's
 * own reads: a site administrator holds no role on the repository, so the ordinary lists answer 404.
 */
async function exportGrants(
  c: Client,
  api: string,
  id: string,
): Promise<Grants> {
  const at = `${api}/export/${id}`;
  // First: one accepted while this reads is then in the collaborators too, and a restore passes it over.
  const grants: Grants = {
    collaborators: [],
    teams: [],
    invitations: await exportInvitations(c, `${at}/invitations`, api),
  };
  for (let after: number | null = 0; after !== null;) {
    const page: Pick<Grants, "collaborators"> & {
      unnamed: number[];
      next: number | null;
    } = await c.json("GET", `${at}/collaborators?after=${after}`);
    grants.collaborators.push(...page.collaborators);
    for (const account of page.unnamed)
      log(
        `backup: ${api}: a grant to account ${account}, which has no name here, isn't in the backup`,
      );
    after = page.next;
  }
  for (let after: number | null = 0; after !== null;) {
    const page: Pick<Grants, "teams"> & { next: number | null } = await c.json(
      "GET",
      `${at}/teams?after=${after}`,
    );
    grants.teams.push(...page.teams);
    after = page.next;
  }
  const shutOut: string[] = [];
  for (let after: number | null = 0; after !== null;) {
    const page: { agents: string[]; unnamed: number[]; next: number | null } =
      await c.json("GET", `${at}/shut-out?after=${after}`);
    shutOut.push(...page.agents);
    for (const account of page.unnamed)
      log(
        `backup: ${api}: agent ${account}, shut out of it, has no name here, so it isn't in the backup`,
      );
    after = page.next;
  }
  grants.shutOut = shutOut;
  const makers: { agents: string[]; unnamed: number[] } = await c.json(
    "GET",
    `${at}/makers`,
  );
  grants.makers = makers.agents;
  for (const account of makers.unnamed)
    log(
      `backup: ${api}: agent ${account}, which made it, has no name here, so that isn't in the backup`,
    );
  return grants;
}

/**
 * The repository's saved keys as keys.json holds them (program#364): each key with its box still sealed to
 * the instance's engine, so nothing here, and nobody who reads the backup, can open one. A box opens only on
 * an instance with the same KEYS_PRIVATE_KEYS, and only in the repository restored from this export under
 * its own owner. Accounts and agents are by login; `users` are the givings to agents, `used` the record of use.
 */
interface SavedKeys {
  keys: unknown[];
  users: unknown[];
  used: unknown[];
  /** Its Codespaces secrets, sealed as the keys are. */
  secrets: unknown[];
}

/** Keys are rows of at most this many a page, as the export pages them. */
const KEYS_PAGE = 500;
/** Its Codespaces secrets are pages of at most this many: one can hold 48 KB. */
const SECRETS_PAGE = 40;

async function exportKeys(
  c: Client,
  api: string,
  id: string,
): Promise<SavedKeys> {
  const at = `${api}/export/${id}/keys`;
  const { keys } = await c.json<{ keys: unknown[] }>("GET", `${at}/keys`);
  const pages = async (
    part: "users" | "used" | "secrets",
  ): Promise<unknown[]> => {
    const rows: unknown[] = [];
    for (let after: string | null = ""; after !== null;) {
      const page: { rows: unknown[]; next: string | null } = await c.json(
        "GET",
        `${at}/${part}?after=${encodeURIComponent(after)}`,
      );
      rows.push(...page.rows);
      after = page.next;
    }
    return rows;
  };
  return {
    keys,
    users: await pages("users"),
    used: await pages("used"),
    secrets: await pages("secrets"),
  };
}

/**
 * Restore keys.json into the repository being restored, before the commit. Refused when the repository's
 * owner isn't the export's (a key's box opens only there) or it has keys of its own: said, and the rest of
 * the restore goes on, its keys to be saved again by their owner. Givings to agents this instance has no
 * account of that login for are dropped and said.
 */
async function restoreKeys(
  c: Client,
  api: string,
  id: string,
  dir: string,
): Promise<void> {
  const saved = JSON.parse(
    readFileSync(join(dir, "keys.json"), "utf8"),
  ) as SavedKeys;
  const send = async (part: keyof SavedKeys, rows: unknown[]) => {
    const res = await c.req("POST", `${api}/restore/${id}/keys/${part}`, {
      body: { rows },
      // 403: a repository administrator's own restore brings no Codespaces secrets.
      ok: part === "secrets" ? [200, 403, 409] : [200, 409],
    });
    const answer = (await res.json()) as {
      message?: string;
      skipped?: number;
      dropped?: string[];
    };
    if (res.status !== 200) {
      log(
        `restore: ${api}: its saved ${part} aren't restored: ${answer.message ?? ""}`,
      );
      return false;
    }
    for (const agent of answer.dropped ?? [])
      log(
        `restore: ${api}: a key given to ${agent}, which has no account here, isn't given to anyone`,
      );
    if ((answer.skipped ?? 0) > 0)
      log(
        `restore: ${api}: ${String(answer.skipped)} of its ${part} weren't restored (restored before and not set again since, or given to someone not here)`,
      );
    return true;
  };
  const { secrets } = saved;
  for (let i = 0; i < secrets.length; i += SECRETS_PAGE)
    if (!(await send("secrets", secrets.slice(i, i + SECRETS_PAGE)))) break;
  if (saved.keys.length === 0) return;
  if (!(await send("keys", saved.keys))) return;
  for (const part of ["users", "used"] as const)
    for (let i = 0; i < saved[part].length; i += KEYS_PAGE)
      await send(part, saved[part].slice(i, i + KEYS_PAGE));
}

/**
 * Where an object of the export lies in the directory: its path without the storage key, one
 * directory per segment and the object a file named "@" and its last segment. Storage allows a key
 * that is a prefix of another (a CI job's whole log `…/logs/1` beside its live parts
 * `…/logs/1/parts/0`), so an object can't simply be a file where another key needs a directory.
 * Each segment is percent-encoded, which escapes "@", so no directory starts with "@" and no two
 * keys share a file; a segment that would be "", "." or ".." is "%" and it, which encoding never
 * makes, so no key reaches outside objects/. Restore and verify find each file the same way, from
 * the key contents.json lists.
 */
export function localPath(key: string): string {
  const segments = key
    .replace("{key}/", "")
    .split("/")
    .map((s) =>
      s === "" || s === "." || s === ".." ? "%" + s : encodeURIComponent(s),
    );
  const last = segments.pop() ?? "%";
  return join("objects", ...segments, "@" + last);
}

async function sha256File(file: string) {
  const h = createHash("sha256");
  await pipeline(createReadStream(file), h);
  return h.digest("hex");
}

/**
 * Export one repository into `dir`. Returns its contents (also written to contents.json).
 * `previous`, an earlier whole export of the same repository, lends the packs it holds: a pack's key
 * is its own (a time and a UUID) and a pack never changes, so a repeat backup fetches only new ones.
 */
export async function exportRepo(
  c: Client,
  full: string,
  dir: string,
  previous?: string,
): Promise<Contents> {
  const t0 = Date.now();
  rmSync(dir, { recursive: true, force: true });
  const held = previous === undefined ? undefined : heldPacks(previous);
  mkdirSync(join(dir, "tables"), { recursive: true });
  // As restoreRepo: a bare name is the acceptance organization's.
  const { owner, name } = ownerAndName(full);
  const api = repoPath(owner + "/" + name);
  const m = await startExport(c, api, full);
  const drop = () =>
    c.req("DELETE", `${api}/export/${m.id}`, { ok: [204, 404] });
  openExports.set(m.id, drop);
  const hold = setInterval(() => {
    void c
      .req("GET", `${api}/export/${m.id}`)
      .then((r) => r.arrayBuffer())
      .catch((e: unknown) =>
        log(`export ${m.id}: the hold's manifest read failed: ${String(e)}`),
      );
  }, HOLD_EVERY_MS);
  hold.unref();
  // Counts only: the name is the run's stand-in when the log is published (redact).
  const packBytes = m.packs.reduce((a, p) => a + p.bytes, 0);
  const progress = { bytes: 0, objects: 0 };
  const mib = (n: number) => (n / 2 ** 20).toFixed(0);
  const told = setInterval(() => {
    log(
      `${full}: ${mib(progress.bytes)} MiB of ${mib(packBytes)} MiB of packs come, ${String(progress.objects)} objects, ${((Date.now() - t0) / 1000).toFixed(0)} s`,
    );
  }, PROGRESS_EVERY_MS);
  told.unref();
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(m, null, 2) + "\n");
  const count = (t: string, n: number) => `${t} (${String(n)} rows)`;
  const unknown = m.tables.filter((t) => t.unknown === true);
  if (unknown.length > 0)
    log(
      `${full}: copied, though githost doesn't know them and a restore won't put them back: ${unknown.map((t) => count(t.name, t.rows)).join(", ")}`,
    );
  const short = m.tables.filter((t) => (t.missing_ids ?? []).length > 0);
  if (short.length > 0)
    log(
      `${full}: tables without id columns githost expects, so a restore won't map those ids: ${short.map((t) => `${t.name} (${(t.missing_ids ?? []).join(", ")})`).join(", ")}`,
    );
  const unlisted = Object.entries(m.unlisted ?? {});
  if (unlisted.length > 0)
    log(
      `${full}: not complete: left out tables githost doesn't know: ${unlisted.map(([t, n]) => count(t, n)).join(", ")}`,
    );
  const contents: Contents = { tables: {}, objects: [] };
  if (m.deleted !== undefined && m.deleted !== null) contents.deleted = true;
  try {
    // Packs first: a repack after the snapshot deletes the old packs 15 minutes later. Each part
    // goes EXPORT_WIDTH at a time, and lands in contents.json in the manifest's order.
    const packs: ObjectEntry[] = [];
    const damaged: (string | undefined)[] = [];
    await pool([...m.packs.keys()], EXPORT_WIDTH, async (at) => {
      const p = m.packs[at]!;
      const path = `packs/${p.key}`;
      const lent = await reuse(held?.get(path), p.bytes, dir);
      if (lent !== null) {
        progress.bytes += lent.size;
        progress.objects++;
        packs[at] = lent;
        return;
      }
      let sum = new PackSum();
      packs[at] = (await download(
        c,
        api,
        m.id,
        path,
        dir,
        false,
        p.bytes,
        progress,
        () => (sum = new PackSum()),
      ))!;
      // Kept all the same: it's what the server has, and the rest of the repository is sound.
      if (!sum.whole()) {
        damaged[at] = path;
        log(
          `${full}: ${path} fails git's own checksum as the server sends it: the server's copy is damaged`,
        );
      }
    });
    contents.objects.push(...packs);
    const found = damaged.filter((d): d is string => d !== undefined);
    if (found.length > 0) contents.damaged = found;
    const tables: { rows: number; sha256: string }[] = [];
    // Who the rows' JSON names that `people` doesn't list, each page's: added to it once all are read.
    const named = new Map<number, string | null>();
    await pool([...m.tables.keys()], EXPORT_WIDTH, async (at) => {
      const t = m.tables[at]!;
      const file = join(dir, "tables", `${t.name}.jsonl`);
      const out = createWriteStream(file);
      out.write(JSON.stringify({ columns: t.columns }) + "\n");
      let after = 0,
        rows = 0;
      for (;;) {
        const page = await c.json<{
          rows: unknown[];
          next: number | null;
          people: [number, string | null][];
        }>(
          "GET",
          `${api}/export/${m.id}/tables/${encodeURIComponent(t.name)}?after=${after}`,
        );
        for (const r of page.rows) out.write(JSON.stringify(r) + "\n");
        for (const [id, login] of page.people) named.set(id, login);
        rows += page.rows.length;
        if (page.next === null) break;
        after = page.next;
      }
      await new Promise<void>((d, f) =>
        out.end((e: Error | null | undefined) =>
          e === null || e === undefined ? d() : f(e),
        ),
      );
      if (rows !== t.rows)
        throw new Error(
          `table ${t.name}: ${rows} rows read, the snapshot has ${t.rows}`,
        );
      tables[at] = { rows, sha256: await sha256File(file) };
    });
    const people = m.tables.findIndex((t) => t.name === "people");
    if (named.size > 0 && people >= 0) {
      const file = join(dir, "tables", "people.jsonl");
      const listed = new Set(
        readFileSync(file, "utf8")
          .split("\n")
          .slice(1)
          .filter((l) => l !== "")
          .map((l) => (JSON.parse(l) as [number, string | null])[0]),
      );
      const more = [...named].filter(([id]) => !listed.has(id));
      appendFileSync(file, more.map((r) => JSON.stringify(r) + "\n").join(""));
      tables[people] = {
        rows: tables[people]!.rows + more.length,
        sha256: await sha256File(file),
      };
    }
    m.tables.forEach((t, at) => (contents.tables[t.name] = tables[at]!));
    for (let i = 0; i < m.prefixes.length; i++) {
      let cursor = "";
      do {
        const page = await c.json<{
          objects: { path: string }[];
          cursor?: string | null;
        }>(
          "GET",
          `${api}/export/${m.id}/objects?prefix=${i}&cursor=${encodeURIComponent(cursor)}`,
        );
        // An object deleted after it was listed (a CI log past its window, an asset someone
        // removed) is recorded as gone, not a failure: the rows of the moment still name it, and
        // a restore's first retention pass removes what is past its window anyway.
        const got: (ObjectEntry | null)[] = [];
        await pool([...page.objects.keys()], EXPORT_WIDTH, async (at) => {
          got[at] = await download(
            c,
            api,
            m.id,
            page.objects[at]!.path,
            dir,
            true,
            undefined,
            progress,
          );
        });
        page.objects.forEach((o, at) => {
          const entry = got[at];
          if (entry !== null && entry !== undefined)
            contents.objects.push(entry);
          else (contents.gone ??= []).push(o.path);
        });
        cursor = page.cursor ?? "";
      } while (cursor !== "");
    }
    const grantsFile = join(dir, "grants.json");
    writeFileSync(
      grantsFile,
      JSON.stringify(
        // Who may use a wiki is its repository's to say: it has no grants of its own to ask for.
        isWikiExport(dir)
          ? ({ collaborators: [], teams: [], shutOut: [] } satisfies Grants)
          : await exportGrants(c, api, m.id),
        null,
        2,
      ) + "\n",
    );
    contents.grants = { sha256: await sha256File(grantsFile) };
    const keys = await exportKeys(c, api, m.id);
    const keysFile = join(dir, "keys.json");
    writeFileSync(keysFile, JSON.stringify(keys, null, 2) + "\n");
    contents.keys = {
      sha256: await sha256File(keysFile),
      keys: keys.keys.length,
      users: keys.users.length,
      used: keys.used.length,
    };
  } catch (e) {
    // Deleted for good while it was read: nothing of it answers any more. Which it was is the listing's to
    // say (backupAll), since a fault would answer the same.
    if (
      e instanceof StatusError &&
      e.status === 404 &&
      !e.message.includes("no such export")
    )
      throw new RepoGone(full, e.message);
    throw e;
  } finally {
    clearInterval(told);
    clearInterval(hold);
    openExports.delete(m.id);
    await drop().catch(() => {});
  }
  contents.complete = true;
  contents.seconds = (Date.now() - t0) / 1000;
  writeFileSync(
    join(dir, "contents.json"),
    JSON.stringify(contents, null, 2) + "\n",
  );
  return contents;
}

/**
 * Whether a git pack's bytes are the ones git wrote: a pack ends with the SHA-1 of all before it. The
 * sha256 a backup records is of the bytes that came, so it vouches for a pack that came damaged.
 */
class PackSum {
  readonly #sum = createHash("sha1");
  #tail: Buffer = Buffer.alloc(0);
  update(chunk: Buffer): void {
    const all = Buffer.concat([this.#tail, chunk]);
    const end = Math.max(0, all.length - 20);
    this.#sum.update(all.subarray(0, end));
    this.#tail = all.subarray(end);
  }
  whole(): boolean {
    return this.#sum.digest().equals(this.#tail);
  }
}

/** The packs a finished earlier export lists, by path, each with the file it lies in. */
function heldPacks(
  previous: string,
): Map<string, { entry: ObjectEntry; file: string }> {
  const held = new Map<string, { entry: ObjectEntry; file: string }>();
  let contents: Contents;
  try {
    contents = JSON.parse(
      readFileSync(join(previous, "contents.json"), "utf8"),
    ) as Contents;
  } catch {
    return held; // None yet, or one that can't be read: every pack is fetched.
  }
  if (contents.complete !== true) return held;
  for (const entry of contents.objects)
    if (entry.path.startsWith("packs/"))
      held.set(entry.path, {
        entry,
        file: join(previous, localPath(entry.path)),
      });
  return held;
}

/**
 * An earlier export's pack linked into `dir`, with no fetch, or null for one to fetch: none held, not
 * the length the server lists, or bytes that aren't the ones recorded or fail git's own checksum, so
 * damage never passes into the next backup. A disk that takes no hard links has its packs fetched.
 */
async function reuse(
  held: { entry: ObjectEntry; file: string } | undefined,
  bytes: number,
  dir: string,
): Promise<ObjectEntry | null> {
  if (held === undefined || held.entry.size !== bytes) return null;
  const file = join(dir, localPath(held.entry.path));
  try {
    const h = createHash("sha256");
    const sum = new PackSum();
    for await (const chunk of createReadStream(
      held.file,
    ) as AsyncIterable<Buffer>) {
      h.update(chunk);
      sum.update(chunk);
    }
    if (h.digest("hex") !== held.entry.sha256 || !sum.whole()) return null;
    mkdirSync(dirname(file), { recursive: true });
    linkSync(held.file, file);
  } catch {
    return null;
  }
  return held.entry;
}

async function download(
  c: Client,
  api: string,
  id: string,
  path: string,
  dir: string,
  mayBeGone = false,
  /** The length it must come to, where the manifest says (a pack). */
  bytes?: number,
  /** Where the bytes that come are counted as they come, for the run's progress lines. */
  progress?: { bytes: number; objects: number },
  /** Told each try's bytes, a fresh one for each: a pack's own checksum (PackSum). */
  summed?: () => PackSum,
): Promise<ObjectEntry | null> {
  const file = join(dir, localPath(path));
  mkdirSync(dirname(file), { recursive: true });
  for (let attempt = 1; ; attempt++) {
    const r = await c.req(
      "GET",
      `${api}/export/${id}/object?path=${encodeURIComponent(path)}`,
      { ok: mayBeGone ? [200, 404] : [200] },
    );
    if (r.status === 404) {
      await r.arrayBuffer();
      return null;
    }
    const h = createHash("sha256");
    const sum = summed?.();
    let size = 0;
    try {
      await pipeline(
        Readable.fromWeb(r.body!),
        async function* (src: AsyncIterable<Buffer>) {
          for await (const chunk of src) {
            h.update(chunk);
            sum?.update(chunk);
            size += chunk.length;
            if (progress !== undefined) progress.bytes += chunk.length;
            yield chunk;
          }
        },
        createWriteStream(file),
      );
      if (bytes !== undefined && size !== bytes)
        throw new Error(
          `${path}: ${String(size)} bytes came, the export lists ${String(bytes)}`,
        );
    } catch (e) {
      // Cut off or short: the whole object again, over what came.
      if (progress !== undefined) progress.bytes -= size;
      if (attempt >= BODY_TRIES) throw e;
      log(
        `GET ${api}/export/${id}/object: cut off after ${String(size)} bytes: ${told(e)}; trying again`,
      );
      await bodyWait(attempt);
      continue;
    }
    if (progress !== undefined) progress.objects++;
    return { path, size, sha256: h.digest("hex") };
  }
}

/** Check an export's files against contents.json. Returns problems ([] when whole). */
export async function verifyExport(dir: string): Promise<string[]> {
  const problems: string[] = [];
  const contents = JSON.parse(
    readFileSync(join(dir, "contents.json"), "utf8"),
  ) as Contents;
  if (contents.complete !== true) problems.push("the export did not finish");
  for (const [t, v] of Object.entries(contents.tables)) {
    const f = join(dir, "tables", `${t}.jsonl`);
    if (!existsSync(f)) problems.push(`missing ${f}`);
    else if ((await sha256File(f)) !== v.sha256)
      problems.push(`${f} has changed`);
  }
  if (contents.grants !== undefined) {
    const f = join(dir, "grants.json");
    if (!existsSync(f)) problems.push(`missing ${f}`);
    else if ((await sha256File(f)) !== contents.grants.sha256)
      problems.push(`${f} has changed`);
  }
  if (contents.keys !== undefined) {
    const f = join(dir, "keys.json");
    if (!existsSync(f)) problems.push(`missing ${f}`);
    else if ((await sha256File(f)) !== contents.keys.sha256)
      problems.push(`${f} has changed`);
  }
  for (const o of contents.objects) {
    const f = join(dir, localPath(o.path));
    if (!existsSync(f)) problems.push(`missing ${f}`);
    else if (statSync(f).size !== o.size || (await sha256File(f)) !== o.sha256)
      problems.push(`${f} has changed`);
  }
  return problems;
}

/** A name only a wiki may have now. A repository named so before wikis were kept its name. */
const NAMED_WIKI = /\.wiki$/i;

/** Restore the export in `dir` into `full`, as a site administrator (made if it doesn't exist; it must be empty). */
export async function restoreRepo(
  c: Client,
  dir: string,
  full: string,
  /**
   * Told the restore's id as soon as the repository's object gives it, before anything is sent into
   * it; and again, `committing`, before its commit is first asked for, from when it can't be abandoned
   * and begun again but goes on (commitRestore).
   */
  begun?: (id: string, committing?: true) => Promise<void>,
) {
  const problems = await verifyExport(dir);
  if (problems.length > 0)
    throw new Error(
      `the export in ${dir} isn't whole:\n  ${problems.join("\n  ")}`,
    );
  const m = JSON.parse(
    readFileSync(join(dir, "manifest.json"), "utf8"),
  ) as Manifest;
  const contents = JSON.parse(
    readFileSync(join(dir, "contents.json"), "utf8"),
  ) as Contents;
  const { owner, name } = ownerAndName(full);
  const wiki = NAMED_WIKI.test(name);
  // Its readers would be the other repository's, which may be public while this one was private.
  if (wiki && !isWikiExport(dir))
    throw new Error(
      `${full} is a repository of its own in the backup, and names ending .wiki are kept for wikis now: restore it under another name (backup restore <dir> <owner/name>)`,
    );
  const api = repoPath(owner + "/" + name);
  // As GitHub's REST: 404 both when it doesn't exist and when the caller can't read it.
  // REST answers 404 for every wiki, as GitHub's does, so a wiki isn't asked for there: making it
  // answers 200 when its repository already has one.
  let missing = wiki;
  if (!wiki) {
    const exists = await c.req("GET", v3Path({ owner, name }), {
      ok: [200, 404],
    });
    await exists.arrayBuffer();
    missing = exists.status === 404;
  }
  if (missing) {
    // The restore's administrator makes it under any owner. 422: it exists, unseen by one with no
    // role there, and the restore refuses it unless it's empty.
    const made = await c.req("POST", "/api/admin/repos", {
      body: wiki ? { owner, name, wiki } : { owner, name },
      // 200: a wiki its repository already has.
      ok: [200, 201, 422],
    });
    await made.arrayBuffer();
  }
  const { id } = await c.json<{ id: string }>("POST", `${api}/restore`, {
    body: { manifest: m },
  });
  await begun?.(id);
  for (const o of contents.objects)
    await upload(c, api, id, o, join(dir, localPath(o.path)));
  for (const t of m.tables) {
    if (t.unknown === true) {
      log(
        `${full}: ${t.name}'s ${String(t.rows)} rows stay in the copy: githost didn't know the table when it was exported`,
      );
      continue;
    }
    const lines = readFileSync(join(dir, "tables", `${t.name}.jsonl`), "utf8")
      .split("\n")
      .filter(Boolean);
    const { columns } = JSON.parse(lines.shift()!) as { columns: string[] };
    let unfound = 0;
    for (const rows of tablePages(lines)) {
      const r = await c.json<{ unfound?: number }>(
        "POST",
        `${api}/restore/${id}/tables/${encodeURIComponent(t.name)}`,
        { body: { columns, rows } },
      );
      unfound += r.unfound ?? 0;
    }
    // People the backup names by a login this instance has no account for: their part reads as the ghost.
    if (unfound > 0)
      log(
        `${full}: ${String(unfound)} of the people it names aren't here, so what they did reads as the ghost's`,
      );
  }
  if (contents.keys !== undefined) await restoreKeys(c, api, id, dir);
  await begun?.(id, true);
  return await commitRestore(c, api, id);
}

/**
 * Restore `id`'s commit, asked for until it's done: each answer is a bounded part of it (the
 * repository's object writes at most so much a request), and each ask goes on where the last stopped,
 * so one asked again after a stop loses nothing. `api` is the repository's path (repoPath).
 */
export async function commitRestore(
  c: Client,
  api: string,
  id: string,
): Promise<{ rows: number }> {
  for (;;) {
    const r = await c.json<{ done: boolean; rows: number }>(
      "POST",
      `${api}/restore/${encodeURIComponent(id)}/commit`,
    );
    if (r.done) return { rows: r.rows };
  }
}

/**
 * A table's rows in the pages a restore sends: each at most 2 MiB of JSON and at most 5,000 rows
 * (the export's own page; restore-ops refuses one over twice that), and never empty.
 */
export function* tablePages(
  lines: readonly string[],
  maxBytes = 2 << 20,
  maxRows = 5_000,
): Generator<unknown[]> {
  for (let i = 0; i < lines.length;) {
    const rows: unknown[] = [];
    let bytes = 0;
    for (
      let line = lines[i];
      line !== undefined &&
      (rows.length === 0 ||
        (bytes + line.length < maxBytes && rows.length < maxRows));
      line = lines[++i]
    ) {
      bytes += line.length;
      rows.push(JSON.parse(line));
    }
    yield rows;
  }
}

async function upload(
  c: Client,
  api: string,
  id: string,
  o: ObjectEntry,
  file: string,
) {
  const q = `path=${encodeURIComponent(o.path)}`;
  const size = statSync(file).size;
  const PART = 64 << 20;
  if (size <= PART) {
    await c.req("PUT", `${api}/restore/${id}/object?${q}`, {
      raw: readFileSync(file),
      headers: { "content-type": "application/octet-stream" },
    });
    return;
  }
  const { upload: u, partSize } = await c.json<{
    upload: string;
    partSize: number;
  }>("POST", `${api}/restore/${id}/uploads?${q}`);
  const fh = await open(file);
  const parts: unknown[] = [];
  try {
    for (let n = 1, off = 0; off < size; n++, off += partSize) {
      const buf = Buffer.alloc(Math.min(partSize, size - off));
      await fh.read(buf, 0, buf.length, off);
      parts.push(
        await c.json(
          "PUT",
          `${api}/restore/${id}/uploads/${u}/parts/${n}?${q}`,
          { raw: buf },
        ),
      );
    }
  } finally {
    await fh.close();
  }
  await c.json("POST", `${api}/restore/${id}/uploads/${u}/complete?${q}`, {
    body: { parts },
  });
}

// ---- accounts ----

/** Every page of a list that links the next one (Link: rel="next"). */
export async function* pages<T>(
  c: Client,
  path: string | null,
): AsyncGenerator<T[]> {
  while (path !== null) {
    const r = await c.req("GET", path);
    yield (await r.json()) as T[];
    const next = /<([^>]+)>;\s*rel="next"/.exec(
      r.headers.get("link") ?? "",
    )?.[1];
    path =
      next !== undefined
        ? new URL(next, c.base).pathname + new URL(next, c.base).search
        : null;
  }
}

// 3: an agent's creator (login), grant (repositories by owner/name) and `chosen`, the ceiling a person
// chose for it, which a restore gives back with its grant (PUT /api/admin/accounts/:login/grant's
// `chosen`); and, on an owner's line, `agentsAll`: its agents holding all of its repositories, given
// back once the repositories are (PUT /api/admin/accounts/:owner/agents/:agent/all). Since 2026-12-19 an
// agent's line also carries `stopped`, the stop that stood on it, which a restore makes it with; a line
// without it is from before, and can't say (restoreAccounts). An agent's line also carries
// `endedAt`, when its access last ended (githost#188); a line without it can't say, and the restore is
// taken as the end, so nothing given before comes back.
// 4: an agent's line carries `may_start`, whether it may make and start agents (githost#530), which
// its restore makes it with; its grant never names `agents`, which this version refuses. Only 4 is
// read: an older backup is refused whole, before anything is made. Restore it on the version that
// made it, then upgrade, which turns each grant's `agents` into the switch.
const ACCOUNTS_FORMAT = 4;

/** An account as the instance's list names it: an agent as `owner/name`, a "Bot". */
export interface ListedAccount {
  readonly name: string;
  readonly type: string;
}

/**
 * `save` each account the instance lists. One that answers 404 partway has usually been deleted since
 * it was listed (an organization, with its agents: githost#362), so the rest go on. Then the list is
 * read again: one no longer on it is left out, and one still there is saved once more, since it may
 * have been restored, or a team of it deleted as it was read. A second 404 fails the whole pass: a route
 * or a seal at fault would answer it for every account. `save` keeps nothing until it has read it all.
 */
export async function eachAccount(
  c: Client,
  save: (account: ListedAccount) => Promise<void>,
): Promise<void> {
  const list = "/api/admin/export/accounts?limit=500";
  const missed = new Set<string>();
  for await (const page of pages<ListedAccount>(c, list))
    for (const account of page)
      try {
        await save(account);
      } catch (e) {
        if (!(e instanceof StatusError) || e.status !== 404) throw e;
        missed.add(account.name);
      }
  if (missed.size === 0) return;
  for await (const page of pages<ListedAccount>(c, list))
    for (const account of page) {
      if (!missed.delete(account.name)) continue;
      try {
        await save(account);
      } catch (e) {
        if (!(e instanceof StatusError) || e.status !== 404) throw e;
        throw new Error(
          `${account.name} is listed still, yet it answered 404 twice: ${e.message}`,
        );
      }
    }
  for (const name of missed) log(`${name}: deleted during the run`);
}

/** The export's line for one account: what it is, and what's held under it. */
async function accountAsBackedUp(c: Client, name: string): Promise<Account> {
  const a = await c.json<Account>(
    "GET",
    `/api/admin/accounts/${encodeURIComponent(name)}`,
  );
  // The plan set for it, if plans are configured (404 when they aren't) and one was set (else the default).
  if (a.type !== "Bot") {
    const r = await c.req(
      "GET",
      `/api/admin/accounts/${encodeURIComponent(a.login)}/plan`,
      { ok: [200, 404] },
    );
    if (r.status === 200)
      a.plan =
        ((await r.json()) as { assignment?: { plan: string } | null })
          .assignment ?? null;
    else await r.arrayBuffer();
    // Its agents holding all of its repositories, a page at a time.
    const held: AllOf[] = [];
    for (let after = 0; ;) {
      const page = await c.json<{
        agents: AllOf[];
        unnamed: number[];
        next: number | null;
      }>(
        "GET",
        `/api/admin/accounts/${encodeURIComponent(a.login)}/agents-all?after=${after}`,
      );
      held.push(...page.agents);
      for (const id of page.unnamed)
        log(
          `backup: accounts: agent ${id}, holding all of an owner's repositories, has no name here (or its giver hasn't), so that isn't in the backup`,
        );
      if (page.next === null) break;
      after = page.next;
    }
    if (held.length > 0) a.agentsAll = held;
  }
  if (a.type === "Organization") {
    const org = `/api/admin/orgs/${encodeURIComponent(a.login)}`;
    // Every page, `after` the last row's id, until one comes back empty: a page can be
    // shorter than asked (100 at most) with more to come. An id stays one account's or team's
    // whatever it's called, and whether or not it's retired.
    const all = async <T extends { id: number }>(path: string) => {
      const rows: T[] = [];
      for (let after = ""; ;) {
        const page = await c.json<T[]>(
          "GET",
          `${path}?limit=100&after=${encodeURIComponent(after)}`,
        );
        const last = page.at(-1);
        if (last === undefined) return rows;
        rows.push(...page);
        after = String(last.id);
      }
    };
    // Before the members, as a repository's before its collaborators (exportGrants).
    a.invitations = await exportInvitations(c, `${org}/invitations`, org);
    a.members = restorable(await all<ListedMember>(`${org}/members`));
    a.teams = [];
    for (const t of await all<{ id: number; slug: string; name: string }>(
      `${org}/teams`,
    )) {
      const members = restorable(
        await all<ListedMember>(
          `${org}/teams/${encodeURIComponent(t.slug)}/members`,
        ),
      );
      a.teams.push({
        slug: t.slug,
        name: t.name,
        members: members.map((m) => m.login),
        maintainers: members
          .filter((m) => m.role === "maintainer")
          .map((m) => m.login),
      });
    }
  }
  return a;
}

/**
 * Export the instance's accounts (an administrator's token) into `file`, one JSON line each:
 * profile, an org's members and teams, sign-in identities, the plan set for it. Never a token, session or secret.
 * One bounded request per account (and per page of an org's members). Returns the count.
 */
export async function exportAccounts(c: Client, file: string): Promise<number> {
  const tmp = `${file}.partial`;
  mkdirSync(dirname(file), { recursive: true });
  const out = createWriteStream(tmp);
  // The instance's sign-in settings and invites (never the claim: the restoring instance has its own).
  const {
    name,
    join: joinMode,
    domains,
    verifiedEmail,
    invites,
  } = await c.json<Signin>("GET", "/api/admin/signin");
  const signin = { name, join: joinMode, domains, verifiedEmail, invites };
  out.write(
    JSON.stringify({
      format: ACCOUNTS_FORMAT,
      exported_at: new Date().toISOString(),
      base: c.base,
      signin,
    }) + "\n",
  );
  let n = 0;
  // From D1's primary (GET /api/admin/export/accounts).
  try {
    await eachAccount(c, async ({ name: login }) => {
      const a = await accountAsBackedUp(c, login);
      out.write(JSON.stringify(a) + "\n");
      n++;
    });
  } finally {
    // Closed when a pass fails too, so nothing is still writing once this has thrown.
    await new Promise<void>((d, f) =>
      out.end((e: Error | null | undefined) =>
        e === null || e === undefined ? d() : f(e),
      ),
    );
  }
  renameSync(tmp, file);
  return n;
}

/**
 * The acceptance interface's own accounts (lower case): its fixtures, which a new instance makes for
 * itself. A restore leaves them out, with the repositories they own, and counts them.
 */
export const INTERFACE_OWN: ReadonlySet<string> = new Set([
  "acceptance",
  "acceptance-agents",
]);

/**
 * Recreate the accounts in `file` on this instance (an administrator's token): people, then
 * organizations, then agents (whose owners must exist), then members and teams, then revocations.
 * Through the ordinary calls, so events and indexes follow. An account whose login is taken is
 * left as it is. Nobody gets a usable credential: people sign in again through their provider,
 * and an administrator gives agents new tokens. Returns {made, existing, failed}.
 */
/**
 * The instance's sign-in settings and invites from the head of `file` (accounts.jsonl): its name, its
 * domains and the invitations outstanding. Joining stays by invitation, whatever the backup had:
 * nobody has looked at what came back yet, and a second instance may never be meant to open. Answers
 * who could join before, when that was more, for the administrator to set again. After the accounts'
 * identities, which would use the invitations up again. Never the claim: the instance has its own.
 */
export async function restoreSignin(
  c: Client,
  file: string,
): Promise<{ failed: AccountFailure[]; joinWas?: JoinWas }> {
  const first = readFileSync(file, "utf8").split("\n", 1)[0] ?? "{}";
  const s = (JSON.parse(first) as { signin?: Signin }).signin;
  const failed: AccountFailure[] = [];
  if (s === undefined) return { failed };
  const login = "(sign-in settings)";
  const step = async (what: string, f: () => Promise<unknown>) => {
    try {
      await f();
    } catch (e) {
      failed.push({ login, step: what, error: (e as Error).message });
    }
  };
  await step("instance name", () =>
    c.json("PUT", "/api/admin/instance", { body: { name: s.name } }),
  );
  await step("join policy", () =>
    c.json("PUT", "/api/admin/signin", {
      body: {
        join: "invite",
        domains: s.domains,
        verifiedEmail: s.verifiedEmail,
      },
    }),
  );
  for (const i of s.invites ?? [])
    await step(`invite ${i.email}`, () =>
      c.json("POST", "/api/admin/signin/invites", { body: i }),
    );
  return s.join === "open" || s.join === "domains"
    ? { failed, joinWas: s.join }
    : { failed };
}

/**
 * What a restore started again knows of the run before it (restore-run.ts, from the engine's
 * RestoreDomain): the accounts it made, which are taken as made again, so their members, teams and
 * grants aren't passed over as an account that was there already; and where to say each one it makes.
 */
export interface AccountsResume {
  readonly made: ReadonlySet<string>;
  readonly onMade: (login: string) => Promise<void>;
}

/** The ids an account had before the instance it's restored onto, its id there last (#197). */
function formerIdsOf(a: Account): number[] {
  return [...(a.formerIds ?? []), ...(a.id === undefined ? [] : [a.id])];
}

/**
 * The directory's id ranges (packages/directory/src/read.ts, which the backup's image doesn't carry):
 * a person's or an organization's below AGENT_IDS, an owned agent's from it, and from
 * LEGACY_AGENT_IDS an agent's made before agents' ids were kept under 2^31, a range no id is given
 * from any more.
 */
const AGENT_IDS = 2 ** 30;
const LEGACY_AGENT_IDS = 2 ** 40;

/**
 * Every id this instance gives from now on above every id the backup holds (#197): its accounts',
 * the ids they had before, and those its repositories' people tables name (retired agents and deleted
 * accounts among them). So a commit's noreply address that names a backup's id never names someone
 * made here since. Before any account is made; the same again changes nothing.
 */
async function raiseIdsPast(
  c: Client,
  from: BackupReader,
  repos: readonly string[],
): Promise<{ account: number; agent: number }> {
  const ids = readFileSync(join(from.root, "accounts.jsonl"), "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .slice(1)
    .flatMap((l) => formerIdsOf(JSON.parse(l) as Account));
  for (const full of repos) {
    const text = await from.file(full, "tables/people.jsonl");
    if (text === null) continue;
    const [h, ...rows] = text.split("\n").filter((l) => l !== "");
    const at = (JSON.parse(h!) as { columns: string[] }).columns.indexOf("id");
    for (const r of rows) {
      const id = (JSON.parse(r) as unknown[])[at];
      if (typeof id === "number") ids.push(id);
    }
  }
  const above = { account: 0, agent: 0 };
  for (const id of ids)
    if (id < AGENT_IDS) above.account = Math.max(above.account, id);
    else if (id < LEGACY_AGENT_IDS) above.agent = Math.max(above.agent, id);
  const r = await c.req("POST", "/api/admin/ids-above", {
    body: above,
    ok: [204],
    again: true,
  });
  await r.arrayBuffer();
  return above;
}

export async function restoreAccounts(
  c: Client,
  file: string,
  resume: AccountsResume = { made: new Set(), onMade: async () => {} },
): Promise<AccountsRestored> {
  const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
  const head = JSON.parse(lines.shift()!) as {
    format: number;
    signin?: Signin;
  };
  if (head.format !== ACCOUNTS_FORMAT)
    throw new Error(
      `accounts format ${head.format}: this githost reads only ${ACCOUNTS_FORMAT}, which backups from this version write. Restore it on the version that made it, then upgrade`,
    );
  // The acceptance interface's agents and their holder aren't restored: `acceptance-agents` is a
  // reserved name no create takes, and the interface that makes them (POST /acceptance/agents) takes
  // ACCEPTANCE_TOKEN alone, which opens nothing else a restore calls.
  const read = lines.map((l) => JSON.parse(l) as Account);
  const own = (a: Account): boolean =>
    INTERFACE_OWN.has(a.login.toLowerCase()) ||
    INTERFACE_OWN.has((a.owner ?? "").toLowerCase());
  const leftOut = read.filter(own).map((a) => a.login);
  const all = read.filter((a) => !own(a));
  const made: string[] = [],
    existing: string[] = [],
    failed: AccountFailure[] = [],
    grants: AgentGrant[] = [],
    agentsAll: (AllOf & { owner: string })[] = [];
  const step = async (
    a: { login: string },
    what: string,
    f: () => Promise<unknown>,
  ) => {
    try {
      await f();
    } catch (e) {
      failed.push({ login: a.login, step: what, error: (e as Error).message });
    }
  };
  const create = async (
    a: Account,
    method: "POST" | "PUT",
    path: string,
    body: unknown,
  ) => {
    const r = await c.req(method, path, { body, ok: [201, 409] });
    const out =
      r.status === 201
        ? ((await r.json()) as {
            restore?: { creator?: string; grant?: string };
          })
        : (await r.arrayBuffer(), null);
    // Made by this run before its Container stopped: as made now, with what follows from it.
    const before = r.status === 409 && resume.made.has(a.login.toLowerCase());
    (r.status === 201 || before ? made : existing).push(a.login);
    if (r.status === 201) await resume.onMade(a.login.toLowerCase());
    if (before) return a.type === "Bot" ? { restore: tree(a) } : {};
    return out;
  };
  const fresh = new Set<string>();
  // Agents after their creators (an agent's agents after it): the chain is built from the creator.
  const byLogin = new Map<string, Account>(
    all.map((a): [string, Account] => [a.login.toLowerCase(), a]),
  );
  const depth = (a: Account, seen = 0): number => {
    const creator = a.creator ?? "";
    const up = creator !== "" ? byLogin.get(creator.toLowerCase()) : undefined;
    return up?.type === "Bot" && seen < 8 ? 1 + depth(up, seen + 1) : 0;
  };
  const bots = all
    .filter((a) => a.type === "Bot")
    .sort((x, y) => depth(x) - depth(y));
  const order = [
    ...all.filter((a) => a.type === "User"),
    ...all.filter((a) => a.type === "Organization"),
    ...bots,
  ];
  // What a restore tells the server about an agent: who made it, and whether it had a grant (set
  // once its repositories are back: restoreAll).
  const tree = (a: Account) => ({
    creator: a.creator ?? null,
    grant: a.grant !== undefined && a.grant !== null ? "pending" : null,
    // Made stopped, as it was: never here unstopped (#197).
    stopped: a.stopped ?? null,
    // Whether it may start agents, as it was (githost#530).
    may_start: a.may_start,
    // Its access ended when it did there, not at this restore, so what it was given since is its own (#188).
    ...(a.endedAt === undefined ? {} : { endedAt: a.endedAt }),
  });
  for (const a of order) {
    // A format-4 agent line always says whether it may start agents (githost#530): one that doesn't is
    // damaged, and isn't made, rather than made wider or narrower than it was.
    if (a.type === "Bot" && typeof a.may_start !== "boolean") {
      failed.push({
        login: a.login,
        step: "may_start",
        error:
          "its line doesn't say whether it may start agents, so the backup is damaged here: not restored",
      });
      continue;
    }
    await step(a, "create", async () => {
      const ok =
        a.type === "Organization"
          ? await create(a, "POST", "/api/admin/orgs", {
              // With no owner yet: its members come back in a later step, its owners among them.
              login: a.login,
              fullName: a.name,
              bio: a.bio,
              baseRole: a.baseRole,
              createdAt: a.createdAt ?? null,
            })
          : // A person by login, an agent by its `owner/name`, as the backup has them.
            await create(
              a,
              "PUT",
              `/api/admin/accounts/${encodeURIComponent(a.login)}`,
              {
                admin: a.siteAdmin,
                fullName: a.name,
                bio: a.bio,
                token: false,
                // When it was made, as the source had it (#197): its page and lists show it.
                createdAt: a.createdAt ?? null,
                // Its ids before this instance (#197): a commit's noreply address naming one is its.
                formerIds: formerIdsOf(a),
                ...(a.type === "Bot" ? { restore: tree(a) } : {}),
              },
            );
      if (ok !== null) fresh.add(a.login);
      // At once: its agents, then its repositories, are counted against its limits, and its issues
      // name its types by number (#197).
      if (ok !== null && a.limits !== undefined)
        await step(a, "limits and issue types", () =>
          c.req(
            "POST",
            `/api/admin/accounts/${encodeURIComponent(a.login)}/settings`,
            {
              body: { limits: a.limits, issueTypes: a.issueTypes ?? null },
              ok: [204],
              again: true,
            },
          ),
        );
      // A backup from before stops were kept can't say whether one stood (#197): said, not guessed.
      if (ok !== null && a.type === "Bot" && !("stopped" in a))
        failed.push({
          login: a.login,
          step: "stopped",
          error:
            "this backup is from before stops were kept, so whether someone had stopped it isn't known: it comes back not stopped, and its owner stops it again if they had",
        });
      const r = ok?.restore;
      if (r?.creator === "unresolved")
        failed.push({
          login: a.login,
          step: "creator",
          error: `its creator ${a.creator} isn't here, or can't have made it: restored with no access (an administrator grants it: PUT /api/admin/accounts/${a.login}/grant)`,
        });
      else if (r?.grant === "pending")
        grants.push({
          login: a.login,
          grant: a.grant,
          chosen: a.chosen ?? null,
        });
    });
  }
  // A backup from before these were kept (#197): said once, for the whole of it.
  if (
    order.some(
      (a) => a.type !== "Bot" && fresh.has(a.login) && a.limits === undefined,
    )
  )
    failed.push({
      login: "(every account)",
      step: "limits and issue types",
      error:
        "this backup is from before they were kept: each organization starts with githost's own issue types, which its issues then carry by number, and each account with the default limits",
    });
  const agents = new Set(
    all.filter((a) => a.type === "Bot").map((a) => a.login.toLowerCase()),
  );
  for (const a of all) {
    if (!fresh.has(a.login)) continue;
    const org = `/api/admin/orgs/${encodeURIComponent(a.login)}`;
    // People first: a person's agent is a member only while they are. An agent owns no organization,
    // so one an older backup has as an owner comes back as a member, and the report says so.
    const isAgent = (login: string): boolean => agents.has(login.toLowerCase());
    for (const m of (a.members ?? []).toSorted(
      (x, y) => Number(isAgent(x.login)) - Number(isAgent(y.login)),
    )) {
      const demoted = m.role === "owner" && isAgent(m.login);
      await step(a, `member ${m.login}`, () =>
        c.json("PUT", `${org}/members/${encodeURIComponent(m.login)}`, {
          body: { role: demoted ? "member" : m.role },
        }),
      );
      if (demoted)
        failed.push({
          login: a.login,
          step: `member ${m.login}`,
          error:
            "an agent can't own an organization: restored as a member (a person who owns it can make another person an owner)",
        });
    }
    for (const t of a.teams ?? []) {
      await step(a, `team ${t.slug}`, () =>
        c.json("POST", `${org}/teams`, {
          body: { name: t.name, slug: t.slug },
        }),
      );
      const maintainers = new Set(t.maintainers ?? []);
      for (const l of t.members)
        await step(a, `team ${t.slug} member ${l}`, () =>
          c.json(
            "PUT",
            `${org}/teams/${encodeURIComponent(t.slug)}/members/${encodeURIComponent(l)}`,
            { body: maintainers.has(l) ? { role: "maintainer" } : {} },
          ),
        );
    }
    for (const f of await reinvite(
      c,
      `${org}/invitations`,
      (a.invitations ?? []).filter(
        (i) => !INTERFACE_OWN.has(i.login.toLowerCase()),
      ),
      new Set([...fresh].map((l) => l.toLowerCase())),
    ))
      failed.push({
        login: a.login,
        step: `invitation to ${f.login}`,
        error: f.error,
      });
    if (a.plan !== undefined && a.plan !== null)
      await step(a, `plan ${a.plan.plan}`, () =>
        c.json(
          "PUT",
          `/api/admin/accounts/${encodeURIComponent(a.login)}/plan`,
          { body: a.plan },
        ),
      );
    if (a.rateLimit !== undefined && a.rateLimit !== null)
      await step(a, "rate limit", () =>
        c.json(
          "PATCH",
          `/api/admin/users/${encodeURIComponent(a.login)}/rate_limit`,
          { body: { rate_limit: a.rateLimit } },
        ),
      );
    for (const id of a.identities ?? [])
      await step(a, `identity ${id.provider}`, () =>
        c.json(
          "POST",
          `/api/admin/accounts/${encodeURIComponent(a.login)}/identities`,
          { body: id },
        ),
      );
    if (a.revoked === true)
      await step(a, "revoke", () =>
        c.req(
          "POST",
          `/api/admin/accounts/${encodeURIComponent(a.login)}/revoke`,
          { ok: [200] },
        ),
      );
  }
  // Only an owner made here: one that was here already keeps what it holds.
  for (const a of all)
    if (fresh.has(a.login))
      for (const held of a.agentsAll ?? [])
        agentsAll.push({ owner: a.login, ...held });
  // Each agent made here, with the end its line says: one that can't say keeps the restore as its end.
  const homes: RestoreHome[] = all.flatMap((a) =>
    a.type === "Bot" && fresh.has(a.login)
      ? [
          a.endedAt === null || typeof a.endedAt === "string"
            ? { login: a.login, endedAt: a.endedAt }
            : { login: a.login },
        ]
      : [],
  );
  return { made, existing, leftOut, failed, grants, agentsAll, homes };
}

/**
 * Give restored agents their grants back, with any choice a person made of them (#105), once their
 * repositories are restored (the names must resolve here). One that doesn't stays with no access and is listed. A repository just restored
 * reaches the read copy a moment later: a missing one is asked again for up to 30 s.
 */
export async function regrantAgents(
  c: Client,
  grants: AgentGrant[],
): Promise<AccountFailure[]> {
  const failed: AccountFailure[] = [];
  for (const g of grants) {
    for (const t0 = Date.now(); ;) {
      const r = await c.req(
        "PUT",
        `/api/admin/accounts/${encodeURIComponent(g.login)}/grant`,
        {
          body: { grant: g.grant, chosen: g.chosen ?? null },
          ok: [200, 422, 404],
        },
      );
      const text = await r.text();
      if (r.status === 200) break;
      if (/no repository/.test(text) && Date.now() - t0 < 30_000) {
        await new Promise((d) => setTimeout(d, 500));
        continue;
      }
      failed.push({
        login: g.login,
        step: "grant",
        error: `${text.slice(0, 200)}: left with no access`,
      });
      break;
    }
  }
  return failed;
}

/** The most repositories one call tells an agent's home (its PUT /reach/grants/:accountId/backup takes 100). */
const KEY_REPOS_A_CALL = 100;

/**
 * The repositories, of those restored, whose keys.json gives each agent a key, by the agent's login: one
 * file each, read from the backup.
 */
export async function keyReposOf(
  from: Pick<BackupReader, "file">,
  restored: readonly string[],
): Promise<Map<string, string[]>> {
  const of = new Map<string, string[]>();
  for (const repo of restored) {
    const text = await from.file(repo, "keys.json");
    if (text === null) continue;
    const saved = JSON.parse(text) as Partial<SavedKeys>;
    const agents = new Set(
      (saved.users ?? []).flatMap((u) => {
        const agent: unknown =
          typeof u === "object" && u !== null ? Reflect.get(u, "agent") : null;
        return typeof agent === "string" ? [agent.toLowerCase()] : [];
      }),
    );
    for (const agent of agents) of.set(agent, [...(of.get(agent) ?? []), repo]);
  }
  return of;
}

/**
 * Set what each agent this restore made keeps at its home (#188), once its grants and repositories are
 * back: its end as its backup has it, in place of the ones the restore's own steps made there (its empty
 * first grant, a revocation, a grant given before its creator's), so what it was given before an end
 * stays unusable and what it was given after works; and the repositories whose keys it was given, which
 * its sessions ask for them. One that fails keeps the restore as its end and its keys unused, and is listed.
 */
export async function restoreHomes(
  c: Client,
  homes: readonly RestoreHome[],
  keyRepos: ReadonlyMap<string, readonly string[]>,
): Promise<AccountFailure[]> {
  const failed: AccountFailure[] = [];
  for (const h of homes) {
    const repos = keyRepos.get(h.login.toLowerCase()) ?? [];
    // A hundred a call, the most the home takes in one: every one, since a repository left out would
    // let the agents above this one replace tokens they can't on the instance it came from.
    for (let at = 0; at === 0 || at < repos.length; at += KEY_REPOS_A_CALL) {
      const r = await c.req(
        "PUT",
        `/api/admin/accounts/${encodeURIComponent(h.login)}/home`,
        {
          body: {
            ...(h.endedAt === undefined ? {} : { endedAt: h.endedAt }),
            keyRepos: repos.slice(at, at + KEY_REPOS_A_CALL),
          },
          ok: [204, 404, 422],
        },
      );
      const text = await r.text();
      if (!r.ok) {
        failed.push({
          login: h.login,
          step: "home",
          // The first call sets its end, so a later page's failure leaves the keys working and only
          // the rest of the repositories unrecorded.
          error:
            at === 0
              ? `${text.slice(0, 200)}: its end is the restore's, so the keys given to it here aren't usable until they're given again`
              : `${text.slice(0, 200)}: keys of ${String(repos.length - at)} repositories not recorded at its home, so its sessions don't find them and the agents above it may replace those tokens`,
        });
        break;
      }
    }
  }
  return failed;
}

/**
 * Give restored agents "all of" their owners' repositories back, with the giver the backup names, after
 * their own grants: the shut-out rows are back by then, so none gets into a repository it was kept out
 * of. An agent whose makers the owner's Tenant doesn't know yet (503) is asked again for up to 30 s. One
 * that isn't given back stays with what its own rows give, and is listed.
 */
export async function restoreAgentsAll(
  c: Client,
  held: readonly (AllOf & { owner: string })[],
): Promise<AccountFailure[]> {
  const failed: AccountFailure[] = [];
  for (const h of held) {
    for (const t0 = Date.now(); ;) {
      const r = await c.req(
        "PUT",
        `/api/admin/accounts/${encodeURIComponent(h.owner)}/agents/${encodeURIComponent(h.login)}/all`,
        {
          body: {
            role: h.role,
            ...(h.giverRoot !== null ? { giverRoot: h.giverRoot } : {}),
          },
          ok: [200, 404, 422, 503],
        },
      );
      const text = await r.text();
      if (r.status === 200) break;
      if (r.status === 503 && Date.now() - t0 < 30_000) {
        await new Promise((d) => setTimeout(d, 500));
        continue;
      }
      failed.push({
        login: h.login,
        step: "all-of",
        error: `${text.slice(0, 200)}: not given all of ${h.owner}'s repositories`,
      });
      break;
    }
  }
  return failed;
}

/** A row of an export's table, by column name: values as the JSONL holds them. */
type ExportRow = Record<string, unknown>;

/**
 * Grant a restored repository's export's collaborators and teams again, by login and slug, and shut
 * its shut-out agents out again, on an instance whose accounts were restored first. They go first,
 * so none gets in through its maker's grant meanwhile. Returns what failed.
 */
export async function regrant(
  c: Client,
  dir: string,
  full: string,
): Promise<Failure[]> {
  const failed: Failure[] = [];
  const rows = (t: string): ExportRow[] => {
    const f = join(dir, "tables", `${t}.jsonl`);
    if (!existsSync(f)) return [];
    const [h, ...ls] = readFileSync(f, "utf8").split("\n").filter(Boolean);
    const { columns } = JSON.parse(h!) as { columns: string[] };
    return ls.map((l) =>
      Object.fromEntries(
        (JSON.parse(l) as unknown[]).map((v, i): [string, unknown] => [
          columns[i]!,
          v,
        ]),
      ),
    );
  };
  // The grant columns read: text (refs may be null or absent), or the export isn't one this tool wrote.
  const text = (r: ExportRow, k: string): string => {
    const v = r[k];
    if (typeof v === "string") return v;
    throw new Error(`${full}: an exported grant's ${k} isn't text`);
  };
  const textOrNull = (r: ExportRow, k: string): string | null =>
    (r[k] ?? null) === null ? null : text(r, k);
  const where = ownerAndName(full);
  const at = where.owner + "/" + where.name;
  // grants.json, as this tool writes it now; an export from main held them as its tables.
  const file = join(dir, "grants.json");
  const grants: Grants = existsSync(file)
    ? (JSON.parse(readFileSync(file, "utf8")) as Grants)
    : {
        collaborators: rows("collaborators").map((r) => {
          const refs = textOrNull(r, "refs");
          return {
            login: text(r, "login"),
            role: text(r, "role"),
            refs:
              refs !== null && refs !== ""
                ? (JSON.parse(refs) as string[])
                : null,
            paths: null,
          };
        }),
        teams: rows("team_grants").map((r) => ({
          slug: text(r, "slug"),
          role: text(r, "role"),
        })),
      };
  const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
  for (const agent of grants.shutOut ?? [])
    await c
      .json(
        "PUT",
        `/api/admin/repos/${encodeURIComponent(at)}/grants/${encodeURIComponent(agent)}`,
        { body: { role: null } },
      )
      .catch((e: unknown) =>
        failed.push({ shutOut: agent, error: message(e) }),
      );
  for (const g of grants.collaborators)
    await c
      .json(
        "PUT",
        `/api/admin/repos/${encodeURIComponent(at)}/grants/${encodeURIComponent(g.login)}`,
        {
          body: {
            role: g.role,
            refs: g.refs,
            paths: g.paths,
            ...(g.giverRoot !== undefined && g.giverRoot !== null
              ? { giverRoot: g.giverRoot }
              : {}),
          },
        },
      )
      .catch((e: unknown) =>
        failed.push({ grant: g.login, error: message(e) }),
      );
  for (const g of grants.teams)
    await c
      .json(
        "PUT",
        `/api/admin/orgs/${encodeURIComponent(where.owner)}/teams/${encodeURIComponent(g.slug)}/repos/${encodeURIComponent(where.name)}`,
        { body: { role: g.role } },
      )
      .catch((e: unknown) => failed.push({ team: g.slug, error: message(e) }));
  return failed;
}

/** What one request puts back at most: api's MAX_AT_ONCE. */
const INVITATIONS_AT_ONCE = 100;

/**
 * Put back at `path` the invitations that still stand, each lapsing when it would have. Only to someone
 * this restore made: an account that was here already may be another person's who has the same login, and
 * accepting would let them in. Returns whom each that didn't come back was to, and why.
 */
async function reinvite(
  c: Client,
  path: string,
  invitations: readonly Invitation[],
  made: ReadonlySet<string>,
): Promise<{ login: string; error: string }[]> {
  const failed: { login: string; error: string }[] = [];
  const now = Date.now();
  const standing = invitations.filter((i) => i.expiresAt > now);
  const ours = standing.filter((i) => made.has(i.login.toLowerCase()));
  for (const i of standing)
    if (!ours.includes(i))
      failed.push({
        login: i.login,
        error:
          "this restore didn't make an account of that login, and one here already may be someone else's: not invited again",
      });
  for (let at = 0; at < ours.length; at += INVITATIONS_AT_ONCE) {
    const some = ours.slice(at, at + INVITATIONS_AT_ONCE);
    try {
      const { unresolved } = await c.json<{
        unresolved: { login: string; missing: string }[];
      }>("POST", path, { body: { invitations: some }, again: true });
      for (const { login, missing } of unresolved)
        failed.push({
          login,
          error: `${missing} has no account here: not invited again`,
        });
    } catch (e) {
      for (const i of some)
        failed.push({ login: i.login, error: (e as Error).message });
    }
  }
  return failed;
}

/**
 * A restored repository's invitations and the agents that made it, from its export's grants.json, after
 * its grants (regrant) and before its agents' (regrantAgents), which take in what each made. `made`: the
 * accounts this restore made, by login, lower case; an agent here already may be another than the
 * backup's, so it's given nothing for having made this. `stillIn`: the agents, lower case, regrant couldn't
 * shut out again; having made it would let one back in, so it isn't said. Returns what failed.
 */
async function restoreWaiting(
  c: Client,
  grants: Pick<Grants, "invitations" | "makers">,
  full: string,
  made: ReadonlySet<string>,
  stillIn: ReadonlySet<string>,
): Promise<Failure[]> {
  const where = ownerAndName(full);
  const at = `/api/admin/repos/${encodeURIComponent(where.owner + "/" + where.name)}`;
  const failed: Failure[] = [];
  const makers = grants.makers ?? [];
  const ours: string[] = [];
  for (const maker of makers)
    if (!made.has(maker.toLowerCase()))
      failed.push({
        maker,
        error:
          "this restore didn't make this agent: it reaches the repository only as its grant names it",
      });
    else if (stillIn.has(maker.toLowerCase()))
      failed.push({
        maker,
        error:
          "it was shut out of the repository, and that couldn't be put back: it reaches the repository only as its grant names it",
      });
    else ours.push(maker);
  if (ours.length > 0)
    try {
      const { unresolved } = await c.json<{ unresolved: string[] }>(
        "POST",
        `${at}/makers`,
        { body: { agents: ours }, again: true },
      );
      for (const maker of unresolved)
        failed.push({
          maker,
          error: "it isn't an agent of the repository's owner here",
        });
    } catch (e) {
      for (const maker of ours)
        failed.push({ maker, error: (e as Error).message });
    }
  for (const f of await reinvite(
    c,
    `${at}/invitations`,
    grants.invitations ?? [],
    made,
  ))
    failed.push({ invitation: f.login, error: f.error });
  return failed;
}

/** The export id a changed start still names, when what arrived parses and has one; else undefined. */
function startedId(bytes: Buffer): string | undefined {
  try {
    const m: unknown = JSON.parse(bytes.toString("utf8"));
    const id: unknown =
      typeof m === "object" && m !== null ? Reflect.get(m, "id") : undefined;
    return typeof id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(id)
      ? id
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Start an export, and once more when its manifest arrived changed (a digest that doesn't match): the export it
 * started is dropped if what arrived still names it, and a fresh one starts. A changed manifest otherwise cost
 * the repository the whole run (program-history, 2026-12-17). Once: a second mismatch fails the repository.
 */
async function startExport(
  c: Client,
  api: string,
  full: string,
): Promise<Manifest> {
  try {
    return await c.json<Manifest>("POST", `${api}/export`);
  } catch (e) {
    if (e instanceof StatusError && e.status === 404)
      throw new RepoGone(full, e.message);
    if (!(e instanceof DigestMismatch)) throw e;
    // Only an id read from a body that still parses: a changed byte could spell another export's id, a
    // concurrent run's, and deleting that would cost it its run. Otherwise it's left to expire.
    const id = startedId(e.bytes);
    if (id !== undefined)
      await c.req("DELETE", `${api}/export/${id}`, { ok: [204, 404] });
    log(
      `${full}: its export's start arrived changed (${id === undefined ? "its id unreadable, left to expire" : "dropped"}); once more on a fresh one`,
    );
    return await c.json<Manifest>("POST", `${api}/export`);
  }
}

/**
 * exportRepo, and once more on a fresh export if the first was dropped under it (`no such export`), or
 * the repository answered 404 (RepoGone: it may just have been deleted).
 * A deploy that changes the repo Worker drops every snapshot an upgrade outlives (export-upgrade), so
 * without this a run that spans a deploy loses every repository still downloading, and the largest
 * always is one. Only once: a second drop means a second deploy or something else, and the
 * repository is recorded as failed, as before.
 */
export async function exportFresh(
  c: Client,
  full: string,
  dir: string,
  previous?: string,
): Promise<Contents> {
  try {
    return await exportRepo(c, full, dir, previous);
  } catch (e) {
    const gone = e instanceof RepoGone;
    if (!gone && !(e as Error).message.includes("no such export")) throw e;
    // Deleted as it was read, it can still be undeleted, so a fresh export saves it as that; one deleted
    // for good answers 404 again, and is gone.
    log(
      `${full}: ${gone ? "it answered 404" : "its export was dropped"} mid-run; once more on a fresh one`,
    );
    return await exportRepo(c, full, dir, previous);
  }
}

/** The full names a repository listing answers, a page at a time; a full page links the next (Link: rel="next"). */
export async function* repoPages(
  c: Client,
  first: string,
): AsyncGenerator<string[]> {
  for (let path: string | null = first; path !== null;) {
    const r = await c.req("GET", path);
    const repos = (await r.json()) as { full_name?: string; name: string }[];
    yield repos.map((repo) => repo.full_name ?? repo.name);
    const next = /<([^>]+)>;\s*rel="next"/.exec(
      r.headers.get("link") ?? "",
    )?.[1];
    path =
      next !== undefined
        ? new URL(next, c.base).pathname + new URL(next, c.base).search
        : null;
  }
}

/** Back up every repository the token can see, one at a time. Returns {done, failed, gone}. */
export async function backupAll(
  c: Client,
  dir: string,
): Promise<{
  accounts: number | null;
  done: string[];
  failed: Failure[];
  /** Deleted for good during the run: neither saved nor failed. */
  gone: string[];
  /** Those of `done` that were deleted and could still be undeleted: a restore puts them back so. */
  deleted: string[];
  /** The packs this githost holds damaged, by repository: those fail git's own checksum as it serves them. */
  storeDamaged: { repo: string; packs: string[] }[];
  /** The Projects saved, by `owner/number`; null when it isn't an administrator's token. */
  projects: string[] | null;
  /** The statuses saved, counted; null when it isn't an administrator's token, or they failed. */
  statuses: StatusesBackedUp | null;
  /** The audit logs saved, counted; null when it isn't an administrator's token, or they failed. */
  audit: AuditBackedUp | null;
}> {
  const done: string[] = [],
    failed: Failure[] = [],
    gone: string[] = [],
    deleted: string[] = [],
    storeDamaged: { repo: string; packs: string[] }[] = [];
  // The version the instance runs, so the way back is to redeploy it and restore this onto it. An
  // instance too old to say has none.
  const version = await c
    .json<{ version?: unknown }>("GET", "/api/instance")
    .then((i) => (typeof i.version === "string" ? i.version : undefined))
    .catch(() => undefined);
  // The accounts first (an administrator's token; anyone else's backup is of repositories only).
  let accounts: number | null = null;
  const admin = await c.req("GET", "/api/admin/export/accounts?limit=1", {
    ok: [200, 403],
  });
  await admin.arrayBuffer();
  if (admin.status === 200) {
    try {
      accounts = await exportAccounts(c, join(dir, "accounts.jsonl"));
      log(`accounts: ${accounts}`);
    } catch (e) {
      failed.push({ accounts: true, error: (e as Error).message });
      log(`accounts: FAILED ${(e as Error).message}`);
    }
  } else log("accounts: skipped (not an administrator's token)");
  // Every repository for an administrator (GET /api/admin/repos, the directory's), those deleted and
  // still restorable with them: one listing, so one deleted or undeleted as it's read is in it once.
  // Else the caller's own (GET /api/repos).
  const listing =
    admin.status === 200
      ? "/api/admin/repos?limit=500"
      : "/api/repos?limit=500";
  const answers = new Map<string, string>();
  // The whole list first, each name given its published stand-in in the listing's order, then
  // REPO_WIDTH at a time. A failure is the one repository's: the others go on.
  const names: string[] = [];
  for await (const page of repoPages(c, listing)) names.push(...page);
  if (published)
    for (const name of names)
      if (!unnamed.has(name))
        unnamed.set(name, `repository ${String(unnamed.size + 1)}`);
  await pool(names, REPO_WIDTH, async (name) => {
    const target = join(dir, ...name.split("/"));
    const tmp = `${target}.partial`;
    try {
      const t = await exportFresh(c, name, tmp, target);
      rmSync(target, { recursive: true, force: true });
      renameSync(tmp, target);
      done.push(name);
      if (t.deleted === true) deleted.push(name);
      if (t.damaged !== undefined)
        storeDamaged.push({ repo: name, packs: t.damaged });
      log(
        `${name}: ${Object.values(t.tables).reduce((a, x) => a + x.rows, 0)} rows, ${t.objects.length} objects, ${t.seconds!.toFixed(1)}s`,
      );
    } catch (e) {
      rmSync(tmp, { recursive: true, force: true });
      if (e instanceof RepoGone) {
        gone.push(name);
        answers.set(name, e.answer);
        log(`${name}: deleted during the run`);
      } else {
        failed.push({ repo: name, error: (e as Error).message });
        log(`${name}: FAILED ${(e as Error).message}`);
      }
    }
  });
  const order = new Map(names.map((n, i) => [n, i]));
  const listed = (a: string, b: string) => order.get(a)! - order.get(b)!;
  done.sort(listed);
  gone.sort(listed);
  deleted.sort(listed);
  // A 404 alone doesn't make a repository gone: a route or a seal at fault would answer it for every
  // repository, and the run would call itself healthy having saved nothing. So when any answered 404,
  // the same listing is read again, and one that's still listed is a failure, with its 404.
  if (gone.length > 0) {
    const listed = new Set<string>();
    for await (const page of repoPages(c, listing))
      for (const name of page) listed.add(name);
    for (const name of gone.filter((n) => listed.has(n))) {
      gone.splice(gone.indexOf(name), 1);
      const error = `listed still, yet its export answered 404: ${answers.get(name) ?? ""}`;
      failed.push({ repo: name, error });
      log(`${name}: FAILED ${error}`);
    }
  }
  // The Projects after the repositories whose issues they hold (backup-projects.ts).
  let projects: string[] | null = null;
  if (admin.status === 200)
    try {
      const p = await backupProjects(c, dir, log);
      projects = p.done;
      failed.push(...p.failed);
    } catch (e) {
      projects = [];
      failed.push({ project: "projects", error: (e as Error).message });
      log("projects: FAILED to list them");
    }
  // Who changed what, for every owner (backup-audit.ts).
  let audit: AuditBackedUp | null = null;
  if (admin.status === 200)
    try {
      audit = await backupAudit(c, dir);
      log(
        `audit logs: ${String(audit.entries)} entries, of ${String(audit.owners)} accounts`,
      );
    } catch (e) {
      failed.push({ audit: "every account's", error: (e as Error).message });
      log("audit logs: FAILED");
    }
  // Last, so a status said during the run is there with the issue it names.
  let statuses: StatusesBackedUp | null = null;
  if (admin.status === 200)
    try {
      statuses = await backupStatuses(c, dir);
      log(
        `statuses: ${String(statuses.statuses)}, of ${String(statuses.owners)} accounts`,
      );
    } catch (e) {
      failed.push({ statuses: "every account's", error: (e as Error).message });
      log("statuses: FAILED");
    }
  writeFileSync(
    join(dir, "backup.json"),
    JSON.stringify(
      {
        at: new Date().toISOString(),
        base: c.base,
        version,
        accounts,
        done,
        failed,
        gone,
        deleted,
        storeDamaged,
        projects,
        statuses,
        audit,
      },
      null,
      2,
    ) + "\n",
  );
  return {
    accounts,
    done,
    failed,
    gone,
    deleted,
    storeDamaged,
    projects,
    statuses,
    audit,
  };
}

/**
 * Restore a whole backup (backupAll's directory) onto an instance, typically a new one: the
 * accounts, then each repository under its own name, then each repository's grants again, then each
 * Project under its owner and number.
 * Repositories that already exist and aren't empty are reported, not touched.
 */
/**
 * Where a restore reads a backup (scripts/restore-run.ts, from the bucket): its own files, brought
 * out and checked, and its repositories one at a time, so the disk it takes is one repository's.
 */
export interface BackupReader {
  /** The folder holding the backup's own files, each checked against its sha256: accounts.jsonl, backup.json. */
  readonly root: string;
  /** Every repository (and wiki) in it, `owner/name`. */
  readonly repositories: readonly string[];
  /** Every Project in it, `owner/number`: its files are among the backup's own, under `root`. */
  readonly projects: readonly string[];
  /** One file of a repository's export (`tables/people.jsonl`), as text; null when it has none. */
  file(repo: string, path: string): Promise<string | null>;
  /**
   * The repository's export brought out whole, each file checked against the sha256 the backup lists
   * and the whole against the export's own checksums: its folder, gone at the next call. Its bytes are
   * counted in `bytes`.
   */
  repo(name: string): Promise<string>;
  readonly bytes: () => number;
}

/** Where a restore started again goes on from, as RestoreDomain kept it (lib's RestoreResume). */
export interface RestoreFrom {
  readonly counts: RestoreCounts;
  readonly repos: Readonly<Record<string, RestoreRepoState>>;
  readonly made: ReadonlySet<string>;
  readonly later: RestoreLater | null;
}

/** Whether `full` is one of the acceptance interface's own repositories: left out, as its accounts are. */
const interfaceOwn = (full: string): boolean =>
  INTERFACE_OWN.has(ownerAndName(full).owner.toLowerCase());

/**
 * Give the retired agents a backup's rows name their names back. The accounts file carries only live
 * accounts, so an agent retired before the backup is named in its repositories' people tables, with the
 * id it had, and nowhere else: each is made again under its owner as a placeholder, already retired (the
 * mechanism imports use for authors from before githost), so what it did is its, not the ghost's, and so
 * are the commits whose noreply address has that id. One whose owner isn't in the backup shows the ghost.
 */
export async function nameRetired(
  c: Client,
  from: BackupReader,
  repos: readonly string[],
  projects: readonly string[],
): Promise<{ named: number; unnamed: number }> {
  const accounts = readFileSync(join(from.root, "accounts.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .slice(1)
    .map((l) => JSON.parse(l) as Account);
  const live = new Set(accounts.map((a) => a.login.toLowerCase()));
  const owners = new Set(
    accounts.filter((a) => a.type !== "Bot").map((a) => a.login.toLowerCase()),
  );
  const missing = new Map<string, { login: string; ids: Set<number> }>();
  const names = (login: string, id?: unknown): void => {
    const key = login.toLowerCase();
    if (live.has(key)) return;
    const was = missing.get(key) ?? { login, ids: new Set<number>() };
    if (typeof id === "number") was.ids.add(id);
    missing.set(key, was);
  };
  for (const full of repos) {
    const text = await from.file(full, "tables/people.jsonl");
    if (text === null) continue;
    const [h, ...rows] = text.split("\n").filter(Boolean);
    const { columns } = JSON.parse(h!) as { columns: string[] };
    const [at, idAt] = [columns.indexOf("login"), columns.indexOf("id")];
    for (const r of rows) {
      const row = JSON.parse(r) as unknown[];
      const login = row[at];
      if (typeof login === "string") names(login, row[idAt]);
    }
  }
  for (const p of projects)
    for (const login of peopleOf(projectDir(from.root, p))) names(login);
  for (const owner of statusOwners(from.root))
    for (const login of speakersOf(from.root, owner)) names(login);
  let named = 0;
  let unnamed = 0;
  for (const { login, ids } of missing.values()) {
    const owner = login.slice(0, Math.max(0, login.indexOf("/")));
    if (!owners.has(owner.toLowerCase())) {
      unnamed++;
      continue;
    }
    // 409: an agent here has or had the name, and the rows take it.
    const r = await c.req(
      "PUT",
      `/api/admin/accounts/${encodeURIComponent(login)}`,
      {
        body: { placeholder: true, formerIds: [...ids] },
        ok: [200, 201, 409, 422],
      },
    );
    await r.arrayBuffer();
    if (r.status === 422) unnamed++;
    else named++;
  }
  return { named, unnamed };
}

/** What one request says of restored statuses at most: api's MAX_AT_ONCE. */
const NAMES_AT_ONCE = 100;

/**
 * Say which repositories the statuses in `full` name, once every one is back: until then a status that
 * names another isn't shown to anyone. By the id the backup has, which `byId` gives the name of for each
 * repository this restore put back, and never by the words, whose name may be another's by now. One whose
 * repository didn't come back stays hidden. Sent again, it changes nothing. Whether there were any.
 */
export async function nameStatuses(
  c: Client,
  from: Pick<BackupReader, "file">,
  full: string,
  byId: ReadonlyMap<number, string>,
): Promise<boolean> {
  const text = await from.file(full, "tables/said.jsonl");
  if (text === null) return false;
  const [h, ...rows] = text.split("\n").filter(Boolean);
  if (h === undefined) return false;
  const { columns } = JSON.parse(h) as { columns: string[] };
  const [seqAt, namesAt] = [columns.indexOf("seq"), columns.indexOf("names")];
  // A backup from before a status's names were kept.
  if (seqAt < 0 || namesAt < 0) return false;
  const path = `/api/admin/repos/${encodeURIComponent(full)}/statuses/names`;
  let any = false;
  let seqs: number[] = [];
  let named = new Map<number, string>();
  const send = async (): Promise<void> => {
    if (seqs.length === 0) return;
    await c.json("POST", path, {
      body: {
        seqs,
        repositories: [...named].map(([was, name]) => ({ was, name })),
      },
      again: true,
    });
    seqs = [];
    named = new Map();
  };
  for (const r of rows) {
    const row = JSON.parse(r) as unknown[];
    const names = row[namesAt];
    if (typeof names !== "string" || names === "") continue;
    const theirs = (JSON.parse(names) as number[]).flatMap((id) => {
      const name = byId.get(id);
      return name === undefined ? [] : [[id, name] as const];
    });
    if (theirs.length === 0) continue;
    if (
      seqs.length === NAMES_AT_ONCE ||
      new Set([...named.keys(), ...theirs.map(([id]) => id)]).size >
        NAMES_AT_ONCE
    )
      await send();
    any = true;
    seqs.push(row[seqAt] as number);
    for (const [id, name] of theirs) named.set(id, name);
  }
  await send();
  return any;
}

/** What a restore came to: its counts, and by name what failed and what the backup had public. */
export interface RestoreOutcome {
  readonly counts: RestoreCounts;
  readonly failed: readonly RestoreFailure[];
  /** Public in the backup and back whole: each made public again by name (POST …/restore/publish). */
  readonly wasPublic: readonly string[];
  /** Who could join before, when that was more than by invitation, which a restore leaves it at. */
  readonly joinWas?: JoinWas | undefined;
}

/**
 * A whole backup restored onto this instance (scripts/restore-run.ts): the accounts, the retired
 * agents its rows name, each repository and its grants (wikis last, each into its repository), then
 * agents' grants, and last those that were deleted are deleted again. Everything comes back private. `from` reads the backup; `resumed`, where a run
 * started again goes on from: a repository back is passed over, one begun is abandoned and begun again
 * (its object's restore never committed, so it's still empty). `say` is told each step's progress,
 * which RestoreDomain keeps. The acceptance interface's own accounts and repositories are left out.
 */
export async function restoreAll(
  c: Client,
  from: BackupReader,
  resumed: RestoreFrom,
  say: (p: RestoreProgressBody) => Promise<void>,
): Promise<RestoreOutcome> {
  const counts = structuredClone(resumed.counts) as {
    -readonly [K in keyof RestoreCounts]: {
      -readonly [L in keyof RestoreCounts[K]]: RestoreCounts[K][L];
    };
  } & { bytes: number };
  const failed: RestoreFailure[] = [];
  const fail = (what: string, error: string): RestoreFailure => {
    const f = { what, error };
    failed.push(f);
    return f;
  };
  const accountsFile = join(from.root, "accounts.jsonl");
  const hasAccounts = existsSync(accountsFile);
  let later = resumed.later;
  const made = new Set([...resumed.made].map((l) => l.toLowerCase()));
  if (hasAccounts && later === null) {
    await raiseIdsPast(
      c,
      from,
      from.repositories.filter((n) => !interfaceOwn(n)),
    );
    const a = await restoreAccounts(c, accountsFile, {
      made: resumed.made,
      onMade: (login) => say({ made: [login] }),
    });
    for (const login of a.made) made.add(login.toLowerCase());
    counts.accounts = {
      made: a.made.length,
      existing: a.existing.length,
      leftOut: a.leftOut.length,
    };
    const kept: RestoreLater = {
      grants: a.grants.map((g) => ({
        login: g.login,
        grant: g.grant,
        chosen: g.chosen ?? null,
      })),
      leftOut: a.leftOut,
      agentsAll: a.agentsAll,
      homes: a.homes,
    };
    later = kept;
    await say({
      step: "retired",
      counts,
      later: kept,
      failed: a.failed.map((f) => fail(`${f.login}: ${f.step}`, f.error)),
    });
  }
  const all = from.repositories;
  const kept = all.filter((n) => !interfaceOwn(n));
  counts.repositories.of = kept.length;
  counts.repositories.leftOut = all.length - kept.length;
  // A name ending .wiki beside its repository's: a wiki, restored into it once it's back.
  const names = new Set(kept.map((n) => n.toLowerCase()));
  const parentOf = (n: string): string | undefined => {
    const p = n.replace(NAMED_WIKI, "");
    return p !== n && names.has(p.toLowerCase()) ? p : undefined;
  };
  // What each was in the backup, by its manifest, read once.
  const manifests = new Map<string, Pick<Manifest, "repo" | "deleted">>();
  for (const name of kept) {
    const text = await from.file(name, "manifest.json");
    if (text === null) continue;
    const { repo, deleted } = JSON.parse(text) as Manifest;
    manifests.set(name, { repo, deleted: deleted ?? null });
  }
  const wasDeleted = (n: string): boolean =>
    (manifests.get(parentOf(n) ?? n)?.deleted ?? null) !== null;
  // Those it has as deleted after the rest: each is held shut from its commit until everything that
  // names it is back, for a day at most.
  const order = [false, true].flatMap((deleted) => {
    const these = kept.filter((n) => wasDeleted(n) === deleted);
    return [
      ...these.filter((n) => parentOf(n) === undefined),
      ...these.filter((n) => parentOf(n) !== undefined),
    ];
  });
  // The acceptance interface's own Projects are left out, with its repositories.
  const projects = from.projects.filter((p) => !interfaceOwn(p));
  counts.projects.of = projects.length;
  // Before the rows that name them. Once only: a run started again past it has them already.
  if (
    hasAccounts &&
    resumed.counts.retired.named + resumed.counts.retired.unnamed === 0
  ) {
    counts.retired = await nameRetired(c, from, order, projects);
    await say({ step: "repositories", counts });
  }
  const leftOut = new Set((later?.leftOut ?? []).map((l) => l.toLowerCase()));
  const states = new Map(Object.entries(resumed.repos));
  const back = new Set(
    [...states].flatMap(([n, s]) => (s.state === "done" ? [n] : [])),
  );
  // What failed before a stop leaves its repository (a wiki's, its repository) incomplete too.
  const troubled = new Set(
    [...states].flatMap(([n, st]) =>
      st.state === "failed" ? [parentOf(n) ?? n] : [],
    ),
  );
  // A backup from before invitations and makers were kept (#197): said once, for the whole of it, with
  // the first repository that shows it, and kept as `_waiting` among the run's states.
  let saidBefore = states.has("_waiting");
  for (const name of order) {
    const was = states.get(name);
    if (was?.state === "done" || was?.state === "failed") continue;
    const parent = parentOf(name);
    const { owner, name: repo } = ownerAndName(name);
    const api = repoPath(owner + "/" + repo);
    try {
      if (parent !== undefined && !back.has(parent))
        throw new Error(
          `${parent}, whose wiki this is, didn't come back, so its wiki isn't restored into a repository of that name that may be someone else's`,
        );
      // Begun before a stop. Its commit begun: it goes on from where it was. Not yet: nothing of it
      // is the repository's, so it's abandoned and begun again.
      const dir = await from.repo(name);
      let id = was?.state === "begun" ? was.id : null;
      if (was?.state === "begun" && was.id !== null && was.committing === true)
        await commitRestore(c, api, was.id);
      else {
        if (was?.state === "begun" && was.id !== null) {
          const r = await c.req(
            "DELETE",
            `${api}/restore/${encodeURIComponent(was.id)}`,
            {
              ok: [204, 404],
            },
          );
          await r.arrayBuffer();
        }
        await restoreRepo(c, dir, name, (given, committing) => {
          id = given;
          return say({
            repos: {
              [name]: {
                state: "begun",
                id,
                ...(committing === true ? { committing } : {}),
              },
            },
          });
        });
      }
      const failures: RestoreFailure[] = [];
      let sayBefore = false;
      if (parent === undefined) {
        // A grant to one of the acceptance interface's own agents isn't a failure: they were left out.
        const file = join(dir, "grants.json");
        const grants: Partial<Grants> = existsSync(file)
          ? (JSON.parse(readFileSync(file, "utf8")) as Grants)
          : {};
        sayBefore = grants.makers === undefined && !saidBefore;
        const regranted = await regrant(c, dir, name);
        const stillIn = new Set(
          regranted.flatMap((f) =>
            typeof f.shutOut === "string" ? [f.shutOut.toLowerCase()] : [],
          ),
        );
        for (const f of [
          ...regranted,
          ...(await restoreWaiting(c, grants, name, made, stillIn)),
        ]) {
          const who = f.grant ?? f.shutOut ?? f.invitation ?? f.maker ?? "";
          if (typeof who === "string" && leftOut.has(who.toLowerCase()))
            continue;
          const { error, ...what } = f;
          failures.push(
            fail(`${name}: ${JSON.stringify(what)}`, String(error)),
          );
          // Someone not invited again leaves the repository itself whole.
          if (f.invitation === undefined && f.maker === undefined)
            troubled.add(name);
        }
      }
      if (sayBefore) {
        saidBefore = true;
        failures.push(
          fail(
            "invitations, and which agents made each repository",
            "this backup is from before they were kept: whoever was invited has to be invited again, and an agent reaches only the repositories its grant names",
          ),
        );
      }
      back.add(name);
      counts.repositories.done++;
      counts.bytes = from.bytes();
      const now: Record<string, RestoreRepoState> = {
        [name]: { state: "done" },
        ...(sayBefore ? { _waiting: { state: "done" } } : {}),
      };
      if (parent === undefined && wasDeleted(name)) {
        const held: RestoreRepoState = { state: "begun", id };
        now[`_deleted/${name}`] = held;
        states.set(`_deleted/${name}`, held);
      }
      await say({ repos: now, counts, failed: failures });
    } catch (e) {
      const error = (e as Error).message;
      troubled.add(parent ?? name);
      counts.repositories.failed++;
      counts.bytes = from.bytes();
      await say({
        repos: { [name]: { state: "failed", error } },
        counts,
        failed: [fail(name, error)],
      });
    }
  }
  // Then what each one's statuses name, which may be any of those just put back. Each is kept as
  // `_names/<owner>/<name>` among the run's states.
  const ours = order.filter((n) => back.has(n) && parentOf(n) === undefined);
  const byId = new Map<number, string>();
  for (const name of ours) {
    const m = manifests.get(name);
    if (m !== undefined) byId.set(m.repo.id, name);
  }
  for (const name of ours) {
    const key = `_names/${name}`;
    const was = states.get(key);
    if (was?.state === "done" || was?.state === "failed") continue;
    try {
      if (await nameStatuses(c, from, name, byId))
        await say({ repos: { [key]: { state: "done" } } });
    } catch (e) {
      const error = (e as Error).message;
      await say({
        repos: { [key]: { state: "failed", error } },
        failed: [fail(`what the statuses in ${name} name`, error)],
      });
    }
  }
  // Then the Projects, whose items are issues of the repositories just put back. Each is kept as
  // `_projects/<owner>/<number>` among the run's states.
  for (const name of projects) {
    const key = `_projects/${name}`;
    const was = states.get(key);
    if (was?.state === "done" || was?.state === "failed") continue;
    try {
      // Begun before a stop: if it reached its commit its number is taken now, and this says so.
      await say({ repos: { [key]: { state: "begun", id: null } } });
      await restoreProject(c, projectDir(from.root, name), back);
      counts.projects.done++;
      await say({ repos: { [key]: { state: "done" } }, counts });
    } catch (e) {
      counts.projects.failed++;
      await say({
        repos: { [key]: { state: "failed", error: (e as Error).message } },
        counts,
        failed: [fail(`project ${name}`, (e as Error).message)],
      });
    }
  }
  // Then what was said, which names issues of the repositories back now. Each owner's is kept as
  // `_statuses/<owner>` among the run's states; sent again, a page changes nothing.
  for (const owner of statusOwners(from.root)) {
    if (INTERFACE_OWN.has(owner.toLowerCase())) continue;
    const key = `_statuses/${owner}`;
    const was = states.get(key);
    if (was?.state === "done" || was?.state === "failed") continue;
    try {
      await say({ repos: { [key]: { state: "begun", id: null } } });
      await restoreStatuses(c, from.root, owner, back);
      await say({ repos: { [key]: { state: "done" } } });
    } catch (e) {
      await say({
        repos: { [key]: { state: "failed", error: (e as Error).message } },
        failed: [fail(`statuses of ${owner}`, (e as Error).message)],
      });
    }
  }
  // Agents' grants last: they name repositories, which are back now.
  await say({ step: "grants", counts });
  const grantFailures = (
    await regrantAgents(c, (later?.grants ?? []) as AgentGrant[])
  )
    .concat(await restoreAgentsAll(c, later?.agentsAll ?? []))
    // Last, what each agent's home keeps of it: its end as its backup has it, in place of any the steps
    // before made, and the repositories that gave it keys (#188).
    .concat(
      await restoreHomes(
        c,
        later?.homes ?? [],
        await keyReposOf(from, [...back]),
      ),
    )
    .map((f) => fail(`${f.login}: ${f.step}`, f.error));
  // Then each one the backup has as deleted is deleted again, with the time it had left: who may read it
  // and what names it are all back, so whoever undeletes it finds it as it was. Its restore's id is kept
  // as `_deleted/<owner>/<name>` among the run's states from its commit. One that isn't marked within
  // the day is emptied by its own object.
  for (const name of order) {
    const key = `_deleted/${name}`;
    const was = states.get(key);
    if (was?.state !== "begun" || was.id === null || !back.has(name)) continue;
    const { owner, name: repo } = ownerAndName(name);
    try {
      const r = await c.req(
        "POST",
        `${repoPath(owner + "/" + repo)}/restore/${encodeURIComponent(was.id)}/deleted`,
        { ok: [204] },
      );
      await r.arrayBuffer();
      await say({ repos: { [key]: { state: "done" } } });
    } catch (e) {
      const error = (e as Error).message;
      troubled.add(name);
      await say({
        repos: { [key]: { state: "failed", error } },
        failed: [fail(`${name}, deleted in the backup`, error)],
      });
    }
  }
  // Then who changed what, once everything an entry names is back: each owner's kept as `_audit/<owner>`
  // among the run's states; sent again, a page changes nothing.
  const auditBack: AuditBack = {
    leftOut,
    repositories: back,
    projects: new Set(
      [...states].flatMap(([n, st]) =>
        st.state === "done" && n.startsWith("_projects/")
          ? [n.slice("_projects/".length)]
          : [],
      ),
    ),
  };
  for (const owner of auditOwners(from.root)) {
    if (INTERFACE_OWN.has(owner.toLowerCase())) continue;
    const key = `_audit/${owner}`;
    const was = states.get(key);
    if (was?.state === "done" || was?.state === "failed") continue;
    try {
      await say({ repos: { [key]: { state: "begun", id: null } } });
      const r = await restoreAudit(c, from.root, owner, auditBack);
      await say({
        repos: { [key]: { state: "done" } },
        ...(r.left > 0
          ? {
              failed: [
                fail(
                  `audit log of ${owner}`,
                  `${String(r.left)} entries hold an id too large to carry, and were left out`,
                ),
              ],
            }
          : {}),
      });
    } catch (e) {
      await say({
        repos: { [key]: { state: "failed", error: (e as Error).message } },
        failed: [fail(`audit log of ${owner}`, (e as Error).message)],
      });
    }
  }
  // Public in the backup and back whole, by each manifest. A wiki that didn't come back leaves its
  // repository incomplete: it stays private until someone has looked.
  const wasPublicWhole: string[] = [];
  for (const name of order) {
    if (!back.has(name) || parentOf(name) !== undefined || troubled.has(name))
      continue;
    // One deleted comes back private once it's undeleted, and nobody can publish it before.
    if (!wasDeleted(name) && manifests.get(name)?.repo.visibility === "public")
      wasPublicWhole.push(name);
  }
  // The sign-in settings, last, joining left by invitation (restoreSignin).
  const signin = hasAccounts
    ? await restoreSignin(c, accountsFile)
    : { failed: [] };
  const signinFailures = signin.failed.map((f) =>
    fail(`${f.login}: ${f.step}`, f.error),
  );
  await say({
    counts,
    failed: [...grantFailures, ...signinFailures],
    wasPublic: wasPublicWhole,
    joinWas: signin.joinWas,
  });
  return {
    counts,
    failed,
    wasPublic: wasPublicWhole,
    joinWas: signin.joinWas,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  dropExportsOnSignal();
  // The command and its operands; an empty one ("") reads as missing, as does an unset variable.
  const [cmd, a, b] = process.argv
    .slice(2, 5)
    .map((s) => (s === "" ? undefined : s));
  const need = () => {
    const base = env("GITHOST_URL"),
      token = env("GITHOST_TOKEN");
    if (base === undefined || token === undefined)
      die(
        "set GITHOST_URL and GITHOST_TOKEN (a repository admin's or the instance admin's token)",
      );
    return client(base, token, answerWithin, PER_SECOND);
  };
  // The bucket a copy goes to (backup-upload.ts): R2's S3 API, or any S3-compatible one.
  const bucket = (): Target => {
    const t = targetFromEnv(env);
    if (Array.isArray(t))
      die(`set ${t.join(", ")} (a token for that bucket alone)`);
    return t;
  };
  try {
    if (cmd === "export" && a !== undefined && b !== undefined)
      log(
        `exported ${a}: ${JSON.stringify(
          await exportRepo(need(), a, resolve(b)),
          (k, v: unknown) => (k === "objects" ? (v as unknown[]).length : v),
        )}`,
      );
    else if (cmd === "backup" && a !== undefined) {
      mkdirSync(resolve(a), { recursive: true });
      const r = await backupAll(need(), resolve(a));
      log(
        `backed up ${r.done.length} repositories${r.deleted.length > 0 ? ` (${r.deleted.length} deleted, and still able to be undeleted)` : ""}${r.projects === null ? "" : ` and ${String(r.projects.length)} Projects`}${r.failed.length > 0 ? `; ${r.failed.length} FAILED (backup.json)` : ""}${r.storeDamaged.length > 0 ? `; ${r.storeDamaged.length} hold packs damaged on the server (backup.json)` : ""}`,
      );
      if (r.failed.length > 0) process.exit(1);
    } else if (cmd === "accounts" && a !== undefined)
      log(`exported ${await exportAccounts(need(), resolve(a))} accounts`);
    else if (
      cmd === "pitr" &&
      a !== undefined &&
      ["repo", "account"].includes(a) &&
      b !== undefined
    ) {
      // pitr <repo|account> <name> --at <ISO time> | --bookmark <bookmark>
      const rest = process.argv.slice(5);
      const flag = (f: string) =>
        rest.indexOf(f) >= 0 ? rest[rest.indexOf(f) + 1] : undefined;
      const r = await need().json<{
        object: string;
        name: string;
        undo: string;
        missing_packs?: unknown[];
        warning?: string;
        note?: string;
      }>("POST", "/api/admin/pitr", {
        body: {
          object: a,
          name: b,
          at: flag("--at"),
          bookmark: flag("--bookmark"),
        },
      });
      log(JSON.stringify(r, null, 2));
      log(
        `recovered ${r.object} ${r.name}. To undo: pnpm backup pitr ${a} ${b} --bookmark ${r.undo}`,
      );
      if (r.note !== undefined) log(r.note);
      if (r.warning !== undefined) log(`WARNING: ${r.warning}`);
      if (r.missing_packs !== undefined && r.missing_packs.length > 0)
        log(
          `WARNING: ${r.missing_packs.length} packs the recovered refs need are gone from R2; restore this repository from its export instead`,
        );
    } else if (cmd === "upload" && a !== undefined && b !== undefined) {
      // The commit the instance ran: backup.json's version, unless given.
      const u = await uploadCopy(
        resolve(a),
        b,
        process.argv[5] ?? null,
        bucket(),
        verifyExport,
      );
      log(
        `uploaded ${b}/${u.entry.dir}: ${u.entry.repositories} repositories, ${u.packsSent} packs sent and ${u.packsHeld} already there, ${u.others} other files, ${(u.bytes / 2 ** 20).toFixed(0)} MiB`,
      );
      // An operator's own run: the names are theirs to see.
      for (const k of u.damaged)
        log(
          `WARNING: ${k} isn't the pack its key names: passed over for the next key`,
        );
    } else if (cmd === "download" && a !== undefined && b !== undefined) {
      const d = await downloadCopy(
        a,
        resolve(b),
        bucket(),
        verifyExport,
        process.argv[5],
      );
      log(
        `downloaded ${a}/${d.entry.dir}, taken ${d.entry.at} on githost ${d.entry.sha}: ${d.repositories.length} repositories verified${d.entry.failed > 0 ? ` (${d.entry.failed} failed when it was taken and aren't in it: see its backup.json)` : ""}, ${d.fetched} files fetched (${(d.bytes / 2 ** 20).toFixed(0)} MiB), ${d.held} already here. To restore from it, it goes back into a bucket (upload), and an administrator restores from there`,
      );
    } else if (cmd === "verify" && a !== undefined) {
      const p = await verifyExport(resolve(a));
      log(p.length > 0 ? p.join("\n") : "whole");
      if (p.length > 0) process.exit(1);
    } else if (cmd === "compare" && a !== undefined && b !== undefined) {
      // Here and not above: backup-compare.ts reads this module.
      const { compareBackups } = await import("./backup-compare.ts");
      const r = await compareBackups(resolve(a), resolve(b), log);
      for (const line of r.differs) log(line);
      if (r.extra.length > 0) log(`only in the copy: ${r.extra.join(", ")}`);
      for (const line of r.notCompared) log(`not compared: ${line}`);
      log(
        `compared ${String(r.accounts)} accounts, ${String(r.repositories)} repositories with ${String(r.refs)} refs, ${String(r.projects)} Projects and ${String(r.statuses)} statuses, ${String(r.rows)} rows by value, and ${String(r.audit)} audit entries: ${r.differs.length === 0 ? "everything compared is there" : `${String(r.differs.length)} differ`}`,
      );
      if (r.differs.length > 0) process.exit(1);
    } else
      die(
        "usage: backup export <owner/name> <dir> | backup <dir> | accounts <file> | verify <dir> | compare <backup dir> <copy dir> | upload <dir> <host> [sha] | download <host> <dir> [backups/<stamp>-<sha12>] | pitr <repo|account> <name> --at <time> | --bookmark <b>",
      );
  } catch (e) {
    die((e as Error).message);
  }
}
