// The asked-for aspect's ops: every goal the owner's agents were given, found by the words it was asked in (githost#1126,
// #1127), and kept as goals, chains and issues' titles change.
//
// A goal's words are for whoever answers for the agent now, as on its page of the goals it had, a retired agent's
// included; an issue's title is for whoever reads its repository as well. So each match is judged for this reader before
// anything is counted, cut or put in order, and before it's decided that no goal has every word: what they're answered is
// what they'd be answered if the goals they may not read weren't there. FTS5's own rank counts words over the whole index,
// theirs or not, so it isn't used.
import { HttpError } from "@githost/lib/http-error";
import * as DirectoryOps from "../directory/directory-ops.ts";
import type * as Directory from "../directory/directory.ts";
import * as DirectorySql from "../directory/directory-sql.ts";
import * as ListingGoal from "../listing/listing-goal.ts";
import * as ListingOps from "../listing/listing-ops.ts";
import * as ListingSql from "../listing/listing-sql.ts";
import * as Listing from "../listing/listing.ts";
import * as StatusOps from "../status/status-ops.ts";
import * as StatusSql from "../status/status-sql.ts";
import * as TenantAuth from "../tenant-auth.ts";
import { isInt, isObject, isStr } from "../tenant-parse.ts";
import type * as Tenant from "../tenant.ts";
import * as AskedFor from "./asked-for.ts";
import { nearlySame } from "@githost/directory/tokens";
import {
  chainWord,
  matchOf,
  whichWord,
  wordsOf,
  type Which,
} from "./asked-for-query.ts";
import * as AskedForSql from "./asked-for-sql.ts";

/** The most matches one search puts in order and judges, those asked last. A member's are among their own agents' alone. */
const JUDGED = 500;
/** The longest `q` read. */
const MAX_QUERY = 256;

/** How many of a reader's own that are done Home hears of an owner: a week's, for whoever asks a few a day (githost#1130). */
const DONE = 30;
/** The newest of them read to find those; past them, the answer says there's more. */
const DONE_SCAN = 32;
/** How far back Home looks for them, as for closed issues. */
const DONE_MS = 9 * 86_400_000;
/** How many Home hears of that ended without being done, and the newest read to find those. */
const LEFT = 10;
const LEFT_SCAN = 12;
/** The rows it reads for those, at most: each, the goal after it, its agent, and what that last said. */
const LEFT_ROWS = 160;
/** The most of a reader's own that one page of all they asked for reads (githost#1169). */
const OWN = 50;
/**
 * How many of what isn't done it reads for each one it's asked for: those that are put aside (Own's `aside`) stand among them,
 * and a page full of those would hide the one they forgot.
 */
const PAST_ASIDE = 4;
/** The most starts waiting for the reader's own computer beside them. */
const STARTS = 10;
/** The rows GET /agents/home reads for them, at most (asked-for.test.ts): each, and whether the reader still reads its agent and its issue's repository. */
const DONE_ROWS = 320;

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

/** GET /agents/asked-for's question. */
function queryOf(params: URLSearchParams): AskedFor.Query {
  const q = params.get("q") ?? "";
  if (q.trim() === "" || q.length > MAX_QUERY)
    throw invalid("q: 1 to " + String(MAX_QUERY) + " characters");
  const count = (name: string, unsaid: number, least: number): number => {
    const n = Number(params.get(name) ?? String(unsaid));
    if (!Number.isSafeInteger(n) || n < least || n > Listing.MAX_PAGE)
      throw invalid(
        name + ": " + String(least) + " to " + String(Listing.MAX_PAGE),
      );
    return n;
  };
  return { q, limit: count("limit", 30, 1), earlier: count("earlier", 0, 0) };
}

