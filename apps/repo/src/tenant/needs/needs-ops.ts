// How a person's agents stand, worked out here for the agents this Tenant lists and told to that person's own
// Tenant (githost#157). Whose move it is gets judged as the person is told, from the rows as they are then, so
// a lead that stops needs one telling however many agents are under it, and nothing kept can drift.
import type { SqlStorage } from "@cloudflare/workers-types";
import { isAgentId } from "@githost/directory/read";
import { causeRow, isCause } from "@githost/lib/causes";
import { goalMessageId } from "@githost/lib/inbound";
import type { Migration } from "@githost/lib/migrate";
import { LEFT_MS, UNHEARD_LATE_MS } from "@githost/lib/unheard";
import {
  missing,
  type ReadPermission,
} from "../../events/event-permissions.ts";
import type * as Directory from "../directory/directory.ts";
import * as TenantAuth from "../tenant-auth.ts";
import type * as Tenant from "../tenant.ts";
import * as TenantSql from "../tenant-sql.ts";
import * as TimelineSql from "../timeline/timeline-sql.ts";
import * as ReachSql from "../reach/reach-sql.ts";
import { headOf as headOfAuthor } from "../reviews/author-head.ts";
import * as ReviewsSql from "../reviews/reviews-sql.ts";
import * as WaitingOps from "../waiting/waiting-ops.ts";
import * as ViewsOps from "../views/views-ops.ts";
import * as NeedsSql from "./needs-sql.ts";
import * as ChangesOps from "../listing/changes-ops.ts";
import * as Listing from "../listing/listing.ts";
import * as ListingSql from "../listing/listing-sql.ts";
import * as Needs from "./needs.ts";

/** The person an agent answers to: the head of its chain; before its chain is known, a person's own Tenant's. */
const headOf = (
  entity: Tenant.Context["entity"],
  row: Pick<NeedsSql.Row, "headId">,
): number | null =>
  row.headId ?? (entity.kind === "User" ? entity.tenantId : null);

/**
 * The agent whose move it is while it can act: the one it asked or that set its goal, or the one that made it, which is the only one
 * told that it stopped. Null where only a person can put it right.
 */
function leadOf(row: NeedsSql.Row): number | null {
  if (row.needs === "asks" || row.needs === "idle")
    return row.needsWho !== null && isAgentId(row.needsWho)
      ? row.needsWho
      : null;
  if (row.needs !== "stuck" || row.creatorId === null) return null;
  if (!isAgentId(row.creatorId) || row.cause === null || !isCause(row.cause))
    return null;
  if (causeRow(row.cause).move !== "maker") return null;
  // A spent budget says who can fund it: a person, or an agent that wasn't told, and it's the person's.
  return row.cause === "budget" && row.about !== `account:${row.creatorId}`
    ? null
    : row.creatorId;
}

/** The person whose move it is, with no agent able to make it. */
function personOf(
  entity: Tenant.Context["entity"],
  row: NeedsSql.Row,
): number | null {
  // An organization asked as a whole is nobody in particular.
  return row.needsWho !== null &&
    !isAgentId(row.needsWho) &&
    !(entity.kind === "Organization" && row.needsWho === entity.tenantId)
    ? row.needsWho
    : headOf(entity, row);
}

function agentOf(
  row: NeedsSql.Row,
  need: Needs.Need,
  person: number,
): Needs.Agent {
  // Its claim of done, and not a question: what it had asked another agent doesn't count beside that (githost#1152).
  const asked =
    need === "asks" &&
    (row.runAsks === null ||
      (row.goalState === "says_done" &&
        (isAgentId(row.runAsks) || row.runAsks !== row.needsWho)));
  const since =
    (need === "idle"
      ? row.goalIdleSince
      : need === "asks"
        ? asked
          ? row.claimedAt
          : row.asksAt
        : row.cause === null
          ? row.runSince
          : row.incidentSince) ?? row.changedAt;
  const window =
    need === "idle" && row.runState === "asleep" && row.runWindow !== null
      ? Listing.windowHeardBy(
          JSON.parse(row.runWindow) as Listing.WindowKept,
          person,
        )
      : undefined;
  return {
    agentId: row.agentId,
    need,
    why: need === "asks" ? (asked ? Needs.GOAL : row.asksOn) : row.cause,
    since,
    until:
      need === "waits"
        ? row.until
        : need === "unheard"
          ? since + UNHEARD_LATE_MS
          : null,
    lead: leadOf(row),
    // A question open in its session stops it in the middle, though its turn isn't over.
    working:
      need === "asks" ? Needs.inTurn(row) && row.asksOn !== "session" : null,
    startedBy:
      row.creatorId !== null && isAgentId(row.creatorId) ? row.creatorId : null,
    on:
      need === "asks" &&
      !asked &&
      row.asksOn === "mention" &&
      row.asksRepo !== null &&
      row.asksThing !== null
        ? { repoId: row.asksRepo, thing: row.asksThing }
        : null,
    message: null,
    others: 0,
    ...(window === undefined ? {} : { window }),
  };
}

