// What a conversation lost since githost was told it was taken in (githost#742): a machine that died comes
// back with the conversation as it was last saved, so the plugin looks for each line it acknowledged.
//
//   node --test plugins/githost/test/lost.test.ts
import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import {
  Courier,
  type ConversationFile,
  lostLines,
  lostNow,
  marks,
  port,
  renderLine,
  type Line,
  type Port,
} from "../hooks/register.ts";
import { bareHost, startStub, type Stub } from "./stub.ts";

const MINUTE = 60_000;
const T0 = Date.parse("2026-12-21T12:00:00Z");
/** The nth line's ring, and the delivery that carried it. */
const ring = (n: number): string => n.toString(16).padStart(8, "0");
const delivery = (n: number): string => ring(n) + "beef";
/** The nth line, acknowledged n minutes after the conversation began. */
const acked = (n: number) => ({ line: ring(n), at: T0 + n * MINUTE });

const at = (n: number): string => new Date(T0 + n * MINUTE).toISOString();
const given = (n: number, id = delivery(n)): object => ({
  type: "user",
  timestamp: at(n),
  message: {
    content: `The githost plugin sent a message: githost delivery ${id}: 1 subject`,
  },
});
const reply = (n: number, text = "Done."): object => ({
  type: "assistant",
  timestamp: at(n),
  message: { content: [{ type: "text", text }] },
});

/** A conversation's file with these lines, and how much of it was read. */
function fileOf(
  lines: readonly object[],
): ConversationFile & { read_: number } {
  const bytes = new TextEncoder().encode(
    lines.map((l) => JSON.stringify(l) + "\n").join(""),
  );
  const f = {
    size: bytes.length,
    read_: 0,
    read: async (offset: number, length: number) => {
      f.read_ += length;
      return bytes.slice(offset, offset + length);
    },
  };
  return f;
}
const none = new Set<string>();
const later = T0 + 600 * MINUTE;

