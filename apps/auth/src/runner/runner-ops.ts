// The runner aspect's ops (docs/contributing/runners.md). At an owner's object, a
// person's or an organization's: its runners and their credentials, a credential to a runner's seal,
// and the runner an agent's session goes to.
//
// Who may: a person's runners are the person's own; an organization's are its owners' to change and
// its members' to read, which its Tenant says (whichMembers, 1). An agent holds none, and a revoked
// account changes none.
//
// A runner's credential is a token like any other (credential.ts, kind `n`): its tail names its
// owner, only its SHA-256 is kept, and it is found by that hash. Its seal is minted by the
// credential aspect (CredentialOps.sealRunner) from the row, never from the request.
//
// An agent's container is a runner too, but nobody's computer: githost makes its row at the agent's
// first start there, it has no credential, and it can't be sized or removed, since it's the agent's. The
// engine Worker speaks for it with a claim of its own, signed for each call and naming the agent
// (`container`), which becomes the runner's seal here as a credential does.
//
// Interleaving: the awaits are the Tenant's answer, a credential's hash and the seal's signing. After
// them the account row and the runner rows are read afresh, and the writes run in the synchronous
// stretch that follows.
import { failureLine } from "@githost/lib/failure-line";
import type { CodespaceShut } from "@githost/lib/codespace-shut";
import type { DeletedWhy } from "@githost/lib/codespace-deleted";
import { HttpError } from "@githost/lib/http-error";
import * as Inbound from "@githost/lib/inbound";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { isAgentId, namedByIds } from "@githost/directory/read";
import { ownedOrgs } from "@githost/directory/org-owners";
import * as RunnerQueueClient from "@githost/repo/runner-queue";
import type * as CodespacesClaude from "@githost/repo/codespaces-claude";
import * as CodespacesClaudeClient from "@githost/repo/codespaces-claude-client";
import * as WorksIn from "@githost/repo/works-in";
import * as TenantClient from "@githost/repo/tenant";
import * as InboxClient from "@githost/repo/inbox";
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import type * as Account from "../account/account.ts";
import * as AuditActs from "../audit/audit-acts.ts";
import * as DeletionSql from "../deletion/deletion-sql.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as AccountSql from "../account/account-sql.ts";
import * as AgentsSql from "../agents/agents-sql.ts";
import * as CapsOps from "../caps/caps-ops.ts";
import * as CodespaceActOps from "../codespace/codespace-act-ops.ts";
import * as CodespaceOps from "../codespace/codespace-ops.ts";
import * as CodespaceSql from "../codespace/codespace-sql.ts";
import * as Codespace from "../codespace/codespace.ts";
import * as Credential from "../credential/credential.ts";
import * as CredentialOps from "../credential/credential-ops.ts";
import * as CredentialSql from "../credential/credential-sql.ts";
import * as Claude from "../claude/claude.ts";
import { signService } from "../sign.ts";
import * as ReleaseOps from "../release/release-ops.ts";
import * as RunnerList from "../release/runner-list.ts";
import * as PickRefused from "./pick-refused.ts";
import * as Runner from "./runner.ts";
import type * as RunnerActor from "./runner-actor.ts";
import * as LetIn from "./let-in.ts";
import * as RunnerClient from "./runner-client.ts";
import * as InCodespaces from "../place/in-codespaces.ts";
import * as Place from "../place/place.ts";
import * as Join from "../join/join.ts";
import * as JoinClient from "../join/join-client.ts";
import * as JoinSql from "../join/join-sql.ts";
import * as PlaceSql from "../place/place-sql.ts";
import * as WaitingStartQueue from "../waiting-start/waiting-start-queue.ts";
import * as WaitingStartSql from "../waiting-start/waiting-start-sql.ts";
import * as RunnerSql from "./runner-sql.ts";

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

const forbidden = (message = "Not allowed"): HttpError =>
  new HttpError({ status: 403, type: "forbidden", message });

const noSuchRunner = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "No such runner" });

const badCredentials = (): HttpError =>
  new HttpError({ status: 401, ...Credential.BAD_CREDENTIALS });

/** A runner id, as a body names one: at most this long. */
const MAX_RUNNER_ID = 128;

/** POST /runners/pick's body. */
function parsePickBody(body: unknown): Runner.PickBody {
  if (!AccountOps.isRecord(body)) throw invalid("Expected an object");
  const { agentId, by, runner, renews, resumes, asked, leaves, stays, start } =
    body;
  const { works } = body;
  if (!AccountOps.isId(agentId)) throw invalid("agentId: an agent's id");
  if (!AccountOps.isId(by)) throw invalid("by: the id of who starts it");
  if (
    runner !== null &&
    (typeof runner !== "string" ||
      runner === "" ||
      runner.length > MAX_RUNNER_ID)
  )
    throw invalid("runner: null or a runner's id");
  if (renews !== undefined && typeof renews !== "boolean")
    throw invalid("renews: true or false");
  if (asked !== undefined && typeof asked !== "boolean")
    throw invalid("asked: true or false");
  if (leaves !== undefined && typeof leaves !== "boolean")
    throw invalid("leaves: true or false");
  if (stays !== undefined && typeof stays !== "boolean")
    throw invalid("stays: true or false");
  if (
    start !== undefined &&
    !(
      Inbound.isMessageStartMessage(start) ||
      Inbound.isAssignStartMessage(start) ||
      Inbound.isAskedStartMessage(start)
    )
  )
    throw invalid("start: the message, assignment or press that asked for it");
  if (
    resumes !== undefined &&
    resumes !== null &&
    (typeof resumes !== "string" || resumes.length > MAX_RUNNER_ID)
  )
    throw invalid("resumes: null or a runner's id");
  return {
    agentId,
    by,
    runner,
    renews: renews ?? false,
    resumes: resumes ?? null,
    ran: parseRan(body.ran),
    asked: asked ?? false,
    leaves: leaves ?? false,
    stays: stays ?? false,
    start,
    works: works === undefined ? undefined : parseWorks(works),
  };
}

/** What says where the agent works, in a pick's body. */
function parseWorks(works: unknown): Runner.Works {
  const { goal, chain } = AccountOps.isRecord(works) ? works : {};
  if (
    (goal !== null && typeof goal !== "string") ||
    !Array.isArray(chain) ||
    !chain.every(AccountOps.isId)
  )
    throw invalid("works: {goal: owner/name or null, chain: accounts' ids}");
  return { goal, chain };
}

/** Where the agent last ran, in a pick's body. */
function parseRan(ran: unknown): Runner.LastRan | null {
  if (ran === undefined || ran === null) return null;
  const last = Runner.ranFrom(ran);
  if (last === undefined || last.runner.length > MAX_RUNNER_ID)
    throw invalid("ran: {runner, onGithost}, or null");
  return last;
}

/** Who a role asks for at an organization: its owners, or any member. */
type RunnerRole = "owner" | "member";

/**
 * The person the caller is, when it may act on this account's runners as `role`: the person itself;
 * at an organization, an owner (`owner`) or any member (`member`), as its Tenant says (1 call). 403
 * otherwise, and at an agent, which holds no runners.
 */
async function requireRunnerRole(
  access: Account.ContextAccess,
  role: RunnerRole,
): Promise<number> {
  return (await requireRunnerPerson(access, role)).id;
}

/** The same, and whether they're an owner here: a person always is, of their own. */
async function requireRunnerPerson(
  access: Account.ContextAccess,
  role: RunnerRole,
): Promise<{ readonly id: number; readonly owner: boolean }> {
  const { context } = access;
  const { entity } = context;
  const principal = AccountOps.principalOf(access);
  if (entity.type === "Bot") throw forbidden("An agent holds no runners");
  if (principal === undefined || principal.kind === "agent") throw forbidden();
  // A runner's credential carries its owner's agents' session tokens: only the person (or an app
  // they connected, which is them) registers, sizes or removes one, never on a fine-grained token,
  // since the runner would hold more than it does.
  if (role === "owner") AccountOps.requireFullCredential(access);
  if (entity.type === "User") {
    if (!AccountOps.isSelf(access)) throw forbidden();
    return { id: principal.id, owner: true };
  }
  const which = await standing(access, principal.id);
  if (!isAmong(which, principal.id, role)) throw forbidden();
  return { id: principal.id, owner: isAmong(which, principal.id, "owner") };
}

type Standing = Awaited<ReturnType<typeof TenantClient.membersWhich>>;

const isAmong = (which: Standing, id: number, role: RunnerRole): boolean =>
  (role === "owner" ? which.owners : which.members).includes(id);

/** Whether this organization's Tenant has them among its members, and its owners (1 call). */
async function standing(
  { context, rid }: Account.ContextAccess,
  personId: number,
): Promise<Standing> {
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "members",
    aud: ["repo"],
    acting: { for: personId },
    rid,
  });
  return await TenantClient.membersWhich(
    { TenantDomain: context.env.TenantDomain, token },
    { tenantId: context.entity.accountId },
    { ids: [personId] },
  );
}

/**
 * Whether someone who isn't here to ask may still add a computer: this account's person, or one of its
 * organization's owners whose own account is in use (2 calls at most).
 */
async function ownsNow(
  access: Account.ContextAccess,
  personId: number,
): Promise<boolean> {
  const { context, rid } = access;
  const { accountId, type } = context.entity;
  if (type === "Bot") return false;
  if (type === "User") return personId === accountId;
  if (!isAmong(await standing(access, personId), personId, "owner"))
    return false;
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "join",
    aud: ["auth"],
    acting: { for: personId },
    rid,
  });
  const { stands } = await JoinClient.stands(
    { AccountDomain: context.env.AccountDomain, token },
    { accountId: personId },
  );
  return stands;
}

/** The account row as it stands now, after an await: a revoked one changes no runner. */
function requireLiveOwner(context: Account.Context): Account.Val {
  const entity = AccountSql.select(context.sql);
  if (entity === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not Found",
    });
  context.entity = entity;
  if (entity.revokedAt !== null || entity.retiredAt !== null)
    throw forbidden("The account is revoked or retired");
  return entity;
}

/** A new runner's id: 16 hex characters (its RunnerQueue is `r<id>`). */
function newRunnerId(): string {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 16);
}

const tooManyRunners = (most: number): HttpError =>
  new HttpError({
    status: 422,
    type: "too_many_runners",
    message:
      "This account has " +
      String(most) +
      " runners, as many as one account may on this githost: remove one first, or ask a site " +
      "administrator to raise the limit",
  });

/** 422 when the account has as many computers as it may. */
function requireRoom(context: Account.Context): void {
  const most = CapsOps.capOf(context, "runners");
  if (RunnerSql.countLive(context.sql, context.entity.accountId) >= most)
    throw tooManyRunners(most);
}

/** GET /runners: the account's runners not removed, by name. */
async function listRunners(
  access: Account.ContextAccess,
  now: number,
): Promise<Runner.List> {
  await requireRunnerRole(access, "member");
  const { context } = access;
  const accountId = context.entity.accountId;
  const view = (runner: Runner.Val): Runner.View => Runner.viewOf(runner, now);
  return {
    runners: RunnerSql.listLive(context.sql, accountId).map(view),
    removed: RunnerSql.listRemoved(
      context.sql,
      accountId,
      now - Runner.REMOVED_SHOWN_MS,
    ).map(view),
    ...(CodespaceOps.seesCodespaces(access)
      ? inCodespacesOf(codespacesOf(context))
      : { codespaces: [], inCodespaces: null }),
  };
}

/** The codespaces a list shows, with how a start in them stands. */
const inCodespacesOf = (
  codespaces: readonly Runner.CodespaceEntry[],
): Pick<Runner.List, "codespaces" | "inCodespaces"> => ({
  codespaces,
  inCodespaces: InCodespaces.standing(codespaces),
});

