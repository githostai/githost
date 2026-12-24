// A deleted organization removed for good, once its time to be restored is over (githost/githost#862).
// The job is this Account's, which goes last. `deletion/end` begins it at the mark's
// `until`, and each part has its own step from there, so one that waits holds up no other.
//   repositories  each told to go (org-removed), which each does only once its own Tenant agrees. A repository
//                 purges itself in its own time, when its audit log, its secrets and its forks are done with
//                 it. The part is over when neither the directory's primary nor the Tenant lists any.
//   agents        each asked to go, a step each time it's asked (deletion-agent-ops.ts), until it answers that it's
//                 gone, or nothing answers there any more. Then it's off the organization's own list, which the
//                 part goes by.
//   projects      each told to go too, which empties itself at once and then leaves the directory. The part is
//                 over when the directory's primary lists none.
//   keys          its saved keys and Codespaces secrets, and its Actions secrets, each a keys object that empties
//                 itself once who has to hear of it has.
//   computers     each one's queue, an agent's container too, whose disk goes with it, and then its row here. It
//                 begins when the last agent is gone, since an agent names its own container as it goes.
//   tenant        its Inbox and its own Tenant. It begins when all of the above are done, since each asks the Tenant
//                 whether this deletion is over and sends its audit log there.
//   name          its login and its earlier ones are free for anyone. Then this Account empties itself
//                 (account-domain.ts), and only the directory's row is left, under a login nobody can take, for
//                 what its agents wrote elsewhere.
//
// Nothing here can meet a restore: a restore reads the clock after its last wait and refuses from `until`
// on (deletion-ops.ts), and the job begins at `until`. Every call may be made again. A part goes through its
// list from the start each time, since what's gone leaves it, so a call that failed is simply made again.
import { failureLine } from "@githost/lib/failure-line";
import { releaseLogin } from "@githost/directory/accounts";
import { primaryReads } from "@githost/directory/d1";
import { projectsOwnedAfter } from "@githost/directory/project-reads";
import { reposPaidByAfter } from "@githost/directory/read";
import { DIRECTORY_MIGRATIONS } from "@githost/directory/schema";
import * as AuditSql from "@githost/lib/audit-sql";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as InboxClient from "@githost/repo/inbox";
import * as Keys from "@githost/repo/keys";
import * as KeysClient from "@githost/repo/keys-client";
import * as ProjectsClient from "@githost/repo/projects-client";
import * as RepoClient from "@githost/repo/repo-client";
import * as RunnerQueueClient from "@githost/repo/runner-queue";
import * as TenantClient from "@githost/repo/tenant";
import type * as Account from "../account/account.ts";
import * as AgentsSql from "../agents/agents-sql.ts";
import * as BillingSql from "../billing/billing-sql.ts";
import * as RunnerSql from "../runner/runner-sql.ts";
import { signService } from "../sign.ts";
import * as StreamSql from "../stream/stream-sql.ts";
import * as DeletionClient from "./deletion-client.ts";
import type * as Deletion from "./deletion.ts";
import * as DeletionSql from "./deletion-sql.ts";

/** The mark's time to be restored is over. Queued with the mark, for its `until`. */
interface DeletionEndMessage {
  readonly type: "deletion/end";
  /** The mark it was queued with. */
  readonly at: number;
}

/** A part's next step. */
interface DeletionPartMessage {
  readonly type: "deletion/part";
  readonly part: Deletion.RemovalPart;
}

/** Things a step tells, one call each. */
const PAGE = 8;
/** A step's calls at most: the directory's page, the Tenant's list of repositories, and one to each on it. */
const PART_COST = 2 + PAGE;
/** The wait before a part looks again at what's left, doubling to the longest: a purge takes 15 minutes at least. */
const LOOK_MS = 20 * 60_000;
const LOOK_MAX_MS = 6 * 3600_000;
/** How long a part may take before the site administrators hear that it's waiting (the queue's stuck steps). */
const EXPECTED_MS = 24 * 3600_000;

/** What begins at once. */
const PARTS: readonly Deletion.RemovalPart[] = [
  "agents",
  "repositories",
  "projects",
  "keys",
];
/** What needs others done first, and begins in the act that finishes the last of them. */
const AFTER: readonly {
  readonly part: Deletion.RemovalPart;
  readonly needs: readonly Deletion.RemovalPart[];
}[] = [
  { part: "computers", needs: ["agents"] },
  { part: "tenant", needs: [...PARTS, "computers"] },
  { part: "name", needs: ["tenant"] },
];

