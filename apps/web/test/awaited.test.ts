import assert from "node:assert/strict";
import { test } from "node:test";
import {
  awaitedIds,
  awaitedWords,
  questionsTo,
  wroteSince,
  type AwaitedStands,
} from "../src/lib/account/awaited.ts";
import {
  restOnceDone,
  restWords,
  type RestRead,
  type RestWhat,
} from "../src/lib/account/rest-words.ts";

const LEAD = 2 ** 40 + 7;
const what = (o: Partial<RestWhat> = {}): RestWhat => ({
  on: "review",
  account: LEAD,
  repoId: null,
  thing: null,
  ...o,
});
const rest = (...of: readonly RestWhat[]): RestRead => ({
  as: "waiting",
  on: of.map((w) => w.on),
  at: 1,
  wakeAt: null,
  what: of,
});
const stands = (o: Partial<AwaitedStands>): AwaitedStands => ({
  is: "resting",
  since: null,
  cause: null,
  forYou: false,
  ...o,
});
const said = (o: Partial<AwaitedStands>): string => {
  const w = awaitedWords(stands(o));
  return w === null
    ? ""
    : w.says + (w.at === null ? "" : ` for ${String(w.at)}`) + w.then;
};

void test("a page asks only after the agents that the wait is still for (githost#1148)", () => {
  assert.deepEqual(awaitedIds(rest(what(), what({ on: "message" }))), [LEAD]);
  // A person, and an agent that has written back.
  assert.deepEqual(awaitedIds(rest(what({ account: 7 }))), []);
  assert.deepEqual(awaitedIds(rest(what({ answeredAt: 5 }))), []);
  assert.deepEqual(awaitedIds({ ...rest(what()), as: "idle" }), []);
  assert.deepEqual(awaitedIds(null), []);
});

void test("it says whether whoever an agent waits for is at work, resting, or can't go on (githost#1148)", () => {
  assert.equal(said({ is: "working", since: 3 }), "is at work");
  assert.equal(said({ since: 3 }), "has been resting for 3");
  assert.equal(said({ is: "waiting", since: 3 }), "has been waiting too for 3");
  // Its turn is over, and a command it started works on (githost#1178).
  const left = (kind: "command" | "watch", count = 1) =>
    said({
      is: "waiting",
      since: 3,
      waits: { started: { kind, count, since: 3 } },
    });
  assert.equal(left("command"), "is running a command");
  assert.equal(left("command", 2), "is running commands");
  assert.equal(left("watch"), "has been waiting too for 3");
  assert.equal(said({ is: "asking", forYou: true }), "is waiting for you");
  // It asked the reader something and went on.
  assert.equal(said({ is: "working", forYou: true }), "is at work");
  assert.equal(
    said({ is: "stuck", cause: "budget" }),
    "is out of budget, so this won't move until it has more",
  );
  // Over, it takes somebody to start it: it isn't resting (githost#1144).
  assert.equal(
    said({ is: "ended", since: 3 }),
    "isn't running, so this won't move until somebody starts it",
  );
  assert.equal(said({ is: "unavailable" }), "");
  // Only what takes somebody stands out.
  const held = (o: Partial<AwaitedStands>) => awaitedWords(stands(o))?.held;
  assert.equal(held({ is: "working" }), false);
  assert.equal(held({ since: 3 }), false);
  assert.equal(held({ is: "goes-on" }), false);
  assert.equal(held({ is: "asking", forYou: true }), true);
  assert.equal(held({ is: "stopped" }), true);
  assert.equal(held({ is: "stuck", cause: "budget" }), true);
});

void test("where the reader isn't told how it stands, the page reads as it did", () => {
  const who = (id: number) =>
    id === LEAD
      ? { login: "harbor/lead", href: "/agents/harbor/lead" }
      : undefined;
  const clause = (now?: (id: number) => AwaitedStands | undefined) => {
    const w = restWords(
      rest(what()),
      who,
      () => undefined,
      now === undefined ? {} : { stands: now },
    );
    return w?.kind === "waiting" ? w.clauses[0] : undefined;
  };
  assert.equal(clause()?.awaited, null);
  assert.equal(clause(() => undefined)?.awaited, null);
  assert.equal(
    clause(() => stands({ is: "working" }))?.awaited?.login,
    "harbor/lead",
  );
});

