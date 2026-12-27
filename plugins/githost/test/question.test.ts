// Claude Code's "may I run this?" answered from githost (githost/githost#841): what's sent, what an answer does,
// and that nothing but a yes to exactly what was shown is ever a yes.
//
//   node --test plugins/githost/test/question.test.ts

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  answersLine,
  allowedHint,
  type Goes,
  hidOnlyNames,
  type QuestionDock,
  type Hook,
  type Host,
  type QuestionEnd,
  Questions,
  Refused,
  register,
  repliedTo,
  saidNo,
} from "../hooks/register.ts";
import { bareHost } from "./stub.ts";

const sha = (t: string) => createHash("sha256").update(t).digest("hex");
/** The digests under way: they're worked out off the thread, so a busy machine can take any time over one. */
const digests = new Set<Promise<ArrayBuffer>>();
const digest = crypto.subtle.digest.bind(crypto.subtle);
crypto.subtle.digest = (algorithm, data) => {
  const one = digest(algorithm, data);
  digests.add(one);
  return one.finally(() => digests.delete(one));
};
/** Lets what's under way finish: each digest, and the turns that what follows it takes. */
const settled = async (): Promise<void> => {
  for (let n = 0; n < 20; n++) {
    await Promise.all(digests);
    await new Promise((r) => setImmediate(r));
  }
};

interface Answer {
  allow: boolean;
  digest: string;
  words?: string;
  /** With these it's a reply, to a question of the agent's own. */
  replies?: unknown;
}

/** A githost that keeps questions, and Claude Code's masking as `mask`. */
function githost(
  goes: Goes | (() => Goes) = { rule: "clear", shared: true },
  mask: (t: string) => string = (t) => t,
  on = true,
) {
  const opened: Record<string, unknown>[] = [];
  const answers = new Map<string, Answer>();
  const over: [string, QuestionEnd][] = [];
  /** `offAfter`: its person turns it off once it has been read this often. */
  const choice = {
    ...{ on, older: false, offAfter: Infinity },
    /** The same command is allowed in another folder: what runs it there. */
    run: undefined as string | undefined,
    part: false,
  };
  /** The yeses that wait, by their questions, and each step that came for one. */
  const yeses: string[] = [];
  const used: Record<string, unknown>[] = [];
  /** `ended`: a yes that waits is over by the time a step comes for it. `first`: what happens just as one does. */
  const use = { ended: false, first: (): void => undefined };
  const down = {
    ...{ open: 0, take: 0, use: 0, over: 0, refuse: false, starting: 0 },
    /** So many comings for a yes find that githost hasn't heard yet that the session is at work. */
    waking: 0,
    /** What happens here just as githost is asked. */
    asking: (): void => undefined,
    /** What the next asking of githost hangs on. */
    hang: undefined as Promise<void> | undefined,
  };
  /** How the steps allowed on githost went. */
  const went: [string, string, string][] = [];
  /** Questions githost still has: the same step asked again answers with the same id. */
  const kept = new Map<unknown, string>();
  const dock: QuestionDock = {
    goes: async () => (typeof goes === "function" ? goes() : goes),
    isOn: async () => choice.on && choice.offAfter-- > 1,
    open: async (args) => {
      down.asking();
      const { hang } = down;
      down.hang = undefined;
      await hang;
      if (down.open-- > 0) throw new Error("unreachable");
      if (down.refuse) throw new Refused("no", 409);
      if (down.starting-- > 0)
        throw new Refused("isn't at work", 409, "not-running");
      if (args["held"] === false && !choice.older) {
        opened.push(args);
        if (choice.run !== undefined)
          return {
            id: "y1",
            held: false,
            allowed: false,
            run: choice.run,
            folder: "/srv/harbor",
            settings: [],
            part: choice.part,
          };
        return { id: "n1", held: false, allowed: yeses.length > 0 };
      }
      if (args["points"] === true && choice.run !== undefined) {
        opened.push(args);
        return {
          ...{ moved: false, id: "y1", held: true, allowed: false },
          ...{ run: choice.run, folder: "/srv/harbor", settings: [] },
          part: choice.part,
        };
      }
      if (args["uses"] === true && yeses[0] !== undefined)
        return { moved: false, id: yeses[0], held: true, allowed: true };
      const same = kept.get(args["step"]);
      if (same !== undefined) return { moved: false, id: same };
      opened.push(args);
      const id = `q${String(opened.length)}`;
      kept.set(args["step"], id);
      return { moved: false, id };
    },
    use: async (args) => {
      used.push(args);
      if (down.use-- > 0) throw new Error("unreachable");
      if (down.waking-- > 0)
        throw new Refused("isn't at work", 409, "not-running");
      use.first();
      if (use.ended) yeses.length = 0;
      const yes = yeses.shift();
      return { yes: yes === undefined ? null : { id: yes } };
    },
    take: async (q) => {
      if (down.take-- > 0) throw new Error("unreachable");
      const a = answers.get(q);
      return a === undefined
        ? { answer: null }
        : {
            answer: {
              answer:
                a.replies !== undefined ? "reply" : a.allow ? "yes" : "no",
              replies: a.replies ?? null,
              words: a.words ?? null,
              digest: a.digest,
            },
          };
    },
    over: async (q, how, result) => {
      if (down.over-- > 0) throw new Error("unreachable");
      if (yeses[0] === q) yeses.shift();
      // A githost from before a result was said refuses the word, and has heard how it ended already.
      if (result !== undefined && choice.older) throw new Refused("no", 400);
      return result === undefined
        ? over.push([q, how])
        : went.push([q, how, result]);
    },
    redact: async (t) => mask(t),
    sleep: async () => undefined,
  };
  const questions = new Questions(dock);
  /** A step that asks, as Claude Code's events come, and the hook's wait. */
  const step = (
    id: string,
    input: Record<string, unknown>,
    {
      asks = true,
      tool = "Bash",
      helper = undefined as string | undefined,
      /** How long the terminal has had it by the time the plugin comes to it. */
      shownFor = 0,
    } = {},
  ) => {
    questions.began(id, tool, helper, { ...input, tool, tool_use_id: id });
    questions.checked(id, asks, input);
    return questions.ask(tool, helper, input, "/w", Date.now() - shownFor);
  };
  const answer = (q: string, a: Partial<Answer> & { allow: boolean }) => {
    const n = Number(q.slice(1)) - 1;
    answers.set(q, { digest: String(opened[n]?.digest), ...a });
    questions.answered();
  };
  return {
    ...{ questions, opened, kept, over, down, choice, step, answer },
    ...{ yeses, used, use, went },
  };
}

