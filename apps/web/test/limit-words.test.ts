import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { after, before, test } from "node:test";
import { dayAndTime, setZoneSource } from "../src/lib/format.ts";
import {
  type LimitSeen,
  limitWords,
  reachedWhileOpen,
} from "../src/lib/limit-words.ts";

const YEAR = new Date().getUTCFullYear();
/** The end of this year's November: a month that ends in the year the test runs. */
const until = Date.UTC(YEAR, 11, 1);
const mine: LimitSeen = {
  kind: "minutes",
  account: "ada",
  mine: true,
  setBy: "plan",
  until,
  mayRaise: true,
  page: "/settings/billing/plan",
};
const orgs: LimitSeen = {
  ...mine,
  account: "acme",
  mine: false,
  mayRaise: false,
  page: null,
};

before(() => {
  setZoneSource(() => "America/Los_Angeles");
});
after(() => {
  setZoneSource(() => undefined);
});

void test("a sleeping codespace says it's safe, why it can't start and when it can, in the reader's time", () => {
  deepStrictEqual(limitWords(mine, { as: "asleep", name: "harbor-3" }), {
    line: "harbor-3 is asleep. You've used November's machine minutes, so it can't start until Nov 30 at 4:00 PM. Its files are safe.",
    lift: "Nov 30 at 4:00 PM",
    link: { text: "Get more minutes", href: "/settings/billing/plan" },
    who: null,
  });
  strictEqual(
    limitWords({ ...orgs, kind: "cost" }, { as: "asleep", name: "harbor-3" })
      .line,
    "harbor-3 is asleep. acme's cloud machines have reached this month's limit, so it can't start until Nov 30 at 4:00 PM. Its files are safe.",
  );
});

void test("a press on Start while the limit still holds is answered in words of its own", () => {
  strictEqual(
    limitWords(mine, { as: "asleep", name: "harbor-3", again: true }).line,
    "harbor-3 still can't start. You've used November's machine minutes. It can start on Nov 30 at 4:00 PM, or as soon as there are more minutes. Its files are safe.",
  );
  strictEqual(
    limitWords(
      { ...mine, kind: "cost" },
      { as: "asleep", name: "harbor-3", again: true },
    ).line,
    "harbor-3 still can't start. Your cloud machines have reached this month's limit. It can start on Nov 30 at 4:00 PM, or as soon as the limit is raised. Its files are safe.",
  );
});

void test("one that's running goes on at the minutes, and sleeps soon at the cost limit", () => {
  strictEqual(
    limitWords(mine, { as: "running", sleepsAt: null }).line,
    "You've used November's machine minutes. This keeps running while you use it. Once it sleeps it can't start again until Nov 30 at 4:00 PM, so push anything you'll need.",
  );
  strictEqual(
    limitWords(
      { ...mine, kind: "cost" },
      { as: "running", sleepsAt: Date.UTC(YEAR, 10, 20, 23, 42) },
    ).line,
    "Your cloud machines have reached this month's limit. This codespace saves its files and goes to sleep at about 3:42 PM, so push anything you'll need. It can't start again until Nov 30 at 4:00 PM.",
  );
});

void test("an agent waits and carries on by itself", () => {
  strictEqual(
    limitWords(mine, { as: "agent" }).line,
    "You've used November's machine minutes. It carries on by itself on Nov 30 at 4:00 PM, or as soon as there are more minutes.",
  );
});

void test("a start held in a sleeping codespace says when the codespace can start, not that the agent goes on", () => {
  strictEqual(
    limitWords({ ...mine, kind: "cost" }, { as: "held", name: "harbor-3" })
      .line,
    "harbor-3 can't start. Your cloud machines have reached this month's limit. It can start on Nov 30 at 4:00 PM, or as soon as the limit is raised.",
  );
});

void test("only whoever may raise it gets the link, and anyone else hears who can", () => {
  const said = (l: LimitSeen) => {
    const { link, who } = limitWords(l, { as: "agent" });
    return [link?.href ?? null, who];
  };
  deepStrictEqual(said(orgs), [null, "An owner of acme can raise it."]);
  deepStrictEqual(said({ ...orgs, mayRaise: true, page: mine.page }), [
    mine.page,
    null,
  ]);
  deepStrictEqual(
    said({ ...mine, setBy: "site", mayRaise: false, page: null }),
    [null, "Whoever runs this githost can raise it."],
  );
});

void test("the list says it once for all of them", () => {
  strictEqual(
    limitWords({ ...mine, kind: "cost" }, { as: "all" }).line,
    "Your cloud machines have reached this month's limit, so a codespace that's asleep can't start until Nov 30 at 4:00 PM. Your files are safe. One that's running saves its files and goes to sleep within about 20 minutes, so push anything you'll need while it's asleep.",
  );
  strictEqual(
    limitWords(mine, { as: "new" }).line,
    "You've used November's machine minutes, so a new codespace can't start until Nov 30 at 4:00 PM.",
  );
});

void test("a limit of $0 is still reached as the month turns, so no day is named (githost#974)", () => {
  const zero: LimitSeen = {
    ...mine,
    kind: "cost",
    setBy: "account",
    until: null,
  };
  const said = (on: Parameters<typeof limitWords>[1]) => {
    const { line, lift } = limitWords(zero, on);
    strictEqual(lift, null);
    return line.replace("Your cloud machines have reached their limit", "…");
  };
  deepStrictEqual(
    [
      said({ as: "asleep", name: "harbor-3" }),
      said({ as: "asleep", name: "harbor-3", again: true }),
      said({ as: "agent" }),
      said({ as: "held", name: "harbor-3" }),
      said({ as: "new" }),
      said({ as: "running", sleepsAt: null }),
    ],
    [
      "harbor-3 is asleep. …, so it can't start until the limit is raised. Its files are safe.",
      "harbor-3 still can't start. …. It can start as soon as the limit is raised. Its files are safe.",
      "…. It carries on by itself as soon as the limit is raised.",
      "harbor-3 can't start. …. It can start as soon as the limit is raised.",
      "…, so a new codespace can't start until the limit is raised.",
      "…. This codespace saves its files and goes to sleep within about 20 minutes, so push anything you'll need. It can't start again until the limit is raised.",
    ],
  );
});

void test("a page open as the limit is reached says when the codespace sleeps, and where the limit is", () => {
  const at = Date.UTC(2026, 11, 22, 5, 46);
  const words = reachedWhileOpen(at, { as: "running", sleepsAt: at + 600_000 });
  strictEqual(
    words.line,
    "Your cloud machines have reached this month's limit. This codespace saves its files and goes to sleep at about 9:56 PM, so push anything you'll need. It can't start again until " +
      dayAndTime(Date.UTC(2027, 0, 1)) +
      ".",
  );
  deepStrictEqual(words.link, {
    text: "See the limit",
    href: "/settings/billing",
  });
  strictEqual(words.who, null);
});
