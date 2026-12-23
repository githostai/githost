// What the Repo Domain needs of its payer's Tenant, as one interface, so the shell's tests fake it
// with no namespace. Each call is one DO subrequest to `t<tenantId>` inside the repo Worker, made
// through the tenant-client with service claims repo mints (ports.ts). The shapes are the
// Tenant's own (tenant/reach, tenant/usage), so nothing is translated.
import type * as Audit from "@githost/lib/audit";
import type { PlanLimit } from "@githost/lib/http-error";
import type * as Ingest from "../tenant/ingest/ingest.ts";
import type * as IssueTypes from "../tenant/issue-types/issue-types.ts";
import type * as AgentTime from "../tenant/agent-time/agent-time.ts";
import type * as Listing from "../tenant/listing/listing.ts";
import type * as Places from "../tenant/places/places.ts";
import type * as Reach from "../tenant/reach/reach.ts";
import type * as Status from "../tenant/status/status.ts";
import type * as Usage from "../tenant/usage/usage.ts";
import type * as Repo from "./repo.ts";

/** `POST /usage/reserve`'s answer, with its 403 `over-limit` as a value: a refusal the caller shows. */
type TenantReserved =
  | {
      readonly ok: true;
      /** Empty: nothing is held, only for a push whose bytes are counted (Usage.ReserveBody.counted). */
      readonly reservationId: string;
      /**
       * What's held: for a guess (Usage.ReserveBody.guess) what was left, maybe nothing, and 0 when
       * nothing is held (`counted`). Absent: what was asked.
       */
      readonly bytes?: number | undefined;
      /** What a push says when the payer's storage is past 80% of its plan. */
      readonly notice?: string | undefined;
    }
  | TenantOverLimit;

/** The payer's plan said no: its words, and the numbers behind them for the API's `plan_limit`. */
interface TenantOverLimit {
  readonly ok: false;
  readonly reason: "over-limit";
  readonly message: string;
  readonly limit?: PlanLimit | undefined;
}

/** The repository's organization was deleted (githost/githost#362): nothing of it starts. */
interface TenantDeleted {
  readonly ok: false;
  readonly reason: "org-deleted";
  readonly message: string;
}

/** `POST /usage/ci/admit`'s answer, with its 403 `over-limit` and `org-deleted` as values. */
type TenantAdmitted = { readonly ok: true } | TenantOverLimit | TenantDeleted;

