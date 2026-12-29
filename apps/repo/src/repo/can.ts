// can(): the one authorization of every Repo route. Where its facts come from:
// - the role, capped by an agent's chain, and the collaborator grants' ref and path limits come from
//   the payer's Tenant (`GET /reach/role`, one subrequest), never from a policy loaded here;
// - whether an agent may act at all comes from the Tenant too (its home's row, never the seal), a token's
//   limits from the seal;
// - protection comes from this repository's own table.
// Refusal follows GitHub's split: a caller who can't read the repository gets not-found, exactly as
// for a missing one; one who can read but lacks the action gets forbidden, naming what it needs.
// A credential never sees less than a visitor with none: where a token or a job's token
// doesn't reach a public repository (or lacks the permission), or an agent has no role there, a read is decided again as the
// anonymous visitor's, and a write is forbidden.
import { fileOf } from "@githost/hooks/types";
import {
  keepIdOf,
  stoppedRefusal,
  type Claims,
  type Mod as ClaimsMod,
  type Principal as ClaimsPrincipal,
  type Stopped as ClaimsStopped,
  type Token as ClaimsToken,
  viaAppOf,
  viaOf,
} from "@githost/lib/claims";
import {
  isAgentId,
  JOB_ID,
  JOB_LOGIN,
  MODS_ID,
  MODS_LOGIN,
} from "@githost/directory/read";
import {
  HttpError,
  acceptedPermissions,
  type RefusalCode,
} from "@githost/lib/http-error";
import * as ForksSql from "../forks/forks-sql.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import { ENDED, isEnded } from "../refs/refs.ts";
import * as Acts from "../acts/acts.ts";
import * as ActsSql from "../acts/acts-sql.ts";
import * as CiRunsSql from "../ci/ci-runs-sql.ts";
import type * as Issues from "../issues/issues.ts";
import * as GithubImportSql from "../github-import/github-import-sql.ts";
import * as ProtectionSql from "../protection/protection-sql.ts";
import * as PushHooksStop from "../pushhooks/pushhooks-stop.ts";
import * as PushHooksCallsSql from "../pushhooks/pushhooks-calls-sql.ts";
import * as PushHooksSql from "../pushhooks/pushhooks-sql.ts";
import type * as Protection from "../protection/protection.ts";
import {
  summary as protectionSummary,
  type Summary as ProtectionSummary,
} from "../protection/protection.ts";
import { ROLE_HELD_MS } from "../tenant/reach/reach-askers.ts";
import { AGENT_ENDED, noStanding } from "../tenant/reach/agent-standing.ts";
import type * as Reach from "../tenant/reach/reach.ts";
import {
  ACTIONS,
  type Action,
  type ActionRule,
  rank,
  type Role,
} from "./actions.ts";
import {
  JOB_SCOPE,
  MODS_SCOPE,
  heldScope,
  pathGate,
  type HeldBy,
  type PathGate,
  type PathScope,
} from "./path-gate.ts";
import {
  covering,
  holdingSaves,
  matchesAny,
  normalizePattern,
  rulesNamed,
} from "./patterns.ts";
import * as RepoSql from "./repo-sql.ts";
import type * as Repo from "./repo.ts";

/** What an action is checked against beyond the repository: the ref it writes, and how. */
interface CanParams {
  readonly ref?: string | undefined;
  /** The write deletes the ref (allow_deletions). */
  readonly delete?: boolean | undefined;
  /** The ref doesn't exist yet (a push's old id is zero): what `refs/heads/ended/*` takes, and block_creations refuses. */
  readonly create?: boolean | undefined;
  /**
   * A git push of an ended/ branch that's there already: whoever could make it may add to it, since work
   * too big for one push is saved in several (githost#904). Set only by git's own push (git-receive.ts
   * refCheck), whose commit then holds it to what saving needs (growRefusal): no other write says it, so
   * none moves one.
   */
  readonly grows?: boolean | undefined;
  /** A deleted repository's own routes (restore, purge): its `deleted` state passes the gate. */
  readonly deleted?: boolean | undefined;
  /** An agent deleting or describing a repository it made, while its owner's Tenant says it's its own: write is enough. */
  readonly itsOwn?: boolean | undefined;
  /** What's asked, in words, where a refusal can say it more nearly than the action does. */
  readonly does?: string | undefined;
  /** The write replaces the ref's tip with one that doesn't contain it (allow_force_pushes). */
  readonly force?: boolean | undefined;
  /**
   * A read for one who may merge into `ref` (the merge box): its `past` is the ref's rules they'd go past
   * as a merger, as pulls:merge answers it, without refusing a locked branch.
   */
  readonly merger?: boolean | undefined;
  /**
   * The repository's branch rules, read once by a caller that checks many refs (a push's start, up to
   * MAX_REF_UPDATES of them): else each check reads them, at most MAX_RULES rows. Its commit reads them
   * again, so a rule changed meanwhile still holds.
   */
  readonly rules?: readonly ProtectionSummary[] | undefined;
  /**
   * A push announced or begun, whose every ref is asked here next: the one write without a ref a
   * stopped agent is let through, to save its work. Any other is refused it.
   */
  readonly namesRefs?: boolean | undefined;
  /**
   * contents:write to a fork's branch: a caller with no write here may still have it through a pull
   * request whose author lets the parent's maintainers push there (throughPull, ≤3 more calls). Set only
   * by a route that writes that one branch. With `namesRefs` and no ref, a yes only says to ask again
   * with the ref.
   */
  readonly maintainers?: boolean | undefined;
  /** The write is the code's own arrival from GitHub, which every other waits for. */
  readonly arrives?: true | undefined;
}

type CanSubjectKind =
  | "user"
  | "agent"
  | "connector"
  | "service"
  | "job"
  | "mods"
  | "anonymous";

/** Who the caller is: an account (with its owner for an agent), a job, the repository's mods, or no one. */
interface CanSubject {
  readonly accountId: Repo.AccountId | null;
  readonly ownerId: Repo.AccountId | null;
  readonly login: string | null;
  readonly kind: CanSubjectKind;
  readonly chain: readonly Repo.AccountId[];
  /** The app a person's connection acts through, by the name they approved; null for anyone else. */
  readonly app: string | null;
  /**
   * The program a person acts through, their personal token's name (lib's viaOf, githost#112): what
   * they do is shown as "mona via agent-programs". Null for anyone else. It grants nothing.
   */
  readonly via: string | null;
  /** The app id that program is shown with (lib's viaAppOf); null with `via`. */
  readonly viaApp: number | null;
}

/**
 * The repository whose roles and grants decide here: a wiki's parent (wiki/wiki.ts), so whoever
 * reads or writes the repository reads or writes its wiki, and a grant or token naming it covers
 * its wiki; any other repository's own. Its Tenant ranks that row, and tells this object, the asker,
 * when a role changes. A CI job's token stays its own repository's: no workflow runs in a wiki.
 */
const grantedId = (repo: Repo.Val): number => repo.wikiOf ?? repo.repoId;

/** What can() answers on success. */
interface CanAnswer {
  readonly role: Role;
  /**
   * The caller holds a role here: the owner (or its agent), a grant, a team, an org's membership, or
   * a CI job of this repository. False for someone who reads only because the repository is public
   * or internal, and for an answer that isn't the caller's own (allows()).
   */
  readonly inside: boolean;
  readonly subject: CanSubject;
  /** The pattern of a rule this write goes past, the most specific of them, if any. */
  readonly bypass: string | null;
  /**
   * What of `ref`'s rules a write to it is let past, by GitHub's rule names
   * (`pull_request`, `non_fast_forward`, `creation`, `update` for a lock, `deletion`): written to the audit log with the move. [] for none, or
   * without a ref.
   */
  readonly skipped: readonly string[];
  /**
   * The patterns of those of `ref`'s rules the caller may go past (listed, in a listed team, or an admin one
   * doesn't enforce): their required checks don't hold this write, and any other rule's do. [] without a
   * ref, or for a read.
   */
  readonly past: readonly string[];
  /** The caller's path limits, for the write's changed paths. */
  readonly paths: PathGate;
  /**
   * Set where the caller has no write here and CanParams.maintainers let them: the pull request that did,
   * or "ask" when no ref was named, so each must be asked about.
   */
  readonly through: Acts.Through | "ask" | null;
  /** An organization owns this repository, as far as the Tenant was asked. */
  readonly byOrg: boolean;
  /**
   * can()'s check of `ref`, by the facts already read: the refusal thrown, or the pattern bypassed.
   * For a route that learns its ref after can() (asked without one), or asks about several.
   */
  readonly on: (ref: string, how?: Pick<CanParams, "create">) => string | null;
  /**
   * The caller could push here: the write role, and contents:write on its token or job token (each it has).
   */
  readonly pushes: boolean;
  /** Who they are here, and what their credential lets them do: what a write they make records. */
  readonly act: Acts.Def;
  /**
   * The principal's teams in the organization that owns the repository, as the Tenant answered
   * (RoleAnswer.teams): what an approval keeps, for code owners. Empty when it wasn't asked.
   */
  readonly teams: readonly number[];
  /**
   * Which of issues and pull requests the caller's token doesn't read here: an answer about
   * one that tells of the other leaves it out (IssuesOps.withhold). None on a public repository,
   * which a visitor reads whole.
   */
  readonly withheld: readonly ("issues" | "pulls")[];
  /**
   * The same whatever the repository's visibility: for what a public one shows only to some, such as what
   * agents say (said/), where a token without the permission stands as a visitor does.
   */
  readonly lacks: readonly ("issues" | "pulls")[];
  /**
   * The ref pattern lists that hold the caller to some branches (its token's, its
   * grants here): a ref must match every list; [] is any branch.
   */
  readonly refs: readonly (readonly string[])[];
  /**
   * Set when the caller's credential doesn't give this read and it was answered as the anonymous
   * visitor's (the repository is public): `subject` is no one, and nothing is done as the caller.
   */
  readonly visitor?: true;
  /** Set when whoever owns the repository has blocked the caller, or someone it acts for: it only reads. */
  readonly blocked?: true;
}

