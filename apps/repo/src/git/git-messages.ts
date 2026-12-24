// The git aspect's request bodies, read from what git sent: a body that isn't one is 400 `contract`.
import * as Acts from "../acts/acts.ts";
import { HttpError } from "@githost/lib/http-error";
import type {
  LfsTold,
  ListedTwice,
  PathsOutside,
  ProtectCheck,
  TipInfo,
  OutsideFound,
  TokensFound,
} from "@githost/engine/contract";
import type {
  Command,
  FetchHead,
  ReceiveHead,
  RefsRequest,
  RepoName,
} from "../packs/packs.ts";
import type { PathNeeds, PathScope } from "../repo/path-gate.ts";
import { parseVerdict } from "../pushhooks/pushhooks-messages.ts";
import type {
  ProposeOptions,
  ReceiveCommit,
  ReceiveStage,
  PushChanged,
  ReceiveOutcome,
  ReceiveStart,
  RefReport,
} from "./git.ts";

const contract = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function bool(v: unknown, name: string): boolean {
  return typeof v === "boolean" ? v : contract(name + " must be a boolean");
}

function strings(v: unknown, name: string): string[] {
  return Array.isArray(v) && v.every((x) => typeof x === "string")
    ? v
    : contract(name + " must be a list of strings");
}

function protocol(v: unknown): 0 | 2 {
  return v === 0 || v === 2 ? v : contract("protocol must be 0 or 2");
}

function repoName(v: unknown): RepoName {
  if (
    !isRecord(v) ||
    typeof v.owner !== "string" ||
    typeof v.name !== "string" ||
    v.owner === "" ||
    v.name === ""
  )
    return contract("repo must be {owner, name}");
  return { owner: v.owner, name: v.name };
}

function parseRefsRequest(body: unknown): RefsRequest {
  if (!isRecord(body)) return contract("Body must be an object");
  const service = body.service;
  if (service !== "upload-pack" && service !== "receive-pack")
    return contract("service must be upload-pack or receive-pack");
  return {
    repo: repoName(body.repo),
    service,
    protocol: protocol(body.protocol),
    refPrefixes:
      body.refPrefixes === undefined
        ? undefined
        : strings(body.refPrefixes, "refPrefixes"),
    symrefs: bool(body.symrefs, "symrefs"),
    peel: bool(body.peel, "peel"),
    unborn: bool(body.unborn, "unborn"),
  };
}

function count(v: unknown, name: string): number | null {
  if (v === null) return null;
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0
    ? v
    : contract(name + " must be a count or null");
}

/** A git object id: 40 lowercase hex digits (SHA-1), or 64 (SHA-256). */
function oids(v: unknown, name: string): string[] {
  const list = strings(v, name);
  return list.every((o) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(o))
    ? list
    : contract(name + " must be object ids");
}

function parseFetchHead(body: unknown): FetchHead {
  if (!isRecord(body)) return contract("The head must be an object");
  const filter = body.filter;
  if (filter !== null && typeof filter !== "string")
    return contract("filter must be a string or null");
  return {
    repo: repoName(body.repo),
    protocol: protocol(body.protocol),
    wants: oids(body.wants, "wants"),
    haves: oids(body.haves, "haves"),
    shallow: oids(body.shallow, "shallow"),
    deepen: count(body.deepen, "deepen"),
    deepenSince: count(body.deepenSince, "deepenSince"),
    deepenNot: strings(body.deepenNot, "deepenNot"),
    filter,
    done: bool(body.done, "done"),
    caps: strings(body.caps, "caps"),
  };
}

function str(v: unknown, name: string): string {
  return typeof v === "string" ? v : contract(name + " must be a string");
}

function nullableStr(v: unknown, name: string): string | null {
  return v === null ? null : str(v, name);
}

function size(v: unknown, name: string): number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0
    ? v
    : contract(name + " must be a non-negative integer");
}

function list<T>(
  v: unknown,
  name: string,
  item: (x: Record<string, unknown>, at: string) => T,
): T[] {
  if (!Array.isArray(v)) return contract(name + " must be a list");
  return v.map((x: unknown, i) => {
    const at = `${name}[${String(i)}]`;
    return isRecord(x) ? item(x, at) : contract(at + " must be an object");
  });
}

function commands(v: unknown): Command[] {
  return list(v, "commands", (c, at) => {
    const [old, next] = oids([c.old, c.new], at);
    return {
      ref: str(c.ref, at + ".ref"),
      old: old ?? contract(at + ".old"),
      new: next ?? contract(at + ".new"),
    };
  });
}

