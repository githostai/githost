// Rows read and written per use, held (tests/system/rows.ts). The rows world (rows-world.ts: a
// counting serve, two acceptance agents on a repository, a runner and two agents a person made in
// running sessions) does a round of what a program's agents and their runners do all day: every
// action rows-world.ts lists, once each. The round runs on a fresh repository, then again after the
// repository's history, issues, branches, pull requests and wiki have grown, and each use is held two ways:
//
// - **Within its ceiling** (projects/architecture MECHANISMS.md, rule 1). A route declares its
//   rows (`rows`, beside `subrequests`), a queued message type its policy's `rows` per message,
//   and a Domain class its own (OBJECT_ROWS in its Worker's routes.ts): what each request pays
//   before its route's share, and an alarm's rows outside its messages. On the fresh repository,
//   its first uses included (a Container's start, a session's), a use over its ceiling, or
//   reached with none declared, fails; rows-over.json lists those over theirs today, with a figure
//   each is still held to, a list that only shrinks. A change that adds rows raises a ceiling in the same diff,
//   where a reviewer reads it. ROWS_CEILINGS=1 prints what each use reached would declare, from
//   the run. What the round doesn't reach isn't held, and most routes declare nothing yet: the
//   suite prints how many do.
// - **Whole, where an action declares `rows`** (rows-world.ts's Action; MECHANISMS.md rule 1, "a use
//   that reaches several objects is also held as a whole"). Each object's ceiling allows for all
//   its callers, so their sum is looser than the action. Each such action runs alone on the grown
//   repository, once to warm and then WHOLE_RUNS times with the serve quiet (no alarm for QUIET_MS)
//   before and after. Each use and queued message it reached, on every object, is counted at the
//   least it cost in any run, and one that some run didn't have isn't counted but printed: that
//   total is held to its `rows`. Where it costs more than the design's figure today, `rows` is today's cost and a
//   margin, and its `design` is listed every run.
// - **Read through an index** (MECHANISMS.md rule 4). The meter reads each statement's plan the
//   first time its class runs it (lib query-plan.ts). One that sorts or groups with no index giving
//   the order (billed about twice what it reads) or scans a table whole fails, unless
//   rows-plans.json lists it, a list that only shrinks; a table with a fixed handful of rows stays
//   listed with why. Only what the round runs is checked.
// - **Not with history.** A use's rows on the grown repository may exceed its rows on the fresh one
//   by at most GROWTH (a twentieth, and a few rows for what a larger log legitimately touches). A
//   use whose rows grow with pushes, issues or events fails here, whatever its ceiling: that's the
//   storage form of the charter's "no request may make a number of subrequests that grows". Growth
//   already on main is listed in rows.json's `grows`, each with its reason, and shrinks as fixes
//   land; a new one fails. ROWS_UPDATE=1 adds any it finds, each with the statement that grew most
//   as its reason, for whoever lands it to read in the diff (and, once fixed, delete).
//
// Alarms run beside the round whenever their queue says, so an alarm's whole count varies with how
// many messages it took; what's held is each queued message's rows (`<class> message <type>`) and an
// alarm's rows outside its messages (`<class> alarm`, its fixed cost).
import { ok } from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { alarmsQuiet } from "./subrequests.ts";
import {
  type ActionCost,
  actionsAboveDesign,
  actionsOver,
  declaredRoutes,
  findGrowth,
  formatFinding,
  formatSkipped,
  growthUntested,
  holdCeilings,
  ownCost,
  planKeys,
  planProblems,
  statementName,
  suggestCeilings,
  summarize,
  table,
  type Summary,
  type Use,
  readRows,
  traceNow,
  useKey,
  leastEach,
  type Share,
  wholeShares,
} from "./rows.ts";
import { startWorld, type World } from "./rows-world.ts";

const TABLE = join(import.meta.dirname, "rows.json");
/** The statements whose plans sort, group or scan without an index today: a list that only shrinks. */
const PLANS = join(import.meta.dirname, "rows-plans.json");
/** Pushes and issues between the two rounds: history a use mustn't scale with. */
const HISTORY = 24;
/** Pull requests opened each step of history, and the branches pushed for each: 48 and 144 by the grown round. */
const WORKS = 2;
const BRANCHES = 3;
/** Drafts with values added to the Project each step of history: 288 open items by the grown round. */
const PROJECT_ITEMS = 12;
/** How long the receiver's long-poll waits for nothing, in the round (the plugin's waits 25 s). */
const LONG_POLL_S = 2;
/** The idle listens held to 0 written (MECHANISMS.md §6), each a long-poll of LONG_POLL_S. */
const LISTENS = 3;

