// src/tenant/listing/standing.ts: how an agent stands, as its owner's listing says it to whoever may be told what.

import { describe, expect, it } from "vitest";

import { LATE_MS, standingWords } from "@githost/lib/standing";

import * as Listing from "../src/tenant/listing/listing.ts";
import * as Standing from "../src/tenant/listing/standing.ts";

const ADA = 7;
const NOW = 1_000_000;

/** Between turns since 50 with nothing it waits on, its goal of ada's still being worked on. */
const row = (over: Partial<Standing.Row> = {}): Standing.Row => ({
  revokedAt: null,
  retiredAt: null,
  run: run({}),
  asks: null,
  held: { state: "working", setBy: ADA, idleSince: null, claim: null },
  stop: null,
  incident: null,
  offline: null,
  ...over,
});
const run = (over: Partial<Standing.Row["run"]>): Standing.Row["run"] => ({
  state: "running",
  since: 20,
  resting: 50,
  rests: { on: [], until: null, started: null },
  last: null,
  ...over,
});
const IDLE = { state: "idle", setBy: ADA, idleSince: 50, claim: null } as const;
const says = (over: Partial<Standing.Row>, now = NOW) => {
  const s = Standing.ofRow(row(over), now);
  return [standingWords(s, ADA).label, s.need, s.since];
};

