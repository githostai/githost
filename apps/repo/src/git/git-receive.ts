// A push's two halves in the repository's RepoDomain: RepoService calls
// start before the engine sees a byte, and commit with what the engine answered. No byte of the
// pack passes through here.
//
// - start: authorize the write and each ref (can(): the role, ref scopes, protection's lock and
//   deletions, the merge queue's refs), reserve the bytes at the Tenant, open the receive (its row,
//   and a page of expired ones swept: receives-ops.ts), and grant the engine the push. ≤ 2 subrequests: the
//   Tenant's role (once, however many refs) and the reservation.
// - commit: in one transactionSync, with no call: the receive taken (gone or past `exp`: the
//   client is told to push again), the engine's answer checked (packs it relied on still live, or
//   merged into a live repack,
//   branches at commits, protection's force and merge rules, path grants), the refs applied per
//   ref (or all, atomic) with their compare-and-swap, the pack recorded, `refs.pushed` events, and
//   the usage settle enqueued. A push that applied nothing leaves its pack to collection.
//   A pack the engine relied on was rewritten meanwhile: it may have held an object only there, so
//   nothing is applied, and RepoService has the engine check the push again, against the packs
//   listed now (checkAgain), RECEIVE_CHECKS times in all.
//
// refs/for/<branch>: each opens or updates a pull request in commit's transaction (git-propose.ts),
// at most Pulls.MAX_PROPOSALS a push; the ref itself is never stored.
//
// Push hooks (pushhooks/): start hands RepoService the registration and the engine its matchers;
// RepoService asks the hooks leaf between the engine's answer and commit; commit applies the
// verdict (refused refs, runs, the registration the push makes) in its transaction, and asks the
// client to push again if the registration changed since start.
//
// Interleaving: start awaits the Tenant twice. Requests run meanwhile; nothing here is read across
// those awaits except the live packs and HEAD, read after the last one.
import type { SqlStorage } from "@cloudflare/workers-types";
import { formatBytes } from "@githost/lib/plan-config";
import * as ActsSql from "../acts/acts-sql.ts";
import * as Acts from "../acts/acts.ts";
import type {
  GrantScope,
  Command as EngineCommand,
  LfsTold,
  ListedTwice,
  TokensFound,
  TokensRule,
} from "@githost/engine/contract";
import { countItems } from "@githost/lib/row-meter-part";
import { requireService } from "@githost/lib/claims";
import { HttpError, type RefusalCode } from "@githost/lib/http-error";
import { RESTORE_WINDOW_MS } from "@githost/lib/versions";
import * as OverlapsOps from "../overlaps/overlaps-ops.ts";
import * as QueueSql from "@githost/lib/queue-sql";
import * as RecordEvent from "../events/record.ts";
import type { Command } from "../packs/packs.ts";
import * as JobsOps from "../packs/jobs-ops.ts";
import * as ReplicationOps from "../replication/replication-ops.ts";
import * as PacksActor from "../packs/packs-actor.ts";
import * as PacksSql from "../packs/packs-sql.ts";
import * as ReceivesOps from "../packs/receives-ops.ts";
import { holdsUnreadable, isStray } from "../packs/plan.ts";
import * as Protection from "../protection/protection.ts";
import { checking, unmetUnder } from "../protection/protection-checks.ts";
import { exempts } from "../protection/protection-held.ts";
import * as ProtectionSql from "../protection/protection-sql.ts";
import { covering, holdingSaves, normalizePattern } from "../repo/patterns.ts";
import * as ProvenanceOps from "../provenance/provenance-ops.ts";
import * as ProvenanceSql from "../provenance/provenance-sql.ts";
import { recordedSession } from "../provenance/session.ts";
import { can, decidingClaims, subjectOf } from "../repo/can.ts";
import { mintPacksGrant, REQUEST_GRANT_MS } from "../repo/mint.ts";
import { engineScopes } from "../repo/path-gate.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Refs from "../refs/refs.ts";
import * as PullsOps from "../pulls/pulls-ops.ts";
import * as PushHooksJudge from "../pushhooks/pushhooks-judge.ts";
import * as PushHooksOps from "../pushhooks/pushhooks-ops.ts";
import * as PushHooksSql from "../pushhooks/pushhooks-sql.ts";
import * as PushHooksStartable from "../pushhooks/pushhooks-startable.ts";
import type { Mod } from "@githost/hooks/types";
import * as ForksSql from "../forks/forks-sql.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as Pulls from "../pulls/pulls.ts";
import { pusherOf } from "../repo/acting.ts";
import * as GitPropose from "./git-propose.ts";
import { isEnded, isRefName, ZERO_OID } from "../refs/refs.ts";
import * as RefsOps from "../refs/refs-ops.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import * as LeakedWords from "../repo/leaked-words.ts";
import * as Leaked from "../repo/leaked.ts";
import * as SecretScanningSql from "../secret-scanning/secret-scanning-sql.ts";
import { kindOf } from "@githost/lib/outside-tokens";
import {
  placeholderId,
  TOKEN_TYPE,
  typeName,
} from "../secret-scanning/secret-scanning.ts";
import * as ObjectsSql from "../objects/objects-sql.ts";
import { readPrefixes, storageKey } from "./git-fetch.ts";
import {
  pathRefusal,
  type RefRefusal,
  skippedRules,
  toldOnce,
  bypassLines,
  growRefusal,
  updateRefusal,
  type PushFacts,
} from "./git-push-checks.ts";
import {
  anonymous,
  GIT_PUSH,
  opened,
  type ReceiveAgain,
  type ReceiveCommit,
  type ReceiveCommitted,
  type ReceiveStage,
  type ReceiveStart,
  type ReceiveStarted,
  type RefReport,
  type Report,
  refusalOf,
} from "./git.ts";
import * as LfsBorrow from "../lfs/lfs-borrow.ts";
import type * as LfsSql from "../lfs/lfs-sql.ts";
import { overLimitWords } from "../repo/over-limit.ts";
import { sizeLines } from "../repo/too-large.ts";
import type * as TenantPort from "../repo/tenant-port.ts";

/** An import's refs/for refs: an import brings history, and opens no pull request. */
const REVIEWS_NOT_YET =
  "refs/for/* reviews aren't served by this host yet; push a branch and open a pull request";

const REWRITTEN =
  "githost: the repository's storage was rewritten during this push; push again";

const FOR = "refs/for/";
/** Main's words for a refs/for ref that names no branch, and for deleting one. */
const BAD_PROPOSAL = "bad pull request ref; push to refs/for/<branch>";
const NOTHING_TO_DELETE = "nothing to delete: refs/for/* is not stored";

/** git's own receive-pack's words (denyDeleteCurrent), as GitHub answers them for the default branch. */
function deletingDefault(ref: string): string {
  return `refusing to delete the current branch: ${ref}`;
}
const NOT_A_COMMIT = "a pull request must point to a commit";
const TOO_MANY_PROPOSALS = `this host accepts at most ${String(Pulls.MAX_PROPOSALS)} refs/for refs in one push`;

const PUSH_AGAIN = "push again";
/** A push past its upload window: what happened and the limit, and nothing more. */
const WINDOW_PASSED = "upload window passed";
/** A ref's status when its push's pack was bigger than the storage left. */
const STORAGE_LIMIT = "storage limit";

function tookTooLong(windowMs?: number): string {
  return windowMs === undefined
    ? "githost: this push took longer than its upload window"
    : `githost: this push took longer than its upload window (${String(Math.round(windowMs / 60_000))} minutes)`;
}

/**
 * Most ref updates one push (or import) applies. CPU sets it: the DO applies every update in one
 * transaction (two events, pull tracking, auto-merge each), and 9,000 took 9–18 s of a 30 s CPU
 * limit (crates/engine MAX_REF_UPDATES). git's 1 MiB command list holds about 10k,
 * so repo refuses past it before checking any.
 */
const MAX_REF_UPDATES = 5_000;
const TOO_MANY_UPDATES = `this host accepts at most ${String(MAX_REF_UPDATES)} ref updates in one push`;

/** A push's body is at most this (git's MAX_PUSH_BODY). */
const MAX_PUSH_BYTES = 100 * 1024 * 1024;
/**
 * Reserved for a push whose client sent its body chunked (git does past http.postBuffer, 1 MiB):
 * its size is unknown until stored, and the settle charges what it stored. The reservation is a
 * guard on the quota, not the charge, so it needn't be the cap: reserving the cap refused small
 * pushes near the quota and let few pushes run at once. Past what's left, it holds only that
 * (Usage.ReserveBody.guess), so a small push isn't refused for the guess, nor told it's this size.
 */
const UNDECLARED_PUSH_BYTES = 16 * 1024 * 1024;
/**
 * The slowest uplink a push's window is sized for (256 kbit/s): its receive lasts as long
 * as its body takes at this rate, and never less than REQUEST_GRANT_MS. A chunked push is sized as
 * the cap, since it may be.
 */
const SLOW_UPLINK_BYTES_PER_S = 32 * 1024;