/**
 * How often an action held whole is measured. Each use and message it reached is held at the least it
 * cost in any run, and one that some run didn't have isn't counted (leastEach): background work on its
 * own timer lands in some runs' windows, about one in three, and isn't the action's.
 */
const WHOLE_RUNS = 3;

/**
 * How long no alarm may have run before a timed run starts and ends: past the shortest delay the code
 * queues its own work at (a record pass, 1.5 s after a push), so the run before doesn't leak into it.
 */
const QUIET_MS = 2_000;

/** What rows.json holds: the growth main already has, with its reasons. */
interface Recorded {
  readonly grows: Readonly<Record<string, string>>;
}

let world: World | undefined;

before(async () => {
  world = await startWorld();
});

after(async () => {
  await world?.stop();
});

/** A round: each action once. */
async function round(w: World): Promise<void> {
  for (const { act } of w.actions(LONG_POLL_S)) await act();
}

/**
 * Rows of a warm-up round (`warm`: first uses, a session's start, a Container's), then of `rounds`
 * rounds (`held`). Ceilings hold both, since production pays first uses too; growth compares only
 * `held`, so a first use's cost isn't read as history's.
 */
async function measure(
  w: World,
  rounds: number,
): Promise<{ warm: Use[]; held: Use[] }> {
  const start = await traceNow(w.base);
  await round(w);
  await alarmsQuiet(w.base);
  const since = await traceNow(w.base);
  for (let i = 0; i < rounds; i++) await round(w);
  await alarmsQuiet(w.base);
  const all = await readRows(w.base, start);
  return {
    warm: all.filter((u) => u.start < since),
    held: all.filter((u) => u.start >= since),
  };
}

