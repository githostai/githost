// Rows read and written per use, held (tests/system/rows.ts). The rows world (rows-world.ts: a
// counting serve, two acceptance agents on a repository, a runner and two agents a person made in
// running sessions) does a round of what a program's agents and their runners do all day: every
// action rows-world.ts lists, once each. The round runs on a fresh repository, then again after the
// repository's history, issues, branches, pull requests and wiki have grown, and each use is held two ways:
//
// - **Within its ceiling** (the wiki's What-githost-may-cost, rule 1). A route declares its
//   rows (`rows`, beside `subrequests`), a queued message type its policy's `rows` per message,
//   and a Domain class its own (OBJECT_ROWS in its Worker's routes.ts): what each request pays
//   before its route's share, and an alarm's rows outside its messages. On the fresh repository,
//   its first uses included (a Container's start, a session's), a use over its ceiling, or
//   reached with none declared, fails; rows-over.json lists those over theirs today, with a figure
//   each is still held to, a list that only shrinks. A change that adds rows raises a ceiling in the same diff,
//   where a reviewer reads it. ROWS_CEILINGS=1 prints what each use reached would declare, from
//   the run. What the round doesn't reach isn't held, and most routes declare nothing yet: the
//   suite prints how many do.
// - **Whole, where an action declares `rows`** (rows-world.ts's Action; the wiki's What-githost-may-cost, rule 1, "a use
//   that reaches several objects is also held as a whole"). Each object's ceiling allows for all
//   its callers, so their sum is looser than the action. Each such action runs alone on the grown
//   repository, once to warm and then WHOLE_RUNS times with the serve quiet (no alarm for rows.ts's QUIET_MS)
//   before and after. Each run counts what the action caused, on every object: its requests' traces,
//   and the queued messages they asked for, followed through the alarms that ran them (causedUses);
//   background that lands in its window is printed, not counted. Its costliest run is held to its
//   `rows`, and every use any run reached to its own ceiling. Where it costs more than the design's figure today, `rows` is today's cost and a
//   margin, and its `design` is listed every run.
// - **Read through an index** (the wiki's What-githost-may-cost, rule 4). The meter reads each statement's plan the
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
import { setTimeout } from "node:timers/promises";
import {
  type ActionCost,
  actionsAboveDesign,
  actionsOver,
  wokeIn,
  actionsDrained,
  DRAIN_MS,
  declaredRoutes,
  findGrowth,
  formatFinding,
  formatSkipped,
  growthUntested,
  holdCeilings,
  leastWoken,
  causedUses,
  mostOf,
  notCaused,
  ownCost,
  planKeys,
  planProblems,
  readRows,
  readWindow,
  type Share,
  type Summary,
  statementName,
  suggestCeilings,
  summarize,
  table,
  traceNow,
  type Use,
  useKey,
  wholeShares,
  formatLeft,
  leftQueued,
  waitingBefore,
} from "./rows.ts";
import { IDLE_MS, startWorld, type World } from "./rows-world.ts";
import { alarmsQuiet } from "./subrequests.ts";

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
/** Private wikis whose pages the round's search doesn't match, each step of history: 48 by the grown round. */
const WIKIS = 2;
/** How long the receiver's long-poll waits for nothing, in the round (the plugin's waits 25 s). */
const LONG_POLL_S = 2;
/** The idle listens held to 0 written (docs/contributing/events.md), each a long-poll of LONG_POLL_S. */
const LISTENS = 3;

/**
 * How often an action held whole is measured. Each run counts what the action caused (causedUses: its
 * requests' traces, and the queued messages they asked for, followed through the alarms that ran
 * them), so background that lands in a window isn't the action's; every run that woke no more objects than another
 * did is held, at its most (leastWoken).
 */
const WHOLE_RUNS = 3;

