// The listing aspect's table (migrations/listing): agent_listing, one row per agent this Tenant is
// home to. Every write is by primary key and changes only what its fact says; `changed_at` and
// `ready` move only when the run, stop, spent budget or readiness change, and `said_at` with its status
// alone, so a spend tick writes the row and no index. A page is one range of one index.
import type { SqlStorage } from "@cloudflare/workers-types";
import { isAgentId } from "@githost/directory/read";
import * as CreatorPath from "@githost/lib/creator-path";
import { isCause } from "@githost/lib/causes";
import type { Migration } from "@githost/lib/migrate";
import migration0002 from "../../../migrations/listing/0002-tables.sql";
import migration0003 from "../../../migrations/listing/0003-no-path.sql";
import migration0004 from "../../../migrations/listing/0004-no-fill.sql";
import migration0005 from "../../../migrations/listing/0005-stopped-top.sql";
import listingIncident0001 from "../../../migrations/listing-incident/0001-tables.sql";
import listingIncident0002 from "../../../migrations/listing-incident/0002-asleep.sql";
import listingIncident0003 from "../../../migrations/listing-incident/0003-whose.sql";
import listingSpend0001 from "../../../migrations/listing-spend/0001-tables.sql";
import listingSpend0002 from "../../../migrations/listing-spend/0002-live.sql";
import listingSpend0003 from "../../../migrations/listing-spend/0003-no-unlimited.sql";
import listingRetired0001 from "../../../migrations/listing-retired/0001-tables.sql";
import listingResting0001 from "../../../migrations/listing-resting/0001-since.sql";
import listingRunCause0001 from "../../../migrations/listing-run-cause/0001-cause.sql";
import listingRunCause0002 from "../../../migrations/listing-run-cause/0002-fill.sql";
import listingClaudeWaits0001 from "../../../migrations/listing-claude-waits/0001-index.sql";
import listingClaudeWaits0002 from "../../../migrations/listing-claude-waits/0002-saved-sign-in.sql";
import listingLimitWaits0001 from "../../../migrations/listing-limit-waits/0001-index.sql";
import listingAsks0001 from "../../../migrations/listing-asks/0001-asks.sql";
import listingAsks0002 from "../../../migrations/listing-asks/0002-machine.sql";
import listingAsks0003 from "../../../migrations/listing-asks/0003-answered.sql";
import listingCounts0001 from "../../../migrations/listing-counts/0001-tables.sql";
import listingMachineEnded0001 from "../../../migrations/listing-machine-ended/0001-index.sql";
import listingMachineOff0001 from "../../../migrations/listing-machine-off/0001-index.sql";
import listingMachineLive0001 from "../../../migrations/listing-machine-live/0001-index.sql";
import listingMachineLive0002 from "../../../migrations/listing-machine-live/0002-drop.sql";
import listingNoLimit0001 from "../../../migrations/listing-no-limit/0001-index.sql";
import listingOnIssue0001 from "../../../migrations/listing-on-issue/0001-index.sql";
import listingTeamLive0001 from "../../../migrations/listing-team-live/0001-index.sql";
import listingStopped0001 from "../../../migrations/listing-stopped/0001-index.sql";
import listingOffline0001 from "../../../migrations/listing-offline/0001-offline.sql";
import listingOfflineOf0001 from "../../../migrations/listing-offline-of/0001-of.sql";
import listingActed0001 from "../../../migrations/listing-acted/0001-acted.sql";
import listingRests0001 from "../../../migrations/listing-rests/0001-rests.sql";
import listingTrying0001 from "../../../migrations/listing-trying/0001-trying.sql";
import listingUnbegun0001 from "../../../migrations/listing-unbegun/0001-unbegun.sql";
import listingLasts0001 from "../../../migrations/listing-lasts/0001-lasts.sql";
import listingLasts0002 from "../../../migrations/listing-lasts/0002-asker.sql";
import listingWords0001 from "../../../migrations/listing-words/0001-words.sql";
import listingWindow0001 from "../../../migrations/listing-window/0001-window.sql";
import listingGiven0001 from "../../../migrations/listing-given/0001-index.sql";
import listingGoalWorking0001 from "../../../migrations/listing-goal-working/0001-index.sql";
import listingNeeds0001 from "../../../migrations/listing-needs/0001-columns.sql";
import listingNeeds0003 from "../../../migrations/listing-needs/0003-idle.sql";
import listingNeeds0005 from "../../../migrations/listing-needs/0005-answered.sql";
import listingNeeds0007 from "../../../migrations/listing-needs/0007-stuck-made.sql";
import listingAsked0001 from "../../../migrations/listing-asked/0001-index.sql";
import listingSentBack0001 from "../../../migrations/listing-sent-back/0001-index.sql";
import listingAnswered0001 from "../../../migrations/listing-answered/0001-index.sql";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as Needs from "../needs/needs.ts";
import * as ReviewsSql from "../reviews/reviews-sql.ts";
import * as Standing from "./standing.ts";
import type * as NeedsActor from "../needs/needs-actor.ts";
import { isAgentSize } from "@githost/lib/agent-size";
import { isMachineState } from "@githost/lib/machine-state";
import * as Spent from "../spent/spent.ts";
import * as RetiredSql from "./retired-sql.ts";
import * as SpendSql from "./spend-sql.ts";
import type * as Ingest from "../ingest/ingest.ts";
import * as IncidentSql from "./incident-sql.ts";
import { isObject } from "../tenant-parse.ts";
import * as Status from "../status/status.ts";
import * as Waiting from "../waiting/waiting.ts";
import * as WaitingSql from "../waiting/waiting-sql.ts";
import * as Listing from "./listing.ts";
import * as ListingGoal from "./listing-goal.ts";

const listingMigrations: readonly Migration[] = [
  { aspect: "listing", version: 2, name: "tables", sql: migration0002 },
  { aspect: "listing", version: 3, name: "no-path", sql: migration0003 },
  { aspect: "listing", version: 4, name: "no-fill", sql: migration0004 },
  { aspect: "listing", version: 5, name: "stopped-top", sql: migration0005 },
  {
    aspect: "listing-incident",
    version: 1,
    name: "tables",
    sql: listingIncident0001,
  },
  {
    aspect: "listing-incident",
    version: 2,
    name: "asleep",
    sql: listingIncident0002,
  },
  // Whose the computer is that a stop is about: one more column of agent_listing.
  {
    aspect: "listing-incident",
    version: 3,
    name: "whose",
    sql: listingIncident0003,
  },
  {
    aspect: "listing-spend",
    version: 1,
    name: "tables",
    sql: listingSpend0001,
  },
  {
    aspect: "listing-retired",
    version: 1,
    name: "tables",
    sql: listingRetired0001,
  },
  // Since when its running session has been between turns: a column of agent_listing, an aspect of its own.
  {
    aspect: "listing-resting",
    version: 1,
    name: "since",
    sql: listingResting0001,
  },
  // Why its run isn't working, and the run that ended: columns of agent_listing, an aspect of its own.
  {
    aspect: "listing-run-cause",
    version: 1,
    name: "cause",
    sql: listingRunCause0001,
  },
  // The run that ended, for an agent with none live already: from its session moments (timeline).
  {
    aspect: "listing-run-cause",
    version: 2,
    name: "fill",
    sql: listingRunCause0002,
  },
  // Those asleep for want of a Claude secret: an index of agent_listing's run_cause, so after it.
  {
    aspect: "listing-claude-waits",
    version: 1,
    name: "index",
    sql: listingClaudeWaits0001,
  },
  {
    aspect: "listing-claude-waits",
    version: 2,
    name: "saved-sign-in",
    sql: listingClaudeWaits0002,
  },
  // Those asleep on a Claude limit, by whose sign-in: an index of agent_listing's incident columns.
  {
    aspect: "listing-limit-waits",
    version: 1,
    name: "index",
    sql: listingLimitWaits0001,
  },
  // Whom its live session asks, since when, and on what: columns of agent_listing, an aspect of its own.
  {
    aspect: "listing-asks",
    version: 1,
    name: "asks",
    sql: listingAsks0001,
  },
  // The machine a start held on its person waits on: two more of its columns.
  {
    aspect: "listing-asks",
    version: 2,
    name: "machine",
    sql: listingAsks0002,
  },
  // Whom it asked having written back: two more.
  {
    aspect: "listing-asks",
    version: 3,
    name: "answered",
    sql: listingAsks0003,
  },
  // What deleting the organization stops, as one row: an aspect of its own.
  {
    aspect: "listing-counts",
    version: 1,
    name: "tables",
    sql: listingCounts0001,
  },
  // The team's money counted again with revoked agents left out (githost/githost#699).
  {
    aspect: "listing-spend",
    version: 2,
    name: "live",
    sql: listingSpend0002,
  },
  {
    aspect: "listing-spend",
    version: 3,
    name: "no-unlimited",
    sql: listingSpend0003,
  },
  // The order of those that aren't at work: two indexes of agent_listing, an aspect of its own, after the
  // columns its condition reads.
  {
    aspect: "listing-stopped",
    version: 1,
    name: "index",
    sql: listingStopped0001,
  },
  // What it needs of somebody, and whom it asked: two more columns, an aspect of their own.
  {
    aspect: "listing-needs",
    version: 1,
    name: "columns",
    sql: listingNeeds0001,
  },
  // The same worked out for the rows there already, by the rule every write uses, and their people told.
  {
    aspect: "listing-needs",
    version: 2,
    name: "fill",
    run: (storage) => {
      fillNeeds(storage.sql, Date.now());
    },
  },
  // Since when its goal has been idle, unanswered: one more column, and what it needs where that's so.
  {
    aspect: "listing-needs",
    version: 3,
    name: "idle",
    sql: listingNeeds0003,
  },
  {
    aspect: "listing-needs",
    version: 4,
    name: "idle-fill",
    run: (storage) => {
      fillIdle(storage.sql, Date.now());
    },
  },
  // When it was last written to with its goal idle: one more column.
  {
    aspect: "listing-needs",
    version: 5,
    name: "answered",
    sql: listingNeeds0005,
  },
  // Those that said their goal is done with a question to another agent open wait for whoever answers the claim (githost#1152).
  // No event would bring them right: a row is worked out again only where something in it changes.
  {
    aspect: "listing-needs",
    version: 6,
    name: "claims-first",
    run: (storage) => {
      fillClaimed(storage.sql, Date.now());
    },
  },
  {
    aspect: "listing-needs",
    version: 7,
    name: "stuck-made",
    sql: listingNeeds0007,
  },
  // Those that rest on somebody's word, by when it was written: an index over the column above, an aspect of its own.
  {
    aspect: "listing-answered",
    version: 1,
    name: "index",
    sql: listingAnswered0001,
  },
  // Those somebody said "not yet" to, by who and when: an index over what goal_said holds, an aspect of its own.
  {
    aspect: "listing-sent-back",
    version: 1,
    name: "index",
    sql: listingSentBack0001,
  },
  // Those on a goal a person set, by who and when: an index of agent_listing, an aspect of its own.
  {
    aspect: "listing-asked",
    version: 1,
    name: "index",
    sql: listingAsked0001,
  },
  // Those at work on a goal an agent set: an index of agent_listing, an aspect of its own.
  {
    aspect: "listing-goal-working",
    version: 1,
    name: "index",
    sql: listingGoalWorking0001,
  },
  // The computer it sleeps on for being offline, and since when: two more columns, an aspect of their own.
  {
    aspect: "listing-offline",
    version: 1,
    name: "offline",
    sql: listingOffline0001,
  },
  // When it last did something, as its Account tells: one more column, an aspect of its own.
  {
    aspect: "listing-acted",
    version: 1,
    name: "acted",
    sql: listingActed0001,
  },
  // Between turns, what it waits on: one more column, an aspect of its own.
  {
    aspect: "listing-rests",
    version: 1,
    name: "rests",
    sql: listingRests0001,
  },
  // What githost tries again by itself to start it past: one more column, an aspect of its own.
  {
    aspect: "listing-trying",
    version: 1,
    name: "trying",
    sql: listingTrying0001,
  },
  // Whether its last session ended before it began: one more column, an aspect of its own.
  {
    aspect: "listing-unbegun",
    version: 1,
    name: "unbegun",
    sql: listingUnbegun0001,
  },
  // Whether the start it's held on waits however long that takes: one more column, an aspect of its own.
  {
    aspect: "listing-lasts",
    version: 1,
    name: "lasts",
    sql: listingLasts0001,
  },
  {
    aspect: "listing-lasts",
    version: 2,
    name: "asker",
    sql: listingLasts0002,
  },
  // How what its person asked for begins, while that start waits: one more column, an aspect of its own.
  {
    aspect: "listing-words",
    version: 1,
    name: "words",
    sql: listingWords0001,
  },
  // The window it's asleep in, on somebody's own computer: one more column, an aspect of its own.
  {
    aspect: "listing-window",
    version: 1,
    name: "window",
    sql: listingWindow0001,
  },
  // Whose the computer is that it waits for: one more column, an aspect of its own.
  {
    aspect: "listing-offline-of",
    version: 1,
    name: "of",
    sql: listingOfflineOf0001,
  },
  {
    aspect: "listing-team-live",
    version: 1,
    name: "index",
    sql: listingTeamLive0001,
  },
  // A machine that comes with a live session: the indexes the codespace lists walk, after agent_listing's run_state.
  {
    aspect: "listing-machine-live",
    version: 1,
    name: "index",
    sql: listingMachineLive0001,
  },
  {
    aspect: "listing-machine-live",
    version: 2,
    name: "drop",
    sql: listingMachineLive0002,
  },
  // A machine still on after its agent's session: the index of those by when it ended.
  {
    aspect: "listing-machine-ended",
    version: 1,
    name: "index",
    sql: listingMachineEnded0001,
  },
  // One that went off after its agent's session, by when: whoever deleted a secret asks its agent about files.
  {
    aspect: "listing-machine-off",
    version: 1,
    name: "index",
    sql: listingMachineOff0001,
  },
  // The agents nothing limits: an index of agent_listing, after its stopped_at and budget.
  {
    aspect: "listing-no-limit",
    version: 1,
    name: "index",
    sql: listingNoLimit0001,
  },
  // Those at work on an issue, by its name: an index of agent_listing, after its goal's state and its stop.
  {
    aspect: "listing-on-issue",
    version: 1,
    name: "index",
    sql: listingOnIssue0001,
  },
  // All whose session or waiting start is on an issue, by its name: an index of agent_listing.
  {
    aspect: "listing-given",
    version: 1,
    name: "index",
    sql: listingGiven0001,
  },
];