/** Its person's own codespaces as places a start can go, by name (MAX_RUNNERS, two reads). */
function codespacesOf(context: Account.Context): Runner.CodespaceEntry[] {
  const { sql, entity } = context;
  const records = new Map(
    CodespaceSql.list(sql, {
      repoId: null,
      waiting: false,
      after: null,
      limit: Runner.MAX_RUNNERS,
    }).map((c) => [c.id, c] as const),
  );
  return RunnerSql.selectCodespaceLoads(sql, entity.accountId)
    .toSorted((a, b) => a.runner.name.localeCompare(b.runner.name))
    .flatMap(({ runner, live, placed }) => {
      const c = records.get(runner.id);
      // One that doesn't open, even for its person: nothing starts there.
      return c === undefined || Codespace.shutBy(c) !== undefined
        ? []
        : [
            {
              id: runner.id,
              name: runner.name,
              displayName: c.displayName,
              capacity: runner.capacity,
              live,
              placed,
              standingBy: c.standingBy,
              state: c.state,
              signedIn: c.signedIn,
            },
          ];
    });
}

/**
 * GET /runners/:id: one runner not removed. Where its credential was found is for its owners, who can
 * end it: to any other member it would say where a live one may be read.
 */
async function getRunner(
  access: Account.ContextAccess,
  id: string,
): Promise<Runner.Detail> {
  const { owner } = await requireRunnerPerson(access, "member");
  const { context } = access;
  const runner = RunnerSql.select(context.sql, {
    accountId: context.entity.accountId,
    id,
  });
  if (runner === undefined || runner.revokedAt !== null) throw noSuchRunner();
  return {
    ...Runner.viewOf(runner, Date.now()),
    keepUpdated: RunnerSql.selectKeepUpdated(context.sql, runner),
    keyFound: owner ? RunnerSql.selectKeyFound(context.sql, runner) : null,
  };
}

/**
 * POST /runner/link: a computer's socket opened or closed, as its RunnerQueue says. None removed since.
 * An organization's gone with agents on it, or back after that, its person hears (tellComputersPerson): the one who can
 * turn it on again (githost#229). A failure to tell them throws, so the queue it came by sends it again, and the
 * same word again tells them: one line however often, by its event (githost#858).
 */
async function linkRunner(
  access: Account.ContextAccess,
  message: Inbound.RunnerLinkMessage,
): Promise<void> {
  const { context } = access;
  const ref = { accountId: context.entity.accountId, id: message.runner };
  const kept = RunnerSql.link(context.sql, ref, {
    online: message.online,
    at: message.at,
  });
  const { stopped } = message;
  if (stopped === undefined) return;
  const runner = RunnerSql.select(context.sql, ref);
  const again =
    runner?.link?.at === message.at && runner.link.open === message.online;
  if (!kept && !again) return;
  // A person's computer or their own codespace: a container is its agent's, and never goes this way.
  if (runner === undefined || runner.kind === "container") return;
  await tellComputersPerson(access, runner, message.online, stopped);
}

/**
 * The person an organization's computer is looked after by, told that it went offline with agents on it, or that it's
 * back (3 calls at most): whoever added it, while they're still among its members, who can read its computers (1), the
 * rule runnerBack's page link follows (session-ops.ts): if that page narrows to owners, this moves with it. An agent is
 * named only where that person sees it on the computer's page: the organization's agents and their own. The rest are
 * counted. The logins from the directory (1), and one delivery (1), one line for the leaving, which its coming back
 * settles. Its queue doesn't know which agents were in a turn, so the line says only that they were on it. Of a
 * person's own computer or codespace that person hears from each agent it cut off (telling-ops.ts oweLost), as its
 * agents' makers do.
 */
async function tellComputersPerson(
  access: Account.ContextAccess,
  runner: Runner.Val,
  online: boolean,
  stopped: Inbound.RunnerLinkStopped,
): Promise<void> {
  const { context } = access;
  const { entity } = context;
  if (entity.type !== "Organization") return;
  const person = runner.createdBy;
  if (isAgentId(person)) return;
  const which = await standing(access, person);
  if (!which.members.includes(person)) return;
  const page =
    "/orgs/" +
    encodeURIComponent(entity.login) +
    "/settings/runners/" +
    encodeURIComponent(runner.id);
  const title = online
    ? runner.name + " is back online"
    : offlineLine(
        runner.name,
        stopped,
        (await namedByIds(context.directory, stopped.agents)).agents,
        [entity.accountId, person],
      );
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "deliver",
    aud: ["repo"],
    acting: { for: person },
    rid: access.rid,
  });
  await InboxClient.deliver(
    { InboxDomain: context.env.InboxDomain, token },
    { accountId: person },
    {
      event:
        (online ? "computer-back:" : "computer-offline:") +
        runner.id +
        ":" +
        String(stopped.leftAt),
      repo: null,
      subject: {
        type: "AccountNotice",
        id: "computer-offline:" + runner.id + ":" + String(stopped.leftAt),
        title,
        url: page,
      },
      reason: "account",
      involved: null,
      actor: null,
      retiredMentionId: null,
      watch: null,
      state: null,
      look: false,
      settled: online,
      admin: false,
      reach: null,
      at: Date.now(),
    },
  );
}

/**
 * "studio went offline with 2 agents on it: githost/round-44 and 1 you can't see. They go on when studio is back with
 * githost-runner running." `seers` are the owners whose agents its person sees: the organization's and their own.
 */
function offlineLine(
  name: string,
  stopped: Inbound.RunnerLinkStopped,
  agents: ReadonlyMap<
    number,
    { readonly login: string; readonly ownerId: number }
  >,
  seers: readonly number[],
): string {
  const seen = (ownerId: number): boolean => seers.includes(ownerId);
  const named = stopped.agents
    .map((id) => agents.get(id))
    .filter((a) => a !== undefined && seen(a.ownerId))
    .map((a) => a?.login ?? "");
  const hidden = stopped.agents.length - named.length;
  const more = stopped.count - stopped.agents.length;
  const parts = [
    ...named,
    ...(more > 0 ? [String(more) + " more"] : []),
    ...(hidden > 0 ? [String(hidden) + " you can't see"] : []),
  ];
  const list =
    parts.length === 1
      ? (parts[0] ?? "")
      : parts.slice(0, -1).join(", ") + " and " + (parts.at(-1) ?? "");
  const one = stopped.count === 1;
  return (
    name +
    " went offline with " +
    (one ? "1 agent" : String(stopped.count) + " agents") +
    " on it" +
    (named.length > 0 ? ": " + list : "") +
    ". " +
    (one ? "It goes" : "They go") +
    " on when " +
    name +
    " is back with githost-runner running."
  );
}

/** POST /runner/said: what a computer says of itself, as its RunnerQueue tells it. None removed since. */
function runnerSaid(
  access: Account.ContextAccess,
  message: Inbound.RunnerSaidMessage,
): void {
  const { context } = access;
  const ref = { accountId: context.entity.accountId, id: message.runner };
  RunnerSql.said(context.sql, ref, message);
}

/**
 * A container is its agent's, and a codespace is made, sized and deleted as one (codespace/): neither is
 * sized or removed as a computer is.
 */
function requireComputer(context: Account.Context, ref: Runner.Ref): void {
  const kind = RunnerSql.select(context.sql, ref)?.kind;
  if (kind === "codespace")
    throw invalid("This is a codespace: change or delete it as one");
  if (kind === "container")
    throw invalid(
      "This is the container githost runs an agent in: it's kept with its agent",
    );
}

/**
 * A runner an agent can be chosen for (PUT /places/:agentId): a computer of this account's not removed, or
 * a codespace of the one choosing (program#474), which is only ever its person's own. Another's codespace
 * is the same 404 as none, so its id tells nobody it's there; an agent's own container is a 422.
 */
function requirePlaceable(
  context: Account.Context,
  id: string,
  by: number,
): void {
  const runner = RunnerSql.select(context.sql, {
    accountId: context.entity.accountId,
    id,
  });
  if (runner === undefined || runner.revokedAt !== null) throw noSuchRunner();
  if (runner.kind === "codespace") {
    if (runner.createdBy !== by) throw noSuchRunner();
    return;
  }
  requireComputer(context, runner);
}

/** A name somebody gives a computer: as one it gives itself is kept (Join.said's rules), and never empty. */
function parseName(value: unknown): string {
  const name = typeof value === "string" ? Join.said(value) : "";
  if (name === "") throw invalid("Give it a name.");
  if (typeof value === "string" && value.trim().length > Runner.MAX_RUNNER_NAME)
    throw invalid(
      "A name is at most " + String(Runner.MAX_RUNNER_NAME) + " characters.",
    );
  return name;
}

/**
 * A name given to a computer finds that one alone: a start names a computer by it (namedIn), and "githost" and
 * "codespaces" mean githost's own machines there. `besides`: the computer it's for, null for one being added.
 */
function requireNameFree(
  context: Account.Context,
  name: string,
  besides: string | null,
): void {
  const same = name.toLowerCase();
  if (same === Runner.CONTAINER_RUNNER || same === Runner.CODESPACES_RUNNER)
    throw invalid(
      `The name "${name}" already means githost's own machines. Choose another name.`,
    );
  const taken = RunnerSql.listLive(context.sql, context.entity.accountId).some(
    (r) => r.id !== besides && r.name.trim().toLowerCase() === same,
  );
  if (taken)
    throw invalid(
      "There's already a computer called " + name + ". Choose another name.",
    );
}

/**
 * PATCH /runners/:id: a computer called something else on githost, by whoever may remove it. Its queue is told
 * in the same transaction (runner/renamed). The name it has already changes nothing and records nothing.
 */
async function renameRunner(
  access: Account.ContextAccess,
  id: string,
  name: string,
  now: number,
): Promise<Runner.View> {
  await requireRunnerRole(access, "owner");
  const { context } = access;
  const { accountId } = requireLiveOwner(context);
  const ref = { accountId, id };
  requireComputer(context, ref);
  const before = RunnerSql.select(context.sql, ref);
  if (before === undefined || before.revokedAt !== null) throw noSuchRunner();
  if (before.name === name) return Runner.viewOf(before, now);
  requireNameFree(context, name, id);
  AuditActs.byCaller(access, now, () => {
    RunnerSql.rename(context.sql, ref, name);
    queueRenamed(context, id);
    AuditSql.entry(context.sql, {
      what: "computer-name",
      who: null,
      on: { kind: "computer", id },
      before: { name: before.name },
      after: { name },
    });
  });
  const after = RunnerSql.select(context.sql, ref);
  if (after === undefined) throw noSuchRunner();
  return Runner.viewOf(after, now);
}

/**
 * The computer, where the caller may have its githost-runner replaced, now or by itself from now on: whoever added it,
 * as the person, in a browser or on a full credential, and never an agent of theirs. It's what runs on their
 * computer. Nothing is awaited after the computer is read, so what the caller does next is of the row as it stands.
 */
async function requireMayUpdate(
  access: Account.ContextAccess,
  id: string,
): Promise<Runner.Val> {
  AccountOps.requirePerson(access, "Updating a computer's githost-runner");
  const by = await requireRunnerRole(access, "member");
  requireLiveOwner(access.context);
  const runner = requireLiveComputer(access.context, id);
  if (by !== runner.createdBy)
    throw forbidden("Only whoever added a computer can update it from here");
  return runner;
}

/**
 * PUT /runners/:id/keep-updated: a computer keeps its githost-runner up to date by itself, or no longer. Turned on by
 * whoever may update it now (requireMayUpdate). Turned off by them or by an owner of the organization whose computer
 * it is, who could remove it: that only narrows. In its owner's audit log, unless it was so already.
 */
