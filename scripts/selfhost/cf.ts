// How `pnpm selfhost` talks to Cloudflare: through `cf`, the CLI Cloudflare maintains, run from
// the workspace's own install. Its account commands are generated from Cloudflare's API and print
// the API's `result` as JSON on stdout; a failure exits non-zero with the API's error code on
// stderr ("[10007] This Worker does not exist on your account."). The project commands, `cf build`
// and `cf deploy`, read each Worker's cloudflare.config.ts.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { root } from "./images.ts";
import { COMMIT_VAR } from "../../config/workers.ts";
import { INSTANCE_ENV } from "./instance.ts";

/** What a `cf` command did. */
export interface CfResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** What a failed command said: its stderr, or its stdout when stderr is empty. */
export const said = (r: CfResult): string =>
  r.stderr.trim() !== "" ? r.stderr.trim() : r.stdout.trim();

export interface RunOptions {
  cwd?: string | undefined;
  /** Stream its output to the terminal as well as collecting it. */
  show?: boolean | undefined;
  env?: Record<string, string> | undefined;
}

/** One Worker's `cf deploy`. */
export interface Deploy {
  /** The Worker's directory, where its cloudflare.config.ts is. */
  dir: string;
  /** Its name, as the instance names it. */
  worker: string;
  /** The instance file (scripts/selfhost/instance.ts) its config reads. */
  instance: string;
  /** Deploy the Build Output already there (the web UI, built for this instance), not a new build. */
  prebuilt?: boolean | undefined;
  /** Secrets to upload with it (JSON): what this run makes or rotates, never what it keeps. */
  secretsFile?: string | undefined;
  /** The commit it's uploaded from, kept on the version as its tag (scripts/selfhost/serving.ts). */
  tag?: string | undefined;
}

/** What `pnpm selfhost` needs of `cf`. */
export interface Cf {
  setAccount(id: string): void;
  run(args: string[], opts?: RunOptions): Promise<CfResult>;
  /** `cf deploy --mode production`. */
  deploy(d: Deploy): Promise<CfResult>;
}

/** The arguments of a deploy, and the environment its config reads. */
export function deployArgs(d: Deploy): { args: string[]; opts: RunOptions } {
  return {
    args: [
      "deploy",
      "--mode",
      "production",
      ...(d.prebuilt === true ? ["--prebuilt"] : []),
      ...(d.secretsFile !== undefined ? ["--secrets-file", d.secretsFile] : []),
      ...(d.tag !== undefined ? ["--tag", d.tag] : []),
    ],
    // The tag again as a plain var (config/workers.ts COMMIT_VAR), which outlives the tag.
    opts: {
      cwd: d.dir,
      env: {
        [INSTANCE_ENV]: d.instance,
        ...(d.tag !== undefined ? { [COMMIT_VAR]: d.tag } : {}),
      },
    },
  };
}

/** The workspace's `cf` (a dependency of the Workers' packages). */
export function cfBin(): string {
  const req = createRequire(join(root, "apps/api/package.json"));
  const pkgPath = req.resolve("cf/package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
    bin: string | Record<string, string>;
  };
  const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin.cf;
  if (bin === undefined) throw new Error(`${pkgPath} names no cf binary`);
  return join(dirname(pkgPath), bin);
}