/** Whether a wait is still going. */
const waits = async (p: Promise<unknown>): Promise<boolean> => {
  await settled();
  const still = Symbol("still");
  return (await Promise.race([p, Promise.resolve(still)])) === still;
};

void test("a yes on githost allows the step, once it's exactly what was shown", async () => {
  const g = githost();
  const input = { command: "pnpm deploy", description: "Ship it", timeout: 9 };
  const held = g.step("t1", input);
  assert.equal(await waits(held), true);
  assert.deepEqual(g.opened, [
    {
      step: "t1",
      tool: "Bash",
      input: JSON.stringify(input),
      digest: sha(JSON.stringify(input)),
      folder: "/w",
      points: true,
      uses: true,
    },
  ]);
  g.answer("q1", { allow: true });
  assert.deepEqual(await held, { behavior: "allow" });
  // Said only once Claude Code has started it.
  assert.deepEqual(g.over, []);
  g.questions.ran("t1");
  g.questions.ended("t1", undefined);
  await settled();
  assert.deepEqual(g.over, [["q1", "allowed"]]);
});

void test("a yes given to other words is no yes: the terminal keeps the question", async () => {
  const g = githost();
  const held = g.step("t1", { command: "rm -rf build" });
  await settled();
  g.answer("q1", { allow: true, digest: sha("something else") });
  assert.equal(await held, undefined);
});

void test("a no carries the person's words, and is said to be a refusal only once the step ended with it", async () => {
  const g = githost();
  const held = g.step("t1", { command: "x" });
  await settled();
  g.answer("q1", { allow: false, words: "Use the test database." });
  assert.deepEqual(await held, {
    behavior: "deny",
    message:
      "Your person said no to this on githost, so none of it was done. They wrote:\nUse the test database.",
  });
  await settled();
  assert.deepEqual(g.over, []);
  g.questions.ended("t1", undefined);
  await settled();
  assert.deepEqual(g.over, [["q1", "refused"]]);
  const bare = g.step("t2", { command: "x" });
  await settled();
  g.answer("q2", { allow: false });
  assert.match(JSON.stringify(await bare), /Your person said no to this/);
});

void test("an answer in the terminal ends the wait, and githost hears which it was", async () => {
  const g = githost();
  // One after the other: githost names them in the order they reach it.
  const yes = g.step("t1", { command: "a" });
  await settled();
  const no = g.step("t2", { command: "b" });
  await settled();
  g.questions.ran("t1");
  g.questions.ended("t2", undefined);
  assert.equal(await yes, undefined);
  assert.equal(await no, undefined);
  await settled();
  assert.deepEqual(g.over, [
    ["q1", "allowed_there"],
    ["q2", "refused_there"],
  ]);
  // A no from githost that comes after a yes there is never taken for a refusal.
  g.answer("q1", { allow: false });
  g.questions.ended("t1", undefined);
  await settled();
  assert.equal(g.over.length, 2);
});

void test("a no taken as the terminal said yes is told as what happened: it ran", async () => {
  const g = githost();
  const held = g.step("t1", { command: "a" });
  await settled();
  g.answer("q1", { allow: false });
  await held;
  g.questions.ran("t1");
  await settled();
  assert.deepEqual(g.over, [["q1", "allowed_there"]]);
});

void test("two helpers' questions each get their own answer", async () => {
  const g = githost();
  const a = g.step("t1", { command: "a" }, { helper: "h1" });
  await settled();
  const b = g.step("t2", { command: "b" }, { helper: "h2" });
  await settled();
  assert.deepEqual(
    g.opened.map((q) => q.helper),
    ["h1", "h2"],
  );
  g.answer("q2", { allow: true });
  assert.deepEqual(await b, { behavior: "allow" });
  assert.equal(await waits(a), true);
  g.answer("q1", { allow: false, words: "no" });
  assert.deepEqual(await a, { behavior: "deny", message: saidNo("no") });
});

void test("nothing is sent where nobody can be asked, nor where what's said may not leave the computer", async () => {
  // `claude -p`: PermissionRequest comes, though no person could be asked.
  const g = githost();
  assert.equal(
    await g.step("t1", { command: "x" }, { asks: false }),
    undefined,
  );
  // A question for a step Claude Code never began here.
  assert.equal(
    await g.questions.ask(
      "Bash",
      undefined,
      { command: "y" },
      "/w",
      Date.now(),
    ),
    undefined,
  );
  assert.deepEqual(g.opened, []);
  // Not known yet whether its person shares the conversation.
  for (const rule of ["clear", "held", "unknown"] as const) {
    const h = githost({ rule, shared: undefined });
    assert.equal(await h.step("t1", { command: "x" }), undefined);
    assert.deepEqual(h.opened, []);
  }
});

void test("a conversation its person hasn't shared: githost hears only that something is asked, again after it was away, and allows nothing (githost#1005)", async () => {
  for (const rule of ["clear", "held", "unknown"] as const) {
    const g = githost({ rule, shared: false });
    const held = g.step("t1", { command: "cat secret-plan" }, { helper: "h1" });
    assert.equal(await waits(held), true);
    const bare = {
      step: "t1",
      tool: "",
      input: "",
      digest: sha(""),
      hidden: "unshared",
    };
    assert.deepEqual(g.opened, [bare]);
    // githost gave it up meanwhile.
    g.kept.clear();
    g.questions.back();
    assert.equal(await waits(held), true);
    assert.deepEqual(g.opened, [bare, bare]);
    g.answer("q2", { allow: true });
    assert.equal(await held, undefined);
    assert.deepEqual(g.over, [["q2", "only_there"]]);
  }
  // A githost that doesn't know the word says no once, and the terminal has the question as ever.
  const older = githost({ rule: "clear", shared: false });
  older.down.refuse = true;
  assert.equal(await waits(older.step("t1", { command: "ls" })), true);
  assert.deepEqual(older.opened, []);
});

void test("kept here by a data rule, or by nobody saying whether one applies: githost hears only that, and allows nothing", async () => {
  for (const [rule, hidden] of [
    ["held", "rule"],
    ["unknown", "unsaid"],
  ] as const) {
    const g = githost({ rule, shared: true });
    const held = g.step("t1", { command: "cat secret-plan" }, { helper: "h1" });
    assert.equal(await waits(held), true);
    // Not the tool, the folder or the helper either.
    assert.deepEqual(g.opened, [
      { step: "t1", tool: "", input: "", digest: sha(""), hidden },
    ]);
    g.answer("q1", { allow: true });
    assert.equal(await held, undefined);
    assert.deepEqual(g.over, [["q1", "only_there"]]);
  }
});