/** GET /agents/asked's question. */
function ownQueryOf(params: URLSearchParams): AskedFor.OwnQuery {
  const list = params.get("list");
  if (list !== "open" && list !== "done") throw invalid("list: open or done");
  const whole = (name: string, unsaid: number): number => {
    const n = Number(params.get(name) ?? String(unsaid));
    if (!Number.isSafeInteger(n) || n < 1)
      throw invalid(name + ": a whole number");
    return n;
  };
  const limit = whole("limit", OWN);
  if (limit > OWN) throw invalid("limit: 1 to " + String(OWN));
  const first = !params.has("before");
  return {
    list,
    limit,
    before: {
      id: whole("before", Number.MAX_SAFE_INTEGER),
      // Past those with a moment, `before` stands alone.
      at:
        first || params.has("at") ? whole("at", Number.MAX_SAFE_INTEGER) : null,
    },
  };
}

/** PUT /agents/goals's body. */
function toldAgainOf(body: unknown): AskedFor.ToldAgain {
  if (
    !isObject(body) ||
    !isInt(body.accountId) ||
    !isInt(body.after) ||
    !isInt(body.until) ||
    !Array.isArray(body.goals) ||
    body.goals.length > AskedFor.MAX_TOLD
  )
    throw invalid(
      "accountId, after, until, and goals: at most " +
        String(AskedFor.MAX_TOLD),
    );
  const { accountId, after, until } = body;
  const goals = body.goals.map((g: unknown): AskedFor.Told => {
    const state = isObject(g)
      ? ListingGoal.STATES.find((x) => x === g.state)
      : undefined;
    const claim =
      isObject(g) && g.claim !== null ? ListingGoal.claimOf(g.claim) : null;
    const called =
      isObject(g) && g.called !== null ? ListingGoal.callOf(g.called) : null;
    if (
      !isObject(g) ||
      !isInt(g.setAt) ||
      g.setAt <= after ||
      g.setAt > until ||
      !isInt(g.setBy) ||
      !isStr(g.words) ||
      g.words === "" ||
      g.words.length > ListingGoal.MAX_WHOLE ||
      state === undefined ||
      claim === undefined ||
      called === undefined
    )
      throw invalid("goals: each a goal, set after `after` and by `until`");
    const { setAt, setBy, words } = g;
    return { setAt, setBy, words, state, claim, called };
  });
  return { accountId, after, until, goals };
}

/** Whether the reader may read the repository `id`, each asked of the rows once. */
function readsRepo(access: Tenant.ContextAccess): (id: number) => boolean {
  const reader = TenantAuth.readerOf(access);
  const known = new Map<number, boolean>();
  return (id) => {
    const held = known.get(id);
    if (held !== undefined) return held;
    const reads =
      reader.kind === "account" &&
      DirectoryOps.standing(access.context, reader, [id]).get(id)?.reads ===
        true;
    known.set(id, reads);
    return reads;
  };
}

/** What one reader's search is judged by. */
interface Search {
  readonly access: Tenant.ContextAccess;
  readonly words: readonly string[];
  readonly above: number | undefined;
  readonly repo: (id: number) => boolean;
}

/** Failing branches whose agents one read looks for, as many as Home shows; the agents looked at for each; those named. */
const WORKING = { repos: 3, look: 10, named: 3 } as const;

/**
 * `repos` with who's at work on what's about each failing branch (githost#1132), or, where nobody is, which agents it's
 * assigned to (githost#1130), for whoever may read those goals, as `find` judges it. Somebody outside, a visitor, or a
 * token that doesn't read an agent's words gets `repos` as they are, never a refusal: the repositories are still theirs to
 * read.
 */