function queuePart(
  context: Account.Context,
  part: Deletion.RemovalPart,
  scheduled: number,
  failing?: true,
): void {
  QueueSql.enqueue<DeletionPartMessage>(
    context.sql,
    { type: "deletion/part", part },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled, failing },
  );
}

/** The mark, once nobody can restore what it's on; else undefined. */
function overAt(
  context: Account.Context,
  now: number,
): Deletion.Mark | undefined {
  const { entity, sql } = context;
  if (entity.type !== "Organization") return undefined;
  const mark = DeletionSql.selectMark(sql, entity.accountId);
  return mark !== undefined && now >= mark.until ? mark : undefined;
}

/** deletion/end: every part begun. Nothing for one restored since, or deleted again, which has its own. No calls. */
function end(context: Account.Context, at: number, now: number): void {
  if (overAt(context, now)?.at !== at) return;
  context.storage.transactionSync(() => {
    for (const part of PARTS) begin(context, part, now);
  });
}

/** In the caller's transaction: a part's first step, once. */
function begin(
  context: Account.Context,
  part: Deletion.RemovalPart,
  now: number,
): void {
  if (DeletionSql.beginPart(context.sql, part, now))
    queuePart(context, part, now);
}

/** Everything is done, the name too: this Account has nothing more to do, and empties itself. */
const isOver = ({ sql, entity }: Account.Kept): boolean =>
  entity.type === "Organization" && DeletionSql.countDone(sql, ["name"]) > 0;

/** The one sign that it ended: nothing of the organization's is left to say so. */
function logOver({ sql, entity }: Account.Kept, now: number): void {
  const began = DeletionSql.selectBegan(sql) ?? now;
  console.log(
    `deletion: organization ${String(entity.accountId)} is removed for good, in ${String(Math.round((now - began) / 60_000))} minutes`,
  );
}

/** What a page of a part came to. */
interface Told {
  /** The last one on it, from which the next goes on; null: that was the end of the list. */
  readonly last: number | null;
  /** Nothing of the part is left. */
  readonly none: boolean;
  /** Every one on it answered as it should. */
  readonly answered: boolean;
}

/** deletion/part: one page of a part, then the next; through, it looks again later at what's left. Never throws. */
async function step(
  context: Account.Context,
  part: Deletion.RemovalPart,
  now: number,
): Promise<void> {
  const { sql } = context;
  const at = DeletionSql.selectPart(sql, part);
  if (at === undefined || at.doneAt !== null) return;
  const mark = overAt(context, now);
  if (mark === undefined) return;
  const told = await tell(context, part, mark, at.after);
  context.storage.transactionSync(() => {
    if (told !== undefined && told.last !== null) {
      DeletionSql.movePart(sql, part, told.last, at.rounds);
      queuePart(context, part, now, told.answered ? undefined : true);
      return;
    }
    if (told?.none === true) {
      DeletionSql.finishPart(sql, part, now);
      for (const next of AFTER)
        if (
          next.needs.includes(part) &&
          DeletionSql.countDone(sql, next.needs) === next.needs.length
        )
          begin(context, next.part, now);
      // Its next step is there only to have this Account empty itself, should it stop before it does.
      if (part === "name") queuePart(context, part, now + LOOK_MS);
      return;
    }
    DeletionSql.movePart(sql, part, 0, at.rounds + 1);
    const wait = Math.min(LOOK_MAX_MS, LOOK_MS * 2 ** at.rounds);
    queuePart(
      context,
      part,
      now + wait,
      told?.answered !== true || now - at.startedAt > EXPECTED_MS
        ? true
        : undefined,
    );
  });
}

/** The page after `after` told; undefined: its list couldn't be read. */
async function tell(
  context: Account.Context,
  part: Deletion.RemovalPart,
  mark: Deletion.Mark,
  after: number,
): Promise<Told | undefined> {
  try {
    return await TELL[part](context, mark, after);
  } catch (error) {
    console.error(
      failureLine(`deletion: ${part} of ${context.entity.login}`, error),
    );
    return undefined;
  }
}

/** auth's word to repo that an organization goes for good. */
const tokenOf = ({ env, entity }: Account.Context): Promise<string> =>
  signService({
    keys: env.SERVICE_KEYS,
    purpose: "org-removed",
    aud: ["repo"],
    acting: { for: entity.accountId },
    rid: crypto.randomUUID(),
  });