void test("not known yet whether it may go, as a session begins: it goes once that's known, and not before", async () => {
  for (const [first, then] of [
    [
      { rule: "unknown", shared: true },
      { rule: "clear", shared: true },
    ],
    [
      { rule: "clear", shared: undefined },
      { rule: "clear", shared: true },
    ],
  ] as const) {
    let asked = 0;
    const g = githost(() => (++asked < 4 ? first : then));
    const held = g.step("t1", { command: "ls" });
    assert.equal(await waits(held), true);
    assert.deepEqual([asked >= 4, g.opened.length], [true, 1]);
    g.answer("q1", { allow: true });
    assert.deepEqual(await held, { behavior: "allow" });
  }
  // Known to be under a rule, it isn't asked about again.
  let asked = 0;
  const g = githost(() =>
    ++asked === 1
      ? { rule: "unknown", shared: true }
      : { rule: "held", shared: true },
  );
  assert.equal(await waits(g.step("t1", { command: "ls" })), true);
  assert.deepEqual([asked, g.opened.map((o) => o["hidden"])], [2, ["rule"]]);
});

void test("what's masked or too long is never allowed from githost, whatever it answers", async () => {
  const hide = (t: string) => t.replaceAll("hunter2", "[REDACTED]");
  const g = githost({ rule: "clear", shared: true }, hide);
  const held = g.step("t1", { command: "login --password hunter2" });
  await settled();
  const sent = JSON.stringify({ command: "login --password [REDACTED]" });
  assert.equal(g.opened[0]!.hidden, "masked");
  assert.equal(g.opened[0]!.input, sent);
  // Of what was sent: one of the true command would let its holder test guesses at the secret.
  assert.equal(g.opened[0]!.digest, sha(sent));
  g.answer("q1", { allow: true });
  assert.equal(await held, undefined);
  const long = g.step("t2", { command: "é".repeat(50_000) });
  await settled();
  assert.equal(g.opened[1]!.hidden, "long");
  assert.equal(g.opened[1]!.input, "");
  g.answer("q2", { allow: true });
  assert.equal(await long, undefined);
});

void test("a variable's name isn't a secret, and what could be one is", () => {
  const masked = (t: string, ...hide: string[]) =>
    hidOnlyNames(
      t,
      hide.reduce((x, h) => x.replace(h, "[REDACTED]"), t),
    );
  assert.equal(
    masked('curl -H "Authorization: Bearer $TOKEN" u', 'Bearer $TOKEN"'),
    true,
  );
  assert.equal(masked("A=${TOKEN} B=$X run", "${TOKEN}", "$X"), true);
  assert.equal(masked("A=${TOKEN:-abc123} run", "${TOKEN:-abc123}"), false);
  assert.equal(masked("A=$TOKEN P=hunter2 run", "$TOKEN", "hunter2"), false);
  assert.equal(masked("P='$ecret' run", "'$ecret'"), false);
  assert.equal(masked("P=$(cat key) run", "$(cat key)"), false);
  assert.equal(hidOnlyNames("nothing hidden", "nothing hidden"), false);
  assert.equal(hidOnlyNames("abc", "[REDACTED] else"), false);
});

void test("githost out of reach is tried again; its no leaves the question to the terminal", async () => {
  const g = githost();
  g.down.open = 2;
  g.down.take = 2;
  const held = g.step("t1", { command: "x" });
  await settled();
  assert.equal(g.opened.length, 1);
  g.answer("q1", { allow: true });
  assert.deepEqual(await held, { behavior: "allow" });
  g.down.refuse = true;
  const other = g.step("t2", { command: "y" });
  assert.equal(await waits(other), true);
  assert.equal(g.opened.length, 1);
});

void test("a question asked before githost has the session at work is told once it does", async () => {
  const g = githost();
  // Longer than githost is given while it's out of reach.
  g.down.starting = 12;
  const held = g.step("t1", { command: "x" });
  assert.equal(await waits(held), true);
  assert.equal(g.opened.length, 1);
  g.answer("q1", { allow: true });
  assert.deepEqual(await held, { behavior: "allow" });
  // Turned off here between two tries: its words don't go any more.
  const off = githost();
  off.down.starting = 1;
  off.choice.offAfter = 2;
  const stays = off.step("t1", { command: "x" });
  assert.equal(await waits(stays), true);
  assert.deepEqual([off.down.starting, off.opened], [0, []]);
  // One that's over meanwhile isn't told of.
  const gone = githost();
  gone.down.starting = Infinity;
  void gone.step("t1", { command: "x" });
  gone.questions.ended("t1", undefined);
  await settled();
  assert.deepEqual(gone.opened, []);
});

void test("a question githost gave up while the computer slept is asked again once it's back", async () => {
  const g = githost();
  const held = g.step("t1", { command: "pnpm deploy" });
  await settled();
  // Out of reach for a moment: the same question still stands.
  g.questions.back();
  await settled();
  assert.equal(g.opened.length, 1);
  // Out for long: githost ended it, and has the same words as a new one.
  g.kept.clear();
  g.questions.back();
  assert.equal(await waits(held), true);
  // Its person is looking at it: nothing they've allowed nearly like it closes it now.
  const { points, ...asked } = g.opened[0] ?? {};
  assert.equal(points, true);
  assert.deepEqual(g.opened[1], asked);
  g.answer("q2", { allow: true });
  assert.deepEqual(await held, { behavior: "allow" });
  g.questions.ran("t1");
  await settled();
  assert.deepEqual(g.over, [["q2", "allowed"]]);
  // Answered here: nothing's asked again.
  g.kept.clear();
  g.questions.back();
  await settled();
  assert.equal(g.opened.length, 2);
});

void test("a question asked while githost couldn't be reached gets there once it can", async () => {
  const g = githost();
  g.down.open = 6;
  const held = g.step("t1", { command: "pnpm deploy" });
  assert.equal(await waits(held), true);
  assert.equal(g.opened.length, 0);
  g.down.open = 0;
  g.questions.back();
  await settled();
  g.answer("q1", { allow: true });
  assert.deepEqual(await held, { behavior: "allow" });
});

void test("turned off while the computer was away, its words aren't sent again", async () => {
  const g = githost();
  const held = g.step("t1", { command: "pnpm deploy" });
  await settled();
  g.kept.clear();
  g.choice.on = false;
  g.questions.back();
  assert.equal(await waits(held), true);
  assert.equal(g.opened.length, 1);
});

void test("word of an answer that comes before the question's id is kept", async () => {
  const g = githost();
  const held = g.step("t1", { command: "x" });
  g.answer("q1", { allow: false, words: "no" });
  assert.deepEqual(await held, { behavior: "deny", message: saidNo("no") });
});