/** What a push reserves at the Tenant: its declared length up to the cap, or the undeclared guess. */
function pushReservation(declared: number | null): number {
  return declared === null || declared === 0
    ? UNDECLARED_PUSH_BYTES
    : Math.min(declared, MAX_PUSH_BYTES);
}

/** How long a push's receive lasts: its body at the slow uplink's rate, at least 10 min. */
function pushWindowMs(declared: number | null): number {
  const bound =
    declared === null || declared === 0
      ? MAX_PUSH_BYTES
      : Math.min(declared, MAX_PUSH_BYTES);
  return Math.max(
    REQUEST_GRANT_MS,
    Math.ceil(bound / SLOW_UPLINK_BYTES_PER_S) * 1000,
  );
}
const HEADS = "refs/heads/";

/**
 * The Tenant's role, and for a job the standing of the agent that set its run going, each asked once per
 * request however many refs can() checks. Each by what it asks: a push through a pull request asks
 * about its author too (can.ts throughPull).
 */
function roleOnce(access: Repo.ContextAccess): Repo.ContextAccess {
  const ports = access.context.ports;
  const roles = new Map<string, ReturnType<typeof ports.tenant.role>>();
  const standings = new Map<string, ReturnType<typeof ports.tenant.standing>>();
  const once = <T>(held: Map<string, T>, key: string, ask: () => T): T => {
    const had = held.get(key) ?? ask();
    held.set(key, had);
    return had;
  };
  const tenant: typeof ports.tenant = {
    ...ports.tenant,
    role: (tenantId, q) =>
      once(roles, JSON.stringify([tenantId, q]), () =>
        ports.tenant.role(tenantId, q),
      ),
    standing: (homeId, accountId) =>
      once(standings, JSON.stringify([homeId, accountId]), () =>
        ports.tenant.standing(homeId, accountId),
      ),
  };
  return {
    ...access,
    context: { ...access.context, ports: { ...ports, tenant } },
  };
}

/** Whether `c` moves a branch of saved work that's there already: a save too big for one push, going on (githost#904). */
const addsTo = (c: Command): boolean =>
  isEnded(c.ref) && c.old !== ZERO_OID && c.new !== ZERO_OID;

/** Whether adding to saved work is all these do. */
const onlyAdds = (cs: readonly Command[]): boolean =>
  cs.length > 0 && cs.every(addsTo);

/** can()'s refusal of one ref, in the client's words; null: allowed (with its bypass). */
async function refCheck(
  access: Repo.ContextAccess,
  c: Command,
  rules: readonly Protection.Summary[],
  /** One of a fork's, for someone with no write there (CanParams.maintainers). */
  maintainers: boolean,
  /** One of git's own push, which may add to a save it's making (CanParams.grows). */
  grows = false,
): Promise<
  | { error: string; code?: RefusalCode | undefined }
  | {
      bypass: boolean;
      past: readonly string[];
      act: Acts.Def;
    }
> {
  try {
    const answer = await can(access, "contents:write", {
      ref: c.ref,
      delete: c.new === ZERO_OID,
      create: c.old === ZERO_OID,
      grows: grows && addsTo(c),
      rules,
      maintainers,
    });
    return {
      bypass: answer.bypass !== null,
      past: answer.past,
      act: answer.act,
    };
  } catch (error) {
    if (error instanceof HttpError && error.status < 500)
      return { error: error.message, code: error.code };
    throw error;
  }
}

/** Every command reported refused: its own refusal, or `rest`'s. */
function refusedAll(
  commands: readonly Command[],
  refused: readonly RefReport[],
  rest: string,
  unpack = "ok",
  code?: RefusalCode,
): Report {
  const own = new Map(refused.map((r) => [r.ref, r]));
  return {
    unpack,
    refs: [
      ...refused,
      ...commands
        .filter((c) => !own.has(c.ref))
        .map((c) => ({ ref: c.ref, error: rest, code })),
    ],
  };
}

/** git's push, started: its claim, then openReceive. */
async function startReceive(
  access: Repo.ContextAccess,
  req: ReceiveStart,
): Promise<ReceiveStarted> {
  try {
    requireService(opened(access), GIT_PUSH);
  } catch (error) {
    const refusal = refusalOf(error, anonymous(access));
    if (refusal === undefined) throw error;
    return refusal;
  }
  const started = await openReceive(access, req);
  // Reported as a pack bigger than the storage left is: git prints a report's words, and nothing of
  // a 403 to the push itself.
  return "overLimit" in started
    ? {
        report: refusedAll(
          req.commands,
          started.refs,
          STORAGE_LIMIT,
          overLimitWords(started.overLimit),
          started.overLimit.limit?.code,
        ),
      }
    : started;
}

/**
 * The githost tokens a receive held, put on auth's queue to be ended (Leaked.send) before its commit; true
 * when there were none.
 */
async function leakedSent(
  access: Repo.ContextAccess,
  o: ReceiveCommit["outcome"],
  what: "a push" | "an import",
): Promise<boolean> {
  return o.kind !== "received" || o.tokens.length === 0
    ? true
    : await Leaked.send(access, o.tokens, what, o.error !== null);
}

/**
 * The engine's rule for the githost tokens in what `subject` sends: those they took a bypass for don't refuse
 * it, and with the repository's push protection off none does. Any found are revoked all the same.
 */
function tokensRule(
  context: Repo.Context,
  subject: Pick<ReturnType<typeof subjectOf>, "accountId">,
  now: number,
): Pick<TokensRule, "allow" | "report"> {
  return {
    allow:
      subject.accountId === null
        ? []
        : SecretScanningSql.allowedFor(context.sql, subject.accountId, now),
    report: !context.entity.settings.secretScanningPushProtection,
  };
}

/** A ref's status when push protection declines its push: GitHub's words, for a githost token. */
const PUSH_DECLINED = "push declined due to repository rule violations";

/**
 * The head of a refusal by push protection, as GitHub's says it (GH013), so a tool or an agent that reads
 * GitHub's reads this. `ref` is the push's first.
 */
function gh013(ref: string): string[] {
  return [
    `error: GH013: Repository rule violations found for ${ref}.`,
    "",
    "- GITHOST PUSH PROTECTION",
    "  —————————————————————————————————————————",
    "    Resolve the following violations before pushing again",
    "",
    "    - Push cannot contain secrets",
    "",
  ];
}

/** A location as GitHub's push protection lists one: the commit (9 characters), and `path:line` when in a file. */
function tokenLocation(f: Omit<TokensFound, "account">): string[] {
  const at =
    f.commit === undefined
      ? `- object: ${f.object.slice(0, 9)}`
      : `- commit: ${f.commit.slice(0, 9)}`;
  return f.path === undefined
    ? [at]
    : [
        at,
        `  path: ${f.path}${f.line === undefined ? "" : ":" + String(f.line)}`,
      ];
}

/** What to do with other services' keys, a line a kind: githost can't end them, so whoever has them does. */
const endOutside = (types: readonly string[]): string[] =>
  [...new Set(types)].flatMap((type) => {
    const kind = kindOf(type);
    return kind === undefined
      ? []
      : [
          `If it's a live ${kind.name}, end it too, since it's already left the place it was kept: ${kind.end}`,
        ];
  });

/**
 * What to tell someone whose push holds credentials, in GitHub's shape: a block for each, its locations,
 * and the URL where its pusher may allow it (`unblock`, its placeholder's page; null when there's none to give);
 * then `ends`, what becomes of them. Never whose it is or whether it's live (the refusal is by form alone, so a
 * push is no oracle for a live token).
 */
function tokensWords(
  ref: string,
  found: readonly {
    readonly type: string;
    readonly token: Omit<TokensFound, "account">;
    readonly unblock: string | null;
  }[],
  more: boolean,
  ends: readonly string[],
): string[] {
  return [
    ...gh013(ref),
    ...found.flatMap(({ type, token, unblock }) => [
      `      —— ${typeName(type)} ——————————————————————`,
      "       locations:",
      ...tokenLocation(token).map((w) => "         " + w),
      "",
      ...(unblock === null
        ? ["       (?) To push, remove secret from commit(s)."]
        : [
            "       (?) To push, remove secret from commit(s) or follow this URL to allow the secret.",
            "       " + unblock,
          ]),
      "",
    ]),
    ...(more ? ["      And more beyond these: none of it was kept.", ""] : []),
    ...ends.map((w) => "      " + w),
  ];
}

/** Why what's sent with its tokens let through is refused when their revocation couldn't be queued, and how to try `again`. */
const tokensUnsent = (again: string): string =>
  `githost: this holds a githost token, which couldn't be sent to be revoked just now, so none of it was kept: ${again}.`;

/** Why someone who may only push to a pull request's branch in a fork can't push several refs at once. */
const ONE_BRANCH =
  "you can't write to this fork: a pull request's author may let you push to its branch, one push for each";

/** What opening a receive answers: as git's push is told, but a plan's refusal as the Tenant gave it. */
type ReceiveOpened =
  | ReceiveStarted
  | {
      readonly overLimit: TenantPort.OverLimit;
      /** The refs refused before storage was asked for. */
      readonly refs: readonly RefReport[];
    };

