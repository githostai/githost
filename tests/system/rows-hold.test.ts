// How the rows gate holds uses (rows.ts findCeilings, findGrowth): each kind of finding, with the
// numbers a pull request's rows check lays out. No serve: uses as the trace would give them.
import { deepStrictEqual, ok } from "node:assert/strict";
import { describe, it } from "node:test";
import * as Engine from "../../apps/engine/src/routes.ts";
import {
  type ActionCost,
  type Part,
  actionsAboveDesign,
  actionsOver,
  type Use,
  findCeilings,
  findGrowth,
  formatFinding,
  formatSkipped,
  growthUntested,
  holdCeilings,
  planKeys,
  planProblems,
  suiteFindings,
  leastEach,
  wholeRows,
  wholeShares,
} from "./rows.ts";

/** receive-pack's declared ceiling: EngineDomain's request floor plus the route's own. */
const route = Engine.DOMAIN_ROUTES.find(
  (r) => r.path === "/receive-pack",
)?.rows;
const floor = Engine.OBJECT_ROWS.EngineDomain?.request;
ok(route !== undefined && floor !== undefined);
const CEILING = {
  read: floor.read + route.read,
  written: floor.written + route.written,
};

function use(over: Partial<Use> = {}): Use {
  return {
    class: "EngineDomain",
    kind: "fetch",
    object: "r1",
    method: "POST",
    path: "/receive-pack",
    read: 1,
    written: 1,
    statements: 2,
    parts: {},
    top: [],
    plans: [],
    first: false,
    migrated: false,
    items: 0,
    start: 0,
    ...over,
  };
}

void it("names the routes that declare rows and the grown round never reached", () => {
  const key = "EngineDomain POST /receive-pack";
  ok(growthUntested([]).includes(key));
  ok(!growthUntested([use()]).includes(key));
});

void describe("suiteFindings", () => {
  const KEY = "EngineDomain POST /receive-pack";
  const over = use({ read: CEILING.read + 10 });
  void it("holds each use to its ceiling", () => {
    deepStrictEqual(
      suiteFindings([over], {}).map((f) => f.key),
      [KEY],
    );
  });
  void it("leaves a route with no ceiling alone", () => {
    deepStrictEqual(suiteFindings([use({ class: "NoSuchDomain" })], {}), []);
  });
  void it("lets a listed use reach its listed figure, and no further", () => {
    const listed = {
      [KEY]: { read: CEILING.read + 10, written: CEILING.written },
    };
    deepStrictEqual(suiteFindings([over], listed), []);
    deepStrictEqual(
      suiteFindings([use({ read: CEILING.read + 11 })], listed).map(
        (f) => f.key,
      ),
      [KEY],
    );
  });
});

