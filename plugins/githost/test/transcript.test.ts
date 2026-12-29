// githost's plugin sending an agent's transcript from a person's own machine (requirements §7):
// scrubbed here before anything leaves, whole lines at a time, only once githost takes it, and
// found again where githost's copy ends.
//
//   node --test plugins/githost/test/transcript.test.ts

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { findLeaks } from "../../../packages/lib/src/leaked.ts";
import { keepConversation } from "../../../packages/lib/src/conversation.ts";
import { KNOWN_KEYS } from "../../../packages/lib/src/known-keys.ts";
import {
  endedAs,
  parse,
  sentOut,
} from "../../../packages/lib/src/transcript.ts";

const byteLength = (text: string): number =>
  new TextEncoder().encode(text).byteLength;
import {
  type Dock,
  type Heard,
  type Host,
  type Rules,
  clearedFrom,
  dock,
  GITHOST_TOKEN,
  hideHome,
  KEPT_BEFORE,
  lateFrom,
  lateNext,
  LATE_TO,
  KEY_PREFIXES,
  logged,
  PIECE_BYTES,
  saidNo,
  Shipper,
  Unreached,
  shipId,
  maskKnown,
  scrub,
} from "../hooks/register.ts";
import { bareHost } from "./stub.ts";

const SECRET = "A".repeat(20) + "b".repeat(23);
const TOKEN = `ghp_${SECRET}.1.4242`;
const STAND_IN = "sk-ant-api03-githostStandIn" + "x7Q2".repeat(10);
const ANTHROPIC = "sk-ant-api03-" + "Zq9".repeat(30);
/** The engine's masking, as a stand-in: a password after `password=`. */
const redact = async (t: string): Promise<string> =>
  t.replace(/password=\S+/g, "password=[REDACTED]");

void describe("scrubbing on the machine", () => {
  void test("a line with a githost token, a held-back stand-in, a known key and a password reaches githost masked, still JSON", async () => {
    const line = JSON.stringify({
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            content: `GITHOST_TOKEN=${TOKEN}\n${STAND_IN} ${ANTHROPIC} password=hunter2`,
          },
        ],
      },
    });
    const out = await scrub(line + "\n", redact);
    assert.ok(out.endsWith("\n"));
    const parsed = JSON.parse(out) as {
      message: { content: { content: string }[] };
    };
    const text = parsed.message.content[0]?.content ?? "";
    assert.ok(!text.includes(SECRET), "the token's secret");
    assert.ok(
      text.includes("ghp_" + "*".repeat(43) + ".1.4242"),
      "the token's shape stays",
    );
    assert.ok(!text.includes("githostStandIn"), "the stand-in");
    assert.ok(!text.includes("Zq9Zq9"), "the known key");
    assert.ok(
      text.includes("password=[REDACTED]") && !text.includes("hunter2"),
      "the engine's find",
    );
  });

  void test("a line that isn't JSON is masked as text; the same text always scrubs to the same bytes", async () => {
    const text = `not json ${TOKEN}\n{"a":"${TOKEN}"}\n`;
    const once = await scrub(text, redact);
    assert.equal(once, await scrub(text, redact));
    assert.ok(!once.includes(SECRET));
    assert.equal(
      once.split("\n")[0],
      "not json ghp_" + "*".repeat(43) + ".1.4242",
    );
  });

  void test("a credential lying across the engine's most for one call is still found", async () => {
    const said = "w".repeat(99_980) + " password=" + "s".repeat(40) + " end";
    const out = await scrub(JSON.stringify({ said }) + "\n", (text) => {
      assert.ok(text.length <= 100_000);
      return redact(text);
    });
    assert.ok(!out.includes("sss"));
    assert.ok(out.includes("password=[REDACTED] end"));
  });

  void test("a long text with no white space isn't cut inside a credential", async () => {
    // One only the engine knows, lying across the most it takes at once.
    const secret = "tok_" + "Zq9".repeat(30);
    const whole: string[] = [];
    const said = "w,".repeat(49_980) + secret + ",end";
    const out = await scrub(JSON.stringify([said]) + "\n", async (text) => {
      assert.ok(text.length <= 100_000);
      if (text.includes(secret)) whole.push(text);
      return text.replaceAll(secret, "[REDACTED]");
    });
    assert.ok(whole.length > 0);
    assert.ok(!out.includes("Zq9"));
  });

  void test("a secret only its key gives away is masked, in the line's own JSON and in JSON inside a string", async () => {
    // As the engine does: a password by the name beside it, in JSON or as key=value.
    const engine = async (t: string): Promise<string> =>
      t
        .replace(/("password":\s*")[^"\\]+/g, "$1[REDACTED]")
        .replace(/password=\S+/g, "password=[REDACTED]");
    const out = await scrub('{"password":"hunter2","n":1}\n', engine);
    assert.deepEqual(JSON.parse(out), { password: "[REDACTED]", n: 1 });
    const nested = JSON.stringify({ text: '{"password":"hunter2"}' }) + "\n";
    assert.ok(!(await scrub(nested, engine)).includes("hunter2"));
  });

  void test("a line whose JSON the masking would break is masked string by string", async () => {
    const greedy = async (t: string): Promise<string> =>
      t.replace(/password.*/g, "[REDACTED]");
    const out = await scrub('{"password":"hunter2","n":1}\n', greedy);
    assert.deepEqual(JSON.parse(out), { password: "[REDACTED]", n: 1 });
  });

  void test("a token right after a color code or an escaped newline is masked", () => {
    for (const before of [
      "\u001b[32m",
      "\\u001b[1;32m",
      "\\x1b[0m",
      "\\n",
      "\\\\n",
      "\\t",
    ]) {
      assert.ok(!maskKnown(before + TOKEN).includes(SECRET), before);
      assert.ok(!maskKnown(before + ANTHROPIC).includes("Zq9"), before);
    }
  });

  void test("no email address leaves, the person's own or anyone's, wherever a line has it", async () => {
    for (const said of [
      "jos\u00e9@example.org",
      "ada@b\u00fccher.example",
      "o'ada@example.org",
      "\u0430\u0434\u0430@\u043f\u043e\u0447\u0442\u0430.\u0440\u0444",
    ])
      assert.equal(maskKnown(said), "[email]");
    const address = "ada.k+work@mail.example.org";
    const lines = [
      {
        type: "user",
        message: { content: `I'm ${address}, also <${address}>.` },
      },
      { type: "attachment", attachment: { text: `userEmail\n${address}.\n` } },
      { type: "user", by: address, [address]: 1 },
      {
        type: "user",
        message: `https://example.org/?u=${encodeURIComponent(address)}&n=1`,
      },
      { type: "user", message: JSON.stringify({ email: address }) },
      { type: "user", [`x\n${address}`]: `line\n${address}` },
      { type: "user", message: "Author: A Person <ADA@EXAMPLE.ORG>" },
    ];
    const out = await scrub(
      lines.map((l) => JSON.stringify(l) + "\n").join("") +
        '{"type":"user","message":"ada.k\\u0040mail.example.org"}\n' +
        `not json ${address}\n`,
      redact,
    );
    assert.doesNotMatch(out, /ada|mail\.example/i);
    assert.equal(out.split("\n").length, lines.length + 3);
    // What only looks like one stays: how a repository or a package is named.
    for (const said of [
      "git@github.com:mona/kiosk.git",
      "react@19.2.0",
      "@types/node",
    ])
      assert.equal(maskKnown(said), said);
  });

  void test("an unfinished last line is left as it is (the shipper never sends one)", async () => {
    assert.equal(await scrub('{"a":1}\n{"b"', redact), '{"a":1}\n{"b"');
  });
});

void describe("the copy of githost's own patterns", () => {
  void test("finds exactly the tokens packages/lib's leaked.ts finds", () => {
    const cases = [
      TOKEN,
      `x${TOKEN}`,
      `\\u001b[32m${TOKEN}`,
      `_${TOKEN}`,
      `${TOKEN}9`,
      `gho_${SECRET}.12.9007199254740991`,
      `ghx_${SECRET}.1.1`,
      `ghp_${SECRET.slice(1)}.1.1`,
      `ghp_${SECRET}.0.1`,
      `see ghn_${SECRET}.3.77 and ghr_${SECRET}.4.88 here`,
      `ghw_${SECRET}.1.5 ghb_${SECRET}.1.6 ghm_${SECRET}.1.7`,
      `github_pat_${SECRET}.1.4242 xgithub_pat_${SECRET}.1.8`,
    ];
    for (const c of cases) {
      const lib = findLeaks(new TextEncoder().encode(c), Infinity).leaks.map(
        (l) => l.token,
      );
      const ours = [...c.matchAll(GITHOST_TOKEN)].map((m) => m[0]);
      assert.deepEqual(ours, lib, c);
    }
  });

  void test("knows every prefix packages/lib's known-keys.ts knows", () => {
    for (const k of KNOWN_KEYS)
      for (const p of k.prefixes) assert.ok(KEY_PREFIXES.includes(p), p);
    for (const k of KNOWN_KEYS)
      for (const p of k.prefixes)
        assert.equal(maskKnown(p + "Q".repeat(24)), p + "*".repeat(24), p);
  });
});

const ADA = "https://githost.test 7";
const RUN = { session: "0123456789abcdef0123", who: ADA };
const PATH = "/t.jsonl";
const N1 = shipId("n1", ADA);
const N2 = shipId("n2", ADA);
const N3 = shipId("n3", ADA);

/** A session starting on the file as it is now, hearing githost's answer as it stands. */
const begin = async (
  w: { dock: Dock; heard: () => Heard },
  ship: Shipper,
  nativeId: string,
  run: { session: string; who: string },
): Promise<void> => {
  open = nativeId;
  await ship.begun(
    { nativeId, path: PATH, size: await w.dock.size(PATH), at: NOW },
    run,
    w.heard(),
  );
};
/** The conversation open in the session that reads its rules now. */
let open = "";

/** When these tests' conversations began, and said all they say. */
const NOW = Date.now();
/** A line of the conversation, as Claude Code writes one. */
const line = (type: string, more: object, at = NOW): string =>
  JSON.stringify({ type, timestamp: new Date(at).toISOString(), ...more }) +
  "\n";
const message = (text: string): object => ({
  message: { content: [{ type: "text", text }] },
});
const say = (text: string, at = NOW): string => line("user", message(text), at);

/**
 * A transcript file and githost, in memory. `sent` is every text handed to githost, taken or not.
 * `earlier`, true unless said: a yes sends what came before it too, as these tests mostly want; the
 * yes that sends from then on has tests of its own. `pictured` is every picture handed to githost, taken
 * or not, by its name's first letters.
 */