void describe("rows read and written per use", () => {
  let fresh: Summary[] = [];
  let grown: Summary[] = [];
  let freshUses: Use[] = [];
  let grownUses: Use[] = [];
  let warmUses: Use[] = [];

  void it("measures a round on a fresh repository and on a grown one", async () => {
    const w = world;
    ok(w !== undefined);
    ({ warm: warmUses, held: freshUses } = await measure(w, 3));
    fresh = summarize(ownCost(freshUses));
    for (let i = 0; i < HISTORY; i++) {
      await w.push();
      await w.tool(w.writer, "open_issue", {
        repo: w.repo,
        title: `history ${String(i)}`,
        body: "x",
      });
      await w.tool(w.reader, "comment", {
        repo: w.repo,
        number: w.issue,
        markdown: `history ${String(i)}`,
      });
      await w.saveWiki();
      for (let k = 0; k < WORKS; k++) await w.growWork(BRANCHES);
      await w.growProject(PROJECT_ITEMS);
    }
    await alarmsQuiet(w.base);
    grownUses = (await measure(w, 3)).held;
    grown = summarize(ownCost(grownUses));
    console.log(
      `fresh repository:\n${table(fresh)}\n\nafter ${String(HISTORY)} pushes, issues, comments and wiki saves, ${String(HISTORY * WORKS)} pull requests, ${String(HISTORY * WORKS * BRANCHES)} branches and ${String(HISTORY * PROJECT_ITEMS)} Project items:\n${table(grown)}`,
    );
    console.log(`routes declaring rows:\n${declaredRoutes().join("\n")}`);
    if (process.env.ROWS_CEILINGS === "1")
      console.log(
        `ceilings from this run:\n${suggestCeilings([...warmUses, ...freshUses]).join("\n")}`,
      );
  });

  void it("an agent listening with nothing addressed to it writes nothing, whatever it reaches", async () => {
    const w = world;
    ok(w !== undefined);
    const listener = await w.agent("rows-listener");
    // Its first listen ever marks its Inbox listened to (once); every one after is idle.
    await w.tool(listener, "take_delivery", { wait: 0 });
    await alarmsQuiet(w.base);
    const since = await traceNow(w.base);
    for (let i = 0; i < LISTENS; i++)
      await w.tool(listener, "take_delivery", { wait: LONG_POLL_S });
    await w.tool(listener, "take_delivery", { wait: 0 });
    await alarmsQuiet(w.base);
    const all = await readRows(w.base, since);
    const inbox = all.find((u) => useKey(u) === "InboxDomain GET /channel");
    ok(inbox !== undefined, "no listen reached the Inbox's channel");
    // What the listens reached: the listener's own Inbox, whatever ran in it (its alarms included),
    // and every call they made elsewhere. Other objects' alarms run beside them on their own queues,
    // and a repository's pack upkeep is the round's pushes finishing: a listen reaches no repository.
    const uses = all.filter(
      (u) =>
        u.object === inbox.object ||
        (u.class !== "InboxDomain" &&
          u.class !== "RepoDomain" &&
          u.class !== "EngineDomain" &&
          u.kind !== "alarm"),
    );
    const wrote = uses.filter((u) => u.written > 0);
    ok(
      wrote.length === 0,
      `an idle listen wrote rows:\n${wrote.map((u) => `${useKey(u)}: ${String(u.written)} written; ${u.top.map((t) => t.sql).join(" | ")}`).join("\n")}`,
    );
  });

  void it("no use reads or writes more rows than its ceiling", () => {
    ok(fresh.length > 0, "nothing was measured");
    const over = holdCeilings([...warmUses, ...freshUses]);
    ok(
      over.length === 0,
      `rows over their declared ceilings (routes.ts OBJECT_ROWS, a route's or a message policy's \`rows\`; ROWS_CEILINGS=1 prints what the run would declare):\n${over.join("\n")}`,
    );
  });

  void it("no statement sorts or scans without an index, past rows-plans.json", () => {
    ok(fresh.length > 0, "nothing was measured");
    const found = planKeys([...warmUses, ...freshUses, ...grownUses]);
    const listed = readPlans();
    const { fresh: added, unseen } = planProblems(found, Object.keys(listed));
    console.log(
      `statements whose plans sort, group or scan without an index: ${String(found.length)} (rows-plans.json lists ${String(Object.keys(listed).length)})`,
    );
    if (unseen.length > 0)
      console.log(
        `listed in rows-plans.json and not run this round (delete once the statement is gone or indexed):\n${unseen.join("\n")}`,
      );
    ok(
      added.length === 0,
      `statements whose plans sort, group or scan a table without an index (MECHANISMS.md rule 4: an ORDER BY comes from an index or is done in memory; read through an index). Give it an index, sort in TypeScript, or, for a table with a fixed handful of rows, list it in rows-plans.json with why:\n${added.join("\n")}\n\nAs rows-plans.json lines:\n${JSON.stringify(Object.fromEntries(added.map((k) => [k, ""])), null, 2)}`,
    );
  });

  void it("no action costs more, whole, than it may", async () => {
    const w = world;
    ok(w !== undefined && fresh.length > 0, "nothing was measured");
    const costs: ActionCost[] = [];
    const notEvery: string[] = [];
    // Every use these runs reached, the ones left out of an action's total included.
    const actionUses: Use[] = [];
    for (const { name, act, rows, design, apart } of w.actions(LONG_POLL_S)) {
      if (rows === undefined) continue;
      // Warm first, as rows-actions.ts does: the design's figure is a use's, not a machine's start.
      await act();
      const runs: Share[][] = [];
      for (let i = 0; i < WHOLE_RUNS; i++) {
        await alarmsQuiet(w.base, QUIET_MS);
        const since = await traceNow(w.base);
        await act();
        await alarmsQuiet(w.base, QUIET_MS);
        const uses = await readRows(w.base, since);
        actionUses.push(...uses);
        runs.push(wholeShares(uses, apart));
      }
      const { sometimes, ...least } = leastEach(runs);
      costs.push({ name, ...least, rows, design });
      if (sometimes.length > 0)
        notEvery.push(
          `${name}: ${sometimes.map((s) => `${s.key} ${String(s.read)} R ${String(s.written)} W`).join("; ")}`,
        );
    }
    console.log(
      `actions held whole (${String(costs.length)}):\n${costs.map((c) => `${c.name}: ${String(c.read)} R ${String(c.written)} W, may ${String(c.rows.read)} R ${String(c.rows.written)} W`).join("\n")}`,
    );
    console.log(
      `not in every run of the action, so not counted (at the most one cost):\n${notEvery.length === 0 ? "none" : notEvery.join("\n")}`,
    );
    const above = actionsAboveDesign(costs);
    console.log(
      `actions over the design's figure, held to today's cost (MECHANISMS.md):\n${above.length === 0 ? "none" : above.join("\n")}`,
    );
    const over = actionsOver(costs);
    // What an action's total leaves out (work some runs do, a first of the day, a shared pass) is
    // still held, each time it runs, to its own route's or message's ceiling. But a use rows.json
    // lists as growing isn't: these actions run beside many open branches and pull requests, which is
    // where it grows, and the growth test already holds it, to its reason there.
    const { grows: known } = readRecorded();
    const growing = new Set(
      actionUses.map(useKey).filter((k) => Object.hasOwn(known, k)),
    );
    console.log(
      `known growth, not held to its own ceiling in these actions (rows.json):\n${growing.size === 0 ? "none" : [...growing].sort().join("\n")}`,
    );
    const usesOver = holdCeilings(
      actionUses.filter((u) => !growing.has(useKey(u))),
    );
    ok(
      over.length === 0 && usesOver.length === 0,
      `actions over their whole ceiling (rows-world.ts, an action's \`rows\`), every object they reach together:\n${over.length === 0 ? "none" : over.join("\n")}\n\nuses in those actions over their own ceiling (routes.ts OBJECT_ROWS, a route's or a message policy's \`rows\`), each time it ran:\n${usesOver.length === 0 ? "none" : usesOver.join("\n")}`,
    );
  });

  void it("no use's rows grow with history, past rows.json's known growth", () => {
    ok(fresh.length > 0 && grown.length > 0, "nothing was measured");
    const recorded = readRecorded();
    const { grows: grew, skipped } = findGrowth(
      freshUses,
      grownUses,
      recorded.grows,
    );
    console.log(
      `known growth, skipped (rows.json, pack upkeep):\n${skipped.length === 0 ? "none" : skipped.map(formatSkipped).join("\n")}`,
    );
    const untested = growthUntested(grownUses);
    console.log(
      `growth untested: ${String(untested.length)} routes declare rows and the round on the grown repository doesn't reach them (an action in rows-world.ts would):\n${untested.length === 0 ? "none" : untested.join("\n")}`,
    );
    if (process.env.ROWS_UPDATE === "1") {
      const found = grew.map((g): [string, string] => {
        const most = g.top[0];
        return [
          g.key,
          `+${String(g.read - (g.was?.read ?? 0))} read, +${String(g.written - (g.was?.written ?? 0))} written over ${String(HISTORY)} pushes, issues, comments and wiki saves; most in ${most === undefined ? "?" : `+${String(most.read + most.written)} ${statementName(most)}`}`,
        ];
      });
      writeFileSync(
        TABLE,
        JSON.stringify(
          {
            grows: Object.fromEntries(
              [...Object.entries(recorded.grows), ...found].sort(([a], [b]) =>
                a.localeCompare(b),
              ),
            ),
          },
          null,
          2,
        ) + "\n",
      );
      return;
    }
    ok(
      grew.length === 0,
      `rows per use grew with ${String(HISTORY)} more pushes, issues, comments and wiki saves, ${String(HISTORY * WORKS)} pull requests and ${String(HISTORY * WORKS * BRANCHES)} branches:\n${grew.map(formatFinding).join("\n")}`,
    );
  });
});

/** rows-plans.json: each statement whose plan sorts, groups or scans without an index, with why it stays. */
function readPlans(): Readonly<Record<string, string>> {
  const v: unknown = JSON.parse(readFileSync(PLANS, "utf8"));
  const plans: unknown =
    typeof v === "object" && v !== null ? Reflect.get(v, "plans") : undefined;
  return typeof plans === "object" && plans !== null
    ? (plans as Record<string, string>)
    : {};
}

function readRecorded(): Recorded {
  try {
    const v: unknown = JSON.parse(readFileSync(TABLE, "utf8"));
    const grows: unknown =
      typeof v === "object" && v !== null ? Reflect.get(v, "grows") : undefined;
    return {
      grows:
        typeof grows === "object" && grows !== null
          ? (grows as Recorded["grows"])
          : {},
    };
  } catch {
    return { grows: {} };
  }
}