/**
 * The message its person has of what `agent` asks them, by its id: the oldest they haven't answered, of those `open`, or the newest where
 * it hasn't read their answer yet, which their Inbox knows of (githost#953). */
function messageOf(
  sql: SqlStorage,
  agent: Needs.Agent,
  person: number,
  open: ReturnType<typeof WaitingOps.openTo>,
): string | null {
  if (agent.need !== "asks") return null;
  if (agent.why === Needs.GOAL)
    return goalMessageId(agent.agentId, agent.since);
  if (agent.why !== "message") return null;
  return (
    open.message?.id ??
    TimelineSql.selectQuestionTo(sql, agent.agentId, person, 0)?.id ??
    null
  );
}

/**
 * Who could put it right, as `person` may know it: themselves, or the agent that made this one, which is in the
 * chain they head. Anybody else who funds it, or whose machine it's on, isn't theirs to be told of here.
 */
function aboutOf(row: NeedsSql.Row, person: number): number | null {
  if (row.about === `account:${person}`) return person;
  return row.creatorId !== null && row.about === `account:${row.creatorId}`
    ? row.creatorId
    : null;
}

/**
 * The computer that has to be put right, where it's `person`'s own or the organization's here: the ones whose page
 * they can open. That it's anybody else's isn't theirs to be told.
 */
function runnerOf(
  entity: Tenant.Context["entity"],
  row: NeedsSql.Row,
  person: number,
): Needs.Group["runner"] {
  const [kind, id = ""] = (row.about ?? "").split(/:(.*)/s);
  const of = row.aboutOf;
  return kind === "runner" &&
    id !== "" &&
    of !== null &&
    (of === person || of === entity.tenantId)
    ? { id, of }
    : null;
}

/** One agent, as a group of its own. */
const alone = (
  entity: Tenant.Context["entity"],
  row: NeedsSql.Row,
  agent: Needs.Agent,
  person: number,
): Needs.Group => {
  const caused = agent.need === "stuck" || agent.need === "waits";
  return {
    need: agent.need,
    cause:
      caused && row.cause !== null && isCause(row.cause) ? row.cause : null,
    count: 1,
    since: agent.since,
    firstUntil: agent.until,
    lastUntil: agent.until,
    about: caused ? aboutOf(row, person) : null,
    lead: agent.lead,
    runner: caused ? runnerOf(entity, row, person) : null,
  };
};

/**
 * From when `agent`, whose lead can act, is its person's to hear of all the same; null: never. At once where it
 * hasn't heard what they last wrote to it, before it stopped or after: they believe that it's under way, and nobody reads it.
 */
function leftUntil(
  sql: SqlStorage,
  agent: Needs.Agent,
  person: number,
): number | null {
  if (agent.need !== "stuck") return null;
  return TimelineSql.unheardFrom(sql, agent.agentId, person)
    ? agent.since
    : agent.since + LEFT_MS;
}

/**
 * `person`'s agents' changes in an organization's repositories that nobody else will move (githost#1207), and when that's next to
 * be worked out though nothing happens. Only where the person has a role: one who only reads there is told too, and the
 * repository says as it's shown that the Merge isn't theirs, so that a role given or taken needs no telling.
 */
