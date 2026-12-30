// The agents a person answers for over several owners: one order, one cursor, and who's left out.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Listing } from "@githost/repo/tenant";
import { HttpError } from "@githost/lib/http-error";
import { BOUNDS, countedSince, homeStatuses, homeStops } from "../src/home.ts";
import { ACME, AGENT, MONA, ORG, SCOUT, mona, within, world } from "./fakes.ts";

/** An agent's row, as its owner's Tenant answers it. */
const row = (
  accountId: number,
  login: string,
  saidAt: number,
  creatorId: number,
): Listing.Listed => ({
  accountId,
  login,
  name: login,
  createdAt: 1,
  path: "",
  depth: 0,
  creatorId,
  headId: MONA,
  created: 0,
  revokedAt: null,
  retiredAt: null,
  run: {
    state: "none",
    since: null,
    session: null,
    resting: null,
    cause: null,
    last: null,
  },
  goal: null,
  held: null,
  stop: null,
  incident: null,
  spend: null,
  choice: { model: null, effort: null, modelsAllowed: null, effortMax: null },
  machine: null,
  status: null,
  changedAt: 0,
  saidAt,
  readyForYou: false,
  statusWithheld: false,
  statusElsewhere: false,
  spendWithheld: false,
  unavailable: false,
  goalWithheld: false,
  mayCall: false,
  creatorLeft: false,
  asks: null,
  wroteBack: null,
  offline: null,
});

const BASE = 2 ** 40 + 5000;
const ROWS = new Map<number, readonly Listing.Listed[]>([
  [
    MONA,
    [
      row(BASE + 1, "a", 50, MONA),
      row(BASE + 2, "b", 30, AGENT),
      row(BASE + 3, "c", 10, MONA),
    ],
  ],
  [
    ORG,
    [
      row(BASE + 9, "x", 40, MONA),
      row(BASE + 8, "y", 30, SCOUT),
      row(BASE + 7, "z", 20, MONA),
    ],
  ],
]);

/** A Tenant's page in status order, as listing-sql.ts answers it: resumed after `saidAt.accountId`. */
function listing(owner: number, url: URL): Listing.Page {
  assert.equal(url.searchParams.get("sort"), "status");
  const limit = Number(url.searchParams.get("limit"));
  const [at, id] = (url.searchParams.get("after") ?? "Infinity.0")
    .split(".")
    .map(Number);
  const left = (ROWS.get(owner) ?? []).filter(
    (r) => r.saidAt < (at ?? 0) || (r.saidAt === at && r.accountId < (id ?? 0)),
  );
  return {
    agents: left.slice(0, limit),
    next: left.length > limit ? "more" : null,
    total: null,
  };
}

