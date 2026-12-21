// The places aspect's ops over real DO SQL (as usage.test.ts): how many jobs and sessions one payer
// runs at once, and who gets the next free place.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  DurableObjectStub,
  SqlStorage,
} from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import { applyAspectMigrations } from "@githost/lib/migrate";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import * as PlacesOps from "../src/tenant/places/places-ops.ts";
import * as PlacesSql from "../src/tenant/places/places-sql.ts";
import type * as Places from "../src/tenant/places/places.ts";

const T0 = Date.UTC(2026, 11, 15, 12);
const MIN = 60_000;

let next = 0;

async function withPlaces(fn: (sql: SqlStorage) => void): Promise<void> {
  next += 1;
  const stub = env.RepoDomain.getByName(
    "places-" + String(next),
  ) as DurableObjectStub<RepoDomain>;
  await runInDurableObject(
    stub,
    (_instance: RepoDomain, state: DurableObjectState) => {
      applyAspectMigrations(state.storage, PlacesSql.migrations);
      fn(state.storage.sql);
    },
  );
}

/** `n` names: `a1` to `a<n>`. */
const names = (prefix: string, n: number): string[] =>
  Array.from({ length: n }, (_, i) => prefix + String(i + 1));

/** Repository `holder` asks at `at`: what it's granted, and who's told. */
const ask = (
  sql: SqlStorage,
  holder: string,
  holds: readonly string[],
  wants: readonly string[],
  at: number,
  kind: Places.Kind = "job",
) => {
  const r = PlacesOps.ask(sql, { kind, holder, holds, wants }, at);
  return { granted: r.answer.granted, taken: r.answer.taken, tell: r.tell };
};