interface TenantPort {
  /** `GET /reach/role`: the principal's role here, capped by every link of its chain. */
  role(tenantId: Repo.AccountId, q: Reach.RoleQuery): Promise<Reach.RoleAnswer>;
  /**
   * `POST /reach/roles`: each (repository, account) pair's role, a public repository counting as
   * read; a pair with none is left out. ≤ MAX_ROLES_REPOS × MAX_ROLES_ACCOUNTS, else 422.
   */
  roles(
    tenantId: Repo.AccountId,
    body: Reach.RolesBody,
  ): Promise<Reach.RolesAnswer>;
  /**
   * `GET /reach/standings/:accountId` at the agent's home: whether it may act. Rejects with 404
   * `not-found` when the home doesn't know it (the caller refuses the agent: closed).
   */
  standing(
    homeId: Repo.AccountId,
    accountId: Repo.AccountId,
  ): Promise<Reach.StandingAnswer>;
  /** The owner's agent that made `repoId`, and what it still is to it; null when none did. */
  madeBy(tenantId: number, repoId: number): Promise<Reach.MadeBy | null>;
  reserve(
    tenantId: Repo.AccountId,
    r: Usage.ReserveBody,
  ): Promise<TenantReserved>;
  /**
   * `POST /usage/ci/admit`: may this repository start CI now? A payer over its CI minutes, or at its limit on machines, is a
   * refusal the run shows (`over-limit`), never an error.
   */
  admitCi(
    tenantId: Repo.AccountId,
    body: Usage.CiAdmitBody,
  ): Promise<TenantAdmitted>;
  /** `POST /places`: the jobs that hold a place and those that want one; which may start. */
  places(tenantId: Repo.AccountId, body: Places.Ask): Promise<Places.Answer>;
  /**
   * `POST /usage/ci/charge`: a finished job's CI seconds and its machine, applied once by its key. The
   * Tenant records the 80% and 100% notices when the charge crosses them.
   */
  chargeCi(tenantId: Repo.AccountId, body: Usage.CiChargeBody): Promise<void>;
  /** `POST /usage/agents/:agentId/ci`, at the agent's owner: CI a run it set going used, once by its key. */
  addAgentCi(
    ownerId: Repo.AccountId,
    agentId: Repo.AccountId,
    body: AgentTime.CiBody,
  ): Promise<void>;
  /**
   * `GET /usage`: the payer's limits, counters and warnings. Repo's view reads it for an
   * administrator only, so the header can say the owner is near or past a plan's limit.
   */
  usage(tenantId: Repo.AccountId): Promise<Usage.UsageAnswer>;
  /** Idempotent by `s.id`. */
  settle(tenantId: Repo.AccountId, s: Usage.SettleBody): Promise<void>;
  /**
   * `POST /usage/images`, at an uploader's payer: the bytes of its images here now. A total, so a
   * repeat is a no-op.
   */
  countImages(tenantId: Repo.AccountId, body: Usage.ImagesBody): Promise<void>;
  /**
   * `POST /replication/deliver`: a batch of this repository's stream (replication-ops.ts). 410
   * `stream-superseded` for an epoch the Tenant has moved past; 404 when the Tenant is gone.
   */
  deliver(
    tenantId: Repo.AccountId,
    body: Ingest.DeliverBody,
  ): Promise<Ingest.DeliverAnswer>;
  /**
   * `DELETE /statuses/:id` at the agent's home: its status, which named an issue here, is removed by
   * someone this repository lets delete comments. Nothing where the home has no such status.
   */
  removeStatus(
    homeId: Repo.AccountId,
    statusId: number,
    body: Status.RemovedFrom,
  ): Promise<void>;
  /** `GET /directory/repos/shown`: whether it lists this repository as public. */
  isPublic(tenantId: Repo.AccountId, repoId: number): Promise<boolean>;
  /** `DELETE /directory/repos/:repoId`, with the act that purged it. 204 also when already gone. */
  unlist(
    tenantId: Repo.AccountId,
    repoId: number,
    cause: Audit.Cause | null,
  ): Promise<void>;
  /** `POST /audit/copies`: entries of this repository's audit log, kept once however often sent. */
  audit(tenantId: Repo.AccountId, body: Audit.CopiesBody): Promise<void>;
  /**
   * `POST /reach/teams/which`: an org's team ids for at most 100 slugs (more is 422, never
   * truncated). An unknown slug is left out, so an owner set naming it stays unmet (fail closed).
   * merge/compute resolves CODEOWNERS' `org/team` entries through it.
   */
  teamIds(
    orgId: Repo.AccountId,
    slugs: readonly string[],
  ): Promise<Reach.TeamsWhichAnswer["teams"]>;
  /**
   * `POST /agents/startable`: whether a mod `lander` put in place could start each of at most 64 agents
   * of this home now, told to `reader` (docs/contributing/mods.md). One call, local SQL there.
   */
  startable(
    homeId: Repo.AccountId,
    body: Listing.StartableBody,
  ): Promise<Listing.StartableAnswer>;
  /**
   * `POST /reach/teams/expand`: whom at most MAX_MENTION_TEAMS of an org's teams hold between them,
   * as they stand, the page past account `after` (0: the first), in one call, for a writer who is
   * the org's member (none for anyone else). An unknown slug is left out. Notify's team mentions.
   */
  expandTeams(
    orgId: Repo.AccountId,
    slugs: readonly string[],
    actorId: Repo.AccountId,
    after: number,
  ): Promise<Reach.TeamsExpandAnswer>;
  /**
   * The same, by the teams' ids, whoever asks: the reviewers an administrator chose for an environment
   * (githost#579).
   */
  teamMembers(
    orgId: Repo.AccountId,
    ids: readonly number[],
    after: number,
  ): Promise<Reach.TeamsExpandAnswer>;
  /**
   * `GET /reach/approvers`: the people who administer the repository, by id, at most 20, but for
   * `except`. ci tells them of a run held for approval. `ownerId`, its owner, for a deleted one, which the
   * Tenant no longer lists.
   */
  approvers(
    tenantId: Repo.AccountId,
    repoId: number,
    except: Repo.AccountId | null,
    ownerId?: Repo.AccountId,
  ): Promise<readonly Repo.AccountId[]>;
  /** `POST /reach/members/which`: whether this account is an owner of the organization, as it stands. */
  owns(orgId: Repo.AccountId, accountId: Repo.AccountId): Promise<boolean>;
  /** The same read: whether this account is in the organization now, as an owner or a member; false in a person's Tenant. */
  hasMember(
    tenantId: Repo.AccountId,
    accountId: Repo.AccountId,
  ): Promise<boolean>;
  /** `GET /issue-types`: the owner's issue types (GitHub's: an organization's; [] for a person). */
  issueTypes(tenantId: Repo.AccountId): Promise<IssueTypes.Val[]>;
}

export type {
  TenantReserved as Reserved,
  TenantAdmitted as Admitted,
  TenantOverLimit as OverLimit,
  TenantPort as Port,
};
