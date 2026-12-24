// The templates aspect's operations: a repository started from a template gets the files at the tip
// of its default branch, or of every branch, each as one new commit with no parent. The template's
// history never leaves it, and the new repository isn't in its fork network: its files are a pack of
// its own, counted against its owner.
//
// - The create asks the template first (RepoService's POST /repos: `lend`, as the caller), so a refusal
//   leaves nothing behind. It answers at once; the files come by `templates/copy`, one engine call
//   however many there are.
// - The copy takes the commits the create saw, and asks the template again for the same person or
//   agent as they stand by then: one who lost it meanwhile gets nothing, nor does anyone once it's no
//   longer a template.
// - A push wins: the branches are written only while the repository has none, asked in the transaction
//   that writes them. A copy that comes second lets its pack go.
// - What stops it is kept on the row, and said to whoever can write here (`startingOf`): the template
//   may be one the repository's readers mustn't learn of.
import { failureLine } from "@githost/lib/failure-line";
import type { SqlStorage } from "@cloudflare/workers-types";
import type { AdoptResult } from "@githost/engine/contract";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { countItems } from "@githost/lib/row-meter-part";
import * as ActsSql from "../acts/acts-sql.ts";
import * as Acts from "../acts/acts.ts";
import { grantWith } from "../code/code-ops.ts";
import { storageKey } from "../git/git-fetch.ts";
import * as BranchLand from "../merge/branch-land.ts";
import { identityOf, noreplyHost } from "../merge/merge-path.ts";
import * as LfsCopy from "../lfs/lfs-copy.ts";
import * as LfsSql from "../lfs/lfs-sql.ts";
import type * as Lfs from "../lfs/lfs.ts";
import * as JobsOps from "../packs/jobs-ops.ts";
import * as PacksActor from "../packs/packs-actor.ts";
import * as PacksSql from "../packs/packs-sql.ts";
import * as ProvenanceSql from "../provenance/provenance-sql.ts";
import * as PushHooksWrite from "../pushhooks/pushhooks-write.ts";
import type { Verdict } from "../pushhooks/pushhooks.ts";
import * as RefsOps from "../refs/refs-ops.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import type * as Refs from "../refs/refs.ts";
import { ZERO_OID } from "../refs/refs.ts";
import * as ReplicationOps from "../replication/replication-ops.ts";
import { rank, type Role } from "../repo/actions.ts";
import {
  can,
  canAsCaller,
  callerOf,
  canStill,
  type Answer as CanAnswer,
} from "../repo/can.ts";
import { overLimitWords } from "../repo/over-limit.ts";
import type { PathGate } from "../repo/path-gate.ts";
import type * as Repo from "../repo/repo.ts";
import * as TemplatesSql from "./templates-sql.ts";
import type * as Templates from "./templates.ts";
import { MAX_BRANCHES } from "./templates.ts";

const HEADS = "refs/heads/";

/**
 * The most bytes a repository's first pack may have: what the engine writes in one call. On githost.ai
 * 300 MB of files that don't compress took 24 s and 984 MB took 71 s, about as long as someone waits.
 */
const MAX_COPY_BYTES = 1024 * 1024 * 1024;

/** A copy is tried this many times, the wait doubling from the first: about 15 minutes in all, as someone waits on it. */
const COPY_TRIES = 6;
const COPY_RETRY_MS = 30_000;

/** The most of a reason kept: a hook's refusal can be long. */
const MAX_WHY = 1000;

const unprocessable = (message: string): never => {
  throw new HttpError({ status: 422, type: "validation", message });
};

/** The template's files are to be brought here. `at`: the due time that names this message. */
interface TemplatesCopyMessage {
  readonly type: "templates/copy";
  readonly at: Repo.Millis;
  readonly tries: number;
}

function enqueueCopy(sql: SqlStorage, at: Repo.Millis, tries: number): void {
  const message: TemplatesCopyMessage = { type: "templates/copy", at, tries };
  QueueSql.enqueue(sql, message, {
    priority:
      tries === 0 ? Queue.PRIORITY_FOREGROUND : Queue.PRIORITY_BACKGROUND,
    scheduled: at,
    failing: tries > 0 ? true : undefined,
  });
}

/**
 * The template's branches to copy, as they are now: the default branch's alone, or every one that
 * someone made. What a stopped agent left (refs/heads/ended/) isn't the template's to hand on.
 */