async function keepUpdated(
  access: Account.ContextAccess,
  id: string,
  on: boolean,
  now: number,
): Promise<void> {
  const { context } = access;
  const runner = on
    ? await requireMayUpdate(access, id)
    : await requireMayStopUpdates(access, id);
  const kept = RunnerSql.selectKeepUpdated(context.sql, runner);
  if ((kept !== null) === on) return;
  AuditActs.byCaller(access, now, () => {
    if (on)
      RunnerSql.setKeepUpdated(context.sql, runner, {
        by: runner.createdBy,
        at: now,
      });
    else RunnerSql.dropKeepUpdated(context.sql, runner);
    const said = { name: runner.name };
    AuditSql.entry(context.sql, {
      what: "computer-keep-updated",
      who: null,
      on: { kind: "computer", id },
      before: on ? null : said,
      after: on ? said : null,
    });
  });
}

/** The computer, where the caller may end its updating by itself: see keepUpdated. */
async function requireMayStopUpdates(
  access: Account.ContextAccess,
  id: string,
): Promise<Runner.Val> {
  AccountOps.requirePerson(access, "Changing how a computer is updated");
  const { id: by, owner } = await requireRunnerPerson(access, "member");
  requireLiveOwner(access.context);
  const runner = requireLiveComputer(access.context, id);
  if (!owner && by !== runner.createdBy)
    throw forbidden(
      "Only whoever added a computer, or an owner, can change how it's updated",
    );
  return runner;
}

/**
 * POST /runners/:id/update: whoever added a computer has it update its githost-runner (requireMayUpdate). The queue is
 * told first (1), so the log has only what was asked of the computer.
 */
async function updateRunner(
  access: Account.ContextAccess,
  id: string,
  now: number,
): Promise<void> {
  const { context } = access;
  const runner = await requireMayUpdate(access, id);
  const token = await signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "runner-update",
    aud: ["repo"],
    acting: { for: context.entity.accountId },
    rid: crypto.randomUUID(),
  });
  await RunnerQueueClient.askUpdate(
    { RunnerQueueDomain: context.env.RunnerQueueDomain, token },
    { runnerId: id },
  );
  AuditActs.byCaller(access, now, () =>
    AuditSql.entry(context.sql, {
      what: "computer-update",
      who: null,
      on: { kind: "computer", id },
      before: null,
      after: { name: runner.name },
    }),
  );
}

/** Queue telling a renamed computer's queue, now or after `scheduled`. */
function queueRenamed(
  context: Account.Context,
  runnerId: string,
  attempt?: number,
  scheduled?: number,
): void {
  const message: RunnerActor.RenamedMessage = {
    type: "runner/renamed",
    runnerId,
    ...(attempt === undefined ? {} : { attempt }),
  };
  QueueSql.enqueue(context.sql, message, {
    priority: Queue.PRIORITY_FOREGROUND,
    scheduled,
    failing: attempt === undefined ? undefined : true,
  });
}

/**
 * The runner/renamed message: the computer's RunnerQueue is told the name it has now (1), on a service seal from
 * auth (`runner-renamed`) acting for its owner. Never throws: a failure is tried again by a successor, with
 * runner/removed's backoff. A 404 too, since a queue still on the last release has no such route; after
 * Runner.RENAMED_TRIES it's a queue that isn't there, and is let go.
 */
async function tellName(
  context: Account.Context,
  message: RunnerActor.RenamedMessage,
): Promise<void> {
  const { runnerId, attempt = 0 } = message;
  const { accountId } = context.entity;
  const runner = RunnerSql.select(context.sql, { accountId, id: runnerId });
  if (runner === undefined || runner.revokedAt !== null) return;
  try {
    const token = await signService({
      keys: context.env.SERVICE_KEYS,
      purpose: "runner-renamed",
      aud: ["repo"],
      acting: { for: accountId },
      rid: crypto.randomUUID(),
    });
    await RunnerQueueClient.rename(
      { RunnerQueueDomain: context.env.RunnerQueueDomain, token },
      { runnerId },
      runner.name,
    );
    return;
  } catch (error) {
    const last =
      error instanceof HttpError &&
      error.status === 404 &&
      attempt + 1 >= Runner.RENAMED_TRIES;
    console.error(
      failureLine("runner/renamed: " + (last ? "let go" : "failed"), error),
    );
    if (last) return;
  }
  context.storage.transactionSync(() =>
    queueRenamed(
      context,
      runnerId,
      attempt + 1,
      Date.now() + Runner.removedRetryMs(attempt),
    ),
  );
}

/** DELETE /runners/:id: remove a runner; its credential stops at once. */
async function removeRunner(
  access: Account.ContextAccess,
  id: string,
  now: number,
): Promise<void> {
  await requireRunnerRole(access, "owner");
  const entity = requireLiveOwner(access.context);
  requireComputer(access.context, { accountId: entity.accountId, id });
  const runner = AuditActs.byCaller(access, now, () =>
    revokeRow(
      access.context,
      { accountId: entity.accountId, id },
      now,
      "owner",
    ),
  );
  if (runner === undefined) throw noSuchRunner();
}

/**
 * Revoke a live runner's row, and queue its RunnerQueue's revoke (runner/removed) in the same
 * transaction: every path that removes a runner comes through here, so its queue always hears of it,
 * whatever becomes of the caller that revokes the queue itself after. Undefined, and nothing queued,
 * when there's no such live runner. `codespace`: a codespace's, with why it's deleted, which its disk is
 * removed by, and what its person calls it, as the log then does.
 */
function revokeRow(
  context: Account.Context,
  ref: Runner.Ref,
  now: number,
  by: Runner.RevokedBy,
  codespace?: { readonly deleted: DeletedWhy; readonly called: string },
): Runner.Val | undefined {
  return context.storage.transactionSync(() => {
    const runner = RunnerSql.revoke(context.sql, ref, now, by);
    if (runner !== undefined) {
      RunnerSql.dropKeyFound(context.sql, ref);
      RunnerSql.dropKeepUpdated(context.sql, ref);
      PlaceSql.endRunner(context.sql, runner.id);
      queueRemoved(context, {
        runnerId: runner.id,
        deleted: codespace?.deleted,
      });
      // In its owner's audit log, as its adding is (join-ops.ts collect): the caller's act says who. With
      // none in force this throws, so no path removes a computer unrecorded.
      AuditSql.entry(context.sql, {
        what: "computer",
        who: null,
        on: { kind: "computer", id: runner.id },
        before: {
          name: codespace?.called ?? runner.name,
          kind: runner.kind,
          createdBy: runner.createdBy,
          madeWith: runner.madeWith,
          removedAs: by,
        },
        after: null,
      });
    }
    return runner;
  });
}

/**
 * A runners-end delivery (githost#549) from person `by`: the token computer `runnerId` was added with ends at `endsAt`,
 * now for a revoke. A computer keeps the earlier of its end and this one, so a later end never extends
 * it; one whose end has come is removed through revokeRow, as any removal is, so its queue closes its
 * socket. One not made yet is refused at its join, so a collect that's still asking the token's person
 * makes nothing. A computer added with another token, or none, is left as it is.
 */
function applyEnd(
  context: Account.Context,
  by: number,
  end: Runner.EndBody,
  now: number,
): void {
  const { accountId } = context.entity;
  const ref = { accountId, id: end.runnerId };
  context.storage.transactionSync(() => {
    const runner = RunnerSql.select(context.sql, ref);
    if (runner === undefined) {
      JoinSql.refuseRunner(context.sql, accountId, by, end.runnerId, now);
      return;
    }
    if (
      runner.createdBy !== by ||
      runner.madeWith !== end.tokenId ||
      runner.revokedAt !== null
    )
      return;
    if (end.endsAt <= now) {
      endRow(context, ref, now, "token");
      return;
    }
    if (runner.endsAt !== null && end.endsAt >= runner.endsAt) return;
    RunnerSql.setEnd(context.sql, ref, end.endsAt);
    queueEnds(context, ref.id, end.endsAt);
  });
}

/** Why nobody's act removed a computer, for its owner's audit log. */
const ENDED_WHY = {
  token: "token-ended",
  adder: "adder-gone",
  org: "org-deleted",
} as const;

/**
 * Remove a computer as its token's end, its adder's leaving or its organization's deletion says, through revokeRow,
 * under an act of nobody's that says which: it follows from that, which the token's or the organization's log has.
 */
function endRow(
  context: Account.Context,
  ref: Runner.Ref,
  now: number,
  by: keyof typeof ENDED_WHY,
): void {
  AuditActs.act(
    context,
    {
      actor: Audit.NOBODY,
      now,
      from: { act: null, why: ENDED_WHY[by] },
    },
    () => revokeRow(context, ref, now, by),
  );
}

/** Look at computer `runnerId` again at `at`, when it's due to end (runner/ends). */
function queueEnds(
  context: Account.Context,
  runnerId: string,
  at: number,
): void {
  const message: RunnerActor.EndsMessage = { type: "runner/ends", runnerId };
  QueueSql.enqueue(context.sql, message, {
    priority: Queue.PRIORITY_FOREGROUND,
    scheduled: at,
  });
}

/**
 * The runner/ends message: a computer whose end has come is removed (`token`). One whose end moved
 * later can't be (applyEnd keeps the earlier), and one already removed is left; a message for an end
 * that moved earlier finds it gone already.
 */
function endIfDue(
  context: Account.Context,
  message: RunnerActor.EndsMessage,
  now: number,
): void {
  const ref = { accountId: context.entity.accountId, id: message.runnerId };
  const runner = RunnerSql.select(context.sql, ref);
  if (runner === undefined || runner.endsAt === null || runner.endsAt > now)
    return;
  endRow(context, ref, now, "token");
}

/**
 * The computers `memberId` added here end (`adder`), a page of them: they left this organization, are no
 * longer its owner, or their account ended, so they may no longer add one here, and what they added
 * goes with that, signed in or by token alike (githost#549). Whether there may be more.
 */
function endAddedBy(
  context: Account.Context,
  added: { readonly memberId: number; readonly at: number },
  now: number,
): boolean {
  const { accountId } = context.entity;
  const ids = RunnerSql.listAddedBy(
    context.sql,
    accountId,
    added.memberId,
    added.at + ADDED_CLOCKS_APART_MS,
    Runner.ENDED_PAGE,
  );
  for (const id of ids) endRow(context, { accountId, id }, now, "adder");
  return ids.length === Runner.ENDED_PAGE;
}

/**
 * How far past a change of standing, by its Tenant's clock, a computer added here may read by this
 * object's clock and still have been added before it: 10 s, as for tokens (CredentialOps).
 */
const ADDED_CLOCKS_APART_MS = 10_000;

/**
 * Whoever added computers here may no longer add one since `at`: what they added by then ends, on this
 * account's queue (runner/added-by), queued in the same transaction as whatever said so. One they add
 * after, once they may again, stays.
 */
function endAddedByLater(
  context: Account.Context,
  memberId: number,
  at: number,
): void {
  const message: RunnerActor.AddedByMessage = {
    type: "runner/added-by",
    memberId,
    at,
  };
  QueueSql.enqueue(context.sql, message, {
    priority: Queue.PRIORITY_FOREGROUND,
  });
}

/** The runner/added-by message: a page, and the next queued while there may be more. */
function endAddedByStep(
  context: Account.Context,
  message: RunnerActor.AddedByMessage,
  now: number,
): void {
  context.storage.transactionSync(() => {
    if (endAddedBy(context, message, now))
      endAddedByLater(context, message.memberId, message.at);
  });
}

/**
 * In the act that deletes the organization: its computers are removed (`org`), a page a step (runner/org-gone), so none
 * waits for work that can't come, or keeps a credential that works again after a restore. Each stops its agents and
 * keeps their folders. A restore adds none back: somebody at each computer says yes to it again (githost#862).
 */
function endWithOrg(context: Account.Context): void {
  const message: RunnerActor.OrgGoneMessage = { type: "runner/org-gone" };
  QueueSql.ensure(context.sql, message, {
    priority: Queue.PRIORITY_FOREGROUND,
    scheduled: Date.now(),
  });
}