void test("a hook that can't go on holding says that only the terminal can answer", async () => {
  const g = githost();
  void g.step("t1", { command: "x" });
  await settled();
  g.questions.dropped("Bash", undefined, { command: "x" });
  await settled();
  assert.deepEqual(g.over, [["q1", "only_there"]]);
});

void test("turned off, githost has only that something is asked, and no answer of its counts", async () => {
  const g = githost(undefined, undefined, false);
  const held = g.step("t1", { command: "rm -rf build" });
  await settled();
  assert.deepEqual(g.opened, [
    {
      step: "t1",
      tool: "Bash",
      input: "",
      digest: sha(""),
      hidden: "off",
      folder: "/w",
    },
  ]);
  g.answer("q1", { allow: true });
  assert.equal(await held, undefined);
  const no = g.step("t2", { command: "x" });
  await settled();
  g.answer("q2", { allow: false, words: "no" });
  assert.equal(await no, undefined);
});

void test("Claude Code letting go of the hook is a no there", async () => {
  const g = githost();
  const held = g.step("t1", { command: "x" });
  await settled();
  g.questions.refusedThere("Bash", undefined, { command: "x" });
  assert.equal(await held, undefined);
  await settled();
  assert.deepEqual(g.over, [["q1", "refused_there"]]);
});

void test("only its person, typing at this computer, turns it on or off", async () => {
  let choose: Hook | undefined;
  register((event: string, a: unknown, b?: unknown): void => {
    if (event === "command.run") choose = (b ?? a) as Hook;
  });
  const store = new Map<string, unknown>();
  const env = new Map<string, string>();
  const asked: unknown[] = [];
  let reachable = false;
  const bare = bareHost();
  const $: Host = {
    ...bare,
    env: { get: async (n) => env.get(n) },
    // Time doesn't pass, so no call runs out of it.
    clock: { ...bare.clock, sleep: () => new Promise(() => undefined) },
    mcp: {
      ...bare.mcp,
      call: async (_server, _tool, args) => {
        asked.push(args);
        if (!reachable) throw new Error("unreachable");
        return {
          isError: false,
          content: [{ type: "text", text: JSON.stringify({ runner: true }) }],
        };
      },
    },
    store: {
      ...bare.store,
      get: async (k) => store.get(k),
      set: async (k, v) => void store.set(k, v),
    },
  };
  const run = async (args: string, kind = "composer"): Promise<string> => {
    const r = await choose?.(
      $,
      { args, origin: { kind } },
      async () => undefined,
    );
    return (r as { text: string }).text;
  };
  // A window somebody opened: off.
  assert.match(await run(""), /^Off:/);
  for (const kind of ["plugin", "sdk", "bridge", "task-notification"])
    assert.match(await run("on", kind), /^Only you can change this/);
  assert.match(await run(""), /^Off:/);
  assert.match(await run("on"), /^On:/);
  assert.match(await run("off"), /^Off:/);
  assert.match(await run("yes"), /^Type \/githost-answers on/);
  // A variable isn't enough: githost says whether a runner started the session. Then it's on, until its person says no.
  store.clear();
  assert.deepEqual(asked, []);
  env.set("GITHOST_SESSION", "1");
  assert.match(await run(""), /^Off:/);
  reachable = true;
  assert.match(await run(""), /^On:/);
  assert.match(await run(""), /^On:/);
  assert.deepEqual(asked, [{ here: true }, { here: true }]);
  assert.match(await run("off"), /^Off:/);
});

void test("the command says On without a but only where a question here can be answered on githost", () => {
  assert.match(answersLine(true, undefined), /^On: /);
  assert.match(answersLine(false, undefined), /^Off: .*githost-answers on\./);
  for (const on of [true, false]) {
    assert.match(answersLine(on, "person"), /^Not in this window: .*as you/);
    assert.match(answersLine(on, "unshared"), /sharing .*Settings › Computers/);
    const page = "https://githost.example/settings/runners/computers/m1";
    assert.ok(answersLine(on, "unshared", page).includes(`: ${page}. `));
    assert.match(answersLine(on, "rule"), /not .*data rule/);
  }
});

void test("turned off while a question waits, a yes from githost no longer counts", async () => {
  const g = githost();
  const held = g.step("t1", { command: "x" });
  await settled();
  g.choice.on = false;
  g.answer("q1", { allow: true });
  assert.equal(await held, undefined);
  await settled();
  assert.deepEqual(g.over, [["q1", "only_there"]]);
});

/** A question of the agent's own (githost/githost#948), as Claude Code gives it. */
const DATABASE = {
  questions: [
    {
      question: "Which database?",
      header: "Database",
      multiSelect: false,
      options: [
        { label: "Postgres (Recommended)", description: "key is s3cret" },
        { label: "SQLite", description: "one file" },
      ],
    },
  ],
};
const OWN = { tool: "AskUserQuestion" };
const POSTGRES = { "Which database?": "Postgres (Recommended)" };

void test("a reply to the agent's own question goes back as Claude Code's dialog gives it, a part masked or not", async () => {
  const g = githost(undefined, (t) => t.replace("s3cret", "[REDACTED]"));
  const held = g.step("t1", DATABASE, OWN);
  await settled();
  assert.equal(g.opened[0]?.hidden, "masked");
  assert.doesNotMatch(JSON.stringify(g.opened), /s3cret/);
  g.answer("q1", {
    allow: false,
    replies: [{ picked: [0], words: "On the small machine." }],
  });
  const given = {
    ...DATABASE,
    answers: POSTGRES,
    annotations: { "Which database?": { notes: "On the small machine." } },
  };
  assert.deepEqual(await held, { behavior: "allow", updatedInput: given });
  await settled();
  assert.deepEqual(g.over, [], "not said before Claude Code has gone on");
  g.questions.ended("t1", { result: given });
  await settled();
  assert.deepEqual(g.over, [["q1", "allowed"]]);
});

void test("answered at the terminal just as a reply was taken: what Claude Code went on with is what's said", async () => {
  const ends: [unknown, QuestionEnd][] = [
    [{ result: { answers: { "Which database?": "SQLite" } } }, "allowed_there"],
    // The same choice, without the note the person wrote on githost.
    [{ result: { answers: POSTGRES, annotations: {} } }, "allowed_there"],
    [{ isError: true, text: "The user doesn't want to" }, "refused_there"],
    [undefined, "refused_there"],
  ];
  for (const [done, how] of ends) {
    const g = githost();
    const held = g.step("t1", DATABASE, OWN);
    await settled();
    g.answer("q1", { allow: false, replies: [{ picked: [0], words: "Yes" }] });
    await held;
    g.questions.ended("t1", done);
    await settled();
    assert.deepEqual(g.over, [["q1", how]]);
  }
});

