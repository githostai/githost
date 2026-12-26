// Somebody's first program, on a githost where nobody has to pay for it: they press Start for real, githost makes the
// repository, its files and the lead for real, and you play the lead (githost/githost#388). It's scripts/newcomer.ts with a
// made-up computer joined, so there's somewhere for a lead to run. For a test account whose Home is still a newcomer's:
//
//   NEWCOMER=<folder> GITHOST_WALK_TOKEN=… node scripts/live.ts --stand-in <login> scripts/newcomer-program.ts
//
// <folder>/jobs.txt has each job the computer is given: the start's `message` is what a real lead is told. Answer in its
// name with scripts/play-agent.ts (its header says how), in the words of a real lead given the same: githost/githost#1083 has some.
// `turn <lead> working` is sent as it starts, so what's left is its comment, with `asks`, and then `turn <lead> over`.
//
// While there's a file <folder>/off, the computer is off: its socket closes, it says nothing, and what its agents are sent
// waits. githost says it's offline five minutes after that (GRACE_MS in repo's link-actor.ts), so for a computer that's
// been off a while, make the file more than five minutes before they come back.
//
// EARLIER="<words>" starts a program in those words before they get the window, for a round about somebody's second one
// (githost/githost#1093). Its lead has the usual name, `lead`, if the account has never had an agent of that name.
//
// When the window closes, what was made meanwhile goes: agents retired, repositories deleted, the computer taken off.
import { randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { env } from "./env.ts";
import type { LiveWalk } from "./live.ts";
import newcomer, { minutes as window } from "./newcomer.ts";
import { listen, sessionToken, type Team, turn } from "./play-agent.ts";

export const minutes = window + 5;

interface Job {
  readonly id: string;
  readonly kind: string;
  readonly session: string | null;
  readonly agent: { readonly login: string };
}

const field = (v: unknown, name: string): unknown =>
  typeof v === "object" && v !== null ? Reflect.get(v, name) : undefined;

export default async function program(w: LiveWalk): Promise<void> {
  const { base, api, step, check } = w;
  const folder = resolve(env("NEWCOMER") ?? "newcomer");
  mkdirSync(folder, { recursive: true });
  const must = async (
    method: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> => {
    const r = await api(method, path, body);
    if (r.status >= 300)
      throw new Error(`${method} ${path}: ${String(r.status)}`);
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
  const named = async (path: string, name: string): Promise<string[]> => {
    const list = await must("GET", path);
    return (Array.isArray(list) ? (list as unknown[]) : []).map((x) =>
      String(field(x, name)),
    );
  };
  const REPOS = "/user/repos?affiliation=owner&per_page=100";
  const AGENTS = "/user/agents?per_page=100";
  const me = String(field(await must("GET", "/user"), "login"));
  const before = new Set([
    ...(await named(REPOS, "full_name")),
    ...(await named(AGENTS, "login")),
  ]);

  step("adds a made-up computer");
  const code = await must("POST", "/user/runners/joins", {});
  const secret = randomBytes(32).toString("hex");
  const offer = await computer("/join", {
    code: field(code, "code"),
    secret,
    name: env("COMPUTER") ?? "desk",
    system: "macOS 26",
    capacity: 4,
  });
  const joining = { join: field(offer, "join"), secret };
  await computer("/join/answer", { ...joining, yes: true });
  await must("POST", `/user/runners/joins/${String(field(code, "id"))}/add`, {
    words: field(offer, "words"),
  });
  const runner = String(
    field(await computer("/join/collect", joining), "token"),
  );
  const sessions: Record<string, string> = {};
  const team: Team = { base, runner, sessions };
  const report = (): Promise<unknown> =>
    computer(
      "/report",
      {
        sessions: Object.entries(sessions).map(([name, session]) => ({
          session,
          agent: `${me}/${name}`,
          state: "running",
        })),
        folders: [],
        disk_free: 182_400_000_000,
        budgets: true,
        claude_signed_in: true,
      },
      runner,
    );
  await report();

  // The newcomer has finished, and then the computer has nothing left to do.
  const now = { over: false, gone: false };
  // Off only while they're at it: what was made is taken away by a computer that's on.
  const off = (): boolean => !now.over && existsSync(join(folder, "off"));
  const nap = (ms: number): Promise<void> =>
    new Promise((done) => setTimeout(done, ms));
  const failed = (what: string) => (): void => {
    console.log(`the made-up computer: ${what} failed, and it goes on`);
  };
  const taken = new Set<string>();
  const take = async (job: Job): Promise<void> => {
    // A socket that connects anew is handed again what it hadn't answered.
    if (taken.has(job.id)) return;
    taken.add(job.id);
    appendFileSync(join(folder, "jobs.txt"), `${JSON.stringify(job)}\n`);
    const name = job.agent.login.replace(/^.*\//, "");
    const starts = ["start", "resume", "fresh"].includes(job.kind);
    await computer(
      `/jobs/${job.id}/ack`,
      starts
        ? { ok: true, native_id: randomUUID(), workdir: `/agents/${name}` }
        : { ok: true, kept: [] },
      runner,
    ).catch(failed(job.kind));
    if (!starts || job.session === null) return;
    sessions[name] = job.session;
    writeFileSync(join(folder, "team.json"), JSON.stringify(team), {
      mode: 0o600,
    });
    void (async () => {
      await turn(team, await sessionToken(team, name), name, "working");
      while (!now.over) {
        if (!off()) await listen(team, folder, name, () => now.over || off());
        await nap(1_000);
      }
    })().catch(failed(`playing ${name}`));
    console.log(`${name} has started: its message is in jobs.txt`);
  };
  // Its socket, as githostd keeps it open: its jobs come down it, and githost knows that the computer has gone by its
  // closing. A computer that never had one is never said to be offline (githost/githost#1089).
  const connected = (): Promise<void> =>
    new Promise((done) => {
      const ws = new WebSocket(
        `${base.replace(/^http/, "ws")}/api/runner/channel`,
        { headers: { authorization: `Bearer ${runner}` } },
      );
      let pinged = Date.now();
      const look = setInterval(() => {
        // Closed without githostd's "shutdown", as a computer that lost its network is.
        if (now.gone || off()) ws.close();
        else if (Date.now() - pinged > 60_000 && ws.readyState === 1) {
          pinged = Date.now();
          ws.send("ping");
        }
      }, 1_000);
      ws.addEventListener("message", (e) => {
        const said = String(e.data);
        if (said === "pong") return;
        const frame: unknown = JSON.parse(said);
        if (field(frame, "kind") === "job")
          void take(field(frame, "job") as Job).catch(failed("a job"));
        else if (field(frame, "kind") === "report")
          void report().catch(failed("its report"));
      });
      const closed = (): void => {
        clearInterval(look);
        done();
      };
      ws.addEventListener("error", closed);
      ws.addEventListener("close", closed);
    });
  const jobs = (async () => {
    while (!now.gone) {
      if (!off()) {
        await connected();
        console.log(
          `the made-up computer's socket closed at ${new Date().toISOString()}`,
        );
      }
      await nap(1_000);
    }
  })();
  const beat = setInterval(() => {
    if (!off()) void report().catch(failed("its report"));
  }, 60_000);

  try {
    // Making this account's token leaves it a notice, which somebody new would worry about.
    await must("PUT", "/notifications", {});
    const earlier = env("EARLIER");
    if (earlier !== undefined) {
      step("starts the earlier program");
      await w.page.goto(`${base}/new/program`);
      await w.page.locator("#sp-words").pressSequentially(earlier);
      await w.page.waitForTimeout(2_000);
      await w.page.locator("[data-sp-go]").click();
      await w.page.getByText(/Your lead:/).waitFor();
      for (let i = 0; i < 90 && Object.keys(sessions).length === 0; i++)
        await nap(1_000);
      const leads = Object.keys(sessions);
      check("the earlier program's lead runs", leads.length === 1, leads);
    }
    await newcomer(w);
  } finally {
    now.over = true;
    step("takes away what was made");
    for (const agent of await named(AGENTS, "login"))
      if (!before.has(agent))
        check(
          `${agent} is retired`,
          (await api("POST", `/users/${agent}/retire`)).status < 300,
        );
    for (const repo of await named(REPOS, "full_name"))
      if (!before.has(repo) && repo.startsWith(`${me}/`))
        check(
          `${repo} is deleted`,
          (await api("DELETE", `/repos/${repo}`)).status < 300,
        );
    // The computer does what it was told as they were retired, and then it goes.
    await nap(12_000);
    now.gone = true;
    clearInterval(beat);
    await jobs;
    await computer("", undefined, runner, "DELETE");
  }
}