void test("what it asked whoever it waits for is quoted: the newest, and never the reader's own", () => {
  const sent = (
    toId: number,
    text: string,
    question: string | null = "m1",
  ) => ({
    kind: "message",
    toId,
    text,
    question,
  });
  const asked = questionsTo(
    [
      sent(LEAD, "Pushed the table.", null),
      sent(LEAD, "Hello.\n\nOne page a month, or one a year?"),
      sent(LEAD, "Which zone?"),
      sent(5, "May I?"),
      { kind: "status" },
    ],
    5,
  );
  assert.deepEqual(
    [...asked],
    [[LEAD, "Hello.\n\nOne page a month, or one a year?".replace(/\s+/g, " ")]],
  );
  const who = (id: number) => ({ login: `harbor/${String(id)}`, href: "/" });
  const clause = (on: string, words?: string) => {
    const w = restWords(rest(what({ on, asks: true })), who, () => undefined, {
      asked: () => words,
    });
    return w?.kind === "waiting" ? w.clauses[0]?.question : undefined;
  };
  assert.equal(clause("message", "Which zone?"), "Which zone?");
  assert.equal(clause("message"), null);
  // A review isn't what it asked in a message.
  assert.equal(clause("review", "Which zone?"), null);
});

void test("once somebody has written to it since it asked, nobody is told to start the other", () => {
  const mail = (fromId: number, at: number, steering = true) => ({
    kind: "message",
    direction: "received",
    fromId,
    at,
    steering,
  });
  assert.equal(wroteSince([mail(5, 20)], LEAD, 10), 5);
  // Before it asked, from the one it asked, or from somebody it doesn't answer to: none of those settles it.
  assert.equal(
    wroteSince([mail(5, 9), mail(LEAD, 20), mail(6, 20, false)], LEAD, 10),
    undefined,
  );
  const stopped = stands({ is: "stopped" });
  assert.deepEqual(awaitedWords(stopped, true), {
    says: "is stopped",
    at: null,
    then: "",
    held: false,
  });
  // That it waits for the reader is theirs to act on either way.
  const forYou = stands({ is: "asking", forYou: true });
  assert.deepEqual(awaitedWords(forYou, true), awaitedWords(forYou));
  const shown = restWords(
    rest(what({ on: "message", asks: true, at: 10 })),
    (id) => ({ login: `harbor/${String(id)}`, href: "/" }),
    () => undefined,
    {
      stands: () => stopped,
      wrote: (id, since) => wroteSince([mail(5, 20)], id, since),
    },
  );
  const clause = shown?.kind === "waiting" ? shown.clauses[0] : undefined;
  assert.equal(clause?.wrote?.text, "harbor/5");
  assert.equal(clause.awaited?.held, false);
});

void test("a question taken back isn't quoted, and one that says it's done waits for no other agent", () => {
  const shown = (o: Partial<RestWhat>) =>
    restWords(
      rest(what({ on: "message", ...o })),
      (id) => ({
        login: id === LEAD ? "harbor/lead" : "mara",
        href: "/",
      }),
      () => undefined,
      { stands: () => stands({ is: "stopped" }), asked: () => "Which zone?" },
    );
  const first = (r: ReturnType<typeof shown>) =>
    r?.kind === "waiting" ? r.clauses[0] : undefined;
  // Its last word to the other, which asks nothing: how that one is, and nothing that has to be done.
  const told = first(shown({}));
  assert.deepEqual([told?.question, told?.awaited?.then], [null, ""]);
  const asked = shown({ asks: true });
  assert.equal(first(asked)?.question, "Which zone?");
  assert.equal(first(restOnceDone(asked)), undefined);
  assert.equal(
    first(restOnceDone(shown({ asks: true, account: 5 })))?.from?.text,
    "mara",
  );
});
