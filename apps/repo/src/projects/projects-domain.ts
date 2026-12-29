// The Project Domain's Durable Object (backend-domain): one Project, `p<id>` (projects.ts).
//
// Constructed explicitly, by its owner's Tenant (POST / under repo's `projects` seal), once the directory
// has numbered it: a guessed name reaches an object that answers 404 and keeps nothing. No queue: its
// alarm sends the audit log's copies and runs auto-archive. Each call is one transaction over its own
// rows, and what it reaches beyond them (the owner's Tenant, an item's Repo, the directory) it reaches in the request, a fixed number
// of times (projects-routes.ts).
import { failureLine } from "@githost/lib/failure-line";
import { alarmAt } from "@githost/lib/alarm-at";
import { DurableObject } from "cloudflare:workers";
import type { DurableObjectState, SqlStorage } from "@cloudflare/workers-types";
import {
  actsAsPerson,
  getAuthClaims,
  importIssuerKeys,
  requireService,
  type OpenedClaims,
} from "@githost/lib/claims";
import { principal } from "@githost/lib/route-table";
import { DIRECTORY_MIGRATIONS } from "@githost/directory/schema";
import * as DirectoryProjects from "@githost/directory/projects";
import { batch, reads, requestReads, type Reads } from "@githost/directory/d1";
import {
  MAX_LOOKUP,
  namedByIds,
  peopleQueries,
  reposByIdsQuery,
} from "@githost/directory/read";
import * as Audit from "@githost/lib/audit";
import { refusalOf } from "@githost/lib/keys-written";
import * as AuditSql from "@githost/lib/audit-sql";
import { HttpError } from "@githost/lib/http-error";
import { toHttpErrorResponse } from "@githost/lib/http-error-response";
import { Schema, type Migration } from "@githost/lib/migrate";
import type { Env } from "../cloudflare.ts";
import * as IssuesClient from "../issues/issues-client.ts";
import * as OrgRemoved from "../tenant/org-removed.ts";
import * as ProjectItemsClient from "../project-items/project-items-client.ts";
import { mintRepoSeal } from "../repo/mint.ts";
import * as RepoClient from "../repo/repo-client.ts";
import { matchRoute, requireAccepted, type Matched } from "../route-guard.ts";
import * as AlarmStuck from "@githost/lib/alarm-stuck";
import { tellStuck } from "@githost/directory/stuck";
import * as TenantClient from "../tenant/tenant-client.ts";
import { readObject } from "../tenant/tenant-parse.ts";
import * as Projects from "./projects.ts";
import * as ProjectsAudit from "./projects-audit.ts";
import * as ProjectsOps from "./projects-ops.ts";
import * as ProjectsParse from "./projects-parse.ts";
import { PROJECTS_ROUTES, underMcp } from "./projects-routes.ts";

/** The owner's Tenant constructing the Project (projects-routes.ts CONSTRUCT). */
const CONSTRUCT_SEAL = { iss: ["repo"], purpose: "projects" } as const;
import * as ProjectsSql from "./projects-sql.ts";
import { meterRows } from "@githost/lib/row-meter";
import { isNamed, noteUnnamed } from "@githost/lib/object-name";

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const noContent = (): Response => new Response(null, { status: 204 });

/** A Project nobody made: answered as one that isn't there, and nothing is written. */
const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

/**
 * The principal the claims name, as a Project shows a person; undefined for a stranger. Bare, or
 * under mcp's service claim on its seal (S(mcp, projects), projects-routes.ts underMcp).
 */
function callerOf(
  opened: OpenedClaims | undefined,
): Projects.ProjectPerson | undefined {
  const c = underMcp(opened)?.claims ?? opened?.claims;
  if (c === undefined) return undefined;
  if (c.kind === "user") return { id: c.id, login: c.login, type: "User" };
  if (c.kind === "agent") return { id: c.id, login: c.login, type: "Bot" };
  return undefined;
}

/** Whether a person makes the call themselves, at their full strength (lib's actsAsPerson). */
function isPerson(opened: OpenedClaims | undefined): boolean {
  const c = underMcp(opened)?.claims ?? opened?.claims;
  return c?.kind === "user" && actsAsPerson(c);
}

/** The reader's zone githost's web sent (Projects.ZONE_HEADER), when it's one this runtime knows. */
function zoneOf(request: Request): string | undefined {
  const zone = request.headers.get(Projects.ZONE_HEADER);
  if (zone === null || zone.length > 64 || !/^[A-Za-z0-9_+\-/]+$/.test(zone))
    return undefined;
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
    }).resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

/**
 * The caller's own seal, passed on to the Tenant and Repos it asks: the request's, or the one a
 * mcp's service claim acts on, so those Domains judge the caller as they would bare.
 */
const sealOf = (
  request: Request,
  opened: OpenedClaims | undefined,
): string | undefined =>
  underMcp(opened)?.seal ??
  /^Bearer (.+)$/i
    .exec(request.headers.get("Authorization") ?? "")?.[1]
    ?.trim();

/**
 * An issue's Repo, for its project-items routes: repo's own claim S(repo, project-items), on the
 * caller's seal, so the Repo reads the issue as the caller may.
 */
async function membershipAccess(
  env: Env,
  seal: string | undefined,
): Promise<ProjectItemsClient.Access> {
  if (seal === undefined)
    throw new HttpError({
      status: 401,
      type: "unauthenticated",
      message: "Sign in to change a Project",
    });
  return {
    RepoDomain: env.RepoDomain,
    token: await mintRepoSeal(env.SERVICE_KEYS, {
      sub: { kind: "service", purpose: "project-items", on: seal },
      rid: crypto.randomUUID(),
    }),
  };
}