function refReports(v: unknown, name: string): RefReport[] {
  return list(v, name, (r, at) =>
    r.ok === true
      ? { ref: str(r.ref, at + ".ref"), ok: true }
      : { ref: str(r.ref, at + ".ref"), error: str(r.error, at + ".error") },
  );
}

/** A limit's permission (path-gate.ts PathNeeds), so a refusal after the pack still names it. */
function needs(v: unknown, at: string): PathNeeds {
  if (!isRecord(v)) return contract(at + " must be an object");
  const code = v.code;
  if (code !== "token_limit") return contract(at + ".code must be token_limit");
  return {
    accepted: str(v.accepted, at + ".accepted"),
    permission: str(v.permission, at + ".permission"),
    code,
  };
}

function scopes(v: unknown): PathScope[] {
  return list(v, "scopes", (s, at) => ({
    source: str(s.source, at + ".source"),
    paths: strings(s.paths, at + ".paths"),
    ...(s.except === true ? { except: true } : {}),
    ...(s.needs === undefined ? {} : { needs: needs(s.needs, at + ".needs") }),
  }));
}

/** packs.ts ReceiveHead: what git sends RepoService. */
function parseReceiveHead(body: unknown): ReceiveHead {
  if (!isRecord(body)) return contract("The head must be an object");
  const o = body.options;
  if (!isRecord(o)) return contract("options must be an object");
  return {
    repo: repoName(body.repo),
    commands: commands(body.commands),
    declared: body.declared === null ? null : size(body.declared, "declared"),
    options: {
      atomic: bool(o.atomic, "options.atomic"),
      pushOptions: strings(o.pushOptions, "options.pushOptions"),
      quiet: bool(o.quiet, "options.quiet"),
      agent: nullableStr(o.agent, "options.agent"),
    },
  };
}

function parseReceiveStart(body: unknown): ReceiveStart {
  if (!isRecord(body)) return contract("Body must be an object");
  return {
    commands: commands(body.commands),
    atomic: bool(body.atomic, "atomic"),
    declared: body.declared === null ? null : size(body.declared, "declared"),
    hooksOption: nullableStr(body.hooksOption, "hooksOption"),
  };
}

function parseReceiveStage(body: unknown): ReceiveStage {
  if (!isRecord(body)) return contract("Body must be an object");
  return { id: str(body.id, "id") };
}

function tips(v: unknown): TipInfo[] {
  return list(v, "outcome.tips", (t, at) => ({
    oid: str(t.oid, at + ".oid"),
    kind: str(t.kind, at + ".kind"),
    peeled: nullableStr(t.peeled, at + ".peeled"),
    ...(t.workflows === undefined
      ? {}
      : { workflows: bool(t.workflows, at + ".workflows") }),
    ...(t.subject === undefined
      ? {}
      : { subject: str(t.subject, at + ".subject") }),
  }));
}

function protects(v: unknown): ProtectCheck[] {
  return list(v, "outcome.protect", (p, at) => {
    const merges = p.merges;
    return {
      ref: str(p.ref, at + ".ref"),
      forced: bool(p.forced, at + ".forced"),
      merges: merges === null ? null : bool(merges, at + ".merges"),
      ...(p.limit === undefined ? {} : { limit: size(p.limit, at + ".limit") }),
    };
  });
}

function excusal(v: unknown, at: string): { base: string; path: string } {
  if (!isRecord(v)) return contract(at + " must be an object");
  return { base: str(v.base, at + ".base"), path: str(v.path, at + ".path") };
}

function outsides(v: unknown): PathsOutside[] {
  return list(v, "outcome.outside", (p, at) => ({
    ref: str(p.ref, at + ".ref"),
    ...(p.outside === undefined
      ? {}
      : { outside: strings(p.outside, at + ".outside") }),
    ...(p.count === undefined ? {} : { count: size(p.count, at + ".count") }),
    ...(p.unknown === undefined
      ? {}
      : { unknown: bool(p.unknown, at + ".unknown") }),
    ...(p.excused === undefined
      ? {}
      : { excused: excusal(p.excused, at + ".excused") }),
    ...(p.crissCross === undefined
      ? {}
      : { crissCross: bool(p.crissCross, at + ".crissCross") }),
  }));
}

const OID = /^[0-9a-f]{40}$/;