/** The runner/org-gone message: a page, and the next queued while there may be more. Restored meanwhile: nothing. */
function endWithOrgStep(context: Account.Context, now: number): void {
  const { sql, storage, entity } = context;
  const { accountId } = entity;
  if (DeletionSql.selectMark(sql, accountId) === undefined) return;
  storage.transactionSync(() => {
    const ids = RunnerSql.listLiveIds(sql, accountId, Runner.ENDED_PAGE);
    for (const id of ids) endRow(context, { accountId, id }, now, "org");
    if (ids.length === Runner.ENDED_PAGE) endWithOrg(context);
  });
}

/** Queue a removed runner's queue revoke, now or after `scheduled`. */
function queueRemoved(
  context: Account.Context,
  ref: Pick<RunnerActor.RemovedMessage, "runnerId" | "deleted">,
  attempt?: number,
  scheduled?: number,
): void {
  const message: RunnerActor.RemovedMessage = {
    type: "runner/removed",
    runnerId: ref.runnerId,
    ...(ref.deleted === undefined ? {} : { deleted: ref.deleted }),
    ...(attempt === undefined ? {} : { attempt }),
  };
  QueueSql.enqueue(context.sql, message, {
    priority: Queue.PRIORITY_FOREGROUND,
    scheduled,
    failing: attempt === undefined ? undefined : true,
  });
}

/**
 * The runner/removed message: revoke the removed runner's RunnerQueue (1), on a service seal from auth
 * (`runner-removed`) acting for this account, its owner. The revoke closes the computer's socket and
 * the queue hands it nothing more; it's idempotent, so a repeat is harmless. Never throws: a queue that
 * isn't there (404) has nothing to close; anything else is tried again by a successor, with backoff
 * up to Runner.REMOVED_RETRY_CAP_MS, until the queue has it.
 */
async function closeQueue(
  context: Account.Context,
  message: RunnerActor.RemovedMessage,
): Promise<void> {
  const { runnerId, deleted } = message;
  const ref = { runnerId };
  try {
    const token = await signService({
      keys: context.env.SERVICE_KEYS,
      purpose: "runner-removed",
      aud: ["repo"],
      acting: { for: context.entity.accountId },
      rid: crypto.randomUUID(),
    });
    await RunnerQueueClient.revoke(
      { RunnerQueueDomain: context.env.RunnerQueueDomain, token },
      ref,
      deleted === undefined ? undefined : { deleted },
    );
    return;
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) {
      console.error(failureLine("runner/removed: no queue to close", error));
      return;
    }
    console.error(failureLine("runner/removed: failed", error));
  }
  const attempt = message.attempt ?? 0;
  context.storage.transactionSync(() =>
    queueRemoved(
      context,
      { runnerId, deleted },
      attempt + 1,
      Date.now() + Runner.removedRetryMs(attempt),
    ),
  );
}

/** POST /runners/adder-gone: `memberId`, whom auth acts for, may no longer add a computer here. */
function adderGone(
  context: Account.Context,
  memberId: number,
  body: Runner.AdderGoneBody,
): void {
  if (context.entity.type !== "Organization")
    throw new HttpError({
      status: 422,
      type: "not-organization",
      message: "Only an organization's computers end with whoever added them",
    });
  context.storage.transactionSync(() =>
    endAddedByLater(context, memberId, body.at),
  );
}

/** Organizations runner/adder-gone tells a step: each one call, after the directory's page (1). */
const ADDER_GONE_PAGE = 8;

/** runner/adder-gone's subrequests at most. */
const ADDER_GONE_COST = 1 + ADDER_GONE_PAGE;

/** After a failed step, it's tried again this much later: 30 s. An organization that failed alone backs off from here. */
const ADDER_GONE_RETRY_MS = 30_000;

/**
 * The walk goes round once more this much later: an organization whose Tenant hadn't yet told the
 * directory its owners is missed the first time, and found once the copy has caught up. Telling one
 * twice changes nothing.
 */
const ADDER_GONE_AGAIN_MS = 3_600_000;

/**
 * A person's account was revoked at `at`: each organization they own (the directory's copy of its
 * owners) is told, a page at a time, so the computers they added there end (POST /runners/adder-gone),
 * and the walk goes round once more ADDER_GONE_AGAIN_MS later (`again`). Queued in the revoke's
 * transaction. Restoring them brings none back: they add them again.
 */
function adderGoneLater(
  context: Account.Context,
  at: number,
  { after, again }: { readonly after: number; readonly again: boolean } = {
    after: 0,
    again: false,
  },
  scheduled?: number,
  failing?: true,
): void {
  const message: RunnerActor.AdderGoneMessage = {
    type: "runner/adder-gone",
    at,
    after,
    again,
  };
  QueueSql.enqueue(context.sql, message, {
    priority: Queue.PRIORITY_BACKGROUND,
    scheduled,
    failing,
  });
}

/** Tell organization `orgId` that this person was revoked at `at` (1). One with no such object (404) has nothing to end. */
async function tellAdderGone(
  context: Account.Context,
  orgId: number,
  at: number,
  token: string,
): Promise<void> {
  try {
    await RunnerClient.adderGone(
      { AccountDomain: context.env.AccountDomain, token },
      { accountId: orgId },
      { at },
    );
  } catch (error) {
    if (!(error instanceof HttpError && error.status === 404)) throw error;
  }
}

const adderGoneSeal = (context: Account.Context): Promise<string> =>
  signService({
    keys: context.env.SERVICE_KEYS,
    purpose: "runners-adder-gone",
    aud: ["auth"],
    acting: { for: context.entity.accountId },
    rid: crypto.randomUUID(),
  });

/** Organization `orgId` is told again by itself, `attempt` failures in, so it holds up no other. */
function adderGoneOrgLater(
  context: Account.Context,
  message: Omit<RunnerActor.AdderGoneOrgMessage, "type">,
): void {
  QueueSql.enqueue<RunnerActor.AdderGoneOrgMessage>(
    context.sql,
    { type: "runner/adder-gone-org", ...message },
    {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled:
        Date.now() +
        Math.max(ADDER_GONE_RETRY_MS, Runner.removedRetryMs(message.attempt)),
      failing: true,
    },
  );
}

/**
 * The runner/adder-gone message: the directory's next page of the organizations this person owns (1),
 * and each told (1 each), on a service seal from auth (`runners-adder-gone`) acting for them. Never
 * throws. An organization that can't be told now is gone past, and told by itself later
 * (runner/adder-gone-org), so the ones after it aren't held up. Where the page itself can't be read,
 * it's read again later.
 */
async function adderGoneStep(
  context: Account.Context,
  { at, after, again }: RunnerActor.AdderGoneMessage,
): Promise<void> {
  const personId = context.entity.accountId;
  let told = after;
  try {
    const page = await ownedOrgs(
      context.directory,
      personId,
      after,
      ADDER_GONE_PAGE,
    );
    const token = await adderGoneSeal(context);
    for (const orgId of page.ids) {
      try {
        await tellAdderGone(context, orgId, at, token);
      } catch (error) {
        console.error(
          failureLine(
            `runner/adder-gone: an organization ${String(orgId)}`,
            error,
          ),
        );
        context.storage.transactionSync(() =>
          adderGoneOrgLater(context, { at, orgId, attempt: 0 }),
        );
      }
      told = orgId;
    }
    if (page.more)
      context.storage.transactionSync(() =>
        adderGoneLater(context, at, { after: told, again }),
      );
    else if (!again)
      context.storage.transactionSync(() =>
        adderGoneLater(
          context,
          at,
          { after: 0, again: true },
          Date.now() + ADDER_GONE_AGAIN_MS,
        ),
      );
  } catch (error) {
    console.error(
      failureLine(`runner/adder-gone: failed ${String(personId)}`, error),
    );
    context.storage.transactionSync(() =>
      adderGoneLater(
        context,
        at,
        { after: told, again },
        Date.now() + ADDER_GONE_RETRY_MS,
        true,
      ),
    );
  }
}

/** The runner/adder-gone-org message: the one organization told again (1). Never throws: a failure queues the next try. */
async function adderGoneOrgStep(
  context: Account.Context,
  { at, orgId, attempt }: RunnerActor.AdderGoneOrgMessage,
): Promise<void> {
  try {
    await tellAdderGone(context, orgId, at, await adderGoneSeal(context));
  } catch (error) {
    console.error(
      failureLine(`runner/adder-gone-org: failed ${String(orgId)}`, error),
    );
    context.storage.transactionSync(() =>
      adderGoneOrgLater(context, { at, orgId, attempt: attempt + 1 }),
    );
  }
}

/**
 * POST /runner/verify: a runner's credential to its seal. The credential's tail must name this
 * account, its hash a runner of this account's not removed, and the account be a person or an
 * organization not revoked; anything else is the one 401. The seal names the row's runner and this
 * account as its owner, whoever registered it.
 */
async function verifyRunner(
  access: Account.ContextAccess,
  credential: string,
  now: number,
): Promise<Runner.Verified> {
  const hash = await runnerHash(access.context, credential);
  return await sealLive(
    access,
    RunnerSql.selectByHash(access.context.sql, hash),
    now,
  );
}

/**
 * A runner credential's hash, when the credential could be one of this account's: a runner's (kind
 * `n`), of this version, its tail naming this account. The one 401 otherwise.
 */
async function runnerHash(
  context: Account.Context,
  credential: string,
): Promise<string> {
  const parsed = Credential.parse(credential);
  if (
    parsed === undefined ||
    parsed.kind !== "n" ||
    parsed.version !== Credential.VERSION ||
    parsed.accountId !== context.entity.accountId
  )
    throw badCredentials();
  return await Credential.hash(credential);
}

/**
 * POST /runner/leave: a computer removes itself (githostd's `leave`), on its credential and nothing
 * else, as no person's sign-in is asked. The credential is checked as verifyRunner checks it, and the
 * row its hash finds is revoked by that row's id in the same synchronous stretch as the lookup,
 * recording the computer itself as the remover. Only that runner ends; the owner's other runners go
 * on. Every refusal is verify's one 401, a revoked or retired owner's included, as sealLive's. The
 * runner's RunnerQueue is revoked by api after it, as after the owner's removal.
 */
async function leaveRunner(
  access: Account.ContextAccess,
  credential: string,
  now: number,
): Promise<void> {
  const { context } = access;
  const hash = await runnerHash(context, credential);
  // No await from here: the lookup and the revoke are one step.
  const runner = requireLiveRunner(
    context,
    RunnerSql.selectByHash(context.sql, hash),
    now,
  );
  // By nobody a seal names: the computer, on its own credential (`removedAs: "self"` says so).
  const left = AuditActs.act(context, { actor: Audit.NOBODY, now }, () =>
    revokeRow(context, runner, now, "self"),
  );
  if (left === undefined) throw badCredentials();
}

/** The computer whose credential hashes to `hash`, where it keeps itself up to date; the one 401 where it's no computer's. */
function requireKeeper(
  context: Account.Context,
  hash: string,
  now: number,
): Runner.Val | undefined {
  const runner = requireLiveRunner(
    context,
    RunnerSql.selectByHash(context.sql, hash),
    now,
  );
  // On only where whoever turned it on is the one who added the computer. Whether they're still in the organization
  // isn't asked: when they leave, their computers are taken off it (POST /runners/adder-gone).
  return RunnerSql.selectKeepUpdated(context.sql, runner)?.by ===
    runner.createdBy
    ? runner
    : undefined;
}

/**
 * POST /runner/next-version: the githost-runner a computer may update to by itself (githost#1182), or undefined. Found
 * by its credential and nothing else, as leaveRunner finds it, so none can ask as another. The version and its sum are
 * the signed list's (RunnerList.offered), read once (1), and only where the computer keeps itself up to date. The first
 * time each version is offered to it, that's in its owner's audit log, with who turned this on.
 */
