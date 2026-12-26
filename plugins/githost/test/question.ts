// Claude Code's "may I run this?", answered from githost and in the terminal, with a real Claude Code whose
// settings ask (githost#841). githost is the plugin's stand-in (stub.ts) and the model is made up
// (made-up-model.ts). Each case is a session of its own, several at once.
//
//   node plugins/githost/test/question.ts [<part of a case's name>]
//
// Needs `claude` on PATH (or CLAUDE=<path>), python3 with a pseudo-terminal, and no network. Prints what each
// session showed where a case fails.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { startModel } from "./made-up-model.ts";
import { startStub, type Stub } from "./stub.ts";
import { DRIVER, freeze, plain, withoutRules } from "./terminal.ts";

const CLAUDE = process.env.CLAUDE ?? "claude";
const PLUGIN = realpathSync(join(import.meta.dirname, ".."));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Ended {
  stub: Stub;
  /** Whether the command ran. */
  ran: boolean;
  /** Whether a file is in its folder. */
  made: (file: string) => boolean;
  /** What the model was sent. */
  read: string;
  screen: string;
}

interface Case {
  name: string;
  /** Keys typed in the session, after the prompt: [seconds from its start, text]. */
  keys?: [number, string][];
  /** What the person does on githost once the question is there. */
  answer?: (
    stub: Stub,
    question: string,
    freeze: (ms: number) => Promise<void>,
  ) => Promise<void> | void;
  headless?: boolean;
  /** In a window somebody opened, whose person shares its conversations; else as a runner starts one. */
  window?: boolean;
  /** In a window: its person hasn't said yes to sharing its conversations. */
  unshared?: boolean;
  /** In a window: the data rules there, or `unsaid` for what Claude Code itself says, which is nothing on a made-up sign-in. */
  rules?: readonly string[] | "unsaid";
  /** What it does instead of running a command. */
  call?: string;
  /** Its plan, in the file Claude Code names once it's asked to show one that isn't there. */
  plan?: string;
  /** The permission mode it's started in. */
  mode?: string;
  /** Its githost is one from before githost#918. */
  older?: boolean;
  /** Its githost refuses the first so many questions, not having heard yet that the session is at work (githost#948). */
  early?: number;
  /** A yes waits on githost for this command (githost#1004). */
  waits?: string;
  /** That yes is for the folder this case makes, `harbor/tides`, and this is the command without the `cd` to it. */
  pointsFrom?: string;
  /** How long githost takes to say where it's allowed. */
  slowMs?: number;
  /** With this after it, in the folder it woke in: more than was allowed. */
  more?: string;
  /** The folder it's for is a link to another by then. */
  isLink?: boolean;
  /** Its folder's own `.claude/settings.json`. */
  project?: Record<string, unknown>;
  seconds: number;
  holds: (e: Ended) => void;
}

const COLOR =
  'CALL AskUserQuestion {"questions":[{"question":"Which color?","header":"Color","multiSelect":false,"options":[{"label":"Green","description":"calm"},{"label":"Blue","description":"cool"}]}]}';

const DATABASE =
  'CALL AskUserQuestion {"questions":[{"question":"Which database?","header":"Database","multiSelect":false,"options":[{"label":"Postgres (Recommended)","description":"we know it"},{"label":"SQLite","description":"one file"}]},{"question":"Which regions?","header":"Regions","multiSelect":true,"options":[{"label":"East","description":"e"},{"label":"North","description":"n"},{"label":"West","description":"w"}]}]}';

const PAGE =
  'CALL WebFetch {"url":"https://example.com/docs","prompt":"What is it?"}';
const SEND = 'CALL mcp__githost__send {"to":"owner","text":"hi"}';

/** A repository's settings, whose team wants a person to decide about `touch`. */
const ASKS_TOUCH = {
  permissions: { allow: ["Bash"], ask: ["Bash(touch:*)"] },
};
/** The shape of a GitHub token, and nobody's. */
const KEY = "ghp_" + "a1B2c3D4e5F6".repeat(3);

/** Nothing of what's asked left, a yes on githost ran nothing, and the terminal still has the question. */
const staysHere =
  (hidden: "rule" | "unsaid" | "unshared") =>
  ({ stub, ran, screen }: Ended): void => {
    const [q] = stub.questions;
    assert.equal(q?.args.hidden, hidden);
    assert.deepEqual([q.args.tool, q.args.input], ["", ""]);
    assert.equal(q.args.folder, undefined);
    assert.equal(q.over, "only_there");
    assert.equal(ran, false);
    assert.match(screen, /proceed\?/);
    assert.ok(
      stub.carried.every((a) => !JSON.stringify(a).includes("touch")),
      "the command never left",
    );
  };

/** One question was told, of `tool`, and it ended `how`. */
const toldOf =
  (tool: string, how: string) =>
  ({ stub }: Ended): void => {
    assert.deepEqual(
      stub.questions.map((q) => [q.args.tool, q.over]),
      [[tool, how]],
    );
  };