function world(opts: {
  answer: "githost" | "unasked" | "machine";
  earlier?: boolean;
  /** The yes covers pictures too: true unless said. */
  pictures?: boolean;
  /** The yes covers subagents too: true unless said. */
  subagents?: boolean;
}) {
  let file = new Uint8Array();
  /** Each githost session's copy, and those closed: RUN's is `held`, and `final` says it's closed. */
  const copies = new Map<string, string[]>();
  const copyOf = (session: string): string[] => {
    const copy = copies.get(session) ?? [];
    copies.set(session, copy);
    return copy;
  };
  const closed = new Set<string>();
  const held = copyOf(RUN.session);
  const sent: { session: string; text: string }[] = [];
  const pictured: string[] = [];
  let answer = opts.answer;
  let pictures = opts.pictures ?? true;
  let subagents = opts.subagents ?? true;
  /** Files beside the transcript, by path. */
  const beside = new Map<string, { text: string; mtimeMs: number }>();
  /** What githost keeps of each subagent, by its call, and every one handed to it. */
  const helpers = new Map<string, { state: string; text: string }>();
  const handed: string[] = [];
  /** What the window was told. */
  const said: string[] = [];
  let yeses = 1;
  const state = {
    get answer(): Heard["transcripts"] {
      return answer;
    },
    /** As githost does, each yes after another answer has a mark of its own. */
    set answer(now) {
      if (now === "githost" && answer !== "githost") yeses++;
      answer = now;
    },
    get pictures(): boolean {
      return pictures;
    },
    /** One that takes pictures back makes the next another, as a no does. */
    set pictures(now) {
      if (pictures && !now) yeses++;
      pictures = now;
    },
    get subagents(): boolean {
      return subagents;
    },
    /** As with pictures. */
    set subagents(now) {
      if (subagents && !now) yeses++;
      subagents = now;
    },
    earlier: opts.earlier ?? true,
    final: false,
    rules: "clear" as Rules,
    refuse: undefined as string | undefined,
  };
  const mark = (): string | undefined =>
    answer === "githost" ? "yes" + String(yeses) : undefined;
  const kept = new Map<string, unknown>();
  const enc = new TextEncoder();
  const githostBytes = (session: string): number =>
    enc.encode(copyOf(session).join("")).byteLength;
  const dock: Dock = {
    append: async (session, offset, text, last, yes) => {
      sent.push({ session, text });
      // What's sent is what githost keeps of it, byte for byte: its copy of the rule is this one's.
      const bytes = enc.encode(text);
      assert.equal(
        new TextDecoder().decode(keepConversation(bytes, false)),
        text,
      );
      if (state.refuse !== undefined) return { refused: state.refuse };
      if (state.answer !== "githost") return { refused: "not-chosen" };
      if (text !== "" && yes !== mark()) return { refused: "changed" };
      // Closed by its last piece: more only of what was kept here, once that's chosen too.
      if (closed.has(session) && !state.earlier) return { refused: "closed" };
      const have = githostBytes(session);
      if (offset !== have) return { have };
      copyOf(session).push(text);
      if (last) closed.add(session);
      if (session === RUN.session) state.final = closed.has(session);
      return {
        bytes: githostBytes(session),
        final: closed.has(session),
        earlier: state.earlier,
        pictures: state.pictures,
        subagents: state.subagents,
        yes: mark(),
      };
    },
    subagent: async (_session, call, how, text, yes) => {
      handed.push(call);
      if (state.answer !== "githost" || !state.subagents) return "not-chosen";
      if (yes !== mark()) return "changed";
      const bytes = enc.encode(text);
      assert.equal(
        new TextDecoder().decode(keepConversation(bytes, false)),
        text,
      );
      helpers.set(call, { state: how, text });
      return undefined;
    },
    list: async (folder) =>
      [...beside]
        .filter(([p]) => p.startsWith(folder + "/"))
        .map(([p, f]) => ({
          name: p.slice(folder.length + 1),
          size: byteLength(f.text),
          mtimeMs: f.mtimeMs,
        })),
    picture: async (_session, { name }, yes) => {
      pictured.push(name.slice(0, 6));
      if (state.answer !== "githost" || !state.pictures) return "not-chosen";
      return yes === mark() ? undefined : "changed";
    },
    size: async () => file.byteLength,
    written: async () => file.byteLength,
    read: async (p, offset, length) => {
      const other = beside.get(p);
      return (other === undefined ? file : enc.encode(other.text)).slice(
        offset,
        offset + length,
      );
    },
    redact,
    home: async () => "/Users/ada", // paths-ok
    rules: async () => state.rules,
    current: async () => open,
    store: {
      get: async (k) => kept.get(k),
      set: async (k, v) => void kept.set(k, structuredClone(v)),
      delete: async (k) => void kept.delete(k),
      keys: async () => [...kept.keys()],
    },
    log: (text) => void said.push(text),
    now: () => Date.now(),
  };
  const write = (text: string): void => {
    const add = enc.encode(text);
    const next = new Uint8Array(file.byteLength + add.byteLength);
    next.set(file);
    next.set(add, file.byteLength);
    file = next;
  };
  const heard = (): Heard => ({
    transcripts: state.answer,
    earlier: state.earlier,
    pictures: state.pictures,
    subagents: state.subagents,
    yes: mark(),
  });
  return {
    beside,
    helpers,
    handed,
    said,
    pictured,
    dock,
    heard,
    write,
    held,
    sent,
    state,
    kept,
    githost: () => held.join(""),
  };
}