type CanPerms = Readonly<Record<string, "read" | "write" | "none">>;

/** A hook of this repository's, acting as its mods bot. */
interface CanMods {
  /** What the mod declares it may do. */
  readonly perms: CanPerms;
  /** The act that landed it: who answers for the hook. */
  readonly landing: Acts.Val;
  readonly hook: string;
  /** The act that set it off; null: a schedule did. */
  readonly cause: Acts.Id | null;
}

/** The facts can() decides from, gathered before any rule runs. */
interface CanFacts {
  readonly subject: CanSubject;
  readonly role: Role | null;
  readonly token: ClaimsToken | null;
  /** The version of what its Account last said of an agent, in its seal; null for a person. */
  readonly grantVersion: number | null;
  /** The Tenant's answer, when it was asked. */
  readonly reach: Reach.RoleAnswer | null;
  /** That version at the agent's home (the Tenant's answer, or its home's): null for a person. */
  readonly latest: number | null;
  /** The agent has been revoked or retired, as its home says; false for a person. */
  readonly ended: boolean;
  /** What the act queued work goes by was let do, beside what its account may do now; else null. */
  readonly arranged: Acts.Def | null;
  /** A CI job's permissions. */
  readonly jobPerms: CanPerms | null;
  /** The hook acting as the repository's mods bot; null: none is. */
  readonly mods: CanMods | null;
  /** The caller's stop, if it was stopped: it saves its work to ended/, and reads nothing. */
  readonly stopped: ClaimsStopped | null;
  /**
   * The caller holds a seal of its own, whose version can be out of date. Queued work
   * (canStill) has none.
   */
  readonly sealed: boolean;
  /**
   * The codespace a keep's seal is for, and its repository (claims' credential "keep"), or null: what keeps a
   * person's codespace's work once their access to its repository ended, and does nothing else (keepRole).
   */
  readonly keep: { readonly repo: number | null } | null;
}

type CanFactsBase = Omit<CanFacts, "role" | "reach" | "latest" | "ended">;

/** What the facts say where no Tenant was asked. */
const UNASKED = { reach: null, latest: null, ended: false } as const;

/** What the Tenant's answer says of the caller, beside its role. */
const saidIn = (
  base: CanFactsBase,
  reach: Reach.RoleAnswer,
): Pick<CanFacts, "reach" | "latest" | "ended" | "stopped"> => ({
  reach,
  latest: reach.version,
  ended: reach.ended,
  stopped: base.stopped ?? reach.stopped,
});

/** A locked branch's refusal, which an admin lifts: what queued work waits out (merge-actor.ts). */
const BRANCH_LOCKED = "protected: the branch is locked";

function refuse(
  status: 401 | 403 | 404,
  type: Repo.ErrorType,
  message: string,
  hint?: string,
  code?: RefusalCode,
  accepted?: string,
): never {
  throw new HttpError({
    status,
    type,
    code,
    accepted,
    message: hint === undefined ? message : `${message} (${hint})`,
  });
}

/** GitHub's words for a write to an archived repository, over REST and git alike. */
const ARCHIVED_MESSAGE = "Repository was archived so is read-only.";

/** What an archived repository refuses: every write to its work. Its settings aren't among them. */
const READ_ONLY_WHEN_ARCHIVED: ReadonlySet<Action> = new Set<Action>([
  "contents:write",
  "issues:write",
  "issues:triage",
  "pulls:write",
  "pulls:comment",
  "pulls:label",
  "pulls:triage",
  "labels:triage",
  "pulls:judge",
  "pulls:review",
  "pulls:merge",
  "checks:write",
  "actions:write",
]);

/** `outside`: why, to a caller who holds a role here and whose credential leaves the repository out. */
const notFound = (outside?: CanLacks): never =>
  refuse(404, "not-found", "Not Found", outside?.message, outside?.code);

const NO_ONE: CanSubject = {
  accountId: null,
  ownerId: null,
  login: null,
  kind: "anonymous",
  chain: [],
  app: null,
  via: null,
  viaApp: null,
};

/**
 * The claims can() decides on: a front's service claim acting on a seal is that seal's own claims
 * (a principal's, a job's), so its token, version and job permissions apply as if presented
 * bare. Every other claim is itself.
 */
function decidingClaims(c: Claims | undefined): Claims | undefined {
  return c?.kind === "service" && c.acting.kind === "on" ? c.acting.claims : c;
}

function subjectOf(access: Pick<Repo.ContextAccess, "claims">): CanSubject {
  const c = decidingClaims(access.claims);
  if (c === undefined) return NO_ONE;
  switch (c.kind) {
    case "user":
    case "agent":
      return {
        accountId: c.id,
        ownerId: c.owner,
        login: c.login,
        kind: c.kind,
        chain: c.chain,
        app: c.credential.kind === "connector" ? c.credential.app : null,
        via: viaOf(c) ?? null,
        viaApp: viaAppOf(c) ?? null,
      };
    case "service":
      // Acting for an id, or for a signed-out caller (a service claim on a seal was unwrapped).
      return c.acting.kind === "for"
        ? { ...NO_ONE, accountId: c.acting.id, kind: "service" }
        : { ...NO_ONE, kind: "service" };
    case "job":
      return { ...NO_ONE, kind: "job" };
    case "mod":
      return { ...NO_ONE, login: MODS_LOGIN, kind: "mods" };
    case "runner":
    case "report":
    case "packs":
      return NO_ONE;
  }
}

/**
 * The facts: the role (a job's repository, the visibility, the owner, then the Tenant), whether an
 * agent may act (its home's), and the seal's token. A person who owns the repository is answered with no Tenant call. Anyone
 * else with an account asks the Tenant: an agent always, even its owner's, so its version is
 * compared on every route.
 */
async function factsOf(
  access: Repo.ContextAccess,
  subject: CanSubject,
  rule: ActionRule,
  exact: boolean,
  read: boolean,
  arranged: Acts.Def | null,
  mods: CanMods | null,
): Promise<CanFacts> {
  const repo = access.context.entity;
  const c = decidingClaims(access.claims);
  const principal =
    c !== undefined && (c.kind === "user" || c.kind === "agent")
      ? c
      : undefined;
  const base: CanFactsBase = {
    subject,
    token: principal?.token ?? null,
    grantVersion: principal?.grantVersion ?? null,
    jobPerms: c?.kind === "job" ? c.perms : null,
    arranged,
    mods,
    // A seal carries its own stop. Without one (canStill), the agent's home answers it below: acting
    // for an agent follows the home's state, as the agent itself would.
    stopped: principal?.stopped ?? null,
    sealed: principal !== undefined,
    keep:
      principal?.credential.kind === "keep"
        ? { repo: principal.credential.repo }
        : null,
  };
  // The repository's mods hold write here, within what each declares (lacking).
  if (mods !== null) return { ...base, ...UNASKED, role: "write" };
  // A job's token holds write here while its job runs (its run's current attempt, not completed),
  // and nothing once it ends or a re-run replaces it (mint.ts promises this check). One an agent set
  // going writes only while the agent may (requireSetGoing, 1).
  if (c?.kind === "job") {
    const live =
      c.repoId === repo.repoId
        ? CiRunsSql.jobLive(access.context.sql, c.run, c.job, c.attempt)
        : undefined;
    if (live !== undefined && !read) await requireSetGoing(access, live);
    return {
      ...base,
      ...UNASKED,
      role: live === undefined ? null : "write",
    };
  }
  const floor: Role | null =
    repo.visibility === "public" ||
    (repo.visibility === "internal" && subject.accountId !== null)
      ? "read"
      : null;
  if (subject.accountId === null) return { ...base, ...UNASKED, role: floor };
  // Whether an agent may act is at its owner's: with no owner it can't be read, so it's refused.
  if (isAgentId(subject.accountId) && subject.ownerId === null)
    return noStanding();
  if (subject.kind === "user" && subject.accountId === repo.ownerId)
    return { ...base, ...UNASKED, role: "admin" };
  // A deleted repository's name is hidden, so its people are few. Whoever deleted it reaches it while
  // they could still delete it: the role they'd hold were it live, asked of its Tenant, which keeps its
  // grants (one call), and nothing less than admin. Their token's limits hold as anywhere.
  if (
    repo.state === "deleted" &&
    subject.accountId === RepoSql.selectDeletion(access.context.sql)?.byId
  ) {
    const reach = await askReach(access, subject.accountId, subject);
    if (reach.role === "admin")
      return {
        ...base,
        role: reach.role,
        ...saidIn(base, reach),
      };
    return { ...base, ...UNASKED, role: null };
  }
  // Its owner's people reach it too, as admin, to restore it or delete it for good: the account that
  // pays for it (a person whose agent owns it), or an owner of the organization that does (one call).
  // Nobody else, an administrator who didn't delete it included.
  if (repo.state === "deleted") {
    const owner =
      subject.kind === "user" &&
      (subject.accountId === repo.tenantId ||
        (await access.context.ports.tenant.owns(
          repo.tenantId,
          subject.accountId,
        )));
    return {
      ...base,
      ...UNASKED,
      role: owner ? "admin" : null,
    };
  }
  // Only allowed, not the role (allows()): the floor already gives what the action needs, and the
  // action checks no ref, so the owner's Tenant can't change the yes (a role here is the higher of
  // its answer and the floor, and its refs, paths and teams only narrow ref writes): it isn't
  // asked. Without this every signed-in read of a public repository, from every tenant, went
  // through the owner's one Tenant object (docs/contributing/requests.md, Counting calls).
  // An agent may read a public repository so, once its own home says it may act: the load follows the
  // caller. For anything more it needs a role (outsideOf), so its owner's Tenant is asked below.
  // Reads only: a write with a read minimum (an issue, a comment, a reaction on a public repository) asks the
  // owner's Tenant like any other write, so a block there holds (githost#363). Writes are far rarer than reads.
  const owned = subject.ownerId !== null && subject.ownerId === repo.ownerId;
  if (
    !exact &&
    read &&
    !owned &&
    rule.ref === undefined &&
    rank(floor) >= rank(rule.min)
  ) {
    if (subject.kind !== "agent" && subject.ownerId === null)
      return { ...base, ...UNASKED, role: floor };
    if (
      subject.ownerId !== null &&
      subject.ownerId !== repo.tenantId &&
      repo.visibility === "public"
    ) {
      const home = await readStanding(
        access,
        subject.ownerId,
        subject.accountId,
      );
      return {
        ...base,
        role: floor,
        reach: null,
        latest: home.version,
        ended: home.ended,
        stopped: base.stopped ?? home.stopped,
      };
    }
  }
  const reach = await reachOf(
    access,
    subject.accountId,
    subject,
    read ? base.grantVersion : undefined,
    floor !== null,
  );
  // An owner's agent holds no role from ownership: the Tenant's answer, what it was
  // granted, or the visibility's floor.
  const role: Role | null = rank(reach.role) > rank(floor) ? reach.role : floor;
  return {
    ...base,
    role,
    ...saidIn(base, reach),
  };
}