function withWorking(
  access: Tenant.ContextAccess,
  repos: readonly Directory.NamedEntry[],
): readonly Directory.NamedEntry[] {
  if (
    !TenantAuth.actsAsPrincipal(access) ||
    !TenantAuth.isInside(access, TenantAuth.principalOf(access)) ||
    StatusOps.lacksForWords(access).length > 0
  )
    return repos;
  const reads = readsRepo(access);
  const failing = repos
    .flatMap(({ repoId, ownerLogin, name, checks }) =>
      checks?.state === "failing" && checks.on !== null
        ? [
            {
              repoId,
              issue: `${ownerLogin}/${name}#${String(checks.on.number)}`,
              since: checks.since ?? 0,
            },
          ]
        : [],
    )
    .toSorted((a, b) => a.since - b.since)
    .slice(0, WORKING.repos);
  type Who = Pick<Directory.NamedEntry, "working" | "assigned">;
  const on = new Map<number, Who>(
    failing.flatMap(({ repoId, issue }): (readonly [number, Who])[] => {
      if (!reads(repoId)) return [];
      const found: Directory.NamedWorker[] = [];
      for (const a of ListingSql.selectOnIssue(
        access.context.sql,
        issue,
        WORKING.look,
      )) {
        if (ListingOps.readsStatus(access, a.accountId)) found.push(a);
        if (found.length === WORKING.named) break;
      }
      if (found.length > 0) return [[repoId, { working: found }]];
      const assigned = DirectorySql.selectAssigned(
        access.context.sql,
        repoId,
      ).flatMap((id): Directory.NamedWorker[] => {
        const agent = ListingSql.select(access.context.sql, id);
        return agent === undefined ||
          agent.revokedAt !== null ||
          !ListingOps.readsStatus(access, id)
          ? []
          : [{ accountId: id, login: agent.login }];
      });
      return assigned.length === 0 ? [] : [[repoId, { assigned }]];
    }),
  );
  return repos.map((r) => ({ ...r, ...on.get(r.repoId) }));
}

/** Whether one is an earlier asking of what a later one of its agent's, in `later`, asks in nearly the same words. */
const askedAgain = (
  job: AskedFor.Kept,
  later: readonly AskedFor.Kept[],
): boolean =>
  !job.now &&
  job.called === null &&
  later.some(
    (l) =>
      l.accountId === job.accountId &&
      l.setAt > job.setAt &&
      nearlySame(l.title ?? l.words, job.title ?? job.words),
  );

/**
 * The first `most` goals with the words, of those the reader may read: every word, or (`any`) those with the most of them
 * first, and then whichever was asked last. All that match are put in order before they're judged, so the best isn't cut
 * off, and each one's place rests on itself alone. One that was asked again in nearly the same words, and is in `later` or
 * here, isn't said twice.
 */
function readable(
  { access, words, above, repo }: Search,
  which: Which,
  any: boolean,
  most: number,
  later: readonly AskedFor.Kept[],
): readonly AskedFor.Kept[] {
  if (most === 0) return [];
  const { sql } = access.context;
  const matched = AskedForSql.matching(
    sql,
    matchOf(words, any, which, above),
    JUDGED,
  );
  const has = new Map(matched.map((m) => [m.id, 0]));
  // They're the newest that have any of the words, so each word alone finds no more than these from the oldest of them on.
  const oldest = matched.at(-1)?.id;
  if (any && oldest !== undefined)
    for (const word of words)
      for (const id of AskedForSql.matchingFrom(
        sql,
        matchOf([word], false, which, above),
        oldest,
      ))
        has.set(id, (has.get(id) ?? 0) + 1);
  const reads = new Map<number, boolean>();
  const readsAgent = (id: number): boolean => {
    const known = reads.get(id) ?? ListingOps.readsStatus(access, id);
    reads.set(id, known);
    return known;
  };
  const found: AskedFor.Kept[] = [];
  for (const m of matched.toSorted((a, b) => {
    const more = (has.get(b.id) ?? 0) - (has.get(a.id) ?? 0);
    return more === 0 ? b.id - a.id : more;
  })) {
    if (
      !readsAgent(m.accountId) ||
      (m.repoId !== null && !repo(m.repoId)) ||
      askedAgain(m, [...later, ...found])
    )
      continue;
    found.push(m);
    if (found.length === most) break;
  }
  return found;
}

/** What was kept as JSON, read again. */
const jsonOf = (text: string | null): unknown =>
  text === null ? null : JSON.parse(text);

