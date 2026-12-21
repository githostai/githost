// githost for one Miniflare: every Worker in config/workers.ts built as `cf build --mode local`, and each one's
// secrets and vars for this run. serve (scripts/serve-system.ts) starts what this returns with startWorkers
// (scripts/workers.ts), web first, on $PORT: web takes what no Worker's local routes take (config/workers.ts
// localRoutes: auth's apex paths, api's and mcp's), as the instance's host does.
//
// Each Worker gets exactly what its resources.ts declares, no more: its own SERVICE_KEYS, the
// shared rings it holds, every verifier's public keys, and serve's own values
// for vars it declares. An override for something a Worker doesn't declare is refused, naming it,
// so the Workers' configs stay the one statement of what each holds.
import { createHash } from "node:crypto";
import {
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import { RESOURCES } from "../config/all-resources.ts";
import { cfBuild } from "../config/cf-build.ts";
import { keyFor, makeKeys, type KeySet } from "../config/keys.ts";
import { localRoutes, PENDING, WORKERS, type Role } from "../config/workers.ts";
import type { Miniflare } from "miniflare";
import { applyD1Migrations } from "./d1-migrations.ts";
import type { Project } from "./workers.ts";

const ROOT = join(import.meta.dirname, "..");

/** The Workers the system serve runs: config/workers.ts, less the pending ones, web first. */
export function systemRoles(): Role[] {
  const roles = WORKERS.map((w) => w.role).filter((r) => !PENDING.has(r));
  return [
    ...roles.filter((r) => r === "web"),
    ...roles.filter((r) => r !== "web"),
  ];
}

/** What a Worker's build reads: every Worker imports most of the others' packages, so all of the workspace's sources. */
const INPUTS = [
  "apps",
  "packages",
  "config",
  "docs",
  "ARCHITECTURE.md",
  "pnpm-lock.yaml",
  "package.json",
  "pnpm-workspace.yaml",
];
const SKIP = new Set([
  "node_modules",
  "dist",
  ".cloudflare",
  ".astro",
  ".wrangler",
  "test",
  ".vitest-cache",
]);
/** A hash of INPUTS, as `cf build --mode local` would read them. */
function sourcesHash(): string {
  const h = createHash("sha256");
  h.update(`v1 node ${process.version}\n`);
  for (const k of Object.keys(process.env)
    .filter(
      (k) => /^(PUBLIC_|ASTRO_)/.test(k) && k !== "ASTRO_TELEMETRY_DISABLED",
    )
    .sort())
    h.update(`env ${k}=${process.env[k] ?? ""}\n`);
  const walk = (p: string): void => {
    if (!existsSync(p)) return;
    if (statSync(p).isDirectory()) {
      for (const e of readdirSync(p).sort())
        if (!SKIP.has(e) && !e.endsWith(".tsbuildinfo")) walk(join(p, e));
    } else {
      h.update(`file ${relative(ROOT, p)}\n`);
      h.update(readFileSync(p));
    }
  };
  for (const i of INPUTS) walk(join(ROOT, i));
  return h.digest("hex");
}

/**
 * Build every system Worker's local Build Output, one after another, skipping one built already from these sources.
 * Hold the checkout's build lock (scripts/build.ts `lock`) around it: web's Astro build writes one dist per checkout.
 * Without the stamp, every serve spent 4.5 to 5.5 minutes rebuilding all of them on the shared Mac (2026-12-20).
 */
export function buildSystem(roles: readonly Role[] = systemRoles()): void {
  const hash = sourcesHash();
  for (const r of roles) {
    const w = WORKERS.find((x) => x.role === r);
    if (w === undefined) throw new Error(`no Worker ${r}`);
    const dir = join(ROOT, w.dir);
    // Beside the output, which cf build empties: anything else that builds there leaves none.
    const stamp = join(dir, ".cloudflare/output/.githost-local-build");
    if (existsSync(stamp) && readFileSync(stamp, "utf8") === hash) continue;
    cfBuild(r, dir, "local");
    writeFileSync(stamp, hash);
  }
}

/**
 * Migrate each D1 a system Worker owns, as a deploy migrates it: a local D1 starts empty. Calls
 * `onApplied` with what each database applied, if anything.
 */
export async function migrateSystem(
  mf: Miniflare,
  onApplied: (what: string) => void = () => {},
): Promise<void> {
  for (const role of systemRoles()) {
    const dir = WORKERS.find((w) => w.role === role)?.dir ?? "";
    for (const d of RESOURCES[role]("local").d1) {
      const db = await mf.getD1Database(d.binding, `githost-${role}`);
      const from = join(ROOT, dir, d.migrationsDir);
      // Under load miniflare has failed an assertion partway (1 serve in 3 on a busy Mac, githost#646),
      // where the same SQL applies cleanly to plain SQLite. Each migration lands whole with its record,
      // so asking again goes on from the first one missing; SQL that's truly wrong fails again.
      const applied = await applyD1Migrations(db, from).catch(
        async (error: unknown) => {
          onApplied(
            `${role}'s ${d.binding}: trying again after ${String(error).slice(0, 200)}`,
          );
          return await applyD1Migrations(db, from);
        },
      );
      if (applied.length > 0)
        onApplied(`${role}'s ${d.binding}: applied ${applied.join(", ")}`);
    }
  }
}

export interface SystemOptions {
  /** Where the Workers' Build Outputs are (scripts/prebuild.ts's directory); the checkout when absent. */
  readonly from?: string | undefined;
  /** The acceptance interface's admin token (api's ACCEPTANCE_TOKEN); "" refuses every call. */
  readonly acceptanceToken: string;
  /** This run's key material; fresh when absent. */
  readonly keys?: KeySet | undefined;
  /** serve's own values, by Worker, for secrets or vars that Worker declares (ENGINE_URL, ports). */
  readonly vars?:
    | Partial<Record<Role, Readonly<Record<string, string>>>>
    | undefined;
}

/** One Worker's secrets and vars for this run: what its resources.ts declares, filled in. */
export function textFor(
  role: Role,
  keys: KeySet,
  o: SystemOptions,
): Record<string, string> {
  const r = RESOURCES[role]("local");
  const out: Record<string, string> = {};
  for (const name of r.secrets)
    out[name] =
      name === "ACCEPTANCE_TOKEN"
        ? o.acceptanceToken
        : (keyFor(keys, role, name) ?? "");
  for (const name of Object.keys(r.vars)) {
    const k = keyFor(keys, role, name);
    if (k !== undefined) out[name] = k;
  }
  for (const [name, value] of Object.entries(o.vars?.[role] ?? {})) {
    if (!(name in r.vars) && !r.secrets.includes(name))
      throw new Error(
        `serve sets ${name} on ${role}, which apps/${role}/resources.ts doesn't declare`,
      );
    out[name] = value;
  }
  return out;
}

/**
 * The system's Projects for startWorkers, web first: each Worker's Build Output, its text, and its
 * routes on the one local host.
 */
export function systemProjects(o: SystemOptions): Project[] {
  const keys = o.keys ?? makeKeys();
  return systemRoles().map((role) => {
    const w = WORKERS.find((x) => x.role === role);
    if (w === undefined) throw new Error(`no Worker ${role}`);
    return {
      dir: join(o.from ?? ROOT, w.dir),
      text: textFor(role, keys, o),
      routes: localRoutes(w),
    };
  });
}