void describe("homeStatuses", () => {
  void it("pages every owner's agents in one order, each once, whatever the page size", async () => {
    for (const limit of [1, 2, 3, 4, 6, 100]) {
      const seen: string[] = [];
      let cursor: string | undefined;
      for (let pages = 0; pages < 10; pages++) {
        const { deps, counts } = world(mona, { listing });
        const page = await homeStatuses(deps, { limit, cursor });
        // The organizations, two owners' Tenants, the names.
        within(counts, BOUNDS.homeStatuses, 4);
        assert.ok(page.agents.length <= limit);
        assert.deepEqual(page.left_out, []);
        seen.push(...page.agents.map((a) => a.login));
        if (page.next === null) break;
        cursor = page.next;
      }
      // y and b spoke at the same moment: the later made first.
      assert.deepEqual(
        seen,
        [
          "mona/a",
          "octo-org/x",
          "octo-org/y",
          "mona/b",
          "octo-org/z",
          "mona/c",
        ],
        "pages of " + String(limit),
      );
    }
  });

  void it("names each agent's owner and who made it, an agent included", async () => {
    const { deps } = world(mona, { listing });
    const { agents } = await homeStatuses(deps, {});
    assert.deepEqual(
      agents.map((a) => [
        a.agent_owner.login,
        a.agent_owner.type,
        a.creator?.login,
        a.creator?.type,
      ]),
      [
        ["mona", "User", "mona", "User"],
        ["octo-org", "Organization", "mona", "User"],
        ["octo-org", "Organization", "mona/scout", "Bot"],
        ["mona", "User", "mona/helper", "Bot"],
        ["octo-org", "Organization", "mona", "User"],
        ["mona", "User", "mona", "User"],
      ],
    );
  });

  void it("gives each row's goal, who set and last called it by login, and whether the reader may call it, at no extra call", async () => {
    const held: Listing.HeldGoal = {
      state: "says_done",
      sentence: "Keep main green",
      setBy: AGENT,
      setAt: 1_700_000_000_000,
      claim: {
        at: 1_700_000_100_000,
        evidence: [{ kind: "pull_request", ref: "mona/kiosk#4" }],
      },
      lastCall: {
        verdict: "not_yet",
        by: MONA,
        at: 1_700_000_050_000,
        reason: "One is red.",
        evidence: [],
      },
      version: 7,
      idleSince: 1_700_000_060_000,
    };
    const { deps, counts } = world(mona, {
      listing: (owner, url) => {
        const page = listing(owner, url);
        return {
          ...page,
          agents: page.agents.map((a) =>
            a.login === "a" ? { ...a, held, mayCall: true } : a,
          ),
        };
      },
    });
    const { agents } = await homeStatuses(deps, {});
    within(counts, BOUNDS.homeStatuses, 4);
    assert.deepEqual(agents.find((a) => a.login === "mona/a")?.held_goal, {
      state: "says_done",
      sentence: "Keep main green",
      set_by: "mona/helper",
      set_at: "2023-11-14T22:13:20Z",
      claim: {
        at: "2023-11-14T22:15:00Z",
        evidence: [{ kind: "pull_request", ref: "mona/kiosk#4" }],
      },
      last_call: {
        verdict: "not_yet",
        by: "mona",
        at: "2023-11-14T22:14:10Z",
        reason: "One is red.",
        pull: null,
      },
      may_call: true,
      version: 7,
      idle_since: "2023-11-14T22:14:20Z",
      answered_at: null,
    });
    const none = agents.find((a) => a.login === "mona/b");
    assert.equal(none?.held_goal, null);
    assert.equal(none?.held_goal_withheld, false);
  });

  void it("names an owner it couldn't read, and fails when it read none", async () => {
    const down = (owners: readonly number[]) =>
      world(mona, {
        listing: (owner, url) => {
          if (owners.includes(owner))
            throw new HttpError({ status: 500, type: "x", message: "x" });
          return listing(owner, url);
        },
      }).deps;
    const page = await homeStatuses(down([ORG]), {});
    assert.deepEqual(page.left_out, [{ owner: "octo-org", reason: "unread" }]);
    assert.equal(page.agents.length, 3);
    await assert.rejects(
      homeStatuses(down([MONA, ORG]), {}),
      (e) => e instanceof HttpError && e.status === 503,
    );
  });

  void it("refuses a cursor another list gave, and an agent", async () => {
    const { deps } = world(mona, { listing });
    await assert.rejects(
      homeStatuses(deps, { cursor: "bm90LW9uZQ" }),
      (e) => e instanceof HttpError && e.status === 422,
    );
    await assert.rejects(
      homeStatuses(world({ accountId: AGENT, ownerId: MONA }).deps, {}),
      (e) => e instanceof HttpError && e.status === 403,
    );
  });
});

void describe("homeStops", () => {
  // Five more organizations than ORG, so some are past the last one read.
  const LAST = 9005;
  const owns = [9001, 9002, 9003, 9004, LAST];
  const asked: number[] = [];
  const incidents = (owner: number): Listing.Incidents => {
    asked.push(owner);
    return {
      total: { incidents: 1, agents: 1 },
      incidents: [
        {
          cause: "key-refused",
          about: "account:" + String(owner),
          login: null,
          since: 1_700_000_000_000,
          until: null,
          asleep: true,
          agents: 1,
          agent: "scout",
        },
      ],
    };
  };

  void it("names the owners past the last, whose stops it's without", async () => {
    asked.length = 0;
    const { deps, counts } = world(mona, { incidents, owns });
    const stops = await homeStops(deps);
    within(counts, BOUNDS.homeStops, 6);
    assert.deepEqual(asked, [MONA, ORG, 9001, 9002]);
    assert.deepEqual(
      stops.left_out.map((l) => l.reason),
      ["past-the-last", "past-the-last", "past-the-last"],
    );
  });

  void it("answers one owner's alone, past the last included", async () => {
    asked.length = 0;
    const { deps, counts } = world(mona, { incidents, owns });
    const stops = await homeStops(deps, { only: LAST });
    within(counts, BOUNDS.homeStops, 3);
    assert.deepEqual(asked, [LAST]);
    assert.equal(stops.agents_count, 1);
    assert.deepEqual(stops.left_out, []);
  });

  void it("points at the person's own agents, or the organization's", async () => {
    const url = async (only: number) =>
      (await homeStops(world(mona, { incidents }).deps, { only })).incidents[0]
        ?.agents_url;
    assert.match((await url(MONA)) ?? "", /\/api\/v3\/user\/agents\?/);
    assert.match((await url(ORG)) ?? "", /\/orgs\/octo-org\/agents\?/);
  });

  void it("refuses an organization the person is only a member of", async () => {
    asked.length = 0;
    await assert.rejects(
      homeStops(world(mona, { incidents }).deps, { only: ACME }),
      (e) => e instanceof HttpError && e.status === 404,
    );
    assert.deepEqual(asked, []);
  });
});

void describe("countedSince", () => {
  void it("counts from the first owner's, so a first agent of one's own doesn't make a team's days uncounted", () => {
    const of = (...since: readonly (number | null)[]) =>
      countedSince(since.map((n) => ({ a: { since: n } })));
    assert.equal(of(5, 900), 5);
    assert.equal(of(900, null, 5), 5);
    assert.equal(of(null, 900), 900);
    assert.equal(of(null), null);
    assert.equal(of(), null);
  });
});