void describe("findCeilings", () => {
  void it("gives an object's first invocation a wake's 5 rows read besides, and no more", () => {
    const at = (read: number, first: boolean): Use => use({ read, first });
    deepStrictEqual(findCeilings([at(CEILING.read + 5, true)]), []);
    deepStrictEqual(
      findCeilings([at(CEILING.read + 6, true), at(CEILING.read + 5, false)])
        .length,
      1,
    );
    const [f] = findCeilings([at(CEILING.read + 6, true)]);
    deepStrictEqual(f?.ceiling, {
      read: CEILING.read + 5,
      written: CEILING.written,
    });
  });
  void it("leaves out an invocation that recorded a migration", () => {
    deepStrictEqual(
      findCeilings([use({ read: CEILING.read + 4000, migrated: true })]),
      [],
    );
  });
  void it("finds nothing in a use within its ceiling", () => {
    deepStrictEqual(findCeilings([use()]), []);
  });

  void it("finds a use over its ceiling, with the measured rows, the ceiling and its costliest statements", () => {
    const top = [
      { sql: "SELECT a", read: CEILING.read + 5, written: 0, statements: 1 },
      { sql: "kv.put", read: 0, written: 1, statements: 1 },
    ];
    deepStrictEqual(findCeilings([use({ read: CEILING.read + 5, top })]), [
      {
        key: "EngineDomain POST /receive-pack",
        kind: "over",
        read: CEILING.read + 5,
        written: 1,
        ceiling: CEILING,
        top: [top[1], top[0]],
      },
    ]);
  });

  void it("keeps one finding per key: its costliest use", () => {
    const f = findCeilings([
      use({ read: CEILING.read + 1 }),
      use({ read: CEILING.read + 9 }),
      use({ read: CEILING.read + 3 }),
    ]);
    deepStrictEqual(
      f.map((x) => x.read),
      [CEILING.read + 9],
    );
  });

  void it("finds a request in no route, and a class with no rows declared", () => {
    deepStrictEqual(
      findCeilings([
        use({ path: "/nowhere" }),
        use({ class: "NoSuchDomain" }),
      ]).map((f) => [f.kind, f.key]),
      [
        ["unrouted", "EngineDomain POST /nowhere (no route)"],
        ["undeclared", "NoSuchDomain POST /receive-pack (no route)"],
      ],
    );
  });

  void it("allows a batch what its items take, and no more", () => {
    const ceiling = {
      read: 10,
      written: 2,
      each: { read: 3, written: 1, most: 4 },
    };
    const batch = (read: number, items = 5): Use =>
      use({
        kind: "alarm",
        method: undefined,
        path: undefined,
        read: 0,
        written: 0,
        parts: {
          "message batch": {
            read,
            written: 9,
            statements: 9,
            runs: 2,
            items,
            ceiling,
          },
        },
      });
    deepStrictEqual(findCeilings([batch(35)]), []);
    deepStrictEqual(
      findCeilings([batch(36)]).map((f) => [f.key, f.ceiling]),
      [["EngineDomain message batch", { read: 35, written: 9 }]],
    );
    // Two runs of four at most: the ninth item allows nothing.
    deepStrictEqual(findCeilings([batch(44, 9)]), []);
    deepStrictEqual(
      findCeilings([batch(45, 9)]).map((f) => f.ceiling),
      [{ read: 44, written: 12 }],
    );
  });

  void it("names the statements of a message over its ceiling, and no other's", () => {
    const rows = { read: 9, written: 0, statements: 1 };
    const own = { ...rows, sql: "SELECT 1", part: "message batch" };
    const found = findCeilings([
      use({
        kind: "alarm",
        read: 0,
        written: 0,
        parts: {
          "message batch": {
            ...rows,
            runs: 1,
            items: 0,
            ceiling: { read: 1, written: 0 },
          },
        },
        top: [{ ...own, part: "message other" }, own, { ...rows, sql: "x" }],
      }),
    ]).filter((f) => f.key === "EngineDomain message batch");
    deepStrictEqual(
      found.map((f) => f.top),
      [[own]],
    );
    ok(found.map(formatFinding).join().includes("[message batch] SELECT 1"));
  });

  void it("holds a queued message per run, and finds one whose policy declares no rows, with its rows", () => {
    const parts: Record<string, Part> = {
      "message held": {
        read: 30,
        written: 6,
        statements: 9,
        runs: 3,
        items: 0,
        ceiling: { read: 10, written: 2 },
      },
      "message over": {
        read: 31,
        written: 0,
        statements: 9,
        runs: 3,
        items: 0,
        ceiling: { read: 10, written: 2 },
      },
      "message none": {
        read: 7,
        written: 2,
        statements: 3,
        runs: 1,
        items: 0,
        ceiling: undefined,
      },
    };
    const f = findCeilings([
      use({
        kind: "alarm",
        method: undefined,
        path: undefined,
        read: 0,
        written: 0,
        parts,
      }),
    ]);
    deepStrictEqual(f, [
      {
        key: "EngineDomain message over",
        kind: "over",
        read: 31,
        written: 0,
        runs: 3,
        ceiling: { read: 30, written: 6 },
        top: [],
      },
      {
        key: "EngineDomain message none",
        kind: "undeclared",
        read: 7,
        written: 2,
        runs: 1,
        top: [],
      },
    ]);
    deepStrictEqual(f.map(formatFinding), [
      "EngineDomain message over, 3 run(s): read 31 of 30, written 0 of 6",
      "EngineDomain message none, 1 run(s): no rows ceiling (read 7, written 2)",
    ]);
  });

  void it("says how much of a statement's writes are FTS5's own", () => {
    const [f] = findCeilings([
      use({
        written: CEILING.written + 9,
        top: [
          {
            sql: "INSERT INTO commits",
            read: 0,
            written: CEILING.written + 9,
            statements: 1,
            fts: 8,
          },
        ],
      }),
    ]);
    ok(f !== undefined);
    ok(
      formatFinding(f).endsWith(
        `\n    0 R ${String(CEILING.written + 9)} W (8 FTS5) INSERT INTO commits`,
      ),
      formatFinding(f),
    );
  });

  void it("is what holdCeilings prints", () => {
    const uses = [use({ written: CEILING.written + 1 })];
    deepStrictEqual(holdCeilings(uses), findCeilings(uses).map(formatFinding));
  });

  void it("leaves out what `skip` names, a message in an alarm by its own key, and holds the rest", () => {
    const fanout = use({
      kind: "alarm",
      method: undefined,
      path: undefined,
      read: 0,
      written: 0,
      parts: {
        "message fanout": {
          read: 180,
          written: 53,
          statements: 3,
          runs: 1,
          items: 0,
          ceiling: { read: 20, written: 4 },
        },
      },
    });
    const over = use({ written: CEILING.written + 1 });
    const skipped: string[] = [];
    const held = holdCeilings([fanout, over], (key) => {
      const grows = key === "EngineDomain message fanout";
      if (grows) skipped.push(key);
      return grows;
    });
    deepStrictEqual(skipped, ["EngineDomain message fanout"]);
    deepStrictEqual(held, findCeilings([over]).map(formatFinding));
  });
});