void describe("sending a session's transcript", () => {
  void test("keeps it on the machine until githost takes it, then sends whole lines, scrubbed, and closes it once the session ended", async () => {
    const w = world({ answer: "unasked" });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    const second = say("two");
    w.write(say(TOKEN) + second.slice(0, 20));
    await ship.ship(N1);
    assert.deepEqual(
      w.sent.map((c) => c.text),
      [""],
      "asked with no text: not one line left the machine",
    );
    const own = await ship.kept(N1);
    assert.ok(own !== undefined);
    assert.equal((await ship.sent(N1, own)).local, 0, "nothing counted");

    w.state.answer = "githost";
    await ship.ship(N1);
    assert.equal(w.githost(), say(`ghp_${"*".repeat(43)}.1.4242`));

    w.write(second.slice(20));
    await ship.ship(N1);
    assert.equal(
      w.githost().split("\n").length,
      3,
      "the second line once whole",
    );

    await ship.ended(N1);
    await ship.ship(N1);
    assert.equal(w.state.final, true);
    const closed = w.sent.length;
    await ship.ship(N1);
    assert.equal(w.sent.length, closed, "nothing more is tried");
  });

  void test("a person who says no later is heard before the next line leaves", async () => {
    const w = world({ answer: "githost" });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write(say("a1"));
    await ship.ship(N1);
    w.state.answer = "unasked";
    w.write(say("b2"));
    const before = w.sent.length;
    await ship.ship(N1);
    assert.deepEqual(
      w.sent.slice(before).map((c) => c.text),
      [""],
    );
  });

  void test("reads Claude Code's data rules: any rule holds, none is clear, and not known is neither", async () => {
    let rules: readonly string[] | undefined;
    const bare = bareHost();
    const $: Host = {
      ...bare,
      session: { ...bare.session, info: async () => ({ dataRules: rules }) },
    };
    for (const [given, want] of [
      [undefined, "unknown"],
      [["zdr"], "held"],
      [["a-later-rule"], "held"],
      [[], "clear"],
    ] as const) {
      rules = given;
      assert.equal(await dock($).rules(), want);
    }
  });

  void test("sends nothing until the session's data rules are known, then what waited", async () => {
    const w = world({ answer: "githost" });
    w.state.rules = "unknown";
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write(say("a1"));
    await ship.ship(N1);
    assert.deepEqual(w.sent, [], "githost isn't even asked");
    w.state.rules = "clear";
    await ship.ship(N1);
    assert.equal(w.githost(), say("a1"));
  });

  void test("a session a data rule held never goes: not once the rule is gone, not resumed, not from another session", async () => {
    const w = world({ answer: "githost" });
    w.state.rules = "held";
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write(say("a1"));
    await ship.ship(N1);
    w.state.rules = "clear";
    await ship.ship(N1);
    await ship.ended(N1);
    const later = Date.now() + 10 * 60_000;
    w.dock.now = () => later;
    const next = new Shipper(w.dock);
    await begin(w, next, "n2", { ...RUN, session: "f".repeat(20) });
    await next.catchUp(N2, ADA);
    const resumed = new Shipper(w.dock);
    await begin(w, resumed, "n1", RUN);
    await resumed.ship(N1);
    assert.deepEqual(w.sent, []);
  });

  void test("a session that never learned its data rules isn't sent on another's reading", async () => {
    const w = world({ answer: "githost" });
    w.state.rules = "unknown";
    const first = new Shipper(w.dock);
    await begin(w, first, "n1", RUN);
    w.write(say("a1"));
    await first.ended(N1);
    w.state.rules = "clear";
    const later = Date.now() + 10 * 60_000;
    w.dock.now = () => later;
    const next = new Shipper(w.dock);
    await begin(w, next, "n2", { ...RUN, session: "f".repeat(20) });
    await next.catchUp(N2, ADA);
    assert.deepEqual(w.sent, []);
  });

  void test("another agent's leftovers, or another githost's, are left for it, and still go when it's back", async () => {
    const w = world({ answer: "unasked" });
    const first = new Shipper(w.dock);
    await begin(w, first, "n1", RUN);
    w.write(say("a1"));
    await first.ship(N1);
    await first.ended(N1);
    const later = Date.now() + 10 * 60_000;
    w.dock.now = () => later;
    const before = w.sent.length;
    w.state.refuse = "no-session";
    for (const who of ["https://githost.test 8", "https://other.test 7"])
      await new Shipper(w.dock).catchUp(N2, who);
    assert.equal(w.sent.length, before, "nobody else's is even asked about");
    w.state.refuse = undefined;
    w.state.answer = "githost";
    await new Shipper(w.dock).catchUp(N3, ADA);
    assert.equal(w.githost(), say("a1"));
  });

  void test("a session that ends while a piece is going is still closed", async () => {
    const w = world({ answer: "githost" });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write(say("a1"));
    const append: Dock["append"] = w.dock.append.bind(w.dock);
    let ended: Promise<void> | undefined;
    w.dock.append = async (...call) => {
      if (call[2] !== "") await (ended ??= ship.ended(N1));
      return append(...call);
    };
    await ship.ship(N1);
    assert.ok(ended !== undefined);
    assert.equal(w.state.final, true);
  });

  void test("finds where githost's copy ends when the store forgot it", async () => {
    const w = world({ answer: "githost" });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write(`{"a":"${TOKEN}"}\n{"b":2}\n`);
    await ship.ship(N1);
    const before = w.githost();
    // How far it went is lost, a new line written: githost answers how much it has.
    w.kept.delete("transcript-sent/" + N1);
    w.write(say("c3"));
    await ship.ship(N1);
    assert.equal(w.githost(), before + say("c3"));
  });

  void test("never sends a piece over githost's most, and a line too long for one goes as a note", async () => {
    const w = world({ answer: "githost" });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    const big = "x".repeat(300 << 10);
    for (let i = 0; i < 8; i++) w.write(say(String(i) + big));
    w.write(say("y".repeat(PIECE_BYTES + 10)));
    w.write(say("after1"));
    await ship.ship(N1);
    for (const piece of w.held)
      assert.ok(new TextEncoder().encode(piece).byteLength <= PIECE_BYTES);
    const lines = w
      .githost()
      .split("\n")
      .filter((l) => l !== "");
    assert.equal(lines.length, 10);
    assert.match(lines[8] ?? "", /too long to send/);
    assert.equal(lines[9] + "\n", say("after1"));
  });

  void test("what an earlier session left goes from the next session on the machine", async () => {
    const w = world({ answer: "unasked" });
    const first = new Shipper(w.dock);
    await begin(w, first, "n1", RUN);
    w.write(say("a1"));
    await first.ship(N1);
    await first.ended(N1);
    // A while later the person says githost, and another session starts here.
    w.state.answer = "githost";
    const later = Date.now() + 10 * 60_000;
    w.dock.now = () => later;
    await new Shipper(w.dock).catchUp(N2, ADA);
    assert.equal(w.githost(), say("a1"));
    assert.equal(w.state.final, true);
  });

  void test("a session catching another up never undoes a data rule that comes into force there meanwhile", async () => {
    const w = world({ answer: "unasked" });
    const a = new Shipper(w.dock);
    await begin(w, a, "n1", RUN);
    w.write(say("while clear"));
    await a.ship(N1);
    const append: Dock["append"] = w.dock.append.bind(w.dock);
    w.state.answer = "githost";
    let turned = false;
    const racing: Dock["append"] = async (...call) => {
      const r = await append(...call);
      if (call[2] !== "" && !turned) {
        turned = true;
        // Under the rule, one session writes more and ends its turn while the other is sending.
        w.state.rules = "held";
        w.write(say("SECRET"));
        await a.ship(N1);
      }
      return r;
    };
    const later = Date.now() + 10 * 60_000;
    // The other session's dock: the same store and file, its own rules.
    const b = new Shipper({
      ...w.dock,
      append: racing,
      rules: async () => "clear",
      current: async () => "n2",
      now: () => later,
    });
    await b.catchUp(N2, ADA);
    assert.ok(turned, "the first piece went");
    assert.equal(w.githost(), say("while clear"));
    assert.equal((await b.kept(N1))?.rules, "held", "and it still says so");
  });

  void test("what a session wrote after it last read its rules isn't sent by the next, and holds the conversation opened again", async () => {
    const w = world({ answer: "unasked" });
    const died = new Shipper(w.dock);
    await begin(w, died, "n1", RUN);
    w.write(say("one"));
    await died.ship(N1);
    w.write(say("mid-turn"));
    // It died there. Another session sends what it vouched for, and no more.
    w.state.answer = "githost";
    const later = Date.now() + 10 * 60_000;
    w.dock.now = () => later;
    open = "n2";
    await new Shipper(w.dock).catchUp(N2, ADA);
    assert.equal(w.githost(), say("one"));
    const again = new Shipper(w.dock);
    await begin(w, again, "n1", RUN);
    w.write(say("after"));
    await again.ship(N1);
    assert.equal(w.githost(), say("one"));
    assert.equal((await again.kept(N1))?.why, "before");
  });

  void test("a conversation opened again after it ended goes on where it was, past Claude Code's own lines", async () => {
    const w = world({ answer: "githost" });
    const first = new Shipper(w.dock);
    await begin(w, first, "n1", RUN);
    w.write(say("one"));
    await first.ship(N1);
    await first.ended(N1);
    w.write('{"type":"mode","mode":"normal"}\n');
    const again = new Shipper(w.dock);
    await begin(w, again, "n1", RUN);
    w.write(say("two"));
    await again.ship(N1);
    assert.equal(w.githost(), say("one") + say("two"));
  });

  void test("a conversation that starts with text from before, as a fork does, is held, and the log says why", async () => {
    const w = world({ answer: "githost" });
    const logged: string[] = [];
    w.dock.log = (text) => void logged.push(text);
    w.write(say("said in another conversation"));
    const fork = new Shipper(w.dock);
    await begin(w, fork, "n1", RUN);
    w.write(say("said in this one"));
    await fork.ship(N1);
    await fork.ship(N1);
    assert.deepEqual(w.sent, []);
    assert.equal(logged.length, 1);
    assert.match(logged[0] ?? "", /text from before this session/);
  });

  void test("a session whose person opened another conversation doesn't vouch for the one it began on", async () => {
    const w = world({ answer: "githost" });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    open = "n2";
    w.write(say("written by another process"));
    await ship.ship(N1);
    assert.equal(w.githost(), "");
  });

  void test("what was said as one agent never goes up as another, on this githost or elsewhere, and is still the first one's to send", async () => {
    for (const who of ["https://githost.test 8", "https://other.test 7"]) {
      const w = world({ answer: "unasked" });
      const first = new Shipper(w.dock);
      await begin(w, first, "n1", RUN);
      w.write(say("said as the first"));
      await first.ship(N1);
      await first.ended(N1);
      // The same conversation opened again, connected as another agent.
      w.state.answer = "githost";
      const other = new Shipper(w.dock);
      const run = { session: "e".repeat(20), who };
      await begin(w, other, "n1", run);
      w.write(say("said as the other"));
      const asked = w.sent.length;
      await other.ship(shipId("n1", who));
      await other.ended(shipId("n1", who));
      assert.equal(w.sent.length, asked, "nothing of it, not even asked");
      assert.equal((await other.kept(shipId("n1", who)))?.why, "before");
      // The first agent's next session here sends what it vouched for, and none of the other's.
      const later = Date.now() + 10 * 60_000;
      w.dock.now = () => later;
      open = "n2";
      await new Shipper(w.dock).catchUp(N2, ADA);
      assert.equal(w.githost(), say("said as the first"));
      assert.ok(w.sent.every((c) => c.session === RUN.session));
    }
  });

  void test("open in two processes, a hold one of them wrote over is written again", async () => {
    const w = world({ answer: "githost" });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.state.rules = "held";
    await ship.ship(N1);
    const key = "transcript/" + N1;
    w.kept.set(key, { ...(w.kept.get(key) as object), rules: "clear" });
    await ship.ship(N1);
    assert.equal((w.kept.get(key) as { rules: string }).rules, "held");
    assert.deepEqual(w.sent, []);
  });

  void test("a conversation open as two agents at once: neither vouches for what the other writes", async () => {
    const w = world({ answer: "githost" });
    const logged: string[] = [];
    w.dock.log = (text) => void logged.push(text);
    const a = new Shipper(w.dock);
    await begin(w, a, "n1", RUN);
    w.write(say("as A, alone"));
    await a.ship(N1);
    const who = "https://githost.test 8";
    const b = new Shipper(w.dock);
    await begin(w, b, "n1", { session: "e".repeat(20), who });
    w.write(say("as B"));
    await a.ship(N1);
    await b.ship(shipId("n1", who));
    await a.ended(N1);
    await a.ship(N1);
    assert.equal(w.githost(), say("as A, alone"));
    assert.ok(logged.some((l) => l.includes("as another agent too")));
  });

  void test("only the conversation leaves: what else Claude Code keeps in its file stays, known or not, and where githost's copy ends is still found", async () => {
    const w = world({ answer: "githost" });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    const queued = line("attachment", {
      attachment: { type: "queued_command", prompt: "and this" },
    });
    const kept = [
      "session-owner",
      "api-request",
      "api-request-blob",
      "attachment",
      "data-flow-records",
      "a-later-type",
    ].map((t) => line(t, { text: "STAYS" }));
    w.write(kept.join("") + say("one") + "STAYS, not JSON\n");
    w.write(line("assistant", message("two")) + kept.join("") + queued);
    w.write(line("api-request-blob", { text: "STAYS".repeat(500_000) }));
    w.write(line("system", { subtype: "compact_boundary" }));
    await ship.ship(N1);
    const all =
      say("one") +
      line("assistant", message("two")) +
      queued +
      line("system", { subtype: "compact_boundary" });
    assert.equal(w.githost(), all);
    assert.ok(w.sent.every((c) => !c.text.includes("STAYS")));

    // How far it went is lost, with githost's copy ending inside what one read holds.
    w.kept.delete("transcript-sent/" + N1);
    w.write(kept.join("") + say("three"));
    await ship.ship(N1);
    assert.equal(w.githost(), all + say("three"));
  });

  void test("a fork whose history is copied in after it starts is held, by what its lines say", async () => {
    const before = NOW - 10 * 60_000;
    for (const copied of [
      say("said in another conversation", before),
      line("derived-from", {}) + say("copied just now"),
      JSON.stringify({ type: "user", ...message("no saying when") }) + "\n",
    ]) {
      const w = world({ answer: "githost" });
      const logged: string[] = [];
      w.dock.log = (text) => void logged.push(text);
      const fork = new Shipper(w.dock);
      await begin(w, fork, "n1", RUN);
      w.write(copied + say("said in this one"));
      await fork.ship(N1);
      w.write(say("and this"));
      await fork.ended(N1);
      await fork.ship(N1);
      assert.deepEqual(w.sent, []);
      assert.equal((await fork.kept(N1))?.why, "before");
      assert.match(logged[0] ?? "", /\((user|derived-from)\)/);
    }
  });

  void test("a conversation opened again long after goes on: its old lines were vouched for as they were written", async () => {
    const w = world({ answer: "githost" });
    const first = new Shipper(w.dock);
    await begin(w, first, "n1", RUN);
    w.write(say("one"));
    await first.ship(N1);
    await first.ended(N1);
    const later = NOW + 86_400_000;
    const again = new Shipper(w.dock);
    open = "n1";
    const size = await w.dock.size(PATH);
    await again.begun(
      { nativeId: "n1", path: PATH, size, at: later },
      RUN,
      w.heard(),
    );
    w.write(say("two", later));
    await again.ship(N1);
    assert.equal(w.githost(), say("one") + say("two", later));
  });

  void test("a line left unfinished as a session starts holds it: nothing says what it'll be", async () => {
    const w = world({ answer: "githost" });
    const text = say("another's");
    w.write(text.slice(0, 20));
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write(text.slice(20));
    await ship.ship(N1);
    assert.deepEqual(w.sent, []);
  });

  void test("a hold written while the file was being read stays", async () => {
    const w = world({ answer: "githost" });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write(say("one"));
    const read: Dock["read"] = w.dock.read.bind(w.dock);
    let turned = false;
    w.dock.read = async (...a) => {
      if (!turned) {
        turned = true;
        w.state.rules = "held";
        await ship.ended(N1);
      }
      return read(...a);
    };
    await ship.ship(N1);
    assert.ok(turned);
    const own = await ship.kept(N1);
    assert.deepEqual([own?.rules, own?.ended], ["held", true]);
    assert.deepEqual(w.sent, []);
  });

  void test("the session page shows the same of what was sent as of the whole file, and no field it doesn't show leaves", async () => {
    const w = world({ answer: "githost" });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    const extra = { requestId: "STAYS", userType: "STAYS", cwd: "/work/kiosk" };
    const text = (t: string): object => ({ type: "text", text: t, x: "STAYS" });
    const user = (content: unknown, more: object = {}): string =>
      line("user", { ...extra, ...more, message: { role: "user", content } });
    w.write(
      [
        user("a string"),
        user([text("<system-reminder>STAYS</system-reminder>and words")]),
        user("<system-reminder>STAYS</system-reminder>"),
        user("STAYS, Claude Code's own", { isMeta: true }),
        user("STAYS, a summary", { isCompactSummary: true }),
        user("<command-name>/status</command-name> STAYS"),
        user("<local-command-stdout>Account: STAYS</local-command-stdout>"),
        user("<local-command-stderr>STAYS</local-command-stderr>"),
        user("<bash-input>sign-in --now</bash-input>"),
        // An output holding the tags around it, or cut short, and reminders before, in and after one.
        ...[
          "<bash-stdout>a</bash-stdout>STAYS</bash-stdout><bash-stderr></bash-stderr>",
          "<bash-stdout></bash-stdout><bash-stderr>a</bash-stdout>STAYS</bash-stderr>",
          "<bash-stdout>STAYS, cut",
          "<bash-stdout>a<system-reminder>b</bash-stdout>STAYS<system-reminder>STAYS</system-reminder>",
        ].flatMap((t) => [user(t), user("<bash-input>ls</bash-input>" + t)]),
        user(
          "<bash-stdout>STAYS\n</bash-stdout><bash-stderr>STAYS</bash-stderr>",
        ),
        user(
          [
            {
              type: "tool_result",
              tool_use_id: "t1",
              x: "STAYS",
              content: [
                text("an answer"),
                { type: "image", source: { data: "STAYS" } },
              ],
            },
          ],
          { toolUseResult: { x: "STAYS" } },
        ),
        line("assistant", {
          ...extra,
          message: {
            id: "STAYS",
            usage: { x: "STAYS" },
            content: [
              { type: "thinking", thinking: "hm", signature: "STAYS" },
              { type: "redacted_thinking", data: "STAYS" },
              text("said"),
              {
                type: "tool_use",
                id: "t1",
                name: "Read",
                input: { file_path: "/work/kiosk/a.ts" },
              },
            ],
          },
        }),
        user("Stop hook feedback:\ngithost: a message waits.", {
          isMeta: true,
          hookText: true,
        }),
        user("Stop hook feedback:\nSTAYS", { isMeta: true, hookText: true }),
        line("system", { subtype: "api_error", error: { headers: "STAYS" } }),
        line("system", { subtype: "compact_boundary", x: "STAYS" }),
        ...["and this", "<task-notification>STAYS</task-notification>"].map(
          (prompt) =>
            line("attachment", {
              attachment: { type: "queued_command", prompt, x: "STAYS" },
            }),
        ),
      ].join(""),
    );
    await ship.ship(N1);
    assert.doesNotMatch(w.githost(), /STAYS/);
    const page = (t: string): unknown => {
      const { rows, answers } = parse(t);
      return {
        rows: rows.map((r) => ({ ...r, n: 0 })),
        answers: answers.map((a) => ({ ...a, n: 0 })),
      };
    };
    const whole = new TextDecoder().decode(await w.dock.read(PATH, 0, 1 << 20));
    assert.deepEqual(page(w.githost()), page(whole));
    assert.equal(parse(w.githost()).rows.length, 19);
    assert.match(
      JSON.stringify(page(w.githost())),
      /"! sign-in --now".*"\(What it printed isn't shown\. Claude's answer may repeat it\.\)"/,
    );
  });

  void test("what leaves is what githost-runner sends of the same lines", async () => {
    const stars = (n: number): string => "*".repeat(n);
    const filled = [
      ["$MASKEDTOKEN", `ghp_${stars(43)}.1.4242`],
      ["$MASKEDKEY", "sk-ant-api03-" + stars(90)],
      ["$MASKEDSTANDIN", stars(54)],
      ["$TOKEN", TOKEN],
      ["$MASKEDFINE", `github_pat_${stars(43)}.1.4242`],
      ["$FINE", `github_pat_${SECRET}.1.4242`],
      ["$MASKEDOWN", `ghm_${stars(43)}.1.4242`],
      ["$OWN", `ghm_${SECRET}.1.4242`],
      ["$KEY", ANTHROPIC],
      ["$STANDIN", "githostStandIn" + "x7Q2".repeat(10)],
      ["$HOME", "/Users/ada"], // paths-ok
    ].reduce(
      (text, [name = "", value = ""]) => text.replaceAll(name, value),
      readFileSync(
        new URL(
          "../../../crates/githostd/src/said-cases.json",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    const { cases } = JSON.parse(filled) as {
      cases: {
        what: string;
        lines?: unknown[];
        sends?: unknown[];
        texts?: [string, string | null][];
      }[];
    };
    const isObject = (l: unknown): l is object =>
      typeof l === "object" && l !== null && !Array.isArray(l);
    const untimed = (l: unknown): unknown =>
      isObject(l) ? { ...l, timestamp: undefined } : l;
    const sent = async (lines: unknown[]): Promise<unknown[]> => {
      const w = world({ answer: "githost" });
      const ship = new Shipper(w.dock);
      await begin(w, ship, "n1", RUN);
      // Said now, as a line from before the session, or that doesn't say when, is held here.
      const now = { timestamp: new Date(NOW).toISOString() };
      w.write(
        lines
          .map((l) => (isObject(l) ? { ...l, ...now } : l))
          .map((l) => JSON.stringify(l) + "\n")
          .join(""),
      );
      await ship.ship(N1);
      return w
        .githost()
        .split("\n")
        .filter((l) => l !== "")
        .map((l) => untimed(JSON.parse(l)));
    };
    const user = (content: unknown): object => ({
      type: "user",
      message: { content },
    });
    for (const { what, lines, sends, texts = [] } of cases) {
      if (lines !== undefined)
        assert.deepEqual(await sent(lines), sends?.map(untimed), what);
      for (const [given, text] of texts)
        assert.deepEqual(
          await sent([user(given)]),
          text === null ? [] : [untimed(user([{ type: "text", text }]))],
          `${what}: ${given}`,
        );
    }
  });

  void test("the person's home folder goes as ~, in a path and in a project folder's name", async () => {
    const w = world({ answer: "githost" });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write(
      line("user", {
        cwd: "/Users/ada/kiosk", // paths-ok: a made-up home, what hideHome masks
        ...message("/Users/ada/kiosk/a.ts ~/.claude/projects/-Users-ada-kiosk"), // paths-ok: a made-up home, what hideHome masks
      }),
    );
    await ship.ship(N1);
    assert.equal(
      w.githost(),
      line("user", {
        cwd: "~/kiosk",
        ...message("~/kiosk/a.ts ~/.claude/projects/-home-kiosk"),
      }),
    );
    assert.equal(
      hideHome("/Users/adam /Users/ada.", "/Users/ada"), // paths-ok
      "/Users/adam ~.", // paths-ok
    );
    assert.equal(
      hideHome("a -root flag, /root/x", "/root"),
      "a -root flag, ~/x",
    );
    for (const path of ["%2FUsers%2Fada", "\\/Users\\/ada"])
      assert.equal(hideHome(path + "/x", "/Users/ada"), "~/x"); // paths-ok
    const win = "C:\\Users\\ada";
    assert.equal(hideHome(JSON.stringify(win + "\\x"), win), '"~\\\\x"');
    const device = "\\\\?\\C:\\Users\\ada\\x";
    assert.equal(hideHome(device, win), "\\\\?\\~\\x");
    const share = "\\\\server\\ada";
    assert.equal(hideHome(JSON.stringify(share + "\\x"), share), '"~\\\\x"');
    assert.equal(hideHome("C:/Users/ada/x", win), "~/x"); // paths-ok: a made-up home, what hideHome masks
    assert.equal(hideHome("C:%5C%5CUsers%5C%5Cada", win), "~");
    assert.equal(hideHome("/a", ""), "/a");
    // Nested JSON doubles its backslashes at every level: a long run mustn't stall the session.
    const run = "\\".repeat(300_000) + "%5c".repeat(100_000);
    const mac = "/Users/ada"; // paths-ok
    const began = performance.now();
    for (const home of [mac, win, share])
      assert.equal(hideHome(run + "x", home), run + "x");
    assert.equal(
      hideHome("\\".repeat(300_000) + "/Users/ada/x", "/Users/ada"), // paths-ok: a made-up home, what hideHome masks
      "~/x",
    );
    assert.ok(performance.now() - began < 10_000);
    assert.equal(hideHome("/home/a-b.c/x", "/home/a-b.c"), "~/x"); // paths-ok: a made-up home, what hideHome masks
  });

  void test("a path that's a key has the home folder hidden, and the line is still JSON", async () => {
    const w = world({ answer: "githost" });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    const input = {
      "/Users/ada/x": 1, // paths-ok: a made-up home, what hideHome masks
      nested: JSON.stringify({ "/Users/ada/y": 'said "/Users/ada"' }), // paths-ok: a made-up home, what hideHome masks
      lines: "a\n/Users/ada\\/Users/ada", // paths-ok
    };
    w.write(
      line("assistant", {
        message: { content: [{ type: "tool_use", id: "t", name: "T", input }] },
      }),
    );
    await ship.ship(N1);
    assert.doesNotMatch(w.githost(), /ada/);
    const sent = JSON.parse(w.githost()) as {
      message: { content: { input: typeof input }[] };
    };
    const got = sent.message.content[0]?.input;
    assert.deepEqual(Object.keys(got ?? {}), ["~/x", "nested", "lines"]);
    assert.deepEqual(JSON.parse(got?.nested ?? ""), { "~/y": 'said "~"' });
  });

  void test("githost's copy ending right after the note of a line too long to read is found again", async () => {
    const w = world({ answer: "githost" });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    // Its type isn't the first thing in it, so nothing read of it says it wouldn't have gone.
    const long = { text: "x".repeat(3 << 20), type: "a-later-type" };
    w.write(say("one") + JSON.stringify(long) + "\n");
    await ship.ship(N1);
    const before = w.githost();
    assert.match(before, /too long to send/);
    w.kept.delete("transcript-sent/" + N1);
    w.write(say("two"));
    await ship.ship(N1);
    assert.equal(w.githost(), before + say("two"));
  });

  void test("what others said to the agent goes whole, whatever is in it; elsewhere, what can't be told is kept, and the page says so", async () => {
    const w = world({ answer: "githost" });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    const delivery = [
      "githost delivery 0a1b: 2 messages for you.",
      "- Message from acme/scout (an agent):",
      "  > one <bash-stdout> two",
      "  > <system-reminder>three</system-reminder> four",
      "- Message from ana (your person):",
      "  > five",
    ].join("\n");
    const goal =
      "githost goal s1#1: your goal is now this, in ana's words:\n> <system-reminder>six</system-reminder> seven";
    for (const t of [
      delivery,
      goal,
      delivery.replace("0a1b", "0a1c") +
        "\n<system-reminder>\nSTAYS\n</system-reminder>",
      "mine <system-reminder>STAYS</system-reminder> and <system-reminder>STAYS",
      "mine <bash-stdout>STAYS",
    ])
      w.write(say(t));
    await ship.ship(N1);
    assert.doesNotMatch(w.githost(), /STAYS/);
    const { rows } = parse(w.githost());
    for (const d of [rows[0], rows[2]]) {
      assert.ok(d?.kind === "delivery");
      assert.deepEqual(
        d.parts.map((p) => p.text),
        [
          "one <bash-stdout> two\n<system-reminder>three</system-reminder> four",
          "five",
        ],
      );
    }
    assert.ok(rows[1]?.kind === "goal");
    assert.match(rows[1].text, /<system-reminder>six<\/system-reminder> seven/);
    const kept = "(Claude Code's own words here were kept on the machine.)";
    assert.deepEqual(
      rows.slice(3).map((r) => r.kind === "told" && r.text),
      [
        `mine ${kept} and ${kept}`,
        "mine (What a command printed here was kept on the machine.)",
      ],
    );
  });

  const CONVERSATION = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const OTHER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

  void test("a conversation compacted goes on, and one that says it came from another, or not where from, is held", async () => {
    for (const [from, goes] of [
      [{ sessionId: CONVERSATION, sessions: [CONVERSATION] }, true],
      [{ sessionId: CONVERSATION, sessions: { [CONVERSATION]: 1 } }, true],
      [{ sessionId: CONVERSATION, sessions: [OTHER] }, false],
      [{ sessionId: CONVERSATION, sessions: [CONVERSATION, OTHER] }, false],
      [{ sessionId: OTHER, sessions: [CONVERSATION] }, false],
      [{ sessionId: CONVERSATION, sessions: [] }, false],
      [{ sessionId: CONVERSATION }, false],
    ] as const) {
      const w = world({ answer: "githost" });
      const ship = new Shipper(w.dock);
      await begin(w, ship, CONVERSATION, RUN);
      const id = shipId(CONVERSATION, ADA);
      w.write(say("one"));
      await ship.ship(id);
      w.write(line("derived-from", from) + say("two"));
      await ship.ship(id);
      assert.equal(
        w.githost(),
        goes ? say("one") + say("two") : say("one"),
        JSON.stringify(from),
      );
    }
  });

  void test("one begun by /clear may say it came from the one before it, then and when it's opened again", async () => {
    const w = world({ answer: "githost" });
    const ship = new Shipper(w.dock);
    open = CONVERSATION;
    const id = shipId(CONVERSATION, ADA);
    const start = { nativeId: CONVERSATION, path: PATH, size: 0, at: NOW };
    const from = line("derived-from", { sessions: [OTHER, CONVERSATION] });
    w.write(from);
    await ship.begun({ ...start, from: [OTHER] }, RUN, w.heard());
    w.write(say("one"));
    await ship.ship(id);
    await ship.ended(id);
    const again = new Shipper(w.dock);
    await begin(w, again, CONVERSATION, RUN);
    w.write(from + say("two"));
    await again.ship(id);
    assert.equal(w.githost(), say("one") + say("two"));
  });

  void test("one held by its data rules is never one a conversation /clear began may say it came from", () => {
    assert.deepEqual(clearedFrom("c2", { rules: "clear", from: ["c1"] }), [
      "c2",
      "c1",
    ]);
    assert.deepEqual(clearedFrom("c2", undefined), ["c2"]);
    assert.deepEqual(clearedFrom("c2", { rules: "held", from: ["c1"] }), []);
  });

  void test("what was vouched for and never sent goes as the conversation is opened again, before anything holds it", async () => {
    const w = world({ answer: "unasked" });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write(say("one"));
    await ship.ship(N1);
    w.state.answer = "githost";
    const again = new Shipper(w.dock);
    await begin(w, again, "n1", RUN);
    await again.leftOver(N1);
    assert.equal(w.githost(), say("one"));
    const asked = w.sent.length;
    await again.leftOver(N1);
    assert.equal(w.sent.length, asked, "nothing left, nothing asked");
  });
});

void describe("a yes sends what's said from then on (githost/githost#479)", () => {
  /** The yeses that stand on the machine now, as startHere reads them. */
  const marks = (w: { kept: Map<string, unknown> }): Record<string, string> =>
    Object.fromEntries(
      [...w.kept].flatMap(([k, v]) =>
        k.startsWith("transcript-yes/") && typeof v === "string"
          ? [[k.slice("transcript-yes/".length), v]]
          : [],
      ),
    );
  /** Never resolved: githost answers first. */
  const forever = new Promise<void>(() => undefined);
  const notes = (text: string): string[] =>
    parse(text).rows.flatMap((r) => (r.kind === "note" ? [r.text] : []));

  void test("what was said before the yes stays on the machine, and githost's copy says it began before", async () => {
    const w = world({ answer: "unasked", earlier: false });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write(say("said under no"));
    await ship.ship(N1);
    w.state.answer = "githost";
    // A yes in the middle of a turn: the next prompt takes it, not that turn's end.
    w.write(say("the turn of the yes"));
    await ship.ship(N1);
    assert.equal(w.githost(), "");
    await ship.hear(N1, true, forever);
    w.write(say("after"));
    await ship.ship(N1);
    assert.equal(w.githost(), KEPT_BEFORE + say("after"));
    assert.ok(!w.sent.some((c) => c.text.includes("under no")));
    assert.ok(!w.sent.some((c) => c.text.includes("of the yes")));
    assert.deepEqual(notes(w.githost()), [
      "This conversation began earlier. What was said before this was kept on the computer.",
    ]);
  });

  void test("asked for between turns, a yes or a no given since is told, and taken in only by the next turn (#1005)", async () => {
    const w = world({ answer: "unasked", earlier: false });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    assert.equal(await ship.yesNow(N1), false);
    w.state.answer = "githost";
    w.write(say("said under no"));
    assert.equal(await ship.yesNow(N1), true);
    assert.equal(await ship.saidYes(N1), false, "nothing is taken in yet");
    await ship.ship(N1);
    assert.equal(w.githost(), "");
    await ship.hear(N1, true, forever);
    assert.equal(await ship.saidYes(N1), true);
    w.state.answer = "machine";
    assert.equal(await ship.yesNow(N1), false);
    assert.equal(await ship.saidYes(N1), true);
  });

  void test("where no file was written as the yes was taken, what was typed before it stays, with that turn (#612)", async () => {
    const first = say("first", Date.now() + 60_000);
    for (const [typed, goes] of [
      [say("!make", Date.now() - 30_000), KEPT_BEFORE],
      ["", first],
    ] as const) {
      const w = world({ answer: "unasked", earlier: false });
      const ship = new Shipper(w.dock);
      await begin(w, ship, "n1", RUN);
      w.state.answer = "githost";
      await ship.hear(N1, true, forever);
      w.write(typed + first);
      await ship.ship(N1);
      assert.equal(w.githost(), goes);
      await ship.hear(N1, true, forever);
      w.write(say("second"));
      await ship.ship(N1);
      assert.equal(w.githost(), goes + say("second"));
    }
  });

  void test("the window hears when its conversation starts going to githost, and when it stops (#612)", async () => {
    const w = world({ answer: "unasked", earlier: false });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    const turn = async (text: string): Promise<string[]> => {
      await ship.hear(N1, true, forever);
      w.write(say(text));
      await ship.ship(N1);
      return w.said.splice(0);
    };
    assert.match((await turn("a")).join(), /^githost: transcript kept on/);
    w.state.answer = "githost";
    assert.match((await turn("b")).join(), /^githost: this .* goes to/);
    assert.deepEqual(await turn("c"), []);
    w.state.answer = "machine";
    assert.match((await turn("d")).join(), /^githost: this .* isn't going/);
    assert.deepEqual(await turn("e"), []);
    w.state.answer = "githost";
    assert.match((await turn("f")).join(), /^githost: this .* goes to/);
    // Taken back and given again between two prompts: it went on, for all the person can tell.
    w.state.answer = "machine";
    w.state.answer = "githost";
    assert.deepEqual(await turn("g"), []);
  });

  void test("a session that begins under a yes says nothing of it, and one that hears a no then says it once (#612)", async () => {
    const w = world({ answer: "githost", earlier: false });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write(say("a"));
    await ship.ship(N1);
    assert.deepEqual(w.said, []);
    w.state.answer = "machine";
    await ship.hear(N1, true, forever);
    w.write(say("b"));
    await ship.ship(N1);
    assert.equal(w.said.length, 1);
    assert.match(w.said.join(), /isn't going/);
  });

  void test("with earlier conversations chosen too, all of it goes", async () => {
    const w = world({ answer: "unasked", earlier: true });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write(say("said under no"));
    await ship.ship(N1);
    w.state.answer = "githost";
    await ship.hear(N1, true, forever);
    await ship.ship(N1);
    assert.equal(w.githost(), say("said under no"));
  });

  void test("a conversation begun after the yes goes whole, with no note", async () => {
    const w = world({ answer: "githost", earlier: false });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write(say("one"));
    await ship.ship(N1);
    assert.equal(w.githost(), say("one"));
  });

  void test("a conversation resumed after the yes goes from where it was resumed", async () => {
    const w = world({ answer: "machine", earlier: false });
    const first = new Shipper(w.dock);
    await begin(w, first, "n1", RUN);
    w.write(say("said under no"));
    await first.ship(N1);
    await first.ended(N1);
    w.state.answer = "githost";
    const again = new Shipper(w.dock);
    await begin(w, again, "n1", RUN);
    w.write(say("resumed"));
    await again.ship(N1);
    assert.equal(w.githost(), KEPT_BEFORE + say("resumed"));
  });

  void test("a no in the middle keeps what was said under it, after a later yes too", async () => {
    const w = world({ answer: "githost", earlier: false });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write(say("a"));
    await ship.ship(N1);
    w.state.answer = "machine";
    w.write(say("b under no"));
    await ship.ship(N1);
    w.state.answer = "githost";
    await ship.hear(N1, true, forever);
    await ship.ship(N1);
    w.write(say("c"));
    await ship.ship(N1);
    assert.equal(w.githost(), say("a") + KEPT_BEFORE + say("c"));
    assert.ok(!w.sent.some((c) => c.text.includes("under no")));
    assert.deepEqual(notes(w.githost()), [
      "What was said here was kept on the computer.",
    ]);
  });

  void test("where githost's copy ends is found again past a span kept here", async () => {
    const w = world({ answer: "unasked", earlier: false });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write(say("under no"));
    await ship.ship(N1);
    w.state.answer = "githost";
    await ship.hear(N1, true, forever);
    await ship.ship(N1);
    w.write(say("one"));
    await ship.ship(N1);
    // The store forgets how far it went, but not the span: githost's copy is found by it.
    const own = await ship.kept(N1);
    assert.ok(own !== undefined);
    const s = await ship.sent(N1, own);
    w.kept.set("transcript-sent/" + N1, { ...s, local: 0, remote: 0 });
    w.write(say("two"));
    await ship.ship(N1);
    assert.equal(w.githost(), KEPT_BEFORE + say("one") + say("two"));
  });

  void test("an earlier conversation that ended under the no is closed with nothing of it sent", async () => {
    const w = world({ answer: "unasked", earlier: false });
    const first = new Shipper(w.dock);
    await begin(w, first, "n1", RUN);
    w.write(say("under no"));
    await first.ship(N1);
    await first.ended(N1);
    w.dock.now = () => Date.now() + 10 * 60_000;
    w.state.answer = "githost";
    await new Shipper(w.dock).catchUp(N2, ADA);
    assert.equal(w.githost(), KEPT_BEFORE);
    assert.equal(w.state.final, true);
  });

  void test("choosing to send earlier conversations too sends what was kept, at the end of githost's copy", async () => {
    const w = world({ answer: "unasked", earlier: false });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write(say("under no"));
    await ship.ship(N1);
    w.state.answer = "githost";
    await ship.hear(N1, true, forever);
    await ship.ship(N1);
    w.write(say("one"));
    await ship.ship(N1);
    assert.equal(w.githost(), KEPT_BEFORE + say("one"));
    w.state.earlier = true;
    w.write(say("two"));
    await ship.ship(N1);
    assert.equal(
      w.githost(),
      KEPT_BEFORE +
        say("one") +
        lateFrom(0) +
        say("under no") +
        LATE_TO +
        say("two"),
    );
    assert.deepEqual(notes(w.githost()), [
      "This conversation began earlier. What was said before this was sent later, and is at the end.",
      "Sent later: what follows was said earlier.",
      "That's the end of what was sent later.",
    ]);
    // Once, however often it's asked.
    w.write(say("three"));
    await ship.ship(N1);
    assert.equal(w.githost().split("under no").length, 2);
  });

  void test("unchosen partway, what's under way ends there, and goes on from there once chosen again", async () => {
    const w = world({ answer: "unasked", earlier: false });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write(say("kept one"));
    await ship.ship(N1);
    w.state.answer = "githost";
    await ship.hear(N1, true, forever);
    await ship.ship(N1);
    w.write(say("one"));
    await ship.ship(N1);
    w.state.answer = "machine";
    w.write(say("kept two"));
    await ship.ship(N1);
    w.state.answer = "githost";
    await ship.hear(N1, true, forever);
    await ship.ship(N1);
    assert.equal(w.githost(), KEPT_BEFORE + say("one") + KEPT_BEFORE);
    // githost takes LATE_FROM and the first span, then doesn't answer, and the person unticks it.
    const append = w.dock.append.bind(w.dock);
    w.dock.append = async (session, offset, text, last, yes) =>
      text.includes("kept two")
        ? undefined
        : await append(session, offset, text, last, yes);
    w.state.earlier = true;
    w.write(say("mid"));
    await ship.ship(N1);
    w.dock.append = append;
    w.state.earlier = false;
    w.write(say("after"));
    await ship.ship(N1);
    const second = byteLength(KEPT_BEFORE + say("one"));
    const first =
      KEPT_BEFORE +
      say("one") +
      KEPT_BEFORE +
      lateFrom(0) +
      say("kept one") +
      lateNext(second) +
      LATE_TO +
      say("mid") +
      say("after");
    assert.equal(w.githost(), first);
    w.state.earlier = true;
    w.write(say("later"));
    await ship.ship(N1);
    assert.equal(
      w.githost(),
      first + lateFrom(second) + say("kept two") + LATE_TO + say("later"),
    );
    // Each marker's note says where its span went, read in pieces too.
    const whole = w.githost();
    const cut = whole.indexOf(say("mid"));
    const head = parse(whole.slice(0, cut));
    const tail = parse(
      whole.slice(cut),
      head.next,
      new Map(),
      byteLength(whole.slice(0, cut)),
    );
    const kept = sentOut(head.rows, tail.sentLater).flatMap((r) =>
      r.kind === "note" && r.kept !== undefined ? [r.text] : [],
    );
    assert.deepEqual(kept, [
      "This conversation began earlier. What was said before this was sent later, and is at the end.",
      "What was said here was sent later, and is at the end.",
    ]);
  });

  void test("githost not answering stops it, and it goes on next time", async () => {
    const w = world({ answer: "unasked", earlier: false });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write(say("kept"));
    await ship.ship(N1);
    w.state.answer = "githost";
    await ship.hear(N1, true, forever);
    await ship.ship(N1);
    w.state.earlier = true;
    const append = w.dock.append.bind(w.dock);
    w.dock.append = async (session, offset, text, last, yes) =>
      text === "" ? await append(session, offset, text, last, yes) : undefined;
    w.write(say("after"));
    await ship.ship(N1);
    assert.equal(w.githost(), KEPT_BEFORE);
    w.dock.append = append;
    await ship.ship(N1);
    assert.equal(
      w.githost(),
      KEPT_BEFORE + lateFrom(0) + say("kept") + LATE_TO + say("after"),
    );
  });

  void test("a conversation closed with a span kept is opened for it once earlier conversations are chosen, and stays closed", async () => {
    const w = world({ answer: "unasked", earlier: false });
    const first = new Shipper(w.dock);
    await begin(w, first, "n1", RUN);
    w.write(say("under no"));
    await first.ship(N1);
    w.state.answer = "githost";
    await first.hear(N1, true, forever);
    await first.ship(N1);
    w.write(say("one"));
    await first.ship(N1);
    await first.ended(N1);
    await first.ship(N1);
    assert.equal(w.state.final, true);
    w.dock.now = () => Date.now() + 10 * 60_000;

    // Not chosen: the closed one isn't asked again.
    const asked = w.sent.length;
    const second = new Shipper(w.dock);
    await begin(w, second, "n2", RUN);
    await second.catchUp(N2, ADA);
    assert.equal(w.sent.length, asked);

    w.state.earlier = true;
    const third = new Shipper(w.dock);
    await begin(w, third, "n3", RUN);
    await third.catchUp(N3, ADA);
    assert.equal(
      w.githost(),
      KEPT_BEFORE + say("one") + lateFrom(0) + say("under no") + LATE_TO,
    );
    assert.equal(w.state.final, true, "still closed");
    const done = w.sent.length;
    await third.catchUp(N3, ADA);
    assert.equal(w.sent.length, done, "nothing more is tried");
  });

  void test("chosen while another conversation runs, it's heard there and the closed ones go too", async () => {
    const w = world({ answer: "githost", earlier: false });
    // Both begun on the file while it's empty, so each vouches for what's written after.
    const second = new Shipper(w.dock);
    await begin(w, second, "n2", { ...RUN, session: "f".repeat(20) });
    const first = new Shipper(w.dock);
    await begin(w, first, "n1", RUN);
    w.state.answer = "machine";
    w.write(say("under no"));
    await first.ship(N1);
    w.state.answer = "githost";
    await first.hear(N1, true, forever);
    await first.ship(N1);
    await first.ended(N1);
    await first.ship(N1);
    assert.equal(w.githost(), KEPT_BEFORE);
    w.dock.now = () => Date.now() + 10 * 60_000;

    open = "n2";
    w.state.earlier = true;
    w.write(say("in the second"));
    await second.ship(N2);
    // What it set going, after this one.
    for (let i = 0; i < 50 && !w.githost().includes("under no"); i++)
      await new Promise((r) => setTimeout(r, 5));
    assert.equal(
      w.githost(),
      KEPT_BEFORE + lateFrom(0) + say("under no") + LATE_TO,
    );
    assert.equal(w.state.final, true);
  });

  void test("where githost's copy ends is found again past a block sent later", async () => {
    const w = world({ answer: "unasked", earlier: false });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write(say("under no"));
    await ship.ship(N1);
    w.state.answer = "githost";
    await ship.hear(N1, true, forever);
    await ship.ship(N1);
    w.write(say("one"));
    w.state.earlier = true;
    await ship.ship(N1);
    const own = await ship.kept(N1);
    assert.ok(own !== undefined);
    const s = await ship.sent(N1, own);
    w.kept.set("transcript-sent/" + N1, { ...s, local: 0, remote: 0 });
    w.write(say("two"));
    await ship.ship(N1);
    assert.equal(
      w.githost(),
      KEPT_BEFORE +
        lateFrom(0) +
        say("under no") +
        LATE_TO +
        say("one") +
        say("two"),
    );
  });

  void test("the first message after a yes goes, whatever this computer's clock says", async () => {
    for (const off of [0, 10 * 60_000, -10 * 60_000]) {
      const w = world({ answer: "machine", earlier: false });
      w.dock.now = () => Date.now() + off;
      const ship = new Shipper(w.dock);
      open = "n1";
      await ship.begun(
        { nativeId: "n1", path: PATH, size: 0, at: NOW + off },
        RUN,
        w.heard(),
      );
      await ship.hear(N1, true, forever);
      w.write(say("under no", NOW + off));
      await ship.ship(N1);
      w.state.answer = "githost";
      await ship.hear(N1, true, forever);
      w.write(say("first after", NOW + off) + say("its answer", NOW + off));
      await ship.ship(N1);
      assert.equal(
        w.githost(),
        KEPT_BEFORE +
          say("first after", NOW + off) +
          say("its answer", NOW + off),
      );
      assert.ok(!w.sent.some((c) => c.text.includes("under no")));
    }
  });

  void test("a yes heard just as a turn ends waits for its last lines, or for the next prompt", async () => {
    for (const settles of [true, false]) {
      const w = world({ answer: "machine", earlier: false });
      const ship = new Shipper(w.dock);
      await begin(w, ship, "n1", RUN);
      w.write(say("under no"));
      await ship.ship(N1);
      w.state.answer = "githost";
      let settle = (): void => undefined;
      const settled = new Promise<void>((r) => {
        settle = r;
      });
      let over = (): void => undefined;
      const until = new Promise<void>((r) => {
        over = r;
      });
      const heard = ship.hear(N1, true, until, settled);
      // githost has answered by now; the turn's last line lands after.
      await new Promise((r) => setTimeout(r, 5));
      w.write(say("its last line, under the no"));
      if (settles) settle();
      else over();
      await heard;
      if (!settles) await ship.hear(N1, true, forever);
      w.write(say("next"));
      await ship.ship(N1);
      assert.equal(w.githost(), KEPT_BEFORE + say("next"));
      assert.ok(!w.sent.some((c) => c.text.includes("last line")));
    }
  });

  void test("githost answering a yes too late, or not at all, leaves the turn on the machine", async () => {
    for (const answers of [true, false]) {
      const w = world({ answer: "machine", earlier: false });
      const ship = new Shipper(w.dock);
      await begin(w, ship, "n1", RUN);
      w.write(say("under no"));
      await ship.ship(N1);
      w.state.answer = "githost";
      const append = w.dock.append.bind(w.dock);
      let answer = (): void => undefined;
      const held = new Promise<void>((r) => {
        answer = r;
      });
      w.dock.append = async (...a) => {
        await held;
        return answers ? await append(...a) : undefined;
      };
      await ship.hear(N1, true, Promise.resolve());
      w.write(say("typed before the answer"));
      w.dock.append = append;
      answer();
      await ship.ship(N1);
      await ship.hear(N1, true, forever);
      w.write(say("next"));
      await ship.ship(N1);
      assert.equal(w.githost(), KEPT_BEFORE + say("next"));
      assert.ok(!w.sent.some((c) => c.text.includes("typed before")));
    }
  });

  void test("a message entering a running turn takes nothing in: the turn may answer what was said under the no", async () => {
    const w = world({ answer: "machine", earlier: false });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write(say("under no"));
    w.state.answer = "githost";
    await ship.hear(N1, false, forever);
    w.write(say("answering it"));
    await ship.ship(N1);
    // Claude Code held two messages until that turn was over: each is a turn of its own.
    for (const held of ["first held", "second held"]) {
      w.write(say(held) + say("answering that"));
      await ship.ship(N1);
      assert.equal(w.githost(), "", "no turn's end takes the yes");
    }
    await ship.hear(N1, true, forever);
    w.write(say("after"));
    await ship.ship(N1);
    assert.equal(w.githost(), KEPT_BEFORE + say("after"));
  });

  void test("a conversation still open in another window isn't taken up from here", async () => {
    const w = world({ answer: "machine", earlier: false });
    const other = new Shipper(w.dock);
    await begin(w, other, "n1", RUN);
    w.write(say("under no"));
    await other.ship(N1);
    w.dock.now = () => Date.now() + 10 * 60_000;
    w.state.answer = "githost";
    await new Shipper(w.dock).catchUp(N2, ADA);
    w.write(say("held there under the no"));
    await other.ship(N1);
    assert.equal(w.githost(), "");
  });

  void test("a run begun again after its start takes no first yes: what was said since stays", async () => {
    // Never begun, as githost couldn't be reached, or left for another window and come back to.
    for (const had of [false, true])
      for (const stood of [false, true]) {
        const w = world({
          answer: stood ? "githost" : "machine",
          earlier: false,
        });
        const before = new Shipper(w.dock);
        await begin(w, before, "n2", RUN);
        const start = {
          nativeId: "n1",
          path: PATH,
          size: 0,
          at: NOW,
          stood: marks(w),
        };
        const ship = new Shipper(w.dock);
        open = "n1";
        if (had) {
          w.state.answer = "machine";
          await ship.begun(start, RUN, w.heard());
        }
        w.write(say("said since"));
        w.state.answer = "githost";
        await ship.begun(start, RUN, w.heard(), true);
        await ship.ship(N1);
        // The yes that stood all along, for one that never had a run: from its start.
        const whole = stood && !had;
        assert.equal(w.githost(), whole ? say("said since") : "");
        await ship.hear(N1, true, forever);
        w.write(say("after"));
        await ship.ship(N1);
        assert.equal(
          w.githost(),
          (whole ? say("said since") : KEPT_BEFORE) + say("after"),
        );
      }
  });

  void test("a yes another window heard since a conversation started didn't stand then", async () => {
    // Under a no as it started, or under a yes since taken back and given again.
    for (const first of ["machine", "githost"] as const) {
      const w = world({ answer: first, earlier: false });
      const other = new Shipper(w.dock);
      await begin(w, other, "n2", { ...RUN, session: "f".repeat(20) });
      const start = {
        nativeId: "n1",
        path: PATH,
        size: 0,
        at: NOW,
        stood: marks(w),
      };
      // githost can't be reached from this window; the other hears a no, then the yes.
      w.write(say("under no"));
      for (const answer of ["machine", "githost"] as const) {
        w.state.answer = answer;
        await begin(w, other, "n2", { ...RUN, session: "f".repeat(20) });
      }
      const ship = new Shipper(w.dock);
      open = "n1";
      await ship.begun(start, RUN, w.heard(), true);
      await ship.ship(N1);
      assert.equal(w.githost(), "");
      await ship.hear(N1, true, forever);
      w.write(say("after"));
      await ship.ship(N1);
      assert.equal(w.githost(), KEPT_BEFORE + say("after"));
    }
  });

  void test("a message under a no stays, though they say yes again before its turn ends", async () => {
    for (const starts of [true, false]) {
      const w = world({ answer: "githost", earlier: false });
      const ship = new Shipper(w.dock);
      await begin(w, ship, "n1", RUN);
      w.write(say("shared"));
      await ship.ship(N1);
      w.state.answer = "machine";
      const asked = w.sent.length;
      await ship.hear(N1, starts, forever);
      // Not waited for, once a yes was heard: githost has it before they change it again.
      for (let i = 0; i < 200 && w.sent.length === asked; i++)
        await new Promise((r) => setTimeout(r, 1));
      assert.equal(w.sent.length, asked + 1, "asked, with no text");
      w.write(say("under no"));
      w.state.answer = "githost";
      await ship.hear(N1, true, forever);
      await ship.ship(N1);
      await ship.hear(N1, true, forever);
      w.write(say("after"));
      await ship.ship(N1);
      assert.equal(w.githost(), say("shared") + KEPT_BEFORE + say("after"));
      assert.ok(!w.sent.some((c) => c.text.includes("under no")));
    }
  });

  /** A line in which a tool answered with the `n`th of these tests' pictures, as Claude Code writes one. */
  const looked = (n: number): string =>
    line("user", {
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "t" + String(n),
            content: [
              {
                type: "image",
                source: { type: "base64", data: picture(n).toString("base64") },
              },
            ],
          },
        ],
      },
    });
  const picture = (n: number): Buffer =>
    Buffer.concat([
      Buffer.from("GIF89a\x20\x03\x58\x02", "latin1"),
      Buffer.from([n]),
    ]);
  const nameOf = (n: number): string =>
    createHash("sha256").update(picture(n)).digest("hex");
  /** What's sent of that line, naming its picture or not. */
  const shown = (n: number, named: boolean): string =>
    line("user", {
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "t" + String(n),
            is_error: false,
            content: [
              named
                ? {
                    type: "image",
                    picture: nameOf(n),
                    media_type: "image/gif",
                    bytes: 11,
                    width: 800,
                    height: 600,
                  }
                : { type: "image" },
            ],
          },
        ],
      },
    });
  const short = (...n: number[]): string[] =>
    n.map((i) => nameOf(i).slice(0, 6));

  void test("a picture goes before the line that names it, and its name isn't masked as a key (#764)", async () => {
    const w = world({ answer: "githost", earlier: false });
    w.dock.redact = async (t) => t.replace(/[0-9a-f]{40,}/g, "****");
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write(say("look") + looked(1) + looked(1));
    await ship.ship(N1);
    assert.equal(w.githost(), say("look") + shown(1, true) + shown(1, true));
    // The same one again is asked of githost once.
    assert.deepEqual(w.pictured, short(1));
  });

  void test("a yes to the words alone sends no picture, nor its name; one that covers pictures sends those looked at from the next prompt on (#764)", async () => {
    const w = world({ answer: "githost", earlier: false, pictures: false });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write(looked(1));
    await ship.ship(N1);
    w.write(looked(2));
    w.state.pictures = true;
    // The end of the turn that was under way as they chose: what it looked at stays.
    await ship.ship(N1);
    const before = shown(1, false) + shown(2, false);
    assert.equal(w.githost(), before);
    assert.deepEqual(w.pictured, []);
    await ship.hear(N1, true, forever);
    await asks();
    w.write(looked(3));
    await ship.ship(N1);
    assert.equal(w.githost(), before + shown(3, true));
    assert.deepEqual(w.pictured, short(3));

    // githost has less than was kept here: the same lines are made again, and it goes on.
    const sent = w.kept.get("transcript-sent/" + N1);
    assert.ok(typeof sent === "object" && sent !== null);
    w.kept.set("transcript-sent/" + N1, { ...sent, local: 0, remote: 0 });
    w.write(looked(4));
    await ship.ship(N1);
    assert.equal(w.githost(), before + shown(3, true) + shown(4, true));
  });

  void test("pictures taken back and given again, with githost out of reach between: what was looked at meanwhile stays (#764)", async () => {
    const w = world({ answer: "githost", earlier: false });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write(looked(1));
    await ship.ship(N1);
    w.state.pictures = false;
    const out = unreachable(w);
    await ship.hear(N1, true, forever);
    await asks();
    w.write(looked(2));
    out.back();
    w.state.pictures = true;
    await ship.ship(N1);
    await ship.hear(N1, true, forever);
    await asks();
    w.write(looked(3));
    await ship.ship(N1);
    assert.equal(w.githost(), shown(1, true) + KEPT_BEFORE + shown(3, true));
    assert.deepEqual(w.pictured, short(1, 3));
  });

  void test("taken back between githost's answer and the picture: the words go, without its name (#764)", async () => {
    const w = world({ answer: "githost", earlier: false });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.dock.picture = async () => "not-chosen";
    w.write(looked(1) + say("said"));
    await ship.ship(N1);
    assert.equal(w.githost(), shown(1, false) + say("said"));
  });

  void test("a picture that can't be sent never holds the words up for good (#764)", async () => {
    // Not a tool this session was given when it connected: the words go at once.
    const w = world({ answer: "githost", earlier: false });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.dock.picture = () =>
      Promise.reject(
        new Unreached(
          'Error: $.mcp.call: no connected MCP tool "append_picture" on a server named "githost"',
        ),
      );
    w.write(looked(1));
    await ship.ship(N1);
    assert.equal(w.githost(), shown(1, true));
    // No answer: both wait for the next try, three times at most.
    let tries = 0;
    w.dock.picture = () => {
      tries++;
      return Promise.reject(new Unreached("no answer in 30 seconds"));
    };
    w.write(looked(2));
    await ship.ship(N1);
    await ship.ship(N1);
    assert.equal(w.githost(), shown(1, true));
    await ship.ship(N1);
    assert.equal(w.githost(), shown(1, true) + shown(2, true));
    assert.equal(tries, 3);
  });

  /** The agent starts a subagent, by the call `id`. */
  const starts = (id: string, at = NOW, prompt = "go"): string =>
    line(
      "assistant",
      {
        message: {
          content: [{ type: "tool_use", id, name: "Agent", input: { prompt } }],
        },
      },
      at,
    );
  const answersWith = (text: string, at = NOW): string =>
    line("assistant", message(text), at);
  /** Its file as Claude Code keeps it, finished and still unless said. */
  const helper = (
    w: ReturnType<typeof world>,
    call: string,
    text: string,
    how: { finished?: boolean; ago?: number } = {},
  ): void => {
    const at = "/t/subagents/agent-" + call;
    const mtimeMs = Date.now() - (how.ago ?? 60_000);
    w.beside.set(at + ".jsonl", { text, mtimeMs });
    const about = { toolUseId: call, finished: how.finished ?? true };
    w.beside.set(at + ".meta.json", { text: JSON.stringify(about), mtimeMs });
  };

  void test("what a subagent did goes once it has answered, and again where it's worked on since (#612)", async () => {
    const w = world({ answer: "githost", earlier: false });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    const prompt = "Look in /Users/ada/x"; // paths-ok: a made-up home, what hideHome masks
    w.write(
      starts("c1", NOW, prompt) +
        starts("c2", NOW, prompt) +
        starts("c3", NOW, prompt),
    );
    const asked = say(prompt);
    helper(w, "c1", asked + answersWith(`Found ${TOKEN}`));
    // Still working, and finished a moment ago: its last lines may be on their way.
    helper(w, "c2", asked, { finished: false });
    helper(w, "c3", asked + answersWith("Half"), { ago: 10 });
    await ship.ship(N1);
    assert.deepEqual([...w.helpers.keys()], ["c1"]);
    assert.deepEqual(w.helpers.get("c1"), {
      state: "finished",
      text:
        say("Look in ~/x") + answersWith(`Found ghp_${"*".repeat(43)}.1.4242`),
    });
    assert.equal(ship.settling, true);
    helper(w, "c3", asked + answersWith("Half") + answersWith("All"));
    await ship.ship(N1);
    assert.equal(ship.settling, false);
    assert.match(w.helpers.get("c3")?.text ?? "", /All/);
    // Asked more: Claude Code still says it's finished, and its last words that it isn't.
    const more = asked + answersWith("one") + say("And y?");
    helper(w, "c1", more);
    await ship.ship(N1);
    assert.deepEqual(w.handed, ["c1", "c3"]);
    helper(w, "c1", more + answersWith("two"));
    await ship.ship(N1);
    await ship.ship(N1);
    assert.deepEqual(w.handed, ["c1", "c3", "c1"]);
  });

  void test("one still at work as the session ends goes as far as it got, before the last piece (#612)", async () => {
    const w = world({ answer: "githost", earlier: false });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write(starts("c1"));
    helper(w, "c1", say("go"), { finished: false, ago: 0 });
    const put = w.dock.subagent.bind(w.dock);
    w.dock.subagent = async (...a) => {
      assert.equal(w.state.final, false);
      return await put(...a);
    };
    await ship.ended(N1);
    await ship.ship(N1);
    assert.deepEqual(w.helpers.get("c1"), {
      state: "cut-off",
      text: say("go"),
    });
    assert.equal(w.state.final, true);
  });

  void test("a yes that doesn't name subagents sends nothing of them; one that does, those started from the next prompt on (#612)", async () => {
    const w = world({ answer: "githost", earlier: true, subagents: false });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write(starts("c1"));
    helper(w, "c1", say("go") + answersWith("done"));
    await ship.ship(N1);
    w.state.subagents = true;
    // The end of the turn that was under way as they chose.
    w.write(starts("c2"));
    helper(w, "c2", say("go") + answersWith("done"));
    await ship.ship(N1);
    assert.deepEqual(w.handed, []);
    await ship.hear(N1, true, forever);
    await asks();
    w.write(starts("c3"));
    helper(w, "c3", say("go") + answersWith("done"));
    // One from before, sent another message since, stays too.
    helper(
      w,
      "c1",
      say("go") + answersWith("done") + say("x") + answersWith("y"),
    );
    await ship.ship(N1);
    assert.deepEqual(w.handed, ["c3"]);
  });

  void test("taken back and given again: one started before stays, though it answers after (#612)", async () => {
    const w = world({ answer: "githost", earlier: false });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write(starts("c1"));
    helper(w, "c1", say("go"), { finished: false });
    await ship.ship(N1);
    w.state.subagents = false;
    helper(w, "c1", say("go") + answersWith("done"));
    // Refused by githost, unheard here, and not tried again under the next yes.
    await ship.ship(N1);
    assert.equal(w.helpers.size, 0);
    w.state.subagents = true;
    await ship.hear(N1, true, forever);
    await asks();
    w.write(starts("c2"));
    helper(w, "c2", say("go") + answersWith("done"));
    await ship.ship(N1);
    assert.deepEqual([...w.helpers.keys()], ["c2"]);
  });

  void test("what a subagent's file holds from before its call stays, as a copy of the conversation is (#612)", async () => {
    const w = world({ answer: "githost", earlier: false });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write(starts("c1", NOW + 1_000));
    helper(
      w,
      "c1",
      say("said under a no") +
        starts("c0") +
        line("user", message("go"), NOW + 1_001) +
        answersWith("done", NOW + 1_002),
    );
    // Its copy names a call from before the yes: that one's doesn't go either.
    helper(w, "c0", say("before") + answersWith("done"));
    await ship.ship(N1);
    assert.deepEqual(w.handed, ["c1"]);
    assert.equal(
      w.helpers.get("c1")?.text,
      line("user", message("go"), NOW + 1_001) +
        answersWith("done", NOW + 1_002),
    );
  });

  void test("a copy whose lines say they were written after the call stays all the same, and one with no line that begins its work (#612)", async () => {
    const w = world({ answer: "githost", earlier: false });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write(starts("c1") + starts("c2"));
    const copy =
      say("said under a no", NOW + 1) +
      starts("c0", NOW + 1) +
      answersWith("old", NOW + 1);
    helper(w, "c1", copy + say("go", NOW + 2) + answersWith("done", NOW + 3));
    helper(
      w,
      "c2",
      copy + say("Fork: go", NOW + 2) + answersWith("done", NOW + 3),
    );
    helper(w, "c0", say("go", NOW + 1) + answersWith("before", NOW + 1));
    await ship.ship(N1);
    assert.deepEqual(w.handed, ["c1"]);
    assert.equal(
      w.helpers.get("c1")?.text,
      say("go", NOW + 2) + answersWith("done", NOW + 3),
    );
  });

  void test("an ordinary one's file has what the person typed before it, which stays, and ends with its report (#612)", async () => {
    const w = world({ answer: "githost", earlier: false });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write(starts("c1", NOW + 5));
    // As Claude Code 2.1.355 writes one, with made-up words.
    const typed = (prompt: string, at: number): string =>
      line(
        "attachment",
        {
          isMeta: true,
          attachment: {
            type: "queued_command",
            prompt,
            forwardedIntent: { lineage: "u1", source: "typed" },
          },
        },
        at,
      );
    const part = (type: string, b: object, at: number): string =>
      line(type, { message: { content: [b] } }, at);
    const report = part(
      "assistant",
      {
        type: "tool_use",
        id: "h1",
        name: "SubagentHandback",
        input: { message: "Done" },
      },
      NOW + 8,
    );
    const taken = part(
      "user",
      { type: "tool_result", tool_use_id: "h1", is_error: false, content: "" },
      NOW + 9,
    );
    const blob =
      JSON.stringify({
        type: "api-request-blob",
        message: { content: [{ type: "text", text: "typed under a no" }] },
      }) + "\n";
    const file =
      typed("typed under a no", NOW) +
      blob +
      line("user", { message: { content: "go" } }, NOW + 6) +
      typed("typed under a no", NOW + 7) +
      blob +
      say("<system-reminder>Hand back</system-reminder>", NOW + 7);
    helper(w, "c1", file);
    await ship.ship(N1);
    assert.deepEqual(w.handed, []);
    helper(w, "c1", file + report + taken);
    await ship.ship(N1);
    assert.deepEqual(w.helpers.get("c1"), {
      state: "finished",
      text: say("go", NOW + 6) + report + taken,
    });
  });

  void test("what a subagent is told more goes, finished or still at work, and what the person typed elsewhere doesn't (#612)", async () => {
    const w = world({ answer: "githost", earlier: false });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write(starts("c1"));
    // As Claude Code 2.1.355 writes each, with made-up words.
    const attached = (prompt: string, more: object, at: number): string =>
      line(
        "attachment",
        {
          isSidechain: true,
          attachment: {
            type: "queued_command",
            prompt,
            isMeta: true,
            ...more,
          },
        },
        at,
      );
    const coordinator = { origin: { kind: "coordinator" } };
    const file =
      say("go", NOW + 1) +
      attached("Now plum.", coordinator, NOW + 2) +
      attached("typed", { origin: { kind: "unclassified" } }, NOW + 2) +
      attached("typed", {}, NOW + 2) +
      answersWith("one", NOW + 3) +
      line(
        "user",
        {
          isSidechain: true,
          isMeta: true,
          ...coordinator,
          message: {
            role: "user",
            content:
              "The coordinator sent a message while you were working:\nNow pear.\n\nAddress this before completing your current task.",
          },
        },
        NOW + 4,
      );
    // Told more and not answered yet: it isn't finished, whatever Claude Code says beside it.
    helper(w, "c1", file);
    await ship.ship(N1);
    assert.deepEqual(w.handed, []);
    helper(w, "c1", file + answersWith("two", NOW + 5));
    await ship.ship(N1);
    assert.equal(
      w.helpers.get("c1")?.text,
      say("go", NOW + 1) +
        line(
          "attachment",
          { attachment: { type: "queued_command", prompt: "Now plum." } },
          NOW + 2,
        ) +
        answersWith("one", NOW + 3) +
        say("Now pear.", NOW + 4) +
        answersWith("two", NOW + 5),
    );
  });

  void test("a fork goes from the answer to its call, and nothing before it (#612)", async () => {
    const w = world({ answer: "githost", earlier: false });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write(starts("c1"));
    const answer = line(
      "user",
      {
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "c1",
              is_error: false,
              content: [{ type: "text", text: "You're a fork: go" }],
            },
          ],
        },
      },
      NOW + 3,
    );
    // As Claude Code 2.1.354 writes one: where its context is, its call, that answer, and its own lines.
    helper(
      w,
      "c1",
      JSON.stringify({ type: "fork-context-ref" }) +
        "\n" +
        starts("c1") +
        answer +
        answersWith("done", NOW + 9),
    );
    await ship.ship(N1);
    assert.deepEqual(w.helpers.get("c1"), {
      state: "finished",
      text: answer + answersWith("done", NOW + 9),
    });
  });

  void test("one a subagent started goes where that one did (#612)", async () => {
    const w = world({ answer: "githost", earlier: false });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write(starts("c1"));
    helper(w, "c1", say("go") + starts("inner"), { finished: false });
    helper(w, "inner", say("go") + answersWith("done"));
    helper(w, "stray", say("go") + answersWith("done"));
    await ship.ship(N1);
    assert.deepEqual(w.handed, []);
    helper(w, "c1", say("go") + starts("inner") + answersWith("done"));
    await ship.ship(N1);
    assert.deepEqual(w.handed, ["c1", "inner"]);
  });

  void test("a data rule holds what subagents did with the rest (#612)", async () => {
    const w = world({ answer: "githost", earlier: false });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write(starts("c1"));
    await ship.ship(N1);
    helper(w, "c1", say("go") + answersWith("done"));
    w.state.rules = "held";
    await ship.ship(N1);
    assert.deepEqual(w.handed, []);
  });

  void test("a window closed before it asked again: another sends its words, and no subagent that wrote since (#612)", async () => {
    const w = world({ answer: "githost", earlier: false });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write(starts("c1") + starts("c2"));
    helper(w, "c1", say("go"), { finished: false });
    helper(w, "c2", say("go"), { finished: false });
    await ship.ship(N1);
    // Closed with no more asked: a line of the words is vouched for, and a subagent writes one more.
    const own = await ship.kept(N1);
    assert.ok(own?.clearAt !== undefined);
    w.kept.set("transcript/" + N1, { ...own, ended: true });
    helper(w, "c1", say("go") + answersWith("under a rule nobody read"), {
      ago: -1_000,
    });
    const other = new Shipper(w.dock);
    await begin(w, other, "n2", { ...RUN, session: "f".repeat(20) });
    await other.ship(N1);
    assert.equal(w.state.final, true);
    assert.deepEqual([...w.helpers.keys()], ["c2"]);
  });

  void test("a record that doesn't say when it last asked sends no subagent from another window (#612)", async () => {
    const w = world({ answer: "githost", earlier: false });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write(starts("c1"));
    await ship.ship(N1);
    const own = await ship.kept(N1);
    assert.ok(own !== undefined);
    w.kept.set("transcript/" + N1, {
      ...own,
      clearAt: undefined,
      ended: true,
    });
    helper(w, "c1", say("go") + answersWith("done"));
    const other = new Shipper(w.dock);
    await begin(w, other, "n2", { ...RUN, session: "f".repeat(20) });
    await other.ship(N1);
    assert.deepEqual(w.handed, []);
  });

  void test("one at work while Claude Code couldn't say its data rules stays, and one started once it can goes (#612)", async () => {
    const w = world({ answer: "githost", earlier: false });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write(starts("c1"));
    await ship.ship(N1);
    w.state.rules = "unknown";
    await ship.ship(N1);
    w.state.rules = "clear";
    helper(w, "c1", say("go") + answersWith("done"));
    await ship.ship(N1);
    const later = Date.now() + 1_000;
    w.write(starts("c2", later));
    helper(w, "c2", say("go", later) + answersWith("done", later));
    await ship.ship(N1);
    assert.deepEqual(w.handed, ["c2"]);
  });

  void test("a long one goes without its middle, and says how much is missing (#612)", async () => {
    const w = world({ answer: "githost", earlier: false });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write(starts("c1"));
    const words = Array.from({ length: 30 }, (_, i) =>
      answersWith(String(i) + " " + 'say "it" '.repeat(12_000)),
    );
    helper(w, "c1", say("go") + words.join(""));
    await ship.ship(N1);
    const text = w.helpers.get("c1")?.text ?? "";
    assert.ok(byteLength(text) <= 1_900_000);
    // As a call's argument, it stays under githost's 4 MiB.
    assert.ok(byteLength(JSON.stringify(text)) < 4 << 20);
    const lines = text.trimEnd().split("\n");
    const gap = lines.findIndex((l) => l.includes("left_out"));
    assert.ok(gap > 0);
    const kept = [...lines.slice(1, gap), ...lines.slice(gap + 1)];
    const all = words.map((l) => l.trimEnd());
    assert.deepEqual(kept, [
      ...all.slice(0, gap - 1),
      ...all.slice(all.length - (lines.length - gap - 1)),
    ]);
    const missing = all.length - kept.length;
    const size =
      byteLength(words.join("")) - byteLength(kept.join("\n") + "\n");
    assert.ok(missing > 0);
    assert.deepEqual(JSON.parse(lines[gap] ?? ""), {
      type: "githost",
      left_out: size,
    });
  });

  void test("subagents githost can't take never hold the words up (#612)", async () => {
    const w = world({ answer: "githost", earlier: false });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.dock.subagent = () => Promise.reject(new Unreached("no answer"));
    w.write(starts("c1"));
    helper(w, "c1", say("go") + answersWith("done"));
    await ship.ship(N1);
    assert.equal(w.githost(), starts("c1"));
    // Ended, too: it's tried twice more, and its last piece closes it all the same.
    await ship.ended(N1);
    await ship.ship(N1);
    assert.equal(w.state.final, false);
    await ship.ship(N1);
    assert.equal(w.state.final, true);
  });

  /** Every ask fails, or every answer to one, until it's `back`: githost can't be reached. */
  const unreachable = (w: ReturnType<typeof world>): { back: () => void } => {
    const append = w.dock.append.bind(w.dock);
    w.dock.append = async () => undefined;
    return {
      back: () => {
        w.dock.append = append;
      },
    };
  };
  const asks = async (): Promise<void> => {
    await new Promise((r) => setTimeout(r, 5));
  };

  void test("what's said under a no githost couldn't be asked about stays, though they say yes again before its turn ends (#657)", async () => {
    const w = world({ answer: "githost", earlier: false });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write(say("shared"));
    await ship.ship(N1);
    w.state.answer = "machine";
    const out = unreachable(w);
    await ship.hear(N1, true, forever);
    await asks();
    w.write(say("under no"));
    out.back();
    w.state.answer = "githost";
    // The turn's end, and one more: the yes isn't the one it was sent under.
    await ship.ship(N1);
    await ship.ship(N1);
    assert.equal(w.githost(), say("shared"));
    await ship.hear(N1, true, forever);
    w.write(say("after"));
    await ship.ship(N1);
    assert.equal(w.githost(), say("shared") + KEPT_BEFORE + say("after"));
    assert.ok(!w.sent.some((c) => c.text.includes("under no")));
  });

  void test("githost out of reach is said once in plain words, and again only after something got through", async () => {
    const w = world({ answer: "githost", earlier: false });
    const logged: string[] = [];
    w.dock.log = (text) => void logged.push(text);
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    const append = w.dock.append.bind(w.dock);
    const cut = async (): Promise<void> => {
      w.dock.append = () =>
        Promise.reject(
          new Unreached(
            'Error: $.mcp.call: no connected MCP tool "append_transcript" on a server named "githost"',
          ),
        );
      w.write(say("cut off"));
      await ship.ship(N1);
      await ship.ship(N1);
    };
    await cut();
    const words =
      "githost: transcript: githost can't be reached, so nothing more of this conversation is sent for now";
    assert.deepEqual(logged, [words]);
    w.dock.append = append;
    await ship.ship(N1);
    assert.equal(w.githost(), say("cut off"));
    await cut();
    assert.deepEqual(logged, [words, words]);
  });

  void test("a no and a yes between githost's answer and the text it lets go: the text isn't taken (#657)", async () => {
    const w = world({ answer: "githost", earlier: false });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write(say("shared"));
    await ship.ship(N1);
    w.write(say("in doubt"));
    const append = w.dock.append.bind(w.dock);
    let flips = 1;
    w.dock.append = async (...a) => {
      const r = await append(...a);
      if (a[2] === "" && flips-- > 0) {
        w.state.answer = "machine";
        w.state.answer = "githost";
      }
      return r;
    };
    await ship.ship(N1);
    assert.equal(w.githost(), say("shared"));
    await ship.hear(N1, true, forever);
    w.write(say("after"));
    await ship.ship(N1);
    assert.equal(w.githost(), say("shared") + KEPT_BEFORE + say("after"));
  });

  void test("a conversation begun while githost couldn't be reached keeps what was said, where the yes isn't the one last heard here (#657)", async () => {
    const w = world({ answer: "githost", earlier: false });
    await begin(w, new Shipper(w.dock), "n2", RUN);
    const start = {
      nativeId: "n1",
      path: PATH,
      size: 0,
      at: NOW,
      stood: marks(w),
    };
    // Nothing here hears the no, nor that it was taken back.
    w.state.answer = "machine";
    w.write(say("under no"));
    w.state.answer = "githost";
    const ship = new Shipper(w.dock);
    open = "n1";
    await ship.begun(start, RUN, w.heard(), true);
    await ship.ship(N1);
    assert.equal(w.githost(), "");
    await ship.hear(N1, true, forever);
    w.write(say("after"));
    await ship.ship(N1);
    assert.equal(w.githost(), KEPT_BEFORE + say("after"));
  });

  void test("a window come back to keeps what was said there under a no it never heard (#657, #725)", async () => {
    const w = world({ answer: "githost", earlier: false });
    const ship = new Shipper(w.dock);
    const start = {
      nativeId: "n1",
      path: PATH,
      size: 0,
      at: NOW,
      stood: marks(w),
    };
    open = "n1";
    await ship.begun(start, RUN, w.heard());
    w.write(say("shared"));
    await ship.ship(N1);
    w.state.answer = "machine";
    w.write(say("under no"));
    w.state.answer = "githost";
    // come_back answers with the yes that stands now.
    const back = new Shipper(w.dock);
    await back.begun(start, RUN, w.heard(), true);
    await back.ship(N1);
    assert.equal(w.githost(), say("shared"));
    await back.hear(N1, true, forever);
    w.write(say("after"));
    await back.ship(N1);
    assert.equal(w.githost(), say("shared") + KEPT_BEFORE + say("after"));
  });

  void test("a conversation opened again under another yes keeps what it hadn't sent (#657)", async () => {
    for (const same of [true, false]) {
      const w = world({ answer: "githost", earlier: false });
      const first = new Shipper(w.dock);
      await begin(w, first, "n1", RUN);
      w.write(say("shared"));
      await first.ship(N1);
      const out = unreachable(w);
      if (!same) w.state.answer = "machine";
      w.write(say("unsent"));
      await first.ship(N1);
      out.back();
      w.state.answer = "githost";
      const next = new Shipper(w.dock);
      await begin(w, next, "n1", RUN);
      w.write(say("after"));
      await next.ship(N1);
      assert.equal(
        w.githost(),
        say("shared") + (same ? say("unsent") : KEPT_BEFORE) + say("after"),
      );
    }
  });

  void test("one that ended under a no nothing here heard keeps it, and closes (#657)", async () => {
    const w = world({ answer: "githost", earlier: false });
    const first = new Shipper(w.dock);
    await begin(w, first, "n1", RUN);
    w.write(say("shared"));
    await first.ship(N1);
    const out = unreachable(w);
    w.state.answer = "machine";
    w.write(say("under no"));
    await first.ended(N1);
    await first.ship(N1);
    out.back();
    w.state.answer = "githost";
    await new Shipper(w.dock).catchUp(N2, ADA);
    assert.equal(w.githost(), say("shared") + KEPT_BEFORE);
    assert.equal(w.state.final, true);
  });

  void test("a no taken back before the next message costs nothing, unless githost answers too late or a turn is running (#657)", async () => {
    const soon = "soon";
    const late = "late";
    const running = "running";
    for (const how of [soon, late, running]) {
      const w = world({ answer: "githost", earlier: false });
      const ship = new Shipper(w.dock);
      await begin(w, ship, "n1", RUN);
      w.write(say("shared"));
      await ship.ship(N1);
      w.state.answer = "machine";
      w.state.answer = "githost";
      await ship.hear(
        N1,
        how !== running,
        how === late ? Promise.resolve() : forever,
      );
      // The message doesn't wait, so it's written before githost answers.
      w.write(say("next"));
      await asks();
      await ship.ship(N1);
      assert.equal(
        w.githost(),
        say("shared") + (how === soon ? say("next") : ""),
        how,
      );
      await ship.hear(N1, true, forever);
      w.write(say("after"));
      await ship.ship(N1);
      assert.equal(
        w.githost(),
        say("shared") +
          (how === soon ? say("next") : KEPT_BEFORE) +
          say("after"),
        how,
      );
    }
  });

  void test("a githost that takes no text under the yes it names isn't asked forever", async () => {
    const w = world({ answer: "githost", earlier: false });
    const append = w.dock.append.bind(w.dock);
    w.dock.append = async (...a) =>
      a[2] === "" ? await append(...a) : { refused: "changed" };
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write(say("said"));
    await ship.ship(N1);
    assert.ok(w.sent.length < 10);
    // Nothing is given up: it goes once githost takes it.
    w.dock.append = append;
    await ship.ship(N1);
    assert.equal(w.githost(), say("said"));
  });

  void test("a githost that names no yes is sent nothing", async () => {
    const w = world({ answer: "githost", earlier: false });
    const append = w.dock.append.bind(w.dock);
    w.dock.append = async (...a) => {
      const r = await append(...a);
      return r !== undefined && "bytes" in r ? { ...r, yes: undefined } : r;
    };
    const ship = new Shipper(w.dock);
    await ship.begun({ nativeId: "n1", path: PATH, size: 0, at: NOW }, RUN, {
      transcripts: "githost",
      earlier: false,
      pictures: false,
      subagents: false,
      yes: undefined,
    });
    await ship.hear(N1, true, forever);
    w.write(say("said"));
    await ship.ship(N1);
    assert.deepEqual(new Set(w.sent.map((c) => c.text)), new Set([""]));
  });

  void test("a conversation that ended just before the next session began isn't passed over", async () => {
    const w = world({ answer: "unasked", earlier: false });
    const first = new Shipper(w.dock);
    await begin(w, first, "n1", RUN);
    w.write(say("under no"));
    await first.ship(N1);
    await first.ended(N1);
    w.state.answer = "githost";
    w.state.earlier = true;
    await new Shipper(w.dock).catchUp(N2, ADA);
    assert.equal(w.githost(), say("under no"));
    assert.equal(w.state.final, true);
  });

  void test("a summary Claude Code makes is never sent, only that there was one", async () => {
    const w = world({ answer: "githost", earlier: false });
    const ship = new Shipper(w.dock);
    await begin(w, ship, "n1", RUN);
    w.write(
      line("system", { subtype: "compact_boundary" }) +
        line("user", {
          isCompactSummary: true,
          message: { content: "summary of what was said under no" },
        }),
    );
    await ship.ship(N1);
    assert.ok(!w.githost().includes("under no"));
    assert.ok(w.githost().includes('"isCompactSummary":true'));
  });
});

void test("the session's log on githost knows a person's no by the plugin's words", () => {
  for (const words of [undefined, "Not 2019."])
    assert.equal(
      endedAs({ name: "Bash", error: true, result: saidNo(words) }),
      "refused",
    );
});

void describe("the plugin's log", () => {
  void test("doesn't say githost twice: Claude Code puts the plugin's name in front", () => {
    assert.equal(
      logged(
        "githost: transcript kept on this machine, as you haven't said yes to sharing it: choose on this computer's page on githost",
      ),
      "transcript kept on this machine, as you haven't said yes to sharing it: choose on this computer's page on githost",
    );
    assert.equal(logged("githost delivery x: y"), "githost delivery x: y");
  });
});