/** Run `cf` with `args`. `env` is added to the process's own. */
export function spawnCf(
  args: string[],
  { cwd = root, show = false, env = {} }: RunOptions = {},
): Promise<CfResult> {
  return new Promise<CfResult>((resolve, reject) => {
    const c = spawn(process.execPath, [cfBin(), ...args], {
      cwd,
      env: {
        ...process.env,
        // No telemetry from cf or the wrangler it builds with. With no terminal, cf asks nothing:
        // a question with a default takes it, and one without fails.
        CF_SEND_TELEMETRY: "false",
        ASTRO_TELEMETRY_DISABLED: "1",
        WRANGLER_SEND_METRICS: "false",
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    c.stdout.on("data", (d: Buffer) => {
      stdout += d.toString();
      if (show) process.stdout.write(d);
    });
    c.stderr.on("data", (d: Buffer) => {
      stderr += d.toString();
      if (show) process.stderr.write(d);
    });
    c.on("error", reject);
    c.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

/**
 * cf's sign-in profile for githost: CLOUDFLARE_AUTH_PROFILE's value, or `githost`. cf's default
 * profile is shared by everything on the machine, and an operator with several Cloudflare
 * accounts keeps githost's sign-in apart: `cf auth create githost`.
 */
export function authProfile(): string {
  const p = process.env.CLOUDFLARE_AUTH_PROFILE;
  return p !== undefined && p !== "" ? p : "githost";
}

/**
 * `cf` against the operator's account, signed in through `profile` (every call, the checks and
 * the deploys alike). `accountId` pins the account, so `cf` never asks.
 */
export function realCf({
  accountId,
  profile = authProfile(),
}: { accountId?: string | undefined; profile?: string } = {}): Cf {
  const run = patient((args: string[], opts: RunOptions = {}) =>
    spawnCf(args, {
      ...opts,
      env: {
        CLOUDFLARE_AUTH_PROFILE: profile,
        ...(accountId !== undefined
          ? { CLOUDFLARE_ACCOUNT_ID: accountId }
          : {}),
        ...opts.env,
      },
    }),
  );
  return {
    setAccount(id: string) {
      accountId = id;
    },
    run,
    deploy(d) {
      const { args, opts } = deployArgs(d);
      return run(args, { ...opts, show: true });
    },
  };
}

/** The most a refusal for too many calls is waited out: Cloudflare's window for the account's API calls. */
export const RATE_WAIT_MAX_S = 5 * 60;

/**
 * How long to wait before asking again, when a command failed because the account made too many API calls
 * (429, or Cloudflare's code 971): what it said to wait, or the whole window; undefined for any other failure.
 * On December 19 a deploy stopped there before uploading anything, and the same deploy went through once the
 * window was up.
 */
export function rateLimited(r: CfResult): number | undefined {
  if (r.code === 0) return undefined;
  const text = r.stderr + r.stdout;
  if (!/\b429\b|Too Many Requests|\[971\]|rate.?limit/i.test(text))
    return undefined;
  const m = /retry.?after\D{0,5}(\d+)/i.exec(text);
  const s = m === null ? RATE_WAIT_MAX_S : Number(m[1]);
  return Math.min(Math.max(s, 1), RATE_WAIT_MAX_S);
}

/**
 * `run`, asked once more when Cloudflare refused it for too many calls, after waiting as long as it said. A
 * refused call did nothing, so asking again is safe, an upload included. Only once: a second refusal means
 * something else is calling the API, and the deploy says so rather than wait on it.
 */
export function patient(
  run: (args: string[], opts?: RunOptions) => Promise<CfResult>,
  sleep: (ms: number) => Promise<void> = (ms) =>
    new Promise((r) => setTimeout(r, ms)),
  say: (line: string) => void = (line) => console.error(line),
): (args: string[], opts?: RunOptions) => Promise<CfResult> {
  return async (args, opts) => {
    const first = await run(args, opts);
    const wait = rateLimited(first);
    if (wait === undefined) return first;
    say(
      `Cloudflare refused \`cf ${args[0] ?? ""}\` for too many API calls: asking once more in ${String(wait)} s.`,
    );
    await sleep(wait * 1000);
    return run(args, opts);
  };
}

/** The API error codes a failed command printed ("[10007] …"). */
export function errorCodes(r: CfResult): number[] {
  return [...(r.stderr + r.stdout).matchAll(/\[(\d{4,5})\]/g)].map((m) =>
    Number(m[1]),
  );
}

/**
 * Did a command fail because the thing it asked about doesn't exist? Cloudflare's codes: 7404 (a
 * D1 database), 10006 (a bucket), 10007 (a Worker, or an object's key), 11000 (a queue); and
 * any 404 the CLI reports.
 */
export function isNotFound(r: CfResult): boolean {
  if (r.code === 0) return false;
  const codes = errorCodes(r);
  return (
    codes.some((c) => [7404, 10006, 10007, 11000].includes(c)) ||
    /404 Not Found|does not exist/i.test(r.stderr + r.stdout)
  );
}

/** A command's JSON output, typed by the caller: the API's `result`, as `cf` prints it. */
export function jsonOf<T>(r: CfResult, what: string): T {
  try {
    return JSON.parse(r.stdout) as T;
  } catch {
    throw new Error(
      `${what}: \`cf\` printed something that isn't JSON:\n${r.stdout.slice(0, 300)}`,
    );
  }
}