void describe("what a conversation lost", () => {
  void test("nothing, when it slept and woke with all it was given", async () => {
    const file = fileOf([1, 10, 20].flatMap((n) => [given(n), reply(n)]));
    assert.deepEqual(
      await lostLines([20, 10, 1].map(acked), file, none, later),
      [],
    );
  });

  void test("what was given after the save it came back from, and nothing before", async () => {
    const file = fileOf([1, 10].flatMap((n) => [given(n), reply(n)]));
    assert.deepEqual(
      await lostLines([30, 20, 10, 1].map(acked), file, none, later),
      [ring(30), ring(20)],
    );
  });

  void test("a line that's there answers for all well before it, so one never shown isn't given at every wake", async () => {
    // 5 was acknowledged without being shown, as the plugin does with what it drops.
    const file = fileOf([given(1), given(10)]);
    assert.deepEqual(
      await lostLines([10, 5, 1].map(acked), file, none, later),
      [],
    );
  });

  void test("one acknowledged about when another was is looked for itself", async () => {
    const file = fileOf([given(1), given(10)]);
    const close = { line: ring(9), at: T0 + 9.5 * MINUTE };
    assert.deepEqual(await lostLines([acked(10), close], file, none, later), [
      ring(9),
    ]);
  });

  void test("an id it only queued, wrote or read isn't one it was given", async () => {
    const name = `githost delivery ${delivery(20)}`;
    const file = fileOf([
      given(1),
      {
        type: "queue-operation",
        operation: "enqueue",
        timestamp: at(20),
        content: name,
      },
      reply(20, name),
      {
        type: "user",
        timestamp: at(20),
        message: { content: [{ type: "tool_result", content: name }] },
      },
    ]);
    assert.deepEqual(await lostLines([20, 1].map(acked), file, none, later), [
      ring(20),
    ]);
    // One that went in mid-turn, from the queue, is.
    const taken = fileOf([
      given(1),
      {
        type: "attachment",
        timestamp: at(20),
        attachment: { type: "queued_command", prompt: name },
      },
    ]);
    assert.deepEqual(
      await lostLines([20, 1].map(acked), taken, none, later),
      [],
    );
  });

  void test("each line of a delivery that carried several is known by itself", async () => {
    const file = fileOf([given(1), given(20, delivery(20) + delivery(21))]);
    assert.deepEqual(
      await lostLines([22, 21, 20].map(acked), file, none, later),
      [ring(22)],
    );
  });

  void test("each delivery of a message that carried several is known, however it's named", async () => {
    // As the plugin says it: the first, then the rest in one list.
    const several = marks([
      delivery(18),
      delivery(19) + delivery(20),
      delivery(21),
    ]);
    const file = fileOf([
      given(1),
      given(21, several.replace(/^.* delivery /, "")),
    ]);
    assert.deepEqual(
      await lostLines([22, 21, 20, 19, 18].map(acked), file, none, later),
      [ring(22)],
    );
  });

  void test("nothing from before somebody cleared it, but all of it when it began again as this session started", async () => {
    const cleared = fileOf([
      { type: "user", timestamp: at(50), message: { content: "hello" } },
    ]);
    assert.deepEqual(
      await lostLines([60, 40, 1].map(acked), cleared, none, later),
      [ring(60)],
    );
    const began = T0 + 50 * MINUTE;
    assert.deepEqual(
      await lostLines([40, 1].map(acked), cleared, none, began),
      [ring(40), ring(1)],
    );
  });

  void test("nothing from a summarized conversation: its file keeps what the summary replaced", async () => {
    const file = fileOf([
      given(1),
      given(10),
      { type: "system", subtype: "compact_boundary", timestamp: at(15) },
      {
        type: "user",
        isCompactSummary: true,
        timestamp: at(15),
        message: { content: "This session is being continued: two issues." },
      },
      reply(16),
    ]);
    assert.deepEqual(
      await lostLines([10, 1].map(acked), file, none, later),
      [],
    );
    // What came after the save, though, is gone from a summarized one as from any other.
    assert.deepEqual(
      await lostLines([20, 10, 1].map(acked), file, none, later),
      [ring(20)],
    );
  });

  void test("nothing from a copy Claude Code went on in, which has the lines under another session's name", async () => {
    const copied = fileOf(
      [given(1), reply(1), given(10)].map((l) => ({
        ...l,
        sessionId: "another",
      })),
    );
    // The copy is made as this session starts; its lines keep their own times.
    assert.deepEqual(
      await lostLines([10, 1].map(acked), copied, none, T0 + 30 * MINUTE),
      [],
    );
  });

  void test("a long conversation is read from its end, only as far as it takes", async () => {
    const big = "x".repeat(1024 * 1024);
    const file = fileOf([
      given(1),
      ...Array.from({ length: 20 }, () => reply(2, big)),
      given(30),
      reply(30),
    ]);
    assert.deepEqual(
      await lostLines([30, 1].map(acked), file, none, later),
      [],
    );
    assert.ok(file.read_ < 5 * 1024 * 1024, String(file.read_));
    // A line that spans what's read at a time is still read whole.
    const wide = fileOf([
      given(1),
      { ...given(5), more: "y".repeat(9 * 1024 * 1024) },
      reply(6, big.repeat(3)),
    ]);
    assert.deepEqual(await lostLines([5, 1].map(acked), wide, none, later), []);
  });
});