/** A goal from before, as it's answered. */
function jobOf(sql: Tenant.Context["sql"], kept: AskedFor.Kept): AskedFor.Job {
  const { accountId, setAt, setBy, words, title, state, saidId } = kept;
  const claim = jsonOf(kept.claim);
  const called = jsonOf(kept.called);
  const retired = DirectorySql.selectRetiredAt(sql, accountId) !== null;
  const said = saidId === null ? undefined : StatusSql.select(sql, saidId);
  return {
    accountId,
    setAt,
    setBy,
    words,
    title,
    ended:
      state === "done"
        ? "done"
        : state === "cleared"
          ? "taken-away"
          : retired && !AskedForSql.hadLater(sql, accountId, setAt)
            ? "retired"
            : "replaced",
    retired,
    claim: ListingGoal.claimOf(claim) ?? null,
    called: ListingGoal.callOf(called) ?? null,
    said:
      said === undefined || said.text === ""
        ? null
        : { at: said.at, text: said.text },
  };
}

/**
 * GET /agents/asked-for: the owner's agents whose goal has the words typed, or some of them where none has all, and
 * (`earlier`) goals from before that do. For whoever reads the Tenant's people, each agent as every list has it; a reader
 * whose token doesn't read an agent's words finds none.
 */
async function find(
  access: Tenant.ContextAccess,
  { q, limit, earlier }: AskedFor.Query,
): Promise<AskedFor.Found> {
  TenantAuth.requireInside(access);
  const words = wordsOf(q);
  const answer = async (
    now: readonly AskedFor.Kept[],
    was: readonly AskedFor.Kept[],
    some: boolean,
  ): Promise<AskedFor.Found> => ({
    // In the order asked for.
    agents:
      now.length === 0
        ? []
        : (
            await ListingOps.rows(
              access,
              now.slice(0, limit).map((j) => j.accountId),
              false,
              false,
            )
          ).agents,
    more: now.length > limit,
    whole: Object.fromEntries(
      now
        .slice(0, limit)
        .filter(
          (j) =>
            j.words.length > ListingGoal.MAX_WORDS || j.words.includes("\n"),
        )
        .map((j) => [String(j.accountId), j.words]),
    ),
    ...(some ? { some: true } : {}),
    ...(earlier === 0
      ? {}
      : {
          earlier: {
            jobs: was
              .slice(0, earlier)
              .map((j) => jobOf(access.context.sql, j)),
            more: was.length > earlier,
          },
        }),
  });
  if (words.length === 0 || StatusOps.lacksForWords(access).length > 0)
    return await answer([], [], false);
  const p = TenantAuth.principalOf(access);
  const search: Search = {
    access,
    words,
    above: TenantAuth.isOwner(access, p) ? undefined : p.id,
    repo: readsRepo(access),
  };
  for (const any of words.length === 1 ? [false] : [false, true]) {
    const now = readable(search, "now", any, limit + 1, []);
    const was = readable(
      search,
      "was",
      any,
      earlier === 0 ? 0 : earlier + 1,
      now,
    );
    if (now.length + was.length > 0) return await answer(now, was, any);
  }
  return await answer([], [], false);
}

/**
 * GET /agents/goals?of=&from=&to=: what the agent last said during each goal it had, for whoever may read what it says
 * now, as search has it. An agent that isn't here, and one the reader may not read, answer the same: nothing.
 */
function during(
  access: Tenant.ContextAccess,
  params: URLSearchParams,
): AskedFor.During {
  TenantAuth.requireInside(access);
  const [of, from, to] = ["of", "from", "to"].map((name) => {
    const n = Number(params.get(name) ?? "");
    if (!Number.isSafeInteger(n) || n <= 0)
      throw invalid("of, from and to: each a whole number");
    return n;
  });
  if (of === undefined || from === undefined || to === undefined)
    throw invalid("of, from and to");
  return StatusOps.lacksForWords(access).length > 0 ||
    !ListingOps.readsStatus(access, of)
    ? { said: [] }
    : {
        said: AskedForSql.saidDuring(
          access.context.sql,
          of,
          from,
          to,
          AskedFor.MAX_TOLD,
        ),
      };
}