void describe("findGrowth", () => {
  const at = (read: number, top: Use["top"] = []): Use => use({ read, top });

  void it("finds a use whose rows grow past GROWTH, with both sizes and what grew", () => {
    const fresh = [
      at(100, [{ sql: "SELECT log", read: 90, written: 0, statements: 1 }]),
    ];
    const grown = [
      at(400, [{ sql: "SELECT log", read: 390, written: 0, statements: 1 }]),
    ];
    deepStrictEqual(findGrowth(fresh, grown).grows, [
      {
        key: "EngineDomain POST /receive-pack",
        kind: "grows",
        read: 400,
        written: 1,
        was: { read: 100, written: 1 },
        top: [{ sql: "SELECT log", read: 300, written: 0, statements: 0 }],
      },
    ]);
  });

  void it("names the statements that grew in a queued message, per run of it, and no other message's", () => {
    const alarm = (read: number): Use => {
      const part: Part = {
        read: 2 * read,
        written: 0,
        statements: 2,
        runs: 2,
        items: 0,
        ceiling: undefined,
      };
      const row = { written: 0, statements: 2 };
      return use({
        class: "RepoDomain",
        kind: "alarm",
        method: undefined,
        path: undefined,
        read: 2 * read,
        parts: { "message said": part },
        top: [
          { ...row, sql: "SELECT all", part: "message said", read: 2 * read },
          { ...row, sql: "SELECT all", part: "message other", read: 900 },
        ],
      });
    };
    const [f] = findGrowth([alarm(10)], [alarm(200)]).grows.filter(
      ({ key }) => key === "RepoDomain message said",
    );
    deepStrictEqual(f?.top, [
      {
        sql: "SELECT all",
        part: "message said",
        read: 190,
        written: 0,
        statements: 0,
      },
    ]);
  });

  void it("lets a few rows and a twentieth through, and skips known growth and pack upkeep", () => {
    deepStrictEqual(findGrowth([at(100)], [at(130)]).grows, []);
    deepStrictEqual(
      findGrowth([at(100)], [at(400)], {
        "EngineDomain POST /receive-pack": "known",
      }).grows,
      [],
    );
    const job = (read: number): Use => use({ path: "/jobs", read });
    deepStrictEqual(findGrowth([job(10)], [job(900)]).grows, []);
  });

  void it("lists the growth it skipped, with its numbers, and what no longer grows or wasn't measured", () => {
    const job = (read: number): Use => use({ path: "/jobs", read });
    const { skipped } = findGrowth([at(100), job(10)], [at(110), job(900)], {
      "EngineDomain POST /receive-pack": "a log read",
      "RepoDomain GET /gone": "fixed elsewhere",
    });
    deepStrictEqual(skipped.map(formatSkipped), [
      "EngineDomain POST /jobs: read 10 → 900, written 1 → 1 (pack upkeep: its jobs run when the packs call for one, not when the round says)",
      "EngineDomain POST /receive-pack: read 100 → 110, written 1 → 1, no longer grows: delete its rows.json entry (a log read)",
      "RepoDomain GET /gone: not measured this run (fixed elsewhere)",
    ]);
  });
});