function changesFor(
  sql: SqlStorage,
  entity: Tenant.Context["entity"],
  person: number,
  now: number,
): {
  readonly changes: Needs.Changes | undefined;
  readonly later: number | null;
  /** How many of them are in repositories where the person may not merge, so nobody hears of those. */
  readonly unheard: number;
} {
  // A person's own Tenant answers them itself, about everybody's agents there (listing-ops.ts said).
  if (entity.kind !== "Organization")
    return { changes: undefined, later: null, unheard: 0 };
  const ranks = new Map<number, number>();
  const hasRole = ({ repoId }: { readonly repoId: number }): boolean => {
    const rank =
      ranks.get(repoId) ??
      ReachSql.rankOn(sql, repoId, person, { public: false, direct: true });
    ranks.set(repoId, rank);
    return rank > 0;
  };
  const few = (ids: readonly number[]): readonly number[] =>
    ids.slice(0, Needs.MAX_CHANGE_ACCOUNTS);
  // Its title stays here: the repository says what it's called to whoever may read it.
  const idsOf = (c: Listing.ToMerge | Listing.Still): Needs.Change => ({
    agentId: c.accountId,
    repoId: c.repoId,
    number: c.number,
    since: c.since,
  });
  const toMerge = ChangesOps.toMerge(sql, person, now, "head")
    .filter(hasRole)
    .slice(0, Needs.MAX_TO_MERGE)
    .map((c) => ({
      ...idsOf(c),
      approvers: few(c.approvers),
      ...(c.conflicts === undefined ? {} : { conflicts: c.conflicts }),
    }));
  const still = ChangesOps.named(
    ChangesOps.still(sql, person, now, "head").filter(hasRole),
  );
  return {
    changes:
      toMerge.length + still.pulls.length === 0
        ? undefined
        : {
            toMerge,
            still: still.pulls.map((c) => ({
              ...idsOf(c),
              waits: c.waits,
              on: few(c.on),
              ...(c.inConflict === true ? { inConflict: true as const } : {}),
              ...(c.sentBack === true ? { sentBack: true as const } : {}),
            })),
            stillMore: still.more,
          },
    later: ChangesOps.nextDue(sql, person, now),
    unheard: [...toMerge, ...still.pulls].filter(
      ({ repoId }) => (ranks.get(repoId) ?? 0) < ReachSql.rankOf("write"),
    ).length,
  };
}

/** The person a pull request's author answers to, kept with it from the first time that's known; undefined where nobody is to be told. */
function headed(
  context: Tenant.Context,
  repoId: number,
  number: number,
): number | undefined {
  const { sql, entity } = context;
  if (entity.kind !== "Organization") return undefined;
  const held = ReviewsSql.selectOpenHead(sql, repoId, number);
  if (held === undefined || !isAgentId(held.authorId)) return undefined;
  if (held.head !== null) return held.head;
  const head = headOfAuthor(sql, entity.tenantId, repoId, held.authorId);
  if (head !== undefined) ReviewsSql.setHead(sql, repoId, number, head);
  return head;
}

/**
 * `change` writes or removes a pull request here, in the caller's transaction: whoever its author answers to is told how
 * theirs stand, whether it was theirs to hear of before or is now.
 */
function changing(
  context: Tenant.Context,
  repoId: number,
  number: number,
  change: () => void,
): void {
  const before = headed(context, repoId, number);
  change();
  const after = headed(context, repoId, number);
  const now = Date.now();
  for (const person of new Set([before, after]))
    if (person !== undefined) ListingSql.tellPerson(context.sql, person, now);
}

/** A repository and all in it is leaving, before its rows go: whoever has a change open there is told how the rest stand. */
function leaving({ sql }: Pick<Tenant.Context, "sql">, repoId: number): void {
  const now = Date.now();
  for (const person of ReviewsSql.headsIn(sql, repoId))
    ListingSql.tellPerson(sql, person, now);
}

/**
 * An agent's chain is `chain` now, its maker first: as another person takes it over, or one above it, its open pull requests are
 * theirs to hear of, and no longer the other's. A chain that names no person changes nothing.
 */
function chained(
  { sql, entity }: Tenant.Context,
  agentId: number,
  chain: readonly number[],
): void {
  if (entity.kind !== "Organization") return;
  const head = chain.find((id) => !isAgentId(id));
  if (head === undefined || head === entity.tenantId) return;
  const before = ReviewsSql.moveHead(sql, agentId, head);
  if (before.size === 0) return;
  const now = Date.now();
  for (const person of new Set([...before, head]))
    if (person !== null) ListingSql.tellPerson(sql, person, now);
}