/**
 * A receive's start, its caller's claim already checked: git's push (startReceive), or a ref pointed
 * at an object stored already (objects-ops.ts), which is a push of an empty pack.
 * `hold` keeps it until its commit: in a row, for a push whose commit is another request, and whose
 * pack somebody has to clear if that never comes.
 * `stored`: it brings no pack, so its tip may be anywhere, a hidden pack included.
 */
async function openReceive(
  access: Repo.ContextAccess,
  req: ReceiveStart,
  hold: (receive: PacksSql.Receive) => void = (receive) => {
    PacksSql.insertReceive(access.context.sql, receive);
  },
  stored = false,
): Promise<ReceiveOpened> {
  const once = roleOnce(access);
  let paths;
  let admin;
  let act;
  let choosesDefault;
  let maintainers;
  try {
    const answer = await can(once, "contents:write", {
      namesRefs: true,
      // Pointing a ref at an object stored already asks for more than a push of a branch does.
      maintainers: !stored,
    });
    maintainers = answer.through !== null;
    paths = answer.paths;
    admin = answer.role === "admin";
    act = answer.act;
    choosesDefault = RefsOps.mayChoose(answer);
  } catch (error) {
    const refusal = refusalOf(error, anonymous(access));
    if (refusal === undefined) throw error;
    return refusal;
  }
  // `-o githost.hooks=`: an admin's skip only, else the whole push is refused.
  const hooksRefusal = PushHooksOps.optionRefusal(req.hooksOption, admin);
  if (hooksRefusal !== null)
    return {
      report: {
        ...refusedAll(req.commands, [], hooksRefusal),
        messages: [hooksRefusal],
      },
    };
  // Before any ref is checked: each check is work the cap exists to bound.
  if (req.commands.length > MAX_REF_UPDATES)
    return {
      report: refusedAll(
        req.commands,
        [],
        "too many ref updates",
        TOO_MANY_UPDATES,
      ),
    };
  // Whether a pull request lets them is asked for each branch, and there's one to push to.
  if (maintainers && req.commands.length > 1)
    return { report: refusedAll(req.commands, [], ONE_BRANCH) };
  // Each refs/for ref opens or updates a pull request in commit's one transaction: past the
  // bound, the whole push is refused before any is checked.
  if (
    req.commands.filter((c) => c.ref.startsWith(FOR)).length >
    Pulls.MAX_PROPOSALS
  )
    return { report: refusedAll(req.commands, [], TOO_MANY_PROPOSALS) };
  const refused: RefReport[] = [];
  const allowed: EngineCommand[] = [];
  const bypass: string[] = [];
  const past: Record<string, readonly string[]> = {};
  const seen = new Set<string>();
  // The default branch is what HEAD names and a clone checks out: deleting it would leave HEAD
  // naming nothing. Choose another default first (settings), then delete it.
  const current = "refs/heads/" + access.context.entity.defaultBranch;
  // Once for every ref, not once for each (CanParams.rules).
  const rules = ProtectionSql.applied(access.context.sql).map(
    Protection.summary,
  );
  for (const c of req.commands) {
    const checked = !isRefName(c.ref)
      ? { error: "funny refname" }
      : seen.has(c.ref)
        ? { error: "duplicate ref" }
        : c.ref === current && c.new === ZERO_OID
          ? { error: deletingDefault(c.ref) }
          : c.ref.startsWith(FOR) && Pulls.proposalTarget(c.ref) === null
            ? { error: BAD_PROPOSAL }
            : c.ref.startsWith(FOR) && c.new === ZERO_OID
              ? { error: NOTHING_TO_DELETE }
              : await refCheck(once, c, rules, maintainers, !stored);
    seen.add(c.ref);
    if ("error" in checked) refused.push({ ref: c.ref, ...checked });
    else {
      allowed.push({ ref: c.ref, old: c.old, new: c.new });
      // The branch's own: it says which pull request let them.
      if (maintainers) act = checked.act;
      if (checked.bypass) bypass.push(c.ref);
      if (checked.past.length > 0) past[c.ref] = checked.past;
    }
  }
  if (allowed.length === 0 || (req.atomic && refused.length > 0))
    return {
      report: refusedAll(req.commands, refused, "atomic push failed"),
    };

  const { context } = access;
  const repo = context.entity;
  // Deleting refs sends no pack, and an account past its limit may still do it, to free space.
  const deletes = req.commands.every((c) => c.new === ZERO_OID);
  const asked = deletes ? 0 : pushReservation(req.declared);
  const held = await context.ports.tenant.reserve(repo.tenantId, {
    repoId: repo.repoId,
    bytes: asked,
    use: "push",
    deletes,
    // A chunked push's size isn't known: past what's left, the commit refuses it by what it stored.
    guess: req.declared === null || req.declared === 0,
    counted: ReplicationOps.streams(repo),
  });
  if (!held.ok) return { overLimit: held, refs: refused };
  const reserved = held.bytes ?? asked;

  const now = Date.now();
  const prefix = storageKey(repo.repoId);
  const key = `${prefix}/${String(now)}-${crypto.randomUUID()}.pack`;
  const windowMs = pushWindowMs(req.declared);
  const exp = now + windowMs;
  const id = PacksSql.receiveId(exp);
  const packs = context.storage.transactionSync((): PacksSql.Val[] => {
    const listed = checkedAgainst(context.sql, stored || onlyAdds(allowed));
    hold({
      id,
      packKey: key,
      reservation: held.reservationId,
      exp,
      sealHash: access.sealHash ?? null,
      startedAt: now,
      reserved,
      listed: listed.map((p) => p.key),
      uploadId: null,
    });
    ReceivesOps.sweepReceives(context.sql, now);
    return listed;
  });
  const given = await grantPush(access, packs);
  const headRef = "refs/heads/" + context.entity.defaultBranch;
  const headOid = RefsSql.select(context.sql, headRef)?.oid;
  const subject = subjectOf(access);
  const hooks = PushHooksOps.startOf(
    context.sql,
    repo.repoId,
    {
      name: subject.login ?? "anonymous",
      kind: subject.kind === "agent" ? "agent" : "user",
    },
    {
      admin,
      skip: req.hooksOption === "skip",
      isPublic: context.entity.visibility === "public",
    },
    now,
  );
  return {
    started: {
      id,
      notice: held.notice,
      engine: {
        ...given,
        key,
        commands: allowed,
        head: headOid === undefined ? null : { ref: headRef, oid: headOid },
        hooks: PushHooksJudge.specOf(hooks.mods),
        pathGrant: engineScopes(paths.scopes),
        // Push protection, for githost's own tokens and other services' keys: those this pusher took a bypass for
        // don't refuse it, and with the repository's push protection off none does (githost's are still revoked).
        tokens: { ...tokensRule(context, subject, now), outside: true },
      },
      refused,
      bypass,
      past,
      bypassers: Object.keys(past).filter((ref) =>
        covering(normalizePattern(ref), rules).every(
          (r) => past[ref]?.includes(r.pattern) === true,
        ),
      ),
      scopes: paths.scopes,
      admin,
      act,
      choosesDefault,
      hooks,
    },
  };
}

/**
 * The packs a push is checked against. Not an unmarked hidden pack: what a push builds on is then in
 * a pack a clone is given, so no push makes a ref reach into one. A marked one, because a ref may
 * reach into it already (a branch made at a save, a kept tip restored, a merge of either), and git
 * sends nothing it's been told the repository has: refused, that branch would take no push until a
 * rewrite. And any (`every`), for a ref pointed at an object stored already, which has nothing to
 * send, and for a push that only adds to saved work: in a public repository what it adds to is in a
 * hidden pack, as its own then is (applyIn). What relies on one marks them (applyRefs). They're last, so what a visible pack holds too is
 * found in that one, and marks nothing.
 */
function checkedAgainst(sql: SqlStorage, every: boolean): PacksSql.Val[] {
  const all = PacksSql.select(sql);
  return [
    ...all.filter((p) => !p.hidden),
    ...all.filter((p) => p.hidden && (every || isStray(p))),
  ];
}

/** What the engine checks a push against: `packs`, granted and sized. */
async function grantPush(
  access: Repo.ContextAccess,
  packs: readonly PacksSql.Val[],
): Promise<ReceiveAgain> {
  const { context } = access;
  const prefix = storageKey(context.entity.repoId);
  const keys = packs.map((p) => p.key);
  const scope: GrantScope = {
    read: readPrefixes(keys, prefix),
    keys,
    forget: PacksSql.selectForgetNow(context.sql, new Set(keys), Date.now()),
  };
  const grant = await mintPacksGrant(context.env.SERVICE_KEYS, {
    purpose: "push",
    for: subjectOf(access).accountId,
    repo: prefix,
    write: prefix,
    scope,
    // A call's grant: the engine checks it once, when the call opens (its own egress token, six
    // hours, carries the upload after), and refuses one past 10 minutes. Only the receive's exp
    // follows the push's window.
    rid: crypto.randomUUID(),
  });
  return {
    grant,
    scope,
    objects: packs.reduce((n, p) => n + p.objects, 0),
    bytes: packs.reduce((n, p) => n + p.bytes, 0),
  };
}