/** An agent's name in its login (`owner/name`): what the listing keeps, and `below=` names. */
/** A stop's reason as stored: none given (null, or only spaces, as a stop with no reason is kept) is absent. */
function whyOf(stored: string | null): string | undefined {
  const why = stored?.trim() ?? "";
  return why === "" ? undefined : why;
}

function nameOf(login: string): string {
  return login.split("/").at(-1) ?? login;
}

/**
 * Where agent_listing_said_made starts: its own condition (migrations/listing-said), which a query repeats
 * as it's written there, or SQLite doesn't use the index.
 */
const MADE_FROM = 1_073_741_824;

/**
 * The agents asleep for want of a Claude secret or sign-in that works, past `after`; `agent`: that one alone, if it
 * is. The conditions are the index's own (migrations/listing-claude-waits), as it's written there, or SQLite
 * doesn't use it.
 */
function selectClaudeWaits(
  sql: SqlStorage,
  agent: number | null,
  after: number,
  limit: number,
): readonly number[] {
  return sql
    .exec<{ readonly id: number }>(
      "SELECT account_id AS id FROM agent_listing INDEXED BY agent_listing_claude_waits " +
        "WHERE run_state = 'asleep' AND run_cause IN ('no-key', 'key-refused', 'sign-in-refused', 'credential') " +
        "AND account_id > ? AND account_id <= ? AND revoked_at IS NULL ORDER BY account_id LIMIT ?",
      agent === null ? after : agent - 1,
      agent ?? Number.MAX_SAFE_INTEGER,
      limit,
    )
    .toArray()
    .map((r) => r.id);
}

/**
 * The agents at work on `issue` (`owner/name#12`), whoever was asked first first: up, with nothing that stops them. Of at
 * most `look` whose goal it is and who aren't stopped or out of budget. The conditions inside are the index's own
 * (migrations/listing-on-issue), as it's written there, or SQLite doesn't use it.
 */
const selectOnIssue = (
  sql: SqlStorage,
  issue: string,
  look: number,
): readonly { readonly accountId: number; readonly login: string }[] =>
  sql
    .exec<{ accountId: number; login: string }>(
      "SELECT account_id AS accountId, login FROM (SELECT account_id, login, run_state, needs, goal_set_at " +
        "FROM agent_listing INDEXED BY agent_listing_on_issue WHERE goal = ? COLLATE NOCASE AND goal IS NOT NULL " +
        "AND goal_state = 'working' AND revoked_at IS NULL AND stopped_at IS NULL AND exhausted_at IS NULL " +
        "ORDER BY account_id LIMIT ?) WHERE run_state IN ('starting', 'running', 'asleep', 'unheard') " +
        "AND (needs IS NULL OR needs <> 'stuck') ORDER BY goal_set_at, accountId",
      issue,
      look,
    )
    .toArray();

/**
 * The agents given `issue` (`owner/name#12`), the oldest agent first, at most `limit`: those whose session is on
 * it, however they stand, and those started on it that wait for a way to run. One whose goal is done isn't: it was, and
 * something new it's started on waits with the old goal still beside it. The condition is the index's own
 * (migrations/listing-given).
 */
const selectGiven = (
  sql: SqlStorage,
  issue: string,
  limit: number,
): readonly number[] =>
  sql
    .exec<{ id: number }>(
      "SELECT account_id AS id FROM agent_listing INDEXED BY agent_listing_given WHERE goal = ? COLLATE NOCASE " +
        "AND goal IS NOT NULL AND revoked_at IS NULL AND (run_state = 'none' OR goal_state IS NOT 'done') " +
        "ORDER BY account_id LIMIT ?",
      issue,
      limit,
    )
    .toArray()
    .map((r) => r.id);

/** The agents asleep on a Claude limit: agent_listing_limit_waits' condition (migrations/listing-limit-waits), as it's written there. */
const LIMIT_WAITS =
  " FROM agent_listing INDEXED BY agent_listing_limit_waits WHERE incident_cause = 'limit' AND run_state = 'asleep' " +
  "AND stopped_at IS NULL AND revoked_at IS NULL AND incident_about = ? ";

/** A Claude limit agents sleep on: whose sign-in it's on, as `incident_about` has it, and the reset they wait for, ms. */
interface LimitWait {
  readonly about: string;
  readonly until: number;
}

/**
 * The resets after `from` that agents on one sign-in wait for, the furthest first, a read of the index each: a limit
 * that didn't say when it resets has each agent wait an hour of its own, and those mustn't crowd out a week's.
 */
function selectLimitResets(
  sql: SqlStorage,
  about: string,
  from: number,
  limit: number,
): readonly number[] {
  const resets: number[] = [];
  let before = Number.MAX_SAFE_INTEGER;
  while (resets.length < limit) {
    const next = sql
      .exec<{ until: number | null }>(
        "SELECT incident_until AS until" +
          LIMIT_WAITS +
          "AND incident_until > ? AND incident_until < ? ORDER BY incident_until DESC LIMIT 1",
        about,
        from,
        before,
      )
      .toArray()[0]?.until;
    if (next === undefined || next === null) break;
    resets.push(next);
    before = next;
  }
  return resets;
}

/** The agents asleep on one limit, past `after`. */
function selectLimitWaits(
  sql: SqlStorage,
  { about, until }: LimitWait,
  after: number,
  limit: number,
): readonly number[] {
  return sql
    .exec<{ id: number }>(
      "SELECT account_id AS id" +
        LIMIT_WAITS +
        "AND incident_until = ? AND account_id > ? ORDER BY account_id LIMIT ?",
      about,
      until,
      after,
      limit,
    )
    .toArray()
    .map((r) => r.id);
}

/** How many of those asleep on a limit are looked at for one that can try it. */
const MAX_TRIERS = 20;

/**
 * One of the agents asleep on a limit since before `at`, past `after`, that can try it: not on a computer that's
 * offline, nor out of budget.
 */
function selectLimitTrier(
  sql: SqlStorage,
  { about, until }: LimitWait,
  at: number,
  after: number,
): number | undefined {
  return sql
    .exec<{ id: number }>(
      "SELECT id FROM (SELECT account_id AS id, run_offline, exhausted_at, run_since" +
        LIMIT_WAITS +
        "AND incident_until = ? AND account_id > ? ORDER BY account_id LIMIT ?) " +
        "WHERE run_offline IS NULL AND exhausted_at IS NULL AND run_since < ? ORDER BY id LIMIT 1",
      about,
      until,
      after,
      MAX_TRIERS,
      at,
    )
    .toArray()[0]?.id;
}

/**
 * An agent that ran here, or was stopped, and isn't at work: the condition of agent_listing_stopped and
 * agent_listing_stopped_made (migrations/listing-stopped), repeated for the same reason.
 */
const STOPPED =
  "revoked_at IS NULL AND (run_last IS NOT NULL OR stopped_at IS NOT NULL " +
  "OR exhausted_at IS NOT NULL OR incident_cause IS NOT NULL)";

/**
 * An agent with a machine: what a start left it, while a session of its is live. The condition of agent_listing_machine_live
 * and agent_listing_machine_live_repo (migrations/listing-machine-live), repeated for the same reason.
 */
const WITH_MACHINE = "machine_size IS NOT NULL AND run_state <> 'none'";
/**
 * An agent whose session has ended and whose machine may still be on: the condition of agent_listing_machine_ended
 * (migrations/listing-machine-ended), repeated for the same reason.
 */
const MACHINE_ENDED =
  "machine_size IS NOT NULL AND run_state = 'none' AND machine_state NOT IN ('Shutdown', 'Queued')";
/** One whose machine is off by now: the condition of agent_listing_machine_off (migrations/listing-machine-off), likewise. */
const MACHINE_OFF =
  "machine_size IS NOT NULL AND run_state = 'none' AND machine_state = 'Shutdown'";

const COLUMNS =
  "account_id AS accountId, login, name, created_at AS createdAt, path, creator_id AS creatorId, " +
  "head_id AS headId, " +
  "created, revoked_at AS revokedAt, run_state AS runState, run_since AS runSince, " +
  "run_session AS runSession, run_resting AS runResting, run_rests AS runRests, run_cause AS runCause, run_last AS runLast, run_unbegun AS runUnbegun, run_asks AS runAsks, run_asks_at AS runAsksAt, run_asks_on AS runAsksOn, run_asks_repo AS runAsksRepo, run_asks_thing AS runAsksThing, run_asks_machine AS runAsksMachine, run_asks_machine_name AS runAsksMachineName, run_asks_lasts AS runAsksLasts, run_asks_words AS runAsksWords, run_answered AS runAnswered, run_answered_at AS runAnsweredAt, goal, stopped_at AS stoppedAt, stopped_by AS stoppedBy, " +
  "stopped_why AS stoppedWhy, stopped_top AS stoppedTop, spent, budget, allotted, exhausted_at AS exhaustedAt, " +
  "status_id AS statusId, status_text AS statusText, status_repo AS statusRepo, " +
  "status_repo_id AS statusRepoId, status_number AS statusNumber, " +
  "status_at AS statusAt, model, effort, models_allowed AS modelsAllowed, " +
  "effort_max AS effortMax, incident_cause AS incidentCause, incident_about AS incidentAbout, incident_of AS incidentOf, " +
  "incident_since AS incidentSince, incident_until AS incidentUntil, " +
  "spend_own AS spendOwn, spend_pending AS spendPending, spend_pending_on AS spendPendingOn, " +
  "goal_state AS goalState, goal_sentence AS goalSentence, " +
  "goal_set_by AS goalSetBy, goal_set_at AS goalSetAt, claimed_at AS claimedAt, " +
  "called_at AS calledAt, goal_said AS goalSaid, changed_at AS changedAt, ready, said_at AS saidAt, " +
  "machine_size AS machineSize, machine_state AS machineState, machine_since AS machineSince, " +
  "machine_idle_minutes AS machineIdleMinutes, machine_repo_id AS machineRepoId, " +
  "machine_login_of AS machineLoginOf, needs, needs_who AS needsWho, goal_idle_since AS goalIdleSince, goal_answered_at AS goalAnsweredAt, " +
  "run_offline AS runOffline, run_offline_since AS runOfflineSince, run_offline_of AS runOfflineOf, run_trying AS runTrying, run_window AS runWindow, acted_at AS actedAt";

