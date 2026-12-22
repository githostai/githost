#!/usr/bin/env node
// `pnpm data`: a copy of one repository, and one repository or account taken back in time
// (docs/selfhost/data.md).
//
//   GITHOST_URL=https://git.example.com GITHOST_TOKEN=<token> pnpm data <command> …
//
//   export <owner/name> <dir>       one repository into <dir> (made, or emptied first)
//   verify <dir>                    check an export's files against its contents.json
//   back   <repo|account> <name> --at <ISO time> | --bookmark <undo> [--reason <why>]
//                                   that Durable Object as it was then (Cloudflare keeps 30 days);
//                                   prints the bookmark that undoes it. The directory is D1:
//                                   `cf d1 time-travel restore` recovers it.
//
// Every step is one bounded request (the charter's rule: no request's work grows with the data),
// so a large repository is many small requests, never one large one. Node built-ins only.
import { createHash } from "node:crypto";
import {
  appendFileSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { env } from "./env.ts";

/** What a request takes besides its method and path: a JSON body, and the statuses that are fine. */
export interface ReqOptions {
  body?: unknown;
  ok?: number[];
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
  /** Packs that came as the server has them and fail git's own checksum: damaged before the export. */
  damaged?: string[];
  gone?: string[];
  /** grants.json's sha256: the repository's direct grants and team grants, by login and slug. */
  grants?: { sha256: string };
  complete?: boolean;
  seconds?: number;
}
/** An export's manifest.json (the fields read here). */
interface Manifest {
  id: string;
  /** Each pack's key and its length, which its download must come to. */
  packs: { key: string; bytes: number }[];
  /** `unknown`: githost didn't know the table; its rows are in the copy all the same. */
  tables: {
    name: string;
    columns: string[];
    rows: number;
    unknown?: true;
  }[];
  prefixes: unknown[];
  /** Tables the export left out because githost doesn't know them, each with its rows. */
  unlisted?: Record<string, number>;
}
/** A line for the operator. */
const log = (s: string): void => {
  process.stderr.write(`${s}\n`);
};
const die: (s: string) => never = (s) => {
  log(`data: ${s}`);
  process.exit(1);
};

/** How long a request may go without an answer (its status and headers), and a body without another byte. */
const ANSWER_MS = 60_000;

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
 * that reads it sees the abort as an error, and an export says what it didn't get.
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
  within: number = ANSWER_MS,
  /** At most this many requests begun a second, tries included; none when undefined (PER_SECOND). */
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
    { body, ok = [200, 201, 204] }: ReqOptions = {},
  ): Promise<Response> {
    const safe = SAFE_AGAIN.has(method);
    for (let attempt = 0; ; attempt++) {
      await paced();
      const stop = new AbortController();
      const timer = setTimeout(() => stop.abort(), within);
      let r: Response;
      try {
        r = await fetchSaying(base + path, {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            ...(body !== undefined
              ? { "content-type": "application/json" }
              : {}),
          },
          body: body === undefined ? null : JSON.stringify(body),
          signal: stop.signal,
        });
      } catch (error) {
        // No answer in time, or the connection failed: again, a few times, where sending twice is safe.
        if (safe && attempt < 5) {
          log(
            `${method} ${path}: ${stop.signal.aborted ? `no answer in ${within / 1000} s` : told(error)}; trying again`,
          );
          await new Promise((d) => setTimeout(d, 1000 * 2 ** attempt));
          continue;
        }
        throw error;
      } finally {
        // The answer came, or didn't: from here its body has a limit of its own (quiet).
        clearTimeout(timer);
      }
      // Busy (503, 429): wait as told and try again, a few times.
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
        LOST_AT_EDGE.has(r.status) &&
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
      return quiet(r, stop, within);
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
        if (method !== "GET" || ++cut >= BODY_TRIES) throw e;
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
        const said = `${how}: digest ${sent.slice(0, 12)}… sent, ${got.slice(0, 12)}… arrived`;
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

/** A body that didn't match the digest it was sent with, kept so its caller can read what's left of it. */
export class DigestMismatch extends Error {
  readonly bytes: Buffer;
  constructor(message: string, bytes: Buffer) {
    super(message);
    this.name = "DigestMismatch";
    this.bytes = bytes;
  }
}

const repoPath = (full: string) =>
  `/api/repos/${full.split("/").map(encodeURIComponent).join("/")}`;

/**
 * How often an export's manifest is read while its objects download. The server keeps a snapshot
 * (and the packs it pins) for 30 minutes after its last read (docs/selfhost/data.md), and one big
 * pack can take longer than that to come down; a pack collected under a download cuts it short.
 */
const HOLD_EVERY_MS = 10 * 60_000;

/** How often a repository's download says how far it has come: a long silence reads as stuck. */
const PROGRESS_EVERY_MS = 60_000;

/** How many of an export's packs, tables and objects come at a time. */
const EXPORT_WIDTH = 6;
/** How many requests an export begins a second, at most: under the server's limit for one credential (500 each 10 s). */
const PER_SECOND = 40;

/**
 * The exports this process holds open, by id, each with how to drop it. A signal (Ctrl-C)
 * ends Node without running exportOnce's `finally`, and an export left open keeps its snapshot's
 * triggers on the repository. So a signal drops them first. A SIGKILL can't be caught: the server
 * drops a snapshot nobody has read for a while (docs/selfhost/data.md) for that.
 */
const openExports = new Map<string, () => Promise<unknown>>();

/** The signals dropExportsOnSignal answers, with the exit code each would have given. */
const SIGNALS = [
  ["SIGTERM", 143],
  ["SIGINT", 130],
  ["SIGHUP", 129],
] as const;

/**
 * Drop every export this process holds open, waiting at most `ms` for the server.
 */
async function dropOpenExports(ms = 20_000): Promise<void> {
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
function dropExportsOnSignal(ms = 20_000): void {
  let dropping = false;
  for (const [signal, code] of SIGNALS)
    process.on(signal, () => {
      if (dropping) return;
      dropping = true;
      log(`${signal}`);
      void dropOpenExports(ms).finally(() => process.exit(code));
    });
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
     * as its maker in a required review. Null for one a person gave.
     */
    giverRoot: string | null;
  }[];
  teams: { slug: string; role: string }[];
  /** Agents kept out of it though their maker is in. */
  shutOut: string[];
  /** Invitations to it nobody had answered. */
  invitations: Invitation[];
  /** The owner's agents that made it, which reach it besides what their grants name. */
  makers: string[];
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
        `${what}: an invitation to account ${account}, where one side has no account here any more, isn't in the export`,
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
  // First: one accepted while this reads is then in the collaborators too.
  const grants: Grants = {
    collaborators: [],
    teams: [],
    shutOut: [],
    makers: [],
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
        `${api}: a grant to account ${account}, which has no name here, isn't in the export`,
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
        `${api}: agent ${account}, shut out of it, has no name here, so it isn't in the export`,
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
      `${api}: agent ${account}, which made it, has no name here, so that isn't in the export`,
    );
  return grants;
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

/** Export one repository into `dir`. Returns its contents (also written to contents.json). */
async function exportOnce(
  c: Client,
  full: string,
  dir: string,
): Promise<Contents> {
  const t0 = Date.now();
  const [owner = "", name = "", more] = full.split("/");
  if (owner === "" || name === "" || more !== undefined)
    throw new Error(`${full}: a repository is named owner/name`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, "tables"), { recursive: true });
  const api = repoPath(full);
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
      `${full}: copied, though githost doesn't know them: ${unknown.map((t) => count(t.name, t.rows)).join(", ")}`,
    );
  const unlisted = Object.entries(m.unlisted ?? {});
  if (unlisted.length > 0)
    log(
      `${full}: not complete: left out tables githost doesn't know: ${unlisted.map(([t, n]) => count(t, n)).join(", ")}`,
    );
  const contents: Contents = { tables: {}, objects: [] };
  try {
    // Packs first: a repack after the snapshot deletes the old packs 15 minutes later. Each part
    // goes EXPORT_WIDTH at a time, and lands in contents.json in the manifest's order.
    const packs: ObjectEntry[] = [];
    const damaged: (string | undefined)[] = [];
    await pool([...m.packs.keys()], EXPORT_WIDTH, async (at) => {
      const p = m.packs[at]!;
      const path = `packs/${p.key}`;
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
      let after = "0",
        rows = 0;
      for (;;) {
        // `next` as it came: a row number, or a table without rowids' key as JSON.
        const page = await c.json<{
          rows: unknown[];
          next: string | null;
          people: [number, string | null][];
        }>(
          "GET",
          `${api}/export/${m.id}/tables/${encodeURIComponent(t.name)}?after=${encodeURIComponent(after)}`,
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
        // removed) is recorded as gone, not a failure: the rows of the moment still name it.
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
          ? ({
              collaborators: [],
              teams: [],
              shutOut: [],
              invitations: [],
              makers: [],
            } satisfies Grants)
          : await exportGrants(c, api, m.id),
        null,
        2,
      ) + "\n",
    );
    contents.grants = { sha256: await sha256File(grantsFile) };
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
 * sha256 an export records is of the bytes that came, so it would vouch for a pack that came damaged.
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
  for (const o of contents.objects) {
    const f = join(dir, localPath(o.path));
    if (!existsSync(f)) problems.push(`missing ${f}`);
    else if (statSync(f).size !== o.size || (await sha256File(f)) !== o.sha256)
      problems.push(`${f} has changed`);
  }
  return problems;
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
 * started is dropped if what arrived still names it, and a fresh one starts.
 */
async function startExport(
  c: Client,
  api: string,
  full: string,
): Promise<Manifest> {
  try {
    return await ready(c, api, full, await begin(c, api));
  } catch (e) {
    if (!(e instanceof DigestMismatch)) throw e;
    // Only an id read from a body that still parses: a changed byte could spell another export's id, a
    // concurrent run's, and deleting that would cost it its run. Otherwise it's left to expire.
    const id = startedId(e.bytes);
    if (id !== undefined)
      await c.req("DELETE", `${api}/export/${id}`, { ok: [204, 404] });
    log(
      `${full}: its export's start arrived changed (${id === undefined ? "its id unreadable, left to expire" : "dropped"}); once more on a fresh one`,
    );
    return await ready(c, api, full, await begin(c, api));
  }
}

/** An export started, still preparing (202) where its repository's rows take more than the start. */
type Started = Manifest | { id: string; preparing: true };

const begin = (c: Client, api: string): Promise<Started> =>
  c.json<Started>("POST", `${api}/export`, { ok: [201, 202] });

/** How often a preparing export's manifest is read: each read also holds it. */
const PREPARING_EVERY_MS = 2_000;

/**
 * The export's manifest once it's prepared: the repository counts its rows, and whom they name, a
 * step at a time after the start (githost#662), and answers 202 until then.
 */
async function ready(
  c: Client,
  api: string,
  full: string,
  started: Started,
): Promise<Manifest> {
  let m = started;
  const t0 = Date.now();
  let told = t0;
  while ("preparing" in m) {
    await new Promise((r) => setTimeout(r, PREPARING_EVERY_MS));
    m = await c.json<Started>("GET", `${api}/export/${m.id}`, {
      ok: [200, 202],
    });
    if ("preparing" in m && Date.now() - told > 60_000) {
      told = Date.now();
      log(
        `${full}: its export is still counting its rows, ${((Date.now() - t0) / 1000).toFixed(0)} s on`,
      );
    }
  }
  return m;
}

/**
 * Export one repository into `dir`, and once more from the start if the export was dropped under it
 * (`no such export`): a deploy that changes the repository's tables drops the exports open then.
 */
export async function exportRepo(
  c: Client,
  full: string,
  dir: string,
): Promise<Contents> {
  try {
    return await exportOnce(c, full, dir);
  } catch (e) {
    if (!(e instanceof Error && e.message.includes("no such export"))) throw e;
    log(`${full}: its export was dropped mid-run; once more on a fresh one`);
    return await exportOnce(c, full, dir);
  }
}

/**
 * Run `each` over `items`, `width` at a time. After a failure none more is started, and the first
 * failure is thrown once those already going have ended, so nothing is still writing when it returns.
 */
async function pool<T>(
  items: readonly T[],
  width: number,
  each: (t: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  let failed: { error: unknown } | undefined;
  await Promise.all(
    Array.from({ length: width }, async () => {
      while (failed === undefined && next < items.length) {
        try {
          await each(items[next++]!);
        } catch (error) {
          failed ??= { error };
        }
      }
    }),
  );
  if (failed !== undefined) throw failed.error;
}

/** What POST /api/admin/pitr answers (apps/api/src/admin/admin-pitr.ts). */
interface TakenBack {
  object: string;
  name: string;
  undo: string;
  missing_packs?: unknown[];
  warning?: string;
  note?: string;
}

/** A repository or an account taken back to a moment, or a bookmark, and what whoever did it needs to know. */
async function takeBack(
  c: Client,
  object: string,
  name: string,
  flags: readonly string[],
): Promise<void> {
  const flag = (f: string): string | undefined => {
    const at = flags.indexOf(f);
    return at < 0 ? undefined : flags[at + 1];
  };
  const r = await c.json<TakenBack>("POST", "/api/admin/pitr", {
    body: {
      object,
      name,
      at: flag("--at"),
      bookmark: flag("--bookmark"),
      reason: flag("--reason"),
    },
  });
  log(JSON.stringify(r, null, 2));
  const undo = `pnpm data back ${object} ${name} --bookmark ${r.undo}`;
  log(`${r.object} ${r.name} is as it was then. To undo: ${undo}`);
  if (r.note !== undefined) log(r.note);
  if (r.warning !== undefined) log(`WARNING: ${r.warning}`);
  if (r.missing_packs !== undefined && r.missing_packs.length > 0)
    log(
      `WARNING: ${String(r.missing_packs.length)} packs that its branches and tags need as they were then are gone. Undo it, with the command above. A branch can go back to a tip it had in the last 90 days, and anyone whose clone has the commits can push them again (docs/selfhost/data.md, "On a bad day").`,
    );
}

const USAGE =
  "usage: data export <owner/name> <dir> | verify <dir> | back <repo|account> <name> --at <time> | --bookmark <undo> [--reason <why>]";

async function main(): Promise<void> {
  // The command and its operands; an empty one ("") reads as missing, as does an unset variable.
  const [cmd, a, b] = process.argv
    .slice(2, 5)
    .map((s) => (s === "" ? undefined : s));
  const githost = (): Client => {
    const base = env("GITHOST_URL");
    const token = env("GITHOST_TOKEN");
    if (base === undefined || token === undefined)
      return die(
        "set GITHOST_URL and GITHOST_TOKEN (a repository admin's or the instance admin's token)",
      );
    return client(base, token, ANSWER_MS, PER_SECOND);
  };
  if (cmd === "export" && a !== undefined && b !== undefined) {
    const contents = await exportRepo(githost(), a, resolve(b));
    log(
      `exported ${a}: ${JSON.stringify({ ...contents, objects: contents.objects.length })}`,
    );
  } else if (cmd === "verify" && a !== undefined) {
    const problems = await verifyExport(resolve(a));
    log(problems.length > 0 ? problems.join("\n") : "whole");
    if (problems.length > 0) process.exitCode = 1;
  } else if (
    cmd === "back" &&
    (a === "repo" || a === "account") &&
    b !== undefined
  )
    await takeBack(githost(), a, b, process.argv.slice(5));
  else die(USAGE);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  dropExportsOnSignal();
  try {
    await main();
  } catch (e) {
    die(e instanceof Error ? e.message : String(e));
  }
}