/**
 * A push's pack outgrew what RepoService holds: its upload, made now, and owned by
 * the receive from the transaction that records it, so the receive's expiry aborts it. Asked only
 * once RepoService has read past MAX_DIRECT, whatever git declared (at githost.ai's edge, a push
 * comes with no length). 410 when the receive has ended, its upload aborted then. One R2 call.
 */
async function stageReceive(
  access: Repo.ContextAccess,
  req: ReceiveStage,
): Promise<{ uploadId: string }> {
  requireService(opened(access), GIT_PUSH);
  const { context } = access;
  const key = PacksSql.receiveKey(context.sql, req.id);
  const ended = (): never => {
    throw new HttpError({
      status: 410,
      type: "receive-ended",
      message: "githost: this push's receive has ended; push again",
    });
  };
  if (key === null) return ended();
  const upload = await context.env.packs.createMultipartUpload(`packs/${key}`);
  const kept = context.storage.transactionSync(() =>
    PacksSql.setReceiveUpload(context.sql, req.id, upload.uploadId, Date.now()),
  );
  if (!kept) {
    await upload.abort().catch(() => undefined);
    return ended();
  }
  return { uploadId: upload.uploadId };
}

/** Times the engine checks one push: the first, and again for a pack rewritten meanwhile. */
const RECEIVE_CHECKS = 3;

/** Whether the engine relied on a pack a rewrite has replaced since: it may have dropped what was found there. */
function reliedOnRewritten(sql: SqlStorage, used: readonly string[]): boolean {
  const rewritten = PacksSql.selectRewritten(sql);
  return used.some((k) => rewritten.has(k));
}

/**
 * What the engine is to check a push against once more, when it passed a check that relied on a pack
 * rewritten since: the packs listed now, as start lists them. Undefined: its commit decides. Nothing
 * is applied and the receive stays open, with its own expiry. Only for the claim that opened it,
 * since it answers a grant. No call.
 *
 * A githost token this check found isn't sent for revoking unless the last check finds it too. That's
 * a choice: refused for a missing object, the push lands nothing anybody can read, and sending it
 * again finds the token again.
 */
async function checkAgain(
  access: Repo.ContextAccess,
  req: ReceiveCommit,
): Promise<ReceiveAgain | undefined> {
  const { context } = access;
  const { sql } = context;
  const o = req.outcome;
  if (
    req.check === undefined ||
    req.check >= RECEIVE_CHECKS ||
    o.kind !== "received" ||
    o.error !== null ||
    !reliedOnRewritten(sql, o.used)
  )
    return undefined;
  const packs = context.storage.transactionSync(
    (): PacksSql.Val[] | undefined => {
      PacksSql.dropForgotten(sql, o.forgotten);
      const listed = checkedAgainst(sql, onlyAdds(req.commands));
      return PacksSql.relistReceive(
        sql,
        req.id,
        access.sealHash,
        listed.map((p) => p.key),
        Date.now(),
      )
        ? listed
        : undefined;
    },
  );
  return packs === undefined ? undefined : grantPush(access, packs);
}

/**
 * A push's commit, or what to check it against again (checkAgain). A pack stored bigger than what its start reserved (an undeclared length's
 * guess) reserves the rest first, as main refuses a pack bigger than the storage left: refused
 * there, nothing applies. One more Tenant call, only then; its hold is released once the settle
 * charges the whole pack.
 */
async function commitReceive(
  access: Repo.ContextAccess,
  req: ReceiveCommit,
): Promise<ReceiveCommitted> {
  requireService(opened(access), GIT_PUSH);
  const again = await checkAgain(access, req);
  return again === undefined
    ? { report: await commitChecked(access, req) }
    : { again };
}

async function commitChecked(
  access: Repo.ContextAccess,
  req: ReceiveCommit,
): Promise<Report> {
  const { context } = access;
  const o = req.outcome;
  const sent = await leakedSent(access, o, "a push");
  const words = await proposedWords(access, req, Date.now());
  const before = PushHooksSql.selectMods(context.sql);
  const reserved = PacksSql.receiveReserved(context.sql, req.id);
  if (
    reserved === null ||
    o.kind !== "received" ||
    o.error !== null ||
    !o.stored ||
    o.bytes <= reserved
  )
    return withStarts(
      access,
      before,
      applyReceive(
        access,
        req,
        sent,
        undefined,
        undefined,
        true,
        undefined,
        words,
      ),
    );
  const repo = context.entity;
  const more = await context.ports.tenant.reserve(repo.tenantId, {
    repoId: repo.repoId,
    bytes: o.bytes - reserved,
    use: "push",
    along: reserved,
    counted: ReplicationOps.streams(repo),
  });
  if (!more.ok)
    return withStarts(
      access,
      before,
      applyReceive(access, req, sent, overLimitWords(more)),
    );
  const report = await withStarts(
    access,
    before,
    applyReceive(
      access,
      req,
      sent,
      undefined,
      undefined,
      true,
      undefined,
      words,
    ),
  );
  if (more.reservationId !== "")
    PacksActor.enqueueSettleOf(context.sql, more.reservationId);
  return report;
}

/**
 * Why the title and description a push gives its pull request (`-o title=`, `-o description=`) can't be stored: they hold
 * a key (leaked-words.ts); undefined when they can. The engine looks in what's pushed, and these aren't in it. Looked for
 * once, however many refs/for refs the push has. A description the one open proposal has already isn't news.
 */
async function proposedWords(
  access: Repo.ContextAccess,
  { commands, propose }: ReceiveCommit,
  now: number,
): Promise<string | undefined> {
  const { accountId } = subjectOf(access);
  const targets = commands.flatMap((c) => Pulls.proposalTarget(c.ref) ?? []);
  const [target] = targets;
  if (accountId === null || target === undefined) return undefined;
  const { sql } = access.context;
  const open =
    targets.length === 1
      ? PullsSql.selectOpenProposal(
          sql,
          accountId,
          target.base,
          target.topic ?? propose.topic ?? "",
        )
      : undefined;
  const was =
    open === undefined ? undefined : IssuesSql.selectRow(sql, open)?.body;
  try {
    await LeakedWords.refuseInWords(
      access,
      { actor: { accountId } },
      "this pull request",
      [
        // A title goes only on one it opens.
        {
          where: "its title",
          now: open === undefined ? propose.title : undefined,
        },
        { where: "its description", now: propose.description, was },
      ],
      now,
    );
    return undefined;
  } catch (error) {
    if (!(error instanceof HttpError) || error.status >= 500) throw error;
    return error.message;
  }
}

/**
 * The report, with a line for each start of a named agent that the mods this push put in place
 * would have refused now (PushHooksStartable.landingLines: none when it put none in place; else the
 * directory 1 and each owner's home ≤ 3). The push has landed whatever they say.
 */
async function withStarts(
  access: Repo.ContextAccess,
  before: readonly Mod[],
  report: Report,
): Promise<Report> {
  const lines = await PushHooksStartable.landingLines(
    access,
    before,
    PushHooksStartable.readerOf(access),
  );
  return lines.length === 0
    ? report
    : { ...report, messages: [...(report.messages ?? []), ...lines] };
}

/**
 * When the branch of saved work `ref` was made, if `mover` made every move of it and no pull request was
 * opened from it, or null. By this repository's own log, never by the time in its name. A fork forgets
 * which bases have pulls from a branch only as somebody moves it (forks/sync-outgoing), and `mover` can't
 * once it's known, so the last move being theirs answers for a pull closed since. A repository that went
 * back to an earlier moment since (pitr-ops.ts startOver, whose epoch is when) can't say: its log went back
 * too, and its forks' news with it. Between its storage going back and startOver, this doesn't know that yet.
 */
function savedAt(
  { sql, entity }: Repo.Context,
  ref: string,
  mover: Repo.AccountId | null,
): number | null {
  const branch = ref.slice(HEADS.length);
  if (
    mover === null ||
    RefsSql.lastMove(sql, ref)?.agentId !== mover ||
    PullsSql.selectNewestFrom(sql, entity.repoId, branch) !== undefined ||
    ForksSql.hasOutgoing(sql, branch)
  )
    return null;
  const made = RefsSql.made(sql, ref);
  return made?.agentId === mover && made.at > entity.epoch ? made.at : null;
}

/**
 * A receive's commit, its caller's claim already checked: git's push (commitReceive), api's import
 * (imports-ops.ts), which checks and stores its pack as a push does, or a ref pointed at an object
 * stored already (objects-ops.ts).
 */
