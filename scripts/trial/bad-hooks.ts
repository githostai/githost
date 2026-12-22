// Push hooks that misbehave, on a trial githost (./up.ts, with --acceptance), beside other repositories whose
// pushes go through the same hooks Worker: only Cloudflare enforces an isolate's CPU and memory, so only a
// deploy shows whether a bad hook is contained (apps/hooks/src/contract.ts HOOK_LIMITS).
//   node scripts/trial/bad-hooks.ts --host trial.example.com --dir ~/.config/githost/trial [--only good,spins]
// Neighbors push all through, each to a repository of its own: most have a well-behaved push hook, and one has
// none. First alone, for how long a push takes, then while each case's pushes are judged. For each case it says
// what the pusher was told when the hook was registered, when it judged, and once it was fixed, and how the
// neighbors' pushes went meanwhile. The whole goes to $TMPDIR/bad-hooks-<tag>.json. Tokens stay in memory and in
// git config includes in the work folder (mode 600), which is deleted at the end; nothing prints one.
import { execFile } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs, promisify } from "node:util";
import { envFileName, readEnvFile } from "../selfhost/secrets.ts";

const run = promisify(execFile);
const { values: flags } = parseArgs({
  options: {
    host: { type: "string" },
    dir: { type: "string" },
    only: { type: "string" },
  },
});
const { host, dir: folder } = flags;
if (host === undefined || folder === undefined)
  throw new Error("--host <the trial's> --dir <its folder>");
// Only a trial's folder has signin.json (./up.ts): this is never pointed at an instance people use.
if (!existsSync(join(folder, "signin.json")))
  throw new Error(`${folder} isn't a trial's folder (scripts/trial/up.ts)`);
const acceptance = readEnvFile(join(folder, envFileName("system", "prod")))[
  "ACCEPTANCE_TOKEN"
];
if (acceptance === undefined)
  throw new Error("the trial was deployed without --acceptance");
const base = `https://${host}`;
const tag = Date.now().toString(36);
const work = mkdtempSync(join(tmpdir(), "bad-hooks-"));

/** Neighbors with a push hook, and pushes of a bad one, both at once. */
const HOOKED = 4;
const AT_ONCE = 5;
const ROUNDS = 4;
const ALONE_MS = 60_000;

/** A register.ts whose push hook runs `body`, after `top` at the file's top level. */
const file = (top: string, body: string): string => `${top}
export function register(on) {
  on("pre-receive", function judgeIt($, e) {
    ${body}
  });
}
`;
const GOOD = file("", "return;");
const MB_200 = "new Uint8Array(200 * 1024 * 1024)";

/** What each case's file does. Registered as it stands, then judged by pushes to a branch. */
const CASES: Readonly<Record<string, string>> = {
  // The same pushes with a hook that does no harm: what they cost the neighbors by themselves.
  good: GOOD,
  // 200 MB in 10 MB blocks, each touched, so it's really there.
  "allocates in blocks": file(
    "",
    "const all = []; for (let n = 0; n < 20; n++) { const b = new Uint8Array(10 * 1024 * 1024); for (let i = 0; i < b.length; i += 4096) b[i] = 1; all.push(b); } if (all.length === 1) return;",
  ),
  // 200 MB in one block.
  allocates: file(
    "",
    `const b = ${MB_200}; for (let i = 0; i < b.length; i += 4096) b[i] = 1; if (b[4096] === 2) return { refuse: "no" };`,
  ),
  // The same in JavaScript's own heap, a string at a time.
  "fills the heap": file(
    "",
    `const all = []; for (let i = 0; i < 1e9; i++) all.push("x".repeat(100) + i); return;`,
  ),
  // Kept from one push to the next, while its isolate stays warm.
  leaks: file(
    "const kept = [];",
    "const b = new Uint8Array(30 * 1024 * 1024); for (let i = 0; i < b.length; i += 4096) b[i] = 1; kept.push(b);",
  ),
  "allocates as it loads": file(
    `const b = ${MB_200}; for (let i = 0; i < b.length; i += 4096) b[i] = 1;`,
    "if (b[4096] === 2) return;",
  ),
  spins: file("", "for (;;);"),
  "spins as it loads": file("for (;;);", "return;"),
  // Registration loads it once and sees nothing wrong, half the time.
  "sometimes spins as it loads": file(
    "if (Math.random() < 0.5) for (;;);",
    "return;",
  ),
};

