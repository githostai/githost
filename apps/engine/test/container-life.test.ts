// An agent's container's life (container-life.ts), with the container, the clock and githost in the
// test's hands.
import { MACHINE_FINISH_MS } from "@githost/lib/machine-state";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sealBox } from "@githost/lib/sealed-box";
import { makeKeys } from "../../../config/keys.ts";
import { secretContext } from "../src/agent-githost.ts";
import { UNUSED_MS } from "../src/codespace-awake.ts";
import * as Life from "../src/container-life.ts";
import { held } from "./judged.ts";

const keys = makeKeys();
const OF = { runnerId: "runner-a", ownerId: 101, agentId: 7 };
/** A person's own codespace. */
const OWN = { runnerId: "runner-a", ownerId: 101, codespace: "harbor-x7" };
const ring = keys.service.engine ?? "";
const box = await sealBox(
  keys.shared["KEYS_PUBLIC_KEYS"] ?? "",
  secretContext(OF.ownerId, "ANTHROPIC_API_KEY"),
  "sk-ant-not-a-real-key",
);

const MAX_MS = 60 * Life.CHECK_MS;

const settle = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await new Promise((ok) => setTimeout(ok, 0));
};

/**
 * Until `held`: for what takes as long as it takes. A call to githost is signed off this thread, so on a busy
 * machine a fixed number of turns can end before it's sent.
 */
const until = async (held: () => boolean): Promise<void> => {
  const end = Date.now() + 10_000;
  while (!held()) {
    if (Date.now() > end) throw new Error("never came: " + held.toString());
    await new Promise((ok) => setTimeout(ok, 1));
  }
};

/** One container, one githost, one clock. */
class World {
  running = false;
  starts = 0;
  /** What each was started as. */
  started: Life.Start[] = [];
  /** A codespace's idle time, in checks. */
  idleMs = 30 * 60_000;
  /** When githostd says it was last used; undefined when it can't be asked. */
  used: { actAt: number; signAt: number } | undefined;
  signals: number[] = [];
  destroyed = 0;
  /** What a codespace's sleep did, in order: rest, rise, save, stop, end. */
  slept: string[] = [];
  rests: "rested" | "busy" | "unanswered" = "rested";
  /** Why Cloudflare doesn't save the disk. */
  unsaved: string | null = null;
  /** When the disk was last saved. */
  savedAt: number | undefined;
  /** Holds a save until it's resolved. */
  saving: Promise<void> | undefined;
  /** What it waited for, ms, and when that's over: never, unless a test says. */
  waits: number[] = [];
  waited: Promise<void> = new Promise(() => undefined);
  now = 1_000_000;
  alarm: number | null = null;
  record: Life.Record | undefined;
  /** How long what it starts with takes to get ready, and the platform to take it, ms. */
  prepares = 0;
  takes = 0;
  /** Why the platform won't start it. */
  refusal: string | null = null;
  /** Why a start fails that the platform counts as running until it `exit`s. */
  halfway: string | null = null;
  /** What its start's options throw, in place of `refusal`. */
  thrown: Error | null = null;
  /** githost's calls, in order. */
  calls: string[] = [];
  /** The end reports' bodies. */
  /** What each end told githost, but when it ran (in `ran`). */
  reports: unknown[] = [];
  /** When each end said its container ran. */
  ran: { start: unknown; from: unknown; to: unknown }[] = [];
  /** What was said of a disk that can't be saved, and that it's saved again. */
  saidUnsaved: unknown[] = [];
  /** Each hour's charge while it runs. */
  charged: unknown[] = [];
  work = { open_jobs: 0, sessions: [] as { state: string }[] };
  ends: Record<string, number> = {};
  /** When githostd last reported: "now" while it's alive, as it reports each minute. */
  seen: number | null | "now" = "now";
  /** When githostd last asked for work, as /api/runner says; "seen": the same as `seen`. */
  asked: number | null | "now" | "seen" = "seen";
  spend: unknown = {
    may: true,
    ownerId: OF.ownerId,
    name: "ANTHROPIC_API_KEY",
    box,
  };
  /** Paths githost doesn't answer. */
  away = new Set<string>();
  /** What githost answers an end, in place of taking it. */
  endAnswer: number | null = null;
  /** The owner's account is closed: every call is refused. */
  closed = false;
  /** Anthropic refuses the key. */
  keyRefused = false;
  #exit: PromiseWithResolvers<void> = Promise.withResolvers<void>();
  life = this.restart();

  /** A new object over what's kept, as after a deploy. */
  restart(): Life.ContainerLife {
    this.life = new Life.ContainerLife({
      container: Object.defineProperty(
        {
          running: false,
          signal: (n: number) => {
            this.signals.push(n);
            this.slept.push("stop");
          },
          destroy: () => {
            this.destroyed++;
            this.slept.push("end");
            this.exit();
            return Promise.resolve();
          },
          monitor: () => this.#exit.promise,
          setInactivityTimeout: () => Promise.resolve(),
        },
        "running",
        { get: () => this.running },
      ),
      start: (what, handed) => {
        if (this.thrown !== null) return Promise.reject(this.thrown);
        if (this.refusal !== null)
          return Promise.reject(new Error(this.refusal));
        if (this.halfway !== null) {
          this.running = true;
          this.#exit = Promise.withResolvers<void>();
          return Promise.reject(new Error(this.halfway));
        }
        this.now += this.prepares;
        handed();
        this.now += this.takes;
        this.starts++;
        this.started.push(what);
        this.running = true;
        this.#exit = Promise.withResolvers<void>();
        return Promise.resolve();
      },
      forget: () => undefined,
      read: () => this.record,
      write: (record) => {
        this.record = record;
      },
      alarmAt: (ms) => {
        this.alarm = ms;
        return Promise.resolve();
      },
      now: () => this.now,
      wait: (ms) => {
        this.waits.push(ms);
        return this.waited;
      },
      maxMs: MAX_MS,
      codespace: {
        idleMs: () => this.idleMs,
        used: () => Promise.resolve(this.used),
        rest: () => {
          this.slept.push("rest");
          return Promise.resolve(this.rests);
        },
        rise: () => {
          this.slept.push("rise");
          return Promise.resolve();
        },
        save: async () => {
          this.slept.push("save");
          const at = this.now;
          await this.saving;
          if (this.unsaved !== null) throw new Error(this.unsaved);
          this.savedAt = at;
        },
        letGo: () => {
          this.slept.push("let go");
        },
        saved: () =>
          this.savedAt === undefined ? undefined : { at: this.savedAt },
      },
      githost: {
        origin: "https://githost.example",
        serviceKeys: ring,
        claudeApi: "https://api.anthropic.com",
        keys: { open: keys.shared["KEYS_PRIVATE_KEYS"] ?? "", seal: "" },
        send: (request) => {
          const { pathname } = new URL(request.url);
          this.calls.push(`${request.method} ${pathname}`);
          if (pathname !== "/v1/models")
            held(request.method, request.url, (name) =>
              request.headers.get(name),
            );
          if (pathname === "/api/runner/ended")
            void request.json().then((sent: unknown) => {
              const body = new Map<string, unknown>(
                Object.entries(Object(sent) as object),
              );
              const from = body.get("ran_from");
              const to = body.get("ran_to");
              this.ran.push({ start: body.get("ran_start"), from, to });
              body.delete("ran_start");
              body.delete("ran_from");
              body.delete("ran_to");
              const rest = Object.fromEntries(body);
              this.reports.push(rest);
            });
          if (
            pathname === "/api/runner/unsaved" &&
            !this.away.has(pathname) &&
            !this.closed
          )
            void request
              .json()
              .then((sent: unknown) =>
                this.saidUnsaved.push(Reflect.get(Object(sent), "unsaved")),
              );
          if (pathname === "/api/runner/ran")
            void request
              .json()
              .then((sent: unknown) => this.charged.push(sent));
          if (this.closed)
            return Promise.resolve(new Response("no", { status: 401 }));
          if (pathname === "/v1/models")
            return Promise.resolve(
              this.keyRefused
                ? Response.json(
                    { type: "error", error: { message: "invalid x-api-key" } },
                    { status: 401 },
                  )
                : Response.json({ data: [] }),
            );
          if (this.endAnswer !== null && pathname === "/api/runner/ended")
            return Promise.resolve(
              new Response("no", { status: this.endAnswer }),
            );
          if (this.away.has(pathname))
            return Promise.resolve(new Response("away", { status: 500 }));
          return Promise.resolve(
            Response.json(
              pathname === "/api/runner/claude"
                ? this.spend
                : pathname === "/api/runner"
                  ? {
                      ...this.work,
                      ends: this.ends,
                      seen_at: this.seen === "now" ? this.now : this.seen,
                      asked_at: ((a) => (a === "now" ? this.now : a))(
                        this.asked === "seen" ? this.seen : this.asked,
                      ),
                    }
                  : {},
            ),
          );
        },
      },
    });
    return this.life;
  }