type Row = {
  readonly accountId: number;
  readonly login: string;
  readonly name: string;
  readonly createdAt: number | null;
  readonly path: string;
  readonly creatorId: number | null;
  readonly headId: number | null;
  readonly created: number;
  readonly revokedAt: number | null;
  readonly runState: string;
  readonly runSince: number | null;
  readonly runSession: string | null;
  readonly runResting: number | null;
  readonly runRests: string | null;
  readonly runCause: string | null;
  readonly runLast: string | null;
  readonly runUnbegun: number | null;
  readonly runAsks: number | null;
  readonly runAsksAt: number | null;
  readonly runAsksOn: string | null;
  readonly runAsksRepo: number | null;
  readonly runAsksThing: string | null;
  readonly runAsksMachine: string | null;
  readonly runAsksMachineName: string | null;
  readonly runAsksLasts: number | null;
  readonly runAsksWords: string | null;
  readonly runAnswered: number | null;
  readonly runAnsweredAt: number | null;
  readonly goal: string | null;
  readonly stoppedAt: number | null;
  readonly stoppedBy: string | null;
  readonly stoppedWhy: string | null;
  readonly stoppedTop: string | null;
  readonly spent: number | null;
  readonly budget: number | null;
  readonly allotted: number | null;
  readonly exhaustedAt: number | null;
  readonly statusId: number | null;
  readonly statusText: string | null;
  readonly statusRepo: string | null;
  readonly statusRepoId: number | null;
  readonly statusNumber: number | null;
  readonly statusAt: number | null;
  readonly model: string | null;
  readonly effort: string | null;
  readonly modelsAllowed: string | null;
  readonly effortMax: string | null;
  readonly incidentCause: string | null;
  readonly incidentAbout: string | null;
  readonly incidentOf: number | null;
  readonly incidentSince: number | null;
  readonly incidentUntil: number | null;
  readonly spendOwn: number | null;
  readonly spendPending: number;
  readonly spendPendingOn: string | null;
  readonly goalState: Listing.GoalState | null;
  readonly goalSentence: string | null;
  readonly goalSetBy: number | null;
  readonly goalSetAt: number | null;
  readonly claimedAt: number | null;
  readonly calledAt: number | null;
  readonly goalSaid: string | null;
  readonly changedAt: number;
  readonly saidAt: number;
  readonly ready: number;
  readonly machineSize: string | null;
  readonly machineState: string | null;
  readonly machineSince: number | null;
  readonly machineIdleMinutes: number | null;
  readonly machineRepoId: number | null;
  readonly machineLoginOf: number | null;
  readonly needs: string | null;
  readonly needsWho: number | null;
  readonly goalIdleSince: number | null;
  readonly goalAnsweredAt: number | null;
  readonly runOffline: string | null;
  readonly runOfflineSince: number | null;
  readonly runOfflineOf: number | null;
  readonly runTrying: string | null;
  readonly runWindow: string | null;
  readonly actedAt: number | null;
};

/** How long a change waits for others like it before a person is told of them all. */
const TELL_AFTER_MS = 2_000;
/** The most people told when an agent stops being able to act for those that asked it. */
const MAX_ASKERS_HEADS = 50;

/** `person` is to be told how their agents here stand: once, however many changes ask it. */
function tellPerson(sql: SqlStorage, person: number, now: number): void {
  const message: NeedsActor.Message = { type: "needs/tell", person };
  QueueSql.ensure(sql, message, {
    priority: Queue.PRIORITY_BACKGROUND,
    scheduled: now + TELL_AFTER_MS,
  });
}

/** What of a row a person may be told, or that says who's told: its agent, and whom it's for. */
interface Needing {
  readonly stoppedAt: number | null;
  readonly revokedAt: number | null;
  readonly incidentCause: string | null;
  readonly incidentUntil: number | null;
  readonly runState: string;
  readonly runWindow: string | null;
  readonly runAsksOn: string | null;
  readonly runAsksThing: string | null;
  readonly goalIdleSince: number | null;
  readonly path: string;
  readonly headId: number | null;
  readonly creatorId: number | null;
  readonly incidentAbout: string | null;
  readonly incidentOf: number | null;
  readonly incidentSince: number | null;
  readonly runAsksAt: number | null;
  readonly runAsksRepo: number | null;
  readonly runResting: number | null;
  readonly claimedAt: number | null;
  readonly needs: string | null;
  readonly needsWho: number | null;
}

/** What a telling says of it, as one word to compare. */
const toldOf = (r: Needing): string =>
  r.needs === null
    ? ""
    : JSON.stringify([
        r.needs,
        r.needsWho,
        r.headId,
        r.creatorId,
        r.incidentCause,
        r.incidentAbout,
        r.incidentOf,
        r.incidentSince,
        r.incidentUntil,
        r.runAsksAt,
        r.runAsksOn,
        r.runAsksRepo,
        r.runAsksThing,
        r.claimedAt,
        r.goalIdleSince,
        // Only of one that asked is it said that it goes on, so no other's turns tell anybody anything.
        r.needs === "asks" && Needs.inTurn(r),
        // Written to in a closed window, it doesn't read that until the window's open, so its person is told (githost#981).
        r.needs === "idle" && r.runState === "asleep" ? r.runWindow : null,
      ]);

/** Whether it may move a change of its own, or one it was asked about: it's in a turn or starting, and nobody stopped it. */
const mayMove = (r: Needing | null): boolean =>
  r !== null &&
  r.stoppedAt === null &&
  (r.runState === "starting" || Needs.inTurn(r));

/**
 * An agent's row went from `before` to `after` (null: it has none now): whoever would be told something else is
 * marked. That's the person at the head of its chain and whoever it asked, for what it needs itself; and where it
 * can act no more, or can again, the people of those whose move it was: its own head, for the agents it made, and
 * the heads of those that asked it. And as it starts or stops work, whoever hears of an organization's changes that rest on it (githost#1207).
 */
function needsMoved(
  sql: SqlStorage,
  accountId: number,
  before: Needing,
  after: Needing | null,
): void {
  const people = new Set<number>();
  // Until its chain is known, a person's own Tenant tells that person: the path starts with its owner.
  const headOf = (r: Needing): number =>
    r.headId ?? CreatorPath.idsOf(r.path)[0]!;
  if (toldOf(before) !== (after === null ? "" : toldOf(after)))
    for (const r of [before, after]) {
      if (r === null || r.needs === null) continue;
      people.add(headOf(r));
      if (r.needsWho !== null && !isAgentId(r.needsWho)) people.add(r.needsWho);
    }
  if (Needs.canAct(before) !== (after !== null && Needs.canAct(after))) {
    for (const r of [before, after]) if (r !== null) people.add(headOf(r));
    for (const head of askersHeads(sql, accountId)) people.add(head);
  }
  if (mayMove(before) !== mayMove(after))
    for (const head of ReviewsSql.headsRestingOn(sql, accountId))
      people.add(head);
  if (people.size === 0) return;
  const now = Date.now();
  for (const person of people) tellPerson(sql, person, now);
}

/** The people at the head of those that asked this agent. */
const askersHeads = (sql: SqlStorage, accountId: number): number[] =>
  sql
    .exec<{ headId: number }>(
      "SELECT DISTINCT head_id AS headId FROM agent_listing INDEXED BY agent_listing_needs_who " +
        "WHERE needs_who = ? AND head_id IS NOT NULL LIMIT ?",
      accountId,
      MAX_ASKERS_HEADS,
    )
    .toArray()
    .map((r) => r.headId);

/** An agent whose answer waits on `asked`, or whose goal is `asked`'s to call or go on with. */
type WaiterRow = { readonly accountId: number; readonly asks: number | null };

/** At most `limit` of the agents that need `asked`, after `after`; `asks` is `asked` where it asked them. */
const selectWaitersOn = (
  sql: SqlStorage,
  asked: number,
  after: number,
  limit: number,
): WaiterRow[] =>
  sql
    .exec<WaiterRow>(
      "SELECT account_id AS accountId, run_asks AS asks FROM agent_listing INDEXED BY agent_listing_needs_who " +
        "WHERE needs_who = ? AND account_id > ? ORDER BY account_id LIMIT ?",
      asked,
      after,
      limit,
    )
    .toArray();

/** The agents whose start waits for `asked`'s own computer however long that takes, the latest asked first: at most `limit`. */
const selectStartsOn = (
  sql: SqlStorage,
  asked: number,
  limit: number,
): readonly number[] =>
  sql
    .exec<{ accountId: number }>(
      "SELECT account_id AS accountId FROM agent_listing INDEXED BY agent_listing_starts " +
        "WHERE run_asks_lasts = 1 AND run_asks = ? ORDER BY run_asks_at DESC LIMIT ?",
      asked,
      limit,
    )
    .toArray()
    .map((r) => r.accountId);

/** Whom an agent asks, and since when, as its row has it. */
const selectAsk = (
  sql: SqlStorage,
  accountId: number,
): { readonly asks: number | null; readonly at: number | null } | undefined =>
  sql
    .exec<{ asks: number | null; at: number | null }>(
      "SELECT run_asks AS asks, run_asks_at AS at FROM agent_listing WHERE account_id = ?",
      accountId,
    )
    .toArray()[0];

/**
 * What the fill below reads: its own list, never COLUMNS, which will name columns a later migration adds, and
 * which aren't there yet when this one runs.
 */
const FILLED =
  "account_id AS accountId, head_id AS headId, path, stopped_at AS stoppedAt, revoked_at AS revokedAt, " +
  "incident_cause AS incidentCause, incident_until AS incidentUntil, run_state AS runState, run_asks AS runAsks, " +
  "run_asks_on AS runAsksOn, run_asks_thing AS runAsksThing, goal_state AS goalState, goal_set_by AS goalSetBy";

type FilledRow = Pick<
  Row,
  | "accountId"
  | "headId"
  | "path"
  | "stoppedAt"
  | "revokedAt"
  | "incidentCause"
  | "incidentUntil"
  | "runState"
  | "runAsks"
  | "runAsksOn"
  | "runAsksThing"
  | "goalState"
  | "goalSetBy"
>;

/**
 * `needs` is kept, and nothing rewrites a row as time passes: so it never says that something is late. Whoever reads
 * it works that out from until when (needs.ts).
 */
const UNTIMED = 0;

/** What the fill's columns say of it: nothing of its turns, nor since when anything stands. */
const filledStands = (r: FilledRow): Standing.Stands<number> =>
  Standing.ofRow(
    {
      revokedAt: r.revokedAt,
      retiredAt: null,
      run: {
        state: runStateOf(r.runState),
        since: null,
        resting: null,
        last: null,
      },
      asks:
        r.runAsks === null
          ? null
          : {
              account: r.runAsks,
              at: 0,
              on: r.runAsksOn,
              thing: r.runAsksThing,
            },
      held:
        r.goalState === null || r.goalSetBy === null
          ? null
          : {
              state: r.goalState,
              setBy: r.goalSetBy,
              idleSince: null,
              claim: null,
            },
      stop: r.stoppedAt === null ? null : { at: r.stoppedAt },
      incident:
        r.incidentCause === null
          ? null
          : { cause: r.incidentCause, since: 0, until: r.incidentUntil },
      // The fill's columns don't have it; the row's next change does.
      offline: null,
    },
    UNTIMED,
  );