/** Whom each open pull request of an agent's answers to, for those here before that was kept, and those people told: a migration's, once. */
function fillHeads(sql: SqlStorage, now: number): void {
  const entity = TenantSql.select(sql);
  if (entity?.kind !== "Organization") return;
  const people = new Set<number>();
  for (const { repoId, number, authorId } of ReviewsSql.openByAgents(sql)) {
    const head = headOfAuthor(sql, entity.tenantId, repoId, authorId);
    if (head === undefined) continue;
    ReviewsSql.setHead(sql, repoId, number, head);
    people.add(head);
  }
  for (const person of people) {
    // Told whole, whatever was last sent: a Tenant on older code may have kept none of this. No word is ever this
    // one, and it isn't none either, so somebody with nothing left to hear of is told that too.
    if (NeedsSql.selectSent(sql, person) !== null)
      NeedsSql.putSent(sql, person, "{}");
    ListingSql.tellPerson(sql, person, now);
  }
}

/**
 * How things stand here for `person`: at most two pages of rows, and the agents whose move it might be. `later`: when
 * the next of those left to its lead, or of their changes, is theirs to hear of.
 */
function standing(
  sql: SqlStorage,
  entity: Tenant.Context["entity"],
  person: number,
  now: number,
): {
  readonly stands: Needs.Standing;
  readonly later: number | null;
  readonly unheard: number;
} {
  const most = Needs.MAX_COUNTED + 1;
  const below = NeedsSql.selectBelow(sql, person, most);
  // The chain of one made a moment ago isn't here yet: in a person's own Tenant it's theirs all the same.
  const unplaced =
    entity.kind === "User" && entity.tenantId === person
      ? NeedsSql.selectBelow(sql, null, most)
      : [];
  const asking = NeedsSql.selectAsking(sql, person, most);
  const rows = new Map(
    [...below, ...unplaced, ...asking].map((r) => [r.agentId, r]),
  );
  const leads = [
    ...new Set(
      [...rows.values()].flatMap((r) => {
        const lead = leadOf(r);
        return lead === null ? [] : [lead];
      }),
    ),
  ];
  const acting = new Set(
    NeedsSql.selectActing(sql, leads)
      .filter(Needs.canAct)
      .map((a) => a.accountId),
  );
  const groups: Needs.Group[] = [];
  const theirs: Needs.Agent[] = [];
  let later: number | null = null;
  for (const row of rows.values()) {
    if (!Needs.isNeed(row.needs)) continue;
    let agent = agentOf(row, row.needs, person);
    if (agent.lead !== null && acting.has(agent.lead)) {
      if (personOf(entity, row) !== person) continue;
      const from = leftUntil(sql, agent, person);
      if (from === null) continue;
      if (from > now) {
        later = Math.min(later ?? from, from);
        continue;
      }
      // It no longer waits for its lead: it's theirs, beside whatever else they have to put right.
      agent = { ...agent, lead: null };
    } else if (personOf(entity, row) !== person) continue;
    groups.push(alone(entity, row, agent, person));
    theirs.push(agent);
  }
  const rank = (a: Needs.Agent): number => Needs.NEEDS.indexOf(a.need);
  const before = (a: Needs.Agent, b: Needs.Agent): number =>
    a.since === b.since ? a.agentId - b.agentId : a.since - b.since;
  theirs.sort((a, b) => (a.need === b.need ? before(a, b) : rank(a) - rank(b)));
  const { changes, later: due, unheard } = changesFor(sql, entity, person, now);
  if (due !== null) later = Math.min(later ?? due, due);
  const stands: Needs.Standing = {
    agents: Needs.NEEDS.flatMap((need) =>
      theirs.filter((a) => a.need === need).slice(0, Needs.MAX_NAMED),
    ).map((a) => {
      if (a.need !== "asks") return a;
      const open = WaitingOps.openTo(sql, a.agentId, person);
      return {
        ...a,
        // Since the one it shows was asked, whatever it has asked since.
        since: a.why === "message" ? (open.message?.at ?? a.since) : a.since,
        message: messageOf(sql, a, person, open),
        // Its goal, a key or a start that waits isn't one of its questions, so nothing is counted beside those.
        others:
          a.why === "message" || a.why === "mention"
            ? Math.max(0, open.count - 1)
            : 0,
      };
    }),
    groups: Needs.groupsOf(groups),
    more:
      below.length === most ||
      unplaced.length === most ||
      asking.length === most,
    ...(changes === undefined ? {} : { changes }),
  };
  return { stands, later, unheard };
}