/**
 * A job writes for whoever set its run going. An agent's does only while the agent itself may act
 * (cutOffAgent): 403 `agent-stopped` otherwise. The run goes on and reads as before.
 */
async function requireSetGoing(
  access: Repo.ContextAccess,
  live: CiRunsSql.LiveJob,
): Promise<void> {
  const why = await cutOffAgent(access, live);
  if (why === undefined) return;
  throw new HttpError({
    status: 403,
    type: "agent-stopped",
    message:
      why +
      ". The run can read, and change nothing on githost: to let it write, someone who may write here re-runs it",
  });
}

/**
 * Why a job no longer works for the agent that set its run going, a sentence for a person with no
 * full stop; undefined while it does. It doesn't once the agent is stopped or revoked, and still not
 * when it has begun again since it set the run going, because starting an agent again doesn't bring
 * back what it had going. Retiring an agent says its work is finished, so what it set going before
 * then finishes too, such as the release its last merge started; nothing it does while it saves its
 * work sets going a run that writes. A schedule on the default branch is finished work too, and the
 * repository's: its runs go on after the agent retires, with what they had before, the repository's own
 * token and secrets and nothing of the agent's. That's `schedule` alone, and the runs its own start. One suspended or revoked
 * before it retired, or revoked since, has no `retiredAt`, so its schedules stop. A person's run isn't
 * asked about; an agent's home is (1), and this throws when it can't say.
 */
async function cutOffAgent(
  access: Repo.ContextAccess,
  live: CiRunsSql.LiveJob,
): Promise<string | undefined> {
  const { accountId, ownerId } = live.triggeringActor;
  if (!isAgentId(accountId)) return undefined;
  if (ownerId === null) return noStanding();
  const held = await readStanding(access, ownerId, accountId);
  const { resumedAt, retiredAt, stopped } = held;
  const now =
    retiredAt === null
      ? cutOff(held)
      : !live.scheduled && live.setGoingAt >= retiredAt;
  if (!now && !isBefore(live.setGoingAt, resumedAt)) return undefined;
  if (stopped !== null)
    return stopped.by + " stopped the agent that started this run";
  return now
    ? "The agent that started this run was revoked or retired"
    : "The agent that started this run was stopped after it began";
}

/**
 * Why nothing runs on a schedule agent `actor` set up, a clause for a person with no full stop; undefined
 * while it does: it's stopped now, or was revoked. As a scheduled workflow's jobs, which cutOffAgent
 * asks about. Retiring it doesn't count here: its work is finished, and what it left goes on. A
 * person's isn't asked about; an agent's home is (1), and this throws when it can't say.
 */
async function scheduleCutOff(
  access: Repo.ContextAccess,
  actor: Repo.Actor,
): Promise<string | undefined> {
  const { accountId, ownerId } = actor;
  if (!isAgentId(accountId)) return undefined;
  if (ownerId === null) return noStanding();
  const held = await readStanding(access, ownerId, accountId);
  if (held.stopped !== null) return `was stopped by ${held.stopped.by}`;
  return held.retiredAt === null && cutOff(held) ? "was revoked" : undefined;
}

/** Whether what an agent did at `at` came before it last began again: a stop between them ended it. */
const isBefore = (at: number, resumedAt: number | null): boolean =>
  resumedAt !== null && at <= resumedAt;

/** How long a page may go on an agent's home's answer about its stop; what acts for it always asks. */
const STANDING_HELD_MS = ROLE_HELD_MS;
interface HeldStanding {
  readonly at: number;
  readonly answer: Reach.StandingAnswer;
}
/** Each Repo DO's answers about agents' stops, by its state: for pages alone. */
const standingBy = new WeakMap<object, Map<Repo.AccountId, HeldStanding>>();

/**
 * Whose stop ended what `actor` arranged here at `at` (an auto-merge, a place in a merge queue), or
 * undefined while it may go on: the agent is stopped, revoked or retired now, or has begun again
 * since, which doesn't bring back what it had arranged. A person's is never ended so. An agent's home
 * says (1), and this throws when it can't. `page`: for a page, which may go on an answer it had in the
 * last minute.
 */
async function arrangementEnded(
  access: Repo.ContextAccess,
  actor: Repo.Actor,
  at: number,
  page = false,
): Promise<Issues.StoppedAgent | undefined> {
  const { accountId, ownerId } = actor;
  if (!isAgentId(accountId)) return undefined;
  if (ownerId === null) return noStanding();
  const { state } = access.context;
  const held = standingBy.get(state) ?? new Map<Repo.AccountId, HeldStanding>();
  standingBy.set(state, held);
  const now = Date.now();
  const kept = page ? held.get(accountId) : undefined;
  // One heard before `at` says nothing of it: the agent may have begun again in between.
  const answer =
    kept !== undefined && at < kept.at && now - kept.at < STANDING_HELD_MS
      ? kept.answer
      : await readStanding(access, ownerId, accountId);
  if (held.size >= REACH_HELD) held.clear();
  if (kept?.answer !== answer) held.set(accountId, { at: now, answer });
  return cutOff(answer) || isBefore(at, answer.resumedAt)
    ? { accountId, ownerId, by: answer.stoppedBy }
    : undefined;
}

/** What a page may still go on about agent `accountId`'s stop is dropped: it's retired, told by auth. */
function forgetStanding(
  context: Repo.Context,
  accountId: Repo.AccountId,
): void {
  standingBy.get(context.state)?.delete(accountId);
}

/** "githost/pd-tryall is capped by githost/sh-sysdog, who has no role here" (RoleAnswer.cappedBy). */
function cappedWords(subject: CanSubject, capped: Reach.CappedBy): string {
  return (
    (subject.login ?? "this agent") +
    " is capped by " +
    (capped.login ?? "the person it works for") +
    ", who has " +
    (capped.role === null ? "no role" : "only " + capped.role) +
    " here"
  );
}

/** Of an agent whose person has no role here: who, and what lets it in. Its own role, given or accepted, is waiting. */
function cappedToNothing(subject: CanSubject, capped: Reach.CappedBy) {
  return {
    code: "role_required",
    message: cappedWords(subject, capped),
    hint:
      "whoever gives " +
      (capped.login ?? "that person") +
      " a role here unblocks it",
  } as const satisfies CanLacks;
}

/**
 * How long a read may use the owner's Tenant's answer for one caller; a write always asks. The
 * Tenant counts on it to know who may still hold one (tenant/reach/reach-askers-ops.ts).
 */
const REACH_TTL_MS = ROLE_HELD_MS;
/** Most answers one Repo DO holds; full, it starts over. */
const REACH_HELD = 1_000;
interface HeldReach {
  readonly at: number;
  readonly answer: Reach.RoleAnswer;
}
/** Each Repo DO's answers, by its state: held as long as the object lives, never shared. */
const heldBy = new WeakMap<object, Map<string, HeldReach>>();

/**
 * The owner's Tenant's answer for `subject` here (`/reach/role`, one call). A read (`seal` is the
 * version in the caller's seal, or null) takes an answer at most REACH_TTL_MS old, unless the seal
 * names a newer one than it holds (an agent begun again since: its new seal asks); anything else asks,
 * so a revoked role holds from the next write. From reads too: when a role changes,
 * the Tenant has every repository it answered forget what it holds (forgetRoles), and the minute is
 * only what a repository it couldn't reach would wait. An agent revoked at a home that
 * isn't this Tenant is the one change it isn't told of: still on its old seal, the agent reads as
 * before until the held answer expires, since both name the old version. Without holding each request
 * by a member or collaborator asked the Tenant again (docs/contributing/requests.md,
 * Counting calls).
 *
 * "No role" is held only where the repository's own visibility lets the caller read (`open`), so
 * a public one's many signed-in readers don't each ask; made private, it's asked again. A refusal
 * is asked every time: someone just granted reads at once, whether or not the Tenant could reach
 * this repository. A stranger's 404 costs the one call its route counts anyway.
 */
async function reachOf(
  access: Repo.ContextAccess,
  accountId: Repo.AccountId,
  subject: CanSubject,
  seal: number | null | undefined,
  open: boolean,
): Promise<Reach.RoleAnswer> {
  const repo = access.context.entity;
  let held = heldBy.get(access.context.state);
  if (held === undefined) {
    held = new Map<string, HeldReach>();
    heldBy.set(access.context.state, held);
  }
  const key = [
    repo.tenantId,
    repo.repoId,
    accountId,
    subject.ownerId,
    subject.chain.join("."),
  ].join("|");
  const now = Date.now();
  const kept = held.get(key);
  if (
    seal !== undefined &&
    kept !== undefined &&
    (open || kept.answer.role !== null) &&
    now - kept.at < REACH_TTL_MS &&
    (seal === null || seal <= (kept.answer.version ?? 0))
  )
    return kept.answer;
  const answer = await askReach(access, accountId, subject);
  if (answer.role === null && !open) {
    held.delete(key);
    return answer;
  }
  if (held.size >= REACH_HELD) held.clear();
  held.set(key, { at: now, answer });
  return answer;
}