/** What each row needs, for a listing kept before it was: only rows with something to say are written. */
function fillNeeds(sql: SqlStorage, now: number): void {
  const people = new Set<number>();
  for (const r of sql
    .exec<FilledRow>(
      "SELECT " +
        FILLED +
        " FROM agent_listing WHERE stopped_at IS NULL AND revoked_at IS NULL AND (incident_cause IS NOT NULL " +
        "OR run_asks IS NOT NULL OR goal_state = 'says_done' OR run_state = 'unheard')",
    )
    .toArray()) {
    const { need, who } = filledStands(r);
    if (need === null) continue;
    sql
      .exec(
        "UPDATE agent_listing SET needs = ?, needs_who = ? WHERE account_id = ? RETURNING account_id",
        need,
        who,
        r.accountId,
      )
      .toArray();
    people.add(r.headId ?? CreatorPath.idsOf(r.path)[0]!);
    if (who !== null && !isAgentId(who)) people.add(who);
  }
  for (const person of people) tellPerson(sql, person, now);
}

/**
 * The same for those whose goal is idle, a need of its own since: an agent that needs something else already says that.
 */
function fillIdle(sql: SqlStorage, now: number): void {
  for (const r of sql
    .exec<Pick<Row, "headId" | "path" | "needsWho">>(
      "UPDATE agent_listing SET needs = 'idle', needs_who = goal_set_by WHERE goal_idle_since IS NOT NULL " +
        "AND goal_set_by IS NOT NULL AND needs IS NULL AND stopped_at IS NULL AND revoked_at IS NULL " +
        "RETURNING head_id AS headId, path, needs_who AS needsWho",
    )
    .toArray())
    tellNeeded(sql, r, now);
}

/** What an agent needed was worked out anew: its chain's person is told, and whoever it needs. */
function tellNeeded(
  sql: SqlStorage,
  r: Pick<Row, "headId" | "path" | "needsWho">,
  now: number,
): void {
  tellPerson(sql, r.headId ?? CreatorPath.idsOf(r.path)[0]!, now);
  if (r.needsWho !== null && !isAgentId(r.needsWho))
    tellPerson(sql, r.needsWho, now);
}

/** The same for those that say their goal is done, kept as needing another agent they had asked something. */
function fillClaimed(sql: SqlStorage, now: number): void {
  for (const r of sql
    .exec<Pick<Row, "headId" | "path" | "needsWho">>(
      "UPDATE agent_listing INDEXED BY agent_listing_needs_who SET needs_who = goal_set_by " +
        `WHERE needs_who >= ${String(MADE_FROM)} AND needs = 'asks' AND goal_state = 'says_done' ` +
        "AND run_asks = needs_who AND goal_set_by IS NOT NULL AND goal_set_by <> needs_who " +
        "RETURNING head_id AS headId, path, needs_who AS needsWho",
    )
    .toArray())
    tellNeeded(sql, r, now);
}

const RUN_STATES: readonly Listing.RunState[] = [
  "starting",
  "running",
  "asleep",
  "stopping",
  "ended",
  "unheard",
  "none",
];

/** models_allowed as setChoice wrote it. */
function modelsOf(text: string | null): readonly string[] | null {
  if (text === null) return null;
  const models: unknown = JSON.parse(text);
  return Array.isArray(models)
    ? models.filter((m): m is string => typeof m === "string")
    : [];
}

/** What goal_said holds, as setGoal writes it. */
type GoalSaid = {
  readonly claimed: Listing.GoalClaim["evidence"] | null;
  readonly call: Listing.GoalCall | null;
  readonly version: number | null;
  readonly unreadIn?: string | undefined;
};

/**
 * Whether its person's word at `word` is why it isn't at work: it's idle since, or it rests after a turn that only
 * answered it, waiting for more to be said (githost#1067).
 */
function restsOnWord(r: Row, word: number): boolean {
  if (r.goalState === "idle") return r.goalIdleSince === null;
  const over = r.actedAt;
  return (
    r.goalState === "working" &&
    restsAt(runStateOf(r.runState), r) &&
    over !== null &&
    over >= word &&
    over - word < ANSWERS_WITHIN_MS
  );
}

function goalOf(r: Row): Listing.HeldGoal | null {
  const { goalState: state, goalSetBy: setBy, goalSetAt: setAt } = r;
  if (state === null || setBy === null || setAt === null) return null;
  const said: unknown = JSON.parse(r.goalSaid ?? "{}");
  const { claimed, call, version, unreadIn } = isObject(said) ? said : {};
  return {
    state,
    sentence: r.goalSentence ?? "",
    setBy,
    setAt,
    claim:
      r.claimedAt === null
        ? null
        : { at: r.claimedAt, evidence: ListingGoal.evidenceOf(claimed) ?? [] },
    lastCall: ListingGoal.callOf(call) ?? null,
    version: typeof version === "number" ? version : null,
    ...(typeof unreadIn === "string" ? { unreadIn } : {}),
    idleSince: r.needs === "idle" ? r.goalIdleSince : null,
    ...(r.goalAnsweredAt !== null && restsOnWord(r, r.goalAnsweredAt)
      ? { answeredAt: r.goalAnsweredAt }
      : {}),
  };
}

/** Its machine as setMachine wrote it; null while it has none. */
function machineOf(r: Row): Listing.Machine | null {
  if (
    !isAgentSize(r.machineSize) ||
    !isMachineState(r.machineState) ||
    r.machineSince === null
  )
    return null;
  return {
    size: r.machineSize,
    state: r.machineState,
    since: r.machineSince,
    idleMinutes: r.machineIdleMinutes,
    repoId: r.machineRepoId,
    loginOf: r.machineLoginOf,
  };
}

/** Whether it's between turns or asleep. */
const restsAt = (state: Listing.RunState, r: Row): boolean =>
  state === "asleep" || (state === "running" && r.runResting !== null);

const runStateOf = (state: string): Listing.RunState =>
  RUN_STATES.find((s) => s === state) ?? "none";

/** What the agent needs, as its row says how it stands: what `needs` and `needs_who` keep, for the lists to search by. */
function neededBy(r: Row): Pick<Standing.Stands<number>, "need" | "who"> {
  const row = fromRow(r);
  // The row's own word for since when its goal is idle: `held` has it only once this has said it's what it needs.
  const held =
    row.held === null ? null : { ...row.held, idleSince: r.goalIdleSince };
  const stands = Standing.ofRow({ ...row, held, machine: null }, UNTIMED);
  // A computer that's offline, or a try githost makes by itself: nothing went wrong and nobody has anything to do, so
  // the lists of what needs somebody leave it out (githost#944). What would need them otherwise, as a goal not done,
  // doesn't yet either.
  const quiet =
    stands.need === "waits" && row.incident === null && row.asks === null;
  return quiet ? { need: null, who: null } : stands;
}

function fromRow(r: Row): Listing.Row {
  const state = runStateOf(r.runState);
  return {
    accountId: r.accountId,
    login: r.login,
    name: r.name,
    createdAt: r.createdAt,
    path: r.path,
    depth: CreatorPath.depthOf(r.path),
    creatorId: r.creatorId,
    headId: r.headId,
    created: r.created,
    revokedAt: r.revokedAt,
    retiredAt: null,
    run: {
      state,
      since: r.runSince,
      session: r.runSession,
      // Between turns is said of a running session alone.
      resting: state === "running" ? r.runResting : null,
      // What it waits on still stands once it's asleep (githost#981).
      ...(restsAt(state, r) && r.runRests !== null
        ? { rests: Listing.restsOf(JSON.parse(r.runRests)) }
        : {}),
      cause: isCause(r.runCause) ? r.runCause : null,
      last: state === "none" ? r.runLast : null,
      ...(state === "none" && r.runUnbegun === 1 ? { unbegun: true } : {}),
    },
    // Said while its session is up or asleep, in the middle of a turn too: it may ask and go on with
    // something else (githost#157). Its account says which still stands: not one from before that turn, or
    // answered since. With no session, it's what nobody has answered of what it asked in messages (openAsk). A start or
    // a wake held on its person is said while it's starting or asleep. One that says its goal is done waits for whoever
    // answers that, and not for another agent it had asked on the way, answered or not (githost#1152).
    asks:
      r.runAsks === null ||
      r.runAsksAt === null ||
      (r.goalState === "says_done" && isAgentId(r.runAsks)) ||
      !(Listing.isHeldOn(r.runAsksOn)
        ? state === "starting" || state === "asleep"
        : state === "running" || state === "asleep" || hasNoSession(state))
        ? null
        : {
            account: r.runAsks,
            at: r.runAsksAt,
            on: r.runAsksOn,
            repoId: r.runAsksRepo,
            thing: r.runAsksThing,
            machine: r.runAsksMachine,
            machineName: r.runAsksMachineName,
            ...(r.runAsksLasts === 1 ? { lasts: true } : {}),
            ...(r.runAsksWords === null ? {} : { words: r.runAsksWords }),
          },
    // Said as its ask is: a turn under way has their answer.
    wroteBack:
      r.runAnswered === null || r.runAnsweredAt === null || !restsAt(state, r)
        ? null
        : { account: r.runAnswered, at: r.runAnsweredAt },
    goal: r.goal,
    held: goalOf(r),
    stop:
      r.stoppedAt === null
        ? null
        : {
            at: r.stoppedAt,
            by: r.stoppedBy ?? "",
            why: whyOf(r.stoppedWhy),
            top: r.stoppedTop ?? undefined,
          },
    incident: IncidentSql.countedOf({
      ...r,
      stoppedAt: null,
      revokedAt: null,
    }),
    // Said while it sleeps: anything else it does is past that.
    offline:
      state !== "asleep" || r.runOffline === null || r.runOfflineSince === null
        ? null
        : {
            account: r.runOfflineOf,
            computer: r.runOffline,
            since: r.runOfflineSince,
          },
    // Or while it has no session: a start of its waits for something to run on (githost#1194).
    ...((state !== "asleep" && state !== "none") || r.runTrying === null
      ? {}
      : { trying: Listing.tryingOf(JSON.parse(r.runTrying)) }),
    ...(state !== "asleep" || r.runWindow === null
      ? {}
      : { window: JSON.parse(r.runWindow) as Listing.WindowKept }),
    spend:
      r.spent === null
        ? null
        : {
            spent: r.spent,
            budget: r.budget,
            allotted: r.allotted ?? 0,
            exhaustedAt: r.exhaustedAt,
          },
    choice: {
      model: r.model,
      effort: r.effort,
      modelsAllowed: modelsOf(r.modelsAllowed),
      effortMax: r.effortMax,
    },
    machine: machineOf(r),
    status:
      r.statusId === null || r.statusAt === null
        ? null
        : {
            id: r.statusId,
            text: r.statusText ?? "",
            issue:
              r.statusRepo === null ||
              r.statusRepoId === null ||
              r.statusNumber === null
                ? null
                : {
                    repo: r.statusRepo,
                    repoId: r.statusRepoId,
                    number: r.statusNumber,
                  },
            at: r.statusAt,
          },
    changedAt: r.changedAt,
    saidAt: r.saidAt,
    readyForYou: r.ready === 1,
  };
}

/** One agent's row; undefined when it has none here. */
function select(sql: SqlStorage, accountId: number): Listing.Row | undefined {
  return selectActed(sql, accountId)?.row;
}

/**
 * One agent's row, and when it last did something as far as the row knows: a turn of its beginning or ending, Claude
 * used, or its newest status; null where it knows of none. Kept beside the row and not in it, since it's only for
 * whoever reads the agent's statuses, and a list shows the row to others too.
 */
function selectActed(
  sql: SqlStorage,
  accountId: number,
): { readonly row: Listing.Row; readonly actedAt: number | null } | undefined {
  const row = sql
    .exec<Row>(
      "SELECT " + COLUMNS + " FROM agent_listing WHERE account_id = ?",
      accountId,
    )
    .toArray()[0];
  if (row === undefined) return undefined;
  const at = Math.max(row.actedAt ?? 0, row.statusAt ?? 0);
  return { row: fromRow(row), actedAt: at === 0 ? null : at };
}

/**
 * The one with this name (or `owner/name`, any case); undefined when none. Of two, one that isn't
 * revoked, then the newest.
 */
function selectByLogin(
  sql: SqlStorage,
  login: string,
): Listing.Row | undefined {
  const row = sql
    .exec<Row>(
      "SELECT " +
        COLUMNS +
        " FROM agent_listing WHERE login = ? COLLATE NOCASE " +
        "ORDER BY revoked_at IS NOT NULL, account_id DESC LIMIT 1",
      nameOf(login),
    )
    .toArray()[0];
  return row === undefined ? undefined : fromRow(row);
}

