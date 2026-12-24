// `node scripts/seed-spend-days.ts <state dir> <days>`: spread what the made-up team spent over its last <days> days.
// Everything a seed's agents spend, they spend now, so the page that says where the money went
// (/agents/spend) and Home's bars show one day. scripts/demo-team.ts runs this after seed-team-clock.ts, with
// serve stopped, where SEED_SPEND_DAYS says how many days. The amounts, and what they were for, are what
// githost's routes counted; only their days move, back to when each agent's own page says it stopped or came to rest. It also makes up what githost's machines cost this month. It isn't the usual demo: the rest of the story is a day long.
import { DatabaseSync } from "node:sqlite";
import { readdirSync } from "node:fs";
import { join } from "node:path";

const [stateDir, count] = process.argv.slice(2);
const days = Number(count);
if (stateDir === undefined || !Number.isInteger(days) || days < 1 || days > 30)
  throw new Error(
    "usage: node scripts/seed-spend-days.ts <state dir> <1 to 30>",
  );

const QUARTERS = 96;
/** The days a listing row keeps (listing/spend-sql.ts). */
const WINDOW = 9;
type Quarters = Record<string, number>;

/** How much of an agent's spend falls `back` days ago: its own mix of busy and quiet days, some just begun. */
function weight(agent: number, back: number): number {
  const worked = agent % 3 === 0 ? 4 : agent % 3 === 1 ? 12 : days;
  if (back >= worked) return 0;
  return ((agent * 7 + back * 13) % 5) + (back % 7 === 3 ? 0 : 1);
}

const QUARTER_MS = 900_000;
/** When each agent that isn't at work last was, as its own row says; those at work are left out. */
const ended = new Map<number, number>();
/** The agents in a turn, as their accounts say. An agent's row hears most of a minute later that it's between turns. */
const inTurn = new Set<number>();
/** Since when each of the others with a session open has been between turns; null where it never said. */
const idle = new Map<number, number | null>();
/** How long ago an agent stopped spending, in quarter hours. */
const stopped = (agent: number): number =>
  Math.max(
    0,
    Math.ceil((Date.now() - (ended.get(agent) ?? Date.now())) / QUARTER_MS),
  );
/** Those at work go on spending in the story, though nothing runs them: for as long as somebody may look at it. */
const LOOKED_AT_MS = 6 * 3_600_000;

/** `quarters` spread over the days, to the micro-dollar. */
function spread(agent: number, quarters: Quarters): Quarters {
  const all = Array.from({ length: days }, (_, back) => weight(agent, back));
  const whole = all.reduce((a, b) => a + b, 0);
  const out: Quarters = {};
  for (const [q, usd] of Object.entries(quarters)) {
    let left = usd;
    for (let back = days - 1; back >= 0; back--) {
      const part =
        back === 0
          ? left
          : Math.min(left, Math.floor((usd * (all[back] ?? 0)) / whole));
      left -= part;
      const at = String(Number(q) - stopped(agent) - back * QUARTERS);
      if (part > 0) out[at] = (out[at] ?? 0) + part;
    }
  }
  return out;
}

const plus = (a: Quarters, b: Quarters): Quarters => {
  const out = { ...a };
  for (const [q, usd] of Object.entries(b)) out[q] = (out[q] ?? 0) + usd;
  return out;
};

const sumOf = (q: Quarters, from = 0): number =>
  Object.entries(q).reduce(
    (n, [at, usd]) => n + (Number(at) >= from ? usd : 0),
    0,
  );