/** The issue a goal is, where it's only that. */
const issueOf = (j: AskedFor.Kept): AskedFor.OnIssue | null =>
  j.repoId === null || j.number === null
    ? null
    : { repoId: j.repoId, number: j.number, title: j.title ?? "" };

/** What showed a goal done: the pull request whose merge did, or the first pull request or commit given as showing it. */
function shownBy(call: Listing.GoalCall): AskedFor.DoneJob["shown"] {
  if (call.pull !== undefined)
    return {
      kind: "pull_request",
      ref: `${call.pull.repo}#${String(call.pull.number)}`,
    };
  for (const kind of ["pull_request", "commit"] as const) {
    const given = call.evidence.find((e) => e.kind === kind);
    if (given !== undefined) return { kind, ref: given.ref };
  }
  return null;
}

/**
 * What the reader asked for themselves here that was called done since `since`, or in the last week where that's longer, the latest
 * first, for Home, whose list of all they asked for would lose one at their next visit (githost#1130): of any agent, whoever leads it, that they may still read. One they set and may no longer read isn't there, nor told of.
 */
function doneFor(
  access: Tenant.ContextAccess,
  since: number,
  now: number,
): AskedFor.DoneJobs {
  if (StatusOps.lacksForWords(access).length > 0)
    return { jobs: [], more: false };
  const { sql } = access.context;
  const scanned = AskedForSql.selectDoneBy(
    sql,
    TenantAuth.principalOf(access).id,
    Math.max(Math.min(since, now - Listing.KEEPS_FINISHED_MS), now - DONE_MS),
    DONE_SCAN,
  );
  const repo = readsRepo(access);
  const jobs = scanned.flatMap((j): AskedFor.DoneJob[] => {
    const call = ListingGoal.callOf(jsonOf(j.called));
    return call?.verdict !== "done" ||
      !ListingOps.readsStatus(access, j.accountId) ||
      (j.repoId !== null && !repo(j.repoId))
      ? []
      : [
          {
            accountId: j.accountId,
            setAt: j.setAt,
            words: j.words.slice(0, ListingGoal.MAX_WORDS),
            issue: issueOf(j),
            at: call.at,
            shown: shownBy(call),
          },
        ];
  });
  const left = leftFor(access, now);
  return {
    jobs: jobs.slice(0, DONE),
    ...(left.jobs.length === 0 ? {} : { left: left.jobs }),
    more: jobs.length > DONE || scanned.length === DONE_SCAN || left.more,
  };
}

/**
 * What the reader asked for themselves in the last week that stopped being its agent's before it was done: whoever asked
 * for seven things and finds six would never know which is gone (githost#1130). One asked again of the same agent in
 * nearly the same words is there as that.
 */
function leftFor(
  access: Tenant.ContextAccess,
  now: number,
): { readonly jobs: readonly AskedFor.LeftJob[]; readonly more: boolean } {
  if (StatusOps.lacksForWords(access).length > 0)
    return { jobs: [], more: false };
  const { sql } = access.context;
  const scanned = AskedForSql.selectLeftBy(
    sql,
    TenantAuth.principalOf(access).id,
    now - Listing.KEEPS_FINISHED_MS,
    LEFT_SCAN,
  );
  const repo = readsRepo(access);
  const jobs = scanned.flatMap((j): AskedFor.LeftJob[] => {
    const next = AskedForSql.selectAfter(sql, j.accountId, j.setAt);
    if (
      (next !== undefined &&
        nearlySame(next.title ?? next.words, j.title ?? j.words)) ||
      !ListingOps.readsStatus(access, j.accountId) ||
      (j.repoId !== null && !repo(j.repoId))
    )
      return [];
    const { ended, said } = jobOf(sql, j);
    // With nothing after it and its agent still here, nobody can say what became of it.
    return ended === "done" || (ended === "replaced" && next === undefined)
      ? []
      : [
          {
            accountId: j.accountId,
            setAt: j.setAt,
            words: j.words.slice(0, ListingGoal.MAX_WORDS),
            issue: issueOf(j),
            ended,
            ...(endedByThem(sql, j, ended, next) ? { byYou: true } : {}),
            claimed: j.state === "says_done",
            said,
          },
        ];
  });
  return {
    jobs: jobs.slice(0, LEFT),
    more: jobs.length > LEFT || scanned.length === LEFT_SCAN,
  };
}