/** A creator's count of the live agents it made, moved by `by` (one with no row here: none). */
function bumpCreated(sql: SqlStorage, creatorId: number, by: 1 | -1): void {
  sql
    .exec(
      "UPDATE agent_listing SET created = max(created + ?, 0) WHERE account_id = ? RETURNING account_id",
      by,
      creatorId,
    )
    .toArray();
}

/** A new agent here (account/created): listed at the top until its chain says where. */
function insert(
  sql: SqlStorage,
  ownerId: number,
  a: {
    readonly accountId: number;
    readonly login: string;
    readonly name: string;
    readonly at: number;
  },
): void {
  const listed =
    sql
      .exec<{ n: number }>(
        "SELECT 1 AS n FROM agent_listing WHERE account_id = ?",
        a.accountId,
      )
      .toArray().length > 0;
  sql
    .exec(
      "INSERT INTO agent_listing (account_id, login, name, created_at, path, changed_at, said_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (account_id) DO UPDATE SET login = excluded.login, " +
        "name = excluded.name RETURNING account_id",
      a.accountId,
      nameOf(a.login),
      a.name,
      a.at,
      CreatorPath.creatorPath(ownerId, [], a.accountId, isAgentId),
      a.at,
      a.at,
    )
    .toArray();
  // A new row is live, and runs nothing yet; one there already only took its names.
  if (!listed) moveCounted(sql, NOT_COUNTED, { ...NOT_COUNTED, agents: 1 });
}

/** Its login or display name changed (account/renamed, account/profile). */
function setNames(
  sql: SqlStorage,
  accountId: number,
  names: { readonly login?: string; readonly name?: string },
): void {
  sql
    .exec(
      "UPDATE agent_listing SET login = coalesce(?, login), name = coalesce(?, name) " +
        "WHERE account_id = ? RETURNING account_id",
      names.login === undefined ? null : nameOf(names.login),
      names.name ?? null,
      accountId,
    )
    .toArray();
}

/**
 * Its chain (account/chain, creator first): its path and creator follow, and the counts of the
 * creator it left and the one it joined. Those below it get chain facts of their own.
 */
function setChain(
  sql: SqlStorage,
  ownerId: number,
  accountId: number,
  chain: readonly number[],
): void {
  const held = sql
    .exec<Row>(
      "SELECT " + COLUMNS + " FROM agent_listing WHERE account_id = ?",
      accountId,
    )
    .toArray()[0];
  if (held === undefined) return;
  const creatorId = chain[0] ?? null;
  const last = chain.at(-1);
  const headId = last === undefined || isAgentId(last) ? null : last;
  const path = CreatorPath.creatorPath(ownerId, chain, accountId, isAgentId);
  if (
    held.creatorId === creatorId &&
    held.headId === headId &&
    held.path === path
  )
    return;
  sql
    .exec(
      "UPDATE agent_listing SET creator_id = ?, head_id = ?, path = ? WHERE account_id = ? " +
        "RETURNING account_id",
      creatorId,
      headId,
      path,
      accountId,
    )
    .toArray();
  needsMoved(sql, accountId, held, { ...held, creatorId, headId, path });
  if (held.creatorId === creatorId || held.revokedAt !== null) return;
  if (held.creatorId !== null) bumpCreated(sql, held.creatorId, -1);
  if (creatorId !== null) bumpCreated(sql, creatorId, 1);
}

/** It's revoked (or restored: null), and its creator counts one fewer or more. One already so keeps since when. */
function setRevoked(
  sql: SqlStorage,
  accountId: number,
  at: number | null,
): void {
  patch(
    sql,
    accountId,
    (held) =>
      (held.revokedAt === null) === (at === null) ? {} : { revoked_at: at },
    () => false,
    at ?? 0,
  );
}

type BudgetsAbove = {
  readonly path: string;
  readonly budgeted: readonly number[];
};

/**
 * Agent `accountId`'s path, and which of the agents on it, itself included, have a budget of their own;
 * undefined when it has no row here. Three rows for each on the path, which is capped (MAX_PATH_DEPTH).
 */
function selectBudgetsAbove(
  sql: SqlStorage,
  accountId: number,
): BudgetsAbove | undefined {
  const path = sql
    .exec<{ path: string }>(
      "SELECT path FROM agent_listing WHERE account_id = ?",
      accountId,
    )
    .toArray()[0]?.path;
  if (path === undefined) return undefined;
  const budgeted = sql
    .exec<{ id: number }>(
      "SELECT account_id AS id FROM agent_listing " +
        "WHERE account_id IN (SELECT value FROM json_each(?)) AND budget IS NOT NULL",
      // The path's first is the owner, who has no row here.
      JSON.stringify(CreatorPath.idsOf(path).slice(1)),
    )
    .toArray()
    .map((r) => r.id);
  return { path, budgeted };
}

/**
 * It's retired or deleted: its row goes, and its creator counts one fewer. What it had spent that the next
 * listing/spend step would have added up goes with the row, so it's answered, for SpendOps.addUp (githost#388).
 */
function remove(
  sql: SqlStorage,
  accountId: number,
): SpendSql.Pending | undefined {
  const gone = sql
    .exec<Row>(
      "DELETE FROM agent_listing WHERE account_id = ? RETURNING " + COLUMNS,
      accountId,
    )
    .toArray()[0];
  if (gone === undefined) return undefined;
  moveCounted(sql, countedOf(gone), NOT_COUNTED);
  IncidentSql.move(sql, IncidentSql.standingOf(gone), null);
  SpendSql.moveMoney(sql, SpendSql.moneyOf(gone), SpendSql.NO_MONEY);
  needsMoved(sql, accountId, gone, null);
  if (gone.creatorId !== null && gone.revokedAt === null)
    bumpCreated(sql, gone.creatorId, -1);
  return gone.spendPending === 0
    ? undefined
    : {
        accountId,
        path: gone.path,
        pending: gone.spendPending,
        on: gone.spendPendingOn,
      };
}

/** What a state fact changes: the columns it sets, and whether that's a change the page orders by. */
type Patch = Readonly<Record<string, string | number | null>>;

/**
 * Write `patch` to its row unless it changes nothing; when `marks` (run, stop, spent budget),
 * `changed_at` moves to `at` and `ready` is recomputed. What counts it follows: its incident, the
 * team's money, and its creator's live agents. Reads the row once. A row it has
 * none of: no-op.
 */
function patch(
  sql: SqlStorage,
  accountId: number,
  patchOf: Patch | ((held: Row) => Patch),
  marks: (held: Row) => boolean,
  at: number,
): void {
  const held = sql
    .exec<Row>(
      "SELECT " + COLUMNS + " FROM agent_listing WHERE account_id = ?",
      accountId,
    )
    .toArray()[0];
  if (held === undefined) return;
  const set = { ...(typeof patchOf === "function" ? patchOf(held) : patchOf) };
  const current: Readonly<Record<string, unknown>> = held;
  if (Object.keys(set).every((n) => current[camel(n)] === set[n])) return;
  const needed = neededBy({ ...held, ...byName(set) });
  if (needed.need !== held.needs) set["needs"] = needed.need;
  if (needed.who !== held.needsWho) set["needs_who"] = needed.who;
  const names = Object.keys(set);
  const moved = marks(held);
  const stopped = "stopped_at" in set ? set["stopped_at"] : held.stoppedAt;
  const exhausted =
    "exhausted_at" in set ? set["exhausted_at"] : held.exhaustedAt;
  const ready = stopped !== null || exhausted !== null ? 1 : 0;
  const columns = [
    ...names,
    ...(moved || ready !== held.ready ? ["changed_at", "ready"] : []),
  ];
  const values = [
    ...names.map((n) => set[n] ?? null),
    ...(moved || ready !== held.ready ? [at, ready] : []),
  ];
  sql
    .exec(
      "UPDATE agent_listing SET " +
        columns.map((c) => c + " = ?").join(", ") +
        " WHERE account_id = ? RETURNING account_id",
      ...values,
      accountId,
    )
    .toArray();
  const after = { ...held, ...byName(set) };
  moveCounted(sql, countedOf(held), countedOf(after));
  IncidentSql.move(
    sql,
    IncidentSql.standingOf(held),
    IncidentSql.standingOf(after),
  );
  SpendSql.moveMoney(sql, SpendSql.moneyOf(held), SpendSql.moneyOf(after));
  needsMoved(sql, accountId, held, after);
  if (after.creatorId === null) return;
  if (held.revokedAt === null && after.revokedAt !== null)
    bumpCreated(sql, after.creatorId, -1);
  if (held.revokedAt !== null && after.revokedAt === null)
    bumpCreated(sql, after.creatorId, 1);
}

/** A patch under the names COLUMNS reads. */
const byName = (set: Patch): Readonly<Record<string, string | number | null>> =>
  Object.fromEntries(Object.entries(set).map(([c, v]) => [camel(c), v]));

/** A column's name as COLUMNS reads it. */
function camel(column: string): string {
  return column.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
}

/** The later of two times, either of them perhaps not known. */
const later = (a: number | null, b: number | null): number | null =>
  a === null || (b !== null && b > a) ? b : a;

/** Since when no turn of its has been under way, as its run says; null while one is, or none is known. */
const overSince = (run: {
  readonly state: string;
  readonly since: number | null;
  readonly resting: number | null;
}): number | null =>
  run.state === "running"
    ? run.resting
    : run.state === "asleep" || run.state === "none"
      ? run.since
      : null;

/**
 * When it last did something, now that `run` is told `at`: a turn's end is when it ended, and a turn's
 * beginning is now. Anything else about its run (it fell asleep after a rest, or stopped
 * taking messages) is nothing it did. Where its computer went offline in the turn, githost ends the turn
 * some minutes later, and it did nothing after its computer went.
 */
function actedBy(
  held: Row,
  run: Listing.Run,
  offline: Ingest.AgentOffline | null,
  at: number,
): number | null {
  const was = {
    state: held.runState,
    since: held.runSince,
    resting: held.runResting,
  };
  const inTurn = run.state === "running" && run.resting === null;
  if (was.state === "running" && was.resting === null) {
    const over = overSince(run);
    return later(
      held.actedAt,
      over !== null && offline !== null && offline.since < over
        ? offline.since
        : over,
    );
  }
  return inTurn && was.state !== "unheard" ? at : held.actedAt;
}

/** Whom an agent asks, as account/run tells it and the row keeps it: all null where it asks nobody. */
interface RunAsks {
  readonly account: number | null;
  readonly at: number | null;
  readonly on: string | null;
  readonly repoId: number | null;
  readonly thing: string | null;
  readonly machine: string | null;
  readonly machineName: string | null;
  readonly lasts: boolean;
  readonly words: string | null;
}

const ASKS_NOBODY: RunAsks = {
  account: null,
  at: null,
  on: null,
  repoId: null,
  thing: null,
  machine: null,
  machineName: null,
  lasts: false,
  words: null,
};

/** The most open questions looked through for the one to show: it's the oldest that fits. */
const MAX_LOOKED = 20;

/**
 * Whether an agent with no session still asks a question of its in a message that nobody has answered. One that never
 * had a session does. Of one whose session has ended, only the question that was still said to wait as it ended (`thing`, as its
 * row has it) and those asked since. An earlier one left Home as a later turn began, and its person may have answered
 * it where the agent ran, which githost doesn't hear.
 */
const stillAsks =
  (run: Pick<Listing.Run, "since" | "last">, thing: string | null) =>
  ({ id, at }: { readonly id: string; readonly at: number }): boolean =>
    run.last === null ||
    thing === Waiting.messageThing(id) ||
    (run.since !== null && at > run.since);

/**
 * What an agent with no session asks (githost#1017). Its account keeps whom it asks on its live session, so of one that
 * has none it says nothing, as of one that works with only a token. The messages here do: the oldest to a person that
 * it still asks.
 */
