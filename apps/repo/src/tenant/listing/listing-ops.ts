// The listing aspect's ops (docs/contributing/agents.md#the-row-every-list-reads). GET /agents/listing:
// a page of the owner's agents' rows in tree order (or a subtree), newest change first (or only
// those ready for their owner), or by when each last spoke (or only those one agent
// made), for whoever reads the Tenant's people (an org's members too, as /feed/agents). Each row's
// status is answered to a reader of that agent's statuses (the agent, its chain, the Tenant's
// owners) and to whoever the issue it's about would show it to (words-ops.ts); who stopped it and what went wrong only to the first (anyone else reads that it's unavailable), and what it's on only to a reader of its repository; for anyone else each is withheld and
// says so. Asked `with_me`, each row also has the reader's own conversation with the agent: their
// newest message, when it was heard, the first it sent them after, and who's above it. One call at most, for
// what a page's words name.
import { countItems } from "@githost/lib/row-meter-part";
import type { SqlStorage } from "@cloudflare/workers-types";
import { isAgentId } from "@githost/directory/read";
import * as CreatorPath from "@githost/lib/creator-path";
import { HttpError } from "@githost/lib/http-error";
import * as DirectoryOps from "../directory/directory-ops.ts";
import * as DirectorySql from "../directory/directory-sql.ts";
import * as ReachSql from "../reach/reach-sql.ts";
import * as ReviewsSql from "../reviews/reviews-sql.ts";
import type * as Status from "../status/status.ts";
import * as SpentOps from "../spent/spent-ops.ts";
import * as SpentSql from "../spent/spent-sql.ts";
import * as StatusOps from "../status/status-ops.ts";
import * as TimelineSql from "../timeline/timeline-sql.ts";
import * as TenantAuth from "../tenant-auth.ts";
import type * as Tenant from "../tenant.ts";
import { EXCERPT_CHARS } from "../../events/excerpt.ts";
import * as FeedSql from "../feed/feed-sql.ts";
import * as ViewsSql from "../views/views-sql.ts";
import * as Needs from "../needs/needs.ts";
import * as NeedsSql from "../needs/needs-sql.ts";
import { ZERO_OID } from "../../refs/refs.ts";
import * as Listing from "./listing.ts";
import * as IncidentSql from "./incident-sql.ts";
import * as ListingSql from "./listing-sql.ts";
import * as RetiredSql from "./retired-sql.ts";
import * as Standing from "./standing.ts";
import * as WordsOps from "./words-ops.ts";

const invalid = (message: string): HttpError =>
  new HttpError({ status: 422, type: "invalid", message });

/** One of the owner's agents as a query names it: its id, or its name. */
const agentIn = (text: string | null): number | string | null =>
  text !== null && /^[0-9]+$/.test(text) ? Number(text) : text;

/** An instant one order alone takes, and needs: `machine-ended`'s or `machine-off`'s. */
function sinceIn(
  params: URLSearchParams,
  name: "ended_since" | "off_since",
  taken: boolean,
): number | undefined {
  const text = params.get(name);
  if (taken !== (text !== null))
    throw invalid(
      name +
        ": with sort=" +
        (name === "ended_since" ? "machine-ended" : "machine-off") +
        " alone",
    );
  if (text === null) return undefined;
  const since = Number(text);
  if (
    !Number.isSafeInteger(since) ||
    since < Date.now() - Listing.ENDED_WITHIN_MS
  )
    throw invalid(name + ": an instant within the last 25 hours, ms");
  return since;
}

/** GET /agents/listing's question from its query, or a 422 for one no index serves. */
function queryOf(params: URLSearchParams): Listing.Query {
  const sort = params.get("sort");
  if (
    sort !== "tree" &&
    sort !== "changed" &&
    sort !== "status" &&
    sort !== "incident" &&
    sort !== "machine" &&
    sort !== "machine-ended" &&
    sort !== "machine-off" &&
    sort !== "stopped"
  )
    throw invalid(
      "sort: tree, changed, status, incident, machine, machine-ended, machine-off or stopped",
    );
  const cause = params.get("cause");
  const about = params.get("about");
  if ((sort === "incident") !== (cause !== null && about !== null))
    throw invalid("cause and about: both, with sort=incident alone");
  const below = agentIn(params.get("below"));
  const creator = agentIn(params.get("creator"));
  const readyText = params.get("ready");
  if (readyText !== null && readyText !== "1") throw invalid("ready: 1");
  const ready = readyText === "1";
  if (below !== null && sort !== "tree")
    throw invalid("below: in tree order only");
  const spentText = params.get("spent_since");
  if (spentText !== null && sort !== "tree")
    throw invalid("spent_since: in tree order only");
  if (ready && sort !== "changed")
    throw invalid("ready: in changed order only");
  if (creator !== null && sort !== "status" && sort !== "stopped")
    throw invalid("creator: in status or stopped order only");
  const repoText = params.get("repo");
  const repo = repoText === null ? null : Number(repoText);
  if (repo !== null && !(Number.isSafeInteger(repo) && repo > 0))
    throw invalid("repo: a repository's id");
  if (repo !== null && sort !== "machine")
    throw invalid("repo: in machine order only");
  const endedSince = sinceIn(params, "ended_since", sort === "machine-ended");
  const offSince = sinceIn(params, "off_since", sort === "machine-off");
  if (
    (sort === "machine-ended" || sort === "machine-off") &&
    params.get("after") !== null
  )
    throw invalid("after: not in " + sort + " order, which is one page");
  const limitText = params.get("limit");
  const limit = limitText === null ? 30 : Number(limitText);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > Listing.MAX_PAGE)
    throw invalid("limit: 1 to " + String(Listing.MAX_PAGE));
  return {
    sort,
    incident: cause === null || about === null ? null : { cause, about },
    below,
    spentSince:
      spentText === null ? undefined : SpentOps.sinceOf(spentText, Date.now()),
    ready,
    creator,
    repo,
    endedSince,
    offSince,
    withMe: withMeAsked(params),
    after: params.get("after"),
    limit,
  };
}

