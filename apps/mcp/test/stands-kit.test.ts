// tools/stands-kit.ts: how an agent stands, in the words a lead hears (githost#1178).
import { describe, expect, it } from "vitest";
import {
  type StandsView,
  standsView,
  teamWords,
  type Told,
} from "../src/tools/stands-kit.ts";

const told = (is: Told["is"], over: Partial<Told> = {}): Told => ({
  is,
  since: 1_000,
  need: null,
  cause: null,
  until: null,
  waits: null,
  teamWorks: null,
  unread: false,
  forYou: false,
  madeByYou: true,
  ...over,
});
const view = (is: Told["is"], over?: Partial<Told>, isAgent = true) => {
  const { says, waits_for_you } = standsView(told(is, over), isAgent, false);
  return [says, waits_for_you];
};

/** A page that is all there is, with nobody looked for elsewhere. */
const ONE_PAGE = { more: false, elsewhere: null, revoked: 0 };

const UNSURE =
  "stopped with its goal still open. It may have agents at work: look with `agents` and `under` first, and `send` to it if none is";

describe("how an agent stands, to a lead", () => {
  it("says whose move it is, and what the move is", () => {
    expect(view("says-done", { forYou: true })).toEqual([
      "says its goal is done, and waits for you to say whether it is: `answer_goal`",
      true,
    ]);
    expect(view("says-done")).toEqual(["says its goal is done", false]);
    expect(view("asking", { forYou: true })).toEqual([
      "is waiting for your answer: `waiting_for` has where it asked",
      true,
    ]);
    expect(view("asking")).toEqual(["is waiting for somebody", false]);
    expect(standsView(told("asking"), true, false, "ines").says).toBe(
      "is waiting for ines",
    );
    const waits = { started: null, on: ["review"], who: 8 };
    expect(
      standsView(told("waiting", { waits }), true, false, "mona/b2").says,
    ).toBe("is waiting for mona/b2");
    expect(view("goal-not-done", { forYou: true, teamWorks: false })).toEqual([
      "stopped with its goal still open. If you can see that it's done, `answer_goal`; or `send`, and it goes on",
      true,
    ]);
  });

  it("has the reader look first where it isn't known whether its agents are at work", () => {
    expect(view("goal-not-done", { forYou: true, teamWorks: null })).toEqual([
      UNSURE,
      true,
    ]);
  });

  it("asks nothing of anybody for one whose own agents are at work", () => {
    expect(view("goal-not-done", { forYou: true, teamWorks: true })).toEqual([
      "stopped for now, while agents it started work",
      false,
    ]);
  });

  it("says why one can't go on, and asks an agent only for what an agent can do", () => {
    expect(view("stuck", { cause: "budget" })).toEqual([
      "is out of budget, and goes on once it's funded: `fund`",
      true,
    ]);
    expect(view("stuck", { cause: "budget", madeByYou: false })).toEqual([
      "is out of budget, and goes on once it's funded",
      false,
    ]);
    // Its role file wasn't there: "isn't running" was all a lead heard (githost#1178).
    const [unread, yours] = view("stuck", { cause: "role-unread" });
    expect(unread).toMatch(/^can't go on: \S/);
    expect(yours).toBe(true);
    const [key, agents] = view("stuck", { cause: "no-key" });
    expect(key).toMatch(/Only a person can put that right$/);
    expect(agents).toBe(false);
    expect(view("stuck", { cause: "no-key" }, false)[1]).toBe(true);
    // Started before there was anything to run it on (githost#1194): nothing has failed, and it has yet to begin.
    const [noWay, waits] = view("stuck", { cause: "no-way-to-run" }, false);
    expect(noWay).toMatch(/^can't start yet: it has no way to use Claude yet/);
    expect(waits).toBe(true);
  });

  it("reads a home on the release before, which says less of it", () => {
    const { is, since, cause, forYou } = told("goal-not-done", {
      forYou: true,
    });
    expect(standsView({ is, since, cause, forYou }, true, false)).toEqual({
      says: UNSURE,
      since: "1970-01-01T00:00:01.000Z",
      waits_for_you: true,
    });
  });
});

describe("a team in a few sentences", () => {
  const row = (login: string, is: Told["is"], over?: Partial<Told>) => ({
    login,
    is,
    stands: standsView(told(is, over), true, false) as StandsView | null,
  });

  it("names whoever needs the reader first, and counts the rest", () => {
    expect(
      teamWords(
        [
          row("mona/a", "working"),
          row("mona/b", "stuck", { cause: "budget" }),
          row("mona/c", "working"),
          row("mona/d", "resting"),
        ],
        ONE_PAGE,
      ),
    ).toBe(
      "Of 4 agents, 1 is waiting for you. mona/b is out of budget, and goes on once it's funded: `fund`. The rest: 2 working, 1 resting.",
    );
    expect(
      teamWords([row("mona/a", "working")], { ...ONE_PAGE, more: true }),
    ).toBe("Of 1 agent on this page, none is waiting for you. 1 working.");
    expect(teamWords([], ONE_PAGE)).toBe("");
  });

  it("names whoever waits for the reader on another page, before it says that none does", () => {
    const page = [row("mona/a", "resting"), row("mona/b", "resting")];
    const elsewhere = {
      rows: [row("mona/z", "says-done", { forYou: true })],
      more: false,
    };
    expect(teamWords(page, { more: true, elsewhere, revoked: 53 })).toBe(
      "Of all of them, on every page, 1 is waiting for you. mona/z says its goal is done, and waits for you to say whether it is: `answer_goal`. On this page: 2 resting. 53 revoked ones are left out: `revoked` lists them.",
    );
    const none = { rows: [], more: false };
    expect(teamWords(page, { more: true, elsewhere: none, revoked: 0 })).toBe(
      "No agent, on any page, has a question for you, a goal for you to check or a problem for you to put right. On this page: 2 resting.",
    );
    // More than were looked at: never said of them all.
    expect(
      teamWords(page, {
        more: true,
        elsewhere: { rows: [], more: true },
        revoked: 0,
      }),
    ).toContain("None of those that could be looked at has a question");
    expect(
      teamWords(page, {
        more: true,
        elsewhere: { ...elsewhere, more: true },
        revoked: 0,
      }),
    ).toContain("at least 1 is waiting for you");
    // Every one of them revoked: that, rather than nothing at all.
    expect(teamWords([], { ...ONE_PAGE, revoked: 1 })).toBe(
      "1 revoked one is left out: `revoked` lists them.",
    );
  });

  it("never says that none needs the reader of agents it couldn't read", () => {
    const unread = { login: "mona/x", is: null, stands: null };
    expect(teamWords([unread], ONE_PAGE)).toBe(
      "How 1 agent stands couldn't be read.",
    );
    expect(teamWords([row("mona/a", "working"), unread], ONE_PAGE)).toBe(
      "Of 2 agents, none is known to be waiting for you. 1 working, 1 that couldn't be read.",
    );
  });

  it("stays short for a large team", () => {
    const many = Array.from({ length: 40 }, (_, i) =>
      row("mona/a" + String(i), i < 20 ? "stuck" : "working", {
        cause: i < 20 ? "budget" : null,
      }),
    );
    const said = teamWords(many, ONE_PAGE);
    expect(said).toContain("12 more: `waits_for_you` on their rows.");
    expect(said.length).toBeLessThan(900);
  });
});