/**
 * Another owner's answer for one caller's credential (Projects.OWNER_ANSWER_MS): the repositories it
 * was asked about, and those of them the caller reads.
 */
interface OwnerAnswer {
  readonly at: number;
  readonly asked: ReadonlySet<number>;
  readonly readable: ReadonlySet<number>;
}

/** Other owners' answers, remembered for this request's caller on its credential alone. */
interface Remembered {
  readonly get: (ownerId: number) => OwnerAnswer | undefined;
  readonly put: (
    ownerId: number,
    asked: readonly number[],
    readable: readonly number[],
  ) => void;
}

/**
 * The key a caller's remembered answers go by: its claims whole (who, the credential, a token's limits,
 * an agent's session and grant version), so one credential's never serve another's. A visitor's are
 * the same for every visitor.
 */
function callerKeyOf(opened: OpenedClaims | undefined): string {
  const c = underMcp(opened)?.claims ?? opened?.claims;
  return c === undefined ? "visitor" : JSON.stringify(c);
}

/**
 * `answers` for one caller: kept OWNER_ANSWER_MS from when the owner answered (reading doesn't extend
 * it; a new answer replaces it), at most MAX_OWNER_ANSWERS in all, the oldest dropped.
 */
function rememberedFor(
  answers: Map<string, OwnerAnswer>,
  caller: string,
): Remembered {
  const key = (ownerId: number) => caller + "\u0000" + String(ownerId);
  return {
    get: (ownerId) => {
      const k = key(ownerId);
      const a = answers.get(k);
      if (a === undefined) return undefined;
      const age = Date.now() - a.at;
      if (age >= 0 && age < Projects.OWNER_ANSWER_MS) return a;
      answers.delete(k);
      return undefined;
    },
    put: (ownerId, asked, readable) => {
      const k = key(ownerId);
      answers.delete(k);
      answers.set(k, {
        at: Date.now(),
        asked: new Set(asked),
        readable: new Set(readable),
      });
      for (const oldest of answers.keys()) {
        if (answers.size <= Projects.MAX_OWNER_ANSWERS) break;
        answers.delete(oldest);
      }
    },
  };
}

/**
 * The caller's standing with the Project's owner, and which of `repos` it reads, each answered by its
 * own owner's Tenant, since a Tenant reads only its own repositories: the directory says whose each is
 * (1, one batch), then the Project's owner's Tenant is asked, always fresh, and of the others, those
 * whose remembered answer covers all their repositories here count as it says, and the next ones,
 * those with the most of them, are asked at once: MAX_OWNERS_ASKED - 1 for a read, and remembered
 * only by a `round` (Projects.OwnersAsk: `check`, or a `whole` read with owners left), MAX_OWNERS_ASKED. Any other read remembers nothing, so a role given
 * or taken shows on the next page unless the caller checked that owner in the last OWNER_ANSWER_MS. A Tenant's answer counts only for
 * its own repositories. The rest are `unasked`, and `left` counts their owners; one the directory
 * doesn't have (gone) is neither. The same directory batch names `people` as they are now: the
 * items' people by id, and a filter's logins, an old one resolving.
 */
async function standingOf(
  env: Env,
  seal: string | undefined,
  directory: Reads,
  remembered: Remembered,
  ownerId: number,
  repos: readonly number[],
  how: Projects.OwnersAsk,
  teams: readonly number[],
  people: Projects.PeopleAsk = { ids: [], logins: [] },
): Promise<Projects.StandingAnswer & Projects.OwnersAsked> {
  // The Project's teams go only to its owner's Tenant, whose teams they are.
  const ask = (tenantId: number, ids: readonly number[]) =>
    TenantClient.standingWith(
      { TenantDomain: env.TenantDomain, token: seal },
      { tenantId },
      ids,
      tenantId === ownerId ? teams : [],
    );
  const unique = [...new Set(repos)];
  // The people on the items, and those a filter names, in the same batch (githost#679).
  const asking = peopleQueries(
    [...new Set(people.ids)].slice(0, Projects.MAX_PEOPLE_NAMED),
    [...new Set(people.logins)].slice(0, Projects.MAX_FILTER_LOGINS),
  );
  const chunks: number[][] = [];
  for (let i = 0; i < unique.length; i += MAX_LOOKUP)
    chunks.push(unique.slice(i, i + MAX_LOOKUP));
  const named =
    chunks.length === 0 && people.ids.length === 0 && people.logins.length === 0
      ? undefined
      : await batch(directory, [
          ...asking.queries,
          ...chunks.map((c) => reposByIdsQuery(c)),
        ]);
  const [a, g, byLogin, agentsByLogin, ...repoRows] = named ?? [[], [], [], []];
  const names = asking.read([a, g, byLogin, agentsByLogin]);
  const said = {
    named: new Map([
      ...[...names.accounts].map(([id, x]): [number, string] => [id, x.login]),
      ...[...names.agents].map(([id, x]): [number, string] => [id, x.login]),
    ]),
    logins: names.logins,
  };
  if (unique.length === 0)
    return {
      ...(await ask(ownerId, [])),
      left: 0,
      owners: 0,
      addresses: new Map(),
      ...said,
    };
  const found = repoRows.flat();
  const byOwner = new Map<number, number[]>();
  for (const x of found)
    byOwner.set(x.owner_id, [...(byOwner.get(x.owner_id) ?? []), x.id]);
  const place = new Map(unique.map((id, i) => [id, i]));
  const firstOf = (ids: readonly number[]) =>
    Math.min(...ids.map((id) => place.get(id) ?? Infinity));
  const others = [...byOwner]
    .filter(([id]) => id !== ownerId)
    .sort(([a, x], [b, y]) =>
      how === "inOrder"
        ? firstOf(x) - firstOf(y)
        : y.length !== x.length
          ? y.length - x.length
          : a - b,
    );
  const known = new Map<number, OwnerAnswer>();
  for (const [id, ids] of others) {
    const a = remembered.get(id);
    if (a !== undefined && ids.every((r) => a.asked.has(r))) known.set(id, a);
  }
  const unknown = others.filter(([id]) => !known.has(id));
  const round = how === "whole" || how === "check";
  const asked = unknown.slice(
    0,
    round ? Projects.MAX_OWNERS_ASKED : Projects.MAX_OWNERS_ASKED - 1,
  );
  const rest = unknown.slice(asked.length);
  // A whole read that asks every owner at once needs no memory of them.
  const remember = how === "check" || (how === "whole" && rest.length > 0);
  const own = byOwner.get(ownerId) ?? [];
  // Another owner's Tenant failing leaves its repositories unasked; only the Project's owner's fails the read.
  const [mine, ...theirs] = await Promise.all([
    ask(ownerId, own),
    ...asked.map(([id, ids]) =>
      ask(id, ids).then(
        (answer) => {
          const readable = answer.readable.filter((r) => ids.includes(r));
          if (remember) remembered.put(id, ids, readable);
          return readable;
        },
        (e: unknown) => {
          console.error(
            failureLine(
              "an item owner's standing failed; its items are hidden",
              e,
            ),
          );
          return undefined;
        },
      ),
    ),
  ]);
  return {
    standing: mine.standing,
    cap: mine.cap,
    membersOnly: mine.membersOnly,
    teams: mine.teams,
    rolesEndedAt: mine.rolesEndedAt,
    readable: [
      ...mine.readable.filter((id) => own.includes(id)),
      ...others.flatMap(([id, ids]) => {
        const a = known.get(id);
        return a === undefined ? [] : ids.filter((r) => a.readable.has(r));
      }),
      ...theirs.flatMap((readable) => readable ?? []),
    ],
    unasked: [
      ...asked.flatMap(([, ids], i) => (theirs[i] === undefined ? ids : [])),
      ...rest.flatMap(([, ids]) => ids),
    ],
    left: rest.length,
    owners: others.length,
    addresses: new Map(
      found.map((x) => [x.id, { owner: x.owner, repo: x.name }]),
    ),
    ...said,
  };
}