/** `GET /reach/role` for `subject` here (one call), of a deleted repository what it'd be were it live. */
async function askReach(
  access: Repo.ContextAccess,
  accountId: Repo.AccountId,
  subject: CanSubject,
): Promise<Reach.RoleAnswer> {
  const repo = access.context.entity;
  return await access.context.ports.tenant.role(repo.tenantId, {
    repoId: grantedId(repo),
    ...(repo.wikiOf === null ? {} : { asker: repo.repoId }),
    ...(repo.state === "deleted" ? { deletedOwner: repo.ownerId } : {}),
    accountId,
    chain: subject.chain,
    homeId: subject.ownerId,
  });
}

/**
 * `POST /roles/forget`: nothing the owner's Tenant answered is held any more. An answer on its way
 * meanwhile goes into the map this drops (reachOf took it before asking), so it isn't held either.
 */
function forgetRoles(context: Repo.Context): void {
  heldBy.delete(context.state);
}

/** What an agent's home says of it (1); one it doesn't know is 403 `no-grant` (closed). */
async function readStanding(
  access: Repo.ContextAccess,
  homeId: Repo.AccountId,
  accountId: Repo.AccountId,
): Promise<Reach.StandingAnswer> {
  try {
    return await access.context.ports.tenant.standing(homeId, accountId);
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) return noStanding();
    throw error;
  }
}

/** May the agent do nothing but save its work: stopped, revoked or retired. */
const cutOff = (a: Reach.StandingAnswer): boolean =>
  a.ended || a.stopped !== null;

/**
 * A stopped or revoked agent is refused on the next request: its seal names an older version than
 * its home Tenant holds (401 grant-stale; the front fetches a fresh seal, once). An agent's seal
 * without a version, against a Tenant that holds one, is refused the same way (closed). Queued work
 * has no seal to be out of date: it goes by the agent's standing as it is.
 */
function checkGrantVersion(f: CanFacts): void {
  const latest = f.latest;
  if (latest === null || f.subject.kind !== "agent" || !f.sealed) return;
  if (f.grantVersion === null || f.grantVersion < latest)
    refuse(
      401,
      "grant-stale",
      "what this agent may do has changed",
      "fetch a fresh seal and retry once",
    );
}

/** The first permission the action needs that `have` lacks, as `perm:level`, or null. */
function missingPermission(rule: ActionRule, have: CanPerms): string | null {
  const lacks = ([perm, level]: ActionRule["token"][number]): boolean => {
    const h = have[perm];
    return (
      h === undefined || h === "none" || (level === "write" && h !== "write")
    );
  };
  if (rule.or !== undefined && !rule.or.some(lacks)) return null;
  const missing = rule.token.find(lacks);
  return missing === undefined ? null : missing.join(":");
}

/** A refusal by what the caller's credential leaves out, and which credential it is. */
interface CanLacks {
  readonly code: RefusalCode;
  readonly message: string;
  readonly hint?: string | undefined;
}

/**
 * Why the caller's credential leaves this repository out (a token's list, a job's own), or null.
 * Tokens name `repoId` (grantedId); a job's token is only ever its own's (`ownId`).
 */
function ungranted(
  f: CanFacts,
  c: Claims | undefined,
  repoId: number,
  ownId: number,
): CanLacks | null {
  if (
    f.token !== null &&
    f.token.repos !== "all" &&
    !f.token.repos.includes(repoId)
  )
    return {
      code: "token_limit",
      message: "this token is not granted this repository",
    };
  if (c?.kind === "job" && c.repoId !== ownId)
    return {
      code: "token_limit",
      message: "this job's token is another repository's",
    };
  return null;
}

/** Why the caller is outside this repository: an agent with no role here, or `ungranted`; or null. */
function outsideOf(
  f: CanFacts,
  credential: CanLacks | null,
  visibility: Repo.Visibility,
  read: boolean,
): CanLacks | null {
  if (f.ended) return { code: "agent_ended", message: AGENT_ENDED };
  // An agent works where it holds a role (githost#609, #734), and nowhere on what a signed-in account may do
  // without one: it reads what's public, as a visitor may. In private, no role is already nothing
  // (f.role), and whoever caps it is named there.
  if (
    f.subject.kind === "agent" &&
    f.reach?.inside !== true &&
    visibility !== "private" &&
    !(visibility === "public" && read)
  ) {
    // Given one that its person's lack of one holds back, another wouldn't help: say whose is missing.
    const capped = f.reach?.cappedBy ?? null;
    return capped !== null
      ? cappedToNothing(f.subject, capped)
      : {
          code: "role_required",
          message: "this agent has no role on this repository",
          hint: "an administrator of the repository can give it one",
        };
  }
  return credential;
}

/** The refusal for a permission the token or the job's token lacks, or null. */
function lacking(rule: ActionRule, f: CanFacts): CanLacks | null {
  const token =
    f.token === null ? null : missingPermission(rule, f.token.scopes);
  if (token !== null)
    return {
      code: "token_limit",
      message: `token lacks ${token}`,
      hint: `create a token with ${token}`,
    };
  const job = f.jobPerms === null ? null : missingPermission(rule, f.jobPerms);
  if (job !== null)
    return {
      code: "token_limit",
      message: `this job's token lacks ${job}`,
      // The line to add, as a workflow spells it.
      hint: `add \`${job.replaceAll("_", "-").replace(":", ": ")}\` to its workflow's \`permissions\``,
    };
  const mod = f.mods === null ? null : missingPermission(rule, f.mods.perms);
  if (f.mods !== null && mod !== null)
    return {
      code: "token_limit",
      message: `${fileOf(f.mods.hook)}'s permissions don't include ${mod}`,
      hint: "its `export const permissions` grants it",
    };
  const arranged =
    f.arranged === null || f.arranged.credential.scopes === null
      ? null
      : missingPermission(rule, f.arranged.credential.scopes);
  if (arranged !== null)
    return {
      code: "token_limit",
      message: `the credential this was set up with lacked ${arranged}`,
      hint: `set it up again with one that has ${arranged}`,
    };
  return null;
}

/**
 * An agent's ended work (docs/contributing/runners.md): when its session stops,
 * the runner keeps what wasn't pushed at `refs/heads/ended/<login>/<time>`, and what's in another worktree or clone
 * of the same repository at `<time>-<folder>`, with `-2` and so on where that's taken (githostd's ended.rs, whose
 * `file_name` leaves nothing of a folder named only in another script: `<time>-`). An agent may only create
 * its own there, or add to it in a git push while it's being saved (CanParams.grows), never force or
 * delete one, and only where it may write at all; there its
 * grants' ref limits here don't apply (a fine-grained token's own refs and
 * path grants do). Of the branch rules, only one written for ended/ by name holds it (holdingSaves).
 */
const ENDED_NAME = /^\d{8}T\d{4}(?:\d{2})?Z(?:-[A-Za-z0-9_-]*)?$/;

/** Whether `ref` is named as ended work of `s`'s own. */
function namesOwn(s: CanSubject, ref: string): boolean {
  const rest = ref.slice(ENDED.length);
  const cut = rest.lastIndexOf("/");
  return (
    s.login !== null &&
    cut > 0 &&
    rest.slice(0, cut).toLowerCase() === s.login.toLowerCase() &&
    ENDED_NAME.test(rest.slice(cut + 1))
  );
}

/** Whether a write only makes a save or adds to one: git's push then holds what's added to growRefusal. */
const saves = (params: CanParams): boolean =>
  (params.create === true || params.grows === true) && params.delete !== true;

/**
 * Whether a write under ended/ saves `s`'s own work. An administrator's agent isn't put to checkEnded, so this
 * asks it here too.
 */
const isOwnSave = (s: CanSubject, ref: string, params: CanParams): boolean =>
  namesOwn(s, ref) && saves(params);

function checkEnded(s: CanSubject, ref: string, params: CanParams): void {
  if (s.login === null)
    refuse(
      403,
      "forbidden",
      `${ENDED}* takes only an agent's own ended work`,
      undefined,
      "ref_reserved",
    );
  const me = s.login;
  const hint = `push to ${ENDED}${me}/<yyyymmddThhmmssZ>, a new ref`;
  if (!namesOwn(s, ref))
    refuse(
      403,
      "forbidden",
      `${ENDED}* takes only an agent's own ended work`,
      hint,
      "ref_reserved",
    );
  if (!saves(params))
    refuse(
      403,
      "forbidden",
      `ended work is kept as it was: ${ENDED}* is only added to, by the push that saves it, and never deleted`,
      hint,
      "ref_reserved",
    );
}

/**
 * What a keep's seal may do here (program#474, 1302-1307): create refs under its token's one ref, `ref` or
 * `<ref>-<folder>`, and add to them in a git push (CanParams.grows), which is always under ended/ (auth's codespace-keep-ops.ts), and nothing else, reads
 * included. In its codespace's repository it pushes as one who may write, whatever its person's role now:
 * their access ended, and the work goes back to the repository's owners. In another, a clone of which the
 * codespace held, only where its person may still write: their own work, going back where they reach. A retired
 * agent's (`repo` null) has no repository of its own, so every one is held to that.
 * Protection rules, an archived repository and its token's own refs still hold. Without a ref it's
 * receive-pack's coarse check, which names each ref next. Answers the role it pushes with.
 */