async function nextVersion(
  access: Account.ContextAccess,
  credential: string,
  asks: Runner.Asks,
  now: number,
): Promise<Runner.Offer | undefined> {
  const { context } = access;
  const hash = await runnerHash(context, credential);
  if (requireKeeper(context, hash, now) === undefined) return undefined;
  const listed = RunnerList.offered(
    asks.version,
    await ReleaseOps.keptRunnerList(context.signin),
    now,
  );
  // It may have been removed, or this turned off, while the list was read. No await from here.
  const runner = requireKeeper(context, hash, now);
  if (listed === undefined || runner === undefined) return undefined;
  const sum = listed.files[RunnerList.archiveOf(listed.version, asks.target)];
  if (sum === undefined) return undefined;
  AuditActs.act(context, { actor: Audit.NOBODY, now }, () => {
    if (RunnerSql.setOffered(context.sql, runner, listed.version))
      AuditSql.entry(context.sql, {
        what: "computer-offered-update",
        who: { kind: "account", id: runner.createdBy },
        on: { kind: "computer", id: runner.id },
        before: null,
        after: { name: runner.name, version: listed.version },
      });
  });
  return { version: listed.version, sum };
}

/** The agent the engine's claim names, whose container is calling. */
function containerAgentOf(access: Account.ContextAccess): number {
  const { caller } = access;
  if (
    caller.kind !== "claims" ||
    caller.opened.iss !== "engine" ||
    caller.opened.claims.kind !== "service" ||
    caller.opened.claims.acting.kind !== "for"
  )
    throw badCredentials();
  return caller.opened.claims.acting.id;
}

/**
 * POST /runner/container: the engine's claim for one agent's container to that runner's seal. The
 * engine signs one for each call it passes on, so there's no credential to keep or to leak; what the
 * container may do is the row's, read here each time.
 */
async function verifyContainer(
  access: Account.ContextAccess,
  now: number,
): Promise<Runner.Verified> {
  const { context } = access;
  return await sealLive(
    access,
    RunnerSql.selectByAgent(
      context.sql,
      context.entity.accountId,
      containerAgentOf(access),
    ),
    now,
  );
}

/**
 * `runner`, if it isn't removed or past its end and its owner, this account, is a person or an
 * organization not revoked or retired; the one 401 otherwise. Synchronous: the account row is read
 * afresh here. One added with a person's own token on their own account is held to that token here, at
 * every use, since this object keeps it: revoked, it's refused at once. An organization's is in another
 * object's keeping, so its revocation arrives as a runners-end delivery (applyEnd), not here.
 */
function requireLiveRunner(
  context: Account.Context,
  runner: Runner.Val | undefined,
  now: number,
): Runner.Val {
  const entity = AccountSql.select(context.sql);
  if (
    entity === undefined ||
    entity.type === "Bot" ||
    entity.revokedAt !== null ||
    // A retired owner's runners stop with it, as its tokens do (credential-ops liveToken).
    entity.retiredAt !== null
  )
    throw badCredentials();
  context.entity = entity;
  if (
    runner === undefined ||
    runner.accountId !== entity.accountId ||
    runner.revokedAt !== null ||
    (runner.endsAt !== null && runner.endsAt <= now)
  )
    throw badCredentials();
  if (runner.madeWith !== null && runner.createdBy === entity.accountId) {
    const token = CredentialSql.select(context.sql, {
      accountId: entity.accountId,
      tokenId: runner.madeWith,
    });
    if (token === undefined || !Credential.isLive(token, now))
      throw badCredentials();
  }
  return runner;
}

/** `found`'s seal, if it isn't removed and its owner is live; the one 401 otherwise. */
async function sealLive(
  access: Account.ContextAccess,
  found: Runner.Val | undefined,
  now: number,
): Promise<Runner.Verified> {
  const { context } = access;
  const runner = requireLiveRunner(context, found, now);
  const entity = context.entity;
  const every =
    runner.link?.open === true ? Credential.TOUCH_MS : Runner.SEEN_MS;
  if (runner.lastUsedAt === null || now - runner.lastUsedAt > every)
    RunnerSql.touch(context.sql, runner, now);
  const seal = await CredentialOps.sealRunner(context, {
    runner: runner.id,
    owner: entity.accountId,
    rid: access.rid,
    now,
  });
  return {
    seal,
    runner: runner.id,
    ownerId: entity.accountId,
    createdBy: runner.createdBy,
  };
}

/**
 * An agent's container as the one its start goes to: its row, made the first time. Synchronous, so
 * two starts find one row.
 */
function pickContainer(
  context: Account.Context,
  body: Runner.PickBody,
  now: number,
): Runner.Placed {
  const { accountId, type } = context.entity;
  if (type === "Bot") throw forbidden("An agent holds no runners");
  const runner =
    RunnerSql.selectByAgent(context.sql, accountId, body.agentId) ??
    RunnerSql.insert(context.sql, {
      accountId,
      id: newRunnerId(),
      name: Runner.CONTAINER_NAME,
      kind: "container",
      capacity: 1,
      hash: null,
      agentId: body.agentId,
      createdBy: body.by,
      createdAt: now,
    });
  return Runner.pickedOf(
    { runner, shown: runner.name, live: 0, placed: 0 },
    now,
    {
      runnerId: runner.id,
      ownerType: type,
      name: runner.name,
    },
  );
}

/**
 * Whether the agent's model calls would have a credential, decided as api decides each one (runner-protocol.ts
 * claude()), so a start never says yes to an agent whose first call is refused: the owner's Codespaces secret that's
 * for this agent, and an organization's for where it works, as `works` says. One call, to the owner's keys object; where
 * an organization's is only for some repositories, a second, and what works-in.ts asks between them (at most 10). It not
 * answering is said as that, never as there being none.
 */
async function credentialFor(
  access: Account.ContextAccess,
  agentId: number,
  works: Runner.Works | undefined,
): Promise<{
  readonly has: boolean;
  /** It's for some of the organization's repositories only, and `works` was left out: a start is what finds out. */
  readonly byRepo?: true | undefined;
  /** With none: an organization's, for other repositories than where this agent works. */
  readonly notHere?: Runner.NotHere | undefined;
  /** The secret it's kept as. */
  readonly name?: string | undefined;
  /** With none: one kept that isn't for this agent. */
  readonly notChosen?: string | undefined;
  /** With none, nor one to choose: one its owner limited to other hosts or calls than messages to Claude. */
  readonly elsewhere?: string | undefined;
}> {
  const { context, rid } = access;
  const { accountId } = context.entity;
  const claimFor = (id: number) =>
    signService({
      keys: context.env.SERVICE_KEYS,
      purpose: "codespaces-claude",
      aud: ["repo"],
      acting: { for: id },
      rid,
    });
  const token = await claimFor(accountId);
  const kept = (where: CodespacesClaude.RuntimeAt) =>
    CodespacesClaudeClient.kept(
      { KeysDomain: context.env.KeysDomain, token },
      { accountId },
      { agentId, at: where },
    );
  let secret: CodespacesClaude.RuntimeKept;
  let at: WorksIn.WorksIn | undefined;
  try {
    secret = await kept(
      context.entity.type === "Organization" ? "unsaid" : "anywhere",
    );
    if (secret.byRepo !== undefined && works !== undefined) {
      at = await WorksIn.worksIn(
        {
          RepoDomain: context.env.RepoDomain,
          TenantDomain: context.env.TenantDomain,
          directory: context.directory,
          token: await claimFor(agentId),
        },
        { homeId: accountId, ...works },
      );
      secret = await kept(WorksIn.toldTo(at, accountId));
    }
  } catch (error) {
    if (error instanceof HttpError && error.status < 500) throw error;
    throw new HttpError({
      status: 503,
      type: "unavailable",
      message:
        "githost couldn't check for a Claude credential for this agent, so it didn't start. Try again shortly",
    });
  }
  if (secret.byRepo !== undefined)
    return { has: true, byRepo: true, name: secret.byRepo };
  return {
    has: secret.kept,
    name: secret.name,
    notHere:
      secret.notHere === undefined || at === undefined
        ? undefined
        : {
            secret: secret.notHere,
            // Only its goal's is named: whoever starts it may not know the other.
            repo:
              at.repo !== null && at.byGoal
                ? at.repo.owner + "/" + at.repo.name
                : null,
            nowhere: at.repo === null,
          },
    notChosen: secret.notChosen,
    elsewhere: secret.elsewhere,
  };
}

/** The other places a waiting start names, at most. */
const MAX_OTHERS = 5;

/**
 * POST /runners/pick: the runner an owned agent's session goes to, at its owner. The caller is auth
 * `session` acting for that agent, and the agent is this owner's, made and not revoked (404
 * otherwise). A named runner is answered as it stands if it's here and not removed, and `by` may start
 * agents on it (Runner.mayStartOn): a computer takes whoever registered it, those on its list, and an
 * agent of this owner's whose own session runs on it. `githost` (CONTAINER_RUNNER) is the agent's
 * own container, when this instance runs them (AGENT_CONTAINERS) and there's a Claude credential for it
 * to run on (credentialFor), or a refusal saying why there's none.
 *
 * None named goes where the agent's next start does (nextPlace): on githost, its container; on a
 * computer, the one chosen, or the one its conversation is on, else the one `by`'s session runs on while
 * it has room, so helpers start beside the agent that starts them, else one of the owner's computers
 * `by` may start on (Runner.choose); or on a computer that `overflows`, which the start leaves for
 * githost if it's off or full. Nothing else sends an agent to githost, which spends its owner's money: not
 * a computer that's off, full, removed or closed to `by`. A person may still name another place for one
 * start. An agent may not, where a person chose, and may not name githost, or its person's codespaces,
 * where nobody did. In its person's codespaces (program#474), only those can answer (pickCodespace).
 */
async function pickPlace(
  access: Account.ContextAccess,
  body: Runner.PickBody,
  now: number,
): Promise<Runner.Placed> {
  const { caller, context } = access;
  if (
    caller.kind !== "claims" ||
    caller.opened.claims.kind !== "service" ||
    caller.opened.claims.acting.kind !== "for" ||
    caller.opened.claims.acting.id !== body.agentId
  )
    throw forbidden("A pick is for the agent the start acts for");
  // Asked only where the answer could be the container; a computer named runs on the Claude signed in there.
  const credential = mayUseContainer(
    context,
    body,
    isContained(context, body),
    now,
  )
    ? await credentialFor(access, body.agentId, body.works)
    : undefined;
  // Everything below is read after the await.
  const agent = AgentsSql.selectOwned(context.sql, body.agentId);
  if (agent === undefined || !agent.made || agent.revokedAt !== null)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Not an agent of this owner",
    });
  if (context.entity.revokedAt !== null || context.entity.retiredAt !== null)
    return { picked: false, why: "none" };
  return decide(context, body, isContained(context, body), credential, now, {
    container: () => pickContainer(context, body, now),
    offer: (id) => {
      offer(context, id, now);
    },
  });
}

/**
 * Before an agent is made to be started (POST /agents `start`): 422, in the start's own words, where that start would
 * have nowhere to go, so nothing is made for it (program#492). The new agent has no choice of its own yet, so what
 * holds is its maker's, `by`. Nothing is written and no codespace is woken. Whether a secret kept for chosen agents
 * will be this one's isn't known where the making names secrets, nor where it will work for an organization's that's for
 * some repositories: then the start itself says.
 */
async function requireSomewhere(
  access: Account.ContextAccess,
  by: { readonly id: number; readonly login: string },
  start: {
    readonly login: string;
    readonly runner: string | null;
    readonly secrets: boolean;
  },
  now: number,
): Promise<void> {
  const { context } = access;
  const body: Runner.PickBody = {
    agentId: by.id,
    by: by.id,
    runner: start.runner,
    asked: true,
  };
  // It has no container of its own yet: its maker's, named by its id, isn't one it can start in.
  const contained = start.runner === Runner.CONTAINER_RUNNER;
  // Asked as the owner, which is no agent: a secret for chosen agents is for none that isn't made yet.
  const kept = mayUseContainer(context, body, contained, now)
    ? await credentialFor(access, context.entity.accountId, undefined)
    : undefined;
  const credential =
    kept?.notChosen !== undefined && start.secrets
      ? { has: true, name: kept.notChosen }
      : kept;
  const picked = decide(context, body, contained, credential, now, {
    container: () => CONTAINER_TO_COME,
    offer: () => undefined,
  });
  if (!picked.picked)
    throw PickRefused.refused(picked, start.login, by.login, start.runner);
}