/** A pushed branch's changed paths, as git-service capped them; absent on the wire reads as none. */
function changes(v: unknown): PushChanged[] {
  if (v === undefined) return [];
  return list(v, "outcome.changed", (c, at) => {
    const ch = c.changed;
    if (ch === null) return { ref: str(c.ref, at + ".ref"), changed: null };
    if (!isRecord(ch))
      return contract(at + ".changed must be an object or null");
    const paths = strings(ch.paths, at + ".changed.paths");
    const raw = ch.oids;
    let oids: [string, string][] | null = null;
    if (raw !== null) {
      if (!Array.isArray(raw) || raw.length !== paths.length)
        return contract(
          at + ".changed.oids must pair with its paths, or be null",
        );
      oids = raw.map((o: unknown) =>
        Array.isArray(o) &&
        typeof o[0] === "string" &&
        typeof o[1] === "string" &&
        OID.test(o[0]) &&
        OID.test(o[1])
          ? [o[0], o[1]]
          : contract(at + ".changed.oids must be [before, after] ids"),
      );
    }
    return {
      ref: str(c.ref, at + ".ref"),
      changed: {
        paths,
        reverted:
          ch.reverted === undefined
            ? []
            : strings(ch.reverted, at + ".changed.reverted"),
        oids,
        truncated: bool(ch.truncated, at + ".changed.truncated"),
      },
    };
  });
}

function outcome(v: unknown): ReceiveOutcome {
  if (!isRecord(v)) return contract("outcome must be an object");
  if (v.kind === "too-large" || v.kind === "stalled")
    return { kind: v.kind, error: str(v.error, "outcome.error") };
  if (v.kind !== "received")
    return contract("outcome.kind must be received, too-large or stalled");
  const cut = v.cut;
  return {
    kind: "received",
    error: nullableStr(v.error, "outcome.error"),
    stored: bool(v.stored, "outcome.stored"),
    objects: size(v.objects, "outcome.objects"),
    bytes: size(v.bytes, "outcome.bytes"),
    duplicates: size(v.duplicates, "outcome.duplicates"),
    tips: tips(v.tips),
    used: strings(v.used, "outcome.used"),
    cut:
      cut === null
        ? null
        : isRecord(cut)
          ? {
              bottom: strings(cut.bottom, "outcome.cut.bottom"),
              heads: strings(cut.heads, "outcome.cut.heads"),
            }
          : contract("outcome.cut must be an object or null"),
    protect: protects(v.protect),
    outside: outsides(v.outside),
    forgotten: strings(v.forgotten, "outcome.forgotten"),
    changed: changes(v.changed),
    commits: oids(v.commits, "outcome.commits"),
    carriedBy: carriedBy(v.carriedBy, v.commits),
    sessions: strings(v.sessions, "outcome.sessions"),
    sessionsTruncated: bool(v.sessionsTruncated, "outcome.sessionsTruncated"),
    sessionsIgnored: size(v.sessionsIgnored, "outcome.sessionsIgnored"),
    lfs: lfsOf(v.lfs),
    twice: twiceOf(v.twice),
    githost: nullableStr(v.githost, "outcome.githost"),
    tokens: tokensOf(v.tokens),
    tokensMore:
      v.tokensMore === undefined
        ? false
        : bool(v.tokensMore, "outcome.tokensMore"),
    outsideKeys: outsideKeysOf(v.outsideKeys),
    outsideMore:
      v.outsideMore === undefined
        ? false
        : bool(v.outsideMore, "outcome.outsideMore"),
  };
}

/** `outcome.lfs`: the files the push's Git LFS pointers stand for; absent is none. */
function lfsOf(v: unknown): LfsTold | null {
  if (v === undefined || v === null) return null;
  if (!isRecord(v)) return contract("outcome.lfs must be an object or null");
  return {
    files: size(v.files, "outcome.lfs.files"),
    bytes: size(v.bytes, "outcome.lfs.bytes"),
    named: Array.isArray(v.named)
      ? v.named.map(lfsNamed)
      : contract("outcome.lfs.named must be a list"),
  };
}

/** `outcome.twice`: the push's folders that list one name twice; absent is none. */
function twiceOf(v: unknown): ListedTwice | null {
  if (v === undefined || v === null) return null;
  if (!isRecord(v)) return contract("outcome.twice must be an object or null");
  return {
    folders: size(v.folders, "outcome.twice.folders"),
    folder: str(v.folder, "outcome.twice.folder"),
    name: str(v.name, "outcome.twice.name"),
  };
}

function lfsNamed(v: unknown): readonly [string, number] {
  return Array.isArray(v) &&
    typeof v[0] === "string" &&
    /^[0-9a-f]{64}$/.test(v[0])
    ? [v[0], size(v[1], "outcome.lfs.named")]
    : contract("outcome.lfs.named must hold SHA-256s and sizes");
}