function keepRole(
  f: CanFacts,
  keep: NonNullable<CanFacts["keep"]>,
  repoId: number,
  action: Action,
  params: CanParams,
): Role {
  const at = f.token?.refs?.[0];
  const ref =
    params.ref === undefined ? undefined : normalizePattern(params.ref);
  if (
    action === "contents:write" &&
    (repoId === keep.repo ||
      (f.role !== null && rank(f.role) >= rank("write"))) &&
    at !== undefined &&
    at.startsWith(ENDED) &&
    (ref === undefined
      ? f.sealed
      : (ref === at || ref.startsWith(at + "-")) &&
        (params.create === true || params.grows === true) &&
        params.delete !== true)
  )
    return "write";
  return refuse(
    403,
    "forbidden",
    "this credential only keeps a codespace's work, at a new ref under " +
      (at ?? ENDED),
    undefined,
    "ref_reserved",
  );
}

/**
 * What a stopped agent may do here, as a list of what's allowed: save its work to an ended/
 * branch of its own (checkEnded, at each ref), which its runner does with its token as the session ends.
 * Anything else is refused, whatever its role, reads included: a stop ends what its tokens can do
 * at once, wherever they are. Saving needs no read: receive-pack's advertisement is a write.
 */
function checkStopped(
  f: CanFacts,
  stopped: ClaimsStopped,
  action: Action,
  params: CanParams,
): void {
  if (
    action === "contents:write" &&
    (params.ref === undefined
      ? params.namesRefs === true
      : isEnded(normalizePattern(params.ref)))
  )
    return;
  throw stoppedRefusal(f.subject.login ?? "<agent>", stopped);
}

/** Ref pattern lists that limit the caller's writes; a ref must match every one. */
function refScopes(f: CanFacts, ended: boolean): (readonly string[])[] {
  const out: (readonly string[])[] = [];
  if (f.token !== null && f.token.refs !== null) out.push(f.token.refs);
  out.push(...(f.arranged?.credential.refs ?? []));
  // At ended/, a fine-grained token's own refs still narrow (its holder chose them); the rest don't.
  if (ended) return out;
  for (const g of f.reach?.refs ?? []) out.push(g.patterns);
  return out;
}

/** The caller's path limits, each named for the refusal. */
/** What a narrowed credential needs to change some paths (path-gate.ts heldScope). */
const HELD: readonly HeldBy[] = ["workflows", "administration"];

function pathScopes(f: CanFacts): PathScope[] {
  const out: PathScope[] = [];
  const me = f.subject.login ?? "this caller";
  for (const g of f.reach?.paths ?? [])
    out.push({
      source:
        g.accountId === f.subject.accountId
          ? `${me}'s role here`
          : `${g.login}'s role here (${me}'s creator)`,
      paths: g.patterns,
    });
  if (f.token !== null && f.token.paths !== null)
    out.push({ source: "this token", paths: f.token.paths });
  // Workflows and hooks run with the repository's secrets, and .githost/config is its policy: a
  // narrowed credential changes them only with workflows: write and administration: write, as
  // GitHub's fine-grained tokens change workflows and rulesets. A codespace's keep is held to new refs
  // under its own ended/ ref (keepRole), where nothing runs and no policy is read (refs.ts isEnded), so
  // what its person hadn't pushed is kept whole, a workflow they were changing too.
  if (f.keep === null)
    for (const permission of HELD)
      if (f.token !== null && f.token.scopes[permission] !== "write")
        out.push(heldScope(permission));
  if (f.jobPerms !== null) out.push(JOB_SCOPE);
  if (f.mods !== null) out.push(MODS_SCOPE);
  if (f.arranged !== null) out.push(...Acts.pathScopesOf(f.arranged));
  return out;
}

/** The permissions left by every one of `limits` that set some; null: none did. */
function scopesLeft(
  limits: readonly (CanPerms | null)[],
): Acts.Credential["scopes"] {
  const set = limits.filter((l) => l !== null);
  const [first, ...rest] = set;
  if (first === undefined) return null;
  const out: Record<string, "read" | "write"> = {};
  for (const permission of Object.keys(first)) {
    const levels = [first, ...rest].map((l) => l[permission] ?? "none");
    if (levels.includes("none")) continue;
    out[permission] = levels.includes("read") ? "read" : "write";
  }
  return out;
}

/** Who the caller is and what it was let do, as the write it's let make records it (acts.ts). */
function actOf(access: Repo.ContextAccess, f: CanFacts, role: Role): Acts.Def {
  const { subject: s, arranged } = f;
  const roleFrom = f.reach?.countsAs ?? null;
  // Queued work is the act that arranged it, at the role its account has now.
  if (arranged !== null) return { ...arranged, role, roleFrom };
  if (f.mods !== null) {
    const { landing, hook, cause, perms } = f.mods;
    return {
      ...Acts.nobody,
      accountId: MODS_ID,
      login: MODS_LOGIN,
      // Whom it answers to: whoever landed it, and whoever they do.
      chain: (landing.accountId === null
        ? []
        : [landing.accountId, ...landing.chain]
      ).slice(0, Acts.MAX_CHAIN),
      role,
      credential: {
        kind: "mod",
        id: null,
        scopes: scopesLeft([perms]),
        refs: [],
        paths: [],
      },
      hook,
      cause,
    };
  }
  const c = decidingClaims(access.claims);
  const credential: Acts.Credential = {
    kind: credentialKindOf(c),
    id:
      c !== undefined && "credential" in c
        ? credentialIdOf(c.credential)
        : null,
    limited: f.token !== null,
    scopes: scopesLeft([f.token?.scopes ?? null, f.jobPerms]),
    refs: refScopes(f, false),
    paths: pathScopes(f)
      .filter((p) => p.except !== true)
      .map(({ source, paths }) => ({ source, paths })),
    ...viaFrom(c),
  };
  if (c?.kind === "job")
    return {
      ...Acts.nobody,
      accountId: JOB_ID,
      login: JOB_LOGIN,
      role,
      credential,
      job: { runId: c.run, jobId: c.job },
      cause: CiRunsSql.selectAct(access.context.sql, c.run),
    };
  return {
    accountId: s.accountId,
    ownerId: s.ownerId,
    login: s.login,
    chain: s.chain,
    role,
    roleFrom,
    credential,
    session:
      (c !== undefined && "session" in c ? c.session : null) ??
      (s.kind === "agent" ? (access.run ?? null) : null),
    job: null,
    hook: null,
    cause: null,
  };
}

/** Who makes a repository that isn't there to ask yet: its administrator, with the credential `c` has. */
function actOfMaker(c: ClaimsPrincipal): Acts.Def {
  return {
    ...Acts.nobody,
    accountId: c.id,
    ownerId: c.owner,
    login: c.login,
    chain: c.chain,
    role: "admin",
    credential: {
      kind: c.credential.kind,
      id: credentialIdOf(c.credential),
      limited: c.token !== null,
      scopes: c.token?.scopes ?? null,
      refs: c.token?.refs == null ? [] : [c.token.refs],
      paths:
        c.token?.paths == null
          ? []
          : [{ source: "this token", paths: c.token.paths }],
      ...viaFrom(c),
    },
    session: c.session,
  };
}

/** Which credential it was: a token by its id, a connected app by its name; null for any other. */
const credentialIdOf = (c: ClaimsPrincipal["credential"]): string | null =>
  c.kind === "token"
    ? c.id
    : c.kind === "connector"
      ? c.app
      : c.kind === "keep"
        ? keepIdOf(c)
        : null;

/** The program a person acts through, as an act's credential keeps it (lib's viaOf). */
const viaFrom = (
  c: Claims | undefined,
): Pick<Acts.Credential, "via" | "viaApp"> =>
  c !== undefined && "credential" in c
    ? Acts.viaIn({ via: viaOf(c), viaApp: viaAppOf(c) })
    : {};

function credentialKindOf(c: Claims | undefined): Acts.CredentialKind {
  if (c === undefined) return "none";
  if ("credential" in c) return c.credential.kind;
  return c.kind === "job" || c.kind === "service" ? c.kind : "none";
}

const HEADS = "refs/heads/";
const QUEUE_PREFIX = "refs/heads/gh-readonly-queue/";

/**
 * Is `ref` under refs/heads/gh-readonly-queue/<base>/ for a base whose rule has a merge queue? A base
 * may hold slashes, so each split point is tried (bounded by the ref's slashes).
 */
function queueOwns(rules: readonly Protection.Summary[], ref: string): boolean {
  if (!ref.startsWith(QUEUE_PREFIX) || !rules.some((p) => p.queue))
    return false;
  const rest = ref.slice(QUEUE_PREFIX.length);
  for (let i = rest.indexOf("/"); i > 0; i = rest.indexOf("/", i + 1))
    if (covering(`refs/heads/${rest.slice(0, i)}`, rules).some((p) => p.queue))
      return true;
  return false;
}

/**
 * What of its rules a write to `ref` that checkRef let through skipped, by GitHub's rule names.
 */
function skippedAt(
  rules: readonly ProtectionSummary[],
  ref: string,
  params: CanParams,
): string[] {
  // Ended work moved by an administrator (checkRef's only bypass there).
  if (
    ref.startsWith(ENDED) &&
    (params.create !== true || params.delete === true)
  )
    return ["ended_work"];
  // What's left under ended/ is a save being made.
  const holding = ref.startsWith(ENDED) ? holdingSaves(rules) : rules;
  return [
    ...new Set(covering(ref, holding).flatMap((p) => againstRule(p, params))),
  ];
}

/** What of rule `p` a write goes against, by GitHub's rule names: what lets it past, or refuses it. */
function againstRule(p: ProtectionSummary, params: CanParams): string[] {
  return [
    ...(p.lock ? ["update"] : []),
    ...(params.delete === true
      ? p.deletions
        ? []
        : ["deletion"]
      : params.create === true
        ? p.blockCreations
          ? ["creation"]
          : []
        : [
            ...(p.pr ? ["pull_request"] : []),
            ...(params.force === true && !p.forcePushes
              ? ["non_fast_forward"]
              : []),
          ]),
  ];
}