function openAsk(
  sql: SqlStorage,
  accountId: number,
  run: Pick<Listing.Run, "since" | "last">,
  held: Pick<Row, "runAsksThing">,
): RunAsks {
  const asks = stillAsks(run, held.runAsksThing);
  const q = WaitingSql.selectQuestions(sql, accountId, MAX_LOOKED).find(
    (it) => !isAgentId(it.otherId) && asks(it),
  );
  return q === undefined
    ? ASKS_NOBODY
    : {
        ...ASKS_NOBODY,
        account: q.otherId,
        at: q.at,
        on: "message",
        thing: Waiting.messageThing(q.id),
      };
}

const asksColumns = (asks: RunAsks, saidAt: number): Patch => ({
  run_asks: asks.account,
  run_asks_at: asks.account === null ? null : asks.at,
  run_asks_on: asks.account === null ? null : asks.on,
  run_asks_repo: asks.account === null ? null : asks.repoId,
  run_asks_thing: asks.account === null ? null : asks.thing,
  run_asks_machine: asks.account === null ? null : asks.machine,
  run_asks_machine_name: asks.account === null ? null : asks.machineName,
  run_asks_lasts: asks.account !== null && asks.lasts ? 1 : null,
  run_asks_words: asks.account === null ? null : asks.words,
  // Asking is saying something (a message or a comment it marked), so a list ordered by who spoke last
  // has it there: one that asks with no status since it was made isn't left at the back (githost#681).
  // Only when it moves: setting an indexed column, even to itself, writes its index.
  ...(asks.account !== null && asks.at !== null && asks.at > saidAt
    ? { said_at: asks.at }
    : {}),
});

const hasNoSession = (state: string): boolean =>
  state === "none" || state === "ended";

/** The questions it asked `person` in messages and still asks, the oldest first: of its oldest `limit` open ones. */
function selectAskedOf(
  sql: SqlStorage,
  accountId: number,
  person: number,
  limit: number,
): ReturnType<typeof WaitingSql.selectQuestionsTo> {
  const open = WaitingSql.selectQuestionsTo(sql, accountId, person, limit);
  if (open.length === 0) return open;
  const row = sql
    .exec<Pick<Row, "runState" | "runSince" | "runLast" | "runAsksThing">>(
      "SELECT run_state AS runState, run_since AS runSince, run_last AS runLast, run_asks_thing AS runAsksThing " +
        "FROM agent_listing WHERE account_id = ?",
      accountId,
    )
    .toArray()[0];
  return row === undefined || !hasNoSession(row.runState)
    ? open
    : open.filter(
        stillAsks({ since: row.runSince, last: row.runLast }, row.runAsksThing),
      );
}

/** The agents whose goals were called since `since`, the latest first: at most `limit`, by the index on when. */
function selectCalled(
  sql: SqlStorage,
  since: number,
  limit: number,
): Listing.Row[] {
  return sql
    .exec<Row>(
      "SELECT " +
        COLUMNS +
        " FROM agent_listing INDEXED BY agent_listing_called WHERE called_at IS NOT NULL AND revoked_at IS NULL AND called_at > ? " +
        "ORDER BY called_at DESC, account_id DESC LIMIT ?",
      since,
      limit,
    )
    .toArray()
    .map(fromRow);
}

/** The agents that answer to `creatorId` and were last written to about their goal since `since`, the latest first: at most `limit`, by the index on that. */
function selectAnswered(
  sql: SqlStorage,
  creatorId: number,
  since: number,
  limit: number,
): Listing.Row[] {
  return sql
    .exec<Row>(
      "SELECT " +
        COLUMNS +
        " FROM agent_listing INDEXED BY agent_listing_answered WHERE goal_answered_at IS NOT NULL AND revoked_at IS NULL " +
        "AND creator_id = ? AND goal_answered_at >= ? ORDER BY goal_answered_at DESC LIMIT ?",
      creatorId,
      since,
      limit,
    )
    .toArray()
    .map(fromRow);
}

/** The agents `by` said "not yet" to, still on the goal it was said of, the latest first: at most `limit`, by the index on that. */
function selectSentBack(
  sql: SqlStorage,
  by: number,
  limit: number,
): Listing.Row[] {
  return sql
    .exec<Row>(
      "SELECT " +
        COLUMNS +
        " FROM agent_listing INDEXED BY agent_listing_sent_back " +
        "WHERE goal_state IN ('working', 'idle') AND json_extract(goal_said, '$.call.verdict') = 'not_yet' AND called_at >= goal_set_at AND revoked_at IS NULL " +
        "AND json_extract(goal_said, '$.call.by') = ? ORDER BY called_at DESC LIMIT ?",
      by,
      limit,
    )
    .toArray()
    .map(fromRow);
}

/** The agents on a goal the person `by` set that isn't done yet, the newest first: at most `limit`, by the index on that. */
function selectAskedBy(
  sql: SqlStorage,
  by: number,
  limit: number,
): Listing.Row[] {
  return sql
    .exec<Row>(
      "SELECT " +
        COLUMNS +
        " FROM agent_listing INDEXED BY agent_listing_asked " +
        "WHERE goal_set_by < 1073741824 AND goal_state IN ('working', 'idle') AND revoked_at IS NULL " +
        "AND goal_set_by = ? ORDER BY goal_set_at DESC LIMIT ?",
      by,
      limit,
    )
    .toArray()
    .map(fromRow);
}

/** The question in a message that its row says it asks, for its own page: undefined for none, or where it has a session. */
function selectOpenAsk(
  sql: SqlStorage,
  accountId: number,
):
  | { readonly id: string; readonly otherId: number; readonly at: number }
  | undefined {
  const row = sql
    .exec<Pick<Row, "runState" | "runAsks" | "runAsksAt" | "runAsksThing">>(
      "SELECT run_state AS runState, run_asks AS runAsks, run_asks_at AS runAsksAt, run_asks_thing AS runAsksThing " +
        "FROM agent_listing WHERE account_id = ?",
      accountId,
    )
    .toArray()[0];
  if (row === undefined || !hasNoSession(row.runState)) return undefined;
  const id = Waiting.messageIn(row.runAsksThing);
  return id === null || row.runAsks === null || row.runAsksAt === null
    ? undefined
    : { id, otherId: row.runAsks, at: row.runAsksAt };
}

/** In the write that asks, answers or ends a question of its in a message: its row says so, where it has no session to. */
function asksMoved(sql: SqlStorage, accountId: number, at: number): void {
  patch(
    sql,
    accountId,
    (held) =>
      hasNoSession(held.runState)
        ? asksColumns(
            openAsk(
              sql,
              accountId,
              { since: held.runSince, last: held.runLast },
              held,
            ),
            held.saidAt,
          )
        : {},
    () => false,
    at,
  );
}

/**
 * Its run, as its compact state (account/run), what it's on, and what stopped it that nobody chose.
 * Going between turns and back writes the row and moves no index: a list doesn't reorder on every turn.
 * Whether the timeline's history keeps the change (timeline_run): a change of its run's state,
 * session, cause or the run that ended, but not a start still under way, a stop not yet ended, or a
 * plain sleep or wake inside one session, which aren't events in its history.
 */
function setRun(
  sql: SqlStorage,
  accountId: number,
  run: Listing.Run,
  goal: string | null,
  told: RunAsks,
  wroteBack: Listing.WroteBack | null,
  stopped: Ingest.AgentStopped | null,
  offline: Ingest.AgentOffline | null,
  trying: Listing.Trying | null,
  window: Listing.WindowKept | null,
  at: number,
): boolean {
  let changed = false;
  patch(
    sql,
    accountId,
    (held) => {
      const plain = (state: string, cause: string | null): boolean =>
        (state === "running" || state === "asleep" || state === "unheard") &&
        cause === null;
      changed =
        run.state !== "starting" &&
        run.state !== "stopping" &&
        (held.runState !== run.state ||
          held.runSession !== run.session ||
          held.runCause !== run.cause ||
          held.runLast !== run.last) &&
        !(
          held.runSession === run.session &&
          plain(run.state, run.cause) &&
          plain(held.runState, held.runCause)
        );
      return {
        run_state: run.state,
        run_since: run.since,
        run_session: run.session,
        run_resting: run.resting,
        run_rests:
          run.rests === undefined ||
          (run.resting === null && run.state !== "asleep")
            ? null
            : JSON.stringify(run.rests),
        run_cause: run.cause,
        run_last: run.last,
        run_unbegun: run.unbegun === true ? 1 : null,
        ...asksColumns(
          told.account === null && hasNoSession(run.state)
            ? openAsk(sql, accountId, run, held)
            : told,
          held.saidAt,
        ),
        run_answered: wroteBack?.account ?? null,
        run_answered_at: wroteBack?.at ?? null,
        goal,
        incident_cause: stopped?.cause ?? null,
        incident_about:
          stopped === null ? null : stopped.about.kind + ":" + stopped.about.id,
        incident_of: stopped?.about.kind === "runner" ? stopped.about.of : null,
        incident_since: stopped?.since ?? null,
        incident_until: stopped?.until ?? null,
        run_offline: offline?.computer ?? null,
        run_offline_since: offline?.since ?? null,
        run_offline_of: offline?.account ?? null,
        run_trying: trying === null ? null : JSON.stringify(trying),
        run_window: window === null ? null : JSON.stringify(window),
        acted_at: actedBy(held, run, offline, at),
      };
    },
    (held) =>
      held.runState !== run.state ||
      held.runSince !== run.since ||
      held.runSession !== run.session,
    at,
  );
  return changed;
}

/** Where the runs of `ids` that work or sleep stand (Status.liveOf), by agent: a row each. */
function selectLive(
  sql: SqlStorage,
  ids: readonly number[],
): ReadonlyMap<number, Status.AgentNow> {
  return new Map(
    sql
      .exec<{
        id: number;
        state: string;
        since: number | null;
        session: string | null;
        cause: string | null;
      }>(
        "SELECT account_id AS id, run_state AS state, run_since AS since, run_session AS session, " +
          "run_cause AS cause FROM agent_listing WHERE account_id IN (SELECT value FROM json_each(?))",
        JSON.stringify(ids),
      )
      .toArray()
      .flatMap(({ id, state, since, session, cause }) => {
        const live = Status.liveOf({
          state: Listing.isRunState(state) ? state : "none",
          since,
          session,
          cause: isCause(cause) ? cause : null,
        });
        return live === null ? [] : [[id, live] as const];
      }),
  );
}

/** Its stop, as account/standing carries it (null: none stands). */
function setStop(
  sql: SqlStorage,
  accountId: number,
  stop: Listing.Stop | null,
  at: number,
): void {
  patch(
    sql,
    accountId,
    {
      stopped_at: stop?.at ?? null,
      stopped_by: stop?.by ?? null,
      stopped_why: stop?.why ?? null,
      stopped_top: stop?.top ?? null,
    },
    (held) => held.stoppedAt !== (stop?.at ?? null),
    at,
  );
}

/** How late a new agent's first spend may be told: a telling that failed is tried again in five minutes. */
const FIRST_HEARD_MS = 11 * 60_000;

/**
 * Its spend (account/spend): only a budget spent or funded again moves it in the changed order. What its
 * own running total grew by is added to what the spend step has to add up: "grew" when there's some, and
 * "unlisted" where it has no row. A
 * row that first hears a total begun over FIRST_HEARD_MS before (it was rebuilt, or restored) counts
 * from there: what's in it was spent before today's quarter hour.
 * Using Claude is doing something (`acted_at`), as of when it did, which can be long before it's told.
 */
function setSpend(
  sql: SqlStorage,
  accountId: number,
  spend: Listing.SpendTold,
  at: number,
): "grew" | "same" | "unlisted" {
  const { own } = spend;
  const row = { listed: false, grew: 0 };
  patch(
    sql,
    accountId,
    (held) => {
      const late =
        held.spendOwn === null && at - (spend.ownSince ?? at) > FIRST_HEARD_MS;
      const grew = late ? 0 : Math.max(0, own - (held.spendOwn ?? 0));
      row.listed = true;
      row.grew = grew;
      if (held.spendOwn === null) SpendSql.began(sql, at);
      return {
        spent: spend.spent,
        budget: spend.budget,
        allotted: spend.allotted,
        exhausted_at: spend.exhaustedAt,
        spend_own: own,
        acted_at: later(held.actedAt, spend.usedAt ?? null),
        spend_pending: held.spendPending + grew,
        ...(grew === 0
          ? {}
          : {
              spend_pending_on: JSON.stringify(
                Spent.shared(
                  Spent.onOf(held.spendPendingOn),
                  spend.on,
                  held.spendPending + grew,
                ),
              ),
            }),
      };
    },
    (held) => held.exhaustedAt !== spend.exhaustedAt,
    at,
  );
  if (!row.listed) return "unlisted";
  return row.grew > 0 ? "grew" : "same";
}

