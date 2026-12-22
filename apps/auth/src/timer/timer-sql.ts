// The timer aspect's DO SQL (migrations/timer), at an agent's own object: at most Timer.MAX_TIMERS rows.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/timer/0001-tables.sql";
import type * as Timer from "./timer.ts";

/** The timer aspect's migrations, spread into the Domain's list. Append only. */
const timerMigrations: readonly Migration[] = [
  { aspect: "timer", version: 1, name: "tables", sql: migration0001 },
];

type TimerRow = {
  id: string;
  words: string;
  cron: string;
  every: string;
  repeats: number;
  setAt: number;
  dueAt: number;
  process: string;
  held: number;
  said: number;
  waits: number;
};

/** All of them, the soonest due first. */
function selectAll(sql: SqlStorage): readonly Timer.Val[] {
  return sql
    .exec<TimerRow>(
      "SELECT id, words, cron, every, repeats, setAt, dueAt, process, held, said, waits FROM Timer",
    )
    .toArray()
    .map((row) => ({
      ...row,
      repeats: row.repeats === 1,
      held: row.held === 1,
      said: row.said === 1,
      waits: row.waits === 1,
    }))
    .toSorted((a, b) => a.dueAt - b.dueAt);
}

/** Keep one, in place of what was kept under its id. */
function put(sql: SqlStorage, timer: Timer.Val): void {
  sql.exec(
    "INSERT OR REPLACE INTO Timer (id, words, cron, every, repeats, setAt, dueAt, process, held, said, waits) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    timer.id,
    timer.words,
    timer.cron,
    timer.every,
    timer.repeats ? 1 : 0,
    timer.setAt,
    timer.dueAt,
    timer.process,
    timer.held ? 1 : 0,
    timer.said ? 1 : 0,
    timer.waits ? 1 : 0,
  );
}

function remove(sql: SqlStorage, id: string): void {
  sql.exec("DELETE FROM Timer WHERE id = ?", id);
}

/** The process that held them is gone. */
function letGo(sql: SqlStorage): void {
  sql.exec("UPDATE Timer SET held = 0 WHERE held = 1");
}

/** A turn was answered: what githost said has been read. */
function setRead(sql: SqlStorage): void {
  sql.exec("UPDATE Timer SET waits = 0 WHERE waits = 1");
}

export {
  letGo,
  setRead,
  timerMigrations as migrations,
  put,
  remove,
  selectAll,
};