/** Who ended a goal before it was done, where that's whoever set it: they gave its agent the next one, or retired it. */
const endedByThem = (
  sql: Tenant.Context["sql"],
  job: AskedFor.Kept,
  ended: AskedFor.Ended,
  next: AskedFor.Kept | undefined,
): boolean =>
  (ended === "replaced" && next?.setBy === job.setBy) ||
  (ended === "retired" &&
    DirectorySql.selectRetiredBy(sql, job.accountId) === job.setBy);

/** Its place in a list of the reader's own, by the moment as the index has it, whatever else its answer says. */
function placeOf(job: AskedFor.Kept): AskedFor.Place {
  const called = jsonOf(job.called);
  const at = isObject(called) ? called["at"] : undefined;
  return { id: job.id, at: typeof at === "number" ? at : null };
}

/**
 * GET /agents/asked: a page of what the reader asked for themselves here, of whichever agent (githost#1169): what isn't
 * done, those asked last first, or what is, those done last first. What's put aside comes with the rest, and
 * doesn't count towards how many are asked for. One they may no longer read isn't there, nor told of;
 * one asked again of the same agent in nearly the same words is there as that.
 */
async function own(
  access: Tenant.ContextAccess,
  { list, before, limit }: AskedFor.OwnQuery,
): Promise<AskedFor.OwnPage> {
  TenantAuth.requireInside(access);
  if (StatusOps.lacksForWords(access).length > 0)
    return { jobs: [], agents: [], starts: [], next: null };
  const { sql } = access.context;
  const me = TenantAuth.principalOf(access).id;
  const scanned =
    list === "open"
      ? AskedForSql.selectOpenBy(sql, me, before.id, limit * PAST_ASIDE + 1)
      : AskedForSql.selectDonePage(sql, me, before, limit + 1);
  const repo = readsRepo(access);
  const most = list === "open" ? limit * PAST_ASIDE : limit;
  const jobs: AskedFor.Own[] = [];
  let read = 0;
  let counted = 0;
  for (const j of scanned.slice(0, most)) {
    if (counted === limit) break;
    read++;
    if (
      !ListingOps.readsStatus(access, j.accountId) ||
      (j.repoId !== null && !repo(j.repoId))
    )
      continue;
    const next =
      j.now || j.state === "done"
        ? undefined
        : AskedForSql.selectAfter(sql, j.accountId, j.setAt);
    if (
      next !== undefined &&
      nearlySame(next.title ?? next.words, j.title ?? j.words)
    )
      continue;
    const { claim, called, said, ...job } = jobOf(sql, j);
    const ended = j.now && j.state !== "done" ? null : job.ended;
    const byThem = ended !== null && endedByThem(sql, j, ended, next);
    const aside =
      byThem ||
      ended === "taken-away" ||
      (ended === "retired" &&
        DirectorySql.selectRetiredBy(sql, j.accountId) === null) ||
      (ended === null && DirectorySql.isRevoked(sql, j.accountId));
    if (!aside) counted++;
    jobs.push({
      place: placeOf(j),
      accountId: j.accountId,
      setAt: j.setAt,
      words: j.words.slice(0, ListingGoal.MAX_WORDS),
      issue: issueOf(j),
      ended,
      ...(byThem ? { byYou: true } : {}),
      ...(aside ? { aside } : {}),
      claim,
      called,
      shown: called?.verdict === "done" ? shownBy(called) : null,
      said,
    });
  }
  const on = jobs.flatMap((j) => (j.ended === null ? [j.accountId] : []));
  const last = scanned[read - 1];
  const starts =
    list === "open" && before.id === Number.MAX_SAFE_INTEGER
      ? ListingSql.selectStartsOn(sql, me, STARTS)
      : [];
  const rows =
    on.length + starts.length === 0
      ? []
      : (
          await ListingOps.rows(
            access,
            [...new Set([...on, ...starts])],
            true,
            false,
          )
        ).agents;
  return {
    jobs,
    agents: rows.filter((a) => on.includes(a.accountId)),
    // Once it begins, or says nothing of what was asked, it's no request to show.
    starts: rows.filter(
      (a) =>
        starts.includes(a.accountId) &&
        a.asks?.lasts === true &&
        a.asks.words !== undefined,
    ),
    next: scanned.length > read && last !== undefined ? placeOf(last) : null,
  };
}