/** githost's container of an agent that isn't made yet, as a pick answers it. */
const CONTAINER_TO_COME: Runner.Placed = {
  picked: true,
  id: Runner.CONTAINER_RUNNER,
  name: Runner.CONTAINER_NAME,
  kind: "container",
  capacity: 1,
  live: 0,
  seenAt: null,
  online: false,
  cannotStart: null,
  container: null,
};

/** Whether the start names the agent's own container: `githost`, or a renewed session's by its id. */
const isContained = (
  context: Account.Context,
  { agentId, runner }: Runner.PickBody,
): boolean =>
  runner === Runner.CONTAINER_RUNNER ||
  (runner !== null &&
    RunnerSql.selectByAgent(context.sql, context.entity.accountId, agentId)
      ?.id === runner);

const goesToGithost = (to: Place.Choice | typeof Place.NO_COMPUTER): boolean =>
  to !== Place.NO_COMPUTER && Place.onGithost(to.place);

/** Whether the start could go to githost's container, on an instance that runs them. */
const mayUseContainer = (
  context: Account.Context,
  body: Runner.PickBody,
  contained: boolean,
  now: number,
): boolean =>
  Claude.containersOn(context.env.AGENT_CONTAINERS) &&
  (contained ||
    (body.runner === null &&
      goesToGithost(
        nextPlace(
          context,
          body.agentId,
          body.ran ?? null,
          body.by,
          body.start === undefined ? null : now,
        ).next,
      )));

/**
 * What pickRunner answers, once the credential is known. Synchronous. What it does on the way is `acts`'s: the
 * agent's container made, and a codespace asked up.
 */
function decide(
  context: Account.Context,
  body: Runner.PickBody,
  contained: boolean,
  credential: Awaited<ReturnType<typeof credentialFor>> | undefined,
  now: number,
  acts: {
    readonly container: () => Runner.Placed;
    readonly offer: (id: string) => void;
  },
): Runner.Placed {
  const { accountId } = context.entity;
  const { runner } = body;
  const {
    holds,
    next: to,
    ran,
    signedInOnly,
  } = nextPlace(
    context,
    body.agentId,
    body.ran ?? null,
    body.by,
    body.start === undefined ? null : now,
  );
  const container = credential?.has === true;
  const { every, loads, shut } = startLoads(context, signedInOnly);
  const loadOf = (id: string | null): Runner.Load | undefined =>
    every.find((load) => load.runner.id === id);
  // The computer a person chose; removing it ends the choice of it (revokeRow, PlaceSql.endRunner).
  const chosen = loadOf(holds?.runner ?? null);
  const beside = RunnerSql.selectPlacement(
    context.sql,
    accountId,
    body.by,
  )?.runnerId;
  const may = mayStart(context, body.by);
  // A codespace is only ever its person's own (selectCodespaceLoads, at this owner), so one they chose for
  // this agent, or its conversation is on, is where they put it: whoever wakes it, it goes back there.
  // A codespace has no list, so nobody else could be let in (program#474).
  const kept = (load: Runner.Load): boolean =>
    may(load) || load.runner.kind === "codespace";
  const namesCodespaces = runner === Runner.CODESPACES_RUNNER;
  const isCodespace = (load: Runner.Load): boolean =>
    load.runner.kind === "codespace";
  // A person may name another place for one start; an agent may not, so of those by the name it gives, only the
  // ones the choice allows are left to pick from: with none, it's told so, whether or not one has that name.
  const heldTo = isAgentId(body.by) && body.renews !== true ? holds : null;
  // Named where its conversation is, it goes back there whoever starts it; anywhere else is for the starter to use.
  const lets = runner !== null && runner === body.resumes ? kept : may;
  // Named by its id, or by its name.
  const matches = (runner === null ? [] : namedIn(every, runner)).filter(
    (load) =>
      heldTo === null ||
      (heldTo.place === "codespaces"
        ? isCodespace(load) && lets(load)
        : // One chosen that isn't here anymore is still the only one it's kept to.
          heldTo.runner === null ||
          (load === chosen && (lets(load) || !isCodespace(load)))),
  );
  const mayName = (at: Place.Choice): boolean => {
    if (contained) return Place.onGithost(at.place);
    if (namesCodespaces) return at.place === "codespaces";
    return at.place === "codespaces" || at.runner !== null
      ? matches.length > 0
      : Place.onComputer(at.place);
  };
  if (heldTo !== null && runner !== null && !mayName(heldTo))
    return {
      picked: false,
      why: "not-there",
      chosen: true,
      place: heldTo.place,
      // Which codespace is its person's alone to hear.
      name: chosen === undefined || isCodespace(chosen) ? null : chosen.shown,
    };
  // Kept to their codespaces since it began elsewhere: a renewal would begin a new conversation there again.
  if (
    body.renews === true &&
    holds?.place === "codespaces" &&
    !matches.some(isCodespace)
  )
    return { picked: false, why: "renews-outside" };
  // Nobody chose: an agent can't have githost's money spent on one that would go to a computer, nor its
  // person's codespaces woken for one.
  if (
    holds === null &&
    body.renews !== true &&
    isAgentId(body.by) &&
    (namesCodespaces || (contained && !goesToGithost(to)))
  )
    return {
      picked: false,
      why: "not-there",
      chosen: false,
      place: to === Place.NO_COMPUTER ? null : "computer",
      name: null,
    };
  if (
    namesCodespaces ||
    (runner === null && to !== Place.NO_COMPUTER && to.place === "codespaces")
  )
    return pickCodespace(context, body, every, now);
  const chosenShut =
    runner === null && chosen === undefined && holds !== null
      ? shutOf(shut, body, ({ runner: r }) => r.id === holds.runner)
      : undefined;
  if (runner === null && to === Place.NO_COMPUTER)
    return (
      chosenShut ?? {
        picked: false,
        why: "no-computer",
        chosen: holds !== null,
      }
    );
  // The one chosen can't be used now, as a codespace whose repository its person lost can't: never another.
  if (
    runner === null &&
    holds !== null &&
    holds.runner !== null &&
    chosen === undefined
  )
    return Place.onGithost(holds.place) && container
      ? acts.container()
      : (chosenShut ?? { picked: false, why: "no-computer", chosen: true });
  if (
    contained ||
    (runner === null && to !== Place.NO_COMPUTER && to.place === "githost")
  ) {
    if (container) {
      const picked = acts.container();
      // Its computer removed, with none left, and nobody chose: back on githost, and it says why.
      return picked.picked && !contained && holds === null && ran === "computer"
        ? { ...picked, moved: "removed" }
        : picked;
    }
    // Its first start, with neither a computer nor a credential: nowhere yet, whichever they set up.
    return !contained &&
      holds === null &&
      ran === null &&
      credential?.notHere === undefined &&
      credential?.notChosen === undefined &&
      credential?.elsewhere === undefined
      ? { picked: false, why: "none" }
      : noContainer(context, credential);
  }
  const one = (load: Runner.Load): Runner.Placed =>
    kept(load) ? Runner.pickedOf(load, now) : notAllowed(context, load.runner);
  // Its person starting an agent there themselves, just now: githost starting one again in their name
  // (a wake, going on after a stop, a move) isn't, nor is a mod's start or an agent's (program#474).
  const ownAct = (load: Runner.Load): boolean => isOwnAct(body, load);
  // Where else it could go now, for a start that would wait: said so its person can choose (githost#583).
  const withOthers = (at: Runner.Placed): Runner.Placed => {
    if (!at.picked || canTake(at)) return at;
    const others = every
      .filter(
        (load) =>
          load.runner.id !== at.id &&
          load.live < load.runner.capacity &&
          // Kept to their codespaces, it's never offered a computer.
          (holds?.place !== "codespaces" || load.runner.kind === "codespace") &&
          // A codespace that isn't up comes up for its person's start; a computer has to be on.
          (load.runner.kind === "codespace"
            ? load.runner.createdBy === body.by
            : may(load) &&
              Runner.isOnline(load.runner, now) &&
              Runner.cannotStartNow(load.runner) === null),
      )
      .slice(0, MAX_OTHERS)
      .map(({ runner: { id, kind }, shown }) => ({ id, name: shown, kind }));
    return { ...at, others };
  };
  if (runner !== null) {
    // A renewal stays where its session runs, which was its person's to say.
    const [named, ...more] = matches.filter(body.renews === true ? kept : lets);
    const [other] = matches.filter((load) => load.runner.kind !== "codespace");
    // Only others' by that name: refused as any computer they aren't allowed on. A codespace has no
    // list to be put on, and is nobody else's to know of, so one by that name is as none (program#474).
    if (named === undefined && other !== undefined)
      return notAllowed(context, other.runner);
    if (named === undefined) {
      const byName = new Set(
        namedIn(
          shut.map(({ load }) => load),
          runner,
        ),
      );
      const named = shutOf(shut, body, (load) => byName.has(load));
      if (named !== undefined) return named;
    }
    if (named === undefined)
      return {
        picked: false,
        why: "unknown",
        // A codespace not standing by too: naming it brings it up, where its person does.
        runners: every
          .filter(may)
          .map((l) => ({ id: l.runner.id, name: l.shown })),
      };
    if (more.length > 0)
      return {
        picked: false,
        why: "ambiguous",
        name: runner.trim(),
        ids: [named, ...more].map((l) => l.runner.id).toSorted(),
      };
    if (ownAct(named)) acts.offer(named.runner.id);
    return withOthers(
      heldIfStopped(context, body, named, Runner.pickedOf(named, now)),
    );
  }
  // The computer a person chose: a start waits for it, and says so at once.
  const conversation = loadOf(body.resumes ?? null);
  const home = loadOf(beside ?? null);
  const online = (load: Runner.Load): boolean =>
    Runner.isOnline(load.runner, now);
  const allowed = loads.filter(may);
  // Another computer the starter may use that's on and has room, for one whose own is offline (githost#237).
  const elsewhere = (): Runner.Placed | undefined => {
    const other = Runner.choose(allowed, now);
    return other.picked && canTake(other)
      ? { ...other, moved: "offline" }
      : undefined;
  };
  const pick = ((): Runner.Placed => {
    if (chosen !== undefined) return one(chosen);
    // The one its conversation is on, while it's there; gone, a new conversation on another goes on
    // with its role and goal sooner than this one waits for a computer that may not come back.
    if (conversation !== undefined)
      // A codespace asleep is woken by the start, not passed over for another (program#474).
      return !kept(conversation) ||
        online(conversation) ||
        conversation.runner.kind === "codespace"
        ? one(conversation)
        : (elsewhere() ?? one(conversation));
    // Beside the agent that starts it, while that computer is on, has room and can start one.
    const besideIt =
      home === undefined ? undefined : Runner.pickedOf(home, now);
    if (besideIt?.picked === true && canTake(besideIt)) return besideIt;
    // Refused as a computer they could be put on the list of; a codespace has none, so it's as no computer.
    const first = loads.find((load) => load.runner.kind !== "codespace");
    return allowed.length === 0 && first !== undefined
      ? notAllowed(context, first.runner)
      : Runner.choose(allowed, now);
  })();
  // On a computer or else on githost: with no computer, githost it is.
  const overflows = holds?.place === "computer-or-githost" && container;
  if (!pick.picked && pick.why === "none") {
    if (overflows) return acts.container();
    // No computer either: the secret they have, not "set one".
    if (
      credential?.notHere !== undefined ||
      credential?.notChosen !== undefined ||
      credential?.elsewhere !== undefined
    )
      return noContainer(context, credential);
  }
  // A start its person makes brings their own codespace up, by the place they chose or the conversation it
  // holds as much as by its name; anyone else's waits for them (program#474).
  const at = pick.picked ? loadOf(pick.id) : undefined;
  if (at !== undefined && ownAct(at)) acts.offer(at.runner.id);
  if (pick.picked && overflows) return { ...pick, overflows };
  return withOthers(
    at === undefined ? pick : heldIfStopped(context, body, at, pick),
  );
}