/** needs/tell: tell `person` how things stand here, unless that's what they were last told. No calls. */
function tell(context: Tenant.Context, person: number, now: number): void {
  const { sql, entity, storage } = context;
  storage.transactionSync(() => {
    const { stands, later, unheard } = standing(sql, entity, person, now);
    if (later !== null) ListingSql.tellPerson(sql, person, later);
    const body = Needs.isNone(stands) ? null : JSON.stringify(stands);
    if (body === NeedsSql.selectSent(sql, person)) return;
    NeedsSql.putSent(sql, person, body);
    // To see how often it happens that a finished change has nobody to hear of it (githost#1207).
    if (unheard > 0)
      console.info(
        `needs: ${String(unheard)} finished changes in t${String(entity.tenantId)} have nobody to hear of them: their agents' person may not merge there`,
      );
    if (person === entity.tenantId)
      NeedsSql.putTold(sql, person, entity.tenantId, body);
    else ViewsOps.needsTold(context, person, stands, now);
  });
}

/**
 * What was last told of agents listed here, without those whose goal has been answered since: they're told of again a
 * moment later, and somebody who has just said Done would be asked for it again (githost#1098). A point read each.
 */
function withoutAnswered(
  sql: SqlStorage,
  stands: Needs.Standing,
): Needs.Standing {
  const waits = (a: Needs.Agent): boolean =>
    a.need === "asks" && a.why === Needs.GOAL;
  const asks = new Set(
    NeedsSql.selectActing(
      sql,
      stands.agents.filter(waits).map((a) => a.agentId),
    ).flatMap((r) => (r.needs === "asks" ? [r.accountId] : [])),
  );
  const over = stands.agents.filter((a) => waits(a) && !asks.has(a.agentId));
  return over.length === 0
    ? stands
    : {
        ...stands,
        agents: stands.agents.filter((a) => !over.includes(a)),
        groups: stands.groups.flatMap((g) => {
          const count =
            g.need === "asks"
              ? g.count - over.filter((a) => a.lead === g.lead).length
              : g.count;
          return count <= 0 ? [] : [{ ...g, count }];
        }),
      };
}

/**
 * What a word says to `reader`: with a token limited to some repositories or permissions, only of what it may read there. How many
 * more changes there are is left out then, since the word doesn't say which those are.
 */
function readable(
  stands: Needs.Standing,
  reader: Directory.Reader,
): Needs.Standing {
  if (reader.kind !== "account") return stands;
  const { tokenRepos } = reader;
  const lacks = missing(reader);
  if (tokenRepos === null && lacks.size === 0) return stands;
  const reads = (
    { repoId }: { readonly repoId: number },
    ...asks: readonly ReadPermission[]
  ): boolean =>
    (tokenRepos === null || tokenRepos.includes(repoId)) &&
    !asks.some((p) => lacks.has(p));
  const { changes, ...rest } = stands;
  const pull = (c: Needs.Change): boolean => reads(c, "pull_requests");
  const toMerge = changes?.toMerge.filter(pull) ?? [];
  const still = changes?.still.filter(pull) ?? [];
  return {
    ...rest,
    // An issue or a pull request: the word doesn't say which, so it asks for both.
    agents: rest.agents.map((a) =>
      a.on === null || reads(a.on, "issues", "pull_requests")
        ? a
        : { ...a, on: null },
    ),
    ...(toMerge.length + still.length === 0
      ? {}
      : { changes: { toMerge, still, stillMore: 0 } }),
  };
}

/** The last word of each Tenant about the reader's agents, at that person's own. */
function told(access: Tenant.ContextAccess): Needs.Answer {
  const { sql } = access.context;
  const accountId = TenantAuth.principalOf(access).id;
  const reader = TenantAuth.readerOf(access);
  return {
    standings: NeedsSql.selectTold(sql, accountId).map((r) => {
      const stands = Needs.standingOf(JSON.parse(r.body));
      if (stands === null) throw new Error("needs_told: a body that isn't one");
      return {
        sourceId: r.sourceId,
        ...readable(
          r.sourceId === accountId ? withoutAnswered(sql, stands) : stands,
          reader,
        ),
      };
    }),
  };
}

/** After the listing's, the reviews' and the queue's: it reads who each agent answers to, and queues a telling. */
const changesMigrations: readonly Migration[] = [
  {
    aspect: "needs",
    version: 2,
    name: "changes",
    run: (storage) => {
      fillHeads(storage.sql, Date.now());
    },
  },
];

export {
  changesMigrations as migrations,
  chained,
  changing,
  leaving,
  standing,
  tell,
  told,
};