void test("what isn't an answer to the agent's own question leaves it at the terminal", async () => {
  const wrong: Partial<Answer>[] = [
    { allow: true },
    { replies: "[]" },
    { replies: [] },
    { replies: [{ picked: [2], words: null }] },
    { replies: [{ picked: [], words: null }] },
    { replies: [{ picked: [0], words: null }], digest: sha("other words") },
  ];
  for (const a of wrong) {
    const g = githost();
    const held = g.step("t1", DATABASE, OWN);
    await settled();
    g.answer("q1", { allow: false, ...a });
    assert.equal(await held, undefined, JSON.stringify(a));
    await settled();
    assert.deepEqual(g.over, [["q1", "only_there"]], JSON.stringify(a));
  }
  // Nor does a reply let a command run.
  const g = githost();
  const held = g.step("t1", { command: "x" });
  await settled();
  g.answer("q1", { allow: false, replies: [{ picked: [0], words: null }] });
  assert.equal(await held, undefined);
});

void test("several choices are joined as Claude Code joins them, and words alone are the answer", () => {
  const q = (question: string) => ({
    question,
    options: [{ label: "East" }, { label: "North" }, { label: "West" }],
  });
  const input = { questions: [q("Where?"), q("Where else?")] };
  assert.deepEqual(
    repliedTo(input, [
      { picked: [0, 2], words: undefined },
      { picked: [], words: "Nowhere" },
    ]),
    { ...input, answers: { "Where?": "East, West", "Where else?": "Nowhere" } },
  );
});

void test("a yes that waited for the step, given while its computer slept, allows it with nobody asked again", async () => {
  const g = githost();
  g.yeses.push("y1");
  const input = { command: "pnpm build" };
  assert.deepEqual(await g.step("t1", input), { behavior: "allow" });
  assert.deepEqual(g.opened, []);
  assert.deepEqual(g.used, [
    { step: "t1", tool: "Bash", input: JSON.stringify(input), folder: "/w" },
  ]);
  g.questions.ran("t1");
  g.questions.ended("t1", {});
  await settled();
  assert.deepEqual(g.over, [["y1", "allowed"]]);
  // Once: the next is asked about.
  const next = g.step("t2", input);
  assert.equal(await waits(next), true);
  assert.equal(g.opened.length, 1);
});

void test("a yes that waited is used by nothing where it no longer counts, and its person is asked anew", async () => {
  // It ended just before it was used.
  const g = githost();
  g.yeses.push("y1");
  const { use } = g;
  use.ended = true;
  const held = g.step("t1", { command: "pnpm build" });
  assert.equal(await waits(held), true);
  assert.equal(g.opened[0]?.["uses"], false);
  // Turned off here since it was given.
  const off = githost(undefined, undefined, false);
  off.yeses.push("y1");
  assert.equal(await waits(off.step("t1", { command: "x" })), true);
  assert.deepEqual([off.used, off.opened[0]?.["hidden"]], [[], "off"]);
  // Not all of it can be shown, and a question of the agent's own has nothing to allow.
  const masked = githost(undefined, (t) => t.replace("KEY", "[masked]"));
  masked.yeses.push("y1");
  void masked.step("t1", { command: "echo KEY" });
  void masked.step("t2", DATABASE, OWN);
  await settled();
  assert.deepEqual(masked.used, []);
  assert.deepEqual(
    masked.opened.map((o) => o["uses"]),
    [undefined, undefined],
  );
});

void test("answered at the terminal as a yes that waited arrives: that yes ends with it", async () => {
  // Before githost had heard of the step: it's used up all the same, and nothing ran on it.
  const g = githost();
  g.yeses.push("y1");
  const held = g.step("t1", { command: "x" });
  g.questions.refusedThere("Bash", undefined, { command: "x" });
  assert.equal(await held, undefined);
  await settled();
  assert.deepEqual([g.yeses, g.over], [[], [["y1", "not_run"]]]);
  // On its way to be used.
  const late = githost();
  late.yeses.push("y1");
  late.use.first = () => {
    late.questions.refusedThere("Bash", undefined, { command: "x" });
  };
  assert.equal(await late.step("t1", { command: "x" }), undefined);
  await settled();
  assert.deepEqual(late.over, [["y1", "not_run"]]);
  // Allowed there: it doesn't run a second time on the one from githost.
  const ran = githost();
  ran.yeses.push("y1");
  void ran.step("t1", { command: "x" });
  ran.questions.ran("t1");
  await settled();
  assert.deepEqual(ran.over, [["y1", "allowed"]]);
});

void test("a no at the terminal ends the yes that waited, however little of the question githost had heard", async () => {
  const input = { command: "x" };
  /** Refused there while githost can't be told, is told no, or doesn't have the session at work yet. */
  const cases: ((g: ReturnType<typeof githost>, no: () => void) => void)[] = [
    (g, no) => Object.assign(g.down, { open: 1, asking: no }),
    (g, no) => Object.assign(g.down, { refuse: true, asking: no }),
    (g, no) => Object.assign(g.down, { starting: 1, waking: 3, asking: no }),
    // Reached, but not for the yes.
    (g, no) => Object.assign(g.use, { first: no }),
    (g, no) => {
      Object.assign(g.down, { use: 1 });
      const asked = g.used.push.bind(g.used);
      g.used.push = (u) => {
        no();
        return asked(u);
      };
    },
  ];
  for (const [n, set] of cases.entries()) {
    const g = githost();
    g.yeses.push("y1");
    set(g, () => {
      g.questions.refusedThere("Bash", undefined, input);
    });
    assert.equal(await g.step("t1", input), undefined, String(n));
    await settled();
    assert.deepEqual(
      [g.yeses, g.over],
      [[], [["y1", "not_run"]]],
      `case ${String(n)}`,
    );
  }
  // Refused by githost first, and there afterwards.
  const g = githost();
  g.yeses.push("y1");
  g.down.refuse = true;
  const held = g.step("t1", input);
  await settled();
  g.questions.refusedThere("Bash", undefined, input);
  assert.equal(await held, undefined);
  await settled();
  assert.deepEqual(g.over, [["y1", "not_run"]]);
});