/**
 * Whether the place chosen for the agent, if any, allows `runner`, where its session is. One that's no place now, as a
 * codespace that's shut, isn't: it goes on nowhere there, and is to be stopped first.
 */
function stillAllowed(
  context: Account.Context,
  body: Runner.PickBody,
): boolean {
  const { holds } = nextPlace(context, body.agentId, body.ran ?? null, body.by);
  if (isContained(context, body))
    return holds === null || Place.onGithost(holds.place);
  const at = startLoads(context).every.find(
    (load) => load.runner.id === body.runner,
  );
  if (at === undefined) return false;
  if (holds === null) return true;
  if (holds.place === "codespaces") return at.runner.kind === "codespace";
  return (
    Place.onComputer(holds.place) &&
    (holds.runner === null || holds.runner === body.runner)
  );
}

/**
 * Where the start goes (`pickPlace`), and whether the codespace it leaves was one its person had stopped: read
 * first, since a start of theirs that names that codespace brings it up.
 */
async function pickRunner(
  access: Account.ContextAccess,
  body: Runner.PickBody,
  now: number,
): Promise<Runner.Picked> {
  const { context } = access;
  const { sql } = context;
  const from = body.resumes ?? null;
  const stoppedIn =
    from !== null && CodespaceSql.selectStopped(sql).has(from)
      ? CodespaceSql.selectNamed(sql, from)
      : undefined;
  if (
    (body.leaves === true && stoppedIn === undefined) ||
    (body.stays === true && !stillAllowed(access.context, body))
  )
    return { picked: false, why: "live" };
  const { start } = body;
  // Kept before what there is to run on is read, so a key saved while it's being read finds the start waiting.
  if (start?.agentId === body.agentId) WaitingStartSql.put(sql, start);
  const pick = await pickPlace(access, body, now);
  if (!pick.picked) {
    if (start === undefined) return pick;
    if (Runner.isNowhere(pick) && context.entity.revokedAt === null) {
      WaitingStartQueue.say(context, true);
      const signInAt = signInAtOf(context, body, now);
      return {
        ...pick,
        startWaits: true,
        ...(signInAt === undefined ? {} : { signInAt }),
      };
    }
    WaitingStartSql.end(sql, body.agentId, start.key, start.at);
    WaitingStartQueue.say(context, false);
    return pick;
  }
  // It starts, whatever asked: everything written to it is in its Inbox.
  WaitingStartSql.end(sql, body.agentId, null, null);
  WaitingStartQueue.say(context, false);
  const codespace =
    pick.kind === "codespace"
      ? CodespaceSql.selectById(sql, pick.id)
      : undefined;
  return {
    ...pick,
    ...(stoppedIn === undefined ? {} : { stoppedIn }),
    ...(codespace === undefined
      ? {}
      : {
          ...(isAsleep(codespace.state) ? { asleep: true } : {}),
          codespace: { name: codespace.name, signedIn: codespace.signedIn },
        }),
  };
}

/**
 * Where its person could sign in to Claude for the start that waits: a codespace of theirs where agents may work. Which
 * codespaces they have is theirs alone to hear. One whose place somebody chose waits for that place instead.
 */
function signInAtOf(
  context: Account.Context,
  body: Runner.PickBody,
  now: number,
): string | undefined {
  if (body.by !== context.entity.accountId) return undefined;
  if (
    !nextPlace(context, body.agentId, body.ran ?? null, body.by, now)
      .signedInOnly
  )
    return undefined;
  return codespacesOf(context).find(
    // Nobody can sign in where it couldn't start.
    (c) => c.standingBy && c.signedIn !== true && c.state !== "Failed",
  )?.displayName;
}

/** Whether a codespace isn't up, as its queue judges it (repo's MachineOps.isDown). */
const isAsleep = (state: Codespace.Val["state"]): boolean =>
  state === "Shutdown" || state === "Failed" || state === "Queued";

/** Whether a computer picked can take a start now: it's on, has room, and says nothing stops every agent there. */
const canTake = (
  at: Extract<Runner.Placed, { readonly picked: true }>,
): boolean => at.online && at.live < at.capacity && at.cannotStart === null;

/** Whether this start is a codespace's person starting an agent there themselves, just now. */
function isOwnAct(body: Runner.PickBody, load: Runner.Load): boolean {
  return (
    body.asked === true &&
    load.runner.kind === "codespace" &&
    load.runner.createdBy === body.by
  );
}

/**
 * `pick` at `load`, saying it waits where that's a codespace its person stopped: only their own act lets an
 * agent go on there (program#474), so whoever else starts one hears that it waits for them.
 */
function heldIfStopped(
  context: Account.Context,
  body: Runner.PickBody,
  load: Runner.Load,
  pick: Runner.Placed,
): Runner.Placed {
  return pick.picked &&
    load.runner.kind === "codespace" &&
    !isOwnAct(body, load) &&
    CodespaceSql.selectStopped(context.sql).has(load.runner.id)
    ? { ...pick, waits: "stopped" }
    : pick;
}

/**
 * An agent's start in its person's codespaces (program#474): the one its conversation is in, else the one
 * InCodespaces ranks first, whoever starts it, since the person said it runs there. Only this owner's own
 * codespaces are looked at, so nothing here can answer with a computer or with githost's containers. It never
 * brings up one its person stopped agents in. Which codespace is told to that person alone.
 */
function pickCodespace(
  context: Account.Context,
  body: Runner.PickBody,
  every: readonly Runner.Load[],
  now: number,
): Runner.Placed {
  const { accountId } = context.entity;
  const own = body.by === accountId;
  // Somebody else's codespaces are nobody's to name: only that person's choice sends an agent there.
  if (body.runner !== null && !own && !isAgentId(body.by))
    return { picked: false, why: "no-codespace", name: null };
  const codespaces = codespacesOf(context);
  const conversation = body.resumes ?? null;
  const asked = own && body.asked === true;
  const to = InCodespaces.forAgent(
    codespaces,
    conversation,
    asked,
    // One its person stopped holds what they don't start themselves, so it goes to another where there is one.
    asked ? undefined : CodespaceSql.selectStopped(context.sql),
  );
  if (to.state === "none")
    return { picked: false, why: "no-codespace", name: null };
  // One its conversation is in waits for its person; nowhere else is there one to wait in.
  if (to.state === "not-standing-by" && !to.back)
    return {
      picked: false,
      why: "no-codespace",
      name: own ? to.at.displayName : null,
    };
  const load = every.find((l) => l.runner.id === to.at.id);
  if (load === undefined)
    return { picked: false, why: "no-codespace", name: null };
  // Its conversation is on a computer that's offline: it begins a new one here, and says why (githost#237).
  const left = every.find((l) => l.runner.id === conversation)?.runner;
  const moved =
    left !== undefined &&
    left.kind !== "codespace" &&
    !Runner.isOnline(left, now);
  const picked = Runner.pickedOf(load, now);
  if (!picked.picked) return picked;
  // Somebody still has to sign in, or let agents work there, before being stopped matters.
  const held =
    to.state === "ready" || to.state === "full"
      ? heldIfStopped(context, body, load, picked)
      : picked;
  const waits =
    (held.picked ? held.waits : undefined) ??
    (to.state === "ready" ? undefined : to.state);
  const others = codespaces
    .filter(
      (c) => c.id !== to.at.id && InCodespaces.standing([c]).state === "ready",
    )
    .slice(0, MAX_OTHERS)
    .map(({ id, displayName }) => ({
      id,
      name: displayName,
      kind: "codespace" as const,
    }));
  return {
    ...picked,
    ...(waits !== undefined
      ? { waits }
      : to.state === "ready"
        ? { wakes: to.wakes }
        : {}),
    ...(waits !== undefined && own ? { others } : {}),
    ...(moved ? { moved: "offline" as const } : {}),
  };
}

/**
 * Its person started an agent on their own codespace, by naming it, choosing it as the agent's place or
 * waking its conversation: it comes up and stands by, as their "Let agents work here" would, and the start
 * waits there meanwhile (program#474). Starting one there themselves is saying so, even after they stopped it. It's brought up as their Start does (codespace-act-ops `askUp`), its month's limit the queue's to refuse (`hear`). A few rows.
 */
function offer(context: Account.Context, id: string, now: number): void {
  const { sql, storage } = context;
  storage.transactionSync(() => {
    const c = CodespaceSql.selectById(sql, id);
    if (c === undefined || c.standingBy) return;
    CodespaceActOps.askUp(context, c, { standing: true }, now);
  });
}

/** What `ran` says, as this owner's record has it: which kind of runner it was, for a session that doesn't. */
function ranOn(
  context: Account.Context,
  agentId: number,
  ran: Runner.LastRan | null,
): Place.Ran | null {
  if (ran === null) return null;
  if (ran.onGithost !== null) return ran.onGithost ? "githost" : "computer";
  const { accountId } = context.entity;
  return RunnerSql.selectByAgent(context.sql, accountId, agentId)?.id ===
    ran.runner
    ? "githost"
    : "computer";
}

/** Whether the agent's live session runs in its container here. */
function worksOnGithost(context: Account.Context, agentId: number): boolean {
  const { sql, entity } = context;
  const { accountId } = entity;
  const at = RunnerSql.selectPlacement(sql, accountId, agentId)?.runnerId;
  return (
    at !== undefined &&
    RunnerSql.selectByAgent(sql, accountId, agentId)?.id === at
  );
}

/** Which places `by` may start agents on, one of `loads` at a time. */
function mayStart(
  context: Account.Context,
  by: number,
): (load: Runner.Load) => boolean {
  const { sql, entity } = context;
  const beside = RunnerSql.selectPlacement(sql, entity.accountId, by)?.runnerId;
  const listed = RunnerSql.selectAllowedRunners(sql, entity.accountId, by);
  return (load) =>
    Runner.mayStartOn(load.runner, by, (id) => listed.has(id), beside);
}

/** Whether no computer is connected, or one that `by` may use can take a start now. */
function freeOrNoComputer(
  context: Account.Context,
  by: number,
  now: number,
): boolean {
  const computers = RunnerSql.selectLoads(
    context.sql,
    context.entity.accountId,
  );
  if (computers.length === 0) return true;
  const may = mayStart(context, by);
  return computers.some((load) => {
    const at = Runner.pickedOf(load, now);
    return at.picked && canTake(at) && may(load);
  });
}

/**
 * Where an agent's next start goes, at its owner: what's chosen, where it last ran, and whether there's a
 * computer (Place.nextOf). A start's pick and GET /places/:agentId both ask here.
 */
