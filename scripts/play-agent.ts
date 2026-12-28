// Play one of the made-up team's agents while somebody new is at work in a window (scripts/newcomer-breakfast.ts), so
// what they write is read and answered in the agent's name:
//
//   node scripts/play-agent.ts <folder> <agent> <tool> '<arguments, as JSON>'
//   node scripts/play-agent.ts <folder> chart-tidy send '{"to": "mara", "text": "They're gone."}'
//   node scripts/play-agent.ts <folder> chart-tidy turn working     its row says it's working
//   node scripts/play-agent.ts <folder> chart-tidy turn over        and this ends its turn
//
// <folder>/heard.txt has what each was sent. Answer only from what that agent could know.
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { turnId } from "../packages/lib/test/turn-id.ts";

/** What it takes to act as any of them. */
export interface Team {
  readonly base: string;
  /** Their computer's credential. */
  readonly runner: string;
  /** Each agent's session, by its short name. */
  readonly sessions: Readonly<Record<string, string>>;
}

const post = async (
  url: string,
  token: string,
  body: object,
): Promise<Record<string, unknown>> => {
  const r = await fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${String(r.status)} ${text.slice(0, 400)}`);
  if (text === "") return {};
  const answer: unknown = JSON.parse(text);
  return typeof answer === "object" && answer !== null ? { ...answer } : {};
};

const sessionOf = (team: Team, name: string): string => {
  const session = team.sessions[name];
  if (session === undefined)
    throw new Error(
      `${name} has no session; there are ${Object.keys(team.sessions).join(", ")}`,
    );
  return session;
};

/** `name`'s token in its session, good for an hour. */
export const sessionToken = async (team: Team, name: string): Promise<string> =>
  String(
    (
      await post(
        `${team.base}/api/runner/sessions/${sessionOf(team, name)}/token`,
        team.runner,
        {},
      )
    ).token,
  );

/** What one of githost's MCP tools answers. */
export async function tool(
  team: Team,
  token: string,
  name: string,
  args: object,
): Promise<Record<string, unknown>> {
  const said = await post(`${team.base}/mcp`, token, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
  const { result } = said;
  if (typeof result !== "object" || result === null)
    throw new Error(`${name}: ${JSON.stringify(said).slice(0, 400)}`);
  if (Reflect.get(result, "isError") === true)
    throw new Error(`${name}: ${JSON.stringify(result).slice(0, 400)}`);
  const content: unknown = Reflect.get(result, "structuredContent");
  return typeof content === "object" && content !== null ? { ...content } : {};
}

/** Whether `name` is in its turn. */
export async function turn(
  team: Team,
  token: string,
  name: string,
  now: "working" | "over",
): Promise<Record<string, unknown>> {
  await tool(team, token, "report_usage", {
    session: sessionOf(team, name),
    turns: [
      {
        turn: turnId(name, Date.now()),
        state: now === "over" ? "idle" : "working",
        at: new Date().toISOString(),
        usage: [],
      },
    ],
  });
  if (now === "working") return {};
  const ended = await tool(team, token, "turn_end", {});
  // One with a goal rests on what it waits for, such as its person's answer, as githost's plugin has it.
  const { goal, waiting } = ended;
  const version: unknown =
    typeof goal === "object" && goal !== null
      ? Reflect.get(goal, "version")
      : undefined;
  const on = (Array.isArray(waiting) ? (waiting as unknown[]) : []).filter(
    (w): w is { on: string; person?: boolean; until?: unknown } =>
      typeof w === "object" &&
      w !== null &&
      typeof Reflect.get(w, "on") === "string",
  );
  if (typeof version === "number" && on.length > 0)
    await tool(team, token, "turn_rest", {
      version,
      as: "waiting",
      on: [...new Set(on.map((w) => w.on))],
      what: on.map(({ person: _person, until: _until, ...w }) => w),
      person_only: on.every((w) => w.person === true),
    });
  return ended;
}

/** Take all that's waiting for `name` now, so it reads as having heard it. */
export async function hear(team: Team, token: string): Promise<void> {
  for (let i = 0; i < 20; i++) {
    const { delivery } = await tool(team, token, "take_delivery", { wait: 2 });
    if (typeof delivery !== "object" || delivery === null) return;
    const id: unknown = Reflect.get(delivery, "id");
    await tool(team, token, "ack_delivery", { id });
  }
}

/** Its computer ends the session of `name`, told to stop, as githostd would. */
export async function finishStop(team: Team, name: string): Promise<void> {
  for (let i = 0; i < 20; i++) {
    const { job } = await post(
      `${team.base}/api/runner/jobs/take`,
      team.runner,
      { wait: 1 },
    );
    if (typeof job !== "object" || job === null) return;
    await post(
      `${team.base}/api/runner/jobs/${String(Reflect.get(job, "id"))}/ack`,
      team.runner,
      { ok: true, kept: [] },
    );
    if (Reflect.get(job, "session") === sessionOf(team, name)) return;
  }
}

/**
 * Take what `name` is sent until `over`, as githost's plugin does, into <folder>/heard.txt. One asleep is woken for it
 * first, as its computer would.
 */
export async function listen(
  team: Team,
  folder: string,
  name: string,
  over: () => boolean,
): Promise<void> {
  await post(
    `${team.base}/api/runner/sessions/${sessionOf(team, name)}/state`,
    team.runner,
    { state: "running" },
  );
  // A token is good for an hour, and a round takes longer.
  let token = "";
  let until = 0;
  while (!over()) {
    if (Date.now() > until) {
      token = await sessionToken(team, name);
      until = Date.now() + 40 * 60_000;
    }
    const said = await tool(team, token, "take_delivery", {
      wait: 20,
      questions: true,
    }).catch(() => undefined);
    const delivery = said?.delivery;
    if (typeof delivery !== "object" || delivery === null) {
      await new Promise((done) => setTimeout(done, 3_000));
      continue;
    }
    appendFileSync(
      join(folder, "heard.txt"),
      `${JSON.stringify({ agent: name, delivery })}\n`,
    );
    const id: unknown = Reflect.get(delivery, "id");
    await tool(team, token, "ack_delivery", { id }).catch((e: unknown) => {
      console.error(`${name}: ${String(e).slice(0, 200)}`);
    });
  }
}

if (import.meta.main) {
  const [folder, name, what, args] = process.argv.slice(2);
  if (
    folder === undefined ||
    name === undefined ||
    what === undefined ||
    args === undefined
  )
    throw new Error(
      "usage: node scripts/play-agent.ts <folder> <agent> <tool> '<arguments>'",
    );
  const team = JSON.parse(
    readFileSync(join(folder, "team.json"), "utf8"),
  ) as Team;
  const token = await sessionToken(team, name);
  const said =
    what === "turn"
      ? await turn(team, token, name, args === "over" ? "over" : "working")
      : await tool(team, token, what, JSON.parse(args) as object);
  console.log(JSON.stringify(said, null, 1).slice(0, 4_000));
}