void test("until githost has heard a no at the terminal, no yes that waits is used, and it hears once it's back", async () => {
  const input = { command: "x" };
  const g = githost();
  const held = g.step("t1", input);
  await settled();
  // The laptop is offline: its question has been allowed on githost meanwhile, and is refused on the screen.
  g.down.over = Infinity;
  g.yeses.push("q1");
  g.questions.refusedThere("Bash", undefined, input);
  assert.equal(await held, undefined);
  await settled();
  assert.deepEqual([g.yeses, g.over], [["q1"], []]);
  assert.equal(await waits(g.step("t2", input)), true);
  assert.deepEqual([g.used, g.opened[1]?.["uses"]], [[], false]);
  // Back in reach: that alone ends it, and nobody is asked again for it.
  g.down.over = 0;
  g.questions.back();
  await settled();
  assert.deepEqual([g.yeses, g.over], [[], [["q1", "refused_there"]]]);
  assert.equal(g.opened.length, 2);
  void g.step("t3", { command: "y" });
  await settled();
  assert.equal(g.opened[2]?.["uses"], true);
});

void test("a no at the terminal counts from the moment it's given, while githost is still being asked", async () => {
  const input = { command: "x" };
  const g = githost();
  g.yeses.push("y1");
  let go: () => void = () => undefined;
  g.down.hang = new Promise((ok) => {
    go = ok;
  });
  const held = g.step("t1", input);
  await settled();
  g.questions.refusedThere("Bash", undefined, input);
  assert.equal(await held, undefined);
  // The agent does the same again at once.
  assert.equal(await waits(g.step("t2", input)), true);
  assert.deepEqual([g.used, g.opened[0]?.["uses"]], [[], false]);
  // The first asking came to nothing.
  g.down.open = 1;
  go();
  await settled();
  assert.deepEqual([g.yeses, g.over], [[], [["y1", "not_run"]]]);
  void g.step("t3", { command: "y" });
  await settled();
  assert.equal(g.opened[1]?.["uses"], true);
});

void test("a no given while answers from githost are off isn't undone by a yes once they're on", async () => {
  const input = { command: "x" };
  const g = githost(undefined, undefined, false);
  g.yeses.push("y1");
  const held = g.step("t1", input);
  g.questions.refusedThere("Bash", undefined, input);
  assert.equal(await held, undefined);
  await settled();
  g.choice.on = true;
  assert.equal(await waits(g.step("t2", input)), true);
  assert.deepEqual([g.used, g.opened[0]?.["uses"]], [[], false]);
});

const inW = async (): Promise<string> => "/w";

/** A step a rule asks about where nobody can be asked (githost/githost#918). */
const unheld = (
  g: ReturnType<typeof githost>,
  id: string,
  command: string,
): Promise<"yes" | "asked" | undefined> => {
  const input = { command };
  g.questions.began(id, "Bash", undefined, input);
  g.questions.checked(id, false, input);
  return g.questions.unheld(id, input, "Bash(make:*)", inW);
};

void test("nobody here to ask: the person is asked on githost, and nothing waits", async () => {
  const g = githost();
  const put: string[] = [];
  g.questions.onPut = (question) => void put.push(question);
  assert.equal(await unheld(g, "t1", "make deploy"), "asked");
  assert.equal(g.questions.isPut("t1"), true);
  // Its goal check hears which question that is (githost#1075).
  assert.deepEqual(put, ["n1"]);
  const input = JSON.stringify({ command: "make deploy" });
  assert.deepEqual(g.opened, [
    {
      ...{ step: "t1", tool: "Bash", input, digest: sha(input) },
      points: true,
      ...{ folder: "/w", held: false, rule: "Bash(make:*)" },
    },
  ]);
  g.questions.ended("t1", { deny: "no" });
  await settled();
  assert.deepEqual([g.used, g.over], [[], []]);
});

void test("a server's tool under a rule is asked about with what its server says it does, and a helper's names its helper", async () => {
  const g = githost(undefined, (t) => t.replaceAll("hunter2", "[REDACTED]"));
  const tool = "mcp__linear__create_issue";
  const input = { title: "x" };
  g.questions.unasked("t1", tool, "a1", input, "Makes an issue. hunter2");
  assert.equal(await g.questions.unheld("t1", input, tool, inW), "asked");
  assert.equal(g.opened.length, 1);
  const { reason, helper, held, rule } = g.opened[0] ?? {};
  assert.deepEqual(
    { reason, helper, held, rule },
    {
      ...{ reason: "Makes an issue. [REDACTED]", helper: "a1" },
      ...{ held: false, rule: tool },
    },
  );
  // Its yes lets one call through, which ends as allowed when the tool has finished.
  g.yeses.push("n1");
  g.questions.unasked("t2", tool, undefined, input);
  assert.equal(await g.questions.unheld("t2", input, tool, inW), "yes");
  g.questions.finished("t2", "finished");
  await settled();
  assert.deepEqual(g.over, [["n1", "allowed"]]);
});

void test("a yes that waited lets one step through, however often it's checked, and githost hears that it ran", async () => {
  const g = githost();
  g.yeses.push("n1");
  assert.equal(await unheld(g, "t1", "make deploy"), "yes");
  const input = { command: "make deploy" };
  assert.equal(
    await g.questions.unheld("t1", input, "Bash(make:*)", inW),
    "yes",
  );
  assert.equal(g.used.length, 1);
  // The same step with other words in it is another matter.
  assert.equal(
    await g.questions.unheld("t1", { command: "make rm" }, "r", inW),
    undefined,
  );
  assert.deepEqual(g.over, []);
  g.questions.ran("t1");
  g.questions.ended("t1", {});
  await settled();
  assert.deepEqual(g.over, [["n1", "allowed"]]);
  assert.equal(await unheld(g, "t2", "make deploy"), "asked");
});

void test("a yes that waited for a step that never started says so", async () => {
  const g = githost();
  g.yeses.push("n1");
  assert.equal(await unheld(g, "t1", "make deploy"), "yes");
  g.questions.ended("t1", { deny: "another plugin's" });
  await settled();
  assert.deepEqual(g.over, [["n1", "not_run"]]);
});

void test("where the person can't be asked on githost, the step is refused as it was", async () => {
  const masked = githost(undefined, (t) => t.replace("s3cret", "[REDACTED]"));
  assert.equal(await unheld(masked, "t1", "make KEY=s3cret"), undefined);
  const ruled = githost({ rule: "held", shared: true });
  assert.equal(await unheld(ruled, "t1", "make"), undefined);
  const off = githost(undefined, undefined, false);
  assert.equal(await unheld(off, "t1", "make"), undefined);
  for (const g of [masked, ruled, off])
    assert.deepEqual([g.opened, g.used], [[], []]);
  const refused = githost();
  refused.down.refuse = true;
  assert.equal(await unheld(refused, "t1", "make"), undefined);
  const away = githost();
  away.down.open = 2;
  assert.equal(await unheld(away, "t1", "make"), undefined);
  // It has only begun, and githost hears of that a moment later.
  const begun = githost();
  begun.down.starting = 3;
  assert.equal(await unheld(begun, "t1", "make"), "asked");
  // A githost from before this kept it as one that something waits on.
  const older = githost();
  older.choice.older = true;
  assert.equal(await unheld(older, "t1", "make"), undefined);
  await settled();
  assert.deepEqual(older.over, [["q1", "only_there"]]);
});