async function acceptanceCall(path: string, body: unknown): Promise<unknown> {
  const r = await fetch(`https://api.${host ?? ""}/acceptance/${path}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${acceptance ?? ""}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${path}: ${String(r.status)} ${text}`);
  return text === "" ? undefined : JSON.parse(text);
}

interface Pushed {
  readonly at: number;
  readonly ms: number;
  readonly ok: boolean;
  /** What the pusher read from githost, without the lines git writes about itself. */
  readonly said: string;
}

/** A repository of its own and the agent that administers it. */
class Repo {
  readonly name: string;
  readonly dir: string;
  readonly #env: NodeJS.ProcessEnv;
  #n = 0;
  private constructor(name: string, dir: string, env: NodeJS.ProcessEnv) {
    this.name = name;
    this.dir = dir;
    this.#env = env;
  }
  static async make(name: string): Promise<Repo> {
    const made = await acceptanceCall("agents", { name });
    const token: unknown =
      typeof made === "object" && made !== null
        ? Reflect.get(made, "token")
        : undefined;
    if (typeof token !== "string") throw new Error(`${name}: no token`);
    await acceptanceCall("repos", {
      name,
      admins: [name],
      writers: [],
      readers: [],
    });
    const dir = join(work, name);
    const conf = `${dir}.gitconfig`;
    const basic = Buffer.from(`acceptance-agents/${name}:${token}`).toString(
      "base64",
    );
    writeFileSync(
      conf,
      `[http "${base}/"]\n\textraHeader = Authorization: Basic ${basic}\n[user]\n\tname = ${name}\n\temail = ${name}@agents.invalid\n[commit]\n\tgpgsign = false\n`,
      { mode: 0o600 },
    );
    mkdirSync(dir);
    const repo = new Repo(name, dir, {
      ...process.env,
      GIT_CONFIG_GLOBAL: conf,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
    });
    await repo.#git("init", "-q", "-b", "main");
    await repo.#git(
      "remote",
      "add",
      "origin",
      `${base}/acceptance/${name}.git`,
    );
    // What each round's commit is taken off again, down to.
    await repo.#git("commit", "-q", "--allow-empty", "-m", "Begin");
    return repo;
  }
  #git(...args: string[]): Promise<{ stdout: string; stderr: string }> {
    return run("git", args, {
      cwd: this.dir,
      env: this.#env,
      timeout: 120_000,
    });
  }
  /** Push `HEAD` to `ref`, having committed `content` at `path`. */
  async #commit(path: string, content: string): Promise<void> {
    mkdirSync(join(this.dir, ".githost"), { recursive: true });
    writeFileSync(join(this.dir, path), content);
    await this.#git("add", "-A");
    await this.#git("commit", "-qm", `${path} ${String(++this.#n)}`);
  }
  async #push(ref: string): Promise<Pushed> {
    const at = Date.now();
    const said = (text: string) =>
      text
        .split("\n")
        .filter((l) => /^remote: \S|! \[|RPC failed|fatal:/.test(l))
        .map((l) => l.trim())
        .join(" | ")
        .slice(0, 600);
    try {
      const { stderr } = await this.#git(
        "push",
        "--force",
        "origin",
        `HEAD:${ref}`,
      );
      return { at, ms: Date.now() - at, ok: true, said: said(stderr) };
    } catch (e) {
      const text = String(Reflect.get(Object(e), "stderr") ?? e);
      return { at, ms: Date.now() - at, ok: false, said: said(text) };
    }
  }
  /** Put `source` at .githost/register.ts on the default branch. */
  async register(source: string): Promise<Pushed> {
    await this.#commit(".githost/register.ts", source);
    return this.#push("refs/heads/main");
  }
  /** One new commit, pushed to `count` new branches at once: a judgment each. */
  async judged(count: number): Promise<Pushed[]> {
    await this.#commit("work.txt", `${String(this.#n)} ${String(Date.now())}`);
    const from = this.#n;
    const pushed = await Promise.all(
      Array.from({ length: count }, (_, i) =>
        this.#push(`refs/heads/b${String(from)}-${String(i)}`),
      ),
    );
    // Off again, so that a later push of register.ts changes nothing else: a repair goes through on its own.
    await this.#git("reset", "-q", "--hard", "HEAD~1");
    return pushed;
  }
}