function applyReceive(
  access: Repo.ContextAccess,
  req: ReceiveCommit,
  /** Whether the githost tokens it held went to be ended (leakedSent). */
  sent: boolean,
  overLimit?: string,
  /** The receive, from a caller that held it itself and stored no pack for it (openReceive's `hold`). */
  held?: PacksSql.Receive,
  /** The caller tells the pusher which starts would be refused (withStarts, PushHooksOps.register). */
  tells = false,
  /** What whoever sent it does to try again. */
  again = PUSH_AGAIN,
  /** Why its pull requests' words can't be stored (proposedWords). */
  words?: string,
): Report {
  const { context } = access;
  const { sql } = context;
  const subject = subjectOf(access);
  /** The receive's pack key, once it's taken. */
  let stagedKey: string | undefined;
  // What it sets off waits in one row (queue-sql.ts together).
  return QueueSql.together(context.storage, (): Report => {
    const report = applyIn();
    // A pack written to R2 before the engine saw it is there whatever the engine answered: garbage
    // unless this commit listed it, in this same transaction, so no refusal, duplicate or early end
    // leaves an object nothing names. A reason given on the way (a refusal's) stays.
    if (
      req.staged &&
      stagedKey !== undefined &&
      !PacksSql.isRecorded(sql, stagedKey)
    )
      PacksSql.insertGarbage(sql, stagedKey, "not taken", Date.now());
    return report;
  });
  function applyIn(): Report {
    const now = Date.now();
    // The engine retired the grant's forget keys before it checked anything, whatever it answered.
    if (req.outcome.kind === "received")
      PacksSql.dropForgotten(sql, req.outcome.forgotten);
    const receive = held ?? PacksSql.takeReceive(sql, req.id);
    // Gone: the expiry ran first, and released it.
    if (receive === undefined)
      return refusedAll(
        req.commands,
        req.refused,
        WINDOW_PASSED,
        tookTooLong(),
      );
    stagedKey = receive.packKey;
    const end = (
      reason: string,
      rest: string,
      unpack = "ok",
      refusals: readonly RefReport[] = [],
      messages: readonly string[] = [],
    ): Report => {
      // Held by its caller: no pack was stored, so there's none to clear.
      if (held !== undefined) PacksActor.enqueueSettle(context, held);
      else PacksActor.expireReceive(context, receive, reason, now);
      const report = refusedAll(
        req.commands,
        [...req.refused, ...refusals],
        rest,
        unpack,
      );
      return messages.length === 0
        ? report
        : { ...report, messages: [...messages] };
    };
    if (now > receive.exp)
      return end(
        "receive expired",
        WINDOW_PASSED,
        tookTooLong(receive.exp - receive.startedAt),
      );
    const o = req.outcome;
    if (o.kind === "stalled") return end("push stalled", "stalled", o.error);
    if (o.kind === "too-large")
      return end("engine class too small", PUSH_AGAIN, o.error);
    // Push protection's refusal, nothing kept. Each credential gets a placeholder its pusher may take a bypass for
    // (GitHub's unblock URL), when `bypassable`, and not when there were more than could be named: no bypass lets
    // those through.
    const declined = (
      found: readonly {
        readonly type: string;
        readonly token: Omit<TokensFound, "account">;
      }[],
      more: boolean,
      bypassable: boolean,
      reason: string,
      ends: readonly string[],
    ): Report => {
      const pusher = bypassable && !more ? subject.accountId : null;
      const origin = context.env.PUBLIC_ORIGIN.replace(/\/+$/, "");
      const placed = found.map((f) => ({
        ...f,
        placeholder: pusher === null ? null : placeholderId(),
      }));
      if (pusher !== null) {
        SecretScanningSql.prune(sql, now);
        SecretScanningSql.insertPlaceholders(
          sql,
          placed.flatMap(({ type, token, placeholder }) =>
            placeholder === null
              ? []
              : [
                  {
                    placeholder,
                    hash: token.hash,
                    type,
                    pusher,
                    commit: token.commit ?? null,
                    path: token.path ?? null,
                    line: token.line ?? null,
                  },
                ],
          ),
          now,
        );
      }
      return end(
        reason,
        PUSH_DECLINED,
        "ok",
        [],
        tokensWords(
          [...req.commands, ...req.refused].find((c) => c.ref !== "")?.ref ??
            "this push",
          placed.map(({ type, token, placeholder }) => ({
            type,
            token,
            unblock:
              placeholder === null
                ? null
                : req.repoPath === null
                  ? `${origin}/api/v3 (POST /repos/{owner}/{repo}/secret-scanning/push-protection-bypasses, placeholder_id ${placeholder})`
                  : `${origin}/${req.repoPath}/security/secret-scanning/unblock-secret/${placeholder}`,
          })),
          more,
          ends,
        ),
      );
    };
    // A githost credential refused it; its holders' Accounts end it, and only once that's queued may it be bypassed.
    if (o.tokens.length > 0 && o.error !== null)
      return declined(
        o.tokens.map((token) => ({ type: TOKEN_TYPE, token })),
        o.tokensMore,
        sent,
        "githost credentials found",
        sent
          ? Leaked.WHAT_ENDS
          : [`It couldn't be sent to be revoked just now: ${again} so it is.`],
      );
    // Another service's key refused it, and there's nothing githost can end.
    if ((o.outsideKeys.length > 0 || o.outsideMore) && o.error !== null)
      return declined(
        o.outsideKeys.map(({ type, ...token }) => ({ type, token })),
        o.outsideMore,
        true,
        "other services' keys found",
        endOutside(o.outsideKeys.map((k) => k.type)),
      );
    // Tokens the engine let through (a bypass, or push protection off) land only with their revocation queued.
    if (o.tokens.length > 0 && !sent)
      return end(
        "githost credentials not sent to be revoked",
        again,
        "ok",
        [],
        [tokensUnsent(again)],
      );
    // Checked again, it fails for want of what only the rewritten pack held: not the pack's fault.
    if (o.error !== null && req.check !== undefined && req.check > 1)
      return end("packs rewritten during the push", REWRITTEN, "ok");
    if (o.error !== null)
      return end("unpack failed", "unpacker error", o.error);
    // Bigger than the storage left (commitReceive): refused whole, its pack collected.
    if (overLimit !== undefined)
      return end("storage limit", STORAGE_LIMIT, overLimit);
    // A pack a rewrite replaced: the rewrite dropped what was unreachable at its roots, and the
    // engine may have found this push's tip or a reference only there. Refused as stale, as the
    // gateway does (reclaim_gone): its copy lists it `merged`, which mustn't count. A push git sent
    // was checked again before this (checkAgain), and is refused only past its last check.
    if (reliedOnRewritten(sql, o.used))
      return end("packs rewritten during the push", REWRITTEN);
    // A pack a repack merged since is gone, but every object it held is in a listed pack still
    // (the repack's output, or a kept pack), so what the engine checked against it stands:
    // background maintenance never refuses a push, however many repacks ran during it. Only a pack
    // gone otherwise asks the client to push again.
    const packs = PacksSql.select(sql);
    const live = new Set(packs.map((p) => p.key));
    // Packs whose every object names only what packs a clone is given hold: unmarked or a move's,
    // and what a repack merged into one.
    const closed = new Set(
      packs
        .filter((p) => !p.hidden && !holdsUnreadable(p))
        .flatMap((p) => [p.key, ...(p.merged ?? [])]),
    );
    const merged = new Set(packs.flatMap((p) => p.merged ?? []));
    const repacked = PacksSql.selectRepacked(
      sql,
      o.used.filter((k) => !live.has(k) && !merged.has(k)),
    );
    if (!o.used.every((k) => live.has(k) || merged.has(k) || repacked.has(k)))
      return end(
        "packs rewritten during the push",
        "githost: the repository was repacked during this push; push again",
      );

    // The hooks judged by a registration another push has replaced since start: go again.
    const hooked = req.hooks;
    if (hooked !== null && !PushHooksOps.judgedByCurrent(sql, hooked))
      return end(
        "hooks changed during the push",
        PUSH_AGAIN,
        "ok",
        [],
        [
          "githost: the repository's push hooks changed during this push; push again",
        ],
      );
    const hookLines = [
      ...PushHooksOps.messagesOf(hooked),
      ...PushHooksOps.askLine(
        sql,
        hooked,
        subject.login,
        req.repoPath === null
          ? null
          : `${context.env.PUBLIC_ORIGIN.replace(/\/+$/, "")}/${req.repoPath}`,
      ),
    ];
    const hookRefused = new Map(hooked?.refused ?? []);
    // Every run the leaf made is recorded, and each new file counted, whatever then applies.
    if (hooked !== null)
      PushHooksOps.recordVerdict(
        sql,
        hooked,
        subject.login ?? "anonymous",
        now,
      );

    const claims = decidingClaims(access.claims);
    const stopped =
      claims !== undefined &&
      (claims.kind === "agent" || claims.kind === "user") &&
      claims.stopped !== undefined
        ? claims.stopped
        : undefined;
    const facts: PushFacts = {
      tips: new Map(o.tips.map((t) => [t.oid, t])),
      protect: new Map(o.protect.map((p) => [p.ref, p])),
      outside: new Map(o.outside.map((p) => [p.ref, p])),
      githost: o.githost,
      changed: new Map(o.changed.map((c) => [c.ref, c.changed])),
    };
    const changed = facts.changed;
    const stored = ProtectionSql.applied(sql);
    const rules = stored.map(Protection.summary);
    const refused: RefRefusal[] = [];
    const going: Refs.Command[] = [];
    const bypass = new Set(req.bypass);
    // Each moved ref's required checks that hadn't passed at its new commit, said to a bypasser.
    const unmetAt = new Map<string, readonly string[]>();
    // refs/for refs become pull requests, never refs: protection and path grants are a branch's. What
    // one changes outside its pusher's paths only keeps secrets from its runs (ci-dispatch-ops.ts).
    const proposing: Command[] = [];
    // Deletions of refs already gone: nothing moves, so nothing is judged or logged. Stock
    // receive-pack reports them ok with a warning (receive-pack.c update()), and mirror tools
    // send them.
    const gone: string[] = [];
    for (const c of req.commands) {
      if (
        c.old === ZERO_OID &&
        c.new === ZERO_OID &&
        !c.ref.startsWith(FOR) &&
        RefsSql.select(sql, c.ref) === undefined
      ) {
        gone.push(c.ref);
        continue;
      }
      if (c.ref.startsWith(FOR)) {
        if (facts.tips.get(c.new)?.kind !== "commit")
          refused.push({ ref: c.ref, error: NOT_A_COMMIT });
        else if (words !== undefined)
          refused.push({ ref: c.ref, error: words });
        else proposing.push(c);
        continue;
      }
      const grow = addsTo(c)
        ? growRefusal(
            facts.protect.get(c.ref),
            savedAt(context, c.ref, subject.accountId),
            now,
          )
        : null;
      // What anyone may add to a save of their own. can() let an administrator past what holds ended work, which
      // is past nothing here, unless a rule locks the branch or asks for a pull request.
      const ownSave = addsTo(c) && grow === null;
      // A save is held only by a rule written for saves, as can() has it.
      const holds =
        isEnded(c.ref) && (c.old === ZERO_OID || ownSave)
          ? holdingSaves(rules)
          : rules;
      const over = covering(normalizePattern(c.ref), holds);
      const bypassed =
        bypass.has(c.ref) && !(ownSave && !over.some((r) => r.pr || r.lock));
      // can() took an administrator's push to their own save as adding to it. Where it does more, a rule that
      // locks the branch or asks for a pull request holds it as it holds any move of saved work.
      const heldSave =
        grow !== null &&
        over.some(
          (r) =>
            !exempts(r, req.admin) &&
            (r.lock || (r.pr && !(req.past[c.ref] ?? []).includes(r.pattern))),
        );
      const own =
        updateRefusal(
          c,
          facts,
          holds,
          req.scopes,
          (oid) => RefsSql.wasTip(sql, oid),
          req.admin,
        ) ??
        // An administrator moves saved work as any branch, unless they're stopped (can.ts endedByAdmin).
        (req.admin && stopped === undefined && !heldSave ? null : grow);
      // A branch's required checks hold a direct push as they hold a merge, as on GitHub: the new
      // commit has passed each, or the pusher may go past the rule and is told so. A new branch
      // is held by the rules whose checks hold one (checksOnCreate), and a deletion by none. One probe per
      // required context (CiSql.checkStates), for each of the push's capped refs.
      const { unmet, holding } =
        c.new === ZERO_OID
          ? { unmet: [], holding: [] }
          : unmetUnder(
              sql,
              checking(normalizePattern(c.ref), stored),
              // An annotated tag's checks are its commit's.
              facts.tips.get(c.new)?.peeled ?? c.new,
              req.past[c.ref] ?? [],
              c.old === ZERO_OID,
            );
      const held =
        holding.length > 0
          ? {
              error: "protected: " + holding.join("; "),
              code: "branch_protected" as const,
            }
          : null;
      // githost's own policy first, then the hooks.
      const hook = hookRefused.get(c.ref);
      const refusal =
        own ?? held ?? (hook === undefined ? null : { error: hook });
      const pastChecks = unmet.length > 0;
      if (pastChecks) unmetAt.set(c.ref, unmet);
      if (refusal !== null) refused.push({ ref: c.ref, ...refusal });
      else
        going.push({
          name: c.ref,
          old: c.old,
          new: c.new,
          peeled: facts.tips.get(c.new)?.peeled ?? null,
          forced: facts.protect.get(c.ref)?.forced,
          ...(bypassed || pastChecks ? { reason: "bypass" as const } : {}),
          skipped: [
            ...skippedRules(c, facts, holds, bypassed, req.admin, ownSave),
            ...(pastChecks ? ["required_status_checks"] : []),
          ],
          changed: changed.get(c.ref) ?? null,
          workflows: facts.tips.get(c.new)?.workflows,
          title: facts.tips.get(c.new)?.subject,
        });
    }
    const { refs: refusals, lines: refusedLines } = toldOnce(refused);
    if (
      going.length + proposing.length + gone.length === 0 ||
      (req.atomic && refusals.length > 0)
    )
      return end("push refused", "atomic push failed", "ok", refusals, [
        ...hookLines,
        ...refusedLines,
      ]);

    const session = recordedSession(
      context.env.PUBLIC_ORIGIN,
      req.session,
      subject.login,
      claims !== undefined && "session" in claims ? claims.session : null,
    );
    // The ref log names a job's push github-actions[bot] (can()'s act); what follows (events, pulls'
    // provenance, overlap lines) is for an account, and a job is none.
    const actor: Repo.Actor | null =
      subject.accountId === null
        ? null
        : { accountId: subject.accountId, ownerId: subject.ownerId };
    const write: Refs.Write = {
      act: req.act,
      reason: "push",
      session,
      factsWithEvent: true,
      // Not when a ref was refused: it may be the one that would have been chosen, and the engine
      // looked for the hooks there.
      choosesDefault:
        req.choosesDefault && req.refused.length + refusals.length === 0,
      // Its check saw no unmarked hidden pack (checkedAgainst), and a hidden one isn't `closed`. A listed pack with a mark other than a move's (a made object's, a
      // refused push's) may itself name what only a hidden one holds, so what it relied on there
      // (a thin pack's base, a tip pointed at with no pack) leaves the hidden packs to be marked.
      ...(o.used.every((k) => closed.has(k)) ? { visibleOnly: true } : {}),
    };
    const results =
      going.length === 0
        ? []
        : RefsOps.apply(access, going, write, now, req.atomic);
    const applied = going.filter((_, i) => results[i]?.ok === true);
    // A stopped agent's save (can.ts checkStopped: only its own ended/ refs reach here) is audited by
    // itself, beside the ref log's row: who saved what where, and whose stop it was saved under.
    if (stopped !== undefined)
      for (const u of applied)
        console.log(
          JSON.stringify({
            event: "stopped-save",
            repoId: context.entity.repoId,
            ref: u.name,
            commit: u.new,
            accountId: subject.accountId,
            login: subject.login,
            stoppedBy: stopped.by,
            stoppedAt: stopped.at,
            session,
          }),
        );
    // The mods this push leaves, only with its default branch's update (main's applied(ref)).
    if (hooked !== null) {
      const registered = applied.find((u) => u.name === hooked.write?.ref);
      if (registered !== undefined) {
        PushHooksOps.registerIfApplied(
          sql,
          hooked,
          {
            act: write.act,
            ref: registered.name,
            old: registered.old,
            new: registered.new,
            pull: null,
          },
          now,
          tells,
        );
      }
    }
    // An atomic push whose update failed applies nothing, its proposals included.
    const proposed = proposeAll(
      access,
      req,
      proposing,
      facts,
      write,
      req.atomic && results.some((r) => !r.ok),
      now,
    );
    // What was made through the API and waited for a ref has one now (objects-ops.ts).
    if (applied.length > 0)
      ObjectsSql.forget(
        sql,
        applied.map((u) => u.new),
      );
    // Provenance: the pack's commits are this push's (pushed_by), each first one kept, in the
    // transaction that moved the refs naming them, with the ref that carried each (provenance-ops).
    // A refs/for push brings its commits in by the pull request's head, so a merge that lands them
    // later (a fast-forward, a rebase's originals) finds them already this pusher's. A push that
    // moved nothing and proposed nothing attributes nothing.
    if (applied.length > 0 || proposed.opened > 0)
      ProvenanceSql.recordCommits(
        sql,
        o.commits,
        write,
        RefsSql.lastLogSeq(sql),
        now,
        "push",
        ProvenanceOps.carriedRefs(
          [...applied, ...proposed.heads],
          context.entity.defaultBranch,
          o.carriedBy === null
            ? null
            : {
                commits: o.commits,
                commands: req.commands,
                carriedBy: o.carriedBy,
              },
        ),
      );
    // Each update goes through the one recorder, which feeds the payer's Tenant (the push feed) and
    // notify; RefsOps.apply set pushed_at and sent the repository's facts. What one push fans out
    // to is bounded (pushFanout): a push of many tags records none for its tags, and past the
    // first MAX_PUSH_WORKFLOWS refs the events start no workflow runs.
    const fanout = pushFanout(
      applied.map((u) => u.name),
      "refs/heads/" + context.entity.defaultBranch,
    );
    const act = ActsSql.put(sql, write.act);
    const loud = applied.filter((u) => !fanout.quiet.has(u.name));
    // The repository's facts go with the first event, on its row, rather than as a row of their own.
    if (loud.length === 0 && applied.length > 0)
      ReplicationOps.recordFacts(context, now);
    for (const [i, u] of loud.entries())
      RecordEvent.event(
        context,
        {
          type: "refs.pushed",
          actor,
          subject: { kind: "ref", id: u.name },
          payload: {
            ref: u.name,
            old: u.old,
            new: u.new,
            forced: u.forced ?? null,
            // Why it moved, as the ref log says it (the feed reads it): this ref's own, so a push
            // that went past a rule says so ("bypass"), not the whole write's "push".
            reason: u.reason ?? write.reason,
            session,
            // Provenance (the push webhook's): the pusher's kind and chain, and the pack's
            // trailer sessions (≤20, the engine's; `sessionsTruncated`: it had more).
            kind: Acts.kindOf(write.act),
            chain: [...write.act.chain],
            ...(o.sessions.length === 0 ? {} : { sessions: [...o.sessions] }),
            ...(o.sessionsTruncated ? { sessionsTruncated: true } : {}),
            ...(fanout.runless.has(u.name) ? { workflowsSkipped: true } : {}),
            ...(u.workflows === false ? { workflows: false } : {}),
            ...(keepsWorkflows(u) ? { workflowsKept: true } : {}),
          },
        },
        now,
        {
          act,
          facts: i === 0,
          // The default branch's are against its old tip alone (overlap.rs wants); any other's leave
          // out what the default branch has too.
          ...(u.name === HEADS + context.entity.defaultBranch &&
          u.old !== ZERO_OID &&
          u.changed?.truncated === false
            ? { changed: u.changed.paths }
            : {}),
        },
      );
    if (applied.some((u) => fanout.quiet.has(u.name) && RefsSql.keeps(u)))
      ReplicationOps.recordTagsReplaced(context, context.entity, now);
    // Pulls' provenance: the open pulls a pushed branch heads keep the push's session option and
    // its pack's trailer sessions, as the pusher's (a few pulls per branch, local rows).
    const urls = [...(session === null ? [] : [session]), ...o.sessions];
    if (actor !== null && urls.length > 0)
      for (const u of applied)
        if (u.name.startsWith(HEADS) && u.new !== ZERO_OID)
          ProvenanceSql.addPullSessions(
            sql,
            PullsSql.selectOpenPullsWithHead(
              sql,
              context.entity.repoId,
              u.name.slice(HEADS.length),
              // Every one: opening or reopening a pull refuses a branch's MAX_TRACKING + 1st open
              // pull (pulls-ops.ts), so a branch never heads more than this reads.
              PullsOps.MAX_TRACKING,
            ),
            urls,
            actor.accountId,
            now,
          );
    if ((applied.length > 0 || proposed.opened > 0) && o.stored) {
      // With the pack, not the refs: a push that only opens a pull request brings its files too.
      // One pack for every ref of the push, so it holds the refused ones' commits too.
      const opened = new Set(
        proposed.refs.flatMap((r) => ("ok" in r ? [r.ref] : [])),
      );
      const reached = new Set([
        ...applied.map((u) => u.new),
        ...proposing.filter((c) => opened.has(c.ref)).map((c) => c.new),
      ]);
      const stray = req.commands
        .map((c) => c.new)
        .filter((oid) => oid !== ZERO_OID && !reached.has(oid));
      // Refused before the engine had the push: which commits came for them, nobody recorded.
      if (req.refused.length > 0) stray.push(PacksSql.UNKNOWN_TIP);
      // Saved work in a public repository is no clone's (readable-ops.ts visibleQueries): its pack is
      // hidden, so the others stream on without it. Pushed with a branch, the one pack holds both, and
      // isn't streamed until a rewrite has split them.
      const saves =
        context.entity.visibility === "public"
          ? applied.filter((u) => isEnded(u.name)).length
          : 0;
      const hidden =
        saves > 0 && saves === applied.length && proposed.opened === 0;
      if (saves > 0 && !hidden) stray.push(PacksSql.SAVED_MARK);
      PacksSql.insert(
        sql,
        {
          key: receive.packKey,
          objects: o.objects,
          bytes: o.bytes,
          agent: subject.login ?? "anonymous",
          cut: o.cut,
          merged: null,
          stray,
          hidden,
        },
        // The packs listed when the receive opened: a pack listed since may
        // share objects with this one. Not `used`, the few the check relied on, which counted
        // every push to a repository of two packs or more as duplicated.
        {
          kind: "counted",
          duplicates: o.duplicates,
          against: receive.listed ?? o.used,
        },
        now,
      );
      JobsOps.noteInsert(sql, now);
      PacksActor.enqueueSettle(context, receive);
      // Its facts tell the payer what it stored; a push that only opened a pull request sends none.
      if (applied.length === 0 && PacksActor.countsPushed(receive))
        ReplicationOps.recordFacts(context, now);
    } else {
      if (o.stored)
        PacksSql.insertGarbage(sql, receive.packKey, "no ref applied", now);
      PacksActor.enqueueSettle(context, receive);
    }
    // The other open work on the files its branches and proposals change, for the pusher now
    // (overlaps, §5): one page of rows, local SQL, nothing written, ≤ 5 lines.
    const told = OverlapsOps.pushLines(
      context,
      [...applied, ...proposed.heads],
      actor,
      now,
    );
    const ignored =
      o.sessionsIgnored === 0
        ? []
        : [
            "provenance: sessions_ignored=" +
              String(o.sessionsIgnored) +
              " (Agent-Session trailers that aren't valid session URLs)",
          ];
    const twice = o.twice === null ? [] : [twiceLine(o.twice)];
    const took = applied.length + proposed.heads.length > 0;
    // The entity is as it was before this push's pack was listed.
    const large =
      took && o.stored
        ? sizeLines(context.entity.gitBytes, context.entity.gitBytes + o.bytes)
        : [];
    let lfs: string[] = [];
    if (o.lfs !== null && took) {
      countItems(o.lfs.named.length);
      lfs = lfsLines(
        o.lfs,
        LfsBorrow.noteOwn(sql, o.lfs.named),
        // A ref pointed at an object stored already isn't told the repository's name (objects-ops.ts).
        req.repoPath === null
          ? "<this repository>"
          : `${context.env.PUBLIC_ORIGIN.replace(/\/+$/, "")}/${req.repoPath}.git`,
      );
    }
    const links = [...keptLinks(sql, applied, now), ...proposed.links];
    // What a ref that moved went past of its branch's rule, said to whoever pushed it.
    const bypassed = bypassLines(applied, unmetAt);
    const closing = closingLines(context, applied);
    return {
      unpack: "ok",
      refs: [
        ...req.refused,
        ...refusals,
        ...results.map((r): RefReport =>
          r.ok ? { ref: r.name, ok: true } : { ref: r.name, error: r.reason },
        ),
        ...gone.map((ref): RefReport => ({ ref, ok: true })),
        ...proposed.refs,
      ],
      ...(hookLines.length +
        bypassed.length +
        closing.length +
        told.lines.length +
        fanout.lines.length +
        ignored.length +
        lfs.length +
        twice.length +
        large.length +
        refusedLines.length +
        gone.length ===
      0
        ? {}
        : {
            messages: [
              // What didn't come, and why, before anything about what did.
              ...refusedLines,
              // A rule that can't be checked may be for this.
              ...twice,
              ...large,
              ...gone.map(() => "warning: deleting a non-existent ref"),
              ...bypassed,
              ...closing,
              ...hookLines,
              ...fanout.lines,
              ...ignored,
              ...lfs,
              ...told.lines,
            ],
          }),
      ...(told.link === null ? {} : { link: told.link }),
      ...(links.length === 0 ? {} : { links }),
    };
  }
}

