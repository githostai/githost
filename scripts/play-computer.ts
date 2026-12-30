// A made-up computer for a walk's played agents (./play-agent.ts), so nothing runs on it and nobody pays: it's added to
// the signed-in account, takes what it's told to start, and goes at the end.
import { randomBytes, randomUUID } from "node:crypto";
import type { LiveWalk } from "./live.ts";
import { sessionToken, turn, type Team } from "./play-agent.ts";

export interface PlayedComputer {
  readonly id: string;
  readonly team: Team;
  /** Starts an agent of the account's there, in its first turn, and answers its token. Null: with no word from them, on its goal alone. */
  readonly start: (name: string, message?: string | null) => Promise<string>;
  /** Whom it has been told to start since it ran `known`: an agent whose name was taken gets another. */
  readonly next: (known: ReadonlySet<string>) => Promise<string>;
  /** Its session is up again, as once its computer has woken it. */
  readonly wake: (name: string) => Promise<void>;
  /** Its session falls asleep, as one does with nothing to do. */
  readonly sleep: (name: string) => Promise<void>;
  /** What the computer has been told to do with it, in order: "start", "wake". */
  readonly told: (name: string) => readonly string[];
  /** Off the network, as with its lid closed; `connect` brings it back. */
  readonly drop: () => void;
  readonly connect: () => Promise<void>;
  /** Off the account: once its agents are retired, so it has heard that they are. */
  readonly remove: () => Promise<void>;
}

const field = (v: unknown, name: string): unknown =>
  typeof v === "object" && v !== null ? Reflect.get(v, name) : undefined;
const nap = (ms: number): Promise<void> =>
  new Promise((done) => setTimeout(done, ms));