const at = (p: number, of: readonly number[]): number =>
  [...of].sort((a, b) => a - b)[
    Math.min(of.length - 1, Math.floor(p * of.length))
  ] ?? 0;
const summary = (pushes: readonly Pushed[]) => ({
  pushes: pushes.length,
  failed: pushes.filter((p) => !p.ok).length,
  p50: at(
    0.5,
    pushes.map((p) => p.ms),
  ),
  p95: at(
    0.95,
    pushes.map((p) => p.ms),
  ),
  max: at(
    1,
    pushes.map((p) => p.ms),
  ),
  said: [...new Set(pushes.filter((p) => !p.ok).map((p) => p.said))],
});
/** Each different thing the pusher was told, and how often. */
const told = (pushes: readonly Pushed[]) => {
  const by = new Map<string, number>();
  for (const p of pushes) {
    const k = `${p.ok ? "landed" : "refused"}: ${p.said.replace(/b\d+-\d+/g, "<branch>")}`;
    by.set(k, (by.get(k) ?? 0) + 1);
  }
  return Object.fromEntries(by);
};

try {
  const neighbors = await Promise.all(
    Array.from({ length: HOOKED + 1 }, async (_, i) => {
      const repo = await Repo.make(`near-${tag}-${String(i)}`);
      const hooked = i < HOOKED;
      if (hooked) {
        const r = await repo.register(GOOD);
        if (!r.ok) throw new Error(`a good hook was refused: ${r.said}`);
      }
      return { repo, hooked, pushes: [] as Pushed[] };
    }),
  );
  let going = true;
  const pushing = neighbors.map(async (n) => {
    while (going) n.pushes.push(...(await n.repo.judged(1)));
  });
  /** How the neighbors' pushes that were under way between two times went. */
  const near = (from: number, to: number) => {
    const of = (hooked: boolean) =>
      summary(
        neighbors
          .filter((n) => n.hooked === hooked)
          .flatMap((n) => n.pushes)
          .filter((p) => p.at < to && p.at + p.ms > from),
      );
    return { hooked: of(true), without: of(false) };
  };
  const began = Date.now();
  await new Promise((done) => setTimeout(done, ALONE_MS));
  const alone = near(began, Date.now());
  console.log("neighbors alone", JSON.stringify(alone));

  const only = flags.only?.split(",");
  const out: Record<string, unknown> = { host, tag, alone };
  for (const [name, source] of Object.entries(CASES)) {
    if (only !== undefined && !only.includes(name)) continue;
    const repo = await Repo.make(
      `bad-${tag}-${String(Object.keys(out).length)}`,
    );
    const from = Date.now();
    // The first is refused where registering it already fails. One that fails sometimes is pushed until it's in.
    const registering: Pushed[] = [];
    do
      registering.push(
        await repo.register(`${source}// ${String(registering.length)}\n`),
      );
    while (registering.at(-1)?.ok === false && registering.length < 6);
    const judged: Pushed[] = [];
    for (let i = 0; i < ROUNDS; i++)
      judged.push(...(await repo.judged(AT_ONCE)));
    // Its administrator fixes it, and the next push goes through.
    const fixed = await repo.register(GOOD);
    const after = await repo.judged(1);
    const to = Date.now();
    // What was under way as it ended has to end before it's counted.
    await new Promise((done) => setTimeout(done, 10_000));
    const said = {
      registering: told(registering),
      judged: { ...summary(judged), said: undefined, told: told(judged) },
      fixed: told([fixed]),
      after: told(after),
      neighbors: near(from, to),
    };
    out[name] = said;
    console.log(`\n${name}\n${JSON.stringify(said, null, 2)}`);
  }
  going = false;
  await Promise.all(pushing);
  const log = join(tmpdir(), `bad-hooks-${tag}.json`);
  writeFileSync(log, JSON.stringify(out, null, 2));
  console.log(`\ndone: ${log}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
