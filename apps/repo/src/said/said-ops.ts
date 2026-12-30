// The said aspect's ops: a status that names this repository is read here, and one that names an issue
// here is read as a comment on it is. The same status may have a copy in each repository it names.
//
// Who may put one here: an agent with a role in this repository whose token and grant allow writing
// what it's listed under (writeAction). The role matters on a public repository, where anyone signed in may comment: without
// it a stranger's agent could put itself on the page of who's working here.
//
// Who may read one: whoever has a role here, which being public doesn't give. Anyone else who reads the
// issues reads them only while an administrator has said so (the setting publicStatuses), and then
// only what was said while the repository was already theirs to read. What else its words name counts
// for both (said-names-ops.ts), and so do the issues and pull requests here that they name, for a
// credential that reads one kind alone (said-kinds.ts). One that isn't the reader's is answered as one that isn't here. A
// removal still finds it.
//
// Removing is judged where it's asked for and done everywhere, the home and the other copies first.
// So a failure leaves the status listed where the caller saw it, and asking again finishes.
import type { SqlStorage } from "@cloudflare/workers-types";
import { HttpError } from "@githost/lib/http-error";
import { mergeLeft } from "@githost/lib/merge-list";
import * as GoalsHeld from "../goals/goals-held.ts";
import * as ActedSql from "../acted/acted-sql.ts";
import type { Answer as CanAnswer } from "../repo/can.ts";
import { can, canEither, withheldBy } from "../repo/can.ts";
import { actingOf } from "../repo/acting.ts";
import { rank, type Action } from "../repo/actions.ts";
import * as RepoSql from "../repo/repo-sql.ts";
import type * as Repo from "../repo/repo.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as MergeOps from "../merge/merge-ops.ts";
import * as MergeReviewers from "../merge/merge-reviewers.ts";
import type * as Merge from "../merge/merge.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import * as Status from "../tenant/status/status.ts";
import * as SaidKinds from "./said-kinds.ts";
import { reposNamedIn } from "./said-names.ts";
import * as SaidNamesOps from "./said-names-ops.ts";
import * as Said from "./said.ts";
import * as SaidSql from "./said-sql.ts";

/**
 * What putting a status here, or taking it down, asks for: as a comment does, writing the issue or
 * pull request it's listed under. An issue's where it's listed under none, or under one that isn't here.
 */
const writeAction = (sql: SqlStorage, issue: Said.Issue | null): Action =>
  issue !== null &&
  IssuesSql.selectKinds(sql, [issue.number]).get(issue.number) === "pulls"
    ? "pulls:write"
    : "issues:write";

/** `POST /statuses`, once can() has allowed its writeAction: what it names (1 call), who may be told of each (5), then the copy, with both. */
async function keep(
  access: Repo.ContextAccess,
  answer: CanAnswer,
  def: Said.Def,
): Promise<Said.Readers> {
  const { accountId, ownerId, kind } = answer.subject;
  if (kind !== "agent" || accountId === null || ownerId !== def.homeId)
    throw new HttpError({
      status: 403,
      type: "not-an-agent",
      message: "Only an agent says what it's on, from its own home",
    });
  if (!answer.inside)
    throw new HttpError({
      status: 403,
      type: "no-role",
      message: "You have no role in this repository",
    });
  const { context } = access;
  const names = await SaidNamesOps.namesOf(
    context,
    def.text,
    def.first?.repoId ?? null,
  );
  const open = await SaidNamesOps.openAmong(
    context,
    names === "hidden" ? [] : names,
  );
  context.storage.transactionSync(() => {
    SaidSql.insert(
      context.sql,
      accountId,
      def,
      SaidNamesOps.whenSaid(names, open, context.entity.visibility),
    );
    ActedSql.note(context.sql, accountId, def.at);
    // Naming an issue subscribes the agent to it, as taking part would: it hears what's said there
    // until it unsubscribes itself, whatever it names next (issues-sql.ts subscribe). The one it names
    // first: the rest are named in passing.
    const named = def.first === null ? def.issue : null;
    if (
      named !== null &&
      IssuesSql.selectRow(context.sql, named.number) !== undefined
    )
      IssuesSql.subscribe(
        context.sql,
        named.number,
        [accountId],
        "status",
        def.at,
      );
  });
  const shown = shownBy(open);
  const { visibility, settings } = context.entity;
  return {
    visibility,
    open:
      visibility !== "private" &&
      settings.publicStatuses &&
      shown("outside", names),
    shown: shown("inside", names),
  };
}

/** Who asks: with a role here or without, and the kind their credential doesn't read, if any. */
interface Asking {
  /** Undefined for someone without a role, while the setting doesn't show them these. */
  readonly reader: SaidNamesOps.Reader | undefined;
  readonly lacks: CanAnswer["lacks"];
}

