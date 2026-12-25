// A stand-in for githost's side of the plugin's wire, until notify's long-poll
// lands on main: an MCP server (streamable HTTP, JSON answers) with
// take_delivery and ack_delivery, holding settled slots the way the Inbox will
// (agreed with notify-core, 2026-12-13):
//
// - a slot is ready when it has settled with a token (`now`) it wasn't acked
//   at, and no live lease holds it;
// - take_delivery folds every ready slot, 20 lines at most (`more` counts the
//   rest), into one delivery, leases them for LEASE, and answers at once, or
//   holds the call until a slot settles or `wait` runs out;
// - the delivery's id is a hash of its sorted (thread, now) pairs, so a
//   re-offer of the same content carries the same id;
// - ack_delivery marks delivered each slot still at the token it was taken at.
//
// The tests drive it in-process; `node plugins/githost/test/stub.ts --port N`
// serves it for a real Claude Code session, with POST /stub/settle taking a
// line ({thread, reason, subject, change, range?}, its `now` in `now`). `--session <id>`: the live
// session it answers with; none without. `--signed-in`: it refuses who comes without a token, as githost does.
// `--computer`: the session is on a person's own computer. GET /stub/questions answers what was asked, and
// POST /stub/answer is a person's word on one: {question, answer, words?, replies?}.

import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Host } from "../hooks/register.ts";

export interface StubLine {
  thread: string;
  reason: string;
  subject: Record<string, unknown>;
  change: string;
  range?: { seen: string; now: string; paths: string[] };
  reach?: "now" | "send";
  /** githost#96: how soon the agent hears it, and what was said. */
  tier?: "ready_for_you" | "in_it" | "machinery";
  said?: Record<string, unknown>[];
}

/** What a person says to one of an agent's own questions (githost#948). */
export interface StubReply {
  picked: number[];
  words: string | null;
}

export interface StubQuestion {
  id: string;
  args: Record<string, unknown>;
  /** The window that asked, by its generation; undefined for a runner's session. */
  live: unknown;
  answer?: {
    answer: "yes" | "no" | "reply";
    digest: string;
    words?: string;
    replies?: readonly StubReply[];
  };
  taken: number;
  over?: string;
  /** githost has it no more, as once its session ended while the computer slept. */
  lost?: boolean;
}

interface Slot {
  line: StubLine;
  now: string;
  delivered: string | undefined;
  leaseUntil: number;
}

export interface Stub {
  url: string;
  /** A slot settles with a net change (as the Inbox's alarm would fire it). */
  settle(line: StubLine, now: string): void;
  /** What the `session` tool answers: the agent's live session (as githost shapes it), or null. */
  setSession(session: Record<string, unknown> | null): void;
  /** Answer as a person's own session: `session` says it isn't an agent's (githost#287). */
  setPerson(person: boolean): void;
  /** The budget report_usage answers with, as githost shapes it; null: none. */
  setBudget(budget: Record<string, unknown> | null): void;
  /** What `turn_end` answers: the agent's goal and what's pending. At first, no goal and nothing. */
  setTurnEnd(answer: Record<string, unknown>): void;
  /** Every turn_end, turn_rest and goal_done, in order, with its arguments. */
  readonly ends: { tool: string; args: Record<string, unknown> }[];
  /** Every report_usage, in order. */
  readonly usage: { session: string; turns: unknown[] }[];
  /** Every ack_delivery, in order. */
  readonly acks: string[];
  /** What `recheck_deliveries` says the session acknowledged (githost#742): none until set. */
  setAcknowledged(lines: readonly { line: string; at: string }[]): void;
  /** Every `recheck_deliveries` that named lines, in order. */
  readonly lost: string[][];
  /** Every `send`'s arguments, in order. */
  readonly sent: Record<string, unknown>[];
  /** Every delivery handed out, in order, with the window generation it went to. */
  readonly taken: { id: string; threads: string[]; live: number | undefined }[];
  /** Every begin_session (githost#315), in order: its conversation, and the run and generation it got. */
  readonly begun: {
    native: string;
    session: string;
    live: number;
    again: boolean;
  }[];
  /** Every take answered `moved`, with the generation it named. */
  readonly moved: number[];
  /** Every commit_files' arguments, in order. */
  readonly commits: Record<string, unknown>[];
  /** Every question opened (githost#841), as `carry_question` gave it, with how it ended. */
  readonly questions: StubQuestion[];
  /** Every `carry_question` but `here`, kept or refused: what left the computer. */
  readonly carried: Record<string, unknown>[];
  /** The person's answer, as githost keeps it: the waiting take hears of it. `digest`: other words than were asked. */
  answer(
    question: string,
    allow: boolean,
    words?: string,
    digest?: string,
  ): void;
  /** The person's reply to a question of the agent's own; undefined replies as a githost that has gone back a release. */
  reply(question: string, replies: readonly StubReply[] | undefined): void;
  close(): Promise<void>;
}