void describe("what's lost, while Claude Code hasn't written the conversation", () => {
  const ask = (
    held: readonly string[] | undefined,
    file?: ConversationFile,
  ): Promise<string[] | undefined> =>
    lostNow(
      { file: async () => file, held: async () => held },
      [10, 1].map(acked),
      later,
    );
  const row = (n: number): string => JSON.stringify(given(n));
  const summary =
    "This session is being continued from a previous conversation";

  void test("nobody can tell while Claude Code holds nothing either, or can't be asked", async () => {
    assert.equal(await ask(undefined), undefined);
    assert.equal(
      await lostNow(
        {
          file: async () => undefined,
          held: () => Promise.reject(new Error("no")),
        },
        [10, 1].map(acked),
        later,
      ),
      undefined,
    );
  });

  void test("nobody can tell from a summary alone, but one line since it answers for those before", async () => {
    assert.equal(await ask([summary, "go on"]), undefined);
    assert.deepEqual(await ask([summary, row(10)]), []);
    assert.deepEqual(await ask([summary, row(1)]), [ring(10)]);
  });

  void test("a copy's file with only its first turn says no more than none", async () => {
    const first = {
      type: "user",
      timestamp: at(601),
      message: { content: "" },
    };
    assert.equal(await ask([summary, "go on"], fileOf([first])), undefined);
    assert.equal(await ask(undefined, fileOf([first])), undefined);
    assert.deepEqual(await ask([row(10)], fileOf([first])), []);
    // Begun anew with nothing before it: all of it went with the conversation it replaced.
    assert.deepEqual(await ask(["Begin."], fileOf([first])), [
      ring(10),
      ring(1),
    ]);
  });

  void test("all of it, when the conversation holds none", async () => {
    assert.deepEqual(await ask(["Begin."]), [ring(10), ring(1)]);
  });

  void test("nothing that's held, though the file doesn't have it yet", async () => {
    assert.deepEqual(await ask([row(10)], fileOf([given(1)])), []);
    assert.deepEqual(await ask(undefined, fileOf([given(1)])), [ring(10)]);
  });

  void test("held is what the model is sent, a line that went in beside a turn included", async () => {
    const base = bareHost();
    const held = (rows: readonly object[]) =>
      port({
        ...base,
        session: { ...base.session, messages: async () => rows },
      }).held();
    const text = `githost delivery ${delivery(10)}: 1 subject`;
    const rows = await held([
      { role: "user", content: [{ type: "text", text }] },
      { role: "assistant", content: [{ type: "text", text: "Done." }] },
    ]);
    assert.equal(rows?.length, 1);
    assert.deepEqual(await ask(rows), []);
    // One that only knows the messages' words can't say what went in beside a turn.
    assert.equal(await held([{ role: "user", text }]), undefined);
    assert.equal(await held([]), undefined);
  });
});