/** Each of its agents, retired ones too: a step of its going, and off the list once it's gone. */
async function agents(
  context: Account.Context,
  mark: Deletion.Mark,
  after: number,
): Promise<Told> {
  const { env, entity, sql } = context;
  const org = entity.accountId;
  const token = await signService({
    keys: env.SERVICE_KEYS,
    purpose: "org-removed",
    aud: ["auth"],
    acting: { for: org },
    rid: crypto.randomUUID(),
  });
  const ids = AgentsSql.ownedIdsAfter(sql, after, PAGE);
  const answers = await Promise.all(
    ids.map(async (accountId): Promise<boolean> => {
      try {
        const { answer } = await DeletionClient.agentRemoved(
          { AccountDomain: env.AccountDomain, token },
          { accountId },
          {
            at: mark.at,
            machine: RunnerSql.selectByAgent(sql, org, accountId)?.id ?? null,
          },
        );
        if (answer === "going") return true;
      } catch (error) {
        // Gone: its answer never got here.
        if (!(error instanceof HttpError) || error.status !== 404) {
          console.error(
            failureLine(`deletion: a${String(accountId)} didn't answer`, error),
          );
          return false;
        }
      }
      AgentsSql.deleteOwned(sql, accountId);
      return true;
    }),
  );
  return {
    last: ids.at(-1) ?? null,
    none: after === 0 && ids.length === 0,
    answered: answers.every(Boolean),
  };
}

/** Each of its Projects, closed or not: emptied, and out of the directory. */
async function projects(
  context: Account.Context,
  mark: Deletion.Mark,
  after: number,
): Promise<Told> {
  const { env, entity } = context;
  const org = entity.accountId;
  const token = await tokenOf(context);
  const listed = await projectsOwnedAfter(
    primaryReads(env.directory),
    org,
    after,
    PAGE,
  );
  const answers = await Promise.all(
    listed.map(async ({ id }): Promise<boolean> => {
      try {
        const { answer } = await ProjectsClient.goWithOrg(
          { ProjectDomain: env.ProjectDomain, token },
          id,
          { org, at: mark.at },
        );
        // `copying`: its audit log is on its way to the Tenant, and it's told again when that's had time.
        if (answer !== "not-its") return true;
        console.error(`deletion: p${String(id)} isn't ${entity.login}'s`);
      } catch (error) {
        console.error(
          failureLine(`deletion: p${String(id)} didn't answer`, error),
        );
      }
      return false;
    }),
  );
  return {
    last: listed.at(-1)?.number ?? null,
    none: after === 0 && listed.length === 0,
    answered: answers.every(Boolean),
  };
}

/**
 * Each repository it pays for, its agents' too, in whatever state: deleted if it isn't, and its purge begun.
 * Past the directory's last, any its Tenant still lists, which the directory may have lost.
 */
async function repositories(
  context: Account.Context,
  mark: Deletion.Mark,
  after: number,
): Promise<Told> {
  const { env, entity } = context;
  const org = entity.accountId;
  const token = await tokenOf(context);
  // The primary: a replica that's behind could say there are none.
  const listed = await reposPaidByAfter(
    primaryReads(env.directory),
    org,
    after,
    PAGE,
  );
  const ids =
    listed.length > 0
      ? listed
      : (
          await TenantClient.removal(
            { TenantDomain: env.TenantDomain, token },
            { tenantId: org },
          )
        ).repos;
  const answers = await Promise.all(
    ids.map(async (repoId): Promise<boolean> => {
      try {
        const { answer } = await RepoClient.goWithOrg(
          { RepoDomain: env.RepoDomain, token },
          repoId,
          { org, at: mark.at },
        );
        if (answer === "going") return true;
        // A move that's under way, or a list that's wrong: it's asked again, and heard of if it goes on.
        console.error(`deletion: r${String(repoId)} isn't ${entity.login}'s`);
        return false;
      } catch (error) {
        // One whose making never finished, or that's gone: the directory lets go of it. Nothing takes one
        // that's gone off its Tenant's list, so that's heard of.
        if (
          listed.length > 0 &&
          error instanceof HttpError &&
          error.status === 404
        )
          return true;
        console.error(
          failureLine(`deletion: r${String(repoId)} didn't answer`, error),
        );
        return false;
      }
    }),
  );
  return {
    last: listed.at(-1) ?? null,
    none: after === 0 && ids.length === 0,
    answered: answers.every(Boolean),
  };
}