/** An administrator where the rule doesn't hold them: nothing in it does (githost#603). */
const exemptAdmin = (
  role: Role,
  p: Pick<ProtectionSummary, "enforceAdmins">,
): boolean => role === "admin" && !p.enforceAdmins;

/**
 * A named ref's checks: review refs, ended work, ref scopes, the merge queue's refs, then protection.
 * Answers the protection pattern bypassed, or null.
 */
function checkRef(
  access: Repo.ContextAccess,
  rules: readonly ProtectionSummary[],
  f: CanFacts,
  role: Role,
  rule: ActionRule,
  ref: string,
  params: CanParams,
): string | null {
  if (rule.ref === "write") {
    // Review refs: any writer may propose a change to any branch.
    if (ref.startsWith("refs/for/")) return null;
    if (ref.startsWith("refs/reviews/"))
      refuse(
        403,
        "forbidden",
        "refs/reviews/* is managed by the server",
        undefined,
        "ref_reserved",
      );
    // Advertised from the pulls (git-sql.ts): a stored one would show twice.
    if (ref.startsWith("refs/pull/"))
      refuse(
        403,
        "forbidden",
        "refs/pull/* is the pull requests': push to refs/for/<branch> to propose a change",
        undefined,
        "ref_reserved",
      );
  }
  // Ended work is agents' own: whoever writes under ended/, person, agent or job, is held to it.
  const underEnded = rule.ref === "write" && ref.startsWith(ENDED);
  // Main held every Bot to this, a CI job's token among them: a job has no ended work of its own.
  const ended =
    underEnded && (f.subject.kind === "agent" || f.subject.kind === "job");
  // An administrator here (and not stopped) may update, force or delete anyone's ended work, as on
  // any branch: for cleanup, a secret, a rewrite. Never make it for another (a create stays its
  // owner's alone), and its ref limits hold as on any branch. Audited:
  // skippedAt and the push's skippedRules name it `ended_work`.
  const endedByAdmin =
    underEnded &&
    role === "admin" &&
    f.stopped === null &&
    (params.create !== true || params.delete === true);
  // A keep's own ref, which keepRole checked.
  const kept = underEnded && f.keep !== null;
  if (ended && !endedByAdmin && !kept) checkEnded(f.subject, ref, params);
  // Anyone else (a person, an app's connection): no ended work of their own to add, and only an
  // administrator moves an agent's.
  if (underEnded && !ended && !endedByAdmin && !kept)
    refuse(
      403,
      "forbidden",
      `${ENDED}* is agents' ended work: only an administrator here updates or deletes it`,
      undefined,
      "ref_reserved",
    );
  const outside = refScopes(f, ended && !endedByAdmin).find(
    (scope) => !matchesAny(ref, scope),
  );
  if (outside !== undefined)
    refuse(
      403,
      "forbidden",
      "not permitted: outside the refs you may push to",
      `push to ${outside.join(" or ")}, or open a pull request (git push origin HEAD:refs/for/<branch>)`,
      "ref_limit",
    );
  if (rule.ref !== "write" && rule.ref !== "merge") return null;
  // Kept tips: the server's alone, whoever writes, so a pushed ref never
  // passes for one. The server's own writes don't come through can().
  if (ref.startsWith("refs/archive/"))
    refuse(
      403,
      "forbidden",
      "refs/archive/* is kept by the server",
      undefined,
      "ref_reserved",
    );
  if (rule.ref === "merge") return mergeBypass(f, role, rules, ref);
  if (queueOwns(rules, ref))
    refuse(
      403,
      "forbidden",
      "refs/heads/gh-readonly-queue/* is managed by the merge queue",
      "add the pull request to the merge queue instead (gh pr merge --auto)",
      "ref_reserved",
    );
  // Branch protection, last: it never widens a token's or an agent's ref scope (above). Every rule that covers
  // the ref holds it by itself, so whoever one lets past, the next may still refuse. An agent's own save is
  // held only by a rule written for saves.
  const saving = kept || (ended && isOwnSave(f.subject, ref, params));
  const over = covering(ref, saving ? holdingSaves(rules) : rules);
  if (over.length === 0) return endedByAdmin ? ENDED + "*" : null;
  const asked = over.map((p) =>
    checkRule(f, role, p, ref, params, over.length > 1),
  );
  // All of them, so that nobody meets one only to be refused by the next.
  const refused = asked.flatMap((a) =>
    a !== null && "why" in a ? [a.why] : [],
  );
  if (refused.length > 0)
    refuse(403, "forbidden", refused.join("; "), undefined, "branch_protected");
  return asked.find((a) => a !== null && "past" in a)?.past ?? null;
}

/** What one rule says of a write to `ref`: why it refuses, its pattern when they were let past it, or null. */
type RuleSays =
  | { readonly why: string; readonly past?: undefined }
  | { readonly past: string }
  | null;