const MAX_LINES = 20;

/** Claude Code's tools as the plugin calls them, with no timer set. */
export const noTimers = {
  call: () => Promise.resolve({ result: { jobs: [] } }),
};

/** Whether two steps do the same, as githost compares them (asked-tool.ts, sameStep): a command's description aside. */
function sameAsked(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
): boolean {
  const [x, y] = [a, b].map(({ tool, folder, input }) => {
    const given = JSON.parse(String(input)) as Record<string, unknown>;
    delete given["description"];
    return JSON.stringify([
      tool,
      folder,
      Object.entries(given).toSorted(([m], [n]) => (m < n ? -1 : 1)),
    ]);
  });
  return x === y;
}

export async function startStub(
  opts: {
    port?: number;
    leaseMs?: number;
    shared?: boolean;
    runner?: boolean;
    computer?: boolean;
    /** As a githost from before githost#918: every question is one that something waits on. */
    older?: boolean;
    /** The first so many questions are refused: githost hasn't heard yet that the session is at work (githost#948). */
    early?: number;
    /** A yes waits for this command, given while the computer slept (githost#1004). */
    waits?: string;
    /** That yes is for another folder than the session's: asked for as this, it's pointed to `waits`. */
    pointsFrom?: string;
    pointsTo?: string;
    /** What's allowed is one command of that line. */
    pointsPart?: boolean;
    pointsSlow?: number;
    /** Refuse whoever comes without a token, as githost does. */
    signedIn?: boolean;
  } = {},
): Promise<Stub> {
  const leaseMs = opts.leaseMs ?? 120_000;
  let early = opts.early ?? 0;
  let keptYes = opts.waits;
  const commandOf = (step: Record<string, unknown>): unknown =>
    (JSON.parse(String(step.input)) as Record<string, unknown>)["command"];
  const slots = new Map<string, Slot>();
  const acks: string[] = [];
  let acknowledged: readonly { line: string; at: string }[] = [];
  const lost: string[][] = [];
  const sent: Record<string, unknown>[] = [];
  const usage: { session: string; turns: unknown[] }[] = [];
  let live: Record<string, unknown> | null = null;
  // Every session it has answered with: a report for any other is refused as githost refuses one it
  // doesn't have, so a turn another githost's session left in the machine's store is never taken
  // as counted here (#541).
  const known = new Set<string>();
  let person = false;
  let budget: Record<string, unknown> | null = null;
  let turnEnd: Record<string, unknown> = { goal: null, waiting: [] };
  const ends: { tool: string; args: Record<string, unknown> }[] = [];
  const taken: { id: string; threads: string[]; live: number | undefined }[] =
    [];
  // githost#315, as the Account and the Inbox keep it: each conversation's run, the generation it
  // last became live at, and the newest generation (the window the agent is live in).
  const runs = new Map<string, { session: string; live: number }>();
  const begun: {
    native: string;
    session: string;
    live: number;
    again: boolean;
  }[] = [];
  const moved: number[] = [];
  const commits: Record<string, unknown>[] = [];
  const questions: StubQuestion[] = [];
  const carried: Record<string, unknown>[] = [];
  let runnersToken = false;
  let answered = false;
  let newest = 0;
  /** A conversation's run begins, or is taken back, and becomes the live one (beginOnMachine). */
  function begin(native: string): Record<string, unknown> {
    const had = runs.get(native);
    const again = had !== undefined;
    const run =
      had !== undefined && had.live === newest
        ? had
        : {
            session:
              had?.session ??
              createHash("sha256").update(native).digest("hex").slice(0, 20),
            live: ++newest,
          };
    runs.set(native, run);
    begun.push({ native, session: run.session, live: run.live, again });
    live = {
      id: run.session,
      started_at: new Date().toISOString(),
      started_by: "owner",
      message: "",
    };
    // A take waiting in another window hears it has moved.
    const w = waiters;
    waiters = [];
    for (const wake of w) wake();
    return {
      session: run.session,
      // `shared`: its person has said that conversations here go to githost.
      ...(opts.shared === true
        ? { transcripts: "githost", yes: "yes-1", earlier: false }
        : { transcripts: "machine" }),
      again,
      live: run.live,
      login: "acme/walker",
      agent_id: 7,
      origin: "http://githost.stub",
    };
  }
  /** Whether a take naming `gen` comes from a window the agent left (the Inbox's windowOf). */
  const leftBehind = (gen: number | undefined): boolean =>
    gen !== undefined && gen < newest;
  /** Each delivery's (thread, now) pairs, for its ack. */
  const deliveries = new Map<string, [string, string][]>();
  let waiters: (() => void)[] = [];

  const ready = (t: number): Slot[] =>
    [...slots.values()].filter(
      (s) => s.now !== s.delivered && s.leaseUntil <= t,
    );

  function take(gen?: number): { delivery: Record<string, unknown> | null } {
    const t = Date.now();
    const all = ready(t);
    if (all.length === 0) return { delivery: null };
    const lines = all.slice(0, MAX_LINES);
    const pairs = lines
      .map((s): [string, string] => [s.line.thread, s.now])
      .sort((a, b) => (a[0] < b[0] ? -1 : 1));
    // Like githost's: the id names its lines, 12 hex digits each, sorted.
    const id = pairs
      .map(([thread, now]) =>
        createHash("sha256")
          .update(`${thread}\t${now}`)
          .digest("hex")
          .slice(0, 12),
      )
      .sort()
      .join("");
    for (const s of lines) {
      s.leaseUntil = t + leaseMs;
    }
    deliveries.set(id, pairs);
    taken.push({ id, threads: lines.map((s) => s.line.thread), live: gen });
    return {
      delivery: {
        id,
        lines: lines.map((s) => s.line),
        more: all.length - lines.length,
      },
    };
  }

  async function takeWaiting(
    wait: number,
    gen?: number,
  ): Promise<{
    delivery: Record<string, unknown> | null;
    moved?: true;
    answered?: true;
  }> {
    const deadline = Date.now() + Math.min(Math.max(wait, 0), 50) * 1000;
    for (;;) {
      if (leftBehind(gen)) {
        moved.push(gen ?? 0);
        return { delivery: null, moved: true };
      }
      if (answered) {
        answered = false;
        return { ...take(gen), answered: true };
      }
      const r = take(gen);
      const left = deadline - Date.now();
      if (r.delivery !== null || left <= 0) return r;
      // Wake on a settle, or when the earliest lease runs out.
      const leases = [...slots.values()]
        .filter((s) => s.now !== s.delivered && s.leaseUntil > Date.now())
        .map((s) => s.leaseUntil - Date.now());
      const until = Math.min(left, ...leases);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, until);
        waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  /** What a take would hand over now, not leased (waiting_delivery). */
  function waiting(): { delivery: Record<string, unknown> | null } {
    const all = ready(Date.now());
    if (all.length === 0) return { delivery: null };
    const lines = all.slice(0, MAX_LINES);
    return {
      delivery: {
        id: "0".repeat(16),
        lines: lines.map((s) => s.line),
        more: all.length - lines.length,
      },
    };
  }

  function ack(id: string): { acked: true } {
    acks.push(id);
    for (const [thread, now] of deliveries.get(id) ?? []) {
      const s = slots.get(thread);
      if (s !== undefined && s.now === now) {
        s.delivered = now;
        s.leaseUntil = 0;
      }
    }
    return { acked: true };
  }

  const tools = [
    {
      name: "take_delivery",
      description:
        "For githost's plugin: what has settled for you, as one delivery, leased until acknowledged.",
      inputSchema: {
        type: "object",
        properties: {
          wait: { type: "integer", minimum: 0, maximum: 50 },
          live: { type: "integer", minimum: 1 },
        },
      },
    },
    {
      name: "begin_session",
      description:
        "For githost's plugin, on a person's own machine with no runner: your run for this Claude Code session.",
      inputSchema: {
        type: "object",
        properties: {
          native_id: { type: "string" },
          machine_id: { type: "string" },
          machine_name: { type: "string" },
        },
        required: ["native_id", "machine_id", "machine_name"],
      },
    },
    ...["carry_question"].map((name) => ({
      name,
      description:
        "For githost's plugin: a question Claude Code has open for its person.",
      inputSchema: { type: "object", properties: {} },
    })),
    {
      name: "commit_files",
      description: "One commit of files on a branch.",
      inputSchema: {
        type: "object",
        properties: {
          repo: { type: "string" },
          branch: { type: "string" },
          from: { type: "string" },
          message: { type: "string" },
          edits: { type: "array" },
          session: { type: "string" },
        },
        required: ["repo", "message", "edits"],
      },
    },
    {
      name: "send",
      description:
        "A message to an agent or a person, delivered into their session.",
      inputSchema: {
        type: "object",
        properties: { to: { type: "string" }, text: { type: "string" } },
        required: ["to", "text"],
      },
    },
    {
      name: "waiting_delivery",
      description:
        "For githost's plugin: what a take would hand over, not leased.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "session",
      description:
        "For githost's plugin: your live session, if a runner started you.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "report_usage",
      description: "For githost's plugin: what the session's harness used.",
      inputSchema: {
        type: "object",
        properties: { session: { type: "string" }, turns: { type: "array" } },
      },
    },
    {
      name: "turn_end",
      description:
        "For githost's plugin, at a turn's end: the agent's goal, and what it's waiting on.",
      inputSchema: {
        type: "object",
        properties: { nudged: { type: "object" } },
      },
    },
    {
      name: "turn_rest",
      description: "For githost's plugin: the agent rests, its goal not met.",
      inputSchema: {
        type: "object",
        properties: {
          version: { type: "integer" },
          as: { type: "string", enum: ["waiting", "idle", "stalled"] },
        },
        required: ["version", "as"],
      },
    },
    {
      name: "goal_done",
      description:
        "Say your own goal is done, with what shows it. Whoever set it hears so and answers: done, or not yet with the reason.",
      inputSchema: {
        type: "object",
        properties: {
          evidence: {
            type: "array",
            maxItems: 5,
            items: {
              type: "object",
              properties: {
                kind: { type: "string" },
                ref: { type: "string" },
              },
              required: ["kind", "ref"],
            },
          },
          version: { type: "integer" },
        },
        required: ["evidence"],
      },
    },
    {
      name: "recheck_deliveries",
      description:
        "For githost's plugin: what this session acknowledged last, and what of it its conversation lost.",
      inputSchema: {
        type: "object",
        properties: { lost: { type: "array", items: { type: "string" } } },
      },
    },
    {
      name: "ack_delivery",
      description: "For githost's plugin: the session took this delivery in.",
      inputSchema: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
      },
    },
  ];

  // As githost's tools answer: structured content, and the same JSON as text.
  const text = (v: Record<string, unknown>) => ({
    content: [{ type: "text", text: JSON.stringify(v) }],
    structuredContent: v,
    isError: false,
  });

  async function rpc(m: {
    id?: unknown;
    method: string;
    params?: {
      name?: string;
      arguments?: Record<string, unknown>;
      protocolVersion?: string;
    };
  }): Promise<unknown> {
    switch (m.method) {
      case "initialize":
        return {
          protocolVersion: m.params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "githost-stub", version: "0.1.0" },
        };
      case "tools/list":
        return { tools };
      case "tools/call": {
        const a = m.params?.arguments ?? {};
        if (m.params?.name === "take_delivery")
          return text(
            await takeWaiting(
              typeof a.wait === "number" ? a.wait : 0,
              typeof a.live === "number" ? a.live : undefined,
            ),
          );
        if (
          m.params?.name === "begin_session" &&
          typeof a.native_id === "string"
        )
          return text(begin(a.native_id));
        if (m.params?.name === "commit_files") {
          commits.push(a);
          return text({
            commit: "c".repeat(40),
            tree: "t".repeat(40),
            old: null,
            blobs: {},
          });
        }
        if (m.params?.name === "ack_delivery" && typeof a.id === "string")
          return text(ack(a.id));
        if (m.params?.name === "recheck_deliveries") {
          if (!Array.isArray(a.lost)) return text({ lines: acknowledged });
          lost.push(a.lost.map(String));
          return text({ again: a.lost.length });
        }
        if (m.params?.name === "session")
          return text(
            person
              ? { agent: false, session: null }
              : { agent: true, session: live },
          );
        if (m.params?.name === "waiting_delivery") return text(waiting());
        if (m.params?.name === "carry_question") {
          if (a.here === true) return text({ runner: runnersToken });
          carried.push(a);
          const o = a.open as Record<string, unknown> | undefined;
          if (o !== undefined) {
            // As githost has it: a window names its generation, and only a runner's own token does without.
            if (a.live === undefined && !runnersToken)
              return text({ moved: true });
            if (early-- > 0) {
              const no = {
                status: 409,
                error: "The session isn't at work",
                type: "not-running",
              };
              return {
                isError: true,
                structuredContent: no,
                content: [{ type: "text", text: JSON.stringify(no) }],
              };
            }
            // On a person's computer, only where Claude Code has said that no data rule applies, or with nothing of it.
            if (
              opts.computer === true &&
              a.no_data_rule !== true &&
              o.hidden !== "rule" &&
              o.hidden !== "unsaid"
            ) {
              const no = {
                status: 409,
                error: "What's said there stays there",
                type: "stays-there",
              };
              return {
                isError: true,
                structuredContent: no,
                content: [{ type: "text", text: JSON.stringify(no) }],
              };
            }
            const held = o.held !== false || opts.older === true;
            if (
              (o.uses === true || !held) &&
              keptYes !== undefined &&
              commandOf(o) === keptYes
            )
              return text({ moved: false, id: "y1", held, allowed: true });
            if (
              o.points === true &&
              keptYes !== undefined &&
              commandOf(o) === opts.pointsFrom
            ) {
              await new Promise((r) => setTimeout(r, opts.pointsSlow ?? 0));
              return text({
                moved: false,
                id: "y1",
                held,
                allowed: false,
                run: keptYes,
                folder: opts.pointsTo,
                settings: [],
                ...(opts.pointsPart === true ? { part: true } : {}),
              });
            }
            const had = questions.find((q) =>
              held
                ? q.args.step === o.step
                : q.over === undefined && sameAsked(q.args, o),
            );
            const q = had ?? {
              id: "q" + String(questions.length + 1),
              args: o,
              taken: 0,
              live: a.live,
            };
            if (had === undefined) questions.push(q);
            return text({
              moved: false,
              id: q.id,
              held,
              ...(held ? {} : { allowed: q.answer?.answer === "yes" }),
            });
          }
          if (a.use !== undefined) {
            const step = a.use as Record<string, unknown>;
            if (keptYes !== undefined && commandOf(step) === keptYes) {
              keptYes = undefined;
              questions.push({ id: "y1", args: step, taken: 1, live: a.live });
              return text({ yes: { id: "y1" } });
            }
            const q = questions.find(
              (x) =>
                x.over === undefined &&
                x.answer?.answer === "yes" &&
                x.taken === 0 &&
                sameAsked(x.args, step),
            );
            if (q !== undefined) q.taken++;
            return text({ yes: q === undefined ? null : { id: q.id } });
          }
          const q = questions.find(
            (x) => x.id === (a.take ?? a.over) && x.live === a.live,
          );
          if (q === undefined || q.lost === true) {
            const no = { status: 404, error: "Not Found", type: "not_found" };
            return {
              isError: true,
              structuredContent: no,
              content: [{ type: "text", text: JSON.stringify(no) }],
            };
          }
          if (a.take !== undefined) {
            if (q.answer !== undefined) q.taken++;
            return text({ answer: q.answer ?? null });
          }
          q.over ??= String(a.how);
          return text({ over: true });
        }
        if (m.params?.name === "send") {
          sent.push(a);
          return text({ sent: [{ to: a.to, id: "m-" + String(sent.length) }] });
        }
        if (m.params?.name === "turn_end") {
          ends.push({ tool: "turn_end", args: a });
          return text(turnEnd);
        }
        // The claim: recorded beside the turn's ends, and the goal waits on its answer from then on.
        if (m.params?.name === "goal_done") {
          ends.push({ tool: "goal_done", args: a });
          const goal = turnEnd.goal;
          if (goal !== null && typeof goal === "object")
            turnEnd = { ...turnEnd, goal: { ...goal, state: "says_done" } };
          return text({ goal: turnEnd.goal });
        }
        if (m.params?.name === "turn_rest") {
          ends.push({ tool: "turn_rest", args: a });
          return text({ recorded: true });
        }
        if (m.params?.name === "report_usage") {
          const turns = Array.isArray(a.turns) ? (a.turns as unknown[]) : [];
          if (!known.has(String(a.session))) {
            const no = {
              status: 404,
              error: "No such session",
              type: "no-session",
            };
            return {
              isError: true,
              structuredContent: no,
              content: [{ type: "text", text: JSON.stringify(no) }],
            };
          }
          usage.push({ session: String(a.session), turns });
          return text({ recorded: turns.length, repeats: 0, budget });
        }
        return {
          content: [{ type: "text", text: "unknown tool" }],
          isError: true,
        };
      }
      default:
        return {};
    }
  }

  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      void (async () => {
        const body = Buffer.concat(chunks).toString("utf8");
        if (req.method === "POST" && req.url === "/stub/settle") {
          const { now, ...line } = JSON.parse(body) as StubLine & {
            now: string;
          };
          settle(line, now);
          res.writeHead(204).end();
          return;
        }
        if (req.method === "GET" && req.url === "/stub/questions") {
          res
            .writeHead(200, { "content-type": "application/json" })
            .end(JSON.stringify(questions));
          return;
        }
        if (req.method === "POST" && req.url === "/stub/answer") {
          const { question, ...how } = JSON.parse(body) as {
            question: string;
          } & NonNullable<StubQuestion["answer"]>;
          if (!questions.some((q) => q.id === question)) {
            res.writeHead(404).end();
            return;
          }
          said(question, (q) => ({ ...how, digest: String(q.args.digest) }));
          res.writeHead(204).end();
          return;
        }
        if (req.method !== "POST" || req.url !== "/mcp") {
          res.writeHead(405).end();
          return;
        }
        // As githost does: no agent's token, no answer.
        if (
          opts.signedIn === true &&
          !/^Bearer (?!githost-runner-gave-no-token$)\S+$/.test(
            req.headers.authorization ?? "",
          )
        ) {
          res.writeHead(401).end();
          return;
        }
        const m = JSON.parse(body) as Parameters<typeof rpc>[0];
        if (m.id === undefined) {
          res.writeHead(202).end();
          return;
        }
        const result = await rpc(m);
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
      })();
    });
  });

  function settle(line: StubLine, now: string): void {
    const s = slots.get(line.thread);
    if (s === undefined)
      slots.set(line.thread, {
        line,
        now,
        delivered: undefined,
        leaseUntil: 0,
      });
    else {
      s.line = line;
      s.now = now;
    }
    const w = waiters;
    waiters = [];
    for (const wake of w) wake();
  }

  await new Promise<void>((resolve) =>
    server.listen(opts.port ?? 0, "127.0.0.1", resolve),
  );
  const port = (server.address() as AddressInfo).port;
  /** What a person said to it: the waiting take hears that there's an answer. */
  const said = (
    question: string,
    answer: (q: StubQuestion) => NonNullable<StubQuestion["answer"]>,
  ): void => {
    const q = questions.find((x) => x.id === question);
    if (q === undefined) throw new Error(`no question ${question}`);
    q.answer = answer(q);
    answered = true;
    const w = waiters;
    waiters = [];
    for (const wake of w) wake();
  };
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    settle,
    setPerson: (v) => {
      person = v;
    },
    setSession: (v) => {
      live = v;
      runnersToken = v !== null && opts.runner !== false;
      if (typeof v?.id === "string") known.add(v.id);
    },
    setBudget: (v) => {
      budget = v;
    },
    setTurnEnd: (v) => {
      turnEnd = v;
    },
    ends,
    acks,
    setAcknowledged(lines) {
      acknowledged = lines;
    },
    lost,
    sent,
    usage,
    taken,
    begun,
    moved,
    commits,
    questions,
    carried,
    answer(question, allow, words, digest) {
      said(question, (q) => ({
        answer: allow ? "yes" : "no",
        digest: digest ?? String(q.args.digest),
        ...(words === undefined ? {} : { words }),
      }));
    },
    reply(question, replies) {
      said(question, (q) => ({
        answer: "reply",
        digest: String(q.args.digest),
        ...(replies === undefined ? { words: "[]" } : { replies }),
      }));
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const wake of waiters) wake();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