void test("a yes whose reply was lost: asked for once more by the same step, then said not to have run", async () => {
  const once = githost();
  once.yeses.push("n1");
  once.down.use = 1;
  assert.equal(await unheld(once, "t1", "make deploy"), "yes");
  assert.deepEqual(
    once.used.map((u) => u["step"]),
    ["t1", "t1"],
  );
  const lost = githost();
  lost.yeses.push("n1");
  lost.down.use = 2;
  assert.equal(await unheld(lost, "t1", "make deploy"), undefined);
  await settled();
  assert.deepEqual(lost.over, [["n1", "not_run"]]);
});

void test("a folder that can't be read leaves the step refused as it was", async () => {
  const g = githost();
  const input = { command: "make" };
  g.questions.began("t1", "Bash", undefined, input);
  const said = g.questions.unheld("t1", input, "Bash(make:*)", async () => {
    throw new Error("no folder");
  });
  assert.equal(await said, undefined);
  assert.deepEqual(g.opened, []);
});

void test("any other tool a person is asked about: its question is told, and how it ended", async () => {
  const g = githost();
  const at = (id: string, tool: string, input: Record<string, unknown>) => {
    g.questions.asksOther(id, tool, undefined, input);
    return g.questions.ask(tool, undefined, input, "/w", Date.now());
  };
  const page = { url: "https://example.com", prompt: "What is it?" };
  const there = at("t1", "WebFetch", page);
  await settled();
  assert.deepEqual(
    [g.opened[0]?.tool, g.opened[0]?.input],
    ["WebFetch", JSON.stringify(page)],
  );
  // Allowed in the terminal: heard once it has finished.
  g.questions.finished("t1", "finished");
  assert.equal(await there, undefined);
  const yes = at("t2", "WebFetch", page);
  await settled();
  g.answer("q2", { allow: true });
  assert.deepEqual(await yes, { behavior: "allow" });
  g.questions.finished("t2", "finished");
  const no = at("t3", "mcp__linear__create_issue", { title: "x" });
  await settled();
  g.answer("q3", { allow: false });
  assert.match(JSON.stringify(await no), /Your person said no to this/);
  g.questions.batchOver(["t1", "t3"]);
  const stopped = at("t4", "WebFetch", page);
  await settled();
  g.questions.refusedThere("WebFetch", undefined, page);
  assert.equal(await stopped, undefined);
  await settled();
  assert.deepEqual(g.over, [
    ["q1", "allowed_there"],
    ["q2", "allowed"],
    ["q3", "refused"],
    ["q4", "refused_there"],
  ]);
  // Only of the one its person allowed on githost: how it went.
  assert.deepEqual(g.went, [["q2", "allowed", "finished"]]);
  // Nothing of them is left to be taken for the next.
  assert.equal(
    await g.questions.ask("WebFetch", undefined, page, "/w", Date.now()),
    undefined,
  );
});

void test("a no that comes as the terminal said yes: another tool ran, and that's what's told", async () => {
  const g = githost();
  g.questions.asksOther("t1", "WebSearch", undefined, { query: "tides" });
  const held = g.questions.ask(
    "WebSearch",
    undefined,
    { query: "tides" },
    "/w",
    Date.now(),
  );
  await settled();
  g.answer("q1", { allow: false });
  await held;
  g.questions.finished("t1", "finished");
  g.questions.batchOver(["t1"]);
  await settled();
  assert.deepEqual(g.over, [["q1", "allowed_there"]]);
});

void test("what Claude Code gives the hook beyond what it judged is what's asked, and a command's is never guessed at", async () => {
  const g = githost();
  g.questions.asksOther("t1", "ExitPlanMode", undefined, {});
  const held = g.questions.ask(
    "ExitPlanMode",
    undefined,
    { plan: "x" },
    "/w",
    Date.now(),
  );
  assert.equal(await waits(held), true);
  assert.equal(g.opened[0]?.input, '{"plan":"x"}');
  g.questions.began("t2", "Bash", undefined, {});
  g.questions.checked("t2", true, { command: "ls" });
  assert.equal(
    await g.questions.ask(
      "Bash",
      undefined,
      { command: "rm" },
      "/w",
      Date.now(),
    ),
    undefined,
  );
});

void test("what a server says its tool does goes with the question, masked and cut, and not where nothing of it may go", async () => {
  const hide = (t: string) => t.replaceAll("hunter2", "[REDACTED]");
  const ask = async (goes: Goes, on: boolean) => {
    const g = githost(goes, hide, on);
    const tool = "mcp__linear__create_issue";
    const about = `Uses hunter2. ${"a".repeat(5000)}`;
    g.questions.asksOther("t1", tool, undefined, { title: "x" }, about);
    void g.questions.ask(tool, undefined, { title: "x" }, "/w", Date.now());
    await settled();
    return g.opened[0]?.["reason"];
  };
  const said = String(await ask({ rule: "clear", shared: true }, true));
  assert.match(said, /^Uses \[REDACTED\]\. a+…$/);
  assert.equal(said.length, 2001);
  assert.equal(await ask({ rule: "held", shared: true }, true), undefined);
  assert.equal(await ask({ rule: "clear", shared: true }, false), undefined);
});

void test("a yes to what githost can't have shown whole is no yes, whatever githost says: the terminal keeps it", async () => {
  const g = githost();
  for (const [n, tool] of ["ExitPlanMode", "Skill", "mcp__odd"].entries()) {
    const id = `t${String(n)}`;
    g.questions.asksOther(id, tool, undefined, {});
    const held = g.questions.ask(tool, undefined, {}, "/w", Date.now());
    await settled();
    g.answer(`q${String(n + 1)}`, { allow: true });
    assert.equal(await held, undefined, tool);
    await settled();
    assert.deepEqual(g.over[n], [`q${String(n + 1)}`, "only_there"]);
  }
});

