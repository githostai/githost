// `node scripts/seed-machines.ts <state dir> <seed.json>`: gives the made-up team's agents that githost runs
// (`machines` in seed.json, which SEED_ACCESS=1 makes) their machines. The demo runs every agent on the team's own
// computer, since a container of githost's needs Docker, so no route of githost's can say one is up. scripts/demo-team.ts
// runs this with serve stopped, after seed-team-clock.ts. Each machine is written where githost keeps it: at the agent's
// account, as last told, and on its row in its organization's listing. Its session's end turns its machine off on that
// row, by a trigger, where a real one stays on some minutes more; until then a stopped agent's machine is still on. scripts/demo-team.ts
// ends a session it's asked to stop a minute or two later.
import { DatabaseSync } from "node:sqlite";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const [stateDir, seedFile] = process.argv.slice(2);
if (stateDir === undefined || seedFile === undefined)
  throw new Error(
    "usage: node scripts/seed-machines.ts <state dir> <seed.json>",
  );
const { machines = [] } = JSON.parse(readFileSync(seedFile, "utf8")) as {
  machines?: { agent: number; repo: number | null; state: string }[];
};
const SIZE = "standard-1";
const IDLE_MINUTES = 30;
const since = Date.now() - 20 * 60_000;

/** Whether `db` keeps `table`. */
const has = (db: DatabaseSync, table: string): boolean =>
  db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(table) !==
  undefined;

function atAccount(db: DatabaseSync): void {
  const put = db.prepare(
    "UPDATE SessionState SET machineSize = ?, machineState = ?, machineSince = ?, machineIdleMinutes = ?, " +
      "machineRepoId = ?, machineTold = ? WHERE accountId = ?",
  );
  for (const { agent, repo, state } of machines) {
    const told = {
      size: SIZE,
      loginOf: null,
      repoId: repo,
      state,
      since,
      idleMinutes: IDLE_MINUTES,
    };
    put.run(
      SIZE,
      state,
      since,
      IDLE_MINUTES,
      repo,
      JSON.stringify(told),
      agent,
    );
  }
}

/** How many of them are listed here. */
function onRows(db: DatabaseSync): number {
  const put = db.prepare(
    "UPDATE agent_listing SET machine_size = ?, machine_state = ?, machine_since = ?, machine_idle_minutes = ?, " +
      "machine_repo_id = ? WHERE account_id = ?",
  );
  const n = machines
    .map(({ agent, repo, state }) =>
      Number(put.run(SIZE, state, since, IDLE_MINUTES, repo, agent).changes),
    )
    .reduce((a, b) => a + b, 0);
  if (n > 0)
    db.exec(
      "CREATE TRIGGER seed_machine_off AFTER UPDATE OF run_state, stopped_at ON agent_listing " +
        "WHEN NEW.machine_size IS NOT NULL AND NEW.machine_state <> 'Shutdown' AND " +
        "(NEW.stopped_at IS NOT NULL OR NEW.run_state IN ('stopping', 'none', 'asleep')) " +
        "BEGIN UPDATE agent_listing SET machine_state = " +
        "iif(NEW.run_state IN ('none', 'asleep'), 'Shutdown', 'ShuttingDown') WHERE account_id = NEW.account_id; END",
    );
  return n;
}

let listed = 0;
const root = join(stateDir, "workers", "do");
if (machines.length > 0 && existsSync(root))
  for (const f of readdirSync(root, { recursive: true, encoding: "utf8" })) {
    if (!f.endsWith(".sqlite")) continue;
    const db = new DatabaseSync(join(root, f));
    db.exec("BEGIN");
    if (has(db, "SessionState")) atAccount(db);
    if (has(db, "agent_listing")) listed += onRows(db);
    db.exec("COMMIT");
    db.close();
  }
if (listed !== machines.length)
  throw new Error(
    `seed-machines: ${String(listed)} of ${String(machines.length)} agents are listed`,
  );
console.log(`seed-machines: ${String(listed)} agents have a machine`);