/** Its keys and secrets, and its Actions secrets: two objects, whatever it has, so both are asked each time. */
async function keys(
  context: Account.Context,
  mark: Deletion.Mark,
): Promise<Told> {
  const { env, entity } = context;
  const org = entity.accountId;
  const token = await tokenOf(context);
  const homes: readonly Keys.Home[] = [
    { accountId: org },
    { accountId: org, actions: true },
  ];
  const answers = await Promise.all(
    homes.map(
      async (home): Promise<Keys.OrgRemovedAnswer["answer"] | undefined> => {
        try {
          return (
            await KeysClient.goWithOrg(
              { KeysDomain: env.KeysDomain, token },
              home,
              { org, at: mark.at },
            )
          ).answer;
        } catch (error) {
          console.error(
            failureLine(
              `deletion: ${Keys.keysName(home)} didn't answer`,
              error,
            ),
          );
          return undefined;
        }
      },
    ),
  );
  return {
    last: null,
    none: answers.every((answer) => answer === "gone"),
    answered: !answers.includes(undefined),
  };
}

/** Each computer it had and each of its agents' containers: its queue, and then its row here. */
async function computers(
  context: Account.Context,
  mark: Deletion.Mark,
  after: number,
): Promise<Told> {
  const { env, entity, sql } = context;
  const org = entity.accountId;
  const token = await tokenOf(context);
  const rows = RunnerSql.selectEvery(sql, org, after, PAGE);
  const answers = await Promise.all(
    rows.map(async ({ id }): Promise<boolean> => {
      try {
        const { answer } = await RunnerQueueClient.goWithOrg(
          { RunnerQueueDomain: env.RunnerQueueDomain, token },
          { runnerId: id },
          { org, at: mark.at },
        );
        if (answer === "going") return true;
        if (answer === "not-its") {
          console.error(`deletion: runner ${id} isn't ${entity.login}'s`);
          return false;
        }
      } catch (error) {
        // Never set up, or gone with an answer that never got here.
        if (!(error instanceof HttpError) || error.status !== 404) {
          console.error(
            failureLine(`deletion: runner ${id} didn't answer`, error),
          );
          return false;
        }
      }
      RunnerSql.delete(sql, { accountId: org, id });
      return true;
    }),
  );
  return {
    last: rows.at(-1)?.place ?? null,
    none: after === 0 && rows.length === 0,
    answered: answers.every(Boolean),
  };
}

/**
 * Its Inbox and its Tenant (2), once this Account has nothing more for them and no plan of its goes on at Stripe,
 * whose end only this Account asks for.
 */
async function tenant(
  context: Account.Context,
  mark: Deletion.Mark,
): Promise<Told> {
  const { env, entity, sql } = context;
  const org = entity.accountId;
  const waits: Told = { last: null, none: false, answered: true };
  const { acked, lastSeq } = StreamSql.selectCursor(sql);
  if (
    acked < lastSeq ||
    !AuditSql.drained(sql) ||
    BillingSql.selectGoingOn(sql, org) !== undefined
  )
    return waits;
  await InboxClient.delete(
    {
      InboxDomain: env.InboxDomain,
      token: await signService({
        keys: env.SERVICE_KEYS,
        purpose: "delete",
        aud: ["repo"],
        acting: { for: org },
        rid: crypto.randomUUID(),
      }),
    },
    { accountId: org },
  );
  try {
    const { answer } = await TenantClient.goWithOrg(
      { TenantDomain: env.TenantDomain, token: await tokenOf(context) },
      { tenantId: org },
      mark.at,
    );
    if (answer === "going") return waits;
  } catch (error) {
    // Gone: its answer never got here.
    if (!(error instanceof HttpError) || error.status !== 404) throw error;
  }
  return { ...waits, none: true };
}

/** Its login, freed in the directory (1). */
async function name(
  context: Account.Context,
  mark: Deletion.Mark,
): Promise<Told> {
  const { accountId, login } = context.entity;
  await releaseLogin(
    { reads: context.directory, expected: DIRECTORY_MIGRATIONS },
    { id: accountId, login, at: mark.at },
  );
  return { last: null, none: true, answered: true };
}

const TELL: Readonly<
  Record<
    Deletion.RemovalPart,
    (
      context: Account.Context,
      mark: Deletion.Mark,
      after: number,
    ) => Promise<Told>
  >
> = { agents, repositories, projects, keys, computers, tenant, name };

export type {
  DeletionEndMessage as EndMessage,
  DeletionPartMessage as PartMessage,
};
export { PAGE, PART_COST, end, isOver, logOver, step };