/**
 * The files the push names in Git LFS, less those `here`: git-lfs sends one's contents, never git. And how to bring
 * them to `url`: a clone made to move a repository here has only pointers until it fetches the files.
 */
function lfsLines(lfs: LfsTold, here: LfsSql.Named, url: string): string[] {
  const files = lfs.files - here.length;
  if (files <= 0) return [];
  const one = files === 1;
  return [
    (one ? "1 file is" : String(files) + " files are") +
      " kept in Git LFS, and " +
      (one ? "its contents" : "their contents") +
      " didn't come (" +
      formatBytes(
        Math.max(
          0,
          here.reduce((left, [, size]) => left - size, lfs.bytes),
        ),
      ) +
      ").",
    `To send ${one ? "it" : "them"}, run git lfs fetch --all, then git lfs push --all ${url}`,
  ];
}

/**
 * Folders that list one name twice, as only a damaged history or an unusual tool makes them: git's own commands
 * disagree about which entry is meant, and a rule here can't be checked against one.
 */
function twiceLine(t: ListedTwice): string {
  const one = `folder ${t.folder.slice(0, 10)} lists ${t.name} twice`;
  return `warning: ${t.folders === 1 ? one : `${String(t.folders)} folders list a name twice (${one})`}. git show gives one of the two and a clone the other. git fsck finds every such folder.`;
}