/** `among`: other rules cover the ref too, so a refusal names this one. */
function checkRule(
  f: CanFacts,
  role: Role,
  p: ProtectionSummary,
  ref: string,
  params: CanParams,
  among: boolean,
): RuleSays {
  const named = p.pattern.replace(/^refs\/heads\//, "");
  const no = (message: string, hint: string): RuleSays => ({
    why: `${message}${among ? `, by the ${rulesNamed([p])}` : ""} (${hint})`,
  });
  const past = { past: p.pattern };
  if (exemptAdmin(role, p))
    return againstRule(p, params).length > 0 ? past : null;
  if (p.lock)
    return no(
      BRANCH_LOCKED,
      "a maintainer unlocks it in its protection rule (lock_branch)",
    );
  if (params.delete === true)
    return p.deletions
      ? null
      : no(
          "protected: deleting it is not allowed",
          "a maintainer allows it in its protection rule (allow_deletions)",
        );
  // Whoever the rule names skips its pull request, not what it says of force pushes.
  if (params.force === true && !p.forcePushes)
    return no(
      "protected: force pushes are not allowed",
      "a maintainer allows them in its protection rule (allow_force_pushes)",
    );
  const bypass = bypassesRule(f, role, p);
  // A ref that doesn't exist has nothing to review a change to: creating it is a setting of its own,
  // as on GitHub, and the rule holds from its first change on. The write compares the old tip, so a
  // ref that does exist can't be moved by a caller who says it doesn't.
  if (params.create === true)
    return !p.blockCreations
      ? null
      : bypass
        ? past
        : {
            why: `protected: new branches named ${named} aren't allowed here (use another name, or ask an administrator)`,
          };
  if (!p.pr) return null;
  return bypass
    ? past
    : no(
        "protected: merge a pull request instead",
        `git push origin HEAD:refs/for/${ref.replace(/^refs\/heads\//, "")}`,
      );
}

/**
 * A merge into `ref` (pulls:merge): the first of its rules the caller may go past (listed, in a listed team, or
 * an admin where admins aren't enforced), or null. The gate weighs what each asks (CanAnswer.past). A
 * locked branch takes a merge only from an admin that rule doesn't hold.
 */
function mergeBypass(
  f: CanFacts,
  role: Role,
  rules: readonly ProtectionSummary[],
  ref: string,
): string | null {
  const over = covering(ref, rules);
  const locks = over.filter((p) => p.lock && !exemptAdmin(role, p));
  if (locks.length > 0)
    refuse(
      403,
      "forbidden",
      over.length === 1
        ? BRANCH_LOCKED
        : `${BRANCH_LOCKED}, by the ${rulesNamed(locks)}`,
      "a maintainer unlocks it in its protection rule (lock_branch)",
      "branch_protected",
    );
  return over.find((p) => bypassesRule(f, role, p))?.pattern ?? null;
}

/** Whether the caller may bypass rule `p` as a merger: listed, in a listed team, or an unenforced admin. */
function bypassesRule(f: CanFacts, role: Role, p: ProtectionSummary): boolean {
  const id = f.subject.accountId;
  const teams = f.reach?.teams ?? [];
  return (
    (id !== null && p.bypass.includes(id)) ||
    p.bypassTeams.some((t) => teams.includes(t)) ||
    exemptAdmin(role, p)
  );
}

/** Of the rules that cover `ref`, the patterns of those a writer may go past (CanAnswer.past). */
function pastRules(
  rules: readonly ProtectionSummary[],
  f: CanFacts,
  role: Role,
  ref: string,
): string[] {
  return rank(role) < rank("write")
    ? []
    : covering(ref, rules)
        .filter((p) => bypassesRule(f, role, p))
        .map((p) => p.pattern);
}

/**
 * Whether the caller may do `action` here, or an HttpError: not-found, unauthenticated, forbidden, or
 * an agent's seal out of date (401 grant-stale). 0 subrequests for a person who owns the
 * repository and for anonymous reads; 1 otherwise. A route that writes calls it before its
 * transaction, and the transaction re-reads the row it writes (re-validate after
 * await).
 */
async function can(
  access: Repo.ContextAccess,
  action: Action,
  params: CanParams = {},
): Promise<CanAnswer> {
  return canAs(access, subjectOf(access), action, params, true);
}

/**
 * can(), for a route that needs only the yes: it refuses exactly as can() does, but where the
 * repository's floor (public, or internal and signed in) already gives what the action needs and
 * it checks no ref, the owner's Tenant isn't asked, so every tenant's reads of a public repository
 * don't pass through one Tenant object (docs/contributing/requests.md,
 * Counting calls). Whether an agent may act is still read, at
 * its own home. 0 subrequests for a person there, 1 for an agent.
 * Answers whom the read is for, no one where it's a visitor's: what a route filters by, never
 * subjectOf(access), which a credential that doesn't reach this repository would widen.
 */
async function allows(
  access: Repo.ContextAccess,
  action: Action,
  params: CanParams = {},
): Promise<CanSubject> {
  return (await canAs(access, subjectOf(access), action, params, false))
    .subject;
}

/**
 * What an answer says of the kinds left out of it: the permissions the credential lacks, by GitHub's names,
 * and nothing where it lacks none. It goes by the credential alone, so it's the same whether or not there was
 * anything to leave out: to say that there was would tell what the permission is for.
 */
function withheldBy(withheld: CanAnswer["withheld"]): Repo.Withheld {
  return withheld.length === 0
    ? {}
    : {
        withheld: withheld.map((kind) =>
          kind === "pulls" ? "pull_requests" : kind,
        ),
      };
}

/** allows(), for a list that may hold both kinds: the kind to leave out of it, if any. */
async function allowsList(
  access: Repo.ContextAccess,
  action: Action,
): Promise<CanAnswer["withheld"]> {
  return (await canAs(access, subjectOf(access), action, {}, false)).withheld;
}

/**
 * can(), or allows() unless `exact`, for a read that answers issues and pull requests together: whoever may
 * read either is let in, and the answer's `withheld` is what the route leaves out. Whoever may read neither
 * is refused as issues:read refuses them. On a public repository, whoever may read one is answered as
 * themselves, and not as the visitor they'd be for the other.
 */
async function canEither(
  access: Repo.ContextAccess,
  exact: boolean,
): Promise<CanAnswer> {
  const refused = (e: unknown): boolean =>
    e instanceof HttpError && e.status === 403;
  const may = (action: Action): Promise<CanAnswer> =>
    canAs(access, subjectOf(access), action, {}, exact);
  try {
    const issues = await may("issues:read");
    if (issues.visitor !== true) return issues;
    const pulls = await may("pulls:read");
    return pulls.visitor === true ? issues : pulls;
  } catch (error) {
    if (!refused(error)) throw error;
    try {
      return await may("pulls:read");
    } catch (second) {
      throw refused(second) ? error : second;
    }
  }
}

/** allows(), answering the act the caller reads as: what canStill() judges it by later. */
async function allowsAs(
  access: Repo.ContextAccess,
  action: Action,
): Promise<Acts.Def> {
  return (await canAs(access, subjectOf(access), action, {}, false)).act;
}

/**
 * can() for an act recorded earlier: queued work going on as whoever arranged it (an auto-merge, a
 * merge queue's landing, a hook). `access` carries no seal. What its account may do is judged as it
 * stands now: its stop, its role, protection. It never does more than the
 * credential it was arranged with let it: that one's permissions, refs and paths hold too.
 */
function canStill(
  access: Repo.ContextAccess,
  act: Acts.Def,
  action: Action,
  params: CanParams = {},
): Promise<CanAnswer> {
  return canAs(
    { ...access, claims: undefined, iss: undefined },
    {
      accountId: act.accountId,
      ownerId: act.ownerId,
      login: act.login,
      // By its id: an owner missing from a row never makes an agent a person.
      kind:
        act.accountId === null
          ? "anonymous"
          : isAgentId(act.accountId) || act.ownerId !== null
            ? "agent"
            : "user",
      app: Acts.appOf(act),
      // What it does now is shown as they arranged it, through the same program.
      via: act.credential.via ?? null,
      viaApp: act.credential.viaApp ?? null,
      chain: act.chain,
    },
    action,
    params,
    true,
    act,
  );
}

/**
 * can() for an account as it stands now, with no act and no credential of its own here: someone a
 * page or a message names, asked about rather than acting. An agent's `chain` caps its role as a
 * seal's would; [] for a person, or where it isn't known.
 */
function canNow(
  access: Repo.ContextAccess,
  actor: Repo.Actor,
  action: Action,
  params: CanParams = {},
  chain: readonly Repo.AccountId[] = [],
): Promise<CanAnswer> {
  return canStill(
    access,
    {
      ...Acts.nobody,
      ...actor,
      chain,
      credential: { ...Acts.nobody.credential, scopes: null },
    },
    action,
    params,
  );
}

/**
 * The caller's own principal claims (a person's, an agent's, a connector's; a front's service claim
 * on a seal is that seal's), for a check another repository makes as them (canAsCaller); null for
 * any other caller.
 */
function callerOf(access: Repo.ContextAccess): ClaimsPrincipal | null {
  const c = decidingClaims(access.claims);
  return c !== undefined && (c.kind === "user" || c.kind === "agent")
    ? c
    : null;
}

/** `caller`, when it is `actor` itself (a loan's reader); else null, and the reader's account decides. */
function sameCaller(
  caller: ClaimsPrincipal | null,
  actor: Repo.Actor,
): ClaimsPrincipal | null {
  return caller !== null && caller.id === actor.accountId ? caller : null;
}

/**
 * can() for a caller of another repository, with the claims it presented there (callerOf): its
 * token, its seal's version and its chain hold here as they would on its own request, which
 * canNow's account alone doesn't (a token scoped to a fork, or an agent whose
 * chain lost the parent, still read the parent). The claims' signatures were checked where they
 * were presented; repo's own seal carries them here.
 */
function canAsCaller(
  access: Repo.ContextAccess,
  caller: ClaimsPrincipal,
  action: Action,
  params: CanParams = {},
): Promise<CanAnswer> {
  const as: Repo.ContextAccess = { ...access, claims: caller, iss: undefined };
  return canAs(as, subjectOf(as), action, params, true);
}

/**
 * Whether the caller holds a role here rather than reading by the visibility's floor: a job of this
 * repository, the owner or the owner's agent, or anyone the Tenant says holds one.
 */
function insideOf(f: CanFacts, repo: Repo.Val): boolean {
  if (f.mods !== null) return true;
  if (f.jobPerms !== null) return f.role !== null;
  const s = f.subject;
  if (s.accountId === null) return false;
  if (s.kind === "user" && s.accountId === repo.ownerId) return true;
  if (s.ownerId !== null && s.ownerId === repo.ownerId) return true;
  return f.reach !== null && f.reach.inside;
}

/**
 * can() for one of this repository's hooks, acting as its mods bot: write here, within what
 * its file declares. Protection and an archive hold it as they do anyone who can write. No
 * subrequest: its role is the repository's own to give.
 */
function canMods(
  access: Repo.ContextAccess,
  mods: CanMods,
  action: Action,
  params: CanParams = {},
): Promise<CanAnswer> {
  return canAs(
    { ...access, claims: undefined, iss: undefined },
    { ...NO_ONE, login: MODS_LOGIN, kind: "mods" },
    action,
    params,
    true,
    null,
    mods,
  );
}

/**
 * can() for a mod's run calling in (the `mod` claims): on its own repository, as canMods, by the run's
 * row and the permissions its file declares now, so a run that ended does nothing and a permission
 * taken out holds at once. A mod that declares none may call for nothing: the
 * default is for what a hook returns, and whoever landed such a file never agreed to more. On any
 * other repository it's a visitor, who reads what's public. No call.
 *
 * A trial (githost#880) is a run whose row holds the permissions of the file being tried.
 */
async function canModCall(
  access: Repo.ContextAccess,
  c: ClaimsMod,
  action: Action,
  params: CanParams,
  exact: boolean,
): Promise<CanAnswer> {
  const { entity, sql } = access.context;
  if (c.repoId !== entity.repoId) {
    if (entity.visibility === "public" && !action.endsWith(":read"))
      refuse(403, "forbidden", "a mod acts on its own repository only");
    return {
      ...(await canAs(
        { ...access, claims: undefined, iss: undefined },
        NO_ONE,
        action,
        params,
        exact,
      )),
      visitor: true,
    };
  }
  const run = PushHooksCallsSql.select(sql, c.run, c.attempt);
  if (run === undefined)
    return refuse(401, "unauthenticated", "this mod's run has ended");
  const landing = ActsSql.select(sql, run.landing);
  if (landing.accountId === null)
    return refuse(
      403,
      "forbidden",
      `githost doesn't know who put ${fileOf(run.hook)} in place, so no one answers for what it does`,
    );
  const answer = await canMods(
    access,
    {
      perms:
        run.trial ??
        PushHooksSql.selectMod(sql, fileOf(run.hook))?.permissions ??
        {},
      landing,
      hook: run.hook,
      cause: run.cause,
    },
    action,
    params,
  );
  // A trial asks as a run does, so it hears a refusal in the same words; a yes goes no further.
  if (access.context.trial === true && !action.endsWith(":read"))
    PushHooksStop.stopHere();
  return answer;
}

/**
 * The pull request that lets someone with no write here push to a branch of this fork, as GitHub's "Allow
 * edits by maintainers" does (#800); "ask" where no ref is named yet; undefined: none does. It takes a
 * yes from both sides, each asked now and neither kept:
 * - the parent says there's an open pull request from the branch whose author lets its maintainers push
 *   there, and that this caller may write all of it (forks/maintained, 1);
 * - and that author could push to the branch here now, whatever folder, as they let them (canStill, ≤2).
 * Only a person or an agent with its own seal, only a branch that's there, and never the default one,
 * whose workflows and mods run as the repository's own. A fork an organization owns takes none, as on GitHub. What
 * this repository says no to by name stays no: an agent kept out of it here, and a block, a stop, an
 * archive and a token's limits, which canAs refuses first.
 */
async function throughPull(
  access: Repo.ContextAccess,
  f: CanFacts,
  params: CanParams,
): Promise<Acts.Through | "ask" | undefined> {
  const { entity, sql, ports } = access.context;
  const { parentId } = entity;
  const caller = callerOf(access);
  if (
    parentId === null ||
    caller === null ||
    f.arranged !== null ||
    f.keep !== null ||
    f.stopped !== null ||
    f.reach === null ||
    f.reach.org ||
    f.reach.shutOut
  )
    return undefined;
  if (params.ref === undefined)
    return params.namesRefs === true ? "ask" : undefined;
  const ref = normalizePattern(params.ref);
  const branch = ref.startsWith(HEADS) ? ref.slice(HEADS.length) : "";
  if (
    branch === "" ||
    branch === entity.defaultBranch ||
    params.create === true ||
    params.delete === true ||
    !ForksSql.hasOutgoingTo(sql, branch, parentId) ||
    RefsSql.select(sql, ref) === undefined
  )
    return undefined;
  const said = await ports.forks.maintained(parentId, {
    fork: entity.repoId,
    branch,
    caller,
  });
  if (said === "gone" || said.pull === null) return undefined;
  const { number, act } = said.pull;
  try {
    const author = await canStill(access, act, "contents:write", { ref });
    // Held to some folders, they can't let anyone write the others.
    if (author.paths.scopes.some((s) => s.except !== true)) return undefined;
  } catch (error) {
    if (error instanceof HttpError && error.status < 500) return undefined;
    throw error;
  }
  return { repoId: parentId, number };
}

/** `exact`: the answer's role is the caller's own; else only the yes is (allows()). */
async function canAs(
  access: Repo.ContextAccess,
  subject: CanSubject,
  action: Action,
  params: CanParams,
  exact: boolean,
  arranged: Acts.Def | null = null,
  mods: CanMods | null = null,
): Promise<CanAnswer> {
  // Own keys only: a cast string ("constructor", say) is no action and finds no rule.
  const rule: ActionRule | undefined = Object.hasOwn(ACTIONS, action)
    ? ACTIONS[action]
    : undefined;
  if (rule === undefined)
    return refuse(403, "forbidden", `unknown action ${action}`);
  // canMods and canStill carry no claims, so this is only a run's own call.
  const calling = decidingClaims(access.claims);
  if (calling?.kind === "mod")
    return canModCall(access, calling, action, params, exact);
  const repo = access.context.entity;
  if (
    repo.state !== "live" &&
    !(repo.state === "deleted" && params.deleted === true)
  )
    return notFound();
  // A wiki whose repository has its wiki turned off (has_wiki, told by wiki/sync) is gone from view,
  // as on GitHub, until it's turned on again.
  if (repo.wikiOf !== null && !repo.settings.hasWiki) return notFound();
  const f = await factsOf(
    access,
    subject,
    rule,
    exact,
    action.endsWith(":read"),
    arranged,
    mods,
  );
  checkGrantVersion(f);
  const role =
    f.keep !== null ? keepRole(f, f.keep, repo.repoId, action, params) : f.role;
  const credential = ungranted(
    f,
    decidingClaims(access.claims),
    grantedId(repo),
    repo.repoId,
  );
  const outside = outsideOf(
    f,
    credential,
    repo.visibility,
    action.endsWith(":read"),
  );
  const asMaintainer =
    action === "contents:write" && params.maintainers === true;
  // An ended job's token (no role in its own repository) is refused, whatever it lacks.
  const lacks = role === null ? null : lacking(rule, f);
  if (
    (outside !== null || lacks !== null) &&
    repo.visibility === "public" &&
    action.endsWith(":read")
  ) {
    // A stopped agent reads nothing, what's public included, whichever repositories its token names.
    if (f.stopped !== null) checkStopped(f, f.stopped, action, params);
    // As the visitor, not as the caller with the role "read": the caller's account, role and
    // standing here aren't this credential's to use. No call: a visitor's facts are the row's.
    return {
      ...(await canAs(
        { ...access, claims: undefined, iss: undefined },
        NO_ONE,
        action,
        params,
        exact,
      )),
      visitor: true,
    };
  }
  // An agent with no role of its own on a public fork may still be let in by a pull request, which is asked
  // last; never past a credential that leaves the fork out.
  const stray =
    asMaintainer &&
    outside?.code === "role_required" &&
    credential === null &&
    repo.visibility === "public" &&
    repo.parentId !== null;
  if (outside !== null && !stray) {
    // 403, not a visitor's 401: the credential is good, and git would ask for another.
    if (repo.visibility === "public")
      refuse(403, "forbidden", outside.message, outside.hint, outside.code);
    return notFound(role === null ? undefined : outside);
  }
  const capped = f.reach?.cappedBy ?? null;
  // An agent its chain leaves nothing here is told who, not that there's no such repository, only
  // where it was told of this one: it was given a role here by name. Any wider reach (all, or none) would
  // let it probe for private names its chain can't see, so that stays a 404.
  if (role === null) {
    if (capped !== null && f.reach?.named === true) {
      const { message, hint, code } = cappedToNothing(subject, capped);
      refuse(403, "forbidden", message, hint, code);
    }
    return notFound();
  }
  // An archived repository is read-only to everyone, its admins too, as on GitHub: no push, no new
  // issue, pull request, comment, review, label or merge, and no run. Its settings stay an admin's,
  // so unarchiving (settings:write) lifts it. One place every write passes through, not route by route.
  if (repo.settings.archived && READ_ONLY_WHEN_ARCHIVED.has(action))
    refuse(403, "forbidden", ARCHIVED_MESSAGE);
  // Its code is on its way from GitHub, and lands all at once where there's none (githost#1180).
  if (
    action === "contents:write" &&
    params.arrives !== true &&
    GithubImportSql.codeComing(access.context.sql)
  )
    refuse(
      403,
      "forbidden",
      "This repository's code is still on its way from GitHub",
      "push once it's here, or have an admin stop the copy",
    );
  // Blocked by whoever owns it (githost#363): the caller, or anyone its chain runs through. It reads what it could
  // anyway, and changes nothing here.
  if (f.reach?.blocked === true && !action.endsWith(":read"))
    refuse(
      403,
      "forbidden",
      subject.kind === "agent"
        ? "Whoever owns this repository has blocked this agent or someone it acts for: it can read here, and change nothing"
        : "Whoever owns this repository has blocked you: you can read here, and change nothing",
    );
  // Anonymous callers (public repositories) only read.
  if (subject.kind === "anonymous" && !action.endsWith(":read"))
    refuse(401, "unauthenticated", "authentication required");
  // What the action takes, in GitHub's header, so the holder learns what to ask for.
  if (lacks !== null)
    refuse(
      403,
      "forbidden",
      lacks.message,
      lacks.hint,
      lacks.code,
      acceptedPermissions(
        rule.or === undefined ? [rule.token] : [rule.token, rule.or],
      ),
    );
  if (f.stopped !== null) checkStopped(f, f.stopped, action, params);
  const through =
    asMaintainer && rank(role) < rank(rule.min)
      ? ((await throughPull(access, f, params)) ?? null)
      : null;
  if (stray && through === null)
    refuse(403, "forbidden", outside.message, outside.hint, outside.code);
  const min = params.itsOwn === true ? "write" : rule.min;
  if (rank(role) < rank(min) && through === null) {
    const readOnly = rank(role) < rank("write") && rank(min) >= rank("write");
    refuse(
      403,
      "forbidden",
      `${params.does ?? rule.does} needs the ${min} role (you have ${role})` +
        (capped === null ? "" : ": " + cappedWords(subject, capped)),
      readOnly
        ? "open a pull request or ask an admin for write access"
        : undefined,
      "role_required",
    );
  }
  // Without a ref this is the coarse check (may the caller do it to some ref?); callers check each
  // ref they touch again.
  // Read once however many of the checks below need them, and only by those that check a ref.
  let read: readonly ProtectionSummary[] | undefined;
  const rules = (): readonly ProtectionSummary[] =>
    (read ??=
      params.rules ??
      ProtectionSql.applied(access.context.sql).map(protectionSummary));
  const on = (ref: string, how: CanParams = {}): string | null =>
    rule.ref === undefined
      ? null
      : checkRef(access, rules(), f, role, rule, normalizePattern(ref), how);
  const bypass = params.ref === undefined ? null : on(params.ref, params);
  const skipped =
    bypass === null || params.ref === undefined || rule.ref !== "write"
      ? []
      : skippedAt(rules(), normalizePattern(params.ref), params);
  const past =
    params.ref !== undefined &&
    (rule.ref === "write" || rule.ref === "merge" || params.merger === true)
      ? pastRules(rules(), f, role, normalizePattern(params.ref))
      : [];
  const push = ACTIONS["contents:write"];
  const holds = (asked: ActionRule): boolean =>
    [
      f.token?.scopes ?? null,
      f.jobPerms,
      f.mods?.perms ?? null,
      arranged?.credential.scopes ?? null,
    ].every((have) => have === null || missingPermission(asked, have) === null);
  const pushes =
    !repo.settings.archived && rank(role) >= rank(push.min) && holds(push);
  const unread = (["issues", "pulls"] as const).filter(
    (kind) => !holds(ACTIONS[`${kind}:read`]),
  );
  const withheld = repo.visibility === "public" ? [] : unread;
  const act = actOf(access, f, role);
  return {
    role,
    through,
    byOrg: f.reach?.org === true,
    inside: insideOf(f, repo),
    ...(f.reach?.blocked === true ? { blocked: true } : {}),
    subject,
    bypass,
    skipped,
    past,
    pushes,
    withheld,
    lacks: unread,
    act:
      through === null || through === "ask"
        ? act
        : { ...act, credential: { ...act.credential, through } },
    teams: f.reach?.teams ?? [],
    on: (ref, how) => on(ref, how),
    refs: refScopes(f, false),
    paths: pathGate(pathScopes(f)),
  };
}

export type {
  CanParams as Params,
  CanSubject as Subject,
  CanSubjectKind as SubjectKind,
  CanAnswer as Answer,
  CanMods as Mods,
  CanFacts as Facts,
};
export {
  actOfMaker,
  BRANCH_LOCKED,
  allows,
  allowsAs,
  allowsList,
  forgetRoles,
  forgetStanding,
  callerOf,
  can,
  canAsCaller,
  canEither,
  canNow,
  withheldBy,
  canStill,
  canMods,
  cutOffAgent,
  scheduleCutOff,
  arrangementEnded,
  sameCaller,
  subjectOf,
  decidingClaims,
};