function nextPlace(
  context: Account.Context,
  agentId: number,
  last: Runner.LastRan | null,
  /** Who starts it; null where nobody is about to, as on its page. */
  by: number | null,
  /** When it's asked, for a start that waits for a way to run where there's none (Runner.PickBody `start`); null: it doesn't. */
  waitsFrom: number | null = null,
): {
  readonly holds: Place.Choice | null;
  readonly ran: Place.Ran | null;
  readonly next: Place.Choice | typeof Place.NO_COMPUTER;
  /** A codespace counts for this start only once Claude is signed in there. */
  readonly signedInOnly: boolean;
} {
  // By its kind alone: one that can't be used now is still a codespace, and never becomes a computer.
  const holds = Place.holds(
    PlaceSql.selectUp(context.sql, agentId),
    (id) =>
      RunnerSql.select(context.sql, {
        accountId: context.entity.accountId,
        id,
      })?.kind === "codespace",
  );
  const ran = ranOn(context, agentId, last);
  // Held in a codespace nobody has signed in to Claude in, a first start would miss the key or computer that comes
  // instead, and be lost with the codespace. So it waits here, and the sign-in is one more way to run (githost#870).
  // With only computers that can't take it now, it would wait at one of those and miss the sign-in, so it's held in the
  // codespace all the same.
  const signedInOnly =
    waitsFrom !== null &&
    by !== null &&
    holds === null &&
    ran === null &&
    freeOrNoComputer(context, by, waitsFrom);
  const { every, loads } = startLoads(context, signedInOnly);
  // One chosen counts alone: a codespace of theirs is there while they have it, standing by or not, and a start
  // goes there and waits, or brings it up when its person asks (program#474).
  const chosen = holds?.runner ?? null;
  const computers =
    chosen === null
      ? loads.length > 0
      : every.some((load) => load.runner.id === chosen);
  return {
    holds,
    ran,
    signedInOnly,
    next: Place.nextOf({
      holds,
      ran,
      besideGithost:
        by !== null && isAgentId(by) && worksOnGithost(context, by),
      computers,
    }),
  };
}

/**
 * The computers a start can go to, with how many agents each has at work. A person's own codespace is a
 * computer of theirs (program#474): `every` has each, for a start that names one, or the conversation or
 * choice it holds, which goes there and waits for it to stand by. `loads` leaves out those its person
 * hasn't offered (not standing by), for a start that names none, so it never waits somewhere they didn't
 * say agents may work, and with `signedInOnly` those where nobody is signed in to Claude, as far as they've said. `shut` has the codespaces that are no place now, for a start that names one to say why.
 */
function startLoads(
  context: Account.Context,
  signedInOnly = false,
): {
  readonly every: readonly Runner.Load[];
  readonly loads: readonly Runner.Load[];
  readonly shut: readonly ShutLoad[];
} {
  const { sql, entity } = context;
  // One whose person's access to its repository has ended, or that's locked, isn't a place: it doesn't open, and
  // doesn't come up (program#474).
  const records = new Map(
    RunnerSql.selectCodespaceLoads(sql, entity.accountId).map(
      (load) => [load, CodespaceSql.selectById(sql, load.runner.id)] as const,
    ),
  );
  const open = [...records].flatMap(([load, c]) =>
    c === undefined || Codespace.shutBy(c) !== undefined
      ? []
      : [
          {
            load: { ...load, shown: c.displayName },
            offered: c.standingBy && (!signedInOnly || c.signedIn === true),
          },
        ],
  );
  const codespaces = open.map(({ load }) => load);
  const offered = open.flatMap(({ load, offered }) => (offered ? [load] : []));
  const computers = RunnerSql.selectLoads(sql, entity.accountId);
  return {
    every: [...computers, ...codespaces],
    loads: [...computers, ...offered],
    shut: [...records].flatMap(([load, c]) => {
      const why = c === undefined ? undefined : Codespace.shutBy(c);
      return c === undefined || why === undefined
        ? []
        : [{ load: { ...load, shown: c.displayName }, why }];
    }),
  };
}

/** A codespace that's shut to its person, and why. */
interface ShutLoad {
  readonly load: Runner.Load;
  readonly why: CodespaceShut;
}

/** The refusal of a start where `is` finds a codespace that's shut, said to its person alone, as they start it: what githost or a mod starts in their name is answered where others read it (githost#851). */
function shutOf(
  shut: readonly ShutLoad[],
  body: Runner.PickBody,
  is: (load: Runner.Load) => boolean,
): Runner.Placed | undefined {
  const found = shut.find(({ load }) => isOwnAct(body, load) && is(load));
  return found === undefined
    ? undefined
    : { picked: false, why: "shut", name: found.load.shown, shut: found.why };
}

/**
 * The runners a start's name matches: the one with that id, else those with that name (trimmed, any
 * case), a codespace by its display name as well as its whole one. With none, those that call themselves that,
 * so what was written before a computer was renamed still finds it (githost#928). Of those, only the ones the asker may
 * start on count: two or more are refused, saying which ids to choose from.
 */
function namedIn(
  loads: readonly Runner.Load[],
  runner: string,
): readonly Runner.Load[] {
  const byId = loads.find((load) => load.runner.id === runner);
  if (byId !== undefined) return [byId];
  const name = runner.trim().toLowerCase();
  const isIt = (known: string | null): boolean =>
    known?.trim().toLowerCase() === name;
  const called = loads.filter(
    (load) => isIt(load.runner.name) || isIt(load.shown),
  );
  return called.length > 0
    ? called
    : loads.filter((load) => isIt(load.runner.callsItself));
}

/** A start refused in githost's container, saying why; `credential` is undefined where this instance runs none. */
function noContainer(
  context: Account.Context,
  credential:
    | Pick<
        Awaited<ReturnType<typeof credentialFor>>,
        "notHere" | "notChosen" | "elsewhere"
      >
    | undefined,
): Runner.Placed {
  const because =
    credential === undefined
      ? { because: "off" as const }
      : credential.notHere !== undefined
        ? { because: "not-here" as const, ...credential.notHere }
        : credential.notChosen !== undefined
          ? { because: "not-chosen" as const, secret: credential.notChosen }
          : credential.elsewhere !== undefined
            ? { because: "elsewhere" as const, secret: credential.elsewhere }
            : { because: "no-key" as const };
  return {
    picked: false,
    why: "no-container",
    ...because,
    owner: context.entity.login,
    ownerType: context.entity.type === "Organization" ? "Organization" : "User",
  };
}

/** A start refused on a computer, saying whose it is and who can allow it. */
function notAllowed(
  context: Account.Context,
  runner: Runner.Val,
): Runner.Placed {
  const { login, type } = context.entity;
  return {
    picked: false,
    why: "not-allowed",
    name: runner.name,
    // An organization's is whoever registered it, whose login this object doesn't hold.
    owner: type === "Organization" ? null : login,
  };
}

/** A computer of this account's, not removed; 404 otherwise, and 422 for a container. */
function requireLiveComputer(context: Account.Context, id: string): Runner.Val {
  const runner = RunnerSql.select(context.sql, {
    accountId: context.entity.accountId,
    id,
  });
  if (runner === undefined || runner.revokedAt !== null) throw noSuchRunner();
  requireComputer(context, runner);
  return runner;
}

/** GET /runners/:id/allowed: who may start agents on a computer. Its readers are the runners'. */
async function listAllowed(
  access: Account.ContextAccess,
  id: string,
): Promise<Runner.AllowedList> {
  await requireRunnerRole(access, "member");
  const runner = requireLiveComputer(access.context, id);
  return {
    createdBy: runner.createdBy,
    allowed: RunnerSql.selectAllowed(access.context.sql, runner),
    on: LetIn.on(access.context.sql, runner),
  };
}

/**
 * GET /runners/:id/takes/:accountId, at the runner's owner: whether they may start agents on it, for the agent auth
 * acts for, one of this owner's that somebody is taking over while it works there (SessionOps.takesPerson). 404 where
 * the runner isn't here or was removed.
 */
function takes(
  access: Account.ContextAccess,
  id: string,
  accountId: number,
): Runner.Takes {
  const { caller, context } = access;
  const { sql } = context;
  const agentId =
    caller.kind === "claims" &&
    caller.opened.claims.kind === "service" &&
    caller.opened.claims.acting.kind === "for"
      ? caller.opened.claims.acting.id
      : undefined;
  if (
    agentId === undefined ||
    AgentsSql.selectOwned(sql, agentId) === undefined
  )
    throw forbidden("Asked for an agent of this owner's");
  const runner = RunnerSql.select(sql, {
    accountId: context.entity.accountId,
    id,
  });
  if (runner === undefined || runner.revokedAt !== null) throw noSuchRunner();
  return {
    takes: Runner.mayStartOn(
      runner,
      accountId,
      () => RunnerSql.isAllowed(sql, runner, accountId),
      undefined,
    ),
    name: runner.name,
  };
}

/**
 * Add someone to a computer's list, or take them off, in the caller's act: whoever is on it runs agents on that
 * computer, so its owner's audit log has each. One that changes nothing isn't recorded.
 */
function changeList(
  context: Account.Context,
  runner: Runner.Ref & { readonly name: string },
  change: Runner.AllowedChange,
): void {
  if (!RunnerSql.changeAllowed(context.sql, runner, change)) return;
  const on = { name: runner.name };
  AuditSql.entry(context.sql, {
    what: "computer-use",
    who: { kind: "account", id: change.allowedId },
    on: { kind: "computer", id: runner.id },
    before: change.change === "added" ? null : on,
    after: change.change === "added" ? on : null,
  });
}

/**
 * PUT and DELETE /runners/:id/allowed/:accountId: add someone to a computer's list, or take them off.
 * Adding is only for whoever registered it, whatever their role now, since it's their machine. Taking off is theirs too, or an
 * owner's of the organization whose computer it is, since it only narrows. What someone already
 * started there goes on: a stop ends it.
 */
async function changeAllowed(
  access: Account.ContextAccess,
  id: string,
  allowedId: number,
  change: "added" | "removed",
  now: number,
): Promise<Runner.AllowedList> {
  // Whoever registered it changes it, whatever their role at an organization now: it's their machine.
  // As a person, on a full credential, as for changing a runner. An organization's owner may take
  // someone off too, since that only narrows (a second Tenant call, only then).
  const by = await requireRunnerRole(access, "member");
  if (AccountOps.principalOf(access)?.kind !== "user")
    throw forbidden("Runners are changed by a person, not an agent");
  AccountOps.requireFullCredential(access);
  const { context } = access;
  const registeredBy = requireLiveComputer(context, id).createdBy;
  if (change === "removed" && by !== registeredBy)
    await requireRunnerRole(access, "owner");
  requireLiveOwner(context);
  const runner = requireLiveComputer(context, id);
  if (change === "added" && by !== runner.createdBy)
    throw forbidden(
      "Only whoever registered a computer lets others start agents on it",
    );
  if (allowedId === runner.createdBy)
    throw invalid(
      "Whoever registered a computer may always start agents on it",
    );
  AuditActs.byCaller(access, now, () => {
    if (
      change === "added" &&
      !RunnerSql.isAllowed(context.sql, runner, allowedId) &&
      RunnerSql.countAllowed(context.sql, runner) >= Runner.MAX_ALLOWED
    )
      throw invalid(
        "A computer lets at most " +
          String(Runner.MAX_ALLOWED) +
          " others start agents on it",
      );
    changeList(context, runner, { allowedId, change, changedBy: by, at: now });
  });
  return {
    createdBy: runner.createdBy,
    allowed: RunnerSql.selectAllowed(context.sql, runner),
    on: LetIn.on(context.sql, runner),
  };
}

export {
  MAX_RUNNER_ID,
  offlineLine,
  applyEnd,
  ADDER_GONE_COST,
  ADDER_GONE_PAGE,
  adderGone,
  adderGoneLater,
  adderGoneOrgStep,
  adderGoneStep,
  changeAllowed,
  changeList,
  closeQueue,
  endAddedBy,
  endAddedByLater,
  endAddedByStep,
  endIfDue,
  endWithOrg,
  endWithOrgStep,
  queueEnds,
  listAllowed,
  takes,
  containerAgentOf,
  credentialFor,
  getRunner,
  leaveRunner,
  nextVersion,
  listRunners,
  parsePickBody,
  nextPlace,
  newRunnerId,
  revokeRow,
  ownsNow,
  requireLiveOwner,
  requireRoom,
  pickRunner,
  codespacesOf,
  removeRunner,
  renameRunner,
  updateRunner,
  keepUpdated,
  parseName,
  requireNameFree,
  tellName,
  requireRunnerRole as requireRole,
  requireLiveComputer as requireComputer,
  requirePlaceable,
  requireSomewhere,
  verifyContainer,
  linkRunner,
  runnerSaid,
  verifyRunner,
};