  exit(error?: Error): void {
    this.running = false;
    if (error === undefined) this.#exit.resolve();
    else this.#exit.reject(error);
  }

  /** The alarm goes off, if it's set. */
  async tick(): Promise<void> {
    if (this.alarm === null) return;
    this.now = this.alarm;
    this.alarm = null;
    await this.life.check();
    await settle();
  }
}

const ENDED = "POST /api/runner/ended";

void describe("an agent's container", () => {
  void it("starts once for many asks, and not again while it runs", async () => {
    const w = new World();
    const all = await Promise.all([w.life.boot(OF), w.life.boot(OF)]);
    assert.deepEqual(all, [
      { kind: "up", failed: null },
      { kind: "up", failed: null },
    ]);
    await w.life.boot(OF);
    assert.equal(w.starts, 1);
    // May it spend, and the runner as githost has it, are asked together: either may answer first.
    assert.deepEqual(w.calls.slice(0, 2).toSorted(), [
      "GET /api/runner",
      "POST /api/runner/claude",
    ]);
    assert.deepEqual(w.calls.slice(2), ["GET /v1/models"]);
  });

  void it("isn't started when the agent may not call Claude, and says why", async () => {
    const w = new World();
    w.spend = { may: false, why: "no-key", message: "Give githost a key" };
    assert.deepEqual(await w.life.boot(OF), {
      kind: "refused",
      message: "Give githost a key",
    });
    w.away.add("/api/runner/claude");
    assert.equal((await w.life.boot(OF)).kind, "retry");
    assert.equal(w.starts, 0);
  });

  void it("says why a start that can't go on didn't, by its cause, and asks again only where that may help (githost#712)", async () => {
    const w = new World();
    w.thrown = new Life.StartRefused(
      "its secrets couldn't be read: githost answered 404",
      "secrets-unread",
      true,
    );
    assert.deepEqual(await w.life.boot(OF), {
      kind: "refused",
      message: "its secrets couldn't be read: githost answered 404",
      cause: "secrets-unread",
    });
    w.thrown = new Life.StartRefused(
      "its secrets couldn't be read: githost answered 503",
      "secrets-unread",
      false,
    );
    assert.partialDeepStrictEqual(await w.life.boot(OF), {
      kind: "retry",
      cause: "secrets-unread",
    });
    assert.equal(w.starts, 0);
  });

  void it("isn't started once the agent's budget is spent, but to stop or retire it", async () => {
    const w = new World();
    w.ends = { spent_at: 1 };
    assert.deepEqual(await w.life.boot(OF), {
      kind: "refused",
      message: "its budget is spent",
    });
    assert.equal(w.starts, 0);
    for (const name of ["stopped_at", "retired_at"]) {
      const finishing = new World();
      finishing.ends = { spent_at: 1, [name]: 2 };
      assert.equal((await finishing.life.boot(OF)).kind, "up", name);
      // Only to keep its work: it's started without asking for its secrets (githost#712).
      assert.partialDeepStrictEqual(finishing.started, [{ finishing: true }]);
    }
    const working = new World();
    await working.life.boot(OF);
    assert.partialDeepStrictEqual(working.started, [{ finishing: false }]);
    // The month's machine time holds it back the same way, from when it runs out and not before.
    const month = new World();
    month.ends = { limited_at: month.now + 1 };
    assert.equal((await month.life.boot(OF)).kind, "up");
    const out = new World();
    out.ends = { limited_at: out.now };
    assert.deepEqual(await out.life.boot(OF), {
      kind: "refused",
      message: "its account's cloud machines reached their limit for the month",
    });
    assert.equal(out.starts, 0);
    out.ends = { limited_at: out.now, stopped_at: 2 };
    assert.equal((await out.life.boot(OF)).kind, "up");
    // No answer is no reason to say it's spent.
    w.away.add("/api/runner");
    assert.equal((await w.life.boot(OF)).kind, "retry");
  });

  void it("logs how long each part of a start took, once a start", async (t) => {
    const logged = t.mock.method(console, "log", () => undefined);
    const w = new World();
    w.prepares = 1_200;
    w.takes = 30;
    await w.life.boot(OF);
    await w.life.boot(OF);
    assert.deepEqual(
      logged.mock.calls.map(
        (c) => JSON.parse(String(c.arguments[0])) as unknown,
      ),
      [
        {
          event: "container-started",
          agent: OF.agentId,
          checked: 0,
          prepared: 1_200,
          taken: 30,
        },
      ],
    );
  });

  void it("gives up starting for an account githost refuses three times in a row, and not for one", async () => {
    const w = new World();
    w.closed = true;
    for (let i = 1; i < Life.REFUSED_CALLS; i++)
      assert.equal((await w.life.boot(OF)).kind, "retry");
    w.closed = false;
    assert.equal((await w.life.boot(OF)).kind, "up");
    w.exit();
    await settle();
    w.closed = true;
    for (let i = 1; i < Life.REFUSED_CALLS; i++)
      assert.equal((await w.life.boot(OF)).kind, "retry");
    assert.match(JSON.stringify(await w.life.boot(OF)), /"refused".*closed/);
    assert.equal(w.starts, 1);
  });

  void it("isn't started on a key Anthropic refuses, saying so in its words", async () => {
    const w = new World();
    w.keyRefused = true;
    assert.deepEqual(await w.life.boot(OF), {
      kind: "refused",
      message: "Anthropic refused this agent's Claude key: invalid x-api-key",
    });
    assert.equal(w.starts, 0);
    w.keyRefused = false;
    assert.equal((await w.life.boot(OF)).kind, "up");
  });

  void it("doesn't ask Anthropic about a key its owner limited to messages, and starts", async () => {
    const w = new World();
    w.keyRefused = true;
    w.spend = {
      ...Object(w.spend),
      place: {
        hosts: ["api.anthropic.com"],
        headers: [{ header: "x-api-key", how: "bare" }],
        calls: [{ name: "message", method: "POST", path: "/v1/messages" }],
      },
    };
    assert.equal((await w.life.boot(OF)).kind, "up");
    assert.ok(!w.calls.includes("GET /v1/models"));
  });

  void it("says why it couldn't start, and starts when asked again", async () => {
    const w = new World();
    w.refusal = "no instance is free";
    const first = await w.life.boot(OF);
    assert.match(JSON.stringify(first), /"retry".*no instance/);
    w.refusal = null;
    const second = await w.life.boot(OF);
    assert.match(JSON.stringify(second), /"up".*no instance/);
  });

  void it("tells no end of a start that failed, though it counted as running a moment", async () => {
    for (const seen of [true, false]) {
      const w = new World();
      w.halfway = "Container service had an internal error";
      const first = await w.life.boot(OF);
      assert.match(JSON.stringify(first), /"retry".*internal error/);
      w.halfway = null;
      if (seen) w.exit(new Error("internal error"));
      else w.running = false;
      await settle();
      assert.equal((await w.life.boot(OF)).kind, "up");
      assert.ok(!w.calls.includes(ENDED));
      assert.equal(w.starts, 1);
      w.exit();
      await settle();
      assert.equal(w.calls.at(-1), ENDED);
    }
  });

  void it("tells the end of one whose start failed, but which was found running", async () => {
    const w = new World();
    w.halfway = "Container service had an internal error";
    await w.life.boot(OF);
    // It may be gone in a moment, so nobody is told that it's up before a check finds it there.
    assert.equal((await w.life.boot(OF)).kind, "retry");
    await w.tick();
    assert.equal((await w.life.boot(OF)).kind, "up");
    w.exit();
    await settle();
    assert.equal(w.calls.at(-1), ENDED);
  });

  void it("tells githost when it exits, and the next boot starts another", async () => {
    const w = new World();
    await w.life.boot(OF);
    w.exit();
    await settle();
    assert.equal(w.calls.at(-1), ENDED);
    assert.equal(w.record?.up, false);
    assert.equal(w.alarm, null);
    assert.deepEqual(await w.life.boot(OF), { kind: "up", failed: null });
    assert.equal(w.starts, 2);
  });

  void it("says at the next boot how the last one failed", async () => {
    const w = new World();
    await w.life.boot(OF);
    w.exit(new Error("exited with code 137"));
    await settle();
    const next = await w.life.boot(OF);
    assert.match(String(next.kind === "up" && next.failed), /137/);
    // And to githost at once, which wakes what it cut off.
    assert.match(
      JSON.stringify(w.reports),
      /"cut":"its container stopped \(.*137/,
    );
    assert.equal(Reflect.get(Object(w.reports.at(-1)), "failed"), true);
    // That was the last one's: the next, gone while this object was away, isn't said to have failed.
    w.running = false;
    await w.restart().resume();
    await w.tick();
    assert.deepEqual(w.reports.at(-1), { cut: "its container stopped" });
  });

  void it("doesn't say it failed when githostd went idle and exited", async () => {
    const w = new World();
    await w.life.boot(OF);
    w.exit();
    await settle();
    assert.deepEqual(w.reports, [{ cut: "its container stopped" }]);
  });

  void it("still says it failed when githost hears only the second time", async () => {
    const w = new World();
    await w.life.boot(OF);
    w.away.add("/api/runner/ended");
    w.exit(new Error("exited with code 137"));
    await until(() => w.alarm === w.now + Life.TELL_AGAIN_MS);
    w.away.clear();
    await w.tick();
    assert.deepEqual(w.reports.at(-1), {
      cut: "its container stopped",
      failed: true,
    });
  });

  void it("tells the end again until githost hears, and before another starts", async () => {
    const w = new World();
    await w.life.boot(OF);
    w.away.add("/api/runner/ended");
    w.exit();
    await until(() => w.alarm === w.now + Life.TELL_AGAIN_MS);
    assert.equal((await w.life.boot(OF)).kind, "retry");
    assert.equal(w.starts, 1);
    w.away.clear();
    await w.tick();
    assert.equal(w.record?.up, false);
    assert.equal((await w.life.boot(OF)).kind, "up");
    assert.equal(w.starts, 2);
  });

  void it("finds one that ended while this object was away", async () => {
    const w = new World();
    await w.life.boot(OF);
    w.running = false;
    await w.restart().resume();
    await w.tick();
    assert.equal(w.calls.at(-1), ENDED);
    assert.equal(w.record?.up, false);
  });

  void it("watches a running one again after this object restarts", async () => {
    const w = new World();
    await w.life.boot(OF);
    await w.restart().resume();
    w.exit();
    await settle();
    assert.equal(w.calls.at(-1), ENDED);
  });

  void it("keeps one with work, and one githost can't answer for", async () => {
    const w = new World();
    await w.life.boot(OF);
    const enough = Life.IDLE_CHECKS + Life.STOP_CHECKS + 1;
    w.work = { open_jobs: 1, sessions: [] };
    for (let i = 0; i < enough; i++) await w.tick();
    w.work = { open_jobs: 0, sessions: [{ state: "running" }] };
    for (let i = 0; i < enough; i++) await w.tick();
    w.away.add("/api/runner");
    for (let i = 0; i < enough; i++) await w.tick();
    assert.deepEqual([w.signals, w.destroyed], [[], 0]);
    assert.equal(w.alarm, w.now + Life.CHECK_MS);
  });

  void it("is asked down once by a person's codespace stop, and ended if it stays", async () => {
    const w = new World();
    // Nothing up: nothing to stop.
    assert.equal(await w.life.askStop("visit-stopped"), "down");
    w.work = { open_jobs: 0, sessions: [{ state: "asleep" }] };
    await w.life.boot(OF);
    assert.equal(await w.life.askStop("visit-stopped"), "stopping");
    assert.equal(await w.life.askStop("visit-stopped"), "stopping");
    assert.deepEqual([w.signals, w.destroyed], [[15], 0]);
    for (let i = 0; i < Life.STOP_CHECKS; i++) await w.tick();
    assert.deepEqual([w.signals, w.destroyed], [[15], 1]);
    // Told as an end nobody asked for: repo's cutOff wakes a running session, and none ran here.
    assert.deepEqual(w.reports.at(-1), { cut: "its container stopped" });
  });

  void it("isn't asked down by a codespace stop while its agent works", async () => {
    const w = new World();
    w.work = { open_jobs: 1, sessions: [{ state: "asleep" }] };
    await w.life.boot(OF);
    assert.equal(await w.life.askStop("visit-stopped"), "busy");
    w.work = { open_jobs: 0, sessions: [{ state: "running" }] };
    assert.equal(await w.life.askStop("visit-stopped"), "busy");
    assert.deepEqual(w.signals, []);
  });

  void it("cuts, and so wakes, a session started between a codespace stop's check and its end", async () => {
    const w = new World();
    w.work = { open_jobs: 0, sessions: [{ state: "asleep" }] };
    await w.life.boot(OF);
    assert.equal(await w.life.askStop("visit-stopped"), "stopping");
    // A send wakes the agent while githostd saves and exits.
    w.work = { open_jobs: 0, sessions: [{ state: "running" }] };
    for (let i = 0; i < Life.STOP_CHECKS; i++) await w.tick();
    assert.equal(w.destroyed, 1);
    assert.equal(w.calls.at(-1), ENDED);
    assert.equal(typeof Reflect.get(Object(w.reports.at(-1)), "cut"), "string");
  });

  void it("stops one that has run its longest, though it says it's working", async () => {
    const w = new World();
    w.work = { open_jobs: 0, sessions: [{ state: "stopping" }] };
    await w.life.boot(OF);
    for (let i = 0; i < 59; i++) await w.tick();
    assert.deepEqual([w.signals, w.destroyed], [[], 0]);
    await w.tick();
    assert.deepEqual([w.signals, w.destroyed], [[15], 0]);
    for (let i = 0; i < Life.STOP_CHECKS; i++) await w.tick();
    assert.deepEqual([w.signals, w.destroyed], [[15], 1]);
    assert.equal(w.calls.at(-1), ENDED);
    // githost asked for it, so nothing is woken.
    assert.deepEqual(w.reports.at(-1), {});
    // Its minutes: charged on the hour while it ran, then the rest from there to when it was seen to end.
    assert.equal(w.charged.length, 1);
    const hour = w.charged[0] as { ran_start: number; ran_to: number };
    assert.equal(hour.ran_to - hour.ran_start, Life.CHARGE_MS);
    assert.deepEqual(w.ran.at(-1)?.start, hour.ran_start);
    assert.deepEqual(w.ran.at(-1)?.from, hour.ran_to);
    assert.ok(Number(w.ran.at(-1)?.to) > hour.ran_to);
    // A message wakes it, with its time to itself again.
    assert.equal((await w.life.boot(OF)).kind, "up");
    await w.tick();
    assert.deepEqual([w.signals, w.starts], [[15], 2]);
  });

  void it("asks an idle one to stop, then ends it, and tells githost", async () => {
    const w = new World();
    w.work = { open_jobs: 0, sessions: [{ state: "asleep" }] };
    await w.life.boot(OF);
    for (let i = 0; i < Life.IDLE_CHECKS; i++) await w.tick();
    assert.deepEqual([w.signals, w.destroyed], [[15], 0]);
    for (let i = 0; i < Life.STOP_CHECKS; i++) await w.tick();
    assert.deepEqual([w.signals, w.destroyed], [[15], 1]);
    assert.equal(w.calls.at(-1), ENDED);
    assert.equal(w.alarm, null);
  });

  const checks = (ms: number): number => ms / Life.CHECK_MS;
  const working = async (w: World): Promise<void> => {
    w.work = { open_jobs: 0, sessions: [{ state: "running" }] };
    await w.life.boot(OF);
  };

  void it("ends one 30 minutes after its agent's budget is spent, though it's working", async () => {
    const w = new World();
    await working(w);
    await w.tick();
    w.ends = { spent_at: w.now };
    for (let i = 1; i < checks(Life.SPENT_MS); i++) await w.tick();
    assert.deepEqual(w.signals, []);
    await w.tick();
    assert.deepEqual([w.signals, w.destroyed], [[15], 0]);
    for (let i = 0; i < Life.STOP_CHECKS; i++) await w.tick();
    assert.equal(w.destroyed, 1);
    assert.deepEqual(w.reports.at(-1), {});
  });

  void it("ends one ten minutes after the month's machine time runs out, known ahead, and lets it go on if the limit is raised", async () => {
    const w = new World();
    await working(w);
    const ahead = 20;
    w.ends = { limited_at: w.now + ahead * Life.CHECK_MS };
    const limit = w.now + ahead * Life.CHECK_MS;
    const told = (): number =>
      w.calls.filter((c) => c === "POST /api/runner/limited").length;
    for (let i = 1; i < ahead; i++) await w.tick();
    assert.equal(told(), 0);
    // githost hears when the ten minutes start, again if it didn't take it, and then no more.
    w.away.add("/api/runner/limited");
    await w.tick();
    w.away.delete("/api/runner/limited");
    for (let i = 1; i < checks(MACHINE_FINISH_MS); i++) await w.tick();
    assert.equal(told(), 2);
    assert.equal(w.record?.limitTold, limit);
    assert.deepEqual(w.signals, []);
    await w.tick();
    assert.deepEqual([w.signals, w.destroyed], [[15], 0]);
    for (let i = 0; i < Life.STOP_CHECKS; i++) await w.tick();
    assert.equal(w.destroyed, 1);
    assert.deepEqual(w.reports.at(-1), {});

    const raised = new World();
    await working(raised);
    raised.ends = { limited_at: raised.now };
    for (let i = 1; i < checks(MACHINE_FINISH_MS); i++) await raised.tick();
    raised.ends = {};
    for (let i = 0; i < 5; i++) await raised.tick();
    assert.deepEqual(raised.signals, []);
  });

  void it("has one woken that was cut off before the month's machine time ran out", async () => {
    const w = new World();
    await working(w);
    w.ends = { limited_at: w.now + Life.CHECK_MS };
    w.exit(new Error("exited with code 137"));
    await settle();
    assert.match(JSON.stringify(w.reports.at(-1)), /"cut":/);
  });

  void it("ends one whose githostd went silent while the platform says it runs, and its session is woken", async () => {
    const w = new World();
    await working(w);
    await w.tick();
    // Everything in it killed, but the platform still says it runs: nothing reports any more.
    w.seen = w.now;
    for (let i = 1; i < checks(Life.SILENT_BUSY_MS); i++) await w.tick();
    assert.equal(w.destroyed, 0);
    await w.tick();
    assert.equal(w.destroyed, 1);
    assert.deepEqual(w.reports.at(-1), {
      cut: "githostd stopped reporting, and its container was ended",
      failed: true,
    });
    assert.equal(w.alarm, null);
  });

  void it("counts githostd's silence only from githost's return after an outage", async () => {
    const w = new World();
    await working(w);
    await w.tick();
    // githost is away 25 minutes: githostd can't report, and the check can't read.
    w.seen = w.now;
    w.away.add("/api/runner");
    for (let i = 0; i < 25; i++) await w.tick();
    w.away.delete("/api/runner");
    await w.tick();
    assert.equal(w.destroyed, 0);
    // Back, and githostd reports again: it goes on.
    w.seen = "now";
    for (let i = 0; i < 3; i++) await w.tick();
    assert.equal(w.destroyed, 0);
    // Silent while githost hears everyone else: ended SILENT_BUSY_MS after it went quiet.
    w.seen = w.now;
    for (let i = 1; i < checks(Life.SILENT_BUSY_MS); i++) await w.tick();
    assert.equal(w.destroyed, 0);
    await w.tick();
    assert.equal(w.destroyed, 1);
  });

  void it("doesn't end a busy one silent through a deploy's 5-minute gap in githost's answers", async () => {
    const w = new World();
    await working(w);
    await w.tick();
    // A changeover: githostd's takes and reports fail, and so does the check's read.
    w.seen = w.now;
    w.away.add("/api/runner");
    for (let i = 0; i < 5; i++) await w.tick();
    assert.equal(w.destroyed, 0);
    w.away.delete("/api/runner");
    // githostd's next report comes some way into githost's return, short of SILENT_BUSY_MS.
    for (let i = 1; i < checks(Life.SILENT_BUSY_MS); i++) await w.tick();
    assert.equal(w.destroyed, 0);
    w.seen = "now";
    for (let i = 0; i < 25; i++) await w.tick();
    assert.equal(w.destroyed, 0);
  });

  void it("ends one still silent SILENT_BUSY_MS after githost came back", async () => {
    const w = new World();
    await working(w);
    await w.tick();
    w.seen = w.now;
    w.away.add("/api/runner");
    for (let i = 0; i < 25; i++) await w.tick();
    w.away.delete("/api/runner");
    // Its first answer starts the count: SILENT_BUSY_MS from there.
    for (let i = 0; i < checks(Life.SILENT_BUSY_MS); i++) await w.tick();
    assert.equal(w.destroyed, 0);
    await w.tick();
    assert.equal(w.destroyed, 1);
  });

  void it("doesn't end a busy one whose reports wait behind a save while it goes on asking for work", async () => {
    const w = new World();
    await working(w);
    await w.tick();
    // A session's sleep saves before githostd tells githost: its reports stop, and its takes don't.
    w.seen = w.now;
    w.asked = "now";
    for (let i = 0; i < checks(Life.SILENT_BUSY_MS) + 5; i++) await w.tick();
    assert.equal(w.destroyed, 0);
  });

  void it("doesn't end a busy one whose takes fail through a changeover while the engine's read answers", async () => {
    const w = new World();
    await working(w);
    await w.tick();
    // githost's answers to runners fail for five minutes; this object's own read goes on.
    w.seen = w.now;
    for (let i = 0; i < 6; i++) await w.tick();
    assert.equal(w.destroyed, 0);
    w.seen = "now";
    for (let i = 0; i < 25; i++) await w.tick();
    assert.equal(w.destroyed, 0);
  });

  void it("ends a busy one in time for the queue to offer its taken wake again", () => {
    // The wake's lease lapses two minutes after its take (the queue's LEASE_MS); its boot ask gives up
    // ten minutes after that (GIVE_UP_MS). The end comes at most a check after SILENT_BUSY_MS.
    assert.ok(Life.SILENT_BUSY_MS + Life.CHECK_MS < 2 * 60_000 + 10 * 60_000);
  });

  void it("waits the long silence for a githostd with no work open, which may be saving on its way out", async () => {
    const w = new World();
    await working(w);
    await w.tick();
    // Its session asleep, nothing to take: githostd stops by itself, and saves for minutes.
    w.work = { open_jobs: 0, sessions: [{ state: "asleep" }] };
    w.seen = w.now;
    for (let i = 0; i < checks(Life.SILENT_BUSY_MS) + 2; i++) await w.tick();
    assert.equal(w.destroyed, 0);
  });

  void it("gives a githostd that hasn't reported yet its restore's time from the start", async () => {
    const w = new World();
    w.seen = null;
    await working(w);
    for (let i = 1; i < checks(Life.SILENT_MS); i++) await w.tick();
    assert.equal(w.destroyed, 0);
    w.seen = "now";
    for (let i = 0; i < 5; i++) await w.tick();
    assert.deepEqual([w.destroyed, w.signals], [0, []]);
  });

  void it("replaces one that never came up when it's asked for again after its queue gave up", async () => {
    const w = new World();
    w.seen = null;
    await working(w);
    // The queue asks again and again within one wait: the same one, which may be slow.
    for (let i = 1; i < checks(Life.NEVER_HEARD_MS); i++) {
      await w.tick();
      assert.equal((await w.life.boot(OF)).kind, "up");
    }
    assert.equal(w.destroyed, 0);
    // A check more than that: the first is when githost is known to be reached.
    for (let i = 0; i < 2; i++) await w.tick();
    assert.equal(w.destroyed, 0); // nobody has asked for it
    assert.equal((await w.life.boot(OF)).kind, "retry");
    assert.equal(w.destroyed, 1);
    assert.ok(w.calls.includes(ENDED));
    assert.deepEqual(await w.life.boot(OF), {
      kind: "up",
      failed: Life.NEVER_HEARD,
    });
    assert.equal(w.starts, 2);
  });

  void it("replaces one that never came up and was asked to stop since, as idle", async () => {
    const w = new World();
    w.seen = null;
    await working(w);
    for (let i = 0; i <= checks(Life.NEVER_HEARD_MS); i++) await w.tick();
    // Its queue gave up, so it has no work.
    w.work = { open_jobs: 0, sessions: [] };
    for (let i = 0; i < Life.IDLE_CHECKS; i++) await w.tick();
    assert.equal(w.signals.length, 1);
    assert.equal((await w.life.boot(OF)).kind, "retry");
    assert.equal((await w.life.boot(OF)).kind, "up");
    assert.deepEqual([w.destroyed, w.starts], [1, 2]);
  });

  void it("keeps one asked for again that came up late, or that githost can't speak for", async () => {
    const w = new World();
    w.seen = null;
    await working(w);
    for (let i = 0; i <= checks(Life.NEVER_HEARD_MS); i++) await w.tick();
    w.away.add("/api/runner");
    assert.equal((await w.life.boot(OF)).kind, "up");
    w.away.clear();
    w.seen = "now";
    assert.equal((await w.life.boot(OF)).kind, "up");
    // Heard once since its start, and quiet now: that's the silence check's to judge.
    w.seen = w.now;
    w.now += Life.CHECK_MS;
    assert.equal((await w.life.boot(OF)).kind, "up");
    assert.deepEqual([w.destroyed, w.starts], [0, 1]);
  });

  void it("lets one go on whose agent's budget was added to in time", async () => {
    const w = new World();
    await working(w);
    w.ends = { spent_at: w.now };
    for (let i = 1; i < checks(Life.SPENT_MS); i++) await w.tick();
    w.ends = {};
    for (let i = 0; i < 5; i++) await w.tick();
    assert.deepEqual(w.signals, []);
  });

  void it("ends a revoked agent's at the next check, whether or not it answers", async () => {
    const w = new World();
    await working(w);
    w.ends = { revoked_at: w.now };
    await w.tick();
    assert.deepEqual([w.signals, w.destroyed], [[15], 0]);
    for (let i = 0; i < Life.REVOKED_STOP_CHECKS; i++) await w.tick();
    assert.equal(w.destroyed, 1);
  });

  void it("gives one started since its agent was revoked, and retired too, a retired one's time", async () => {
    const w = new World();
    // It's there to make downloads of what the agent left (githost#846).
    w.ends = { revoked_at: w.now - 2, retired_at: w.now - 1 };
    await working(w);
    for (let i = 1; i < checks(MACHINE_FINISH_MS); i++) await w.tick();
    assert.deepEqual(w.signals, []);
    await w.tick();
    assert.deepEqual([w.signals, w.destroyed], [[15], 0]);
    for (let i = 0; i < Life.REVOKED_STOP_CHECKS; i++) await w.tick();
    assert.equal(w.destroyed, 0);

    // One that was up as its agent was revoked has nothing to finish, retired or not.
    const up = new World();
    await working(up);
    await up.tick();
    up.ends = { revoked_at: up.now, retired_at: up.now - 1 };
    await up.tick();
    assert.deepEqual(up.signals, [15]);
  });

  void it("ends one whose owner's account is closed, once githost has refused it three times in a row", async () => {
    const w = new World();
    await working(w);
    // A deploy's moment of refusals stops nothing, however often it comes.
    for (let n = 0; n < 3; n++) {
      w.closed = true;
      for (let i = 1; i < Life.REFUSED_CALLS; i++) await w.tick();
      w.closed = false;
      await w.tick();
    }
    assert.deepEqual(w.signals, []);
    w.closed = true;
    for (let i = 0; i < Life.REFUSED_CALLS; i++) await w.tick();
    assert.deepEqual(w.signals, [15]);
    for (let i = 0; i < Life.REVOKED_STOP_CHECKS; i++) await w.tick();
    assert.equal(w.destroyed, 1);
    for (let i = 0; i < Life.REFUSED_CALLS; i++) await w.tick();
    assert.equal(w.record?.up, false);
    assert.equal(w.alarm, null);
  });

  void it("tells an end again that a deploy's moment of refusals hid, so its session is woken", async () => {
    const w = new World();
    await working(w);
    w.closed = true;
    w.exit(new Error("exited with code 137"));
    await settle();
    assert.equal(w.record?.up, true);
    w.closed = false;
    await w.tick();
    assert.match(JSON.stringify(w.reports.at(-1)), /"cut":/);
    assert.equal(w.record.up, false);
  });

  void it("gives a retired or stopped agent's time to finish, counted from its start if that's later", async () => {
    for (const name of ["retired_at", "stopped_at"]) {
      const w = new World();
      w.ends = { [name]: 1, spent_at: 1 };
      await working(w);
      for (let i = 1; i < checks(MACHINE_FINISH_MS); i++) await w.tick();
      assert.deepEqual(w.signals, [], name);
      await w.tick();
      assert.deepEqual(w.signals, [15], name);
    }
  });

  void it("doesn't have one woken that ended when its agent shouldn't be running", async () => {
    for (const name of [
      "spent_at",
      "limited_at",
      "revoked_at",
      "retired_at",
      "stopped_at",
    ]) {
      const w = new World();
      await working(w);
      w.ends = { [name]: w.now };
      w.exit(new Error("exited with code 137"));
      await settle();
      assert.deepEqual(w.reports, [{}], name);
      assert.equal(w.record?.up, false);
    }
  });

  void it("starts a person's codespace asking nothing about Claude, and holds it to the month's time", async () => {
    const w = new World();
    // What an agent would be refused for says nothing about a codespace.
    w.spend = { may: false, why: "no-key", message: "Give githost a key" };
    w.keyRefused = true;
    assert.deepEqual(await w.life.boot(OWN), { kind: "up", failed: null });
    assert.deepEqual(w.started, [{ of: OWN }]);
    assert.deepEqual(w.calls, ["GET /api/runner"]);
    const out = new World();
    out.ends = { limited_at: out.now };
    assert.equal((await out.life.boot(OWN)).kind, "refused");
    const away = new World();
    away.away.add("/api/runner");
    assert.equal((await away.life.boot(OWN)).kind, "retry");
    assert.equal(out.starts + away.starts, 0);
  });

  void it("puts a codespace to sleep after its person's idle time, and not while an agent works", async () => {
    const w = new World();
    w.idleMs = 8 * Life.CHECK_MS;
    w.work = { open_jobs: 0, sessions: [{ state: "running" }] };
    await w.life.boot(OWN);
    for (let i = 0; i < 10; i++) await w.tick();
    assert.deepEqual(w.signals, []);
    w.work = { open_jobs: 0, sessions: [{ state: "asleep" }] };
    for (let i = 1; i < 8; i++) await w.tick();
    assert.deepEqual(w.signals, []);
    await w.tick();
    assert.deepEqual(w.signals, [15]);
  });

  void it("keeps a codespace up for what may be somebody, for hours after somebody clearly was", async () => {
    const w = await ownUp();
    w.idleMs = 30 * 60_000;
    // A page left open, which goes on asking for something.
    const act = w.now + 60 * 60_000;
    const run = async (until: number): Promise<void> => {
      while (w.now < until && w.signals.length === 0) {
        w.used = { actAt: Math.min(act, w.now), signAt: w.now };
        await w.tick();
      }
    };
    await run(act + UNUSED_MS - 2 * Life.CHECK_MS);
    assert.deepEqual(w.signals, []);
    await run(act + 2 * UNUSED_MS);
    assert.deepEqual(w.signals, [15]);
    assert.ok(w.now - act <= UNUSED_MS + Life.CHECK_MS);
  });

  void it("goes by what it last heard when githostd can't say, across a new object", async () => {
    const w = await ownUp();
    w.idleMs = 10 * Life.CHECK_MS;
    for (let i = 0; i < 5; i++) await w.tick();
    w.used = { actAt: w.now, signAt: w.now };
    await w.tick();
    w.used = undefined;
    w.restart();
    for (let i = 0; i < 8; i++) await w.tick();
    assert.deepEqual(w.signals, []);
    await w.tick();
    assert.deepEqual(w.signals, [15]);
  });

  void it("stops a codespace when its person says so, whatever runs in it", async () => {
    const w = new World();
    w.work = { open_jobs: 1, sessions: [{ state: "running" }] };
    await w.life.boot(OWN);
    const asked = w.calls.length;
    assert.equal(await w.life.askStop("stopped"), "stopping");
    assert.equal(await w.life.askStop("stopped"), "stopping");
    await settle();
    assert.deepEqual(w.slept, ["rest", "save", "stop"]);
    assert.equal(w.calls.length, asked);
    w.exit();
    await settle();
    // Asked for, so its agents sleep where they were: nothing is said to be cut, and so nothing is woken.
    assert.equal(w.calls.at(-1), ENDED);
    assert.deepEqual(w.reports.at(-1), {});
    assert.equal(await w.life.askStop("stopped"), "down");
  });

  /** A codespace up, with nothing running in it, and its idle time too long to matter. */
  const ownUp = async (): Promise<World> => {
    const w = new World();
    w.idleMs = 1_000 * Life.CHECK_MS;
    w.work = { open_jobs: 0, sessions: [{ state: "asleep" }] };
    await w.life.boot(OWN);
    return w;
  };

  void it("never stops a codespace whose disk wasn't saved, and tries again", async () => {
    const w = await ownUp();
    w.unsaved = "Cloudflare is away";
    await w.life.askStop("stopped");
    await settle();
    await w.tick();
    assert.deepEqual(w.slept, ["rest", "save", "rise", "rest", "save", "rise"]);
    assert.equal(w.running, true);
    w.unsaved = null;
    // An object that restarted goes on with it.
    w.restart();
    await w.tick();
    assert.deepEqual(w.slept.slice(6), ["rest", "save", "stop"]);
  });

  void it("waits for what's under way in a codespace before it sleeps, and not for ever", async () => {
    const w = await ownUp();
    w.rests = "busy";
    await w.life.askStop("stopped");
    await settle();
    for (let i = 2; i < Life.STOP_CHECKS; i++) await w.tick();
    assert.deepEqual(
      w.slept,
      Array.from({ length: Life.STOP_CHECKS - 1 }, () => "rest"),
    );
    await w.tick();
    assert.deepEqual(w.slept.slice(-3), ["rest", "save", "stop"]);
    // githostd isn't there to ask: the disk is saved as it is.
    const gone = await ownUp();
    gone.rests = "unanswered";
    await gone.life.askStop("stopped");
    await settle();
    assert.deepEqual(gone.slept, ["rest", "save", "stop"]);
  });

  void it("keeps an idle codespace up when it's wanted again while its disk is saved", async () => {
    const w = await ownUp();
    w.idleMs = Life.CHECK_MS;
    const held = Promise.withResolvers<void>();
    w.saving = held.promise;
    const check = w.tick();
    await settle();
    assert.deepEqual(w.slept, ["rest", "save"]);
    assert.equal((await w.life.boot(OWN)).kind, "up");
    held.resolve();
    await check;
    assert.deepEqual(w.slept, ["rest", "save", "rise"]);
    // Or its person came back to it, without asking githost for anything.
    const back = await ownUp();
    back.idleMs = Life.CHECK_MS;
    const saved = Promise.withResolvers<void>();
    back.saving = saved.promise;
    const checked = back.tick();
    await settle();
    back.now += 5_000;
    back.used = { actAt: back.now, signAt: back.now };
    saved.resolve();
    await checked;
    assert.deepEqual(back.slept, ["rest", "save", "rise"]);
    // Its person's own stop stands, whatever else asks meanwhile.
    const told = await ownUp();
    const until = Promise.withResolvers<void>();
    told.saving = until.promise;
    await told.life.askStop("stopped");
    await settle();
    await told.life.boot(OWN);
    until.resolve();
    await settle();
    assert.deepEqual(told.slept, ["rest", "save", "stop"]);
  });

  void it("saves a codespace's disk before it ends one githost takes as revoked", async () => {
    const w = await ownUp();
    // Refusals in a row, as a deploy of auth can cause for a while.
    w.closed = true;
    for (let i = 0; i < Life.REFUSED_CALLS + Life.REVOKED_STOP_CHECKS; i++)
      await w.tick();
    assert.deepEqual(w.slept, ["rest", "save", "stop", "save", "end"]);
    // Not ended while its disk can't be saved.
    const unsaved = await ownUp();
    unsaved.closed = true;
    unsaved.unsaved = "Cloudflare is away";
    for (let i = 0; i < Life.REFUSED_CALLS + 5; i++) await unsaved.tick();
    assert.equal(unsaved.destroyed, 0);
  });

  void it("goes by its person's last press, until a codespace has been told to stop", async () => {
    // While its disk is saved.
    const w = await ownUp();
    const held = Promise.withResolvers<void>();
    w.saving = held.promise;
    await w.life.askStop("stopped");
    await settle();
    // A check meanwhile waits for it.
    const check = w.tick();
    await settle();
    const stays = { kind: "up", failed: null, stays: true };
    assert.deepEqual(await w.life.boot(OWN, true), stays);
    held.resolve();
    await check;
    await w.tick();
    assert.deepEqual(w.slept, ["rest", "save", "rise"]);
    // While it waits for what's under way there to end.
    const busy = await ownUp();
    busy.rests = "busy";
    await busy.life.askStop("stopped");
    await settle();
    assert.deepEqual(await busy.life.boot(OWN, true), stays);
    await busy.tick();
    // Pressed again, there's no stop to call off.
    assert.deepEqual(await busy.life.boot(OWN, true), {
      kind: "up",
      failed: null,
    });
    assert.deepEqual(busy.slept, ["rest", "rise"]);
    // Told already: it ends, and the next ask starts it.
    const late = await ownUp();
    await late.life.askStop("stopped");
    await settle();
    assert.ok(!("stays" in (await late.life.boot(OWN, true))));
    assert.deepEqual(late.slept, ["rest", "save", "stop"]);
    late.exit();
    await settle();
    await late.life.boot(OWN, true);
    assert.equal(late.starts, 2);
  });

  void it("saves a codespace's disk now and then while it's used, and not while nobody does", async () => {
    const w = await ownUp();
    w.work = { open_jobs: 0, sessions: [{ state: "running" }] };
    const every = Life.SAVE_EVERY_MS / Life.CHECK_MS;
    for (let i = 1; i < every; i++) await w.tick();
    assert.deepEqual(w.slept, []);
    await w.tick();
    assert.deepEqual(w.slept, ["save"]);
    w.work = { open_jobs: 0, sessions: [{ state: "asleep" }] };
    for (let i = 0; i < every - 1; i++) await w.tick();
    assert.deepEqual(w.slept, ["save"]);
    // An agent's container has its home saved by githostd, and never a disk.
    const agents = new World();
    agents.work = { open_jobs: 0, sessions: [{ state: "running" }] };
    await agents.life.boot(OF);
    for (let i = 0; i <= every; i++) await agents.tick();
    assert.deepEqual(agents.slept, []);
  });

  void it("says when a codespace's disk can't be saved, once as each changes, and when it is again", async () => {
    const w = await ownUp();
    w.work = { open_jobs: 0, sessions: [{ state: "running" }] };
    const every = Life.SAVE_EVERY_MS / Life.CHECK_MS;
    for (let i = 1; i < every; i++) await w.tick();
    const savedAt = w.now;
    w.savedAt = savedAt - Life.SAVE_EVERY_MS;
    w.unsaved = "Cloudflare is away";
    await w.tick();
    const since = w.now;
    await settle();
    // One failure is nothing to say; the next check's is.
    assert.deepEqual(w.saidUnsaved, []);
    w.away.add("/api/runner/unsaved");
    await w.tick();
    await settle();
    assert.deepEqual(w.saidUnsaved, []);
    // githost didn't take it, so it's said again, and then no more.
    w.away.clear();
    await w.tick();
    await w.tick();
    await settle();
    const said = { since, saved_at: w.savedAt, stopping: false };
    assert.deepEqual(w.saidUnsaved, [{ ...said, kept_up: false }]);
    // It can be lost on its way after that, so it's said again now and then, and its end once more.
    const again = Life.UNSAVED_AGAIN_MS / Life.CHECK_MS;
    for (let i = 0; i < again; i++) await w.tick();
    await settle();
    assert.deepEqual(w.saidUnsaved.slice(1), [{ ...said, kept_up: false }]);
    w.unsaved = null;
    for (let i = 0; i < 3 * again; i++) await w.tick();
    await settle();
    assert.deepEqual(w.saidUnsaved.slice(2), [null, null]);
  });

  void it("says at the first failure that a codespace asked to stop hasn't, and after an hour that it's kept up", async () => {
    const w = await ownUp();
    w.unsaved = "Cloudflare is away";
    await w.life.askStop("stopped");
    await settle();
    const stopping = { since: w.now, saved_at: null, stopping: true };
    assert.deepEqual(w.saidUnsaved, [{ ...stopping, kept_up: false }]);
    for (let i = 0; i < Life.KEPT_UP_MS / Life.CHECK_MS + 5; i++)
      await w.tick();
    await settle();
    assert.deepEqual(w.saidUnsaved.at(-1), { ...stopping, kept_up: true });
    const n = w.saidUnsaved.length;
    w.unsaved = null;
    await w.tick();
    await settle();
    assert.deepEqual(w.saidUnsaved.slice(n), [null]);
    assert.deepEqual(w.signals, [15]);
  });

  void it("says when a codespace stopped by itself and when its files are from, and not when it was asked to", async () => {
    const died = async (savedAgo: number | undefined): Promise<unknown> => {
      const w = await ownUp();
      w.savedAt = savedAgo === undefined ? undefined : w.now - savedAgo;
      w.exit(new Error("exit 137"));
      await settle();
      return w.reports.at(-1);
    };
    const saved = await died(105_000);
    assert.match(
      String(Reflect.get(Object(saved), "cut")),
      /exit 137\); its files are as they were 2 minutes before that$/,
    );
    assert.equal(
      typeof Reflect.get(
        Object(Reflect.get(Object(saved), "crash")),
        "saved_at",
      ),
      "number",
    );
    const never = await died(undefined);
    assert.deepEqual(Reflect.get(Object(never), "crash"), { saved_at: null });
    assert.doesNotMatch(String(Reflect.get(Object(never), "cut")), /files/);

    const asked = await ownUp();
    await asked.life.askStop("stopped");
    await settle();
    asked.exit();
    await settle();
    assert.equal(Reflect.get(Object(asked.reports.at(-1)), "crash"), undefined);
    // An agent's container has no disk of its own to come back with.
    const agents = new World();
    agents.work = { open_jobs: 0, sessions: [{ state: "running" }] };
    await agents.life.boot(OF);
    agents.exit(new Error("exit 137"));
    await settle();
    assert.equal(
      Reflect.get(Object(agents.reports.at(-1)), "crash"),
      undefined,
    );
  });

  void it("saves a codespace's disk before it ends one that's stuck, and keeps it when it can't", async () => {
    const w = await ownUp();
    await w.life.askStop("stopped");
    await settle();
    w.unsaved = "Cloudflare is away";
    for (let i = 0; i < Life.STOP_CHECKS; i++) await w.tick();
    assert.deepEqual(w.slept, ["rest", "save", "stop", "save"]);
    w.unsaved = null;
    await w.tick();
    assert.deepEqual(w.slept.slice(4), ["save", "end"]);
    // githostd went silent: nobody to ask, and its disk still comes first.
    const silent = await ownUp();
    silent.seen = null;
    // One check more than that: the first is when githost is known to be reached.
    for (let i = 0; i <= Life.SILENT_MS / Life.CHECK_MS; i++)
      await silent.tick();
    assert.deepEqual(silent.slept, ["save", "end"]);
  });

  void it("replaces a codespace that never came up though its disk can't be saved, unless its door answers", async () => {
    for (const been of [false, true]) {
      const w = await ownUp();
      w.seen = null;
      w.used = been ? { actAt: w.now, signAt: w.now } : undefined;
      w.unsaved = "Cloudflare is away";
      for (let i = 0; i <= checks(Life.NEVER_HEARD_MS); i++) await w.tick();
      w.slept.length = 0;
      assert.equal((await w.life.boot(OWN)).kind, "retry");
      assert.deepEqual(w.slept, been ? ["save"] : ["save", "end"]);
      // Its person hears of no crash: it never came up, and nothing is lost.
      await settle();
      assert.equal(w.reports.length, been ? 0 : 1);
      assert.equal(
        Reflect.get(Object(w.reports.at(-1) ?? {}), "crash"),
        undefined,
      );
    }
  });

  void it("doesn't wait for a save that hangs on a codespace that never came up", async () => {
    const w = await ownUp();
    w.seen = null;
    for (let i = 0; i <= checks(Life.NEVER_HEARD_MS); i++) await w.tick();
    w.saving = new Promise(() => undefined);
    w.waited = Promise.resolve();
    w.slept.length = 0;
    assert.equal((await w.life.boot(OWN)).kind, "retry");
    // The next start would wait for it otherwise.
    assert.deepEqual(w.slept, ["save", "let go", "end"]);
    assert.deepEqual(w.waits, [Life.NEVER_HEARD_SAVE_MS]);
    assert.deepEqual([w.destroyed, w.starts], [1, 1]);
    assert.equal((await w.life.boot(OWN)).kind, "up");
    assert.equal(w.starts, 2);
  });

  void it("says when a deleted codespace's run ended, whose own word githost no longer takes, and says the same again", async () => {
    const w = await ownUp();
    const from = w.now;
    w.closed = true;
    w.now += 90_000;
    const ran = { start: from, from, to: w.now };
    assert.deepEqual(await w.life.end(), ran);
    await settle();
    assert.equal(w.running, false);
    assert.deepEqual(w.reports, []);
    w.now += 60_000;
    assert.deepEqual(await w.restart().end(), ran);
  });

  void it("says it still when its checks were refused until it was given up on", async () => {
    const w = await ownUp();
    const from = w.now;
    w.closed = true;
    for (let i = 0; i < 10 && w.record?.up === true; i++) await w.tick();
    assert.equal(w.record?.up, false);
    const to = w.record.endedAt;
    assert.ok(to !== undefined && to > from);
    w.now += 60_000;
    assert.deepEqual(await w.life.end(), { start: from, from, to });
  });

  void it("starts again once githost has refused its end for good, and waits while githost is only busy", async () => {
    const w = await ownUp();
    w.endAnswer = 400;
    w.exit();
    await settle();
    // However often its person presses Start: a deploy's old and new code can refuse each other for minutes.
    for (let i = 0; i < 5; i++)
      assert.equal((await w.life.boot(OWN)).kind, "retry");
    w.now += 10 * 60_000;
    assert.equal((await w.life.boot(OWN)).kind, "up");
    assert.equal(w.starts, 2);
    const busy = await ownUp();
    busy.endAnswer = 429;
    busy.exit();
    await settle();
    for (let i = 0; i < 5; i++) {
      busy.now += 10 * 60_000;
      assert.equal((await busy.life.boot(OWN)).kind, "retry");
    }
    busy.endAnswer = null;
    assert.equal((await busy.life.boot(OWN)).kind, "up");
  });

  void it("says it still when it was found gone, and its end given up on", async () => {
    const w = await ownUp();
    const from = w.now;
    // The object restarted with its container already gone: nobody saw it end.
    w.running = false;
    w.endAnswer = 400;
    w.restart();
    w.now += 60_000;
    await w.life.boot(OWN);
    assert.equal(w.record?.up, true);
    w.now += 10 * 60_000;
    w.refusal = "no room";
    const to = w.now;
    await w.life.check();
    assert.equal(w.record.up, false);
    assert.deepEqual(await w.life.end(), {
      start: from,
      from,
      to: w.record.endedAt ?? to,
    });
  });

  void it("says no run when it's only its starts that githost refused", async () => {
    const never = new World();
    never.closed = true;
    for (let i = 0; i < 4; i++) await never.life.boot(OWN);
    assert.equal(await never.life.end(), undefined);
    const before = await ownUp();
    before.exit();
    await settle();
    before.closed = true;
    for (let i = 0; i < 4; i++) await before.life.boot(OWN);
    assert.equal(await before.life.end(), undefined);
  });

  void it("says nothing of a run githost has heard the end of", async () => {
    const w = await ownUp();
    w.exit();
    await settle();
    assert.equal(w.reports.length, 1);
    assert.equal(await w.life.end(), undefined);
    assert.equal(await new World().life.end(), undefined);
  });
});