function headsOf(
  context: Repo.Context,
  everyBranch: boolean,
): readonly Templates.Head[] {
  const { sql, entity } = context;
  if (!everyBranch) {
    const oid = RefsSql.select(sql, HEADS + entity.defaultBranch)?.oid;
    return oid === undefined
      ? unprocessable(
          "the template has no files yet: its default branch is empty",
        )
      : [{ name: entity.defaultBranch, oid }];
  }
  const rows = RefsSql.selectMade(sql, MAX_BRANCHES + 1);
  if (rows.length > MAX_BRANCHES)
    return unprocessable(
      `the template has more than ${String(MAX_BRANCHES)} branches: start from its default branch alone`,
    );
  if (rows.length === 0)
    return unprocessable("the template has no files yet: it has no branches");
  return rows.map((r) => ({ name: r.name.slice(HEADS.length), oid: r.oid }));
}

/**
 * POST /template/lend, in the template: what a repository started from it copies. The reader must read
 * its code here now, which is also what lets anyone clone it: ≤ 2 subrequests.
 */
async function lend(
  access: Repo.ContextAccess,
  loan: Templates.Loan,
): Promise<Templates.Lent> {
  const answer =
    loan.caller !== null
      ? await canAsCaller(access, loan.caller, "contents:read")
      : await canStill(access, loan.reader ?? Acts.nobody, "contents:read");
  const { context } = access;
  const { entity, sql } = context;
  if (!entity.settings.isTemplate || entity.wikiOf !== null)
    return unprocessable(`${entity.name} isn't a template repository`);
  // What it was asked for, while its branch still holds it: a commit forced out of the template since
  // (a secret that was pushed by mistake) isn't handed on.
  if (
    loan.heads?.every((h) =>
      RefsSql.stillContains(sql, HEADS + h.name, h.oid),
    ) === false
  )
    throw new HttpError({
      status: 409,
      type: "template-moved",
      message: "the template's branches were rewritten meanwhile",
    });
  const heads = loan.heads ?? headsOf(context, loan.everyBranch);
  const packs = PacksSql.select(sql);
  countItems(heads.length + packs.length);
  return {
    defaultBranch: entity.defaultBranch,
    heads,
    reader: answer.act,
    keys: packs.map((p) => p.key),
    objects: packs.reduce((n, p) => n + p.objects, 0),
    bytes: packs.reduce((n, p) => n + p.bytes, 0),
  };
}

/** POST /template/files, in the template: the files in Git LFS among `asked.named` that it has. */
async function files(
  access: Repo.ContextAccess,
  asked: Templates.Files,
): Promise<readonly Lfs.Lent[]> {
  await canStill(access, asked.reader, "contents:read");
  countItems(asked.named.length);
  return LfsSql.selectLent(access.context.sql, asked.named);
}

/** Construction's part, inside its transaction: what it starts from, and the copy queued. */
function init(
  sql: SqlStorage,
  start: Templates.Init,
  maker: Acts.Def,
  now: number,
): void {
  TemplatesSql.put(sql, {
    source: start.source,
    sourceName: start.name,
    everyBranch: start.everyBranch,
    heads: start.heads,
    reader: ActsSql.put(sql, start.reader),
    maker: ActsSql.put(sql, maker),
    due: now,
    why: null,
  });
  enqueueCopy(sql, now, 0);
}

/** What the repository says of its start, to someone who can write here; nothing once it has a branch. */
function startingOf(
  sql: SqlStorage,
  role: Role | null,
): Templates.Starting | undefined {
  if (rank(role) < rank("write")) return undefined;
  const row = TemplatesSql.select(sql);
  if (row === undefined || RefsSql.hasBranches(sql)) return undefined;
  return {
    from: { id: row.source, name: row.sourceName },
    everyBranch: row.everyBranch,
    state: row.due === null ? "failed" : "copying",
    why: row.why,
  };
}

/**
 * POST /template/start: try again as the caller, from the template's branches as they are now. One
 * still on its way is left to go on. can() ≤2, the template's loan 1.
 */