/** The agent that made it; undefined where a person did. */
const makerOf = (p: Projects.ProjectVal): number | undefined =>
  p.creator.type === "Bot" ? p.creator.id : undefined;

/** What the directory's row says of the Project's own settings. */
const factsOf = (p: Projects.ProjectVal): DirectoryProjects.ProjectFacts => ({
  title: p.title,
  public: p.public,
  closed: p.closedAt !== null,
  shortDescription: p.shortDescription ?? undefined,
  readme: p.readme ?? undefined,
  template: p.template,
  makerId: makerOf(p),
});

/**
 * The ports one unit of work reaches through, on the caller's seal, reading the directory through
 * `directory`, the unit's Reads.
 */
function portsOf(
  env: Env,
  directory: Reads,
  seal: string | undefined,
  remembered: Remembered,
): ProjectsOps.ProjectPorts {
  const writer = { reads: directory, expected: DIRECTORY_MIGRATIONS };
  const repo = { RepoDomain: env.RepoDomain, token: seal };
  return {
    standing: (ownerId, repos, how, teams, people) =>
      standingOf(
        env,
        seal,
        directory,
        remembered,
        ownerId,
        repos,
        how,
        teams,
        people,
      ),
    checkOwners: async (ownerId, repos) => {
      const { left } = await standingOf(
        env,
        seal,
        directory,
        remembered,
        ownerId,
        repos,
        "check",
        [],
      );
      return { left };
    },
    issue: (repoId, number) => IssuesClient.get(repo, repoId, number),
    texts: async (repoId, numbers) =>
      (await IssuesClient.texts(repo, repoId, numbers)).texts,
    open: (repoId, issue) => IssuesClient.open(repo, repoId, issue),
    assign: (repoId, number, people, mode) =>
      IssuesClient.assign(repo, repoId, number, people, mode),
    makeProject: (ownerId, make) =>
      TenantClient.createProject(
        { TenantDomain: env.TenantDomain, token: seal },
        { tenantId: ownerId },
        make,
      ),
    joinMany: async (repoId, b) =>
      ProjectItemsClient.joinMany(await membershipAccess(env, seal), repoId, b),
    join: async (repoId, number, m) =>
      ProjectItemsClient.join(
        await membershipAccess(env, seal),
        repoId,
        number,
        m,
      ),
    autoAdd: async (repoId, projectId, on) =>
      ProjectItemsClient.autoAdd(
        await membershipAccess(env, seal),
        repoId,
        projectId,
        on,
      ),
    status: async (repoId, number, m) =>
      ProjectItemsClient.status(
        await membershipAccess(env, seal),
        repoId,
        number,
        m,
      ),
    statuses: async (repoId, projectId, items) =>
      ProjectItemsClient.statuses(
        await membershipAccess(env, seal),
        repoId,
        projectId,
        items,
      ),
    leave: async (repoId, number, projectId) =>
      ProjectItemsClient.leave(
        await membershipAccess(env, seal),
        repoId,
        number,
        projectId,
      ),
    agentsOf: async (ownerId, ids) => {
      const named = await namedByIds(directory, ids);
      return new Set(
        [...named.agents].flatMap(([id, a]) =>
          a.ownerId === ownerId ? [id] : [],
        ),
      );
    },
    agentsGone: async (ids) => {
      const named = await namedByIds(directory, ids);
      const gone = new Map<number, "retired" | "revoked">();
      for (const [id, a] of named.agents)
        if (a.retiredAt !== undefined) gone.set(id, "retired");
        else if (a.revoked) gone.set(id, "revoked");
      return gone;
    },
    rolesEnded: async (ownerId, ids) => {
      const { ended } = await TenantClient.rolesEnded(
        {
          TenantDomain: env.TenantDomain,
          token: await mintRepoSeal(env.SERVICE_KEYS, {
            sub: { kind: "service", purpose: "roles-ended", anonymous: true },
            rid: crypto.randomUUID(),
          }),
        },
        { tenantId: ownerId },
        ids,
      );
      return new Map(ended.map((e) => [e.accountId, e.at]));
    },
    rolesChanging: async (ownerId, change) =>
      TenantClient.rolesChanging(
        {
          TenantDomain: env.TenantDomain,
          token: await mintRepoSeal(env.SERVICE_KEYS, {
            sub: {
              kind: "service",
              purpose: "roles-changing",
              anonymous: true,
            },
            rid: crypto.randomUUID(),
          }),
        },
        { tenantId: ownerId },
        change,
      ),
    accounts: async (logins) => {
      const asking = peopleQueries([], logins);
      return asking.read(await batch(directory, asking.queries)).logins;
    },
    people: async (ids) => {
      const named = await namedByIds(directory, ids);
      return ids.flatMap((id): Projects.ProjectPerson[] => {
        const a = named.accounts.get(id);
        if (a !== undefined)
          return [
            {
              id,
              login: a.login,
              type:
                a.type === "Organization"
                  ? "Organization"
                  : a.type === "Bot"
                    ? "Bot"
                    : "User",
            },
          ];
        const g = named.agents.get(id);
        return g === undefined ? [] : [{ id, login: g.login, type: "Bot" }];
      });
    },
    repoPermission: async (repoId) => {
      const view = await RepoClient.get(repo, repoId);
      return view.visitor === true ? null : view.permission;
    },
    indexSet: (p) => DirectoryProjects.setProject(writer, p.id, factsOf(p)),
    indexCounts: (id, counts) =>
      DirectoryProjects.setCounts(writer, id, counts),
    indexStatus: (id, newest, at) =>
      DirectoryProjects.setStatus(writer, id, newest, at),
    indexAll: ({ project: p, items, fields, newest, teams, people }) =>
      DirectoryProjects.setListing(writer, p.id, p.ownerId, {
        ...factsOf(p),
        ...newest,
        membersRead: p.baseRole !== "none",
        items,
        fields,
        updatedAt: p.updatedAt,
        teams,
        people,
      }),
    indexDeleted: (p, d) =>
      DirectoryProjects.setDeleted(writer, p.id, {
        title: p.title,
        deletedAt: d.at,
        deletedBy: d.by.id,
        makerId: makerOf(p),
      }),
    indexRelease: (id) => DirectoryProjects.releaseProject(writer, id),
    indexLink: (id, repoId, linked) =>
      DirectoryProjects.setLink(writer, id, repoId, linked),
  };
}