void describe("the plugin, as its session starts", () => {
  const stubs: Stub[] = [];
  after(async () => {
    for (const s of stubs) await s.close();
  });
  const courier = async (
    file: ConversationFile | undefined,
    logs: string[],
    over: Partial<Port> = {},
  ) => {
    const stub = await startStub();
    stubs.push(stub);
    stub.setAcknowledged([2, 1].map((n) => ({ line: ring(n), at: at(n) })));
    const base = bareHost();
    let id = 0;
    const p = port({
      ...base,
      mcp: {
        connect: async () => ({ isConnected: true }),
        call: async (_server, name, args) => {
          const res = await fetch(stub.url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: ++id,
              method: "tools/call",
              params: { name, arguments: args ?? {} },
            }),
          });
          return ((await res.json()) as { result: never }).result;
        },
      },
      command: { register: async () => undefined },
      clock: {
        every: () => undefined,
        sleep: (ms) => new Promise((r) => void setTimeout(r, ms).unref()),
      },
    });
    const c = new Courier({
      ...p,
      take: async () => ({ delivery: null }),
      file: async () => file,
      held: async () => undefined,
      log: (t) => void logs.push(t),
      ...over,
    });
    return { stub, c };
  };

  void test("names what's missing once, before it takes anything", async () => {
    const logs: string[] = [];
    const { stub, c } = await courier(fileOf([given(-10), given(-5)]), logs);
    await c.tick();
    await c.tick();
    assert.deepEqual(stub.lost, [[ring(2), ring(1)]]);
    assert.match(
      logs.join("\n"),
      /went back to before 2 of what it was given; subjects given again: 2/,
    );
  });

  void test("gives nothing again on a wake into a copy, which has no file until its first turn", async () => {
    const logs: string[] = [];
    let file: ConversationFile | undefined;
    let held: string[] | undefined;
    const { stub, c } = await courier(undefined, logs, {
      file: async () => file,
      held: async () => held,
    });
    // Claude Code has nothing to say yet, however long that lasts.
    for (let i = 0; i < 5; i++) await c.tick();
    held = [1, 2].map((n) => JSON.stringify(given(n)));
    await c.tick();
    file = fileOf([given(1), given(2)]);
    await c.tick();
    assert.deepEqual({ lost: stub.lost, logs }, { lost: [], logs: [] });
  });

  void test("gives again, before it takes anything, what a copy that has no file yet went back to before", async () => {
    const { stub, c } = await courier(undefined, [], {
      held: async () => [JSON.stringify(given(1)), "carry on"],
    });
    stub.setAcknowledged([5, 1].map((n) => ({ line: ring(n), at: at(n) })));
    await c.tick();
    await c.tick();
    assert.deepEqual(stub.lost, [[ring(5)]]);
  });

  void test("what a turn starting at once was given doesn't stand for what was lost before it", async () => {
    // After a crash the session wakes with words: the turn takes what waited before anything was looked for.
    const news = delivery(9);
    let beside = false;
    const { stub, c } = await courier(undefined, [], {
      session: async () => ({
        agent: true,
        session: { id: "s1", started_at: at(80), goal: null },
      }),
      beside: async () => ({
        delivery: beside
          ? null
          : {
              id: news,
              lines: [
                {
                  thread: "9",
                  reason: "comment",
                  subject: {
                    type: "issue",
                    repo: "acme/web",
                    number: 9,
                    title: "After the kill",
                  },
                  tier: "ready_for_you",
                },
              ],
            },
      }),
      ack: async () => undefined,
      held: async () => [
        JSON.stringify(given(1)),
        JSON.stringify(given(9, news)),
      ],
    });
    stub.setAcknowledged(
      [9, 5, 1].map((n) => ({ line: ring(n), at: at(n * 10) })),
    );
    await c.begin();
    const p = await c.beside();
    beside = true;
    assert.match(p?.text ?? "", /After the kill/);
    await p?.commit();
    await c.tick();
    assert.deepEqual(stub.lost, [[ring(5)]]);
  });

  void test("says nothing on an ordinary wake", async () => {
    const logs: string[] = [];
    const { stub, c } = await courier(fileOf([given(1), given(2)]), logs);
    await c.tick();
    assert.deepEqual(stub.lost, []);
    assert.deepEqual(logs, []);
  });

  void test("still takes what waits on a githost without the tool, however that's said (githost#758)", async () => {
    // What the plugin got from a real Claude Code (2.1.354), word for word: it may be githost not being
    // connected yet, so it's asked three times. Then githost's own words, no different.
    for (const words of [
      'githost: $.mcp.call: no connected MCP tool "recheck_deliveries" on a server named "githost"',
      "unknown tool: recheck_deliveries",
    ])
      for (const how of ["thrown", "answered"] as const) {
        let asked = 0;
        let takes = 0;
        const p = port({
          ...bareHost(),
          mcp: {
            connect: async () => ({ isConnected: true }),
            call: async (_server, name) => {
              if (name === "recheck_deliveries") {
                asked++;
                if (how === "thrown") throw new Error(words);
                return {
                  content: [{ type: "text", text: words }],
                  isError: true,
                };
              }
              if (name === "take_delivery") takes++;
              return {
                content: [],
                isError: false,
                structuredContent:
                  name === "session"
                    ? { agent: true, session: null }
                    : { delivery: null },
              };
            },
          },
          command: { register: async () => undefined },
          clock: {
            every: () => undefined,
            sleep: (ms) => new Promise((r) => void setTimeout(r, ms).unref()),
          },
        });
        const c = new Courier(p);
        for (let i = 0; i < 5; i++) await c.tick();
        assert.deepEqual({ asked, takes }, { asked: 3, takes: 5 }, words);
      }
  });

  void test("a recheck that fails for any other reason stops no take, and is let be after three", async () => {
    let asked = 0;
    let takes = 0;
    const logs: string[] = [];
    const { c } = await courier(undefined, logs, {
      recheck: async () => {
        asked++;
        throw new Error("something new");
      },
      take: async () => {
        takes++;
        return { delivery: null };
      },
    });
    for (let i = 0; i < 6; i++) await c.tick();
    assert.deepEqual({ asked, takes, logs }, { asked: 3, takes: 6, logs: [] });
  });

  void test("a recheck that fails while githost is out of reach is tried again until it's back", async () => {
    let down = true;
    let asked = 0;
    const out = async <T>(v: T): Promise<T> => {
      if (down) throw new Error("not connected");
      return v;
    };
    const { stub, c } = await courier(fileOf([given(1), given(2)]), [], {
      recheck: async () => {
        asked++;
        return await out({ lines: [] });
      },
      take: async () => await out({ delivery: null }),
    });
    for (let i = 0; i < 60; i++) await c.tick();
    const before = asked;
    assert.ok(before > 3, String(before));
    down = false;
    for (let i = 0; i < 80; i++) await c.tick();
    assert.equal(asked, before + 1);
    assert.deepEqual(stub.lost, []);
  });

  void test("back in reach, it asks after an answer githost may have given while it was away, once", async () => {
    let down = false;
    let asked = 0;
    const { c } = await courier(undefined, [], {
      take: async () => {
        if (down) throw new Error("not connected");
        return { delivery: null };
      },
    });
    c.onBack = () => {
      asked++;
    };
    for (let i = 0; i < 3; i++) await c.tick();
    assert.equal(asked, 0, "nothing was missed");
    down = true;
    for (let i = 0; i < 5; i++) await c.tick();
    assert.equal(asked, 0);
    down = false;
    for (let i = 0; i < 80; i++) await c.tick();
    assert.equal(asked, 1);
  });

  void test("a runner's session githost calls asleep, as its computer wakes, takes again once githost has it running (githost#936)", async () => {
    const { c } = await courier(undefined, []);
    let [asleep, asks, back, awake] = [false, 0, 0, 0];
    let now = Date.now();
    Object.assign(c, { now: () => now });
    Object.assign(Reflect.get(c, "port") as object, {
      take: async () => {
        asks++;
        return asleep ? { delivery: null, moved: true } : { delivery: null };
      },
    });
    c.onBack = () => back++;
    c.onAwake = () => awake++;
    const seconds = async (n: number): Promise<void> => {
      for (let i = 0; i < n; i++, now += 1000) await c.tick();
    };
    await seconds(3);
    // For a few seconds, until its runner has reported: nobody hears of it.
    asleep = true;
    await seconds(5);
    assert.equal(c.moved, false);
    asleep = false;
    await seconds(10);
    assert.deepEqual([back, awake], [1, 0], "what waits is asked again");
    // For long: its person hears, and it's still asked now and then.
    asleep = true;
    asks = 0;
    await seconds(600);
    assert.equal(c.moved, true);
    assert.ok(asks < 30, String(asks));
    asleep = false;
    await seconds(40);
    assert.equal(c.moved, false);
    assert.deepEqual([back, awake], [2, 1]);
  });

  void test("gives nothing again when the conversation can't be read", async () => {
    const logs: string[] = [];
    const { stub, c } = await courier(
      { size: 10, read: () => Promise.reject(new Error("no")) },
      logs,
    );
    await c.tick();
    assert.deepEqual(stub.lost, []);
    assert.match(logs.join("\n"), /couldn't be read/);
  });
});

void test("a line given again says so, and to check what was done", () => {
  const now = T0 + 60 * MINUTE;
  const line: Line = {
    thread: "7",
    reason: "assign",
    subject: {
      type: "issue",
      repo: "acme/web",
      number: 7,
      title: "Four steps",
      url: "https://git.example.com/acme/web/issues/7",
    },
    change: "assigned to you by ana",
    range: undefined,
    message: undefined,
    reach: undefined,
    meantFor: undefined,
    ownMerge: false,
    tier: "ready_for_you",
    said: [],
    at: undefined,
    writtenAt: undefined,
    endedFirst: undefined,
    givenBefore: now - 5 * MINUTE,
  };
  assert.match(
    renderLine(line, now),
    /\(You were given this 5 minutes ago \(.*\), and your conversation has since gone back to before then.*then do the rest\.\)$/,
  );
});