describe("places", () => {
  it("gives the first 20, keeps the rest waiting, and counts sessions apart", async () => {
    await withPlaces((sql) => {
      const first = ask(sql, "1", [], names("j", 25), T0);
      expect(first.granted).toEqual(names("j", 20));
      expect(first.taken).toBe(PlacesOps.DEFAULT_PLACES);
      expect(ask(sql, "2", [], ["x"], T0 + 1).granted).toEqual([]);
      expect(ask(sql, "s", [], ["s"], T0 + 2, "session").granted).toEqual([
        "s",
      ]);
      expect(PlacesOps.state(sql, T0 + 3)).toEqual({
        job: { places: 20, taken: 20, waiting: 6 },
        session: { places: 20, taken: 1, waiting: 0 },
      });
    });
  });

  it("answers the same ask the same, so an answer that was lost costs nothing", async () => {
    await withPlaces((sql) => {
      const wants = names("j", 25);
      const given = ask(sql, "1", [], wants, T0).granted;
      expect(ask(sql, "1", [], wants, T0 + MIN)).toEqual({
        granted: given,
        taken: 20,
        tell: [],
      });
    });
  });

  it("takes back what its holder no longer names, and what nobody renewed", async () => {
    await withPlaces((sql) => {
      ask(sql, "1", [], names("j", 20), T0);
      // Half of them are over.
      expect(ask(sql, "1", names("j", 10), [], T0 + MIN).taken).toBe(10);
      // Renewed at a minute, so still held when the first lease would have run out.
      const other = ask(sql, "2", [], names("k", 20), T0 + PlacesOps.LEASE_MS);
      expect(other.granted).toHaveLength(10);
      // Never heard from again: its ten go, and the second's are its own to renew.
      const later = T0 + MIN + PlacesOps.LEASE_MS;
      expect(
        ask(sql, "2", names("k", 10), names("k", 20).slice(10), later).granted,
      ).toHaveLength(10);
    });
  });

  it("takes turns, oldest first, so one big matrix doesn't keep the others out", async () => {
    await withPlaces((sql) => {
      const all = names("j", 60);
      ask(sql, "1", [], all, T0);
      expect(ask(sql, "2", [], ["x"], T0 + 1)).toMatchObject({ granted: [] });
      expect(ask(sql, "3", [], ["y"], T0 + 2)).toMatchObject({ granted: [] });
      // One of its jobs ends. It waited longest, so the place is its own; then it's last in line.
      expect(ask(sql, "1", all.slice(1, 20), all.slice(20), T0 + 3)).toEqual({
        granted: ["j21"],
        taken: 20,
        tell: [],
      });
      // Another ends: that place is for the next in line, who is told.
      expect(ask(sql, "1", all.slice(2, 21), all.slice(21), T0 + 4)).toEqual({
        granted: [],
        taken: 19,
        tell: ["2", "3"],
      });
      // The third asks first, and still isn't given the second's place.
      expect(ask(sql, "3", [], ["y"], T0 + 5).granted).toEqual([]);
      expect(ask(sql, "2", [], ["x"], T0 + 6).granted).toEqual(["x"]);
    });
  });

  it("passes over one that was told and doesn't ask", async () => {
    await withPlaces((sql) => {
      const all = names("j", 40);
      ask(sql, "1", [], all, T0);
      ask(sql, "1", all.slice(0, 20), all.slice(20), T0 + 1);
      ask(sql, "2", [], ["x"], T0 + 2);
      ask(sql, "3", [], ["y"], T0 + 3);
      // Everything of the first's ends, and it wants nothing more.
      expect(ask(sql, "1", all.slice(1, 20), [], T0 + 4).tell).toEqual([
        "2",
        "3",
      ]);
      expect(ask(sql, "3", [], ["y"], T0 + 5).granted).toEqual([]);
      const later = T0 + 4 + PlacesOps.ANSWER_MS + 1;
      expect(ask(sql, "3", [], ["y"], later).granted).toEqual(["y"]);
    });
  });

  it("reaches everyone in a long line a few at a time", async () => {
    await withPlaces((sql) => {
      const full = names("j", 20);
      ask(sql, "1", [], full, T0);
      const waiting = names("", 9).map((n) => "10" + n);
      waiting.forEach((h, i) => ask(sql, h, [], ["x"], T0 + 1 + i));
      let told = [...ask(sql, "1", [], [], T0 + 100).tell];
      expect(told).toHaveLength(PlacesOps.TELL);
      const served: string[] = [];
      for (let at = T0 + 101; told.length > 0; at++) {
        const holder = told.shift() ?? "";
        const r = ask(sql, holder, [], ["x"], at);
        expect(r.granted).toEqual(["x"]);
        served.push(holder);
        told = [...told, ...r.tell];
      }
      expect(served).toEqual(waiting);
    });
  });

  it("keeps the operator's number: a higher one tells who waits, a lower one stops nothing", async () => {
    await withPlaces((sql) => {
      const all = names("j", 30);
      ask(sql, "1", [], all, T0);
      expect(PlacesOps.set(sql, { kind: "job", places: 25 }, T0 + 1)).toEqual([
        "1",
      ]);
      expect(
        ask(sql, "1", all.slice(0, 20), all.slice(20), T0 + 2).granted,
      ).toEqual(all.slice(20, 25));
      expect(PlacesOps.set(sql, { kind: "job", places: 5 }, T0 + 3)).toEqual(
        [],
      );
      expect(ask(sql, "1", all.slice(0, 25), all.slice(25), T0 + 4)).toEqual({
        granted: [],
        taken: 25,
        tell: [],
      });
      PlacesOps.set(sql, { kind: "job", places: null }, T0 + 5);
      expect(PlacesOps.state(sql, T0 + 5).job.places).toBe(20);
    });
  });

  it("holds a hundred sessions of one account, each asking for itself", async () => {
    await withPlaces((sql) => {
      PlacesOps.set(sql, { kind: "session", places: 100 }, T0);
      const ids = names("s", 120);
      const round = (at: number) =>
        ids.filter(
          (id, i) =>
            ask(sql, id, [], [id], at + i, "session").granted.length === 1,
        );
      expect(round(T0)).toEqual(ids.slice(0, 100));
      // A minute on, the same hundred, and the rest still wait.
      expect(round(T0 + MIN)).toEqual(ids.slice(0, 100));
      // Ten stop: the ten that waited longest have their places at their next ask.
      for (const id of ids.slice(0, 10))
        ask(sql, id, [], [], T0 + 2 * MIN, "session");
      expect(
        ids
          .slice(100)
          .filter(
            (id, i) =>
              ask(sql, id, [], [id], T0 + 2 * MIN + i + 1, "session").granted
                .length === 1,
          ),
      ).toEqual(ids.slice(100, 110));
      // How many are held is a row, however many run.
      const counted = sql.exec(
        "SELECT taken FROM place_counts WHERE kind = 'session'",
      );
      expect(counted.one().taken).toBe(100);
      expect(counted.rowsRead).toBe(1);
      expectCounts(sql);
    });
  });

  it("keeps its counts true however places are taken, given back, run out and waited for", async () => {
    await withPlaces((sql) => {
      ask(sql, "1", [], names("j", 25), T0);
      ask(sql, "2", [], names("k", 7), T0 + 1);
      expectCounts(sql);
      ask(sql, "1", names("j", 12), [], T0 + MIN);
      expectCounts(sql);
      // More run out than one ask takes out: the rest go as asks and the queue's lapse come.
      for (let i = 0; i < 3; i++)
        PlacesOps.lapse(sql, "job", T0 + MIN + PlacesOps.LEASE_MS + i);
      expectCounts(sql);
      ask(sql, "3", [], names("m", 4), T0 + 2 * MIN + PlacesOps.QUIET_MS * 2);
      expectCounts(sql);
      expect(
        PlacesOps.state(sql, T0 + 2 * MIN + PlacesOps.QUIET_MS * 2).job,
      ).toEqual({ places: 20, taken: 4, waiting: 0 });
    });
  });

  it("counts the places and waits a Tenant from before the counts already has", async () => {
    next += 1;
    const stub = env.RepoDomain.getByName(
      "places-" + String(next),
    ) as DurableObjectStub<RepoDomain>;
    await runInDurableObject(
      stub,
      (_instance: RepoDomain, state: DurableObjectState) => {
        applyAspectMigrations(
          state.storage,
          PlacesSql.migrations.filter((m) => m.version < 2),
        );
        const { sql } = state.storage;
        for (const [kind, holder, name] of [
          ["job", "1", "a"],
          ["job", "1", "b"],
          ["job", "2", "c"],
          ["session", "s1", "s1"],
        ])
          sql.exec(
            "INSERT INTO places (kind, holder, name, until) VALUES (?, ?, ?, ?)",
            kind,
            holder,
            name,
            T0 + MIN,
          );
        for (const [kind, holder, wanted] of [
          ["job", "3", 5],
          ["job", "4", 2],
          ["session", "s2", 1],
        ] as const)
          sql.exec(
            "INSERT INTO place_waits (kind, holder, wanted, since, asked_at, told_at) VALUES (?, ?, ?, ?, ?, NULL)",
            kind,
            holder,
            wanted,
            T0,
            T0,
          );
        applyAspectMigrations(state.storage, PlacesSql.migrations);
        expect(
          sql
            .exec("SELECT kind, taken, wanted FROM place_counts ORDER BY kind")
            .toArray(),
        ).toEqual([
          { kind: "job", taken: 3, wanted: 7 },
          { kind: "session", taken: 1, wanted: 1 },
        ]);
        expectCounts(sql);
      },
    );
  });

  it("lets one further back in line than it reads wait its turn", async () => {
    await withPlaces((sql) => {
      ask(sql, "1", [], names("j", 20), T0);
      const line = names("w", PlacesOps.AHEAD + 1);
      line.forEach((h, i) => ask(sql, h, [], ["x"], T0 + 1 + i));
      PlacesOps.set(sql, { kind: "job", places: 1000 }, T0 + 500);
      // Places are free, but more wait ahead than it reads: it waits, and those ahead go first.
      expect(ask(sql, "late", [], ["x"], T0 + 600).granted).toEqual([]);
      expect(ask(sql, "w1", [], ["x"], T0 + 601).granted).toEqual(["x"]);
      expect(ask(sql, "w2", [], ["x"], T0 + 602).granted).toEqual(["x"]);
      // With fewer ahead than it reads, it's served from what's free.
      expect(ask(sql, "late", [], ["x"], T0 + 603).granted).toEqual(["x"]);
      expectCounts(sql);
    });
  });

  it("holds one further back only until those ahead, told of a place, don't come for it", async () => {
    await withPlaces((sql) => {
      PlacesOps.set(sql, { kind: "job", places: 0 }, T0);
      const line = names("w", PlacesOps.AHEAD + 1);
      line.forEach((h, i) => ask(sql, h, [], ["x"], T0 + 1 + i));
      // Places come free: those ahead are told a few at a time, and none of them comes.
      const told: string[] = [];
      for (let i = 0; told.length < line.length && i < 200; i++)
        told.push(
          ...PlacesOps.set(sql, { kind: "job", places: 1000 }, T0 + 500 + i),
        );
      expect(ask(sql, "late", [], ["x"], T0 + 1000).granted).toEqual([]);
      // ANSWER_MS later they've let their turn pass, and leave the line.
      const later = T0 + 1000 + PlacesOps.ANSWER_MS;
      for (let i = 0; i < 10; i++) PlacesOps.state(sql, later + i);
      expect(ask(sql, "late", [], ["x"], later + 20).granted).toEqual(["x"]);
      // One that comes back afterwards starts at the back, and is served from what's free.
      expect(ask(sql, "w1", [], ["x"], later + 21).granted).toEqual(["x"]);
      expectCounts(sql);
    });
  });
});

/** The counts are what the rows add up to. */
function expectCounts(sql: SqlStorage): void {
  expect(
    sql
      .exec("SELECT kind, taken, wanted FROM place_counts ORDER BY kind")
      .toArray(),
  ).toEqual(
    sql
      .exec(
        "SELECT k.kind, (SELECT COUNT(*) FROM places WHERE kind = k.kind) AS taken, " +
          "(SELECT COALESCE(SUM(wanted), 0) FROM place_waits WHERE kind = k.kind) AS wanted " +
          "FROM (SELECT 'job' AS kind UNION ALL SELECT 'session') AS k ORDER BY kind",
      )
      .toArray(),
  );
}
