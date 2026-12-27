// The words of where the money went (lib/account/spent-words.ts, githost/githost#388).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  besideDay,
  endsOf,
  onWords,
  landedWords,
  lastSaidOf,
  mergedFor,
  mostOf,
  overWords,
  periodOf,
  refsIn,
  shareWords,
  spendingNow,
  spentBy,
  whenWords,
} from "../src/lib/account/spent-words.ts";

const DATES = ["2026-12-17", "2026-12-18", "2026-12-19", "2026-12-20"];

void describe("where the money went, in words", () => {
  void it("says which days it was spent in", () => {
    assert.equal(whenWords(DATES, [0, 0, 0, 0]), null);
    assert.equal(whenWords(DATES, [0, 0, 0, 2]), "today");
    assert.equal(whenWords(DATES, [0, 1, 0, 2]), "since Dec 18");
    assert.equal(whenWords(DATES, [0, 1, 0, 0]), "Dec 18");
    assert.equal(whenWords(DATES, [0, 1, 3, 0]), "Dec 18 to Dec 19");
    // From the period's first day: it may have begun before.
    assert.equal(whenWords(DATES, [1, 0, 3, 0]), "until Dec 19");
    assert.equal(whenWords(DATES, [1, 0, 0, 2]), null);
  });

  void it("takes a week where the address names no period, and says a share", () => {
    const today = "2026-12-23";
    assert.equal(periodOf(null, today).days, 7);
    assert.equal(periodOf("30", today).days, 30);
    assert.equal(periodOf("400", today).days, 7);
    // This month goes back to the 1st, whatever today is.
    const month = periodOf("month", today);
    assert.equal(month.days, 23);
    assert.equal(overWords(month, today, "2026-12-01"), "in December so far");
    assert.equal(periodOf("month", "2026-12-01").days, 1);
    assert.equal(shareWords(5, 12), "42%");
    assert.equal(shareWords(0.01, 12), "<1%");
  });

  void it("says how it ends: what's left, and whom nothing limits", () => {
    const of = (
      left_usd: number | null,
      agents_count = 0,
      named = 0,
      more = false,
      stopped = false,
      all = true,
    ) =>
      endsOf(
        {
          left_usd,
          no_limit: {
            agents_count,
            more,
            agents: Array.from({ length: named }, (_, i) => ({
              login: `ada/a${String(i)}`,
              id: i,
              type: "Bot" as const,
              html_url: null,
              stopped,
            })),
          },
        },
        all,
      );
    assert.equal(endsOf(null, true), undefined);
    assert.equal(of(null), undefined);
    assert.equal(
      of(418.97)?.left,
      "They can spend about $418 more before their budgets stop them.",
    );
    assert.equal(
      of(1.239)?.left,
      "They can spend about $1.23 more before their budgets stop them.",
    );
    assert.equal(
      of(0)?.left,
      "Their budgets are all spent, so they can't spend more.",
    );
    assert.deepEqual(of(null, 1, 1), {
      logins: ["ada/a0"],
      others: undefined,
      one: "up",
      left: undefined,
    });
    assert.equal(of(null, 1, 1, false, true)?.one, "stopped");
    // What's left never reads as the most there can be, where somebody has no limit.
    assert.deepEqual(of(20, 5, 3), {
      logins: ["ada/a0", "ada/a1", "ada/a2"],
      others: "2 others",
      one: undefined,
      left: "The others can spend about $20 more before their budgets stop them.",
    });
    assert.equal(of(null, 50, 3, true)?.others, "at least 47 others");
    // Some weren't read, or weren't counted: nothing is said of them all, and who has no limit still is.
    assert.equal(of(0, 0, 0, false, false, false), undefined);
    assert.equal(of(20, 1, 1, false, false, false)?.left, undefined);
    assert.equal(of(20, 1, 1, false, false, false)?.one, "up");
    assert.equal(of(0, 0, 0, true), undefined);
  });

  void it("says who most of it is, where a few are", () => {
    const of = (total_usd: number, ...usd: readonly (number | null)[]) =>
      mostOf({
        total_usd,
        agents: usd.map((n, i) => ({
          agent: {
            login: n === null ? null : `ada/a${String(i)}`,
            id: i,
            type: "Bot" as const,
            html_url: null,
          },
          retired: false,
          usd: n ?? 60,
          below_usd: 0,
          days: [],
          last_spent_at: null,
          spending_now: false,
          goals: [],
        })),
      });
    assert.deepEqual(of(100, 60, 20), { logins: ["ada/a0"], share: "60%" });
    // One stands out, though it takes three to make half.
    assert.deepEqual(of(100, 35, 12, 11, 10), {
      logins: ["ada/a0"],
      share: "35%",
    });
    assert.deepEqual(of(100, 22, 20, 15, 10), {
      logins: ["ada/a0", "ada/a1", "ada/a2"],
      share: "57%",
    });
    assert.equal(of(100, 10, 9, 8, 7), undefined);
    // Its first is deleted, and there's no page to send anybody to.
    assert.equal(of(100, null, 20), undefined);
    assert.equal(of(0), undefined);
  });

  void it("steps from a day to the nearest ones something was spent in", () => {
    const days = [
      { date: "2026-12-20", usd: 3 },
      { date: "2026-12-21", usd: 0 },
      { date: "2026-12-22", usd: 5 },
      { date: "2026-12-23", usd: 0 },
    ];
    assert.deepEqual(besideDay(days, "2026-12-22"), {
      before: "2026-12-20",
      after: undefined,
    });
  });

  void it("says what landed for an issue, and that nothing did", () => {
    const on = { kind: "issue", repository: "Ada/tides", number: 4 } as const;
    const words = (pulls: number, commits: number, more = false) =>
      landedWords(
        on,
        new Map([
          [
            "ada/tides#4",
            {
              repo: "ada/tides",
              title: "Tides",
              isPull: false,
              state: "open",
              landed: { pulls, commits, more },
            } as const,
          ],
        ]),
      );
    assert.equal(
      words(3, 1),
      "3 pull requests merged, 1 commit on the default branch",
    );
    assert.equal(words(0, 0), "Nothing merged in tides mentions it");
    // It looked at only some, so it can't say.
    assert.equal(words(0, 0, true), undefined);
    assert.equal(
      words(0, 50, true),
      "At least 50 commits on the default branch",
    );
    assert.equal(landedWords(on, new Map()), undefined);
    assert.equal(landedWords({ kind: "none" }, new Map()), undefined);
  });

  void it("names the pull request that did it, and how many more there were", () => {
    const on = { kind: "issue", repository: "Ada/tides", number: 4 } as const;
    const links = (pulls: number, commits: number, more = false) =>
      new Map([
        [
          "ada/tides#4",
          {
            repo: "ada/tides",
            title: "Tides",
            isPull: false,
            state: "closed",
            landed: {
              pulls,
              commits,
              more,
              pull: { number: 7, title: "Show tomorrow's tides" },
            },
          } as const,
        ],
      ]);
    const named = { title: "Show tomorrow's tides", href: "/ada/tides/pull/7" };
    assert.deepEqual(mergedFor(on, links(1, 0)), { ...named, others: "" });
    assert.equal(mergedFor(on, links(3, 0))?.others, " and 2 more");
    assert.equal(
      mergedFor(on, links(3, 0, true))?.others,
      " and at least 2 more",
    );
    // What it names isn't counted again.
    assert.equal(landedWords(on, links(3, 0)), undefined);
    assert.equal(
      landedWords(on, links(1, 2)),
      "2 commits on the default branch",
    );
    assert.equal(mergedFor(on, new Map()), undefined);
    assert.equal(mergedFor({ kind: "none" }, links(1, 0)), undefined);
  });

  void it("gives an agent's last words, on one line, where it has them", () => {
    const on = { kind: "issue", repository: "ada/tides", number: 4 } as const;
    const links = new Map([
      [
        "ada/tides#4",
        {
          repo: "ada/tides",
          title: "Tides",
          isPull: false,
          state: "open",
          landed: {
            pulls: 0,
            commits: 0,
            more: false,
            said: {
              by: 8,
              login: "ada/chart",
              at: 5,
              text: "Read the tables.\n\nThe map is next.",
            },
          },
        } as const,
      ],
    ]);
    const words = { at: 5, text: "Read the tables. The map is next." };
    assert.deepEqual(lastSaidOf(on, links), { ...words, login: "ada/chart" });
    assert.equal(lastSaidOf(on, new Map()), undefined);
  });

  void it("says who spent what went to a goal, and that others did too", () => {
    const on = { kind: "none" } as const;
    const agent = (login: string, usd: number) => ({
      agent: { login, id: 1, type: "Bot" as const, html_url: null },
      usd,
      retired: false,
      below_usd: 0,
      last_spent_at: null,
      spending_now: false,
      days: [],
      goals: [{ on, usd, days: [] }],
    });
    const agents = [agent("ada/a", 2), agent("ada/b", 5)];
    assert.deepEqual(spentBy({ on, usd: 7, days: [] }, agents), {
      logins: ["ada/b", "ada/a"],
      more: "none",
    });
    assert.equal(spentBy({ on, usd: 9, days: [] }, agents).more, "some");
    assert.equal(spentBy({ on, usd: 90, days: [] }, agents).more, "most");
    assert.deepEqual(
      spentBy({ on: { kind: "unknown" }, usd: 1, days: [] }, agents).logins,
      [],
    );
  });

  void it("names an issue by its title only where the reader may see it", () => {
    const on = {
      kind: "issue",
      repository: "ada/tides",
      number: 4,
    } as const;
    const now = {
      repo: "ada/tides",
      title: "Read the tide tables",
      isPull: false,
      state: "open",
    } as const;
    assert.deepEqual(onWords(on, new Map([["ada/tides#4", now]])), {
      text: "Read the tide tables",
      href: "/ada/tides/issues/4",
      short: "ada/tides#4",
      state: "open",
    });
    assert.deepEqual(onWords(on, new Map([["ada/tides#4", null]])), {
      text: "ada/tides#4",
    });
    // Its title couldn't be read: linked by its name.
    assert.deepEqual(onWords(on, new Map()), {
      text: "ada/tides#4",
      href: "/ada/tides/issues/4",
    });
    assert.equal(onWords({ kind: "none" }, new Map()).text, "No goal set");
    assert.deepEqual(
      refsIn({
        agents: [],
        goals: [
          { on: { kind: "none" }, usd: 9, days: [] },
          { on, usd: 1, days: [] },
        ],
      }),
      [{ repo: "ada/tides", number: 4 }],
    );
  });
});