/** GET /agents/listing/rows's ids: 1 to MAX_PAGE account ids, comma-separated. */
function idsOf(params: URLSearchParams): number[] {
  const text = params.get("ids") ?? "";
  const ids = text === "" ? [] : text.split(",").map(Number);
  if (
    ids.length < 1 ||
    ids.length > Listing.MAX_PAGE ||
    !ids.every((id) => Number.isSafeInteger(id) && id > 0)
  )
    throw invalid("ids: 1 to " + String(Listing.MAX_PAGE) + " account ids");
  return ids;
}

/** GET /agents/listing/given's issue, as an agent's goal names it: `owner/name#12`. */
function issueOf(params: URLSearchParams): string {
  const issue = params.get("issue") ?? "";
  if (
    issue.length > MAX_ISSUE ||
    !/^[^/"\s]+\/[^#:\s]+#[1-9]\d{0,8}$/.test(issue)
  )
    throw invalid("issue: owner/name#number");
  return issue;
}

/** The longest name of an issue: a repository's full name and a number. */
const MAX_ISSUE = 250;

/** GET /agents/listing/rows's `with_me=1`: each row with the reader's own conversation with it. */
function withMeAsked(params: URLSearchParams): boolean {
  const text = params.get("with_me");
  if (text !== null && text !== "1") throw invalid("with_me: 1");
  return text === "1";
}

/** GET /agents/listing/rows's `retired=1`: those of `ids` that have retired too, as status order lists them. */
function retiredAsked(params: URLSearchParams): boolean {
  const text = params.get("retired");
  if (text !== null && text !== "1") throw invalid("retired: 1");
  return text === "1";
}

/** Whether the caller reads `agentId`'s statuses: a refusal is false, never the page's failure. */
function readsStatus(access: Tenant.ContextAccess, agentId: number): boolean {
  // auth's S(auth, listing) fills in its own agent lists' state, and reads no one's words.
  if (!TenantAuth.actsAsPrincipal(access)) return false;
  try {
    StatusOps.requireAgent(access, agentId);
    return true;
  } catch (error) {
    if (error instanceof HttpError && error.status < 500) return false;
    throw error;
  }
}

/** The repository a goal names (`owner/name#12`), its owner in lower case; null for one in words. */
function repoOf(goal: string): { owner: string; name: string } | null {
  const named = /^([^/"\s]+)\/([^#:\s]+)#/.exec(goal);
  return named?.[1] === undefined || named[2] === undefined
    ? null
    : { owner: named[1].toLowerCase(), name: named[2] };
}

/**
 * Whether the reader may know what each row is on. A goal in a repository here: whoever reads that
 * repository. One in words, or in a repository another Tenant keeps, which can't be judged here: whoever
 * reads the agent's words (StatusOps.lacksForWords). auth's lists (S(auth, listing)) get them all, and their fronts judge each
 * for who's looking. One read of the directory for the page.
 */
function goalReader(
  access: Tenant.ContextAccess,
  rows: readonly Listing.Row[],
): (goal: string, readsWords: boolean) => boolean {
  const reader = TenantAuth.readerOf(access);
  if (reader.kind === "all") return () => true;
  const { sql, entity } = access.context;
  const here = DirectorySql.selectAccount(
    sql,
    entity.tenantId,
  )?.login.toLowerCase();
  const names = new Set(
    rows.flatMap((r) => {
      const repo = r.goal === null ? null : repoOf(r.goal);
      return repo?.owner === here && repo !== null ? [repo.name] : [];
    }),
  );
  const readable = new Set(
    DirectoryOps.byName(access.context, reader, [...names])
      .repos.filter((r) => r.ownerId === entity.tenantId)
      .map((r) => r.name),
  );
  return (goal, readsWords) => {
    const repo = repoOf(goal);
    return repo !== null && repo.owner === here
      ? readable.has(repo.name)
      : readsWords;
  };
}

/**
 * A machine as `reader` sees it: its repository only where they read the agent's statuses, as what it's
 * on is, and whose Claude login it runs on only as whether they may open it (none, or theirs).
 */
function machineListed(
  machine: Listing.Machine | null,
  reads: boolean,
  reader: number | null,
): Listing.MachineListed | null {
  if (machine === null) return null;
  const { loginOf, repoId, ...rest } = machine;
  return {
    ...rest,
    repoId: reads ? repoId : null,
    mayOpen: loginOf === null || loginOf === reader,
  };
}

/**
 * Whether `reader` may call the goal the row holds, as auth's GoalOps.mayCall judges it (standsOver),
 * from the row's own path, whose agents run root first: a person stands over anyone; an agent stands
 * over another below it on the path, or one that has left it, and never over a person. A call stands
 * while no claim has come since and the goal hasn't been set again (`at` past `setAt`, as auth's
 * version says). Never the agent itself, and never a cleared goal.
 */
function mayCallOf(row: Listing.Row, reader: number | null): boolean {
  const { held } = row;
  if (
    held === null ||
    reader === null ||
    reader === row.accountId ||
    held.state === "cleared"
  )
    return false;
  const path = CreatorPath.idsOf(row.path);
  const over = (other: number): boolean => {
    if (reader === other || !isAgentId(reader)) return true;
    const mine = path.indexOf(reader);
    if (mine < 0 || !isAgentId(other)) return false;
    const theirs = path.indexOf(other);
    return theirs < 0 || mine < theirs;
  };
  const standing =
    held.lastCall !== null &&
    held.claim === null &&
    held.lastCall.at >= held.setAt
      ? held.lastCall
      : null;
  return over(held.setBy) && (standing === null || over(standing.by));
}

const messageOf = (m: {
  readonly at: number;
  readonly text: string;
  readonly cut: number;
}): Listing.Message => ({ at: m.at, text: m.text, cut: m.cut === 1 });

/** The most of its open questions to them looked through for the one to show. */
const MAX_LOOKED = 20;

/**
 * What the agent asks `person` in a message: the oldest they haven't answered (githost#955). Its newest where none is
 * open, for one that hasn't read their answer yet: their Inbox knows that it's answered (githost#953).
 */
function askedOf(sql: SqlStorage, accountId: number, person: number) {
  const [message] = ListingSql.selectAskedOf(
    sql,
    accountId,
    person,
    MAX_LOOKED,
  );
  return message === undefined
    ? TimelineSql.selectQuestionTo(sql, accountId, person, Listing.MAX_SAID)
    : TimelineSql.selectSent(sql, accountId, message.id, Listing.MAX_SAID);
}

/**
 * The reader's own conversation with `accountId`: the caller's id, never one a request names, so
 * whoever lists the team reads nobody else's words. A fine-grained token has no message of anyone's,
 * as on the timeline (ViewsOps.wordsSince). Two index seeks, a third where it waits for the reader, and
 * the chain its home keeps.
 */
function withMeOf(
  access: Tenant.ContextAccess,
  accountId: number,
  asksReader: boolean,
): Listing.WithMe {
  const { sql } = access.context;
  const chain = DirectorySql.selectChain(sql, accountId);
  const p = TenantAuth.principalOf(access);
  const last =
    p.token !== null
      ? undefined
      : TimelineSql.selectLastFrom(sql, accountId, p.id, Listing.MAX_SAID);
  // What it asked, where it waits for the reader: a third seek, for those rows only.
  const sent =
    asksReader && p.token === null ? askedOf(sql, accountId, p.id) : undefined;
  const asked = sent === undefined ? null : { ...messageOf(sent), id: sent.id };
  if (last === undefined) return { chain, last: null, next: null, asked };
  const next = TimelineSql.selectFirstTo(
    sql,
    accountId,
    p.id,
    [last.at, last.seq],
    Listing.MAX_SAID,
  );
  return {
    chain,
    last: { ...messageOf(last), heardAt: last.heardAt },
    next: next === undefined ? null : messageOf(next),
    asked,
  };
}

/** Whether the newest message the reader sent `accountId` is still unread there. A fine-grained token has none (withMeOf). */
function unreadFrom(access: Tenant.ContextAccess, accountId: number): boolean {
  const last = lastFrom(access, accountId);
  return last !== undefined && last.heardAt === null;
}

/** The newest message the reader sent `accountId`: one index seek. */
function lastFrom(access: Tenant.ContextAccess, accountId: number) {
  const p = TenantAuth.principalOf(access);
  return p.token !== null
    ? undefined
    : TimelineSql.selectLastFrom(access.context.sql, accountId, p.id, 0);
}

/** Whether `accountId` has read `last`, the newest message the reader sent it, and written to them since: an index seek. */
function heardFrom(
  access: Tenant.ContextAccess,
  accountId: number,
  last: ReturnType<typeof lastFrom>,
): Listing.HeardYou | undefined {
  if (last === undefined || last.heardAt === null) return undefined;
  const next = TimelineSql.selectFirstTo(
    access.context.sql,
    accountId,
    TenantAuth.principalOf(access).id,
    [last.at, last.seq],
    0,
  );
  return { at: last.heardAt, wroteAt: next?.at ?? null };
}

/**
 * What the reader wrote to each of `rows` that rests on that with its goal not done, by agent: the message or the
 * comment of that very moment. A comment is looked for in the repository its goal is in, where they can read that now.
 */
function youWroteTo(
  access: Tenant.ContextAccess,
  rows: readonly Listing.Row[],
): ReadonlyMap<number, Listing.YouWrote> {
  const { sql } = access.context;
  const p = TenantAuth.principalOf(access);
  const said = new Map<number, Listing.YouWrote>();
  if (p.token !== null) return said;
  const left = rows.flatMap((r) => {
    const at = r.held?.answeredAt;
    if (at === undefined) return [];
    const sent = TimelineSql.selectLastFrom(
      sql,
      r.accountId,
      p.id,
      EXCERPT_CHARS,
    );
    if (sent?.at === at) {
      said.set(r.accountId, { text: sent.text, cut: sent.cut === 1 });
      return [];
    }
    const name = repoOf(r.held?.sentence ?? "")?.name;
    return name === undefined ? [] : [{ id: r.accountId, at, name }];
  });
  if (left.length === 0) return said;
  const repos = DirectoryOps.byName(
    access.context,
    TenantAuth.readerOf(access),
    [...new Set(left.map((x) => x.name))],
  ).repos.filter((r) => r.ownerId === access.context.entity.tenantId);
  for (const { id, at, name } of left) {
    const repo = repos.find((r) => r.name === name);
    const posted =
      repo === undefined
        ? undefined
        : FeedSql.selectPostedAt(
            sql,
            p.id,
            repo.repoId,
            at,
            Listing.WORDS_SCAN,
          );
    if (posted !== undefined && posted.text !== "")
      said.set(id, { text: posted.text, cut: posted.truncated });
  }
  return said;
}

/**
 * What each of `wrote` last wrote to the reader, since its goal was set, by agent: its newest message to them, or the
 * newest of its comments that names them. A comment is looked for as youWroteTo looks.
 */
function wroteYouOf(
  access: Tenant.ContextAccess,
  wrote: ReadonlyMap<Listing.Row, Standing.WroteIn>,
): ReadonlyMap<number, Listing.WroteYou> {
  const { sql } = access.context;
  const p = TenantAuth.principalOf(access);
  const said = new Map<number, Listing.WroteYou>();
  if (p.token !== null) return said;
  const left = [...wrote].flatMap(([{ accountId: id, held }, on]) => {
    if (held === null) return [];
    if (on === "message") {
      const sent = TimelineSql.selectLastTo(sql, id, p.id, EXCERPT_CHARS);
      if (sent !== undefined && sent.at >= held.setAt)
        said.set(id, {
          text: sent.text,
          cut: sent.cut === 1,
          at: sent.at,
          on: null,
        });
      return [];
    }
    const name = repoOf(held.sentence)?.name;
    return name === undefined ? [] : [{ id, name, since: held.setAt }];
  });
  if (left.length === 0) return said;
  const repos = DirectoryOps.byName(
    access.context,
    TenantAuth.readerOf(access),
    [...new Set(left.map((x) => x.name))],
  ).repos.filter((r) => r.ownerId === access.context.entity.tenantId);
  for (const { id, name, since } of left) {
    const repo = repos.find((r) => r.name === name);
    if (repo === undefined) continue;
    const posted = FeedSql.selectLastNaming(
      sql,
      id,
      repo.repoId,
      p.login,
      since,
      Listing.WORDS_SCAN,
    );
    if (posted === undefined) continue;
    const { text, truncated: cut, at, number, isPull, comment } = posted;
    said.set(id, {
      text,
      cut,
      at,
      on: { repo: `${repo.ownerLogin}/${repo.name}`, number, isPull, comment },
    });
  }
  return said;
}

/** Whether the caller's token reads the words of an agent they answer for. */
const readsWords = (access: Tenant.ContextAccess): boolean =>
  TenantAuth.actsAsPrincipal(access) &&
  StatusOps.lacksForWords(access).length === 0;

/**
 * For one answer's agents, whether any below each is at work: null where that can't be told, and false where nobody is
 * under it. The first TEAMS_LISTED that have a team are looked at, and undefined says that one wasn't. An agent with
 * nobody under it takes no place among them, or a lead listed after twenty of those would read as needing somebody while
 * its team works (githost#1178). A row for each asked, and TEAM_LOOK + 2 more for each looked at.
 */
function teamsLooked(
  sql: SqlStorage,
): (
  lead: Pick<Listing.Row, "accountId" | "path">,
) => boolean | null | undefined {
  let left = Listing.TEAMS_LISTED;
  return (lead) => {
    if (!ListingSql.hasTeam(sql, lead)) return false;
    if (left === 0) return undefined;
    left--;
    return ListingSql.teamOf(sql, lead)?.working ?? null;
  };
}

/**
 * A page's rows as their reader sees them: what each is on (goalReader), each status
 * where they may read it (words-ops.ts), what it spends and the goal it was given only where they read the agent's, and for an organization, whether the person each chain starts from left it (one members
 * read per distinct person on the page, never per row).
 */
async function listedOf(
  access: Tenant.ContextAccess,
  rows: readonly Listing.Row[],
  withMe: boolean,
  /** Whether an agent below each idle one is at work, too: a few rows more for each (teamsLooked). */
  withTeams = withMe,
): Promise<Listing.Listed[]> {
  const { sql, entity } = access.context;
  const heads =
    entity.kind === "Organization"
      ? [...new Set(rows.flatMap((r) => (r.headId === null ? [] : [r.headId])))]
      : [];
  const members = new Set(
    ReachSql.whichMembers(sql, heads).map((m) => m.accountId),
  );
  const readsGoal = goalReader(access, rows);
  const reader = TenantAuth.actsAsPrincipal(access)
    ? TenantAuth.principalOf(access).id
    : null;
  const answers = new Set(
    rows.flatMap(({ accountId }) =>
      readsStatus(access, accountId) ? [accountId] : [],
    ),
  );
  // Whoever answers for an agent reads what was said of its work (by it, the goal it was set, why it was
  // stopped), where their token reads what those may be about. Numbers, times and states ask for no more.
  const words = readsWords(access) ? answers : new Set<number>();
  const others =
    reader === null
      ? new Map<number, WordsOps.Words>()
      : await WordsOps.wordsOf(
          access,
          rows.filter((r) => !words.has(r.accountId)),
        );
  const organization = entity.kind === "Organization" ? entity.tenantId : null;
  // A fine-grained token has no message of anyone's, its own person's neither (withMeOf, and auth's readsBrief).
  const full = reader !== null && TenantAuth.principalOf(access).token === null;
  const teamWorksOf = teamsLooked(sql);
  const teams = new Map(
    (withTeams ? rows : [])
      .filter(
        (r) => words.has(r.accountId) && typeof r.held?.idleSince === "number",
      )
      .flatMap((r) => {
        const works = teamWorksOf(r);
        return works === undefined ? [] : [[r.accountId, works] as const];
      }),
  );
  return rows.map((row) => {
    const reads = answers.has(row.accountId);
    // One that never said anything has no words to withhold; it says so only to who reads the agent's.
    const status = words.has(row.accountId)
      ? "shown"
      : (others.get(row.accountId) ?? "withheld");
    const knows =
      row.goal === null || readsGoal(row.goal, words.has(row.accountId));
    // auth's lists (a service) read it all, and judge their own readers.
    const told = reads || reader === null;
    const creatorLeft =
      row.retiredAt === null &&
      row.headId !== null &&
      heads.length > 0 &&
      !members.has(row.headId);
    const unavailable =
      !told &&
      row.retiredAt === null &&
      Listing.isHeld({ ...row, creatorLeft });
    return {
      ...row,
      run: Listing.runTo(row.run, told, unavailable),
      // Who stopped it, their words, and what went wrong are for whoever reads its words.
      stop: !told
        ? null
        : row.stop === null || reader === null || words.has(row.accountId)
          ? row.stop
          : Listing.stopUnsaid(row.stop),
      // Whom it waits on is why it waits: for whoever is told that.
      asks: told
        ? Listing.asksHeardBy(
            row.asks,
            reader,
            organization,
            full && words.has(row.accountId),
          )
        : null,
      wroteBack: told ? row.wroteBack : null,
      incident: told ? row.incident : null,
      offline: told
        ? Listing.offlineHeardBy(row.offline, reader, organization)
        : null,
      trying: told ? row.trying : undefined,
      window: told ? Listing.windowHeardBy(row.window, reader) : undefined,
      readyForYou: told && row.readyForYou,
      unavailable,
      machine: machineListed(row.machine, reads, reader),
      status: status === "shown" ? row.status : null,
      spend: told ? row.spend : null,
      held: words.has(row.accountId) ? row.held : null,
      mayCall: words.has(row.accountId) && mayCallOf(row, reader),
      statusWithheld: status !== "shown",
      statusElsewhere: status === "elsewhere",
      spendWithheld: !reads,
      ...(words.has(row.accountId) ? {} : { heldWithheld: true as const }),
      goal: knows ? row.goal : null,
      goalWithheld: !knows,
      creatorLeft: told && creatorLeft,
      ...(teams.has(row.accountId)
        ? { teamWorks: teams.get(row.accountId) }
        : {}),
      ...(withMe && reader !== null
        ? {
            withMe: withMeOf(
              access,
              row.accountId,
              told && Listing.asksOf(row.asks, reader),
            ),
          }
        : {}),
    };
  });
}

/**
 * Whether an agent of this Tenant asks only for those it made: below itself, or by itself as their
 * creator. It answers for them whatever repositories it works in, so one with a role on some alone
 * (which isn't inside for the Tenant's people) still lists its own; each row's `reads` judges the rest.
 */
function ownOnly(
  access: Tenant.ContextAccess,
  root: { readonly accountId: number } | null | undefined,
  creator: { readonly accountId: number } | null | undefined,
): boolean {
  if (!TenantAuth.actsAsPrincipal(access)) return false;
  const p = TenantAuth.principalOf(access);
  if (p.kind !== "agent" || p.owner !== access.context.entity.tenantId)
    return false;
  const self = root ?? creator;
  return (
    self !== undefined &&
    self !== null &&
    self.accountId === p.id &&
    (root === null || creator === null)
  );
}

/**
 * GET /agents/listing: a page of rows, one index range of at most `limit` + 1. The whole team by when
 * each last spoke is two, the live and the retired, each in that order already.
 */
async function list(
  access: Tenant.ContextAccess,
  q: Listing.Query,
): Promise<Listing.Page> {
  const { sql, entity } = access.context;
  /** What everyone below `agent` spent, or the whole team, with each shown one's own; nothing where it wasn't asked for, or isn't the caller's to read. */
  const spentBy = (
    agent: number | null,
    shown: readonly number[],
  ): Pick<Listing.Page, "spent"> =>
    q.spentSince !== undefined && StatusOps.answersFor(access, agent)
      ? {
          spent: SpentOps.spentSince(
            sql,
            agent ?? SpentSql.TEAM,
            shown,
            q.spentSince,
          ),
        }
      : {};
  const named = (agent: number | string | null) =>
    agent === null
      ? null
      : typeof agent === "number"
        ? ListingSql.select(sql, agent)
        : ListingSql.selectByLogin(sql, agent);
  const root = named(q.below);
  const creator = named(q.creator);
  if (!ownOnly(access, root, creator)) TenantAuth.requireInside(access);
  // Its agents are those one thing went wrong for, which only the owner reads of every agent.
  if (q.sort === "incident") StatusOps.requireAll(access);
  if (root === undefined || creator === undefined)
    return {
      agents: [],
      next: null,
      total: q.creator === null ? null : 0,
      // A retired one has no row here, and what those below it spent is kept all the same.
      ...(typeof q.below === "number" ? spentBy(q.below, []) : {}),
    };
  const live = ListingSql.page(sql, {
    sort: q.sort,
    incident: q.incident,
    below: root === null ? null : root.path,
    ready: q.ready,
    creator: creator?.accountId ?? null,
    repo: q.repo,
    endedSince: q.endedSince,
    offSince: q.offSince,
    after: q.after,
    limit: q.limit,
  });
  const rows =
    q.sort === "status" && q.creator === null
      ? [
          ...live,
          ...RetiredSql.page(
            sql,
            entity.tenantId,
            ListingSql.beforeOf(q.after),
            q.limit + 1,
          ),
        ].sort((x, y) =>
          y.saidAt === x.saidAt
            ? y.accountId - x.accountId
            : y.saidAt - x.saidAt,
        )
      : live;
  const shown = rows.slice(0, q.limit);
  const last = shown.at(-1);
  return {
    agents: await listedOf(access, shown, q.withMe),
    next:
      rows.length > q.limit && last !== undefined
        ? q.sort === "tree"
          ? last.path
          : q.sort === "incident" || q.sort === "machine"
            ? String(last.accountId)
            : String(q.sort === "status" ? last.saidAt : last.changedAt) +
              "." +
              String(last.accountId)
        : null,
    total: creator?.created ?? null,
    ...spentBy(
      root?.accountId ?? null,
      shown.map((r) => r.accountId),
    ),
  };
}

/**
 * GET /agents/said: what `GET /statuses/latest` answers, for whoever may read that, and the agents that
 * answer to the caller directly, at most `led` of them, each as the listing has it. Whom an agent answers
 * to is the first in its chain, which a handoff moves. A row each, by its key, past the directory's range.
 */
async function said(
  access: Tenant.ContextAccess,
  q: Status.LatestQuery,
  led: number,
  now: number,
): Promise<Listing.Said> {
  const page = StatusOps.latest(access, q, now);
  const { sql, entity } = access.context;
  const caller = TenantAuth.principalOf(access).id;
  // The newest LED_SCAN of them, by when each last said something, then ranked by what needs the caller:
  // agents here seldom post a status, so that order alone put ones stopped days ago before those at work.
  const places = DirectorySql.selectAgentIds(
    sql,
    entity.tenantId,
    caller,
    null,
    Listing.LED_SCAN + 1,
  );
  const newest = places.slice(0, Listing.LED_SCAN).flatMap(({ id }) => {
    const row = ListingSql.select(sql, id);
    return row === undefined ? [] : [row];
  });
  const isNewest = new Set(newest.map((r) => r.accountId));
  // Nor does one that rests on their word with its goal not done lose its place for a week: a word is all it needs, and
  // for longer a few forgotten ones would take every place there is (githost#1067).
  const onWord = (r: Listing.Row): boolean =>
    (r.held?.answeredAt ?? 0) >= now - Listing.RESTS_ON_WORD_MS;
  // And past those, the ones that rest on the caller's word, since nothing else reminds them of it (githost#1088).
  const alsoAsking = askingOf(sql, caller).flatMap((id) =>
    isNewest.has(id) ? [] : (ListingSql.select(sql, id) ?? []),
  );
  const seen = new Set<number>();
  const scanned = [
    ...newest,
    // And the ones that have waited for the caller longest, which lead on Home (githost#1124).
    ...alsoAsking.filter((r) => r.creatorId === caller).slice(0, led),
    ...(places.length > Listing.LED_SCAN
      ? ListingSql.selectAnswered(
          sql,
          caller,
          now - Listing.RESTS_ON_WORD_MS,
          Listing.ANSWERED_SCAN,
        )
          .filter((r) => onWord(r) && !isNewest.has(r.accountId))
          .slice(0, led)
      : []),
  ].filter((r) => !seen.has(r.accountId) && seen.add(r.accountId).size > 0);
  // For what it asked, or for whether the goal it says is done is: either way it goes on once they answer.
  const waitsOnCaller = (r: Listing.Row): boolean =>
    Listing.asksOf(r.asks, caller) ||
    (r.held?.state === "says_done" && mayCallOf(r, caller));
  // One that wrote to them and stopped has only them to go on by, however long ago that was (githost#1041).
  const wrote = new Map(
    scanned.flatMap((r) => {
      const on = Standing.wroteTo(r, caller, now);
      return on === null ? [] : [[r, on] as const];
    }),
  );
  // One they wrote to today is one they're waiting to hear from, however many others are at work (githost#981).
  const lasts = new Map(
    scanned.map((r) => [r.accountId, lastFrom(access, r.accountId)]),
  );
  const writtenTo = (r: Listing.Row): boolean =>
    (lasts.get(r.accountId)?.at ?? 0) >= now - Listing.QUIET_MS || onWord(r);
  // Nor is one still while something it opened waits for them to look at, and it asked nobody to (githost#1113).
  const unasked = readableOf(
    access,
    scanned.flatMap((r) =>
      Standing.leavesTo(r, caller, now)
        ? (ReviewsSql.newestUnasked(sql, r.accountId) ?? [])
        : [],
    ),
  ).filter(({ accountId, since }) => {
    // Whoever called its goal done since has judged what it did.
    const held = scanned.find((r) => r.accountId === accountId)?.held;
    return held?.state !== "done" || (held.lastCall?.at ?? 0) < since;
  });
  const leaves = new Set(unasked.map((u) => u.accountId));
  const quiet = (r: Listing.Row): boolean =>
    !Listing.isLiveRun(r.run.state) &&
    !waitsOnCaller(r) &&
    !onWord(r) &&
    !leaves.has(r.accountId) &&
    r.changedAt < now - Listing.QUIET_MS;
  // A computer closed overnight is nobody's concern; one gone a day, with something of the caller's on it, may be.
  const away = scanned.flatMap((r): Listing.Away[] => {
    const offline = Listing.offlineHeardBy(
      r.offline,
      caller,
      entity.kind === "Organization" ? entity.tenantId : null,
    );
    return offline !== null &&
      offline.since < now - Listing.QUIET_MS &&
      readsStatus(access, r.accountId) &&
      (r.held?.state === "working" ||
        r.held?.state === "idle" ||
        unreadFrom(access, r.accountId))
      ? [{ accountId: r.accountId, ...offline }]
      : [];
  });
  const rank = (r: Listing.Row): number =>
    waitsOnCaller(r)
      ? 0
      : wrote.has(r)
        ? 1
        : writtenTo(r)
          ? 2
          : Listing.isLiveRun(r.run.state)
            ? 3
            : 4;
  const waited = (r: Listing.Row): number =>
    !waitsOnCaller(r)
      ? 0
      : Listing.asksOf(r.asks, caller)
        ? Listing.isLiveRun(r.run.state)
          ? Number.MAX_SAFE_INTEGER
          : (r.asks?.at ?? 0)
        : (r.held?.claim?.at ?? r.held?.setAt ?? 0);
  const still = scanned.filter(quiet);
  const current = scanned.filter((r) => !quiet(r));
  const left = current.filter((r) => leaves.has(r.accountId));
  const others = current.filter((r) => !leaves.has(r.accountId));
  // What waits to be looked at has places of its own: a few forgotten ones would take every place there is.
  const shown = [left, others].flatMap((rows) =>
    // Stable: within a rank, the order they last said something in. Of those that wait for the caller, whoever has waited
    // longest leads, as on Home, and one that works on meanwhile comes after (githost#1124).
    rows
      .toSorted((a, b) =>
        rank(a) === rank(b) ? waited(a) - waited(b) : rank(a) - rank(b),
      )
      .slice(0, led),
  );
  const isShown = new Set(shown.map((r) => r.accountId));
  // By when each was called done, not by when it last spoke: a finished agent says no more, and is soon past the rest.
  // What its merge left is for whoever set the goal or merged it, whichever agent leads it (githost#1084).
  const finished = ListingSql.selectCalled(
    sql,
    now - Listing.KEEPS_FINISHED_MS,
    Listing.FINISHED_SCAN,
  )
    .filter(
      (r) =>
        !isShown.has(r.accountId) &&
        r.held?.state === "done" &&
        r.held.lastCall?.pull !== undefined &&
        (r.held.setBy === caller || r.held.lastCall.by === caller),
    )
    .slice(0, led);
  // Whichever agent leads it, and with no end: one that never read it, or stopped again, is what they'd want to hear of (githost#1142).
  const sentBack = ListingSql.selectSentBack(sql, caller, led + shown.length)
    .filter((r) => !isShown.has(r.accountId))
    .slice(0, led);
  const isBack = new Set(sentBack.map((r) => r.accountId));
  // Whichever agent leads it: whoever asked for something looks for it here, and one of a lead's agents had no row while it
  // worked on it (githost#1130).
  const asked = ListingSql.selectAskedBy(sql, caller, Listing.ASKED_SCAN)
    .filter(
      (r) =>
        !isShown.has(r.accountId) &&
        !isBack.has(r.accountId) &&
        (Listing.isLiveRun(r.run.state) ||
          r.changedAt >= now - Listing.KEEPS_FINISHED_MS),
    )
    // One that asked the caller something says so until it reads the answer, so once they've answered it had a row nowhere.
    // After the rest, since one still unanswered has its row among those that wait.
    .toSorted((a, b) => Number(waitsOnCaller(a)) - Number(waitsOnCaller(b)))
    .slice(0, led);
  const isAsked = new Set(asked.map((r) => r.accountId));
  const listed = await listedOf(
    access,
    [...shown, ...finished, ...sentBack, ...asked],
    false,
  );
  const youWrote = youWroteTo(
    access,
    shown.filter((r) => r.held?.setBy === caller),
  );
  const wroteYou = wroteYouOf(
    access,
    new Map([...wrote].filter(([r]) => isShown.has(r.accountId))),
  );
  return {
    said: page,
    ...(entity.kind === "User" && caller === entity.tenantId
      ? {
          toMerge: toMergeOf(access, caller, now),
          still: stillOf(access, caller, now),
        }
      : {}),
    led: {
      agents: listed
        .filter((a) => isShown.has(a.accountId))
        .map((a) => ({
          ...a,
          heardYou: heardFrom(access, a.accountId, lasts.get(a.accountId)),
          youWrote: youWrote.get(a.accountId),
          wroteYou: wroteYou.get(a.accountId),
        })),
      finished: listed.filter(
        (a) =>
          !isShown.has(a.accountId) &&
          !isBack.has(a.accountId) &&
          !isAsked.has(a.accountId),
      ),
      asked: listed.filter((a) => isAsked.has(a.accountId)),
      sentBack: listed
        .filter((a) => isBack.has(a.accountId))
        .map((a) => ({
          ...a,
          heardYou: heardFrom(
            access,
            a.accountId,
            lastFrom(access, a.accountId),
          ),
        })),
      more: places.length > led,
      quiet: still.length,
      quietIds: still.map((r) => r.accountId),
      // Of those left out for being still, too: "none is working" speaks for their teams as well.
      teams: [...shown, ...still].flatMap(
        (r) => ListingSql.teamOf(sql, r) ?? [],
      ),
      whole:
        places.length <= Listing.LED_SCAN &&
        left.length <= led &&
        others.length <= led,
      away,
      opened: openedBy(
        access,
        shown.filter((r) => r.status === null),
      ),
      unasked: unasked.filter((u) => isShown.has(u.accountId)),
      askedFor: readsWords(access)
        ? [
            ...scanned,
            ...alsoAsking.filter((r) => !seen.has(r.accountId)),
          ].flatMap((r) =>
            !isShown.has(r.accountId) &&
            waitsOnCaller(r) &&
            r.held !== null &&
            r.held.state !== "cleared" &&
            r.held.sentence !== "" &&
            readsStatus(access, r.accountId)
              ? [
                  {
                    accountId: r.accountId,
                    sentence: r.held.sentence,
                    youSetAt:
                      r.held.setBy === caller ? r.held.setAt : undefined,
                  },
                ]
              : [],
          )
        : [],
      pushed: readableOf(
        access,
        [...shown, ...sentBack].flatMap((r) =>
          r.held != null &&
          ((r.held.state === "says_done" &&
            r.held.claim?.evidence.length === 0 &&
            mayCallOf(r, caller)) ||
            sentBackBy(r.held, caller))
            ? (lastLanded(
                access,
                r.accountId,
                Math.max(r.held.setAt, r.held.lastCall?.at ?? 0),
              ) ?? [])
            : [],
        ),
      ),
    },
  };
}

/**
 * What waits for `owner` to merge it, in their own repositories: approved, with nobody else about to (githost#1197). A
 * lead that approves and works on for hours says nothing of whether it will, so it's theirs after a while all the same.
 */
function toMergeOf(
  access: Tenant.ContextAccess,
  owner: number,
  now: number,
): readonly Listing.ToMerge[] {
  const { sql } = access.context;
  const known = new Map<number, boolean>([[owner, true]]);
  const rows = new Map<number, ReturnType<typeof ListingSql.select>>();
  const rowOf = (id: number): ReturnType<typeof ListingSql.select> => {
    if (!rows.has(id)) rows.set(id, ListingSql.select(sql, id));
    return rows.get(id);
  };
  const stopped = (id: number): boolean => {
    const before = known.get(id);
    if (before !== undefined) return before;
    const row = rowOf(id);
    const is = row !== undefined && Standing.leavesTo(row, owner, now);
    known.set(id, is);
    return is;
  };
  // One that waits for a review isn't about to mend it either.
  const leavesConflict = (id: number): boolean => {
    const row = rowOf(id);
    return row !== undefined && Standing.leavesTo(row, owner, now, true);
  };
  // Those approved too lately to be theirs yet are left out before the most are counted, so they hide none that are.
  const theirs = ReviewsSql.selectToMerge(
    sql,
    owner,
    now - Listing.TO_MERGE_AT_REST_MS,
  )
    .map(({ conflicts, ...p }) => ({
      ...p,
      approvers: JSON.parse(p.approvers) as number[],
      ...(conflicts === 0
        ? {}
        : {
            conflicts:
              conflicts === 1 ? ("approved" as const) : ("asked" as const),
          }),
    }))
    .filter(
      (p) =>
        p.since <= now - Listing.TO_MERGE_MS ||
        (p.conflicts === undefined
          ? [p.accountId, ...p.approvers].every(stopped)
          : p.since <= now - Listing.TO_MEND_MS && leavesConflict(p.accountId)),
    );
  return readableOf(access, theirs).slice(0, Listing.MAX_TO_MERGE);
}

/**
 * What stands still in `owner`'s own repositories (githost#1197): an agent's change that's ready, that nothing has happened on for an
 * hour, and whose next step is an agent's that isn't at work, as far as is known here, or nobody's. However it came to that:
 * three ways were found one by one, each with Home saying that nothing waited. A person who was asked has it on their own Home.
 */
function stillOf(
  access: Tenant.ContextAccess,
  owner: number,
  now: number,
): Listing.StillAll {
  const { sql } = access.context;
  const known = new Map<number, boolean>();
  const works = (id: number): boolean => {
    const before = known.get(id);
    if (before !== undefined) return before;
    const row = ListingSql.select(sql, id);
    const is = row !== undefined && Standing.atWork(row, now);
    known.set(id, is);
    return is;
  };
  const all = readableOf(
    access,
    ReviewsSql.selectStill(
      sql,
      owner,
      now - Listing.STILL_FOR_MS,
      now - Listing.STILL_MS,
    ).flatMap(
      ({ kind, accounts, inConflict, sentBack, ...p }): Listing.Still[] => {
        const on = JSON.parse(accounts) as number[];
        if (on.some((id) => !isAgentId(id) || works(id))) return [];
        return [
          {
            ...p,
            waits:
              kind === "reviewers"
                ? "review"
                : kind === "author"
                  ? "author"
                  : "merge",
            on: kind === "reviewers" ? on : [],
            ...(kind === "author" && inConflict === 1
              ? { inConflict: true as const }
              : {}),
            ...(kind === "author" && sentBack === 1
              ? { sentBack: true as const }
              : {}),
          },
        ];
      },
    ),
  );
  return {
    pulls: all.slice(0, Listing.MAX_STILL),
    more: Math.max(0, all.length - Listing.MAX_STILL),
  };
}

/** `caller` said "not yet" to this goal, and it hasn't said since that it's done (githost#1142). */
const sentBackBy = (h: Listing.Goal, caller: number): boolean =>
  (h.state === "working" || h.state === "idle") &&
  h.lastCall?.verdict === "not_yet" &&
  h.lastCall.by === caller &&
  h.lastCall.at >= h.setAt;

/** The agents that wait for `person`'s answer, as they were last told of them: at most Needs.MAX_NAMED, whoever has waited longest first. */
function askingOf(sql: SqlStorage, person: number): readonly number[] {
  const sent = NeedsSql.selectSent(sql, person);
  return sent === null
    ? []
    : (Needs.standingOf(JSON.parse(sent))?.agents ?? []).flatMap((a) =>
        a.need === "asks" ? [a.agentId] : [],
      );
}

const HEADS = "refs/heads/";
/** How many of an agent's newest pushes are looked at for one to a branch that still holds it. */
const PUSHES_LOOK = 4;

/**
 * The pull request an agent last merged here itself since `since`, or else what it last pushed: a pull request's page
 * says more of the work than a commit's, and what's pushed after a merge is mostly tidying up.
 */
function lastLanded(
  access: Tenant.ContextAccess,
  accountId: number,
  since: number,
): Listing.Pushed | undefined {
  const { entity, sql } = access.context;
  const [m] = ViewsSql.selectActed(
    sql,
    accountId,
    since,
    null,
    "pulls.merged",
    1,
  );
  const pull = Number(m?.subjectId);
  return m !== undefined &&
    m.tenantId === entity.tenantId &&
    Number.isSafeInteger(pull) &&
    pull > 0
    ? {
        accountId,
        repoId: m.repoId,
        on: { pull },
        title: m.title === "" ? null : m.title,
        at: m.at,
      }
    : lastPushed(access, accountId, since);
}

/**
 * What an agent last pushed here itself since `since`: to a branch, and not taken back there by a deletion or a forced
 * push after it. A merge's push isn't one.
 */
function lastPushed(
  { context: { entity, sql } }: Tenant.ContextAccess,
  accountId: number,
  since: number,
): Listing.Pushed | undefined {
  for (const r of ViewsSql.selectActed(
    sql,
    accountId,
    since,
    null,
    "refs.pushed",
    PUSHES_LOOK,
  )) {
    const p: unknown = JSON.parse(r.payload);
    if (r.tenantId !== entity.tenantId || typeof p !== "object" || p === null)
      continue;
    const ref: unknown = Reflect.get(p, "ref");
    const oid: unknown = Reflect.get(p, "new");
    const reason: unknown = Reflect.get(p, "reason");
    if (
      typeof ref === "string" &&
      ref.startsWith(HEADS) &&
      typeof oid === "string" &&
      oid !== ZERO_OID &&
      (reason === "push" || reason === "bypass") &&
      r.seq >= FeedSql.selectReplaced(sql, r.repoId, ref)
    )
      return {
        accountId,
        repoId: r.repoId,
        on: { branch: ref.slice(HEADS.length), oid },
        title: r.title === "" ? null : r.title,
        at: r.at,
      };
  }
  return undefined;
}

/** What each of `rows` opened here, where the caller may read it now (readableOf): a private title never leaves for anyone else. */
function openedBy(
  access: Tenant.ContextAccess,
  rows: readonly Listing.Row[],
): readonly Listing.Opened[] {
  return readableOf(
    access,
    rows.flatMap(
      (r) => ReviewsSql.newestOpenedBy(access.context.sql, r.accountId) ?? [],
    ),
  );
}

/** Those of `opened` in repositories the caller may read now. */
function readableOf<T extends { readonly repoId: number }>(
  access: Tenant.ContextAccess,
  opened: readonly T[],
): readonly T[] {
  if (opened.length === 0) return [];
  const repoIds = [...new Set(opened.map((o) => o.repoId))];
  const read = new Set(
    DirectoryOps.readable(access.context, TenantAuth.readerOf(access), {
      visits: false,
      of: repoIds,
      archived: null,
      isPublic: null,
      limit: repoIds.length,
    }).map((r) => r.repoId),
  );
  return opened.filter((o) => read.has(o.repoId));
}

/**
 * GET /agents/incidents: what stopped the owner's agents that nobody chose, by cause, most agents
 * first, for the Tenant's owners, who read every agent's state. At most MAX_INCIDENTS, their total, and the name of
 * the account each is about.
 */
function incidents(access: Tenant.ContextAccess): Listing.Incidents {
  StatusOps.requireAll(access);
  return incidentsOf(access.context.sql);
}

function incidentsOf(sql: SqlStorage): Listing.Incidents {
  return {
    incidents: IncidentSql.most(sql, Listing.MAX_INCIDENTS).map((i) => ({
      ...i,
      login: i.about.startsWith("account:")
        ? (DirectorySql.selectAccount(
            sql,
            Number(i.about.slice("account:".length)),
          )?.login ?? null)
        : null,
    })),
    total: IncidentSql.total(sql),
  };
}

/**
 * GET /agents/listing/rows: the rows of `ids`, each a primary-key read, for whoever reads the
 * Tenant's people, and for auth's own lists of agents (S(auth, listing)), whose structure auth keeps
 * and whose state is here. `withMe`: each with the reader's own conversation with it, as on a list.
 * `retired`: those that have retired too, with their last words, where they said anything.
 */
async function rows(
  access: Tenant.ContextAccess,
  ids: readonly number[],
  withMe: boolean,
  retired: boolean,
): Promise<Listing.Rows> {
  if (TenantAuth.actsAsPrincipal(access)) TenantAuth.requireInside(access);
  countItems(ids.length);
  const { sql, entity } = access.context;
  return {
    agents: await listedOf(
      access,
      ids.flatMap((id) => {
        const row =
          ListingSql.select(sql, id) ??
          (retired ? RetiredSql.select(sql, entity.tenantId, id) : undefined);
        return row === undefined ? [] : [row];
      }),
      withMe,
    ),
  };
}

/**
 * GET /agents/listing/given: the agents given an issue (selectGiven), for whoever is inside, each as the Agents list has it.
 * One whose goal the reader may not know (goalReader) is left out, with nothing to say that it was.
 */
async function given(
  access: Tenant.ContextAccess,
  issue: string,
): Promise<Listing.Rows> {
  TenantAuth.requireInside(access);
  const { sql } = access.context;
  const listed = await listedOf(
    access,
    ListingSql.selectGiven(sql, issue, Listing.MAX_GIVEN).flatMap((id) => {
      const row = ListingSql.select(sql, id);
      return row === undefined ? [] : [row];
    }),
    false,
    true,
  );
  return { agents: listed.filter((a) => a.goal !== null) };
}

export {
  given,
  issueOf,
  idsOf,
  incidents,
  incidentsOf,
  list,
  queryOf,
  mayCallOf,
  teamsLooked,
  readsStatus,
  rows,
  said,
  retiredAsked,
  withMeAsked,
};