void test("how a step allowed on githost went is told once it's over, and nothing of one that only began", async () => {
  const g = githost();
  const input = { command: "make tides" };
  const allowed = async (id: string, q: string) => {
    const held = g.step(id, input);
    await settled();
    g.answer(q, { allow: true });
    await held;
    g.questions.ran(id);
    await settled();
  };
  const result = { stdout: "", stderr: "" };
  await allowed("t1", "q1");
  assert.deepEqual(g.over, [["q1", "allowed"]]);
  assert.deepEqual(g.went, []);
  g.questions.ended("t1", { result });
  await allowed("t2", "q2");
  g.questions.ended("t2", { result: "Exit code 2", isError: true });
  // Left running, stopped with no word, and withheld by another plugin: nobody knows how it went.
  await allowed("t3", "q3");
  g.questions.ended("t3", { result: { ...result, backgroundTaskId: "b1" } });
  await allowed("t4", "q4");
  g.questions.ended("t4", undefined);
  await allowed("t5", "q5");
  g.questions.ended("t5", { deny: "withheld" });
  // Allowed in the terminal: its person saw it there.
  const there = g.step("t6", input);
  await settled();
  g.questions.ran("t6");
  g.questions.ended("t6", { result });
  assert.equal(await there, undefined);
  await settled();
  assert.deepEqual(g.went, [
    ["q1", "allowed", "finished"],
    ["q2", "allowed", "failed"],
  ]);
  // An older githost says no to the word, once.
  g.choice.older = true;
  await allowed("t7", "q7");
  g.questions.ended("t7", { result });
  await settled();
  assert.deepEqual(g.over.at(-1), ["q7", "allowed"]);
  assert.equal(g.went.length, 2);
});

void test("a yes that was turned down here says nothing of how the step went, though the terminal then allowed it", async () => {
  const g = githost();
  const held = g.step("t1", { command: "make" });
  await settled();
  // Turned off here as the answer came, and the first word of it didn't get through.
  g.choice.on = false;
  g.down.over = 1;
  g.answer("q1", { allow: true });
  assert.equal(await held, undefined);
  g.questions.ran("t1");
  g.questions.ended("t1", { result: { stdout: "" } });
  await settled();
  assert.deepEqual(g.went, []);
  assert.deepEqual(g.over, [["q1", "only_there"]]);
});

void test("a yes that waits is used though githost hasn't heard yet how the step before it went", async () => {
  const g = githost();
  const first = g.step("t1", { command: "make" });
  await settled();
  g.answer("q1", { allow: true });
  await first;
  g.questions.ran("t1");
  await settled();
  g.down.over = Infinity;
  g.questions.ended("t1", { result: { stdout: "" } });
  await settled();
  g.yeses.push("y1");
  assert.deepEqual(await g.step("t2", { command: "make tides" }), {
    behavior: "allow",
  });
});

void test("a command allowed in another folder is refused with the one that runs it there, and nothing is used", async () => {
  const g = githost();
  g.choice.run = "cd /srv/harbor && make";
  g.questions.began("t1", "Bash", undefined, { command: "make" });
  const said = await g.questions.unheld(
    "t1",
    { command: "make" },
    "Bash(make:*)",
    async () => "/srv",
  );
  assert.equal(said, "asked");
  const at = {
    run: "cd /srv/harbor && make",
    here: "/srv",
    there: "/srv/harbor",
    settings: [],
    part: false,
  };
  assert.deepEqual(g.questions.runsAs("t1"), at);
  assert.deepEqual(g.used, []);
  // Told once: the same again from the same folder is meant for it, and from another it's told again.
  const from = async (id: string, folder: string) => {
    const input = { command: "make", description: `Make, for ${id}` };
    g.questions.began(id, "Bash", undefined, { ...input, tool_use_id: id });
    await g.questions.unheld(id, input, "Bash(make:*)", async () => folder);
    return g.opened.at(-1)?.["points"];
  };
  assert.equal(g.opened[0]?.["points"], true);
  assert.equal(await from("t2", "/srv"), undefined);
  assert.equal(await from("t3", "/opt"), true);
  assert.match(
    allowedHint(at),
    /You're in \/srv,.*haven't been asked again.*\ncd \/srv\/harbor && make\nIf you meant \/srv,/s,
  );
  // A line with more in it than was allowed hears which part of it was.
  g.choice.part = true;
  assert.equal(await from("t4", "/var"), true);
  assert.deepEqual(g.questions.runsAs("t4"), {
    ...at,
    here: "/var",
    part: true,
  });
  assert.match(
    allowedHint({ ...at, part: true }),
    /allowed one command of this line.*with nothing added:\ncd \/srv\/harbor && make\nThey allowed it in \/srv\/harbor, and you're in \/srv\. Do the rest.*or you meant \/srv,/s,
  );
  // What it's allowed with is part of it, and where it is already isn't news.
  assert.match(
    allowedHint({
      run: "make",
      here: "/srv",
      there: "/srv",
      settings: ["timeout: 9"],
      part: true,
    }),
    /with `timeout: 9` and nothing else added:\nmake\nDo the rest.*the one line, do/s,
  );
});

void test("allowed in another folder, where its person can be asked: it's run there only once the plugin closed the question itself", async () => {
  const run = "cd /srv/harbor && make deploy";
  const g = githost();
  g.choice.run = run;
  const closed = await g.step("t1", { command: "make deploy" });
  assert.ok(closed?.behavior === "deny");
  const ours = String(closed.message);
  assert.match(ours, /cd \/srv\/harbor && make deploy/);
  assert.equal(g.questions.runsInstead("t1", { deny: ours })?.run, run);
  assert.equal(
    g.questions.runsInstead("t1", { isError: true, text: `Error: ${ours}` })
      ?.run,
    run,
  );
  // They said no at the terminal in that same moment.
  for (const done of [
    { isError: true, text: "The user doesn't want to take this action." },
    { deny: "No." },
    undefined,
  ])
    assert.equal(g.questions.runsInstead("t1", done), undefined);
  // Or yes: it has run where it is.
  g.questions.ran("t1");
  assert.equal(g.questions.runsInstead("t1", { deny: ours }), undefined);
});

void test("a question that has been on the screen a while isn't closed for what was allowed in another folder", async () => {
  const g = githost();
  g.choice.run = "cd /srv/harbor && make deploy";
  const held = g.step("t1", { command: "make deploy" }, { shownFor: 15_000 });
  assert.equal(await waits(held), true);
  assert.deepEqual(
    g.opened.map((q) => q["points"]),
    [true, undefined],
  );
  assert.equal(g.questions.runsInstead("t1", undefined), undefined);
  g.answer("q2", { allow: true });
  assert.deepEqual(await held, { behavior: "allow" });
});