/** `outcome.tokens`: the githost tokens a refused push held (hashes, never a token); absent is none. */
function tokensOf(v: unknown): readonly TokensFound[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) return contract("outcome.tokens must be a list");
  return v.map((f: unknown, i): TokensFound => {
    const at = `outcome.tokens[${String(i)}]`;
    if (!isRecord(f)) return contract(at + " must be an object");
    return { account: size(f.account, at + ".account"), ...placedOf(f, at) };
  });
}

/** `outcome.outsideKeys`: the other services' keys a refused push held (hashes, never a key); absent is none. */
function outsideKeysOf(v: unknown): readonly OutsideFound[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) return contract("outcome.outsideKeys must be a list");
  return v.map((f: unknown, i): OutsideFound => {
    const at = `outcome.outsideKeys[${String(i)}]`;
    if (!isRecord(f)) return contract(at + " must be an object");
    return { type: str(f.type, at + ".type"), ...placedOf(f, at) };
  });
}

/** A credential's hash and where it is. */
function placedOf(
  f: Record<string, unknown>,
  at: string,
): Omit<TokensFound, "account"> {
  const hash = str(f.hash, at + ".hash");
  if (!/^[0-9a-f]{64}$/.test(hash))
    return contract(at + ".hash must be SHA-256 hex");
  return {
    hash,
    object: str(f.object, at + ".object"),
    ...(f.commit === undefined
      ? {}
      : { commit: str(f.commit, at + ".commit") }),
    ...(f.path === undefined ? {} : { path: str(f.path, at + ".path") }),
    ...(f.line === undefined ? {} : { line: size(f.line, at + ".line") }),
  };
}

/** `outcome.carriedBy`: null, or one integer ≥ -1 per commit. */
function carriedBy(v: unknown, commits: unknown): readonly number[] | null {
  if (v === null || v === undefined) return null;
  if (
    !Array.isArray(v) ||
    !Array.isArray(commits) ||
    v.length !== commits.length ||
    !v.every((i) => Number.isSafeInteger(i) && (i as number) >= -1)
  )
    return contract(
      "outcome.carriedBy must be null or one integer ≥ -1 per commit",
    );
  return v as number[];
}

/** `POST /git/still-reads`'s body: whom the clone reads for, as its plan said. */
function parseReader(body: unknown): Acts.Def {
  return (
    Acts.parse(Reflect.get(Object(body), "reader")) ??
    contract("reader must be the plan's, as it came")
  );
}

/** By ref, the rules a push may go past. One the release before started doesn't say: it's held to them. */
function pastOf(v: unknown): Readonly<Record<string, readonly string[]>> {
  if (v === undefined) return {};
  if (!isRecord(v)) return contract("past must be an object");
  return Object.fromEntries(
    Object.entries(v).map(([ref, patterns]) => [
      ref,
      strings(patterns, "past"),
    ]),
  );
}

function parseReceiveCommit(body: unknown): ReceiveCommit {
  if (!isRecord(body)) return contract("Body must be an object");
  return {
    id: str(body.id, "id"),
    atomic: bool(body.atomic, "atomic"),
    commands: commands(body.commands),
    refused: refReports(body.refused, "refused"),
    bypass: strings(body.bypass, "bypass"),
    past: pastOf(body.past),
    scopes: scopes(body.scopes),
    admin: bool(body.admin, "admin"),
    choosesDefault: bool(body.choosesDefault, "choosesDefault"),
    act:
      Acts.parseWhole(body.act) ?? contract("act must be start's, as it came"),
    outcome: outcome(body.outcome),
    hooks: parseVerdict(body.hooks),
    session: nullableStr(body.session, "session"),
    propose: proposeOptions(body.propose),
    repoPath: nullableStr(body.repoPath, "repoPath"),
    staged: bool(body.staged, "staged"),
    check:
      body.check === undefined
        ? undefined
        : (count(body.check, "check") ?? contract("check must be a count")),
  };
}

/** `propose`: the push's refs/for options. */
function proposeOptions(v: unknown): ProposeOptions {
  if (!isRecord(v)) return contract("propose must be an object");
  return {
    title: nullableStr(v.title, "propose.title"),
    description: nullableStr(v.description, "propose.description"),
    topic: nullableStr(v.topic, "propose.topic"),
  };
}

export {
  isRecord,
  outcome as parseOutcome,
  parseReader,
  parseFetchHead,
  parseReceiveCommit,
  parseReceiveHead,
  parseReceiveStage,
  parseReceiveStart,
  parseRefsRequest,
  repoName,
};