const CASES: Case[] = [
  {
    // It can't be fetched here, with no network: a failure is a run all the same.
    name: "a web page, allowed on githost",
    call: PAGE,
    answer: (stub, q) => stub.answer(q, true),
    seconds: 30,
    holds: (e) => {
      toldOf("WebFetch", "allowed")(e);
      assert.deepEqual(JSON.parse(String(e.stub.questions[0]?.args.input)), {
        url: "https://example.com/docs",
        prompt: "What is it?",
      });
    },
  },
  {
    name: "a web page, refused on githost",
    call: PAGE,
    answer: (stub, q) => stub.answer(q, false, "Read the file instead."),
    seconds: 30,
    holds: (e) => {
      toldOf("WebFetch", "refused")(e);
      assert.match(e.read, /Read the file instead\./);
    },
  },
  {
    name: "a web page, allowed in the terminal",
    call: PAGE,
    keys: [[22, "\r"]],
    seconds: 34,
    holds: toldOf("WebFetch", "allowed_there"),
  },
  {
    name: "a server's tool, allowed on githost",
    call: SEND,
    answer: (stub, q) => stub.answer(q, true),
    seconds: 30,
    holds: (e) => {
      toldOf("mcp__githost__send", "allowed")(e);
      assert.equal(
        e.stub.questions[0]?.args.reason,
        "A message to an agent or a person, delivered into their session.",
      );
    },
  },
  {
    name: "a server's tool, allowed in the terminal",
    call: SEND,
    keys: [[22, "\r"]],
    seconds: 34,
    holds: toldOf("mcp__githost__send", "allowed_there"),
  },
  {
    name: "a server's tool, refused in the terminal",
    call: SEND,
    keys: [[22, "\x1b"]],
    seconds: 34,
    holds: toldOf("mcp__githost__send", "refused_there"),
  },
  {
    name: "a web page allowed on githost once, then the same page: asked about again",
    call: PAGE,
    keys: [
      // The made-up model makes the same call once, by its words: a space makes it another.
      [22, PAGE.replace("{", "{ ")],
      [24, "\r"],
    ],
    answer: (stub, q) => stub.answer(q, true),
    seconds: 34,
    holds: ({ stub }) => {
      assert.deepEqual(
        stub.questions.map((q) => [q.args.tool, q.over]),
        [
          ["WebFetch", "allowed"],
          ["WebFetch", undefined],
        ],
      );
    },
  },
  {
    // The stand-in says yes to it, which githost itself refuses.
    name: "a plan, allowed on githost: the terminal still asks",
    call: "CALL ExitPlanMode {}",
    mode: "plan",
    plan: "Add the harbor table.",
    keys: [
      [16, "CALL ExitPlanMode {}"],
      [18, "\r"],
    ],
    answer: (stub, q) => stub.answer(q, true),
    seconds: 34,
    holds: (e) => {
      toldOf("ExitPlanMode", "only_there")(e);
      assert.doesNotMatch(e.screen, /Exited plan mode/);
    },
  },
  {
    name: "a plan, approved in the terminal",
    call: "CALL ExitPlanMode {}",
    mode: "plan",
    plan: "Add the harbor table.",
    keys: [
      [16, "CALL ExitPlanMode {}"],
      [18, "\r"],
      [28, "\r"],
    ],
    seconds: 40,
    holds: (e) => {
      toldOf("ExitPlanMode", "allowed_there")(e);
      // Claude Code keeps the plan in a file and doesn't give it to a hook.
      assert.equal(e.stub.questions[0]?.args.input, "{}");
    },
  },
  {
    // Past the 40 seconds a hook has of its own.
    name: "a yes on githost, a minute and a quarter after it was asked",
    answer: async (stub, q) => {
      await sleep(75_000);
      stub.answer(q, true);
    },
    seconds: 100,
    holds: ({ stub, ran, read, screen }) => {
      const [q] = stub.questions;
      assert.deepEqual(JSON.parse(String(q?.args.input)), {
        command: "touch ran && echo did-it",
        description: "Try it",
      });
      assert.equal(q?.args.hidden, undefined);
      assert.match(screen, /proceed\?/, "the terminal showed it meanwhile");
      assert.equal(ran, true);
      assert.match(read, /did-it/);
      assert.equal(q?.over, "allowed");
    },
  },
  {
    name: "a no on githost, with words",
    answer: (stub, q) => stub.answer(q, false, "Use the test database."),
    seconds: 30,
    holds: ({ stub, ran, read }) => {
      assert.equal(ran, false);
      assert.match(
        read,
        /Your person said no to this on githost, so none of it was done\. They wrote:\\+nUse the test database\./,
      );
      assert.equal(stub.questions[0]?.over, "refused");
    },
  },
  {
    // As near as a check comes to a computer that sleeps: its connections aren't cut, and its clock isn't stopped.
    name: "frozen for a minute and a half while it's asked, then a yes on githost",
    answer: async (stub, q, freeze) => {
      await freeze(90_000);
      await sleep(3000);
      stub.answer(q, true);
    },
    seconds: 125,
    holds: ({ stub, ran }) => {
      assert.equal(ran, true);
      assert.equal(stub.questions[0]?.over, "allowed");
    },
  },
  {
    name: "githost has it no more: the terminal still asks, and the next is carried as usual",
    keys: [
      [22, "\r"],
      [28, 'CALL Bash {"command":"touch second","description":"Again"}'],
      [30, "\r"],
    ],
    answer: async (stub, first) => {
      const had = stub.questions[0];
      if (had !== undefined) had.lost = true;
      stub.answer(first, true);
      while (stub.questions[1] === undefined) await sleep(100);
      stub.answer(stub.questions[1].id, true);
    },
    seconds: 50,
    holds: ({ stub, ran, made }) => {
      assert.equal(ran, true, "its person allowed it there");
      assert.equal(stub.questions[0]?.over, undefined);
      assert.equal(stub.questions[1]?.over, "allowed");
      assert.equal(made("second"), true);
    },
  },
  {
    name: "a yes on githost to other words than were asked",
    answer: (stub, q) => stub.answer(q, true, undefined, "0".repeat(64)),
    seconds: 30,
    holds: ({ ran }) => assert.equal(ran, false),
  },
  {
    name: "a yes in the terminal",
    keys: [[22, "\r"]],
    seconds: 35,
    holds: ({ stub, ran }) => {
      assert.equal(ran, true);
      assert.equal(stub.questions[0]?.over, "allowed_there");
    },
  },
  {
    name: "a no in the terminal",
    keys: [[22, "\u001b"]],
    seconds: 35,
    holds: ({ stub, ran }) => {
      assert.equal(ran, false);
      assert.equal(stub.questions[0]?.over, "refused_there");
    },
  },
  {
    name: "a window somebody opened: off, said once, and on once its person types so there",
    window: true,
    keys: [
      [22, "\r"],
      [28, `/githost-answers on`],
      [30, "\r"],
      [34, 'CALL Bash {"command":"touch second","description":"Again"}'],
      [36, "\r"],
    ],
    answer: async (stub, first) => {
      // A yes where it's off reaches nothing.
      stub.answer(first, true);
      while (stub.questions[1] === undefined) await sleep(100);
      stub.answer(stub.questions[1].id, true);
    },
    seconds: 55,
    holds: ({ stub, ran, made, screen }) => {
      const [off, on] = stub.questions;
      assert.equal(off?.args.hidden, "off");
      assert.equal(off.args.input, "");
      assert.notEqual(off.over, "allowed");
      assert.equal(ran, true, "its person allowed the first there");
      assert.match(screen, /type\s*\/githost-answers\s*on/);
      assert.match(String(on?.args.input), /touch second/);
      assert.equal(on?.over, "allowed");
      assert.equal(made("second"), true);
    },
  },
  {
    name: "turned on in a conversation its person hasn't shared: the command says where to say yes",
    window: true,
    unshared: true,
    keys: [
      [22, "\r"],
      [28, `/githost-answers on`],
      [30, "\r"],
    ],
    seconds: 40,
    holds: ({ stub, ran, screen }) => {
      assert.equal(ran, true, "its person allowed it there");
      assert.equal(stub.questions[0]?.over, "allowed_there");
      // The terminal wraps it where it likes, and makes the address a link.
      assert.match(
        screen.replaceAll(/\s+/g, ""),
        /On,onceyousayyestosharingthisconversation:.*\/settings\/runners\/computers\/[0-9a-f-]{36}/,
      );
    },
  },
  {
    name: "a data rule on what's said: githost hears that something is asked, and why it stays",
    window: true,
    rules: ["made-up"],
    answer: (stub, q) => stub.answer(q, true),
    seconds: 40,
    holds: staysHere("rule"),
  },
  {
    name: "a conversation its person hasn't shared: githost hears that something is asked, and why it stays",
    window: true,
    unshared: true,
    answer: (stub, q) => stub.answer(q, true),
    seconds: 40,
    holds: staysHere("unshared"),
  },
  {
    // Claude Code is asked for a minute first.
    name: "nobody saying whether a data rule applies: githost hears that something is asked, and why it stays",
    window: true,
    rules: "unsaid",
    answer: (stub, q) => stub.answer(q, true),
    seconds: 100,
    holds: staysHere("unsaid"),
  },
  {
    name: "a repository's settings that say a runner started it",
    window: true,
    project: {
      env: { GITHOST_SESSION: "made-up", GITHOST_TERMINAL: "made-up" },
    },
    seconds: 30,
    holds: ({ stub, ran, screen }) => {
      assert.match(screen, /proceed\?/);
      assert.equal(ran, false);
      assert.deepEqual(stub.questions, []);
      assert.ok(
        stub.carried.every((a) => !JSON.stringify(a).includes("touch")),
        "the command never left",
      );
    },
  },
  {
    // As on githost's machines, whose agents are offered the tool all the same (githost#923).
    name: "Claude Code's own question where nobody can be asked: refused, and told to ask on githost",
    call: COLOR,
    mode: "dontAsk",
    seconds: 30,
    holds: ({ read }) => {
      assert.match(read, /Permission to use AskUserQuestion has been denied/);
      assert.match(read, /ask on githost instead/);
    },
  },
  {
    // As a repository's own rule in an agent's session on githost's machines (githost#942).
    name: "a rule that asks a person first, and a githost that can't ask them: refused, with whom to tell, and no way round",
    older: true,
    call: 'CALL Bash {"command":"cd . && git status && touch ran","description":"Try it"}',
    mode: "dontAsk",
    project: { permissions: { allow: ["Bash"], ask: ["Bash(touch:*)"] } },
    seconds: 30,
    holds: ({ ran, read, stub }) => {
      assert.equal(ran, false);
      assert.match(read, /Permission to use Bash has been denied/);
      assert.match(read, /`Bash\(touch:\*\)`, asks a person before this/);
      assert.match(read, /nobody can be asked here/);
      assert.match(read, /only this one command was refused/);
      assert.doesNotMatch(read, /make that file with the Write tool/);
      assert.equal(stub.questions[0]?.over, "only_there");
    },
  },
  {
    // As on githost's machines (githost#1119): Claude Code's guard on deletions stops at a price in a template.
    name: "a command Claude Code couldn't read: refused, with its reason and how to write it",
    call: `CALL Bash ${JSON.stringify({ command: "git checkout -b x\ncat > ran <<'EOF'\nconst a = `$${price}`;\nEOF" })}`,
    mode: "dontAsk",
    headless: true,
    project: { permissions: { allow: ["Bash"] } },
    seconds: 30,
    holds: ({ ran, read }) => {
      assert.equal(ran, false);
      assert.match(read, /only this one command was refused/);
      assert.match(read, /can't be sure it read this command/);
      assert.match(read, /make that file with the Write tool/);
      assert.doesNotMatch(read, /Permission to use Bash has been denied/);
    },
  },
  {
    name: "a command a repository's rule denies: refused, still with a shell, and no way round",
    call: 'CALL Bash {"command":"cd . && git status && touch ran"}',
    mode: "dontAsk",
    headless: true,
    project: { permissions: { allow: ["Bash"], deny: ["Bash(touch:*)"] } },
    seconds: 30,
    holds: ({ ran, read }) => {
      assert.equal(ran, false);
      assert.match(read, /only this one command was refused/);
      assert.match(read, /touch ran has been denied/);
      assert.doesNotMatch(read, /make that file with the Write tool/);
    },
  },
  {
    name: "a rule about a server's tool: asked on githost, allowed, used once, and asked about again",
    call: 'CALL Bash {"command":"ls"}',
    mode: "dontAsk",
    project: {
      permissions: { allow: ["Bash"], ask: ["mcp__githost__send"] },
    },
    answer: (stub, q) => stub.answer(q, true),
    // The made-up model makes a call once by its words, so each is spaced its own way.
    keys: [0, 1, 2].flatMap((n): [number, string][] => [
      [14 + n * 8, SEND.replace("{", `{${" ".repeat(n)}`)],
      [16 + n * 8, "\r"],
    ]),
    seconds: 42,
    holds: ({ read, stub }) => {
      const [first, second] = stub.questions;
      assert.equal(first?.args.held, false);
      assert.equal(first.args.rule, "mcp__githost__send");
      assert.match(String(first.args.reason), /^A message to an agent/);
      assert.match(read, /your person has been asked on githost/);
      assert.doesNotMatch(read, /this rule names by itself/);
      assert.equal(first.over, "allowed");
      assert.equal(stub.questions.length, 2, "one yes is for one step");
      assert.equal(second?.over, undefined);
    },
  },
  {
    name: "a rule about a server's tool, and a githost that can't ask: refused, with whom to tell",
    call: SEND,
    mode: "dontAsk",
    older: true,
    project: { permissions: { ask: ["mcp__githost__send"] } },
    seconds: 30,
    holds: ({ read }) => {
      assert.match(read, /`mcp__githost__send`, asks a person before this/);
      assert.match(read, /nobody can be asked here/);
    },
  },
  {
    // githost#918. The second time, Claude describes the command in other words, as a model does.
    name: "a rule that asks a person first: asked on githost, allowed, run once, and asked about again",
    call: 'CALL Bash {"command":"mkdir sub && cd sub"}',
    mode: "dontAsk",
    project: ASKS_TOUCH,
    answer: (stub, q) => stub.answer(q, true),
    keys: ["Try it", "Once more", "And again"].flatMap(
      (description, n): [number, string][] => [
        [
          16 + n * 8,
          `CALL Bash ${JSON.stringify({ command: "touch ran && echo did-it", description })}`,
        ],
        [18 + n * 8, "\r"],
      ],
    ),
    seconds: 42,
    holds: ({ made, read, stub }) => {
      const [first, second] = stub.questions;
      assert.equal(first?.args.held, false);
      assert.equal(first.args.rule, "Bash(touch:*)");
      assert.match(String(first.args.folder), /\/sub$/);
      assert.match(read, /your person has been asked on githost/);
      assert.match(read, /this rule names by itself/, "it joins two steps");
      assert.equal(made("sub/ran"), true);
      assert.match(read, /did-it\\?n?"/);
      assert.equal(first.over, "allowed");
      assert.equal(stub.questions.length, 2, "one yes is for one step");
      assert.equal(second?.over, undefined);
    },
  },
  {
    name: "allowed in another folder than the one the agent woke in: it's run there, and the agent reads what ran",
    call: 'CALL Bash {"command":"touch ran && echo permission-$((40+2))","description":"Try it"}',
    mode: "dontAsk",
    project: ASKS_TOUCH,
    pointsFrom: "touch ran && echo permission-$((40+2))",
    // The same again: the yes is used up, so its person is asked, about where the agent now is.
    keys: [
      [
        18,
        'CALL Bash {"command":"touch ran && echo permission-$((40+2))","description":"Again"}',
      ],
      [20, "\r"],
    ],
    seconds: 32,
    holds: ({ made, ran, read, stub }) => {
      assert.equal(ran, false, "nothing ran where it woke");
      assert.equal(made("harbor/tides/ran"), true);
      assert.match(read, /permission-42/);
      assert.match(
        read,
        /so it was run there\. This is what ran:.{1,4}cd \/\S+\/harbor\/tides && touch ran/,
      );
      assert.match(read, /If you meant \/\S+\/work, ask for it there again/);
      // Claude Code's own words on where that left it.
      assert.match(read, /directory: \/\S+\/harbor\/tides \(was /);
      const [first, second] = stub.questions;
      assert.deepEqual([first?.id, first?.over], ["y1", "allowed"]);
      assert.equal(stub.questions.length, 2, "one yes is for one step");
      assert.match(String(second?.args.folder), /\/harbor\/tides$/);
    },
  },
  {
    name: "allowed in another folder, and it fails there: that's no refusal, and the agent hears what it said",
    call: 'CALL Bash {"command":"touch ran && echo permission denied-$((40+2)) && false","description":"Try it"}',
    mode: "dontAsk",
    project: ASKS_TOUCH,
    pointsFrom: "touch ran && echo permission denied-$((40+2)) && false",
    seconds: 24,
    holds: ({ made, read, stub }) => {
      assert.equal(made("harbor/tides/ran"), true);
      assert.match(read, /denied-42/);
      assert.match(read, /so it was run there/);
      assert.doesNotMatch(read, /nobody can be asked here/);
      assert.equal(stub.questions[0]?.over, "allowed");
    },
  },
  {
    // The second was written for the folder it woke in, by an agent that hasn't read yet that it has moved.
    name: "allowed in another folder, with another command in the same message: that one doesn't run there",
    call: 'CALLS [["Bash",{"command":"touch ran"}],["Bash",{"command":"mkdir beside"}]]',
    mode: "dontAsk",
    project: ASKS_TOUCH,
    pointsFrom: "touch ran",
    keys: [
      [18, 'CALL Bash {"command":"mkdir later"}'],
      [20, "\r"],
    ],
    seconds: 28,
    holds: ({ made, read }) => {
      assert.equal(made("harbor/tides/ran"), true);
      assert.equal(made("harbor/tides/beside"), false);
      assert.equal(made("beside"), false);
      assert.match(read, /this hasn't been run\. A command before it/);
      assert.equal(made("harbor/tides/later"), true, "it has read it by then");
    },
  },
  {
    name: "allowed in another folder, where a rule refuses going there: it's refused, and nothing is used",
    call: 'CALL Bash {"command":"touch ran"}',
    mode: "dontAsk",
    project: {
      permissions: {
        allow: ["Bash"],
        ask: ["Bash(touch:*)"],
        deny: ["Bash(cd:*)"],
      },
    },
    pointsFrom: "touch ran",
    seconds: 24,
    holds: ({ made, ran, read, stub }) => {
      assert.equal(ran || made("harbor/tides/ran"), false);
      assert.match(read, /so githost tried it there, as this line/);
      assert.deepEqual(stub.questions, []);
    },
  },
  {
    name: "allowed in another folder that's a link by now: it's told, and nothing runs",
    call: 'CALL Bash {"command":"touch ran"}',
    mode: "dontAsk",
    project: ASKS_TOUCH,
    pointsFrom: "touch ran",
    isLink: true,
    seconds: 24,
    holds: ({ made, ran, read, stub }) => {
      assert.equal(ran || made("harbor/tides/ran"), false);
      assert.match(read, /they haven't been asked again/);
      assert.deepEqual(stub.questions, []);
    },
  },
  {
    name: "allowed in another folder, by an agent that went somewhere and came back: it's told, and nothing runs",
    call: 'CALL Bash {"command":"mkdir sub && cd sub"}',
    mode: "dontAsk",
    project: ASKS_TOUCH,
    pointsFrom: "touch ran",
    keys: [
      [16, 'CALL Bash {"command":"cd .."}'],
      [18, "\r"],
      [24, 'CALL Bash {"command":"touch ran"}'],
      [26, "\r"],
    ],
    seconds: 36,
    holds: ({ made, ran, read, stub }) => {
      assert.equal(ran || made("harbor/tides/ran"), false);
      assert.match(read, /they haven't been asked again/);
      assert.deepEqual(stub.questions, []);
    },
  },
  {
    // As on a person's own computer or in a codespace, where Claude Code asks them (githost#1004).
    name: "where its person can be asked, allowed in another folder: it's run there, and they aren't asked",
    call: 'CALL Bash {"command":"touch ran && echo permission-$((40+2))"}',
    pointsFrom: "touch ran && echo permission-$((40+2))",
    seconds: 28,
    holds: ({ made, ran, read, stub }) => {
      assert.equal(ran, false, "nothing ran where it woke");
      assert.equal(made("harbor/tides/ran"), true);
      assert.match(read, /permission-42/);
      assert.match(read, /so it was run there\. This is what ran:/);
      assert.deepEqual(
        stub.questions.map((q) => [q.id, q.over]),
        [["y1", "allowed"]],
      );
    },
  },
  {
    name: "where its person can be asked, allowed in another folder, and the project's own rule asks for each: it's run there",
    call: 'CALL Bash {"command":"touch ran"}',
    project: { permissions: { allow: ["Bash"], ask: ["Bash(touch:*)"] } },
    pointsFrom: "touch ran",
    seconds: 28,
    holds: ({ made, ran, stub }) => {
      assert.equal(ran, false, "nothing ran where it woke");
      assert.equal(made("harbor/tides/ran"), true);
      assert.deepEqual(
        stub.questions.map((q) => [q.id, q.over]),
        [["y1", "allowed"]],
      );
    },
  },
  {
    name: "where its person can be asked, more than was allowed: it's handed the allowed part, and they aren't asked",
    call: 'CALL Bash {"command":"touch ran && echo more"}',
    pointsFrom: "touch ran",
    more: " && echo more",
    seconds: 26,
    holds: ({ made, ran, read, stub }) => {
      assert.equal(ran || made("harbor/tides/ran"), false);
      assert.match(read, /allowed one command of this line/);
      assert.deepEqual(stub.questions, []);
    },
  },
  {
    name: "where its person can be asked, allowed in another folder, and their own rule refuses going there: they're asked",
    call: 'CALL Bash {"command":"touch ran"}',
    project: { permissions: { deny: ["Bash(cd:*)"] } },
    pointsFrom: "touch ran",
    seconds: 26,
    holds: ({ made, ran, screen, stub }) => {
      assert.equal(ran || made("harbor/tides/ran"), false);
      assert.match(screen, /proceed\?/);
      const [q, ...more] = stub.questions;
      assert.deepEqual([q?.id, q?.over, more.length], ["q1", undefined, 0]);
      assert.match(String(q?.args.input), /"command":"touch ran"/);
    },
  },
  {
    name: "where its person can be asked, allowed in a folder that's a link by now: they're asked",
    call: 'CALL Bash {"command":"touch ran"}',
    pointsFrom: "touch ran",
    isLink: true,
    answer: (stub, q) => stub.answer(q, false, "Not now."),
    seconds: 26,
    holds: ({ made, ran, read, stub }) => {
      assert.equal(ran || made("harbor/tides/ran"), false);
      assert.match(read, /They wrote:\\nNot now\./);
      assert.deepEqual(
        stub.questions.map((q) => q.over),
        ["refused"],
      );
    },
  },
  {
    name: "where its person can be asked, allowed in another folder, and githost is slow to say so: the question stays",
    call: 'CALL Bash {"command":"touch ran"}',
    pointsFrom: "touch ran",
    slowMs: 12_000,
    seconds: 38,
    holds: ({ made, ran, screen, stub }) => {
      assert.equal(ran || made("harbor/tides/ran"), false);
      assert.match(screen, /proceed\?/);
      assert.deepEqual(
        stub.questions.map((q) => [q.id, q.over]),
        [["q1", undefined]],
      );
    },
  },
  {
    name: "where its person can be asked, allowed in another folder, with another command in the same message",
    call: 'CALLS [["Bash",{"command":"touch ran"}],["Bash",{"command":"mkdir beside"}]]',
    pointsFrom: "touch ran",
    seconds: 28,
    holds: ({ made, read, stub }) => {
      assert.equal(made("harbor/tides/ran"), true);
      assert.equal(made("beside") || made("harbor/tides/beside"), false);
      assert.match(read, /this hasn't been run\. A command before it/);
      assert.deepEqual(
        stub.questions.map((q) => [q.id, q.over]),
        [["y1", "allowed"]],
      );
    },
  },
  {
    name: "where its person can be asked, allowed in another folder, by an agent that has gone somewhere: it's told",
    call: 'CALL Bash {"command":"cd harbor"}',
    pointsFrom: "touch ran",
    keys: [
      [16, 'CALL Bash {"command":"touch ran"}'],
      [18, "\r"],
    ],
    seconds: 30,
    holds: ({ made, read, stub }) => {
      assert.equal(made("harbor/ran") || made("harbor/tides/ran"), false);
      assert.match(read, /they haven't been asked again/);
      assert.deepEqual(stub.questions, []);
    },
  },
  {
    name: "allowed in another folder, by an agent that has gone somewhere since: it's told, and nothing runs",
    call: 'CALL Bash {"command":"mkdir sub && cd sub"}',
    mode: "dontAsk",
    project: ASKS_TOUCH,
    pointsFrom: "touch ran",
    keys: [
      [16, 'CALL Bash {"command":"touch ran"}'],
      [18, "\r"],
    ],
    seconds: 28,
    holds: ({ made, read, stub }) => {
      assert.equal(made("sub/ran") || made("harbor/tides/ran"), false);
      assert.match(read, /they haven't been asked again/);
      assert.deepEqual(stub.questions, []);
    },
  },
  {
    name: "a rule that asks a person first, about a command with a key in it: nothing of it leaves",
    call: `CALL Bash {"command":"touch ran && echo ${KEY}","description":"Try it"}`,
    mode: "dontAsk",
    project: ASKS_TOUCH,
    seconds: 30,
    holds: ({ ran, read, stub }) => {
      assert.equal(ran, false);
      assert.match(read, /nobody can be asked here/);
      assert.deepEqual(stub.carried, []);
    },
  },
  {
    name: "Claude Code's own question, dismissed by the person at the terminal",
    call: COLOR,
    keys: [
      [20, "\x1b"],
      [24, "go on"],
      [26, "\r"],
    ],
    seconds: 34,
    holds: ({ stub, read, screen }) => {
      assert.match(screen, /Which color\?/);
      assert.match(read, /doesn't want to proceed/);
      assert.equal(stub.questions[0]?.over, "refused_there");
      assert.doesNotMatch(read, /ask on githost instead/);
    },
  },
  {
    name: "a reply to the agent's own questions: a choice with a note, and two choices",
    call: DATABASE,
    answer: (stub, q) =>
      stub.reply(q, [
        { picked: [0], words: "On permission from Ana." },
        { picked: [0, 1], words: null },
      ]),
    seconds: 30,
    holds: ({ stub, read, screen }) => {
      const [q] = stub.questions;
      assert.equal(q?.args.tool, "AskUserQuestion");
      assert.match(String(q.args.input), /Which database\?/);
      assert.match(screen, /Which database\?/, "the terminal showed it too");
      assert.match(
        read,
        /Which database\?[\\"]+=[\\"]+Postgres \(Recommended\)[\\"]+ notes: On permission from Ana\./,
      );
      assert.match(read, /Which regions\?[\\"]+=[\\"]+East, North/);
      assert.equal(q.over, "allowed");
    },
  },
  {
    // An agent that asks in its first seconds (githost#948).
    name: "the agent's own question, asked before githost has its session at work: told a little later, and answered",
    early: 3,
    call: DATABASE,
    answer: (stub, q) =>
      stub.reply(q, [
        { picked: [0], words: null },
        { picked: [0], words: null },
      ]),
    seconds: 40,
    holds: ({ stub, read }) => {
      assert.equal(stub.carried.filter((a) => a.open !== undefined).length, 4);
      assert.equal(stub.questions[0]?.over, "allowed");
      assert.match(read, /Which regions\?[\\"]+=[\\"]+East/);
    },
  },
  {
    name: "a yes that waited on githost: the command runs with nobody asked, and only once",
    waits: "touch ran && echo did-it",
    keys: [
      [
        16,
        'CALL Bash {"command":"touch ran && echo did-it","description":"Again"}',
      ],
      [18, "\r"],
    ],
    seconds: 34,
    holds: ({ stub, ran, read }) => {
      assert.equal(ran, true);
      assert.match(read, /did-it/);
      const [first, second] = stub.questions;
      assert.deepEqual([first?.id, first?.over], ["y1", "allowed"]);
      assert.equal(stub.questions.length, 2);
      assert.equal(second?.over, undefined, "the next is asked about");
    },
  },
  {
    // Its person's own rules come first: Claude Code never asks, so nothing comes for the yes.
    name: "a yes that waited on githost, for what the person's own settings refuse: refused",
    waits: "touch ran && echo did-it",
    project: { permissions: { deny: ["Bash(touch:*)"] } },
    seconds: 30,
    holds: ({ stub, ran }) => {
      assert.equal(ran, false);
      assert.deepEqual(stub.questions, []);
    },
  },
  {
    name: "a reply to the agent's own questions, in the person's words alone",
    call: COLOR,
    answer: (stub, q) =>
      stub.reply(q, [{ picked: [], words: "Neither: keep the gray." }]),
    seconds: 30,
    holds: ({ stub, read }) => {
      assert.match(read, /Which color\?[\\"]+=[\\"]+Neither: keep the gray\./);
      assert.equal(stub.questions[0]?.over, "allowed");
    },
  },
  {
    name: "the agent's own question, closed on githost with a word that reads like a refusal",
    call: COLOR,
    answer: (stub, q) => stub.answer(q, false, "You don't need permission."),
    seconds: 30,
    holds: ({ stub, read }) => {
      assert.match(read, /Go on with your best guess/);
      assert.match(read, /They said: You don't need permission\./);
      assert.doesNotMatch(read, /ask on githost instead/);
      assert.equal(stub.questions[0]?.over, "refused");
    },
  },
  {
    name: "the agent's own question, answered at the terminal",
    call: COLOR,
    keys: [[22, "\r"]],
    seconds: 32,
    holds: ({ stub, read }) => {
      assert.match(read, /Which color\?[\\"]+=[\\"]+Green/);
      assert.equal(stub.questions[0]?.over, "allowed_there");
    },
  },
  {
    // As from a githost that has gone back a release: the terminal still has the question.
    name: "a reply with nothing in it that can be read, then an answer at the terminal",
    call: COLOR,
    keys: [[22, "\r"]],
    answer: (stub, q) => stub.reply(q, undefined),
    seconds: 32,
    holds: ({ stub, read }) => {
      assert.match(read, /Which color\?[\\"]+=[\\"]+Green/);
      assert.equal(stub.questions[0]?.over, "only_there");
    },
  },
  {
    name: "Claude Code's own question, refused in a window somebody opened",
    call: COLOR,
    mode: "dontAsk",
    window: true,
    seconds: 30,
    holds: ({ read }) => {
      assert.match(read, /Permission to use AskUserQuestion has been denied/);
      assert.doesNotMatch(read, /ask on githost instead/);
    },
  },
  {
    name: "claude -p, where nobody can be asked",
    headless: true,
    seconds: 30,
    holds: ({ stub, ran }) => {
      assert.equal(ran, false);
      assert.deepEqual(stub.questions, []);
    },
  },
];

async function run(c: Case): Promise<string | undefined> {
  const base = mkdtempSync(join(tmpdir(), "question-"));
  const config = join(base, "config");
  const work = join(base, "work");
  mkdirSync(config);
  mkdirSync(work);
  writeFileSync(
    join(config, ".claude.json"),
    JSON.stringify({
      numStartups: 1,
      hasCompletedOnboarding: true,
      projects: { [realpathSync(work)]: { hasTrustDialogAccepted: true } },
    }),
  );
  writeFileSync(
    join(config, "settings.json"),
    JSON.stringify({
      permissions: { defaultMode: "default" },
      // Claude Code asks its maker about a page's site before it fetches it, and there's no network here.
      skipWebFetchPreflight: true,
    }),
  );
  if (c.project !== undefined) {
    mkdirSync(join(work, ".claude"));
    writeFileSync(
      join(work, ".claude", "settings.json"),
      JSON.stringify(c.project),
    );
  }
  const there = join(realpathSync(work), "harbor", "tides");
  if (c.pointsFrom !== undefined) {
    mkdirSync(dirname(there), { recursive: true });
    if (c.isLink === true) symlinkSync(mkdtempSync(join(base, "o-")), there);
    else mkdirSync(there);
  }
  const stub = await startStub({
    ...(c.pointsFrom === undefined
      ? {}
      : {
          pointsFrom: c.pointsFrom,
          pointsTo: there,
          pointsSlow: c.slowMs ?? 0,
          ...(c.more === undefined
            ? {}
            : { pointsPart: true, pointsFrom: c.pointsFrom + c.more }),
          waits: `cd ${there} && ${c.pointsFrom}`,
        }),
    shared: c.window === true && c.unshared !== true,
    runner: c.window !== true,
    computer: c.window === true,
    older: c.older === true,
    early: c.early ?? 0,
    ...(c.waits === undefined ? {} : { waits: c.waits }),
  });
  // As a runner starts one: githost knows the session, and what's said in it goes there.
  if (c.window !== true || c.project !== undefined)
    stub.setSession({
      id: "run-1",
      started_at: new Date().toISOString(),
      started_by: "owner",
      message: "",
    });
  const model = await startModel();
  const driver = join(base, "drive.py");
  writeFileSync(driver, DRIVER);
  const prompt =
    c.call ??
    'CALL Bash {"command":"touch ran && echo did-it","description":"Try it"}';
  const args = [
    ...(c.mode === undefined ? [] : ["--permission-mode", c.mode]),
    "--model",
    "claude-made-up",
    "--strict-mcp-config",
    "--mcp-config",
    JSON.stringify({
      mcpServers: {
        githost: { type: "http", url: stub.url },
      },
    }),
    "--plugin-dir",
    c.window === true && c.rules !== "unsaid"
      ? withoutRules(PLUGIN, base, c.rules)
      : PLUGIN,
    "--debug-file",
    join(base, "debug.log"),
  ];
  const env = {
    ...process.env,
    CLAUDE_CONFIG_DIR: config,
    ANTHROPIC_BASE_URL: model.url,
    CLAUDE_CODE_OAUTH_TOKEN: "made-up",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
    TERM: "xterm-256color",
    ...(c.window === true ? {} : { GITHOST_SESSION: "nonce-1" }),
  };
  const shown = join(base, "screen");
  const typed: [number, string][] = [
    [8, prompt],
    [10, "\r"],
    ...(c.keys ?? []),
  ];
  const p =
    c.headless === true
      ? spawn(CLAUDE, [...args, "-p", prompt], {
          cwd: work,
          env,
          stdio: "ignore",
          timeout: c.seconds * 1000,
        })
      : spawn(
          "python3",
          [
            "-I",
            driver,
            shown,
            JSON.stringify(typed),
            String(c.seconds),
            CLAUDE,
            ...args,
          ],
          { cwd: work, env, stdio: "ignore" },
        );
  const over = new Promise<void>((ok) => p.on("exit", () => ok()));
  const until = Date.now() + c.seconds * 1000;
  while (
    stub.questions.length === 0 &&
    Date.now() < until &&
    p.exitCode === null
  ) {
    const file = /there is no file at (\S+?\.md)/.exec(
      model.asked.join("\n"),
    )?.[1];
    if (c.plan !== undefined && file !== undefined && !existsSync(file)) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, c.plan);
    }
    await sleep(100);
  }
  const q = stub.questions[0]?.id;
  if (q !== undefined) await c.answer?.(stub, q, (ms) => freeze(p.pid, ms));
  await over;
  const screen = existsSync(shown) ? plain(readFileSync(shown, "utf8")) : "";
  try {
    c.holds({
      stub,
      ran: existsSync(join(work, "ran")),
      made: (file) => existsSync(join(work, file)),
      read: model.asked.join("\n"),
      screen,
    });
    return undefined;
  } catch (e) {
    const log = readFileSync(join(base, "debug.log"), "utf8")
      .split("\n")
      .filter((l) => /githost|PermissionRequest/.test(l));
    return [
      String(e),
      `questions: ${JSON.stringify(stub.questions)}`,
      `screen: ${screen.slice(-1500)}`,
      `log: ${log.slice(-25).join("\n").slice(-5000)}`,
    ].join("\n");
  } finally {
    model.close();
    await stub.close();
  }
}

/** Sessions at once: with many more, one can be too slow to start to take its first words. */
const AT_ONCE = 8;
const waiting = CASES.filter((c) => c.name.includes(process.argv[2] ?? ""));
const results: { name: string; failed: string | undefined }[] = [];
await Promise.all(
  Array.from({ length: AT_ONCE }, async () => {
    for (let c = waiting.shift(); c !== undefined; c = waiting.shift())
      results.push({ name: c.name, failed: await run(c) });
  }),
);
for (const { name, failed } of results)
  console.log(
    failed === undefined ? `held: ${name}` : `FAILED: ${name}\n${failed}\n`,
  );
process.exit(results.some((r) => r.failed !== undefined) ? 1 : 0);