void it("says how many are spending now, the first few by name, the rest behind a press, and that nobody is", () => {
  const said = (count: number, more: boolean, ...logins: (string | null)[]) =>
    spendingNow({
      spending_now: {
        agents_count: count,
        more,
        agents: logins.map((login, id) => ({
          login,
          id,
          type: "Bot" as const,
          html_url: null,
        })),
      },
    });
  assert.deepEqual(said(0, false), {
    text: "No agent is spending now",
    logins: [],
    folded: [],
    unnamed: 0,
  });
  assert.deepEqual(said(1, false, "ada/a"), {
    text: "1 agent is spending now",
    logins: ["ada/a"],
    folded: [],
    unnamed: 0,
  });
  // One more isn't worth a press.
  assert.deepEqual(said(4, false, "a", "b", "c", "d"), {
    text: "4 agents are spending now",
    logins: ["a", "b", "c", "d"],
    folded: [],
    unnamed: 0,
  });
  // One that's deleted has no name.
  assert.deepEqual(said(6, false, "a", "b", "c", "d", null, "e"), {
    text: "6 agents are spending now",
    logins: ["a", "b", "c"],
    folded: ["d", "e"],
    unnamed: 1,
  });
  assert.equal(said(200, true).text, "More than 200 agents are spending now");
});