/**
 * Who asks, where reading issues or pull requests is allowed: "inside" with a role here; "outside",
 * someone else, while the setting shows them these.
 */
async function askingOf(access: Repo.ContextAccess): Promise<Asking> {
  const { inside, lacks } = await canEither(access, true);
  const { publicStatuses } = access.context.entity.settings;
  return {
    reader: inside ? "inside" : publicStatuses ? "outside" : undefined,
    lacks,
  };
}

/**
 * How `asking` stands to one status: where it names the kind their credential doesn't read, no better than
 * someone without a role, and not at all where the repository isn't public.
 */
function readerOf(
  { entity, sql }: Repo.Context,
  { reader, lacks }: Asking,
  said: Said.Val,
): SaidNamesOps.Reader | undefined {
  if (SaidKinds.readsKinds({ entity, sql }, lacks, said)) return reader;
  return entity.visibility === "public" && entity.settings.publicStatuses
    ? "outside"
    : undefined;
}

/**
 * Whether the repository, and every other its words name, was already the reader's to read when this was
 * said: unknown is not.
 */
const saidTo = (
  context: Repo.Context,
  reader: SaidNamesOps.Reader,
  kept: SaidSql.Kept,
): boolean =>
  reader === "inside" ||
  kept.visibility === "public" ||
  (kept.visibility === "internal" && context.entity.visibility === "internal");

/** Which of these may be shown now and to whom, by what each names (5 calls at most, none when none names another). */
async function shownAmong(
  context: Repo.Context,
  all: readonly SaidNamesOps.Names[],
): Promise<
  (reader: SaidNamesOps.Reader, names: SaidNamesOps.Names) => boolean
> {
  const open = await SaidNamesOps.openAmong(
    context,
    all.flatMap((names) => (names === "hidden" ? [] : names)),
  );
  return shownBy(open);
}

const shownBy =
  (open: SaidNamesOps.Open) =>
  (reader: SaidNamesOps.Reader, names: SaidNamesOps.Names): boolean =>
    names !== "hidden" && names.every((id) => open[reader].has(id));

/**
 * What a copy's words name. One kept before that was is shown only when its words name one repository
 * at most: the issue's is the first they name, so that one is this.
 */
function namesOf(
  context: Repo.Context,
  kept: SaidSql.Kept,
): SaidNamesOps.Names {
  if (kept.names !== undefined) return kept.names;
  const { text, issue, removed } = kept.said;
  // Only a removal, of one that was never kept here: nothing was said, so there's no place to keep.
  if (issue === null && removed !== null) return "hidden";
  const named = reposNamedIn(text, context.env.PUBLIC_ORIGIN);
  const first = Status.namedIn(text);
  return named.length === 0 ||
    (named.length === 1 && first?.repo?.toLowerCase() === named[0])
    ? []
    : "hidden";
}

const notHere = (): HttpError =>
  new HttpError({
    status: 404,
    type: "not-found",
    message: "No such status here",
  });

/** `GET /statuses/:homeId/:statusId`. */
async function get(
  access: Repo.ContextAccess,
  ref: Said.Ref,
): Promise<Said.Val> {
  const { context } = access;
  const asking = await askingOf(access);
  const kept = SaidSql.select(context.sql, ref);
  if (kept === undefined) throw notHere();
  const reader = readerOf(context, asking, kept.said);
  if (reader === undefined || !saidTo(context, reader, kept)) throw notHere();
  const names = namesOf(context, kept);
  if (!(await shownAmong(context, [names]))(reader, names)) throw notHere();
  return kept.said;
}

/**
 * `GET /statuses`: a page, newest first. Where some can't be shown, those after them fill the page,
 * from at most MAX_PAGE + 1 looked at. None for whoever they aren't shown to. Where there are none at
 * all, the reader's role isn't asked: every issue's page reads this, and most have none.
 */
async function list(
  access: Repo.ContextAccess,
  q: Said.Query,
): Promise<Said.List> {
  const { context } = access;
  const none = { statuses: [], next: null };
  if (SaidSql.list(context.sql, { ...q, limit: 1 }).length === 0) {
    const { lacks } = await canEither(access, false);
    return { ...none, ...withheldBy(lacks) };
  }
  const asking = await askingOf(access);
  const withheld = withheldBy(asking.lacks);
  if (asking.reader === undefined) return { ...none, ...withheld };
  const read = (limit: number) =>
    SaidSql.list(context.sql, { ...q, limit }).map((kept) => {
      const reader = readerOf(context, asking, kept.said);
      return reader !== undefined && saidTo(context, reader, kept)
        ? { ...kept, reader, names: namesOf(context, kept) }
        : { ...kept, reader: "outside" as const, names: "hidden" as const };
    });
  const plain = ({ names }: { readonly names: SaidNamesOps.Names }) =>
    names !== "hidden" && names.length === 0;
  let looked = q.limit + 1;
  let rows = read(looked);
  if (!rows.every(plain)) {
    looked = Said.MAX_PAGE + 1;
    rows = read(looked);
  }
  const shown = await shownAmong(
    context,
    rows.map((r) => r.names),
  );
  const open = rows.filter((r) => shown(r.reader, r.names));
  const page = open.slice(0, q.limit);
  // More that can be shown, or more that wasn't looked at.
  const next =
    open.length > q.limit
      ? page.at(-1)?.seq
      : rows.length === looked
        ? rows.at(-1)?.seq
        : undefined;
  return {
    statuses: page.map((r) => r.said),
    next: next ?? null,
    ...withheld,
  };
}