/** The issue a goal is, where it's an issue's name and nothing else, as a page shows its title for it. */
function namedIn(goal: string): AskedFor.Named | undefined {
  const [, owner, name, number] =
    /^([\w.-]+)\/([\w.-]+)#(\d{1,15})$/.exec(goal.trim()) ?? [];
  return owner === undefined || name === undefined || number === undefined
    ? undefined
    : { owner: owner.toLowerCase(), name, number: Number(number) };
}

/** The agent and each account above it, as the index's words. */
const chainWords = (sql: Tenant.Context["sql"], accountId: number): string =>
  [accountId, ...(DirectorySql.selectChain(sql, accountId) ?? [])]
    .map(chainWord)
    .join(" ");

/** Keep the goal as `job` says, and its words where the index should have them. */
function keep(
  context: Tenant.Context,
  job: AskedFor.Kept,
  chain: string,
): void {
  const { sql } = context;
  AskedForSql.put(sql, job);
  indexed(sql, job, chain);
}

/** Its words where the index should have them, under `chain`. */
function indexed(
  sql: Tenant.Context["sql"],
  job: AskedFor.Kept,
  chain: string,
): void {
  AskedForSql.index(
    sql,
    job.id,
    job.repoId === null && namedIn(job.words) !== undefined
      ? null
      : {
          asked: job.title ?? job.words,
          who: whichWord(job.now ? "now" : "was") + " " + chain,
        },
  );
}

/** A goal as its account tells it, over what's kept of it. `now`: it's the agent's present one. */
function toldOne(
  context: Tenant.Context,
  accountId: number,
  told: AskedFor.Told,
  held: AskedFor.Kept | undefined,
  now: boolean,
  chain: string,
): void {
  const { sql, entity } = context;
  const { setAt, setBy, words, state } = told;
  const named = namedIn(words);
  // A repository renamed since is still the one it named; the title is as it's held now.
  const on =
    named === undefined
      ? undefined
      : held !== undefined &&
          held.words === words &&
          held.repoId !== null &&
          held.number !== null
        ? AskedForSql.issueNow(sql, held.repoId, held.number)
        : AskedForSql.selectNamed(sql, entity.tenantId, named);
  keep(
    context,
    {
      id: held?.id ?? AskedForSql.nextId(sql, setAt),
      accountId,
      setAt,
      setBy,
      words,
      repoId: on?.repoId ?? null,
      number: on?.number ?? null,
      title: on?.title ?? null,
      now,
      state,
      claim: told.claim === null ? null : JSON.stringify(told.claim),
      called: told.called === null ? null : JSON.stringify(told.called),
      saidId: now
        ? null
        : (held?.saidId ??
          (held?.now === true
            ? AskedForSql.lastSaid(sql, accountId, setAt)
            : null)),
    },
    chain,
  );
}

/** Those of the agent's goals that were its present one, but for the one set at `but`, are so no more. */
function passed(
  context: Tenant.Context,
  accountId: number,
  but: number | undefined,
): void {
  const { sql } = context;
  for (const job of AskedForSql.selectNow(sql, accountId))
    if (job.setAt !== but)
      keep(
        context,
        {
          ...job,
          now: false,
          saidId: AskedForSql.lastSaid(sql, accountId, job.setAt),
        },
        chainWords(sql, accountId),
      );
}