/** Pull requests of one deleted branch named to whoever deleted it. */
const CLOSING_NAMED = 5;
/** Deleted branches of one push whose pull requests are named. */
const CLOSING_BRANCHES = 5;

/** What deleting branches closes, said to whoever pushed it: they may not have known of the pull requests. */
function closingLines(
  context: Repo.Context,
  applied: readonly Refs.Command[],
): string[] {
  return applied
    .filter((u) => u.new === ZERO_OID && u.name.startsWith(HEADS))
    .slice(0, CLOSING_BRANCHES)
    .flatMap((u) => {
      const branch = u.name.slice(HEADS.length);
      const open = PullsSql.selectOpenPullsWithHead(
        context.sql,
        context.entity.repoId,
        branch,
        CLOSING_NAMED + 1,
      );
      if (open.length === 0) return [];
      const named = open.slice(0, CLOSING_NAMED).map((n) => "#" + String(n));
      return [
        "closing " +
          named.join(", ") +
          (open.length > CLOSING_NAMED ? " and more" : "") +
          ", which came from " +
          branch +
          ". To reopen, push the branch again first.",
      ];
    });
}

/** Whether the update is known to leave every workflow file as it was: all its paths are listed, and none is one. */
const keepsWorkflows = (u: Refs.Command): boolean =>
  u.changed !== undefined &&
  u.changed !== null &&
  !u.changed.truncated &&
  !u.changed.paths.some((p) => p.startsWith(".github/workflows/"));