/** `DELETE /statuses/:homeId/:statusId` by a caller here: judged, removed at the home (1), then here. */
async function remove(
  access: Repo.ContextAccess,
  ref: Said.Ref,
  now: number,
): Promise<void> {
  const { context } = access;
  const said = SaidSql.select(context.sql, ref)?.said;
  const acting = actingOf(
    access,
    await can(access, writeAction(context.sql, said?.issue ?? null)),
  );
  if (said === undefined) throw notHere();
  const by = acting.actor.accountId;
  if (by !== said.agentId && rank(acting.role) < rank("triage"))
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "only the agent that said it or someone with triage access",
    });
  if (said.removed !== null) return;
  const removed = { by, at: now };
  await context.ports.tenant.removeStatus(ref.homeId, ref.statusId, {
    repoId: context.entity.repoId,
    ...removed,
  });
  SaidSql.remove(context.sql, ref, said.agentId, removed);
}

/**
 * What landed for `number` since `since`, naming no pull request to a caller who may not read them. Where there's none to
 * name, what an agent last said of the issue: somebody asking what the money gave has nothing else to go by
 * (githost#1133). It's shown to fewer than list() shows it to, so that it needs no call: a role here, a credential that
 * reads both kinds, and words that name no other repository.
 */
function landedOf(
  context: Repo.Context,
  number: number,
  since: number,
  { withheld, inside, lacks }: Pick<CanAnswer, "withheld" | "inside" | "lacks">,
): Said.Landed {
  const { sql, entity } = context;
  const { pull, ...landed } = IssuesSql.selectLanded(
    sql,
    entity.repoId,
    number,
    since,
    Said.LANDED_LOOK,
  );
  if (withheld.includes("pulls")) return landed;
  if (pull !== undefined) return { ...landed, pull };
  if (!inside || lacks.length > 0) return landed;
  const last = SaidSql.list(sql, {
    of: { kind: "issue", number },
    before: null,
    limit: Said.LAST_SAID_LOOK,
  }).find(({ said }) => said.removed === null && said.first === null);
  if (last === undefined || last.said.at < since) return landed;
  // Not an earlier one in its place: it would read as the last thing said, and may no longer be so.
  const names = namesOf(context, last);
  if (names === "hidden" || names.length > 0) return landed;
  const { agentId, at, text } = last.said;
  const [first = ""] = text.trim().split(/\n\s*\n/);
  return {
    ...landed,
    said: { by: agentId, at, text: first.slice(0, Said.LAST_SAID_TEXT) },
  };
}

/**
 * Of `numbers`, how the first Said.MAX_MERGE_STATES pull requests that are approved or conflict stand against their base's rules. An archived
 * repository merges nothing. A subrequest where a rule wants approvals, whose givers' roles are the Tenant's to say.
 */
async function mergeStates(
  access: Repo.ContextAccess,
  numbers: readonly number[],
): Promise<ReadonlyMap<number, Merge.MergeableState>> {
  const { sql, entity } = access.context;
  const approved = numbers
    .filter((n) => {
      const pull = PullsSql.selectRow(sql, n);
      return (
        pull?.decision === "approved" ||
        (pull?.mergeable === "conflicting" && pull.factsHead === pull.headOid)
      );
    })
    .slice(0, Said.MAX_MERGE_STATES);
  if (approved.length === 0) return new Map();
  if (entity.settings.archived)
    return new Map(approved.map((n) => [n, "blocked" as const]));
  const reviewers = await MergeReviewers.reviewersToShow(access, approved);
  return new Map(
    approved.map((n) => [
      n,
      MergeOps.standing(access, n, reviewers).mergeableState,
    ]),
  );
}