void describe("an action held whole", () => {
  const cost = (over: Partial<ActionCost> = {}): ActionCost => ({
    name: "a secret's use",
    read: 58,
    written: 0,
    rows: { read: 70, written: 0 },
    ...over,
  });

  void it("sums every use it reached, on every object", () => {
    deepStrictEqual(
      wholeRows([
        use({ read: 40, written: 3 }),
        use({ class: "AccountDomain", read: 18, written: 1 }),
      ]),
      { read: 58, written: 4 },
    );
  });

  void it("leaves out what's priced apart, a message inside its alarm included", () => {
    const part: Part = {
      read: 30,
      written: 6,
      statements: 9,
      runs: 1,
      items: 0,
      ceiling: undefined,
    };
    deepStrictEqual(
      wholeRows(
        [
          use({ read: 40, written: 3 }),
          use({
            class: "RepoDomain",
            kind: "alarm",
            method: undefined,
            path: undefined,
            read: 37,
            written: 8,
            parts: { "message packs/index": part, "message said": part },
          }),
          use({ path: "/jobs", read: 100, written: 100 }),
        ],
        (key) =>
          key === "RepoDomain message packs/index" ||
          key === "EngineDomain POST /jobs",
      ),
      { read: 47, written: 5 },
    );
  });

  void it("names each use's and message's share, the most first, an alarm's without its messages'", () => {
    const part: Part = {
      read: 30,
      written: 6,
      statements: 9,
      runs: 2,
      items: 0,
      ceiling: undefined,
    };
    const alarm = use({
      class: "RepoDomain",
      kind: "alarm",
      method: undefined,
      path: undefined,
      read: 37,
      written: 8,
      parts: { "message said": part },
    });
    const uses = [use({ read: 5, written: 1 }), alarm, alarm];
    const shares = wholeShares(uses);
    deepStrictEqual(shares, [
      { key: "RepoDomain message said", runs: 4, read: 60, written: 12 },
      { key: "RepoDomain alarm", runs: 2, read: 14, written: 4 },
      { key: "EngineDomain POST /receive-pack", runs: 1, read: 5, written: 1 },
    ]);
    deepStrictEqual(wholeRows(uses), { read: 79, written: 17 });
    deepStrictEqual(actionsOver([cost({ read: 71, shares })]), [
      "a secret's use: read 71 of 70, written 0 of 0\n    60 R 12 W  RepoDomain message said ×4\n    14 R 4 W  RepoDomain alarm ×2\n    5 R 1 W  EngineDomain POST /receive-pack",
    ]);
  });

  void it("holds each use at its least over the runs, and leaves out one some run didn't have", () => {
    const share = (key: string, read: number, written = 0) => ({
      key,
      runs: 1,
      read,
      written,
    });
    deepStrictEqual(
      leastEach([
        [share("call", 24, 4), share("timer", 59)],
        [share("call", 26, 4)],
        [share("call", 25, 5), share("timer", 40)],
      ]),
      {
        read: 24,
        written: 4,
        shares: [share("call", 24, 4)],
        sometimes: [share("timer", 59)],
      },
    );
  });

  void it("passes one within its ceiling, and fails one over it, either way", () => {
    deepStrictEqual(actionsOver([cost()]), []);
    deepStrictEqual(actionsOver([cost({ read: 71 }), cost({ written: 1 })]), [
      "a secret's use: read 71 of 70, written 0 of 0",
      "a secret's use: read 58 of 70, written 1 of 0",
    ]);
  });

  void it("lists one held above the design's figure, without failing it", () => {
    const above = cost({
      name: "move an item",
      read: 229,
      written: 4,
      rows: { read: 260, written: 6 },
      design: { read: 10, written: 4 },
    });
    deepStrictEqual(actionsOver([above]), []);
    deepStrictEqual(actionsAboveDesign([cost(), above]), [
      "move an item: 229 R 4 W, where the design says 10 R 4 W",
    ]);
  });
});

void describe("statements whose plans sort or scan without an index", () => {
  const sorted = "SELECT id FROM t WHERE a = ? ORDER BY b";
  const scanned = "SELECT id FROM t WHERE b = ?";

  void it("keys each by class, kind and statement, once however often it ran", () => {
    deepStrictEqual(
      planKeys([
        use({ class: "RepoDomain", plans: [{ sql: sorted, kinds: ["sort"] }] }),
        use({ class: "RepoDomain", plans: [{ sql: sorted, kinds: ["sort"] }] }),
        use({
          class: "TenantDomain",
          plans: [{ sql: scanned, kinds: ["group", "scan"] }],
        }),
      ]),
      [
        `RepoDomain sort: ${sorted}`,
        `TenantDomain group: ${scanned}`,
        `TenantDomain scan: ${scanned}`,
      ],
    );
  });

  void it("fails a new one, and names a listed one the round didn't run", () => {
    const listed = [`RepoDomain sort: ${sorted}`, "RepoDomain scan: gone"];
    deepStrictEqual(
      planProblems(
        [`RepoDomain sort: ${sorted}`, "TenantDomain scan: new"],
        listed,
      ),
      { fresh: ["TenantDomain scan: new"], unseen: ["RepoDomain scan: gone"] },
    );
    deepStrictEqual(
      planProblems([`RepoDomain sort: ${sorted}`], [listed[0] ?? ""]),
      {
        fresh: [],
        unseen: [],
      },
    );
  });
});