async function tryAgain(
  access: Repo.ContextAccess,
): Promise<Templates.Starting | null> {
  const answer = await can(access, "contents:write");
  const { context } = access;
  const { sql } = context;
  const row = TemplatesSql.select(sql);
  const now = (): Templates.Starting | null =>
    startingOf(sql, answer.role) ?? null;
  if (row === undefined)
    return RefsSql.hasBranches(sql)
      ? null
      : unprocessable("this repository isn't being started from a template");
  if (row.due !== null || RefsSql.hasBranches(sql)) return now();
  const caller = callerOf(access);
  const lent = await portOf(context).lend(row.source, {
    everyBranch: row.everyBranch,
    caller,
    reader: caller === null ? answer.act : null,
    heads: null,
  });
  context.storage.transactionSync(() => {
    const current = TemplatesSql.select(sql);
    // Started empty, or tried again, while the template answered.
    if (current === undefined || current.due !== null) return;
    const at = Date.now();
    // The template's default branch may have another name by now, and this one's is the same.
    if (
      lent.defaultBranch !== context.entity.defaultBranch &&
      !RefsSql.hasBranches(sql)
    )
      RefsOps.setDefault(context, lent.defaultBranch, answer.act, at);
    TemplatesSql.put(sql, {
      ...current,
      heads: lent.heads,
      reader: ActsSql.put(sql, lent.reader),
      maker: ActsSql.put(sql, answer.act),
      due: at,
      why: null,
    });
    enqueueCopy(sql, at, 0);
  });
  return now();
}

/** DELETE /template/start: no files from the template. A copy on its way finds no row, and ends. */
async function startEmpty(access: Repo.ContextAccess): Promise<void> {
  await can(access, "contents:write");
  const { storage, sql } = access.context;
  storage.transactionSync(() => TemplatesSql.remove(sql));
}

/** The template's calls. Tests that start nothing from one leave the port out. */
function portOf(context: Repo.Context): NonNullable<Repo.Ports["templates"]> {
  const port = context.ports.templates;
  if (port === undefined) throw new Error("templates: no port");
  return port;
}

/** What stops a copy for good, in a sentence for whoever can write here. */
class Stopped extends Error {}

/**
 * The files the maker may not write here: workflows, hooks and settings, for a token or an agent's
 * grant without the permission. The engine stores nothing of a template that has one.
 */
function without(paths: PathGate): readonly string[] {
  if (paths.scopes.some((s) => s.except !== true))
    throw new Stopped(
      `${paths.scopes.find((s) => s.except !== true)?.source ?? "a limit"} allows writing some folders only, and a template's files may be anywhere`,
    );
  return [...new Set(paths.scopes.flatMap((s) => s.paths))];
}

/** Of a refusal: whether asking again could answer otherwise. */
const isFinal = (error: HttpError): boolean =>
  [401, 403, 404, 422].includes(error.status);

/**
 * templates/copy: the template's files, brought here. The maker's right to write here ≤2, the loan
 * 1, the payer's reserve 1, the engine's copy 1, the reserve of its size 1, the default branch's hooks ≤2. Never throws: a
 * failure is tried again COPY_TRIES times, then kept on the row.
 */
async function copyStep(
  context: Repo.Context,
  m: TemplatesCopyMessage,
): Promise<void> {
  const { sql } = context;
  const row = TemplatesSql.select(sql);
  // Started empty, or another message has it now.
  if (row?.due !== m.at) return;
  if (RefsSql.hasBranches(sql)) {
    context.storage.transactionSync(() => TemplatesSql.remove(sql));
    return;
  }
  try {
    await copy(context, row, m);
  } catch (error) {
    const last = m.tries + 1 >= COPY_TRIES;
    if (!(error instanceof Stopped))
      console.error(
        failureLine(
          `templates/copy: r${String(context.entity.repoId)} from r${String(row.source)}, try ${String(m.tries + 1)}`,
          error,
        ),
      );
    context.storage.transactionSync(() => {
      if (TemplatesSql.select(sql)?.due !== m.at) return;
      if (error instanceof Stopped)
        TemplatesSql.setFailed(sql, error.message.slice(0, MAX_WHY));
      else if (last)
        TemplatesSql.setFailed(
          sql,
          "githost couldn't copy the template's files. Nothing was changed.",
        );
      else {
        const at = Date.now() + COPY_RETRY_MS * 2 ** m.tries;
        TemplatesSql.setDue(sql, at);
        enqueueCopy(sql, at, m.tries + 1);
      }
    });
  }
}

/**
 * The maker's right to write each of these branches here, as they stand now, and the limits on what
 * files they may.
 */
async function makersPaths(
  access: Repo.ContextAccess,
  maker: Acts.Def,
  heads: readonly Templates.Head[],
  tries: number,
): Promise<PathGate> {
  let answer: CanAnswer;
  try {
    answer = await canStill(access, maker, "contents:write", {
      ref: HEADS + access.context.entity.defaultBranch,
      create: true,
    });
  } catch (error) {
    // The owner's Tenant may not have heard of a repository this new: asked twice more first.
    if (error instanceof HttpError && isFinal(error) && tries >= 2)
      throw new Stopped(
        `whoever started it can't write here now: ${error.message}`,
      );
    throw error;
  }
  for (const h of heads)
    try {
      answer.on(HEADS + h.name);
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      throw new Stopped(
        `whoever started it can't write the branch ${h.name}: ${error.message}`,
      );
    }
  return answer.paths;
}