/**
 * Those of `ids` that `leaderId`, an agent, leads by a goal: it made them or set the goal they last had, and they've had
 * one, so githost follows their work by it. A row each.
 */
const selectLed = (
  sql: SqlStorage,
  leaderId: number,
  ids: readonly number[],
): ReadonlySet<number> =>
  new Set(
    ids.length === 0
      ? []
      : sql
          .exec<{ accountId: number }>(
            "SELECT account_id AS accountId FROM agent_listing WHERE account_id IN (SELECT value FROM json_each(?)) " +
              "AND goal_state IS NOT NULL AND (creator_id = ? OR goal_set_by = ?)",
            JSON.stringify(ids),
            leaderId,
            leaderId,
          )
          .toArray()
          .map((r) => r.accountId),
  );

/** The most agents at work on goals of one agent's that a turn's end looks at. */
const MAX_WORKING = 50;

/**
 * An agent at work on a goal that `setterId`, an agent, set, and when something last changed about it: the first
 * found that changed or said something since `since`. One that needs `setterId` to act isn't at work: it's stuck, or
 * asked that agent and waits in its turn.
 */
function selectWorkingFor(
  sql: SqlStorage,
  setterId: number,
  since: number,
): { readonly accountId: number; readonly at: number } | undefined {
  return sql
    .exec<{ accountId: number; at: number }>(
      "SELECT accountId, at FROM (SELECT account_id AS accountId, " +
        "max(changed_at, said_at, coalesce(goal_set_at, 0)) AS at, run_state, stopped_at, exhausted_at, needs, " +
        "needs_who FROM agent_listing INDEXED BY agent_listing_goal_working WHERE goal_set_by = ? " +
        `AND goal_set_by >= ${String(MADE_FROM)} AND goal_state = 'working' AND revoked_at IS NULL ` +
        "ORDER BY account_id LIMIT ?) WHERE at >= ? AND stopped_at IS NULL AND exhausted_at IS NULL " +
        "AND run_state IN ('starting', 'running', 'asleep', 'unheard') " +
        "AND (needs IS NULL OR (needs <> 'stuck' AND needs_who IS NOT ?)) LIMIT 1",
      setterId,
      MAX_WORKING,
      since,
      setterId,
    )
    .toArray()[0];
}

/** Those on a goal `setterId`, an agent, set that say it's done and have no answer, the longest waiting first. */
function selectClaimedTo(
  sql: SqlStorage,
  setterId: number,
  limit: number,
): string[] {
  return sql
    .exec<{ login: string }>(
      "SELECT login FROM agent_listing INDEXED BY agent_listing_claimed WHERE goal_set_by = ? " +
        "AND goal_state = 'says_done' AND revoked_at IS NULL ORDER BY claimed_at LIMIT ?",
      setterId,
      limit,
    )
    .toArray()
    .map((r) => r.login);
}

/**
 * How soon after a word from whom it answers to an agent may stop and have only answered it: "tomorrow is fine" ends a turn
 * at once (githost#1067). One that worked for longer took its goal up, and has stopped by itself. As long as auth's
 * TAKEN_UP_MS, by which an idle goal counts as taken up.
 */
const ANSWERS_WITHIN_MS = 10 * 60_000;

/** When it was last written to by whom it answers to, where that still says why it's idle as of `goal`; null where not. */
function wordFor(held: Row, goal: Listing.Goal, at: number): number | null {
  const word = held.goalAnsweredAt;
  if (word === null || held.goalSetAt !== goal.setAt) return null;
  if (held.goalState === goal.state) return word;
  return held.goalState === "working" &&
    goal.state === "idle" &&
    at - word < ANSWERS_WITHIN_MS
    ? word
    : null;
}

/** The goal it was set, as it stands (account/goal): its state, claim or call moves it in the changed order. */
function setGoal(
  sql: SqlStorage,
  accountId: number,
  goal: Listing.Goal,
  at: number,
): void {
  const { claim, lastCall } = goal;
  const said: GoalSaid = {
    claimed: claim?.evidence ?? null,
    call: lastCall,
    version: goal.version,
    ...(goal.unreadIn === undefined ? {} : { unreadIn: goal.unreadIn }),
  };
  patch(
    sql,
    accountId,
    (held) => ({
      goal_state: goal.state,
      goal_idle_since:
        goal.state !== "idle"
          ? null
          : held.goalState === "idle"
            ? held.goalIdleSince
            : wordFor(held, goal, at) === null
              ? at
              : null,
      goal_answered_at: wordFor(held, goal, at),
      goal_sentence: goal.sentence,
      goal_set_by: goal.setBy,
      goal_set_at: goal.setAt,
      claimed_at: claim?.at ?? null,
      called_at: lastCall?.at ?? null,
      goal_said: JSON.stringify(said),
    }),
    (held) =>
      held.goalState !== goal.state ||
      held.goalSetAt !== goal.setAt ||
      held.calledAt !== (lastCall?.at ?? null),
    at,
  );
}

/**
 * `writerId` wrote to these agents at `at`. For one whose goal is idle, and who set it or heads the agent's chain, that's
 * the word it needed (githost#834): it needs nobody until it takes the goal up and stops again. For one at work on its goal
 * it's kept too, since an agent told "tomorrow is fine" stops for that (githost#1067, wordFor), but not before its first
 * turn on it, where the word is what started it. A row each.
 */
function wroteTo(
  sql: SqlStorage,
  writerId: number,
  agentIds: readonly number[],
  at: number,
): void {
  if (agentIds.length === 0) return;
  const heard = sql
    .exec<{ accountId: number }>(
      "SELECT account_id AS accountId FROM agent_listing WHERE account_id IN (SELECT value FROM json_each(?)) " +
        "AND (goal_state = 'idle' OR (goal_state = 'working' AND acted_at > goal_set_at)) " +
        "AND coalesce(goal_idle_since, goal_answered_at, 0) <= ? " +
        "AND (goal_set_by = ? OR head_id = ?)",
      JSON.stringify(agentIds),
      at,
      writerId,
      writerId,
    )
    .toArray();
  for (const { accountId } of heard)
    patch(
      sql,
      accountId,
      { goal_idle_since: null, goal_answered_at: at },
      () => false,
      at,
    );
}

/**
 * Its goal and its spend, as if never told (its run, choice, stop and machine are always told): its
 * account went back, and tells again what it has of either.
 */
function forgetTold(sql: SqlStorage, accountId: number, at: number): void {
  patch(
    sql,
    accountId,
    {
      goal_state: null,
      goal_idle_since: null,
      goal_answered_at: null,
      goal_sentence: null,
      goal_set_by: null,
      goal_set_at: null,
      claimed_at: null,
      called_at: null,
      goal_said: null,
      spent: null,
      budget: null,
      allotted: null,
      exhausted_at: null,
    },
    () => false,
    at,
  );
}

/** Its chosen model and effort, and its caps (account/model): the row alone, never its order. */
function setChoice(
  sql: SqlStorage,
  accountId: number,
  choice: Listing.Choice,
  at: number,
): void {
  patch(
    sql,
    accountId,
    {
      model: choice.model,
      effort: choice.effort,
      models_allowed:
        choice.modelsAllowed === null
          ? null
          : JSON.stringify(choice.modelsAllowed),
      effort_max: choice.effortMax,
    },
    () => false,
    at,
  );
}

/**
 * Its machine (account/machine), null when it has none: the row alone, never its order. An index moves
 * only as it gains or loses one, starts one for another repository, or goes off after its session has ended.
 */
function setMachine(
  sql: SqlStorage,
  accountId: number,
  machine: Listing.Machine | null,
  at: number,
): void {
  patch(
    sql,
    accountId,
    {
      machine_size: machine?.size ?? null,
      machine_state: machine?.state ?? null,
      machine_since: machine?.since ?? null,
      machine_idle_minutes: machine?.idleMinutes ?? null,
      machine_repo_id: machine?.repoId ?? null,
      machine_login_of: machine?.loginOf ?? null,
    },
    () => false,
    at,
  );
}

/** Its newest status (null: it removed the one shown, and stands again where it was made). */
function setStatus(
  sql: SqlStorage,
  accountId: number,
  status: Listing.Status | null,
  at: number,
): void {
  const issue = status?.issue ?? null;
  patch(
    sql,
    accountId,
    (held) => ({
      status_id: status?.id ?? null,
      status_text: status?.text ?? null,
      status_repo: issue?.repo ?? null,
      status_repo_id: issue?.repoId ?? null,
      status_number: issue?.number ?? null,
      status_at: status?.at ?? null,
      said_at: status?.at ?? held.createdAt ?? 0,
    }),
    () => false,
    at,
  );
}

/**
 * A row for an agent whose row went as it retired, made again from what the Tenant holds of it: the
 * directory's account (login, name, chain, revoked), reach's word on its stop, and the newest status
 * it said and hasn't removed. One already listed is left as it is. Its run, spend and choice come from
 * the agent as it next tells them. changed_at is 0, so it reads after anything changed since.
 */
function fill(sql: SqlStorage, ownerId: number, accountId: number): void {
  const held = sql
    .exec<{
      login: string;
      name: string;
      chain: string | null;
      revokedAt: number | null;
      stoppedAt: number | null;
      stoppedBy: string | null;
    }>(
      "SELECT a.login, a.name, a.chain, a.revoked_at AS revokedAt, g.stopped_at AS stoppedAt, " +
        "g.stopped_by AS stoppedBy FROM accounts a " +
        "LEFT JOIN agent_standing g ON g.account_id = a.account_id " +
        "WHERE a.account_id = ? AND a.owner_id = ? AND a.kind = 'Bot' AND a.retired_at IS NULL",
      accountId,
      ownerId,
    )
    .toArray()[0];
  if (held === undefined) return;
  const chain = RetiredSql.chainOf(held.chain);
  const last = chain.at(-1);
  const made = sql
    .exec(
      "INSERT INTO agent_listing (account_id, login, name, path, creator_id, head_id, revoked_at, " +
        "stopped_at, stopped_by, changed_at, ready, status_id, status_text, status_repo, " +
        "status_repo_id, status_number, status_at, said_at) " +
        "SELECT v.*, s.seq, s.text, s.issue_repo, s.issue_repo_id, s.issue_number, s.at, " +
        "coalesce(s.at, 0) " +
        "FROM (SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?) v LEFT JOIN status s ON s.seq = (" +
        "SELECT seq FROM status WHERE agent_id = ? AND removed_at IS NULL ORDER BY seq DESC LIMIT 1) " +
        "WHERE true ON CONFLICT (account_id) DO NOTHING RETURNING account_id",
      accountId,
      nameOf(held.login),
      held.name,
      CreatorPath.creatorPath(ownerId, chain, accountId, isAgentId),
      chain[0] ?? null,
      last === undefined || isAgentId(last) ? null : last,
      held.revokedAt,
      held.stoppedAt,
      held.stoppedBy,
      held.stoppedAt === null ? 0 : 1,
      accountId,
    )
    .toArray();
  // Made again, it runs nothing until it says so; one already listed was left as it is.
  if (made.length === 0 || held.revokedAt !== null) return;
  moveCounted(sql, NOT_COUNTED, { ...NOT_COUNTED, agents: 1 });
  // It can act again, so what the agents it made need is its move, and no longer their person's.
  const now = Date.now();
  const heads = new Set(askersHeads(sql, accountId));
  heads.add(last === undefined || isAgentId(last) ? ownerId : last);
  for (const head of heads) tellPerson(sql, head, now);
}