/** Where a pull request with a merge state is, and when `reader` last commented there. */
function mergeOf(
  sql: SqlStorage,
  number: number,
  reader: number | null,
): Said.MergeOf | undefined {
  const pull = PullsSql.selectRow(sql, number);
  if (pull === undefined) return undefined;
  const wrote =
    reader === null
      ? undefined
      : IssuesSql.selectCommentedAt(sql, number, reader);
  return {
    head: pull.headOid,
    base: pull.baseRef.replace(/^refs\/heads\//, ""),
    ...(wrote === undefined ? {} : { wroteByYou: wrote }),
  };
}

/**
 * `GET /statuses/issues`, without what's `withheld` from the caller, and which open issues they may close: with `since`, what landed for the first of them since then, and
 * with `left`, what the first pull requests merged since its `since` still leave for the caller, by what can() answered,
 * and when the caller asked for changes on the first open ones. With `closing`, `caller` is their exact role, and the
 * first ones they may close say whose goal they are.
 */
function issues(
  { context }: Repo.ContextAccess,
  numbers: readonly number[],
  caller: Pick<
    CanAnswer,
    "withheld" | "role" | "subject" | "inside" | "lacks" | "byOrg"
  >,
  since: number | undefined,
  left:
    | {
        readonly since: number;
        readonly caller: Pick<CanAnswer, "pushes" | "subject">;
      }
    | undefined,
  closing: boolean,
  states: ReadonlyMap<number, Merge.MergeableState>,
): Said.IssueNow[] {
  const { sql, entity } = context;
  const { withheld, role, subject } = caller;
  const first = new Set(numbers.slice(0, Said.MAX_LANDED));
  const titles = IssuesSql.selectTitles(sql, numbers).filter(
    (t) => !withheld.includes(t.isPull ? "pulls" : "issues"),
  );
  // In the order asked for: the first are the ones that matter most.
  const merged = new Set(
    titles.flatMap((t) => (t.state === "merged" ? [t.number] : [])),
  );
  const isPublic = RepoSql.select(sql)?.visibility === "public";
  const lefts = new Map(
    left === undefined || merged.size === 0
      ? []
      : IssuesSql.selectMergedBodies(
          sql,
          numbers.filter((n) => merged.has(n)).slice(0, Said.MAX_LEFT),
          left.since,
        ).map(
          (p) =>
            [
              p.number,
              {
                mergedByYou:
                  p.mergedById !== null &&
                  p.mergedById === left.caller.subject.accountId,
                left: mergeLeft(p.body, {
                  writes: left.caller.pushes,
                  isPublic,
                  relation: p.relation,
                }),
              },
            ] as const,
        ),
  );
  const open = new Set(
    titles.flatMap((t) => (t.isPull && t.state === "open" ? [t.number] : [])),
  );
  const reader = left?.caller.subject.accountId ?? null;
  const changes = new Map(
    left === undefined || reader === null || open.size === 0
      ? []
      : PullsSql.selectChangesAsked(
          sql,
          numbers.filter((n) => open.has(n)).slice(0, Said.MAX_LEFT),
          reader,
        ).map((c) => [c.number, { changesByYou: c.at }] as const),
  );
  // As an edit judges it (issues-ops.ts applyIssueEdit): triage, or its author. An archived repository closes nothing.
  const closes = (authorId: number): boolean =>
    subject.accountId !== null &&
    !entity.settings.archived &&
    (rank(role) >= rank("triage") || subject.accountId === authorId);
  // Whoever is about to close it hears which of their agents it would be closed under (githost#1142).
  const goalOf = (number: number): Pick<Said.IssueNow, "goalOf"> => {
    if (!closing || subject.accountId === null || !first.has(number)) return {};
    // A goal is told only to a credential that reads both kinds, as what an agent said is (landedOf).
    if (caller.lacks.length > 0) return {};
    const held = GoalsHeld.answering(
      sql,
      number,
      {
        accountId: subject.accountId,
        ofOrg: caller.byOrg ? entity.ownerId : undefined,
        writes: rank(role) >= rank("write"),
      },
      Said.MAX_GOAL_OF,
    );
    return held.length === 0 ? {} : { goalOf: held.map((h) => h.agentId) };
  };
  return titles.map(({ number, authorId, ...now }) => ({
    issue: { number },
    ...now,
    ...(!now.isPull && now.state === "open" && closes(authorId)
      ? { mayClose: true as const, ...goalOf(number) }
      : {}),
    ...lefts.get(number),
    ...changes.get(number),
    ...(open.has(number) &&
    left?.caller.pushes === true &&
    !entity.settings.archived
      ? { mayMerge: true as const }
      : {}),
    ...(open.has(number) && states.has(number)
      ? {
          mergeState: states.get(number),
          mergeOf: mergeOf(sql, number, reader),
        }
      : {}),
    ...(since === undefined || now.isPull || !first.has(number)
      ? {}
      : {
          landed: landedOf(context, number, since, caller),
        }),
  }));
}

export {
  askingOf,
  get,
  issues,
  mergeStates,
  keep,
  list,
  namesOf,
  readerOf,
  remove,
  saidTo,
  shownAmong,
  writeAction,
};