/**
 * What a push that took commits back (a forced update or a deletion) tells the pusher, who may have
 * done it to remove a secret: until when githost keeps them, that anyone who reads the repository can
 * still get them meanwhile, where they're listed, and, if they held a secret, to change it first
 * and then remove them for good. Two lines however many refs, and none for a tip that
 * a branch, a tag or a merged pull request still shows: nothing is taken back there.
 */
function keptLinks(
  sql: SqlStorage,
  applied: readonly Refs.Command[],
  now: number,
): { text: string; path: string; root?: true }[] {
  const kept = applied.filter(RefsSql.keeps);
  if (kept.length === 0) return [];
  const tips = JSON.stringify([...new Set(kept.map((c) => c.old))]);
  const shown = new Set([
    ...RefsSql.selectRefsAt(sql, tips)
      .filter((r) => /^refs\/(heads|tags)\//.test(r.name))
      .map((r) => r.oid),
    ...PullsSql.selectMergedHeads(sql, tips),
  ]);
  const [first, ...more] = kept.filter((c) => !shown.has(c.old));
  if (first === undefined) return [];
  const until = new Date(now + RESTORE_WINDOW_MS).toLocaleDateString("en-US", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
  return [
    {
      text:
        "githost keeps the replaced commits until " +
        until +
        ", and anyone who can read this repository can still get them",
      path:
        "/activity" +
        (more.length === 0 ? "?ref=" + encodeURIComponent(first.name) : ""),
    },
    {
      text: "If they held a secret, change it first, then have an administrator remove them for good",
      path: "/docs/api/archived-refs#removing-one-for-good",
      root: true,
    },
  ];
}

/**
 * What a push's refs/for refs did: each ref's report, a link per pull, and how many took. `heads`:
 * each pull's own ref (refs/pull/<n>/head) at the pushed commit, with the paths the engine found
 * for its refs/for ref, so the push's overlap lines (OverlapsOps.pushLines) tell of the proposal too.
 */
interface ProposedAll {
  readonly refs: readonly RefReport[];
  readonly links: { text: string; path: string }[];
  readonly heads: readonly Refs.Command[];
  readonly opened: number;
}

/**
 * The push's refs/for refs, each opening or updating its pull request (git-propose.ts) in its own
 * savepoint inside the push's transaction, so one refused (a base that isn't a branch, nothing to
 * merge, a title too long) refuses only its ref. `refuseAll`: an atomic push that applied nothing.
 * A signed-out push never gets here (start's can()).
 */
function proposeAll(
  access: Repo.ContextAccess,
  req: ReceiveCommit,
  proposing: readonly Command[],
  facts: PushFacts,
  write: Refs.Write,
  refuseAll: boolean,
  now: number,
): ProposedAll {
  const acting = pusherOf(access, write);
  if (proposing.length === 0)
    return { refs: [], links: [], heads: [], opened: 0 };
  if (refuseAll || acting === null)
    return {
      refs: proposing.map((c) => ({ ref: c.ref, error: "atomic push failed" })),
      links: [],
      heads: [],
      opened: 0,
    };
  const refs: RefReport[] = [];
  const links: { text: string; path: string }[] = [];
  const heads: Refs.Command[] = [];
  for (const c of proposing) {
    const target = Pulls.proposalTarget(c.ref);
    if (target === null) {
      refs.push({ ref: c.ref, error: BAD_PROPOSAL });
      continue;
    }
    const base = target.base;
    try {
      const { sql } = access.context;
      const done = access.context.storage.transactionSync(() =>
        GitPropose.propose(
          access,
          acting,
          {
            base,
            topic: target.topic ?? req.propose.topic ?? "",
            head: c.new,
            title:
              req.propose.title ??
              facts.tips.get(c.new)?.subject ??
              "Pull request for " + base,
            description: req.propose.description,
            pastPaths:
              pathRefusal(req.scopes, facts.outside.get(c.ref), (oid) =>
                RefsSql.wasTip(sql, oid),
              ) !== null,
          },
          now,
        ),
      );
      refs.push({ ref: c.ref, ok: true });
      links.push({
        text:
          (done.created ? "Opened" : "Updated") +
          " pull request #" +
          String(done.number) +
          " (" +
          c.ref +
          ")",
        path: "/pull/" + String(done.number),
      });
      heads.push({
        name: "refs/pull/" + String(done.number) + "/head",
        old: ZERO_OID,
        new: c.new,
        changed: facts.changed.get(c.ref) ?? null,
      });
    } catch (error) {
      if (!(error instanceof HttpError) || error.status >= 500) throw error;
      refs.push({
        ref: c.ref,
        error: "pull request failed: " + error.message,
      });
    }
  }
  return { refs, links, heads, opened: links.length };
}

/** The receive a commit is for (RepoService sets it): lets the commit present its start's claim. */
const RECEIVE_HEADER = "x-githost-receive";

/** As GitHub: a push of more tags than this records no events for its tags. */
const MAX_PUSH_TAG_EVENTS = 3;

/**
 * Refs of one push whose events start workflow runs, at most, the default branch always among
 * them: the rest get their events, marked `workflowsSkipped`, so one push never queues hundreds.
 */
const MAX_PUSH_WORKFLOWS = 20;

/**
 * What one push's events leave out: `quiet`, refs that get none (every tag when the push carries
 * more than MAX_PUSH_TAG_EVENTS); `runless`, refs whose events start no runs (past the first
 * MAX_PUSH_WORKFLOWS); and the pusher's lines saying so. Each ref still moves and is in the log.
 * Pure.
 */
function pushFanout(
  refs: readonly string[],
  head: string,
): { quiet: Set<string>; runless: Set<string>; lines: string[] } {
  const tags = refs.filter((r) => r.startsWith("refs/tags/"));
  const quiet = new Set(tags.length > MAX_PUSH_TAG_EVENTS ? tags : []);
  const runless = new Set<string>();
  let left = MAX_PUSH_WORKFLOWS;
  for (const r of refs) {
    if (r === head || quiet.has(r)) continue;
    if (left > 0) left -= 1;
    else runless.add(r);
  }
  const n = (k: number, one: string, many: string) =>
    `${String(k)} ${k === 1 ? one : many}`;
  return {
    quiet,
    runless,
    lines: [
      ...(quiet.size > 0
        ? [
            `githost: ${n(quiet.size, "tag", "tags")} in this push got no events (no webhooks, workflows or feed entries): a push of more than ${String(MAX_PUSH_TAG_EVENTS)} tags creates none for its tags`,
          ]
        : []),
      ...(runless.size > 0
        ? [
            `githost: ${n(runless.size, "ref", "refs")} in this push got events but start no workflow runs: githost starts runs for at most ${String(MAX_PUSH_WORKFLOWS)} refs a push`,
          ]
        : []),
    ],
  };
}

export {
  openReceive,
  PUSH_AGAIN,
  pushFanout,
  applyReceive,
  commitReceive,
  leakedSent,
  tokensRule,
  MAX_PUSH_BYTES,
  MAX_REF_UPDATES,
  pushReservation,
  pushWindowMs,
  RECEIVE_HEADER,
  refCheck,
  REVIEWS_NOT_YET,
  roleOnce,
  stageReceive,
  startReceive,
  TOO_MANY_UPDATES,
  tookTooLong,
  UNDECLARED_PUSH_BYTES,
};