async function lentAgain(
  context: Repo.Context,
  row: TemplatesSql.Row,
): Promise<Templates.Lent> {
  try {
    return await portOf(context).lend(row.source, {
      everyBranch: row.everyBranch,
      caller: null,
      reader: ActsSql.select(context.sql, row.reader),
      heads: row.heads,
    });
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    if (error.status === 422) throw new Stopped(error.message);
    if (error.type === "template-moved")
      throw new Stopped(
        "the template's branches were rewritten while its files were on their way: try again to take them as they are now",
      );
    if (isFinal(error))
      throw new Stopped(
        "whoever started it can't read the template now, or it's gone",
      );
    throw error;
  }
}

async function copy(
  context: Repo.Context,
  row: TemplatesSql.Row,
  m: TemplatesCopyMessage,
): Promise<void> {
  const access: Repo.ContextAccess = {
    context,
    claims: undefined,
    iss: undefined,
  };
  const maker = ActsSql.select(context.sql, row.maker);
  const paths = await makersPaths(access, maker, row.heads, m.tries);
  const held = without(paths);
  const lent = await lentAgain(context, row);
  const receive = await holdRoom(context);
  const adopted = await context.ports.engine.adopt({
    ...(await grantWith(context, null, "push", lent.keys)),
    source: storageKey(row.source),
    from: [...lent.keys],
    head: row.heads.map((h) => h.oid),
    have: [],
    ancestor: null,
    key: receive.key,
    objects: lent.objects,
    bytes: lent.bytes,
    maxBytes: MAX_COPY_BYTES,
    fresh: {
      ...identityOf(
        maker.login ?? "githost",
        maker.accountId ?? 0,
        noreplyHost(context.env.PUBLIC_ORIGIN),
      ),
      time: Math.floor(Date.now() / 1000),
      message: "Initial commit",
      without: held,
    },
  });
  const refused = refusalOf(adopted, row, paths);
  const room =
    refused === undefined
      ? await roomFor(context, adopted.bytes)
      : { reservation: "", over: undefined };
  try {
    const why =
      refused ?? room.over ?? (await judged(access, row, adopted, receive.key));
    context.storage.transactionSync(() => {
      const stopped = typeof why === "string" ? why : null;
      land(access, { row, m, maker, receive, adopted }, why);
      if (stopped !== null && TemplatesSql.select(context.sql)?.due === m.at)
        TemplatesSql.setFailed(context.sql, stopped.slice(0, MAX_WHY));
      // Let go once the pack is counted, or isn't kept.
      PacksActor.enqueueSettleOf(context.sql, room.reservation);
    });
  } catch (error) {
    // Each try holds its own room: kept, a few tries of a large template would fill the plan.
    context.storage.transactionSync(() =>
      PacksActor.enqueueSettleOf(context.sql, room.reservation),
    );
    throw error;
  }
}

/**
 * The payer's room for the pack as it came out (1), as a push whose size wasn't known reserves the
 * rest (git-receive.ts commitChecked): copies started together can't each count on the same room.
 */
async function roomFor(
  context: Repo.Context,
  bytes: number,
): Promise<{
  readonly reservation: string;
  readonly over: string | undefined;
}> {
  const repo = context.entity;
  const held = await context.ports.tenant.reserve(repo.tenantId, {
    repoId: repo.repoId,
    bytes,
    use: "push",
    counted: ReplicationOps.streams(repo),
  });
  return held.ok
    ? { reservation: held.reservationId, over: undefined }
    : { reservation: "", over: overLimitWords(held) };
}

/** The pack's key held with its payer; an owner whose plan is full already is said here, before any copy. */
async function holdRoom(context: Repo.Context): Promise<BranchLand.Receive> {
  try {
    return await BranchLand.hold(context);
  } catch (error) {
    if (error instanceof HttpError && error.type === "over-limit")
      throw new Stopped(error.message);
    throw error;
  }
}

/** Why the engine stored nothing; undefined when it did. */
function refusalOf(
  adopted: AdoptResult,
  row: TemplatesSql.Row,
  paths: PathGate,
): string | undefined {
  if (adopted.held !== null) {
    const answer = paths.check([adopted.held], true);
    return answer.ok
      ? "the template can't be copied here"
      : `it was started by a token or an agent that may not change ${adopted.held}`;
  }
  if (adopted.headMissing)
    return "the template's files aren't there any longer: try again to take them as they are now";
  if (adopted.tooLarge)
    return "the template's files are larger than githost copies at once (1 GiB)";
  return adopted.objects === 0 || adopted.fresh.length !== row.heads.length
    ? "the template's files couldn't be read"
    : undefined;
}