export async function playComputer(
  { base, api, check }: Pick<LiveWalk, "base" | "api" | "check">,
  me: string,
  name: string,
  /** How many of them it runs at once. */
  capacity = 4,
  /** Whose computer it is: the signed-in person's own, or the organization's that `me` names. */
  of: "person" | "organization" = "person",
): Promise<PlayedComputer> {
  const must = async (path: string, body: unknown): Promise<unknown> => {
    const r = await api("POST", path, body);
    if (r.status >= 300) throw new Error(`POST ${path}: ${String(r.status)}`);
    return r.body;
  };
  const computer = async (
    path: string,
    body: unknown,
    token?: string,
    method = "POST",
  ): Promise<unknown> => {
    const r = await fetch(`${base}/api/runner${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      },
      ...(method === "DELETE" ? {} : { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    if (!r.ok) throw new Error(`${path}: ${String(r.status)}`);
    return text === "" ? undefined : JSON.parse(text);
  };
  const joins =
    of === "person" ? "/user/runners/joins" : `/orgs/${me}/runners/joins`;
  const code = await must(joins, {});
  const secret = randomBytes(32).toString("hex");
  const offer = await computer("/join", {
    code: field(code, "code"),
    secret,
    name,
    system: "macOS 26",
    capacity,
  });
  const joining = { join: field(offer, "join"), secret };
  await computer("/join/answer", { ...joining, yes: true });
  await must(`${joins}/${String(field(code, "id"))}/add`, {
    words: field(offer, "words"),
  });
  const got = await computer("/join/collect", joining);
  const credential = String(field(got, "token"));
  const sessions: Record<string, string> = {};
  const asleep = new Set<string>();
  const jobs: (readonly [agent: string, kind: string])[] = [];
  const team: Team = { base, runner: credential, sessions };
  const report = (): Promise<unknown> =>
    computer(
      "/report",
      {
        sessions: Object.entries(sessions).map(([agent, session]) => ({
          session,
          agent: `${me}/${agent}`,
          state: asleep.has(agent) ? "asleep" : "running",
        })),
        folders: [],
        disk_free: 182_400_000_000,
        budgets: true,
        claude_signed_in: true,
      },
      credential,
    );
  const taken = new Set<string>();
  const take = async (job: unknown): Promise<void> => {
    const id = String(field(job, "id"));
    if (taken.has(id)) return;
    taken.add(id);
    const agent = String(field(field(job, "agent"), "login")).replace(
      /^.*\//,
      "",
    );
    const kind = String(field(job, "kind"));
    const starts = ["start", "resume", "fresh"].includes(kind);
    jobs.push([agent, kind]);
    if (starts || kind === "wake") asleep.delete(agent);
    await computer(
      `/jobs/${id}/ack`,
      starts
        ? { ok: true, native_id: randomUUID(), workdir: `/agents/${agent}` }
        : { ok: true, kept: [] },
      credential,
    );
    const session = field(job, "session");
    if (starts && typeof session === "string") sessions[agent] = session;
  };
  let socket: WebSocket | undefined;
  let pinging: ReturnType<typeof setInterval> | undefined;
  const drop = (): void => {
    clearInterval(pinging);
    const was = socket;
    // Closed on purpose, so it isn't brought back.
    socket = undefined;
    was?.close();
  };
  const again = async (was: WebSocket): Promise<void> => {
    let last: WebSocket | undefined = was;
    // Until it's back, or dropped or taken away meanwhile.
    while (socket !== undefined && socket === last) {
      await nap(5_000);
      if (socket !== last) return;
      try {
        await connect();
        console.log("the made-up computer is back on the network");
        return;
      } catch {
        last = socket;
      }
    }
  };
  const connect = async (): Promise<void> => {
    const ws = new WebSocket(
      `${base.replace(/^http/, "ws")}/api/runner/channel`,
      { headers: { authorization: `Bearer ${credential}` } },
    );
    socket = ws;
    ws.addEventListener("message", (e) => {
      const said = String(e.data);
      if (said === "pong") return;
      const frame: unknown = JSON.parse(said);
      const doing =
        field(frame, "kind") === "job"
          ? take(field(frame, "job"))
          : field(frame, "kind") === "report"
            ? report()
            : undefined;
      doing?.catch(() => {
        console.log("the made-up computer: an answer failed");
      });
    });
    await new Promise<void>((done, fail) => {
      ws.addEventListener("open", () => done());
      ws.addEventListener("error", () => fail(new Error("no socket")));
    });
    // A deploy closes it, and it comes back by itself, as a real computer's does.
    ws.addEventListener("close", () => {
      if (socket === ws) void again(ws);
    });
    clearInterval(pinging);
    pinging = setInterval(() => {
      if (ws.readyState === 1) ws.send("ping");
    }, 60_000);
    await report();
  };
  const remove = async (): Promise<void> => {
    clearInterval(pinging);
    await nap(10_000);
    drop();
    await computer("", undefined, credential, "DELETE");
  };
  try {
    await report();
    await connect();
  } catch (e) {
    await remove();
    throw e;
  }
  return {
    id: String(field(got, "id")),
    team,
    start: async (agent, message = "Go ahead.") => {
      await must(`/users/${me}%2F${agent}/sessions`, {
        runner: field(got, "id"),
        ...(message === null ? {} : { message }),
      });
      for (let i = 0; i < 60 && sessions[agent] === undefined; i++)
        await nap(1_000);
      check(`${agent} has started on the computer`, agent in sessions);
      const token = await sessionToken(team, agent);
      await turn(team, token, agent, "working");
      return token;
    },
    next: async (known) => {
      const started = (): string | undefined =>
        Object.keys(sessions).find((n) => !known.has(n));
      for (let i = 0; i < 90 && started() === undefined; i++) await nap(1_000);
      const agent = started();
      check(`${agent ?? "nobody"} has started`, agent !== undefined);
      if (agent === undefined) throw new Error("nobody has started");
      return agent;
    },
    wake: async (agent) => {
      await computer(
        `/sessions/${sessions[agent] ?? ""}/state`,
        { state: "running" },
        credential,
      );
    },
    sleep: async (agent) => {
      asleep.add(agent);
      await computer(
        `/sessions/${sessions[agent] ?? ""}/state`,
        { state: "asleep" },
        credential,
      );
    },
    told: (agent) => jobs.flatMap(([a, kind]) => (a === agent ? [kind] : [])),
    drop,
    connect,
    remove,
  };
}
