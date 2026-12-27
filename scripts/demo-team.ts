// `pnpm demo:team <workdir>`: githost, seeded with mara's team of agents at work (scripts/seed-team.ts), for the
// agents pages. tests/signin's mock IdP stands in for sign-in; serve:system starts with it and a fresh claim
// code, seed-team claims the instance as mara and seeds her org, harbor. Then serve stops,
// scripts/seed-team-clock.ts moves what the host recorded onto the story's day (githost has no clock of its own
// to set), and serve starts again on the same state. It serves until stopped (TERM or Ctrl-C), reporting as the
// team's runner every minute so the runner reads as up and its sessions keep their states. Sign in with Harbor
// SSO as mara.
//
// The instance's state is <workdir>/state (or GITHOST_STATE_DIR). Run again on a workdir that has a
// seed.json and its state, it serves that team again instead of seeding; SEED_AGAIN=1 seeds afresh.
//
// Environment: PORT (default 8787), GITHOST_STATE_DIR, SEED_AGAIN.
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { env } from "./env.ts";
import { claimIdp } from "../tests/signin/claim.ts";
import { takeTurn } from "./turns.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const given = process.argv[2];
if (given === undefined) throw new Error("usage: pnpm demo:team <workdir>");
const work = resolve(given);
const port = Number(process.env.PORT ?? 8787);
const base = `http://127.0.0.1:${String(port)}`;
const claim = randomBytes(16).toString("hex");
// ines is nobody until a walk makes her account and signs her in (scripts/walk-revoke.ts). mara-work is
// mara's second sign-in at the same provider, linked to no account until a walk links it
// (scripts/walk-signin.ts, scripts/walk-leaked-signin.ts).
const idp = await claimIdp(
  base,
  ["mara", "ines", "mara-work", "tomas", "noor", "ruth", "jo"],
  "Harbor SSO",
);
const state = resolve(env("GITHOST_STATE_DIR") ?? join(work, "state"));
const again =
  process.env.SEED_AGAIN !== "1" &&
  existsSync(join(work, "seed.json")) &&
  existsSync(join(state, "keys.json"));
if (!again) rmSync(state, { recursive: true, force: true });

let serve: ChildProcess | undefined;
let seed: ChildProcess | undefined;
let beat: NodeJS.Timeout | undefined;
/** Sends TERM and waits for it to be gone, serve's own children with it. */
const down = async (child: ChildProcess | undefined): Promise<void> => {
  if (
    child === undefined ||
    child.exitCode !== null ||
    child.signalCode !== null
  )
    return;
  const gone = new Promise((done) => child.on("exit", done));
  child.kill("SIGTERM");
  await gone;
};
let stopping = false;
/** Leaves only once both are gone, and starts nothing more: stopped halfway through seeding, it has steps to go. */
const stop = (): void => {
  if (stopping) return;
  stopping = true;
  if (beat !== undefined) clearInterval(beat);
  void Promise.all([down(seed), down(serve)]).then(() => process.exit(0));
};
/** Never goes on once it's told to stop. */
const unlessStopping = async (): Promise<void> => {
  if (stopping) await new Promise<never>(() => {});
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);