if (import.meta.main) {
  const i = process.argv.indexOf("--port");
  const port = i > 0 ? Number(process.argv[i + 1]) : 0;
  const signedIn = process.argv.includes("--signed-in");
  const computer = process.argv.includes("--computer");
  const stub = await startStub({ port, signedIn, computer });
  // Without a live session the plugin sends nothing to the model: it can't know what may be spent.
  const s = process.argv.indexOf("--session");
  if (s > 0)
    stub.setSession({
      id: process.argv[s + 1],
      started_at: new Date().toISOString(),
      started_by: "owner",
      message: "",
    });
  console.log(`githost stub ready at ${stub.url}`);
}

/** What a `$` without a transcript has: no session id, so the plugin sends none (beginHere). */
export const NO_FILES = {
  read: async (): Promise<never> => {
    throw new Error("no such file");
  },
  list: async () => [],
  stat: async (): Promise<never> => {
    throw new Error("no such file");
  },
  exists: async (): Promise<boolean> => false,
};
export const NO_TRANSCRIPT = {
  id: async (): Promise<never> => {
    throw new Error("no session id here");
  },
  cwd: async () => "/w",
  info: async () => ({}),
  redact: async (text: string) => text,
  waitUntil: () => undefined,
};
export const NO_PROCESS = {
  run: async () => ({ exitCode: 1, stdout: "" }),
};

/** A `$` that does nothing and holds nothing, for a test to put what it reads over. */
export function bareHost(): Host {
  const none = async (): Promise<never> => {
    throw new Error("not in this test");
  };
  return {
    tool: noTimers,
    mcp: { call: none, connect: async () => ({ isConnected: false }) },
    prompt: { submit: async () => ({}) },
    session: { ...NO_TRANSCRIPT, messages: async () => [] },
    env: { get: async () => undefined },
    command: { register: async () => undefined },
    clock: { every: () => undefined, sleep: async () => undefined },
    ui: {
      log: () => undefined,
      invalidate: () => undefined,
      resolve: () => ({ Text: "Text" }),
    },
    store: {
      get: async () => undefined,
      set: async () => undefined,
      delete: async () => undefined,
      keys: async () => [],
    },
    fs: {
      ...NO_FILES,
      write: async () => undefined,
      rename: async () => undefined,
    },
    process: NO_PROCESS,
  };
}