/** account/goal: the agent's goal as it stands, or as it was when it was cleared. In the transaction of the change. */
function told(
  context: Tenant.Context,
  accountId: number,
  goal: Listing.Goal,
  whole: string | undefined,
): void {
  const { sql } = context;
  const { setAt, setBy, state, claim, lastCall } = goal;
  const words = whole ?? goal.sentence;
  if (words === "") return;
  const now =
    state !== "cleared" && ListingSql.select(sql, accountId) !== undefined;
  passed(context, accountId, setAt);
  toldOne(
    context,
    accountId,
    {
      setAt,
      setBy,
      words,
      state,
      claim,
      // One from before this goal was set answered another.
      called: lastCall !== null && lastCall.at >= setAt ? lastCall : null,
    },
    AskedForSql.select(sql, accountId, setAt),
    now,
    chainWords(sql, accountId),
  );
}

/** PUT /agents/goals: what the agent's account has of them between two moments, in place of what's kept from then. */
function toldAgain(
  context: Tenant.Context,
  { accountId, after, until, goals }: AskedFor.ToldAgain,
): void {
  const { sql } = context;
  const agent = DirectorySql.selectAccount(sql, accountId);
  if (agent?.kind !== "Bot" || agent.ownerId !== context.entity.tenantId)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "No such agent here",
    });
  const held = new Map(
    AskedForSql.selectBetween(sql, accountId, after, until).map((j) => [
      j.setAt,
      j,
    ]),
  );
  const chain = chainWords(sql, accountId);
  const theirs = new Set(goals.map((g) => g.setAt));
  for (const job of held.values())
    if (!theirs.has(job.setAt)) AskedForSql.remove(sql, job.id);
  // Which one it has now is the stream's to say, and its row in the list has what that said last. An instance that went
  // back to a release without these and forward again has others marked so.
  const listed = ListingSql.select(sql, accountId)?.held;
  for (const job of AskedForSql.selectNow(sql, accountId))
    if (job.setAt !== listed?.setAt) AskedForSql.setPast(sql, job.id);
  for (const goal of goals) {
    const was = held.get(goal.setAt);
    toldOne(
      context,
      accountId,
      goal,
      // What it last said during it is found below.
      was === undefined ? undefined : { ...was, now: false },
      listed != null &&
        listed.setAt === goal.setAt &&
        listed.state !== "cleared",
      chain,
    );
  }
  // What it last said during each: the newest before the next one was set.
  const statuses = AskedForSql.saidSince(sql, accountId, after);
  const next = AskedForSql.selectNextAt(sql, accountId, until);
  const kept = AskedForSql.selectBetween(sql, accountId, after, until);
  kept.forEach((job, i) => {
    const end = kept[i + 1]?.setAt ?? next;
    const last = statuses.find(
      (s) => s.at >= job.setAt && (end === undefined || s.at < end),
    );
    if (!job.now && job.saidId === null && last !== undefined)
      AskedForSql.setSaid(sql, job.id, last.id);
  });
}

/** Who is above the agent changed: each of its goals is found by those who are now. */
function chained(context: Tenant.Context, accountId: number): void {
  const { sql } = context;
  const chain = chainWords(sql, accountId);
  for (const job of AskedForSql.selectBetween(
    sql,
    accountId,
    -1,
    Number.MAX_SAFE_INTEGER,
  ))
    indexed(sql, job, chain);
}

/** Its row in the list went, as it retired or was deleted: it has no goal now, and had these. */
const unlisted = (context: Tenant.Context, accountId: number): void => {
  passed(context, accountId, undefined);
};

/** Its account was deleted: what it was asked for goes with it. */
function deleted({ sql }: Tenant.Context, accountId: number): void {
  for (const { id } of AskedForSql.selectBetween(
    sql,
    accountId,
    -1,
    Number.MAX_SAFE_INTEGER,
  ))
    AskedForSql.remove(sql, id);
}

export {
  chained,
  deleted,
  DONE_ROWS,
  LEFT_ROWS,
  doneFor,
  during,
  find,
  own,
  OWN,
  ownQueryOf,
  queryOf,
  told,
  toldAgain,
  toldAgainOf,
  unlisted,
  withWorking,
};