/** The audit log's, the Project's own, then its audit triggers (projects-audit.ts). */
const MIGRATIONS: readonly Migration[] = [
  ...AuditSql.migrations,
  ...ProjectsSql.migrations,
  ...ProjectsAudit.migrations,
];

class ProjectDomain extends DurableObject<Env> {
  /**
   * MIGRATIONS, checked once per wake (lib/migrate.ts Schema). Built by `POST /`: a Project nobody
   * made has none.
   */
  readonly schema: Schema;

  /**
   * The object's SQL, the same one for its life: what it keeps of its fields and views while it's
   * awake is kept by it (projects-sql.ts Kept), and `storage.sql` may give a new one each time.
   */
  readonly sql: SqlStorage;

  /** Other owners' answers to callers, remembered briefly (rememberedFor): memory only, gone when it sleeps. */
  readonly ownerAnswers = new Map<string, OwnerAnswer>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    noteUnnamed("Project", ctx.id);
    this.sql = ctx.storage.sql;
    this.schema = new Schema(ctx.storage, MIGRATIONS);
  }

  override async fetch(request: Request): Promise<Response> {
    try {
      // The request is a unit of work: one directory Reads for all of it (packages/directory d1.ts).
      return await this.route(request, requestReads(this.env.directory));
    } catch (error) {
      if (!(error instanceof HttpError) || error.status === 500)
        console.error(failureLine("unexpected error", error));
      return toHttpErrorResponse(error);
    } finally {
      if (!request.bodyUsed) await request.body?.pipeTo(new WritableStream());
    }
  }

  /**
   * A deleted Project whose time is over goes for good (end), and nothing else of these is done for it. Else:
   * copies of the audit log, a page an alarm (projects-audit.ts), auto-archive when it's due, the
   * directory told what it may not have (projects-ops.ts relist), the deleted fields whose time is over
   * gone for good (endFieldsOver), and a page of open_values' filling (projects-sql.ts fillOpenValues).
   * At most 4 subrequests, the last to say what of these is stuck (routes.ts ALARM_BUDGETS).
   */
  override async alarm(): Promise<void> {
    const { env } = this;
    const { storage } = this.ctx;
    const built = this.schema.built();
    // The alarm is a unit of work: one directory Reads for all of it.
    const directory = reads(env.directory);
    if (built) {
      const ending = ProjectsOps.endWhenOver(this.sql, storage, Date.now());
      const sent = await ProjectsAudit.sendCopies(env, storage);
      const ports = portsOf(
        env,
        directory,
        undefined,
        rememberedFor(new Map(), "visitor"),
      );
      if (ending) return this.end(ports, sent);
      const archive = await ProjectsOps.archiveTried(
        this.sql,
        ports,
        Date.now(),
      );
      await ProjectsOps.relist(this.sql, ports, Date.now());
      ProjectsOps.endFieldsOver(this.sql, Date.now());
      ProjectsSql.fillOpenValues(this.sql);
      await this.sayStuck(archive);
    }
    if (built) await this.schedule();
  }

  /**
   * A Project going for good (the alarm's): once its audit log's copies have arrived (`sent`) and the directory
   * has let it go, nothing of it is left. Until both have, the alarm tries again.
   */
  private async end(
    ports: ProjectsOps.ProjectPorts,
    sent: boolean,
  ): Promise<void> {
    const gone = sent && (await ProjectsOps.tellAll(this.sql, ports));
    // sendCopies set the alarm for its own next try.
    if (sent && !gone)
      await this.ctx.storage.setAlarm(
        ProjectsOps.relistLater(this.sql, Date.now()),
      );
    await this.sayStuck(false);
    if (gone) await this.empty();
  }

  /** What of the alarm's has been failing for half an hour, told to the directory; `archive`: ProjectsOps.archiveTried. */
  private async sayStuck(archive: boolean | undefined): Promise<void> {
    const { storage } = this.ctx;
    const project = ProjectsSql.selectProject(this.sql);
    if (project === undefined) return;
    const now = Date.now();
    await AlarmStuck.sayStuck(storage.kv, {
      entity: "project:p" + String(project.id),
      steps: [
        // The directory may still list it to people who may no longer read it.
        {
          type: "project/relist",
          means: "access",
          failing: ProjectsOps.relistFailing(this.sql),
        },
        {
          type: "project/audit",
          means: "untold",
          failing: ProjectsAudit.failing(this.sql),
        },
        { type: "project/archive", means: "tidying", failing: archive },
      ],
      retryMs: ProjectsAudit.RETRY_CAP_MS,
      now,
      tell: (stuck) =>
        tellStuck(
          this.env.directory,
          {
            object: this.ctx.id.toString(),
            kind: "project",
            number: project.id,
          },
          stuck,
          now,
        ),
    });
  }

  /**
   * The alarm, no later than auto-archive is next due, the directory is next told or the time of a deleted
   * Project or field is over, and at once while open_values has pages left.
   */
  private async schedule(): Promise<void> {
    const now = Date.now();
    if (ProjectsSql.selectDeletion(this.sql)?.ending === true) {
      // What's left is the alarm's (end), at the time it set.
      if ((await this.ctx.storage.getAlarm()) === null)
        await this.ctx.storage.setAlarm(alarmAt(now, now));
      return;
    }
    const dues = [
      ProjectsSql.openValuesPending(this.sql) ? now : null,
      ProjectsOps.archiveNext(this.sql),
      ProjectsOps.relistNext(this.sql),
      ProjectsOps.endNext(this.sql),
      ProjectsOps.fieldEndNext(this.sql),
    ].filter((at) => at !== null);
    if (dues.length === 0) return;
    // One that's due already is due now: an alarm can't be set for 0.
    const due = alarmAt(Math.min(...dues), now);
    const at = await this.ctx.storage.getAlarm();
    if (at === null || at > due) await this.ctx.storage.setAlarm(due);
  }

  private async route(request: Request, directory: Reads): Promise<Response> {
    const url = new URL(request.url);
    const keys = await importIssuerKeys(
      this.env.PRINCIPAL_PUBLIC_KEYS,
      this.env.SERVICE_PUBLIC_KEYS,
    );
    const opened = await getAuthClaims(request, {
      keys,
      self: "repo",
    });
    const matched = matchRoute(PROJECTS_ROUTES, request.method, url.pathname);
    requireAccepted(matched.route, opened);
    const constructing =
      matched.route.method === "POST" && matched.route.path === "/";
    if (constructing) this.schema.build();
    // One already emptied still hears that its organization is gone: the directory may list it.
    else if (!this.schema.built() && matched.route.path !== "/org-removed")
      return notFound();
    // A deleted Project answers only the routes that say so (githost#885).
    else if (
      matched.route.whileDeleted !== true &&
      this.schema.built() &&
      ProjectsSql.selectDeletion(this.sql) !== undefined
    )
      return notFound();
    try {
      return await this.answer(request, opened, matched, directory);
    } finally {
      // What a change left to copy is sent from the alarm; one gone with its organization has nothing left.
      if (this.schema.built()) {
        await ProjectsAudit.ensureSending(this.ctx.storage);
        if (matched.route.method !== "GET")
          ProjectsOps.archiveSoon(this.sql, Date.now());
        await this.schedule();
      }
    }
  }

  /** Nothing of it left here, its alarm too. */
  private async empty(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    ProjectsSql.forget(this.sql);
    this.schema.forget();
  }

  /**
   * POST /org-removed: the organization that owns it is removed for good (githost/githost#862). It's emptied
   * before it leaves the directory, whose list is what the organization's Account goes by: failing between the
   * two, it's told again, and leaves then. What other owners' issues hold of it ends when they next tell it
   * something, as for any deleted Project.
   */
  private async goWithOrg(
    request: Request,
    directory: Reads,
  ): Promise<Projects.OrgRemovedAnswer> {
    const body: unknown = await readObject(request);
    const told = OrgRemoved.read(body);
    const id: unknown = Reflect.get(Object(body), "id");
    if (
      typeof id !== "number" ||
      !isNamed(this.env.ProjectDomain, this.ctx.id, Projects.projectName(id))
    )
      throw new HttpError({
        status: 400,
        type: "wrong-project",
        message: "The body names another Project",
      });
    if (this.schema.built()) {
      const project = ProjectsSql.selectProject(this.sql);
      if (project !== undefined && project.ownerId !== told.org)
        return { answer: "not-its" };
      if (!(await ProjectsAudit.sendCopies(this.env, this.ctx.storage)))
        return { answer: "copying" };
    }
    const mark = await OrgRemoved.markOf(this.env, told.org);
    OrgRemoved.requireOver(Projects.projectName(id), told, mark, Date.now());
    if (this.schema.built()) await this.empty();
    await DirectoryProjects.releaseProject(
      { reads: directory, expected: DIRECTORY_MIGRATIONS },
      id,
    );
    return { answer: "gone" };
  }

  private async answer(
    request: Request,
    opened: OpenedClaims | undefined,
    { route, params }: Matched,
    directory: Reads,
  ): Promise<Response> {
    const sql = this.sql;
    const now = Date.now();
    const key = route.method + " " + route.path;
    if (key === "POST /") {
      requireService(opened, CONSTRUCT_SEAL);
      if (ProjectsSql.selectProject(sql) !== undefined)
        throw new HttpError({
          status: 409,
          type: "constructed",
          message: "This Project is made already",
        });
      const made = ProjectsParse.parseCreate(await readObject(request));
      if (
        !isNamed(
          this.env.ProjectDomain,
          this.ctx.id,
          Projects.projectName(made.id),
        )
      )
        throw new HttpError({
          status: 400,
          type: "wrong-project",
          message: "The body names another Project",
        });
      // Its creator is its admin, as on GitHub (githost#133): the entry's act is the Tenant's call.
      const project = ProjectsAudit.act(
        this.ctx.storage,
        {
          actor: Audit.actorOf(opened),
          ownerId: made.ownerId,
          now,
          from: { act: null, why: "project-made" },
        },
        () => ProjectsOps.create(sql, made, now),
      );
      await DirectoryProjects.setCounts(
        {
          reads: directory,
          expected: DIRECTORY_MIGRATIONS,
        },
        project.id,
        {
          items: ProjectsSql.countOpenItems(sql),
          fields: ProjectsSql.countFields(sql),
        },
      );
      // A copy's description and README, for the directory's lists (1).
      if (made.template !== null)
        await DirectoryProjects.setProject(
          {
            reads: directory,
            expected: DIRECTORY_MIGRATIONS,
          },
          project.id,
          {
            title: project.title,
            public: project.public,
            closed: false,
            shortDescription: project.shortDescription ?? undefined,
            readme: project.readme ?? undefined,
            template: false,
            makerId: makerOf(project),
          },
        );
      return json(project, 201);
    }
    if (key === "POST /org-removed")
      return json(await this.goWithOrg(request, directory));
    const ctx: ProjectsOps.ProjectContext = {
      sql,
      storage: this.ctx.storage,
      actor: Audit.actorOf(opened),
      ports: portsOf(
        this.env,
        directory,
        sealOf(request, opened),
        rememberedFor(this.ownerAnswers, callerKeyOf(opened)),
      ),
      caller: callerOf(opened),
      asPerson: isPerson(opened),
      now,
      zone: zoneOf(request),
      keyRefusal: (what, keys) =>
        refusalOf(
          this.env.CredentialLeakedQueue,
          { what, place: "a Project", by: Audit.actorOf(opened) },
          keys,
        ),
    };
    try {
      return await this.served(ctx, request, opened, { route, params });
    } catch (e) {
      // A service's own routes have no reader to judge.
      throw route.accepts.includes(principal)
        ? await ProjectsOps.refusal(ctx, e)
        : e;
    }
  }

  /** The route's own answer. */
  private async served(
    ctx: ProjectsOps.ProjectContext,
    request: Request,
    opened: OpenedClaims | undefined,
    { route, params }: Matched,
  ): Promise<Response> {
    const url = new URL(request.url);
    const key = route.method + " " + route.path;
    const itemId = Number(params["itemId"]);
    const fieldId = Number(params["fieldId"]);
    const viewNumber = Number(params["viewNumber"]);
    switch (key) {
      case "GET /":
        return json(await ProjectsOps.view(ctx));
      case "PATCH /":
        return json(
          await ProjectsOps.patch(
            ctx,
            ProjectsParse.parsePatch(await readObject(request)),
          ),
        );
      case "DELETE /":
        return json(await ProjectsOps.remove(ctx));
      case "GET /deleted":
        return json(await ProjectsOps.deleted(ctx));
      case "DELETE /deleted":
        await ProjectsOps.endNow(ctx);
        return noContent();
      case "POST /restore":
        return json(await ProjectsOps.restore(ctx));
      case "PUT /links/:repoId(\\d+)":
        await ProjectsOps.link(ctx, Number(params["repoId"]), true);
        return noContent();
      case "DELETE /links/:repoId(\\d+)":
        await ProjectsOps.link(ctx, Number(params["repoId"]), false);
        return noContent();
      case "GET /fields":
        return json(await ProjectsOps.fields(ctx));
      case "POST /fields":
        return json(
          await ProjectsOps.createField(
            ctx,
            ProjectsParse.parseFieldCreate(await readObject(request)),
          ),
          201,
        );
      case "GET /fields/:fieldId(\\d+)":
        return json(await ProjectsOps.field(ctx, fieldId));
      case "GET /fields/:fieldId(\\d+)/use":
        return json(await ProjectsOps.fieldUse(ctx, fieldId));
      case "PATCH /fields/:fieldId(\\d+)":
        return json(
          await ProjectsOps.patchField(
            ctx,
            fieldId,
            ProjectsParse.parseFieldPatch(await readObject(request)),
          ),
        );
      case "PATCH /fields/:fieldId(\\d+)/option":
        return json(
          await ProjectsOps.patchOption(
            ctx,
            fieldId,
            ProjectsParse.parseOptionPatch(await readObject(request)),
          ),
        );
      case "DELETE /fields/:fieldId(\\d+)":
        return json(await ProjectsOps.deleteField(ctx, fieldId));
      case "GET /fields/deleted":
        return json(await ProjectsOps.deletedFields(ctx));
      case "POST /fields/:fieldId(\\d+)/restore":
        return json(await ProjectsOps.restoreField(ctx, fieldId));
      case "DELETE /fields/:fieldId(\\d+)/deleted":
        await ProjectsOps.endField(ctx, fieldId);
        return new Response(null, { status: 204 });
      case "GET /items":
        return json(
          await ProjectsOps.items(ctx, ProjectsParse.parseItemsQuery(url)),
        );
      case "GET /items/texts":
        return json(
          await ProjectsOps.texts(ctx, ProjectsParse.parseTextItems(url)),
        );
      case "GET /items/contains":
        return json(
          await ProjectsOps.contains(ctx, ProjectsParse.parseContains(url)),
        );
      case "GET /archive":
        return json(
          await ProjectsOps.archive(ctx, ProjectsParse.parseArchiveQuery(url)),
        );
      case "POST /owners/check":
        return json(await ProjectsOps.checkOwners(ctx));
      case "POST /archive":
        return json(
          await ProjectsOps.setArchived(
            ctx,
            ProjectsParse.parseArchiveSet(await readObject(request)),
          ),
        );
      case "POST /items":
        return json(
          await ProjectsOps.addItem(
            ctx,
            ProjectsParse.parseItemAdd(await readObject(request)),
          ),
          201,
        );
      case "POST /items/values":
        return json(
          await ProjectsOps.setValues(
            ctx,
            ProjectsParse.parseValuesSet(await readObject(request)),
          ),
        );
      case "POST /items/batch":
        return json(
          await ProjectsOps.addItems(
            ctx,
            ProjectsParse.parseItemsAdd(await readObject(request)),
          ),
          201,
        );
      case "POST /drafts":
        return json(
          await ProjectsOps.addDraft(
            ctx,
            ProjectsParse.parseDraftAdd(await readObject(request)),
          ),
          201,
        );
      case "GET /template":
        return json(
          await ProjectsOps.template(
            ctx,
            url.searchParams.get("drafts") === "1",
          ),
        );
      case "POST /copy":
        return json(
          await ProjectsOps.copy(
            ctx,
            ProjectsParse.parseCopy(await readObject(request)),
          ),
          201,
        );
      case "GET /workflows":
        return json(await ProjectsOps.workflows(ctx));
      case "PATCH /workflows/:workflowNumber(\\d+)":
        return json(
          await ProjectsOps.patchWorkflow(
            ctx,
            Number(params["workflowNumber"]),
            ProjectsParse.parseWorkflowPatch(await readObject(request)),
          ),
        );
      case "POST /workflows/:workflowNumber(\\d+)/duplicate":
        return json(
          await ProjectsOps.duplicateWorkflow(
            ctx,
            Number(params["workflowNumber"]),
          ),
          201,
        );
      case "DELETE /workflows/:workflowNumber(\\d+)":
        return json(
          await ProjectsOps.deleteWorkflow(
            ctx,
            Number(params["workflowNumber"]),
          ),
        );
      case "GET /insights":
        return json(
          await ProjectsOps.insights(
            ctx,
            ProjectsParse.parseInsightsQuery(url),
          ),
        );
      case "GET /insights/burnup":
        return json(
          await ProjectsOps.burnup(ctx, ProjectsParse.parseBurnupQuery(url)),
        );
      case "GET /status-updates":
        return json(
          await ProjectsOps.statusUpdates(
            ctx,
            ProjectsParse.parseStatusUpdatesQuery(url),
          ),
        );
      case "POST /status-updates":
        return json(
          await ProjectsOps.createStatusUpdate(
            ctx,
            ProjectsParse.parseStatusUpdateSave(await readObject(request)),
          ),
          201,
        );
      case "PATCH /status-updates/:updateId(\\d+)":
        return json(
          await ProjectsOps.patchStatusUpdate(
            ctx,
            Number(params["updateId"]),
            ProjectsParse.parseStatusUpdatePatch(await readObject(request)),
          ),
        );
      case "DELETE /status-updates/:updateId(\\d+)":
        await ProjectsOps.deleteStatusUpdate(ctx, Number(params["updateId"]));
        return noContent();
      case "POST /charts":
        return json(
          {
            number: await ProjectsOps.createChart(
              ctx,
              ProjectsParse.parseChartSave(await readObject(request)),
            ),
          },
          201,
        );
      case "PATCH /charts/:chartNumber(\\d+)":
        return json({
          number: await ProjectsOps.patchChart(
            ctx,
            Number(params["chartNumber"]),
            ProjectsParse.parseChartPatch(await readObject(request)),
          ),
        });
      case "DELETE /charts/:chartNumber(\\d+)":
        await ProjectsOps.deleteChart(ctx, Number(params["chartNumber"]));
        return noContent();
      case "POST /items/:itemId(\\d+)/convert":
        return json(
          await ProjectsOps.convertDraft(
            ctx,
            itemId,
            ProjectsParse.parseItemConvert(await readObject(request)),
          ),
        );
      case "GET /items/:itemId(\\d+)":
        return json(await ProjectsOps.item(ctx, itemId));
      case "PATCH /items/:itemId(\\d+)": {
        const p = ProjectsParse.parseItemPatch(await readObject(request));
        return await conflictAware(() => ProjectsOps.patchItem(ctx, itemId, p));
      }
      case "PUT /items/:itemId(\\d+)/position": {
        const m = ProjectsParse.parsePosition(await readObject(request));
        return await conflictAware(() => ProjectsOps.moveItem(ctx, itemId, m));
      }
      case "DELETE /items/:itemId(\\d+)":
        return json(await ProjectsOps.deleteItem(ctx, itemId));
      case "GET /views":
        return json(await ProjectsOps.views(ctx));
      case "POST /views":
        return json(
          await ProjectsOps.createView(
            ctx,
            ProjectsParse.parseViewCreate(await readObject(request)),
          ),
          201,
        );
      case "GET /views/:viewNumber(\\d+)":
        return json(await ProjectsOps.viewOne(ctx, viewNumber));
      case "PATCH /views/:viewNumber(\\d+)":
        return json(
          await ProjectsOps.patchView(
            ctx,
            viewNumber,
            ProjectsParse.parseViewPatch(await readObject(request)),
          ),
        );
      case "PATCH /views/:viewNumber(\\d+)/column":
        return json(
          await ProjectsOps.patchColumn(
            ctx,
            viewNumber,
            ProjectsParse.parseColumnPatch(await readObject(request)),
          ),
        );
      case "DELETE /views/:viewNumber(\\d+)":
        return json(await ProjectsOps.deleteView(ctx, viewNumber));
      case "GET /views/:viewNumber(\\d+)/grid":
        return json(
          await ProjectsOps.grid(
            ctx,
            viewNumber,
            ProjectsParse.parseGridQuery(url),
          ),
        );
      case "GET /views/:viewNumber(\\d+)/export":
        return json(
          await ProjectsOps.exportView(
            ctx,
            viewNumber,
            ProjectsParse.parseGridQuery(url),
          ),
        );
      case "GET /access":
        return json(await ProjectsOps.access(ctx));
      case "GET /assignable":
        return json(await ProjectsOps.assignable(ctx));
      case "POST /retell":
        return json(ProjectsOps.retell(ctx.sql, ctx.now), 202);
      case "GET /retell":
        return json(ProjectsOps.telling(ctx.sql));
      case "GET /roles-given":
        return json(
          ProjectsOps.rolesGiven(ctx.sql, ProjectsParse.parseRolesGiven(url)),
        );
      case "PUT /base-role":
        return json(
          await ProjectsOps.setBaseRole(
            ctx,
            ProjectsParse.parseBaseRole(await readObject(request)),
          ),
        );
      case "PUT /collaborators":
        return json(
          await ProjectsOps.updateCollaborators(
            ctx,
            ProjectsParse.parseCollaborators(await readObject(request)),
          ),
        );
      case "DELETE /collaborators/me":
        await ProjectsOps.leave(ctx, ProjectsParse.parseLeave(url));
        return new Response(null, { status: 204 });
      case "PUT /collaborators/teams":
        return json(
          await ProjectsOps.updateTeamCollaborators(
            ctx,
            ProjectsParse.parseTeamCollaborators(await readObject(request)),
          ),
        );
      case "GET /views/:viewNumber(\\d+)/page":
        return json(
          await ProjectsOps.page(
            ctx,
            viewNumber,
            ProjectsParse.parseViewPageQuery(url),
          ),
        );
      case "GET /views/:viewNumber(\\d+)/roadmap":
        return json(
          await ProjectsOps.roadmap(
            ctx,
            viewNumber,
            ProjectsParse.parseRoadmapQuery(url),
          ),
        );
      case "GET /views/:viewNumber(\\d+)/items":
        return json(
          await ProjectsOps.viewItems(
            ctx,
            viewNumber,
            ProjectsParse.parseViewItemsQuery(url),
          ),
        );
      case "PUT /workflows/auto-archive":
        return json(
          await ProjectsOps.setAutoArchive(
            ctx,
            ProjectsParse.parseAutoArchive(await readObject(request)),
          ),
        );
      case "POST /workflows/auto-add":
        return json(
          await ProjectsOps.createAutoAdd(
            ctx,
            ProjectsParse.parseAutoAdd(await readObject(request)),
          ),
          201,
        );
      case "PATCH /workflows/auto-add/:autoAddNumber(\\d+)":
        return json(
          await ProjectsOps.patchAutoAdd(
            ctx,
            Number(params["autoAddNumber"]),
            ProjectsParse.parseAutoAddPatch(await readObject(request)),
          ),
        );
      case "DELETE /workflows/auto-add/:autoAddNumber(\\d+)":
        return json(
          await ProjectsOps.deleteAutoAdd(ctx, Number(params["autoAddNumber"])),
        );
      case "PUT /items/offer":
        return json(
          await ProjectsOps.offered(
            ctx,
            ProjectsParse.parseFactsTold(await readObject(request)),
          ),
        );
      case "PUT /items/facts":
        return json(
          await ProjectsOps.contentChanged(
            ctx,
            ProjectsParse.parseFactsTold(await readObject(request)),
          ),
        );
      case "PUT /items/held":
        return json(
          await ProjectsOps.held(
            ctx,
            ProjectsParse.parseHeldAsk(await readObject(request)),
          ),
        );
      case "PUT /items/deleted":
        await ProjectsOps.contentDeleted(
          ctx,
          ProjectsParse.parseDeletedTold(await readObject(request)),
        );
        return new Response(null, { status: 204 });
      default:
        throw new HttpError({
          status: 404,
          type: "not-found",
          message: "Not Found",
        });
    }
  }
}

/**
 * A write's answer, or 409 `conflict` with the item as it is now when githost's web's `expect`
 * found it changed (ItemConflict).
 */
async function conflictAware(
  write: () => Promise<Projects.ChangedItem>,
): Promise<Response> {
  try {
    return json(await write());
  } catch (e) {
    if (!(e instanceof ProjectsOps.ItemConflict)) throw e;
    return json({ type: "conflict", message: e.message, ...e.now }, 409);
  }
}

// Rows read and written per invocation, on a counting serve (lib/row-meter.ts).
meterRows(ProjectDomain);

export { ProjectDomain };