function spreadIn(db: DatabaseSync): number {
  const now = Math.floor(Date.now() / 900_000);
  const today = Math.floor(now / QUARTERS);
  const listed = db
    .prepare(
      "SELECT account_id AS id, spend_pending AS pending, spend_pending_on AS pendingOn FROM agent_listing",
    )
    .all() as {
    id: number;
    pending: number;
    pendingOn: string | null;
  }[];
  for (const { id, at } of db
    .prepare(
      "SELECT a.account_id AS id, coalesce(a.retired_at, l.revoked_at, l.run_resting, l.stopped_at, l.exhausted_at, l.run_since) AS at " +
        "FROM accounts a LEFT JOIN agent_listing l ON l.account_id = a.account_id WHERE a.chain IS NOT NULL " +
        "AND NOT coalesce(l.run_state = 'running' AND l.run_resting IS NULL AND l.stopped_at IS NULL " +
        "AND l.revoked_at IS NULL AND l.exhausted_at IS NULL, 0)",
    )
    .all() as { id: number; at: number | null }[])
    // One nobody dates never ran, as far as its row knows: a while ago.
    ended.set(
      id,
      Math.min(at ?? Number.POSITIVE_INFINITY, Date.now() - 60_000),
    );
  for (const [id, at] of idle)
    if (!ended.has(id))
      ended.set(id, Math.min(at ?? Date.now(), Date.now() - 60_000));
  /** The agents above each, one retired since included: its creator first, a person last, who has none. */
  const above = new Map(
    (
      db
        .prepare(
          "SELECT account_id AS id, chain FROM accounts WHERE chain IS NOT NULL",
        )
        .all() as { id: number; chain: string }[]
    ).map((a) => [a.id, JSON.parse(a.chain) as number[]]),
  );
  const own = new Map<number, Quarters>();
  const on = new Map<string, Quarters>();
  const key = (id: number, goal: string) => JSON.stringify([id, goal]);
  const add = (id: number, goal: string, quarters: Quarters) => {
    const moved = spread(id, quarters);
    own.set(id, plus(own.get(id) ?? {}, moved));
    for (const who of [id, 0])
      on.set(key(who, goal), plus(on.get(key(who, goal)) ?? {}, moved));
    own.set(0, plus(own.get(0) ?? {}, moved));
  };
  for (const r of db
    .prepare(
      "SELECT account_id AS id, goal, quarters FROM agent_spent_on WHERE account_id > 0",
    )
    .all() as { id: number; goal: string; quarters: string }[])
    add(r.id, r.goal, JSON.parse(r.quarters) as Quarters);
  // What the next step would have put on today.
  for (const r of listed)
    for (const o of JSON.parse(r.pendingOn ?? "[]") as {
      goal: string;
      microUsd: number;
    }[])
      add(r.id, o.goal, { [now]: o.microUsd });
  if (listed.length > 0)
    machinesIn(
      db,
      listed.map((r) => r.id),
    );
  if (own.size === 0) return 0;
  /** `under`: what counts for its last day too. */
  const kept = (q: Quarters, under: Quarters = {}) => {
    const last = Math.floor(
      Math.max(...Object.keys({ ...q, ...under }).map(Number)) / QUARTERS,
    );
    return [
      JSON.stringify(q),
      sumOf(q),
      sumOf(q, (last - 1) * QUARTERS),
      last,
    ] as const;
  };
  /** What those below each spent, all the way down. */
  const below = new Map<number, Quarters>();
  for (const [id, q] of own)
    for (const up of (above.get(id) ?? []).filter((a) => above.has(a)))
      below.set(up, plus(below.get(up) ?? {}, q));
  db.exec("DELETE FROM agent_spent; DELETE FROM agent_spent_on");
  const putOwn = db.prepare(
    "INSERT INTO agent_spent (account_id, quarters, kept, recent, last_day, below, last_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  for (const id of new Set([...own.keys(), ...below.keys()])) {
    const under = below.get(id) ?? {};
    putOwn.run(
      id,
      ...kept(own.get(id) ?? {}, under),
      JSON.stringify(under),
      id === 0 || !own.has(id)
        ? null
        : (ended.get(id) ??
            Date.now() + (inTurn.has(id) ? LOOKED_AT_MS : -60_000)),
    );
  }
  const putOn = db.prepare(
    "INSERT INTO agent_spent_on VALUES (?, ?, ?, ?, ?, ?)",
  );
  for (const [k, q] of on) {
    const [id, goal] = JSON.parse(k) as [number, string];
    putOn.run(id, goal, ...kept(q));
  }
  // Home's days: each row with everyone below it, and the team.
  const window = (q: Quarters) =>
    Array.from(
      { length: WINDOW * QUARTERS },
      (_, i) => q[String((today - WINDOW + 1) * QUARTERS + i)] ?? 0,
    );
  const putRow = db.prepare(
    "UPDATE agent_listing SET spend_through = ?, spend_quarters = ?, spend_total = ?, spend_pending = 0, " +
      "spend_pending_on = NULL WHERE account_id = ?",
  );
  for (const r of listed) {
    const w = window(plus(own.get(r.id) ?? {}, below.get(r.id) ?? {}));
    putRow.run(
      today,
      JSON.stringify(w),
      w.reduce((a, b) => a + b, 0),
      r.id,
    );
  }
  db.prepare(
    "UPDATE agent_spend_total SET through = ?, quarters = ?, since = ?",
  ).run(
    today,
    JSON.stringify(window(own.get(0) ?? {})),
    Date.now() - days * 86_400_000,
  );
  return own.size - 1;
}

/** What githost's machines cost this month: up to 90 cents for each of its first 20 agents. */
function machinesIn(db: DatabaseSync, agents: readonly number[]): void {
  const period = new Date().toISOString().slice(0, 7);
  const each = agents
    .slice(0, 20)
    .map((id) => ({ id, micros: ((id % 9) + 1) * 100_000 }));
  const put = db.prepare(
    "INSERT OR REPLACE INTO machine_spend (period, agent_id, micros) VALUES (?, ?, ?)",
  );
  for (const { id, micros } of each) put.run(period, id, micros);
  db.prepare(
    "INSERT INTO machine_months (period, micros) VALUES (?, ?) ON CONFLICT (period) DO UPDATE SET micros = excluded.micros",
  ).run(
    period,
    each.reduce((n, { micros }) => n + micros, 0),
  );
}

let agents = 0;
const root = join(stateDir, "workers", "do");
const files = readdirSync(root, { recursive: true, encoding: "utf8" }).filter(
  (f) => f.endsWith(".sqlite"),
);
for (const f of files) {
  const db = new DatabaseSync(join(root, f));
  if (
    db
      .prepare(
        "SELECT 1 FROM pragma_table_info('Session') WHERE name = 'activitySince'",
      )
      .get() !== undefined
  )
    for (const { id, at, working } of db
      .prepare(
        "SELECT accountId AS id, activitySince AS at, activity = 'working' AS working FROM Session WHERE endedAt IS NULL",
      )
      .all() as { id: number; at: number | null; working: number | null }[])
      if (working === 1) inTurn.add(id);
      else idle.set(id, at);
  db.close();
}
for (const f of files) {
  const db = new DatabaseSync(join(root, f));
  const has = db
    .prepare("SELECT 1 FROM sqlite_master WHERE name = 'agent_spent_on'")
    .get();
  if (has !== undefined) {
    db.exec("BEGIN");
    agents += spreadIn(db);
    db.exec("COMMIT");
  }
  db.close();
}
console.log(
  `seed-spend-days: what ${String(agents)} agents spent, over ${String(days)} days`,
);