/** What rows.json holds: the growth main already has, with its reasons. */
interface Recorded {
  readonly grows: Readonly<Record<string, string>>;
  /**
   * What each action may leave queued past its window, by message type, with why that's chosen: any
   * other type it leaves is printed as a question, and a listed one it no longer leaves as a line to
   * delete.
   */
  readonly left: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

let world: World | undefined;

before(async () => {
  world = await startWorld();
});

after(async () => {
  await world?.stop();
});

/** What refused has said, so that each is said once. */
const saidRefused = new Set<string>();

/**
 * Say each refusal as it's found, each on a line of its own that the gate passes on at once (scripts/gate.ts,
 * REFUSED): the reporter names a failure only when the whole suite has ended, over twenty minutes later.
 */
function refused(found: readonly string[]): void {
  for (const f of found) {
    const line = f.replace(/\s*\n\s*/g, "; ");
    if (saidRefused.has(line)) continue;
    saidRefused.add(line);
    console.log(`refused: ${line}`);
  }
}

/** A round: each action once. */
async function round(w: World): Promise<void> {
  for (const { act } of w.actions(LONG_POLL_S)) {
    await w.renewTokens();
    await act();
  }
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
      await w.growWikis(WIKIS, "Nothing the round searches for.");
    }
    await alarmsQuiet(w.base);
    grownUses = (await measure(w, 3)).held;
    grown = summarize(ownCost(grownUses));
    console.log(
      `fresh repository:\n${table(fresh)}\n\nafter ${String(HISTORY)} pushes, issues, comments and wiki saves, ${String(HISTORY * WORKS)} pull requests, ${String(HISTORY * WORKS * BRANCHES)} branches, ${String(HISTORY * PROJECT_ITEMS)} Project items and ${String(HISTORY * WIKIS)} other wikis:\n${table(grown)}`,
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
    const all = await readWindow(w.base, since);
    const inbox = all.find((u) => useKey(u) === "InboxDomain GET /channel");
    ok(inbox !== undefined, "no listen reached the Inbox's channel");
    // What the listens reached: the listener's own Inbox, whatever ran in it (its alarms included),
    // and every call they made elsewhere. Other objects' alarms run beside them on their own queues,
    // with the calls and queue batches those cause (causedUses), and a repository's pack upkeep is the
    // round's pushes finishing: a listen reaches no repository.
    const caused = new Set(causedUses(all));
    const uses = all.filter(
      (u) =>
        u.object === inbox.object ||
        (caused.has(u) &&
          u.class !== "InboxDomain" &&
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
    refused(over);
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
    refused(added);
    console.log(
      `statements whose plans sort, group or scan without an index: ${String(found.length)} (rows-plans.json lists ${String(Object.keys(listed).length)})`,
    );
    if (unseen.length > 0)
      console.log(
        `listed in rows-plans.json and not run this round (delete once the statement is gone or indexed):\n${unseen.join("\n")}`,
      );
    ok(
      added.length === 0,
      `statements whose plans sort, group or scan a table without an index (the wiki's What-githost-may-cost, rule 4: an ORDER BY comes from an index or is done in memory; read through an index). Give it an index, sort in TypeScript, or, for a table with a fixed handful of rows, list it in rows-plans.json with why:\n${added.join("\n")}\n\nAs rows-plans.json lines:\n${JSON.stringify(Object.fromEntries(added.map((k) => [k, ""])), null, 2)}`,
    );
  });

  // Twenty-two of the suite's twenty-seven minutes, so a check of a change leaves it to main's run (gate.ts's rows-quick).
  const whole = { skip: process.env.ROWS_QUICK === "1" };
  void it("no action costs more, whole, than it may", whole, async () => {
    const w = world;
    ok(w !== undefined && fresh.length > 0, "nothing was measured");
    const costs: ActionCost[] = [];
    // A use rows.json lists as growing isn't held to its own ceiling here (below).
    const { grows: known, left: chosen } = readRecorded();
    const notEvery: string[] = [];
    // Every use these runs reached, the ones left out of an action's total included.
    const actionUses: Use[] = [];
    // What each action left queued past its window, run by run (formatLeft).
    const leftBy = new Map<string, Record<string, number>[]>();
    // What was still due within a minute when actionsDrained gave up waiting for it.
    const stillDue: string[] = [];
    for (const { name, act, rows, design, apart, idle } of w.actions(
      LONG_POLL_S,
    )) {
      if (rows === undefined) continue;
      await w.renewTokens();
      // Warm first, as rows-actions.ts does: the design's figure is a use's, not a machine's start.
      await act();
      const runs: Share[][] = [];
      const woke: string[][] = [];
      const lefts: Record<string, number>[] = [];
      const background: Share[] = [];
      const reached: Use[] = [];
      // Drained once here and then after each run, which is also the next run's before: draining on both
      // sides of a run doubled the gap between runs past the code's 10 s caches, and a push read 542 to
      // 575 rows where it reads about 300 warm.
      stillDue.push(
        ...(await actionsDrained(w.base)).map((d) => `${name}, before: ${d}`),
      );
      for (let i = 0; i < WHOLE_RUNS; i++) {
        if (idle === true) await setTimeout(IDLE_MS);
        const since = await traceNow(w.base);
        const before = await waitingBefore(w.base, since);
        await act();
        stillDue.push(
          ...(await actionsDrained(w.base)).map((d) => `${name}, after: ${d}`),
        );
        const uses = await readWindow(w.base, since);
        reached.push(...uses);
        const caused = causedUses(uses);
        runs.push(wholeShares(caused, apart));
        // After a pause of its own, a wake is what the action costs, not news.
        woke.push(idle === true ? [] : wokeIn(caused));
        background.push(...wholeShares(notCaused(uses, caused), apart));
        lefts.push(leftQueued(before, caused));
      }
      leftBy.set(name, lefts);
      const cost: ActionCost = {
        name,
        ...mostOf(leastWoken(runs, woke)),
        rows,
        design,
        woke,
      };
      costs.push(cost);
      actionUses.push(...reached);
      refused([
        ...actionsOver([cost]),
        ...holdCeilings(reached, (key) => Object.hasOwn(known, key)),
      ]);
      if (background.length > 0)
        notEvery.push(
          `${name}: ${background.map((s) => `${s.key} ${String(s.read)} R ${String(s.written)} W`).join("; ")}`,
        );
    }
    console.log(
      `actions held whole (${String(costs.length)}):\n${costs.map((c) => `${c.name}: ${String(c.read)} R ${String(c.written)} W, may ${String(c.rows.read)} R ${String(c.rows.written)} W`).join("\n")}`,
    );
    console.log(
      `due within a minute after ${String(DRAIN_MS / 1000)} s of waiting, so measured anyway:\n${stillDue.length === 0 ? "none" : stillDue.join("\n")}`,
    );
    console.log(
      `in an action's window but not caused by it (background), so not counted:\n${notEvery.length === 0 ? "none" : notEvery.join("\n")}`,
    );
    // What an action leaves for later is chosen, or a question; never a failure here.
    const leftLines: string[] = [];
    const questions: string[] = [];
    for (const [name, lefts] of leftBy) {
      const same = lefts.every(
        (l) => formatLeft(l) === formatLeft(lefts[0] ?? {}),
      );
      const said = same
        ? formatLeft(lefts[0] ?? {})
        : lefts.map(formatLeft).join(" | ");
      leftLines.push(`${name}: ${said}${same ? "" : " (run by run)"}`);
      // By type alone: the meter adds why one waits (" (overdue)", " (retrying)", …) for the line above.
      const types = new Set(
        lefts
          .flatMap((l) => Object.keys(l))
          .map((t) => t.replace(/ \(.*\)$/, "")),
      );
      const listed = chosen[name] ?? {};
      for (const t of [...types].sort())
        if (!Object.hasOwn(listed, t))
          questions.push(
            `${name}: leaves ${t}, which rows.json's \`left\` doesn't list: put off on purpose (list it with why), or work the action should finish?`,
          );
      for (const t of Object.keys(listed).sort())
        if (!types.has(t))
          questions.push(
            `${name}: no longer leaves ${t}: delete its line in rows.json's \`left\``,
          );
    }
    console.log(
      `left queued past each action's window (rows.json \`left\`):\n${leftLines.join("\n")}`,
    );
    console.log(
      `left queued, not as rows.json says (a question, not a failure):\n${questions.length === 0 ? "none" : questions.join("\n")}`,
    );
    const above = actionsAboveDesign(costs);
    console.log(
      `actions over the design's figure, held to today's cost (each action's design figure):\n${above.length === 0 ? "none" : above.join("\n")}`,
    );
    const over = actionsOver(costs);
    // What an action's total leaves out (work some runs do, a first of the day, a shared pass) is
    // still held, each time it runs, to its own route's or message's ceiling. But a use rows.json
    // lists as growing isn't: these actions run beside many open branches and pull requests, which is
    // where it grows, and the growth test already holds it, to its reason there.
    const growing = new Set<string>();
    const usesOver = holdCeilings(actionUses, (key) => {
      const grows = Object.hasOwn(known, key);
      if (grows) growing.add(key);
      return grows;
    });
    console.log(
      `known growth, not held to its own ceiling in these actions (rows.json):\n${growing.size === 0 ? "none" : [...growing].sort().join("\n")}`,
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
            left: recorded.left,
          },
          null,
          2,
        ) + "\n",
      );
      return;
    }
    refused(grew.map(formatFinding));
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
    const get = (k: string): unknown =>
      typeof v === "object" && v !== null ? Reflect.get(v, k) : undefined;
    const grows = get("grows");
    const left = get("left");
    return {
      grows:
        typeof grows === "object" && grows !== null
          ? (grows as Recorded["grows"])
          : {},
      left:
        typeof left === "object" && left !== null
          ? (left as Recorded["left"])
          : {},
    };
  } catch {
    return { grows: {}, left: {} };
  }
}
