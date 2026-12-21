// A repository's Agents page (lib/repo/at-work-words.ts): what's on it, and what an open one changes.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  A_DAY,
  changed,
  doneOf,
  ownersOf,
  SAID_SHOWN,
  saidFirst,
  stillHere,
  listMoved,
} from "../src/lib/repo/at-work-words.ts";
import { agentsNamed, statusParts } from "../src/lib/status-refs.ts";

const NOW = 1_000 * A_DAY;

void test("words stay with their agent's name, and go when it's retired, revoked or unknown", () => {
  const agent = (login: string, retiredAt?: number, revoked = false) => ({
    login,
    retiredAt,
    revoked,
  });
  const agents = new Map([
    [1, agent("harbor/ada")],
    [2, agent("harbor/gone", NOW)],
    [3, agent("harbor/stopped", undefined, true)],
    [5, agent("mara/bo")],
  ]);
  const said = [5, 2, 3, 4, 1].map((agentId) => ({ agentId }));
  assert.deepEqual(
    stillHere(said, agents).map((x) => [x.said.agentId, x.login]),
    [
      [5, "mara/bo"],
      [1, "harbor/ada"],
    ],
  );
});

const ago = (ms: number) => ({ at: NOW - ms });

void test("what was finished today; the latest where nothing was", () => {
  const old = [ago(A_DAY * 2), ago(A_DAY * 3)];
  assert.deepEqual(doneOf([ago(30), ago(90), ...old], NOW), {
    done: [ago(30), ago(90)],
    today: true,
  });
  assert.deepEqual(doneOf(old, NOW), { done: old, today: false });
  assert.deepEqual(doneOf([], NOW), { done: [], today: false });
});

void test("the first agents, and the rest only where a press brings a few", () => {
  assert.equal(saidFirst(3), 3);
  assert.equal(saidFirst(SAID_SHOWN + 2), SAID_SHOWN + 2);
  assert.equal(saidFirst(54), SAID_SHOWN);
});

void test("each owner once, whatever the case of its name", () => {
  assert.deepEqual(ownersOf(["harbor/a", "mara/b", "Harbor/c"]), [
    "Harbor",
    "mara",
  ]);
});

void test("an open page: new words wait, words taken back go at once", () => {
  const shown = [
    { agent: "a", at: 30 },
    { agent: "b", at: 20 },
    { agent: "c", at: 10 },
  ];
  assert.deepEqual(changed(shown, shown), { gone: [], back: [], fresh: [] });
  assert.deepEqual(
    changed(shown, [
      { agent: "c", at: 50 },
      { agent: "d", at: 60 },
      { agent: "a", at: 5 },
    ]),
    { gone: ["b"], back: ["a"], fresh: ["d", "c"] },
  );
});

void test("an agent the words mention is a link only where there's one to open", () => {
  const text =
    "Thanks @harbor/Receipts, @mara and @harbor/nobody, and @harbor/receipts";
  assert.deepEqual(agentsNamed(text), ["harbor/Receipts", "harbor/nobody"]);
  const href = (login: string) =>
    login.toLowerCase() === "harbor/receipts" ? `/agents/${login}` : undefined;
  const parts = statusParts(text, null, new Map(), href);
  assert.deepEqual(
    parts.flatMap((p) => p.href ?? []),
    ["/agents/harbor/Receipts", "/mara", "/agents/harbor/receipts"],
  );
  assert.equal(parts.map((p) => p.text).join(""), text);
});

void test("an open page reads itself again only when the list has other statuses", () => {
  const rows = [
    { agent: "mara/a", at: Date.UTC(2026, 11, 3) },
    { agent: "mara/b", at: 20 },
  ];
  const one = (login: string, at: number) => ({
    agent: { id: 1, login },
    at: new Date(at).toISOString(),
    text: "On it",
  });
  const same = [one("mara/b", 20), one("mara/a", Date.UTC(2026, 11, 3))];
  assert.equal(listMoved(rows, same), false);
  assert.equal(listMoved(rows, same.slice(1)), true);
  assert.equal(listMoved(rows, [same[0], one("mara/a", 5)]), true);
  assert.equal(listMoved(rows, [same[0], one("mara/c", 5)]), true);
  assert.equal(listMoved([], []), false);
  for (const odd of [null, {}, [null, 3], [{}, {}]])
    assert.equal(listMoved(rows, odd), true);
});