/** The default branch's hooks, judged and registered as a push of it would be: a refusal's words, or what to record. */
async function judged(
  access: Repo.ContextAccess,
  row: TemplatesSql.Row,
  adopted: AdoptResult,
  pack: string,
): Promise<string | { readonly verdict: Verdict | null }> {
  const name = access.context.entity.defaultBranch;
  const tip = adopted.fresh[row.heads.findIndex((h) => h.name === name)];
  if (tip === undefined) return { verdict: null };
  const answer = await PushHooksWrite.judgeWrite(access, {
    ref: HEADS + name,
    old: ZERO_OID,
    new: tip,
    admin: true,
    packs: [pack],
  });
  return "refused" in answer ? answer.refused : answer;
}

/** A copy's end, for `land`. */
interface Landing {
  readonly row: TemplatesSql.Row;
  readonly m: TemplatesCopyMessage;
  readonly maker: Acts.Def;
  readonly receive: BranchLand.Receive;
  readonly adopted: AdoptResult;
}

/**
 * Inside the caller's transaction: the branches, their commits' writer and the pack, only while the
 * repository has no branch and is still waiting for this copy. Otherwise, or refused (`judged` its
 * words), the receive ends: its pack is garbage and its reservation released.
 */
function land(
  access: Repo.ContextAccess,
  l: Landing,
  judged: string | { readonly verdict: Verdict | null },
): void {
  const { context } = access;
  const { sql } = context;
  const now = Date.now();
  const receive = PacksSql.takeReceive(sql, l.receive.id);
  if (receive === undefined)
    throw new Error("templates: the receive expired; the step retries");
  const end = (why: string): void =>
    PacksActor.expireReceive(context, receive, why, now);
  if (typeof judged === "string") return end("template refused");
  if (TemplatesSql.select(sql)?.due !== l.m.at) return end("started empty");
  if (RefsSql.hasBranches(sql)) {
    TemplatesSql.remove(sql);
    return end("a push came first");
  }
  const write: Refs.Write = {
    act: l.maker,
    reason: "push",
    session: null,
    visibleOnly: true,
  };
  const { adopted, row } = l;
  countItems(row.heads.length);
  const commands = row.heads.map((h, i) => ({
    name: HEADS + h.name,
    old: ZERO_OID,
    new: adopted.fresh[i] ?? ZERO_OID,
    forced: false,
  }));
  const refused = RefsOps.apply(access, commands, write, now, true).find(
    (r) => !r.ok,
  );
  if (refused !== undefined) {
    TemplatesSql.setFailed(
      sql,
      `${refused.name} couldn't be made: ${refused.reason}`,
    );
    return end("ref refused");
  }
  const main = commands.find(
    (c) => c.name === HEADS + context.entity.defaultBranch,
  );
  if (main !== undefined) {
    PushHooksWrite.commitWrite(
      access,
      judged.verdict,
      {
        act: write.act,
        ref: main.name,
        old: ZERO_OID,
        new: main.new,
        pull: null,
      },
      now,
    );
  }
  for (const c of commands) {
    ProvenanceSql.recordCommits(
      sql,
      [c.new],
      write,
      RefsSql.lastLogSeq(sql),
      now,
      "push",
      c.name,
    );
    // Its files are the template's, whoever wrote those.
    ProvenanceSql.markSquashed(sql, c.new);
  }
  // One push, the default branch's: a run, a delivery and a line in the feed for each of the
  // others would be for work nobody did.
  if (main !== undefined)
    RefsOps.recordPushed(
      access,
      { ref: main.name, old: ZERO_OID, new: main.new },
      write,
      now,
    );
  PacksSql.insert(
    sql,
    {
      key: receive.packKey,
      objects: adopted.objects,
      bytes: adopted.bytes,
      agent: String(l.maker.accountId ?? "template"),
      cut: null,
      merged: null,
    },
    { kind: "counted", duplicates: adopted.duplicates, against: [] },
    now,
  );
  JobsOps.noteInsert(sql, now);
  PacksActor.enqueueSettle(context, receive);
  LfsCopy.start(sql, adopted.lfs, {
    from: l.row.source,
    reader: l.row.reader,
    maker: l.row.maker,
  });
  TemplatesSql.remove(sql);
}

export type { TemplatesCopyMessage as CopyMessage };
export { copyStep, files, init, lend, startEmpty, startingOf, tryAgain };