describe("how an agent stands, from its row", () => {
  it("is at work in a turn, whatever its goal still reads (githost#981)", () => {
    expect(says({ held: IDLE })).toEqual(["Goal open", "idle", 50]);
    const at = run({ resting: null, rests: undefined });
    expect(says({ held: IDLE, run: at }).slice(0, 2)).toEqual([
      "Working",
      null,
    ]);
    // Written to since: it's their word it needed.
    expect(says({ held: { ...IDLE, idleSince: null } })).toEqual([
      "Resting",
      null,
      50,
    ]);
  });

  it("waits where its goal isn't done and it goes on by itself (githost#1155)", () => {
    const rests = { on: [], until: null, started: null };
    const started = { count: 1, kind: "command", since: 45 } as const;
    const on = (over: object) =>
      says({ held: IDLE, run: run({ rests: { ...rests, ...over } }) });
    expect(on({ until: NOW + 60 })).toEqual(["Waiting", null, 50]);
    expect(on({ started })).toEqual(["Running a command", null, 45]);
    expect(on({ on: ["message"] })).toEqual(["Goal open", "idle", 50]);
  });

  it("has what its account last told of a hold, and none once that says none", () => {
    const incident = { cause: "credential", since: 60, until: null } as const;
    expect(says({ incident })).toEqual(["Can't go on", "stuck", 60]);
    expect(says({ incident: null, run: run({ resting: null }) })[0]).toBe(
      "Working",
    );
    // One this release has no row for is somebody's to look at.
    expect(says({ incident: { ...incident, cause: "new-one" } })[1]).toBe(
      "stuck",
    );
    // Past when it was to go on by itself, it's somebody's too.
    const limit = { cause: "limit", since: 60, until: NOW };
    expect(says({ incident: limit })[1]).toBe("waits");
    expect(says({ incident: limit }, NOW + LATE_MS)[1]).toBe("stuck");
  });

  it("says what it waits for between turns only where that was told", () => {
    const rests = { on: [], until: null, started: null };
    const command = { count: 1, kind: "command", since: 45 } as const;
    expect(
      says({ run: run({ rests: { ...rests, started: command } }) }),
    ).toEqual(["Running a command", null, 45]);
    expect(says({})[0]).toBe("Resting");
    // Not told: a goal still worked on says that it waits, and not what for.
    expect(says({ run: run({ rests: undefined }) })[0]).toBe("Waiting");
  });

  it("holds what it asked against its turn only where it was asked in its session", () => {
    const asks = { account: ADA, at: 55, on: "message", thing: null };
    const at = run({ resting: null, rests: undefined });
    expect(says({ asks })).toEqual(["Waiting for you", "asks", 55]);
    expect(says({ asks, run: at }).slice(0, 2)).toEqual(["Working", "asks"]);
    expect(says({ asks: { ...asks, on: "session" }, run: at })[0]).toBe(
      "Waiting for you",
    );
    const full = { ...asks, on: "computer", thing: "full" };
    const held = { state: "asleep", resting: null, rests: undefined } as const;
    // Nobody's to do anything about: a machine with no room, and a codespace being set up.
    for (const thing of ["full", "setup"])
      expect(says({ asks: { ...full, thing }, run: run(held) })[1], thing).toBe(
        "waits",
      );
    expect(
      says({ asks: { ...full, thing: "offline" }, run: run(held) }),
    ).toEqual(["Waiting for you", "asks", 55]);
  });

  it("can't go on where only somebody else can let it start", () => {
    const asks = {
      account: ADA,
      at: 55,
      on: "codespace",
      thing: "access-ended",
    };
    expect(
      says({ asks, run: run({ state: "asleep", resting: null }) }),
    ).toEqual(["Can't go on", "stuck", 55]);
  });

  it("waits for a computer that's offline, and for whoever it asked first", () => {
    const away = {
      run: run({ state: "asleep", resting: null }),
      offline: { since: 20 },
    };
    expect(says(away)).toEqual(["Waiting", "waits", 20]);
    const asks = { account: ADA, at: 55, on: null, thing: null };
    expect(says({ ...away, asks }).slice(1)).toEqual(["asks", 55]);
  });

  it("goes on by itself while githost tries again, and says whose review it waits for", () => {
    const trying = {
      cause: "machine-lost",
      since: 40,
      until: NOW + 1,
    } as const;
    const asleep = run({ state: "asleep", resting: null });
    expect(says({ run: asleep, held: IDLE, trying })).toEqual([
      "Waiting",
      "waits",
      40,
    ]);
    const rests = { on: ["review"], until: null, started: null, who: ADA };
    expect(says({ run: run({ rests }) })[0]).toBe("Waiting for you");
    // Asleep too, whatever it had started, which went with its machine (githost#981).
    const sleeps = { state: "asleep", resting: null } as const;
    expect(says({ run: run({ ...sleeps, rests }) })[0]).toBe("Waiting for you");
    const started = { count: 1, kind: "command", since: null } as const;
    expect(
      says({
        run: run({ ...sleeps, rests: { ...rests, on: [], started } }),
      })[0],
    ).toBe("Resting");
  });

  it("says that it didn't start where its session went before it began", () => {
    const gone = run({
      state: "none",
      resting: null,
      rests: undefined,
      last: "s1",
    });
    expect(says({ run: gone, held: null })[0]).toBe("Session ended");
    expect(says({ run: { ...gone, unbegun: true }, held: null })[0]).toBe(
      "Didn't start",
    );
    for (const cause of ["stopped", "called-off"] as const) {
      expect(
        says({ run: { ...gone, unbegun: true, cause }, held: null })[0],
      ).toBe("Called off");
      expect(says({ run: { ...gone, cause }, held: null })[0]).toBe(
        "Session ended",
      );
    }
  });

  it("waits for a place while its machine is queued, and a list alone says so", () => {
    const starting = run({
      state: "starting",
      resting: null,
      rests: undefined,
    });
    const machine = { state: "Queued", since: 30 } as const;
    expect(says({ run: starting, machine })).toEqual(["Waiting", "waits", 30]);
    expect(says({ run: starting })[0]).toBe("Starting");
  });

  it("tells a session that ended from one that never was", () => {
    const none = { state: "none", resting: null, rests: undefined } as const;
    expect(says({ held: null, run: run({ ...none, last: "s1" }) })[0]).toBe(
      "Session ended",
    );
    expect(says({ held: null, run: run(none) })[0]).toBe("Not started");
    expect(says({ run: run({ state: "unheard", resting: null }) })).toEqual([
      "Not getting messages",
      "unheard",
      20,
    ]);
  });

  it("never says to somebody who isn't told why what isn't so", () => {
    // A stranger, of one that can't run: its run is withheld, which isn't a session that ended.
    const stranger = {
      run: Listing.runTo(
        { ...run({}), session: "s1", cause: null },
        false,
        true,
      ),
      held: null,
      spendWithheld: true,
    };
    expect(says({ ...stranger, unavailable: true })).toEqual([
      "Not available",
      null,
      null,
    ]);
    // And of one whose goal isn't done: that it's between turns, never that it has no goal or has finished it.
    const label = says({ held: null, spendWithheld: true })[0];
    expect(["Resting", "Waiting"]).toContain(label);
    // The same for somebody who answers for it, whose token doesn't read its goal.
    expect(says({ held: null, heldWithheld: true })[0]).toBe(label);
  });
});