/** Every row's count of the live agents it made, once all are in: one pass, about two reads an agent. */
function recount(sql: SqlStorage): void {
  sql
    .exec(
      "WITH made AS MATERIALIZED (SELECT creator_id AS id, count(*) AS n FROM agent_listing " +
        "WHERE creator_id IS NOT NULL AND revoked_at IS NULL GROUP BY creator_id) " +
        "UPDATE agent_listing SET created = made.n FROM made " +
        "WHERE made.id = agent_listing.account_id AND created <> made.n RETURNING account_id",
    )
    .toArray();
}

/** Where a page by time starts: the last row before it, `time.accountId`. */
function beforeOf(after: string | null): {
  readonly at: number;
  readonly id: number;
} {
  if (after === null)
    return { at: Number.MAX_SAFE_INTEGER, id: Number.MAX_SAFE_INTEGER };
  const [at, id] = after.split(".");
  return { at: Number(at), id: Number(id) };
}

/**
 * A page of rows, at most `limit` + 1: one index range (path, changed, the ready ones, the live ones
 * by when each last spoke or those not at work, of the team or of those one agent made, or one incident's in the order they
 * were made), so the rows read follow the page, never the team. `below` is the
 * subtree's root path, without it.
 */
function page(
  sql: SqlStorage,
  q: {
    readonly sort: Listing.Query["sort"];
    readonly incident: Listing.Query["incident"];
    readonly below: string | null;
    readonly ready: boolean;
    /** An agent: status and stopped order alone. */
    readonly creator: number | null;
    /** A repository's id: machine order alone. */
    readonly repo: number | null;
    /** Since when their session ended, ms: machine-ended order alone. */
    readonly endedSince?: number | undefined;
    /** Since when their machine is off, ms: machine-off order alone. */
    readonly offSince?: number | undefined;
    readonly after: string | null;
    readonly limit: number;
  },
): Listing.Row[] {
  if (q.sort === "tree") {
    const range =
      q.below === null
        ? { from: "", to: CreatorPath.RANGE_END }
        : CreatorPath.subtreeRange(q.below);
    const from =
      q.after !== null && q.after > range.from ? q.after : range.from;
    return sql
      .exec<Row>(
        "SELECT " +
          COLUMNS +
          " FROM agent_listing INDEXED BY agent_listing_path WHERE path > ? AND path < ? " +
          "ORDER BY path LIMIT ?",
        from,
        range.to,
        q.limit + 1,
      )
      .toArray()
      .map(fromRow);
  }
  if (q.sort === "machine-ended")
    return sql
      .exec<Row>(
        "SELECT " +
          COLUMNS +
          " FROM agent_listing INDEXED BY agent_listing_machine_ended WHERE " +
          MACHINE_ENDED +
          " AND run_since >= ? ORDER BY run_since DESC LIMIT ?",
        q.endedSince ?? Number.MAX_SAFE_INTEGER,
        q.limit + 1,
      )
      .toArray()
      .map(fromRow);
  if (q.sort === "machine-off")
    return sql
      .exec<Row>(
        "SELECT " +
          COLUMNS +
          " FROM agent_listing INDEXED BY agent_listing_machine_off WHERE " +
          MACHINE_OFF +
          " AND machine_since >= ? ORDER BY machine_since DESC LIMIT ?",
        q.offSince ?? Number.MAX_SAFE_INTEGER,
        q.limit + 1,
      )
      .toArray()
      .map(fromRow);
  if (q.sort === "machine")
    return (
      q.repo === null
        ? sql.exec<Row>(
            "SELECT " +
              COLUMNS +
              " FROM agent_listing INDEXED BY agent_listing_machine_live WHERE " +
              WITH_MACHINE +
              " AND account_id > ? ORDER BY account_id LIMIT ?",
            Number(q.after ?? 0),
            q.limit + 1,
          )
        : sql.exec<Row>(
            "SELECT " +
              COLUMNS +
              " FROM agent_listing INDEXED BY agent_listing_machine_live_repo WHERE " +
              WITH_MACHINE +
              " AND machine_repo_id = ? AND account_id > ? ORDER BY account_id LIMIT ?",
            q.repo,
            Number(q.after ?? 0),
            q.limit + 1,
          )
    )
      .toArray()
      .map(fromRow);
  if (q.sort === "incident")
    return sql
      .exec<Row>(
        "SELECT " +
          COLUMNS +
          " FROM agent_listing INDEXED BY agent_listing_incident WHERE incident_cause = ? " +
          "AND incident_about = ? AND stopped_at IS NULL AND revoked_at IS NULL " +
          "AND account_id > ? ORDER BY account_id LIMIT ?",
        q.incident?.cause ?? "",
        q.incident?.about ?? "",
        Number(q.after ?? 0),
        q.limit + 1,
      )
      .toArray()
      .map(fromRow);
  const { at, id } = beforeOf(q.after);
  if (q.sort === "status")
    return sql
      .exec<Row>(
        "SELECT " +
          COLUMNS +
          (q.creator === null
            ? " FROM agent_listing INDEXED BY agent_listing_said WHERE "
            : " FROM agent_listing INDEXED BY agent_listing_said_made WHERE creator_id = ? " +
              `AND creator_id >= ${String(MADE_FROM)} AND `) +
          "revoked_at IS NULL AND (said_at, account_id) < (?, ?) " +
          "ORDER BY said_at DESC, account_id DESC LIMIT ?",
        ...(q.creator === null ? [] : [q.creator]),
        at,
        id,
        q.limit + 1,
      )
      .toArray()
      .map(fromRow);
  if (q.sort === "stopped")
    return sql
      .exec<Row>(
        "SELECT " +
          COLUMNS +
          (q.creator === null
            ? " FROM agent_listing INDEXED BY agent_listing_stopped WHERE "
            : " FROM agent_listing INDEXED BY agent_listing_stopped_made WHERE creator_id = ? " +
              `AND creator_id >= ${String(MADE_FROM)} AND `) +
          STOPPED +
          " AND (changed_at, account_id) < (?, ?) ORDER BY changed_at DESC, account_id DESC LIMIT ?",
        ...(q.creator === null ? [] : [q.creator]),
        at,
        id,
        q.limit + 1,
      )
      .toArray()
      .map(fromRow);
  return sql
    .exec<Row>(
      "SELECT " +
        COLUMNS +
        (q.ready
          ? " FROM agent_listing INDEXED BY agent_listing_ready WHERE ready = 1 AND "
          : " FROM agent_listing INDEXED BY agent_listing_changed WHERE ") +
        "(changed_at, account_id) < (?, ?) ORDER BY changed_at DESC, account_id DESC LIMIT ?",
      at,
      id,
      q.limit + 1,
    )
    .toArray()
    .map(fromRow);
}

/**
 * What deleting the organization stops (githost/githost#362's confirmation): its live agents, those
 * with a session open (one not heard from may hold work too), those stopping, and what its live agents
 * still have to spend, micro-dollars, each dollar once: one row, however many agents it has.
 */
function deletionCounts(sql: SqlStorage): Counted {
  return sql
    .exec<{
      agents: number;
      working: number;
      stopping: number;
      budgetLeft: number;
    }>(
      "SELECT agents, working, stopping, budget_left AS budgetLeft FROM agent_listing_counts WHERE k = 1",
    )
    .one();
}

/** Whether anybody answers to `lead`, at any depth: one row read. */
function hasTeam(sql: SqlStorage, lead: Pick<Listing.Row, "path">): boolean {
  const { from, to } = CreatorPath.subtreeRange(lead.path);
  const any = sql
    .exec(
      "SELECT 1 FROM agent_listing INDEXED BY agent_listing_path WHERE path > ? AND path < ? LIMIT 1",
      from,
      to,
    )
    .toArray();
  return any.length > 0;
}

/** Whether anybody below `lead` is at work, which one whose start is held or waits for a place isn't; undefined where nobody answers to it. Reads one of them, and at most TEAM_LOOK + 1 with a session up. */
function teamOf(
  sql: SqlStorage,
  lead: Pick<Listing.Row, "accountId" | "path">,
): Listing.Team | undefined {
  if (!hasTeam(sql, lead)) return undefined;
  const { from, to } = CreatorPath.subtreeRange(lead.path);
  const { up, working } = sql
    .exec<{ up: number; working: number | null }>(
      "SELECT COUNT(*) AS up, MAX(CASE run_state " +
        "WHEN 'starting' THEN run_asks_on IS NOT 'codespace' AND run_asks_on IS NOT 'computer' AND machine_state IS NOT 'Queued' " +
        "ELSE run_asks_on IS NOT 'session' AND (run_resting IS NULL OR " +
        // Between turns, what it started still works for it for a while, as its own page says: a watch only waits (githost#1130).
        "(run_resting > ? AND run_rests ->> '$.started.count' > 0 AND run_rests ->> '$.started.kind' IS NOT 'watch') IS TRUE) END) AS working " +
        "FROM (SELECT run_state, run_resting, run_rests, run_asks_on, machine_state FROM agent_listing INDEXED BY agent_listing_team_live " +
        "WHERE path > ? AND path < ? AND run_state IN ('starting', 'running') LIMIT ?)",
      Date.now() - Listing.LEFT_RUNNING_MS,
      from,
      to,
      Listing.TEAM_LOOK + 1,
    )
    .one();
  return {
    accountId: lead.accountId,
    working: working === 1 ? true : up > Listing.TEAM_LOOK ? null : false,
  };
}

/** What a row adds to agent_listing_counts. */
interface Counted {
  readonly agents: number;
  readonly working: number;
  readonly stopping: number;
  /** What it still has to spend, as the team's money counts it (SpendSql.moneyOf). */
  readonly budgetLeft: number;
}

const NOT_COUNTED: Counted = {
  agents: 0,
  working: 0,
  stopping: 0,
  budgetLeft: 0,
};

/** Runs a session that's open, or one not heard from, which may hold work too. */
const WORKING: ReadonlySet<string> = new Set([
  "starting",
  "running",
  "asleep",
  "unheard",
]);

/**
 * A row's share: nothing once it's revoked. What's left is the team's money's count of it, so a
 * lead's budget and what it gave its reports count once.
 */
function countedOf(r: Row): Counted {
  if (r.revokedAt !== null) return NOT_COUNTED;
  return {
    agents: 1,
    working: WORKING.has(r.runState) ? 1 : 0,
    stopping: r.runState === "stopping" ? 1 : 0,
    budgetLeft: SpendSql.moneyOf(r).left,
  };
}

/** The counts move from `before` to `after`: every write that changes what a row counts calls it. */
function moveCounted(sql: SqlStorage, before: Counted, after: Counted): void {
  const d = {
    agents: after.agents - before.agents,
    working: after.working - before.working,
    stopping: after.stopping - before.stopping,
    budgetLeft: after.budgetLeft - before.budgetLeft,
  };
  if (
    d.agents === 0 &&
    d.working === 0 &&
    d.stopping === 0 &&
    d.budgetLeft === 0
  )
    return;
  sql
    .exec(
      "UPDATE agent_listing_counts SET agents = agents + ?, working = working + ?, " +
        "stopping = stopping + ?, budget_left = budget_left + ? WHERE k = 1 RETURNING k",
      d.agents,
      d.working,
      d.stopping,
      d.budgetLeft,
    )
    .toArray();
}

export type { BudgetsAbove };
export {
  MAX_TRIERS,
  hasTeam,
  teamOf,
  asksMoved,
  selectLed,
  selectClaudeWaits,
  selectGiven,
  selectOnIssue,
  selectLimitResets,
  selectLimitTrier,
  selectLimitWaits,
  beforeOf,
  deletionCounts,
  bumpCreated,
  fill,
  forgetTold,
  insert,
  listingMigrations as migrations,
  page,
  recount,
  remove,
  select,
  selectActed,
  selectBudgetsAbove,
  selectAnswered,
  selectSentBack,
  selectCalled,
  selectClaimedTo,
  selectWorkingFor,
  selectAsk,
  selectOpenAsk,
  selectAskedBy,
  selectAskedOf,
  selectStartsOn,
  selectWaitersOn,
  tellPerson,
  wroteTo,
  selectByLogin,
  setChain,
  setChoice,
  setGoal,
  setMachine,
  setNames,
  setRevoked,
  selectLive,
  setRun,
  setSpend,
  setStatus,
  setStop,
};