/** serve:system on `state`, resolved once it says it's ready. */
async function up(): Promise<void> {
  await unlessStopping();
  const child = spawn(
    process.execPath,
    [join(root, "scripts/serve-system.ts")],
    {
      cwd: root,
      env: {
        ...process.env,
        ...held,
        PORT: String(port),
        GITHOST_STATE_DIR: state,
        ADMIN_CLAIM: claim,
        ...idp.env,
      },
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  // At once, not when it's ready: a stop before then has to reach it.
  serve = child;
  await new Promise<void>((ready, fail) => {
    child.on("exit", (c) => {
      if (!stopping) fail(new Error(`serve:system exited ${String(c)}`));
    });
    createInterface({ input: child.stdout }).on("line", (l) => {
      console.log(l);
      if (l.includes("ready")) ready();
    });
  });
}
const run = async (
  script: string,
  args: string[],
  extra: Record<string, string> = {},
) => {
  await unlessStopping();
  seed = spawn(process.execPath, [join(root, script), ...args], {
    cwd: root,
    env: { ...process.env, ...extra },
    stdio: "inherit",
  });
  const code = await new Promise<number | null>((done) =>
    seed!.on("exit", done),
  );
  await unlessStopping();
  if (code !== 0) console.error(`demo-team: ${script} exited ${String(code)}`);
  return code;
};

// A seeding run is one turn on this machine (scripts/turns.ts): its two serves and the seed between them
// run inside it, so the restart after the clock moves doesn't queue again. A run that only serves a saved
// team leaves the turn to serve, which gives it back once it's ready.
const turn = again
  ? { env: {}, release: () => {} }
  : await takeTurn({
      what: "demo-team",
      say: (l) => console.log(`[demo-team] ${l}`),
    });
const held: Record<string, string> = turn.env;
const t0 = performance.now();
await up();
const served = performance.now();
if (!again) {
  await run("scripts/seed-team.ts", [work], {
    BASE: base,
    ADMIN_CLAIM: claim,
    SEED_ADMIN: "mara",
  });
  await down(serve);
  await run("scripts/seed-team-clock.ts", [state, join(work, "seed.json")]);
  await run("scripts/seed-machines.ts", [state, join(work, "seed.json")]);
  // For the page that says where the money went: their spend over a month, where the rest is a day's story.
  const spendDays = process.env["SEED_SPEND_DAYS"];
  if (spendDays !== undefined)
    await run("scripts/seed-spend-days.ts", [state, spendDays]);
  await up();
}
turn.release();

// The runner reports what it holds, as githostd does every few minutes.
const seeded = JSON.parse(readFileSync(join(work, "seed.json"), "utf8")) as {
  token: string;
  machines?: { agent: number }[];
  runner?: { token: string };
  live?: { session: string; agent: string; state: string }[];
};
const runner = async (path: string, body: unknown): Promise<unknown> => {
  const r = await fetch(`${base}/api/runner${path}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${seeded.runner?.token ?? ""}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${path}: ${String(r.status)} ${text}`);
  return text === "" ? undefined : JSON.parse(text);
};
/** Does the jobs waiting for this computer until the one that stops `session` is done, as githostd would. */
const finishStop = async (session: string): Promise<void> => {
  for (let i = 0; i < 20; i++) {
    const { job } = (await runner("/jobs/take", { wait: 1 })) as {
      job: { id: string; session: string | null } | null;
    };
    if (job === null) return;
    await runner(`/jobs/${job.id}/ack`, { ok: true, kept: [] });
    if (job.session === session) return;
  }
};
let live = seeded.live ?? [];
const withMachine = new Set(seeded.machines?.map((m) => m.agent));
const asMara = async (path: string): Promise<unknown> => {
  const r = await fetch(`${base}/api/v3${path}`, {
    headers: { authorization: `Bearer ${seeded.token}` },
  });
  if (!r.ok) throw new Error(`${path}: ${String(r.status)}`);
  return r.json();
};
/**
 * The live sessions of the agents with a made-up machine that were told to end, by Stop or End session: of those that
 * changed last, as each session's own row says. No other's is finished here: the walks that look at one do that
 * themselves.
 */
const ofStopped = async (): Promise<ReadonlySet<string>> => {
  const rows = (await asMara(
    "/orgs/harbor/agents?sort=changed&per_page=100",
  )) as {
    id: number;
    login: string;
    run: { id: string; status: string } | null;
  }[];
  const told = await Promise.all(
    rows.map(async ({ id, login, run }) => {
      if (!withMachine.has(id) || run === null || run.status === "completed")
        return [];
      const { state } = (await asMara(
        `/users/${encodeURIComponent(login)}/sessions/${run.id}`,
      )) as { state: string };
      return state === "stopping" ? [run.id] : [];
    }),
  );
  return new Set(told.flat());
};
/** Those of them that ran here at the last beat. They end at the next, so a stop takes a minute or two. */
let ending: readonly string[] = [];
const report = async (): Promise<void> => {
  if (seeded.runner === undefined) return;
  try {
    for (const id of ending) {
      await finishStop(id);
      live = live.filter((l) => l.session !== id);
    }
    ending = [];
    await runner("/report", {
      sessions: live,
      folders: live.map((l) => ({ agent: l.agent, bytes: 60_000_000 })),
      disk_free: 182_400_000_000,
      budgets: true,
      // As seed-team.ts's last report says: two of its agents stopped for this.
      claude_signed_in: false,
    });
    const stopped = await ofStopped();
    ending = live.map((l) => l.session).filter((id) => stopped.has(id));
  } catch (error) {
    // serve may be down for a moment (a walk's whileDown): the next beat reports.
    console.error("demo-team: the computer's report", error);
  }
};
await report();
beat = setInterval(() => void report(), 60_000);

const s = (ms: number) => `${(ms / 1000).toFixed(0)}s`;
console.log(
  `demo-team: ${base} is seeded (${join(work, "seed.json")}, state in ${state}; first serve ${s(served - t0)}, ` +
    `then ${s(performance.now() - served)} more). Sign in with Harbor SSO as mara: ${base}/agents. TERM to stop.`,
);
