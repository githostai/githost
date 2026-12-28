#!/usr/bin/env node
// `pnpm selfhost`: build githost's nine Workers (config/workers.ts), upload them to the operator's Cloudflare
// account as one instance under one hostname, and check that it answers. It only goes forward: a deploy that
// breaks something is mended by the next. A new prefix is a new instance; `--remove` takes one down whole.
//
//   node scripts/selfhost-system.ts --host githost.ai --prefix gh [--env prod]
//          [--config githost.config.jsonc] [--secrets-dir DIR] [--acceptance]
//          [--new-signing-keys | --keep-live [--keep-images [--new-images KEY,…]]]
//          [--saved-keys-from DIR]
//   node scripts/selfhost-system.ts --remove --host githost.ai --prefix gh [--confirm gh]
//   node scripts/selfhost-system.ts --host <address> --prefix new --take-address-from old [--confirm old] [--undo]
//
// In order:
//   1. the account: the one holding the host's zone, through cf's `githost` profile
//   2. resources, from every Worker's resources.ts in production: D1, R2, KV, queues (and dead-letter
//      queues), the containers' images (pinned by digest; one the account's registry doesn't hold is
//      built here with Docker and pushed)
//   3. secrets: the key set (config/keys.ts) and the instance's own values, kept in the secrets
//      folder before anything uploads them (githost-system.<env>.env); the sign-in providers from
//      githost-auth.<env>.env, and Stripe's two secrets from the same file when it has them
//      (billing stays off without); R2's S3 credentials, a bucket-scoped API token
//   4. the instance file (scripts/selfhost/instance.ts `workers`): each Worker's name, resources
//      resolved, vars and host (web: the host and www; api: api.<host>; mcp: mcp.<host>, which sends
//      everything to <host>/mcp)
//   5. build the wasm and every Worker, all before anything is uploaded; then the databases' migrations;
//      then the uploads, leaves first by the production bindings (config/workers.ts), each with its
//      secrets. One that fails stops the deploy. After each, whether sign-in works (scripts/selfhost/sign-in.ts)
//   6. which commit each Worker serves (scripts/selfhost/serving.ts)
//
// Durable Objects take up to five minutes after an upload to move to the new code, so for that long both
// versions answer, and they have to understand each other.
//
// --keep-disks leaves deleted codespaces' disks where they are this time (scripts/selfhost/remove-disks.ts).
// --keep-live deploys over a live instance without the secrets folder (scripts/selfhost/keep-live.ts): each
// Worker's vars from its live version, its secrets declared and kept where they are, nothing that needs a
// secret made. --keep-images keeps the live Container images, so only Workers change, except those
// --new-images names, which take this commit's from the registry.
// --new-signing-keys replaces every key the Workers sign their calls with, for one that leaked
// (docs/selfhost/deploy.md).
// --saved-keys-from takes what opens people's saved keys from another instance's secrets folder, on the first
// deploy of one its backup is going to be restored onto.
// --take-address-from gives the instance another's address (scripts/selfhost/take-address.ts).
// --remove lists the instance's Workers and resources, and with --confirm <prefix> deletes them
// (scripts/selfhost/remove.ts).
// --include <names> uses, or with --remove deletes, what's under those names though it doesn't look like githost's
// (scripts/selfhost/taken.ts).
// Secret values are never printed. Node built-ins and the repository's own modules only.
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { RESOURCES } from "../config/all-resources.ts";
import {
  keyFor,
  makeKeys,
  withNewSigningKeys,
  withSavedKeysOf,
  type KeySet,
} from "../config/keys.ts";
import {
  secretProblems,
  type WorkerInstance,
  type WorkerResources,
} from "../config/resources.ts";
import { OWN } from "../apps/auth/src/release/release.ts";
import {
  COMMIT_VAR,
  RELEASE_VAR,
  DEPLOYED,
  type Role,
} from "../config/workers.ts";
import {
  against,
  deployOrder,
  uploads,
  WITHOUT_AGAINST_ENV,
} from "./selfhost/order.ts";
import { buildWasm, lock, webOutput } from "./build.ts";
import { buildAndPush } from "./selfhost/build-image.ts";
import {
  authProfile,
  isNotFound,
  jsonOf,
  realCf,
  said,
  type Cf,
  type CfResult,
  type Deploy,
  type RunOptions,
} from "./selfhost/cf.ts";
import { loadConfig, validHost } from "./selfhost/config.ts";
import { addressProblemsNow } from "./selfhost/dns.ts";
import { quietWorkers, unpause } from "./selfhost/quiet.ts";
import {
  forgetMove,
  hostnamesOf,
  moveNotes,
  moveProblems,
  readMove,
  takeAddress,
  undoTakeAddress,
  waitingToBePublic,
  whoAnswers,
  writeMove,
  type MoveOf,
  type MovePorts,
} from "./selfhost/take-address.ts";
import { parsePlans } from "../packages/lib/src/plan-config.ts";
import { deployInOrder } from "./selfhost/deploy-in-order.ts";
import {
  REPO_VAR,
  TOKEN_VAR,
  deployName,
  endDeployment,
  recordingFrom,
  startDeployment,
  type Recording,
  type Started,
} from "./selfhost/deployment.ts";
import {
  askSignIn,
  checkSignedIn,
  pickRepo,
  gitToken,
  type Checked,
} from "./selfhost/sign-in.ts";
import { keepOldScripts } from "./selfhost/old-scripts.ts";
import { isLive, readServing, servingProblems } from "./selfhost/serving.ts";
import {
  keptSecrets,
  readLiveVersion,
  type Live,
} from "./selfhost/keep-live.ts";
import {
  listAll,
  LISTINGS,
  removeInstance,
  type Removal,
} from "./selfhost/remove.ts";
import {
  baseDigest,
  imageTag,
  newestBuilt,
  onBase,
  registry,
  root,
} from "./selfhost/images.ts";
import { prepareImages, type ToPrepare } from "./selfhost/prepare-images.ts";
import {
  filesIn,
  included,
  includeFlag,
  takenLines,
  takenNames,
} from "./selfhost/taken.ts";
import { removeForgotten } from "./selfhost/remove-disks.ts";
import { INSTANCE_ENV, type Instance } from "./selfhost/instance.ts";
import { BROWSER_CHECK, browserCheckChange } from "./selfhost/scripted.ts";
import { zoneOf, type Zone } from "./selfhost/zone.ts";
import {
  defaultSecretsDir,
  envFileName,
  inside,
  providerCredentials,
  readEnvFile,
  refreshReadme,
  stripeCredentials,
  writeEnvFile,
  type SecretsEnv,
} from "./selfhost/secrets.ts";

const { values: flags } = parseArgs({
  options: {
    host: { type: "string" },
    prefix: { type: "string" },
    env: { type: "string", default: "prod" },
    config: { type: "string", default: join(root, "githost.config.jsonc") },
    "secrets-dir": { type: "string" },
    acceptance: { type: "boolean", default: false },
    "new-signing-keys": { type: "boolean", default: false },
    remove: { type: "boolean", default: false },
    confirm: { type: "string" },
    include: { type: "string" },
    "keep-live": { type: "boolean", default: false },
    "keep-images": { type: "boolean", default: false },
    "new-images": { type: "string" },
    "keep-disks": { type: "boolean", default: false },
    "saved-keys-from": { type: "string" },
    "take-address-from": { type: "string" },
    undo: { type: "boolean", default: false },
  },
});

/** An R2 lifecycle rule, in the API's shape. */
interface LifecycleRule {
  id: string;
  enabled: boolean;
  conditions: { prefix: string };
  deleteObjectsTransition?: { condition: { type: "Age"; maxAge: number } };
  abortMultipartUploadsTransition?: {
    condition: { type: "Age"; maxAge: number };
  };
}
/** A rule that deletes objects under `prefix` once they're `maxAge` seconds old. */
const expire = (id: string, prefix: string, maxAge: number): LifecycleRule => ({
  id,
  enabled: true,
  conditions: { prefix },
  deleteObjectsTransition: { condition: { type: "Age", maxAge } },
});
/** A rule that aborts multipart uploads left incomplete for `maxAge` seconds. */
const abortMultipart = (id: string, maxAge: number): LifecycleRule => ({
  id,
  enabled: true,
  conditions: { prefix: "" },
  abortMultipartUploadsTransition: { condition: { type: "Age", maxAge } },
});

const say = (s = "") => process.stdout.write(`${s}\n`);
/** The step under way, which a failure's record names. */
let stepNow = "";
const step = (s: string) => {
  stepNow = s;
  say(`\n▸ ${s}`);
};
/** Once this deploy's record has started (scripts/selfhost/deployment.ts), how it records a failure. */
let recordFailure: ((msg: string) => void) | undefined;
const fail: (msg: string) => never = (msg) => {
  process.stderr.write(`\n✗ ${msg}\n`);
  recordFailure?.(msg);
  process.exit(1);
};

const host = (flags.host ?? "").toLowerCase();
if (!validHost(host)) fail("--host <hostname> names the instance.");
const prefix = flags.prefix ?? "";
if (!/^[a-z][a-z0-9-]{0,20}$/.test(prefix))
  fail("--prefix <name>: lowercase letters, digits and dashes.");

/** The zone that holds the host, asked of cf before there's an account to ask in. */
async function zoneFound(cf: Cf): Promise<Zone> {
  const zone = await zoneOf(host, (name) =>
    cf
      .run(["zones", "list", "--name", name])
      .then((r) =>
        r.code === 0
          ? jsonOf<Zone[]>(r, "cf zones list")
          : fail(`cf zones list failed:\n${said(r)}`),
      ),
  );
  return (
    zone ??
    fail(
      `cf's profile (${authProfile()}) reaches no zone that holds ${host}, so it can't tell which account ${prefix} is in`,
    )
  );
}

// --remove: the instance down whole (scripts/selfhost/remove.ts). It needs no secrets or settings,
// only the account, which it finds as a deploy does, through the host's zone.
// Everything it removes is the account's, none the zone's.
if (flags.remove) {
  const remove = flags.confirm === prefix;
  if (flags.confirm !== undefined && !remove)
    fail(
      `--confirm names the prefix being removed: --confirm ${prefix}. It was ${flags.confirm}.`,
    );
  const cf = realCf();
  cf.setAccount((await zoneFound(cf)).account.id);
  step(
    remove
      ? `Removing the instance with prefix ${prefix}`
      : `What the instance with prefix ${prefix} has`,
  );
  // Before anything is touched, whether this is a githost at all: its names may be on somebody's own things.
  const unknown = await takenNames(prefix, (args) => cf.run(args)).catch(
    (e: unknown) => fail((e as Error).message),
  );
  const include = included(flags.include);
  const unnamed = unknown.filter((t) => !include.has(t.name));
  if (remove && unnamed.length > 0)
    fail(
      `nothing was removed. No githost database is there under the prefix ${prefix}, so these may not be githost's:\n${takenLines(unnamed)}\nTo delete them all the same, with no way back, name them too:\n  pnpm selfhost --remove --host ${host} --prefix ${prefix} --confirm ${prefix} ${includeFlag(unknown)}`,
    );
  // Two Workers bound to each other can't be deleted, either one first ([10142]). The delete's force flag says it
  // deletes despite bindings; as well as that, a Worker with an edge against the order goes up again without it
  // first (scripts/selfhost/order.ts), built from the instance file the last deploy from this checkout wrote.
  if (remove)
    for (const { role, to } of against()) {
      const name = `${prefix}-${role}`;
      const target = `${prefix}-${to}`;
      const [here, there] = await Promise.all([
        isLive((a) => cf.run(a), name).catch(() => false),
        isLive((a) => cf.run(a), target).catch(() => false),
      ]);
      if (!here || !there) continue;
      const file = join(
        root,
        ".cloudflare/selfhost-system",
        host,
        "instance.json",
      );
      if (!existsSync(file)) {
        say(
          `  !! ${name} binds ${target}, which binds it, and this checkout has no instance file from a deploy of ${host} to rebuild ${name} without that binding: relying on the delete's force flag`,
        );
        continue;
      }
      const dir = join(root, DEPLOYED.find((w) => w.role === role)!.dir);
      const built = await cf.run(["build", "--mode", "production"], {
        cwd: dir,
        env: { [INSTANCE_ENV]: file, [WITHOUT_AGAINST_ENV]: "1" },
      });
      const up =
        built.code === 0
          ? await cf.deploy({
              dir,
              worker: name,
              instance: file,
              prebuilt: true,
            })
          : built;
      say(
        up.code === 0
          ? `  ${name}: up again without its binding to ${target}, so either can be deleted`
          : `  !! ${name} couldn't go up again without its binding to ${target}: relying on the delete's force flag\n     ${said(up).split("\n")[0] ?? ""}`,
      );
    }
  let removal: Removal;
  try {
    removal = await removeInstance(prefix, remove, {
      run: (args) => cf.run(args),
      say,
      holds: (bucket) => filesIn((args) => cf.run(args), bucket),
    });
  } catch (e) {
    fail((e as Error).message);
  }
  if (removal.others.length > 0)
    say(
      `  left in place, no names a deploy with prefix ${prefix} makes:\n    ${removal.others.join("\n    ")}`,
    );
  if (removal.unread.length > 0)
    say(
      `  !! unread, so neither listed nor removed: ${removal.unread.join("; ")}\n  !! delete ${prefix}'s of them with a profile that can read them`,
    );
  if (!remove) {
    if (unknown.length > 0)
      say(
        `\n  !! No githost database is there under this prefix, so these may not be githost's:\n${takenLines(unknown).replace(/^/gm, "  ")}`,
      );
    say(
      removal.left.length === 0
        ? "\n  nothing to remove"
        : `\n  nothing was removed. To delete all of it, every repository, account and file included, with no way back:\n    pnpm selfhost --remove --host ${host} --prefix ${prefix} --confirm ${prefix}${unknown.length > 0 ? ` ${includeFlag(unknown)}` : ""}`,
    );
    process.exit(0);
  }
  if (removal.left.length > 0)
    fail(
      `these are still there; run the same command again:\n  ${removal.left.join("\n  ")}`,
    );
  step("Removed");
  say(
    `  ${prefix}'s Workers, domains and resources are gone. The secrets folder's files for it are yours to delete once nothing needs what they open; the container images stay, shared by the account's instances.`,
  );
  process.exit(0);
}
const env = flags.env as SecretsEnv;
if (!["prod", "staging"].includes(env)) fail("--env is prod or staging.");
const cfg = loadConfig(flags.config);
if ((cfg.vars?.["APPS_DOMAIN"] ?? "") !== "")
  fail(
    "APPS_DOMAIN: a deploy can't serve apps from agents' machines yet (githost/program#474). Take it out of the config's vars.",
  );

/** githost's resource names are `githost-<x>`; this instance's are `<prefix>-<x>`. */
const rn = (name: string): string =>
  name.startsWith("githost-") ? `${prefix}-${name.slice(8)}` : name;
const workerName = (role: Role) => `${prefix}-${role}`;
/** A new instance's keys, with what opens another's saved keys when --saved-keys-from names it. */
function keysFor(instance: string, kept: KeySet | undefined): KeySet {
  const keys = makeKeys(instance);
  const dir = flags["saved-keys-from"];
  if (dir === undefined) return keys;
  const file = join(resolve(dir), envFileName("system", env));
  const other = readEnvFile(file).KEYSET;
  if (other === undefined) fail(`${file} has no instance's keys.`);
  const theirs = JSON.parse(other) as KeySet;
  // Both call their key k1, so taking the other's later would leave what's saved here already shut for good.
  if (
    kept !== undefined &&
    kept.shared.KEYS_PRIVATE_KEYS !== theirs.shared.KEYS_PRIVATE_KEYS
  )
    fail(
      "--saved-keys-from is for an instance's first deploy: this one has made its own key, and what's saved with it couldn't be opened with another.",
    );
  say(`  what opens saved keys: taken from ${dir}`);
  return withSavedKeysOf(keys, theirs);
}
/** This checkout's commit, as each uploaded version's tag carries it. */
function headCommit(): string {
  const at = (args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  return `${at(["rev-parse", "--short=12", "HEAD"])}${at(["status", "--porcelain"]) !== "" ? "-dirty" : ""}`;
}
/**
 * The release this checkout is, or "" where it's anything else: the newest one releases.json lists, when the
 * commit that listed it is the one checked out. A shallow clone can't say which commit that was.
 */
function releaseHere(): string {
  const at = (args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  if (
    at(["rev-parse", "--is-shallow-repository"]) !== "false" ||
    at(["status", "--porcelain"]) !== "" ||
    at(["log", "-1", "--format=%H", "--", "releases.json"]) !==
      at(["rev-parse", "HEAD"])
  )
    return "";
  return OWN[0]?.version ?? "";
}
const HOSTS: Partial<Record<Role, string>> = {
  web: host,
  api: `api.${host}`,
  mcp: `mcp.${host}`,
};

const secretsDir = resolve(flags["secrets-dir"] ?? defaultSecretsDir());
if (inside(secretsDir, root))
  fail(`--secrets-dir ${secretsDir} is inside the checkout.`);
const keptFile = join(secretsDir, envFileName("system", env));
const authFile = join(secretsDir, envFileName("auth", env));

// --take-address-from: the instance gets another's address (scripts/selfhost/take-address.ts).
if (flags.undo && flags["take-address-from"] === undefined)
  fail("--undo goes with --take-address-from.");
if (flags["take-address-from"] !== undefined) {
  await moveHere(flags["take-address-from"]);
  process.exit(0);
}

async function moveHere(from: string): Promise<void> {
  if (!/^[a-z][a-z0-9-]{0,20}$/.test(from) || from === prefix)
    fail(
      "--take-address-from <prefix>: the instance that has the address now.",
    );
  if (flags.confirm !== undefined && flags.confirm !== from)
    fail(
      `--confirm names the instance that stops: --confirm ${from}. It was ${flags.confirm}.`,
    );
  const before = readMove(secretsDir);
  if (
    before !== undefined &&
    (before.address !== host || before.from !== from || before.to !== prefix)
  )
    fail(
      `${secretsDir} has a move of ${before.address} from ${before.from} to ${before.to}, stage ${before.stage}: give that one's --host, --prefix and --take-address-from.`,
    );
  const own =
    before?.own ??
    readEnvFile(keptFile).HOST ??
    fail(
      `${keptFile} names no address for ${prefix}: deploy it first, and restore onto it.`,
    );
  const cf = realCf();
  const zone = await zoneFound(cf);
  cf.setAccount(zone.account.id);
  const m: MoveOf = {
    address: host,
    own,
    from,
    to: prefix,
    zone: zone.name,
    commit: headCommit(),
  };
  // The restored instance's own: nobody's token for the old address came back with a backup.
  const token = gitToken(own);
  const ports: MovePorts = {
    run: (args, opts) => cf.run(args, opts),
    say,
    now: Date.now,
    fetch,
    sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
    load: () => readMove(secretsDir),
    save: (move) => {
      writeMove(secretsDir, move);
    },
    setOwn: (h) => {
      writeEnvFile(keptFile, { HOST: h });
    },
    deploy: () =>
      new Promise((done, refuse) => {
        const child = spawn(
          process.execPath,
          [
            import.meta.filename,
            ...["--host", host, "--prefix", prefix, "--env", env],
            ...["--config", flags.config, "--secrets-dir", secretsDir],
            ...(flags.acceptance ? ["--acceptance"] : []),
          ],
          { stdio: "inherit" },
        );
        child.on("error", refuse);
        child.on("close", done);
      }),
    signIn: (h) =>
      token === undefined
        ? Promise.resolve(undefined)
        : checkSignedIn(h, token, undefined),
    api: async (path) => {
      if (token === undefined) return undefined;
      const r = await fetch(`https://${own}${path}`, {
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json",
        },
        signal: AbortSignal.timeout(20_000),
      });
      return r.ok ? await r.json() : undefined;
    },
  };
  const command = `pnpm selfhost --host ${host} --prefix ${prefix} --take-address-from ${from}`;
  const more = "with the same --config, --secrets-dir and --env";
  try {
    if (flags.undo) {
      if (before === undefined || before.stage === "undone")
        fail(`${secretsDir} has no move of ${host} to undo.`);
      if (flags.confirm === undefined) {
        say(
          `\n  Nothing has changed. This would quiet ${prefix}, give ${host} back to ${from}, and start ${from} as it was. What people did on ${prefix} at ${host} stays on ${prefix}.\n  To do it, ${more}:\n    ${command} --undo --confirm ${from}`,
        );
        return;
      }
      await undoTakeAddress(m, ports);
      step("Undone");
      // Stopped while only the old one was being quieted: the new one never stopped working.
      if (before.stage === "quieting") {
        forgetMove(secretsDir);
        say(`  ${from} has ${host} again, and ${prefix} is as it was.`);
        return;
      }
      say(
        `  ${from} has ${host} again. ${prefix} is quiet, with all its data. To look at it again, deploy it at its own address:\n    pnpm selfhost --host ${own} --prefix ${prefix}`,
      );
      return;
    }
    if (before === undefined) {
      step(`Giving ${host} to ${prefix}: what's there now`);
      const problems = await moveProblems(m, ports);
      if (problems.length > 0)
        fail(`${host} can't move yet:\n  ${problems.join("\n  ")}`);
      for (const line of (await whoAnswers(host, ports)).lines)
        say(`  ${line}`);
      step("What would change");
      for (const note of moveNotes(m, await waitingToBePublic(ports.api)))
        say(`  - ${note}`);
    } else say(`\n  A move of ${host} stopped here, at stage ${before.stage}.`);
    if (flags.confirm === undefined) {
      say(
        `\n  Nothing has changed. To ${before === undefined ? "do it" : "carry on"}, ${more}:\n    ${command} --confirm ${from}`,
      );
      return;
    }
    await takeAddress(m, ports);
    step("Moved");
    say(
      `  ${prefix} has ${host}. ${from} is quiet and has no address, and its data is as it was. Keep it until you're sure. Then, to delete it:\n    pnpm selfhost --remove --host ${host} --prefix ${from}\n  To go back instead:\n    ${command} --undo`,
    );
  } catch (e) {
    const at = readMove(secretsDir);
    if (at === undefined)
      fail(`${(e as Error).message}\n  Nothing has changed.`);
    const now = await whoAnswers(host, ports).then(
      (w) => w.lines,
      (x: unknown) => [`couldn't ask who answers: ${(x as Error).message}`],
    );
    fail(
      [
        (e as Error).message,
        "",
        `It stopped at stage ${at.stage}. What's at ${host} now:`,
        ...now.map((line) => `  ${line}`),
        "",
        at.stage === "undoing"
          ? `To finish going back, ${more}:`
          : `To carry on, ${more}:`,
        `  ${command} --confirm ${from}${at.stage === "undoing" ? " --undo" : ""}`,
        ...(at.stage === "undoing"
          ? []
          : ["Or to go back:", `  ${command} --confirm ${from} --undo`]),
      ].join("\n"),
    );
  }
}

// A move written down in the secrets folder is the only thing that lets a deploy take another instance's
// address, and until it's finished no other deploy of this one goes ahead.
const move = readMove(secretsDir);
const moving = move?.stage === "moving" && move.address === host;
if (
  move !== undefined &&
  !moving &&
  move.stage !== "moved" &&
  move.stage !== "undone"
)
  fail(
    `${prefix} is in the middle of a move to ${move.address}, at stage ${move.stage}: finish it or undo it first (--take-address-from ${move.from}).`,
  );

const keepLive = flags["keep-live"];
if (flags["saved-keys-from"] !== undefined && keepLive)
  fail("--saved-keys-from is for a first deploy, and --keep-live isn't one.");
if (flags["keep-images"] && !keepLive)
  fail("--keep-images goes with --keep-live.");
if (keepLive && flags["new-signing-keys"])
  fail(
    "--new-signing-keys makes keys, and --keep-live keeps the live ones: deploy from the secrets folder.",
  );
// Read before anything is created: an instance with no way to sign in can't be claimed. A deploy
// that keeps what's live keeps its providers too, from their vars and secrets there.
const creds = keepLive ? { on: [] } : providerCredentials(authFile);
if ("error" in creds) fail(creds.error);
if (!keepLive && creds.on.length === 0)
  fail(
    `no sign-in provider: put one's client id and secret in ${authFile} (GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET, say; docs/selfhost/signin.md), then rerun.`,
  );
// Stripe's secrets ride in the same file: auth declares them, and a half pair is refused here, before
// anything is made, rather than deployed as billing that can never turn on.
const stripe = keepLive ? { values: {} } : stripeCredentials(authFile);
if ("error" in stripe) fail(stripe.error);
/** The providers' settings that aren't credentials, as auth's vars (githost.config.jsonc, `signin`). */
const signinVars: Record<string, string> = {};
if (cfg.signin?.github?.url !== undefined)
  signinVars.AUTH_GITHUB_URL = cfg.signin.github.url;
if (creds.on.some((c) => c.keys.id === "oidc")) {
  const { issuer = "", name = "" } = cfg.signin?.oidc ?? {};
  if (issuer === "")
    fail(
      `OIDC sign-in needs its issuer: "signin": { "oidc": { "issuer": "https://…", "name": "…" } } in ${flags.config}.`,
    );
  signinVars.AUTH_OIDC_ISSUER = issuer;
  signinVars.AUTH_OIDC_NAME = name;
}

// ---- The record ----

// From here the deploy changes things, so here it's recorded as a deployment, if it's asked to be
// (scripts/selfhost/deployment.ts). Nothing about the record stops the deploy.
const recording = recordingFrom(process.env);
const recorded = await (async (): Promise<
  { recording: Recording; started: Started; sha: string } | undefined
> => {
  if (recording === undefined) {
    say(
      `  not recorded as a deployment (${REPO_VAR} and ${TOKEN_VAR} would say where)`,
    );
    return undefined;
  }
  if (typeof recording === "string") {
    say(`  !! not recorded as a deployment: ${recording}`);
    return undefined;
  }
  const at = (args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  const sha = at(["rev-parse", "HEAD"]);
  const started = await startDeployment(recording, {
    sha,
    host,
    dirty: at(["status", "--porcelain"]) !== "",
    workers: deployOrder().map(workerName),
  });
  if (typeof started === "string") {
    say(`  !! not recorded as a deployment on ${recording.repo}: ${started}`);
    return undefined;
  }
  say(`  recorded as a deployment on ${recording.repo}`);
  return { recording, started, sha };
})();
/** Record how the deploy ended, saying only what went wrong. */
const recordEnd = (state: "success" | "failure", description: string) => {
  if (recorded === undefined) return;
  const problem = endDeployment(recorded.recording, recorded.started, {
    state,
    sha: recorded.sha,
    host,
    description: `${deployName(recorded.recording, recorded.sha)}: ${description}`,
  });
  if (problem !== undefined)
    process.stderr.write(`  !! ${recorded.recording.repo}: ${problem}\n`);
};
recordFailure = (msg) =>
  recordEnd(
    "failure",
    // The message's first line: what follows is often a tool's output, which reads as noise there.
    `failed at ${stepNow === "" ? "the start" : stepNow}: ${(msg.split("\n")[0] ?? "").trim().replace(/:$/, "")}`,
  );

// ---- 1. Account ----

step("Cloudflare account");
const cf = realCf();
const run = (args: string[], opts?: RunOptions): Promise<CfResult> =>
  cf.run(args, opts);
const must = async (args: string[], opts?: RunOptions): Promise<CfResult> => {
  const r = await run(args, opts);
  if (r.code !== 0) fail(`cf ${args.join(" ")} failed:\n${said(r)}`);
  return r;
};
const mustJson = async <T>(args: string[]): Promise<T> =>
  jsonOf<T>(await must(args), `cf ${args.join(" ")}`);
const zone: Zone =
  (await zoneOf(host, (name) =>
    mustJson<Zone[]>(["zones", "list", "--name", name]),
  )) ??
  fail(
    `cf's profile (${authProfile()}) reaches no zone that holds ${host}. Add the domain to your Cloudflare account, or sign the profile in to the account that has it: cf auth create ${authProfile()}`,
  );
const zoneName = zone.name;
const accountId = zone.account.id;
if (cfg.accountId !== undefined && cfg.accountId !== accountId)
  fail(
    `${relative(root, flags.config)} names another account than the one holding ${zoneName}.`,
  );
cf.setAccount(accountId);
say(`  the account holding ${zoneName}; instance ${host}, prefix ${prefix}`);

// The address, before anything is made or changed, on every deploy (scripts/selfhost/dns.ts).
{
  const problems = await addressProblemsNow(run, zoneName, hostnamesOf(host), {
    web: workerName("web"),
    all: DEPLOYED.map((w) => workerName(w.role)),
    ...(moving
      ? { takingFrom: DEPLOYED.map((w) => `${move.from}-${w.role}`) }
      : {}),
  }).catch((e: unknown) => fail((e as Error).message));
  if (problems.length > 0)
    fail(
      `prefix ${prefix} can't have ${host}:\n  ${problems.join("\n  ")}\nCheck --host and --prefix. If a DNS record is in the way and nothing needs it, delete it in the Cloudflare dashboard (${zoneName} › DNS › Records) and rerun.`,
    );
}

// Its names, too: what the account has under them already, and isn't a githost's, may be somebody's own.
{
  const taken = await takenNames(prefix, run).catch((e: unknown) =>
    fail((e as Error).message),
  );
  const include = included(flags.include);
  // A trial's sign-in provider goes up before its githost (scripts/trial/up.ts), and no deploy uses its name.
  const theirs = taken.filter(
    (t) => t.kind !== "Worker" || t.name !== `${prefix}-signin`,
  );
  const unnamed = theirs.filter((t) => !include.has(t.name));
  if (unnamed.length > 0)
    fail(
      `prefix ${prefix} is in use in this account, and not by a githost:\n${takenLines(unnamed)}\nNothing in the account has been changed. Take another --prefix, and all of it stays as it is.\nOr, if githost may have them, run the same command with ${includeFlag(theirs)}. githost then writes into them and deletes old files there, and removing this instance deletes them.`,
    );
}

// An instance whose address is being given away is quiet, and the move is written down only in the other's
// secrets folder. Deploying it would start it working again beside the other. Only one put back by an undo is
// deployed while quiet, whole: --keep-live would take its settings from the quiet version, which has none.
{
  const quiet = await quietWorkers(prefix, run).catch((e: unknown) =>
    fail((e as Error).message),
  );
  if (quiet.length > 0 && (move?.stage !== "undone" || keepLive))
    fail(
      move?.stage === "undone"
        ? `${prefix} has been quiet since its move was undone, so nothing live has its settings: deploy it without --keep-live.`
        : `${quiet.join(", ")} ${quiet.length === 1 ? "is" : "are"} quiet, because ${prefix}'s address was given to another instance or is about to be. To start ${prefix} again, undo that move (--take-address-from ${prefix} --undo, with the other instance's --prefix and --secrets-dir).`,
    );
}

// Scripted clients (scripts/selfhost/scripted.ts): the zone's Browser Integrity Check refuses some of
// them before githost sees the request, so it's turned off, every deploy, so nothing undoes it.
{
  const setting = await mustJson<{ value?: unknown }>([
    "zones",
    "settings",
    "get",
    BROWSER_CHECK,
    "--zone",
    zone.id,
  ]);
  const change = browserCheckChange(setting.value);
  if (change === null) say(`  ${zoneName}'s Browser Integrity Check: off`);
  else {
    await must([
      "zones",
      "settings",
      "edit",
      BROWSER_CHECK,
      "--zone",
      zone.id,
      "--body",
      JSON.stringify({ value: change }),
    ]);
    say(
      `  turned off ${zoneName}'s Browser Integrity Check (it refused scripted clients)`,
    );
  }
}

// --keep-live: what each Worker serves now, read before anything is made, so a Worker that isn't live
// stops the deploy here (scripts/selfhost/keep-live.ts).
const liveNow = new Map<Role, Live>();
if (keepLive) {
  step("What's live (--keep-live)");
  const notLive: string[] = [];
  for (const w of DEPLOYED) {
    const live = await readLiveVersion(run, workerName(w.role));
    if (typeof live === "string") {
      notLive.push(live);
    } else {
      liveNow.set(w.role, live);
      say(
        `  ${live.worker}: ${Object.keys(live.vars).length} vars, ${live.secrets.size} secrets kept${Object.keys(live.images).length > 0 ? `, images ${Object.keys(live.images).join(", ")}` : ""}`,
      );
    }
  }
  if (notLive.length > 0)
    fail(
      `--keep-live deploys over a live instance, wholly on one version, and:\n  ${notLive.join("\n  ")}`,
    );
}

const created: string[] = [];
const create = async (what: string, args: string[]): Promise<CfResult> => {
  const r = await must(args);
  created.push(what);
  say(`  created ${what}`);
  return r;
};

// ---- 2. Resources ----

const prod: Record<Role, WorkerResources> = Object.fromEntries(
  DEPLOYED.map((w) => [w.role, RESOURCES[w.role]("production")]),
) as Record<Role, WorkerResources>;
const roleDir = (role: Role) =>
  join(root, DEPLOYED.find((w) => w.role === role)!.dir);

step("D1 databases");
const d1Ids: Record<string, string> = {};
const d1s: {
  role: Role;
  name: string;
  migrations: string;
  replicated: boolean;
}[] = [];
for (const w of DEPLOYED)
  for (const d of prod[w.role].d1)
    d1s.push({
      role: w.role,
      name: rn(d.name),
      migrations: resolve(roleDir(w.role), d.migrationsDir),
      replicated: d.replicated === true,
    });
// A first deploy has no database yet.
const anyD1 = d1s[0]?.name ?? fail("no Worker declares a database");
const first = !(
  await mustJson<{ name: string }[]>(["d1", "list", "--name", anyD1])
).some((x) => x.name === anyD1);
if (first && keepLive)
  fail(
    `--keep-live: ${host} has no database ${anyD1}, so there's nothing live to keep.`,
  );
for (const d of d1s) {
  const have = (
    await mustJson<{ uuid: string; name: string }[]>([
      "d1",
      "list",
      "--name",
      d.name,
    ])
  ).find((x) => x.name === d.name);
  if (have !== undefined) {
    d1Ids[d.name] = have.uuid;
    say(`  ${d.name} (${d.role}): exists`);
  } else {
    const r = await create(`D1 ${d.name}`, ["d1", "create", "--name", d.name]);
    d1Ids[d.name] = jsonOf<{ uuid: string }>(r, "cf d1 create").uuid;
  }
}
// Read replicas answer readers from near them. They cost nothing beyond the rows read, and turning them off takes
// up to a day, so a setting of false is applied on every deploy too, not only the one that changes it.
for (const d of d1s.filter((x) => x.replicated)) {
  const want = cfg.readReplicas === false ? "disabled" : "auto";
  const has = (
    await mustJson<{ read_replication?: { mode?: string } }>([
      "d1",
      "get",
      d1Ids[d.name]!,
    ])
  ).read_replication?.mode;
  if (has === want)
    say(`  ${d.name}: read replicas ${want === "auto" ? "on" : "off"}`);
  else {
    await must(["d1", "edit", d1Ids[d.name]!, "--read-replication-mode", want]);
    say(
      `  ${d.name}: read replicas turned ${want === "auto" ? "on" : "off (their replicas can take hours to go)"}`,
    );
  }
}

step("R2 buckets");
const buckets = [
  ...new Set(DEPLOYED.flatMap((w) => prod[w.role].r2.map((b) => rn(b.name)))),
];
for (const b of buckets) {
  const r = await run(["r2", "buckets", "get", b]);
  if (r.code === 0) say(`  ${b}: exists`);
  else if (isNotFound(r)) {
    await create(`R2 ${b}`, ["r2", "buckets", "create", "--name", b]);
  } else fail(`cf r2 buckets get ${b} failed:\n${said(r)}`);
}

// The packs bucket's lifecycle rules: the backstop for what githost writes and doesn't delete
// itself. The engine and the repository objects delete what they write once it's used, and abort
// the uploads they start; these catch what that misses, such as a deleted repository's uploads.
// The bucket's rules are one document, so read it, add or fix githost's own, and keep the rest.
const packsName = prod.engine.r2.find((b) => b.binding === "packs")?.name;
if (packsName !== undefined) {
  const bucket = rn(packsName);
  const day = 86400;
  const want: LifecycleRule[] = [
    // Archives the engine builds (apps/engine/src/packstore.ts), a cache it rebuilds, and an import's
    // object whose delete failed.
    expire("expire-fetch-tmp", "tmp/", 1 * day),
    // A clone's pack in parts (crates/engine flight.rs), deleted once its
    // followers are done, at most about 20 minutes on; a flight its engine's restart cut is never
    // deleted, so this takes it. A part past one request's body is a multipart upload: one a crash
    // left incomplete goes after a day too, not R2's seven (EngineDomain's owner aborts it at the
    // token's deadline first, src/uploads.ts).
    {
      ...expire("expire-flights", "flights/", 1 * day),
      abortMultipartUploadsTransition: {
        condition: { type: "Age", maxAge: 1 * day },
      },
    },
    // CI's logs, logs ZIPs, artifacts and caches (`ci/<repo>/…`) past the longest retention a
    // repository may set (MAX_RETENTION_DAYS, 90) that a missed sweep left behind. A cache entry
    // made longer ago than this goes too, used or not, and the next restore misses.
    expire("expire-ci", "ci/", 90 * day),
  ];
  const rules: LifecycleRule[] =
    (
      await mustJson<{ rules?: LifecycleRule[] }>([
        "r2",
        "buckets",
        "lifecycle",
        "get",
        bucket,
      ])
    ).rules ?? [];
  // Imports, restores, artifacts, caches and the engine upload in parts. Each upload's owner aborts
  // it once it fails or is abandoned (docs/contributing/storage.md); this rule is the backstop for an
  // abort R2 refused. Put one back if it's gone.
  if (
    !rules.some(
      (r) =>
        r.abortMultipartUploadsTransition !== undefined &&
        r.conditions.prefix === "",
    )
  )
    want.push(abortMultipart("abort-multipart", 7 * day));
  const same = (x: LifecycleRule, y: LifecycleRule) =>
    JSON.stringify(x) === JSON.stringify(y);
  const changed = want.filter(
    (w) => !rules.some((r) => r.id === w.id && same(r, w)),
  );
  if (changed.length === 0) say(`  ${bucket} lifecycle: as it should be`);
  else {
    const next = [
      ...rules.filter((r) => !want.some((w) => w.id === r.id)),
      ...want,
    ];
    await must([
      "r2",
      "buckets",
      "lifecycle",
      "replace",
      bucket,
      "--rules",
      JSON.stringify(next),
      "--force",
    ]);
    for (const w of changed) created.push(`R2 lifecycle ${w.id}`);
    say(`  ${bucket} lifecycle: set ${changed.map((w) => w.id).join(", ")}`);
  }
  say(
    "  rules: tmp/ after 1 day, ci/ after 90 days, incomplete multipart uploads after 7 days",
  );
}

step("KV namespaces");
const kvIds: Record<string, string> = {};
const haveKv = new Map<string, string>();
for (let page = 1; ; page++) {
  const batch = await mustJson<{ id: string; title: string }[]>([
    "kv",
    "namespaces",
    "list",
    "--page",
    String(page),
    "--per-page",
    "100",
  ]);
  for (const k of batch) haveKv.set(k.title, k.id);
  if (batch.length < 100) break;
}
for (const w of DEPLOYED)
  for (const k of prod[w.role].kv) {
    const name = rn(k.name);
    const have = haveKv.get(name);
    if (have !== undefined) {
      kvIds[name] = have;
      say(`  ${name}: exists`);
      continue;
    }
    const r = await create(`KV ${name}`, [
      "kv",
      "namespaces",
      "create",
      "--title",
      name,
    ]);
    kvIds[name] = jsonOf<{ id: string }>(r, "cf kv namespaces create").id;
  }

step("Queues");
const queueNames = new Set<string>();
for (const w of DEPLOYED) {
  const q = prod[w.role].queues;
  for (const p of q.producers) queueNames.add(rn(p.queue));
  for (const c of q.consumers) {
    queueNames.add(rn(c.queue));
    if (c.deadLetterQueue !== undefined) queueNames.add(rn(c.deadLetterQueue));
  }
}
const haveQueues = new Set<string>();
for (let page = 1; ; page++) {
  const batch = await mustJson<{ queue_name: string }[]>([
    "queues",
    "list",
    "--page",
    String(page),
    "--per-page",
    "100",
  ]);
  for (const q of batch) haveQueues.add(q.queue_name);
  if (batch.length < 100) break;
}
let queuesExisting = 0;
for (const q of [...queueNames].sort())
  if (haveQueues.has(q)) queuesExisting++;
  else await create(`queue ${q}`, ["queues", "create", "--queue-name", q]);
say(`  ${queueNames.size} queues; ${queuesExisting} existed`);

step(
  `Container images (pinned by digest${flags["keep-images"] ? "; the live ones, --keep-images" : ""})`,
);
const REG = "registry.cloudflare.com";
const images: Record<string, string> = {};
// --keep-images: each image a Worker runs live stays as it is, so only Workers change; an image no
// Worker runs yet (a Container this commit adds) comes from the registry as built by CI, never here.
const keepImages = flags["keep-images"];
/** --new-images a,b: with --keep-images, these keys take this commit's image from the registry. */
const newImages = new Set(
  (flags["new-images"] ?? "").split(",").filter((k) => k !== ""),
);
if (newImages.size > 0 && !keepImages)
  fail("--new-images names the images --keep-images doesn't keep.");
{
  const regCreds = await mustJson<{ username?: string; password: string }>([
    "containers",
    "registries",
    "credentials",
    "generate",
    REG,
    "--expiration-minutes",
    "60",
    "--permissions",
    "pull",
    ...(keepImages ? [] : ["--permissions", "push"]),
  ]);
  const reg = registry(`https://${REG}`, {
    auth: { basic: `${regCreds.username ?? "v1"}:${regCreds.password}` },
  });
  for (const w of DEPLOYED)
    for (const c of prod[w.role].containers) {
      const live = liveNow.get(w.role)?.images[c.key];
      if (keepImages && live !== undefined && !newImages.has(c.key)) {
        images[c.key] = live;
        say(`  ${c.key}: kept, @${live.split("@")[1]?.slice(0, 19) ?? live}…`);
        continue;
      }
      const dockerfile = relative(root, resolve(roleDir(w.role), c.dockerfile));
      const tag = imageTag(dockerfile, root, c.target);
      const repo = `${accountId}/githost-${c.key}`;
      // A stage on a moving base (a devcontainer image): this commit's layer on a base, tagged with both
      // (images.ts onBase, as CI's images.yml names it), so its githost-runner is this deploy's.
      // --keep-images builds nothing and doesn't ask MCR: it takes the newest of this layer's in the
      // registry, a base CI recorded, and leaves out one there's none of (its agents start on the
      // standard image, engine agent-start.ts), unless --new-images named it, which fails as any named
      // image does. Otherwise it's the base as it is now, from the registry or built here.
      if (c.base !== undefined && keepImages) {
        const built = await newestBuilt(reg, repo, tag);
        if (built === undefined && newImages.has(c.key))
          fail(
            `--new-images ${c.key}: the registry has no ${repo}:${tag}-<base> (CI's images.yml builds it, started for this commit with only=${c.key}). Run it, then deploy again.`,
          );
        if (built === undefined) {
          say(
            `  ${c.key} ${tag}-…: not in the registry, and --keep-images builds nothing; left out, so its agents start on the standard image`,
          );
          continue;
        }
        images[c.key] = `${REG}/${repo}@${built.digest}`;
        say(`  ${c.key}: ${built.tag} @${built.digest.slice(0, 19)}…`);
        continue;
      }
      let base: string | undefined;
      if (c.base !== undefined) {
        try {
          base = `mcr.microsoft.com/${c.base}@${await baseDigest(c.base)}`;
        } catch (error) {
          say(
            `  ${c.key}: couldn't read ${c.base}'s image from mcr.microsoft.com (${error instanceof Error ? error.message : String(error)}); left out, so its agents start on the standard image`,
          );
          continue;
        }
      }
      const named =
        base === undefined ? tag : onBase(tag, base.split("@")[1] ?? "");
      let m = await reg.manifest(repo, named);
      if (m === null && keepImages)
        fail(
          `--keep-images: ${workerName(w.role)} runs no ${c.key} image live, and the registry has no ${repo}:${tag} (CI's images.yml builds it, started for that commit). Deploy without --keep-images from a machine with Docker, or once CI has pushed it.`,
        );
      if (m === null) {
        say(
          `  ${c.key} ${named}: not in the registry; building it (linux/amd64; the first build takes a while)`,
        );
        const problem = buildAndPush({
          dockerfile,
          target: c.target,
          base,
          name: `${REG}/${repo}:${named}`,
          registry: REG,
          user: regCreds.username ?? "v1",
          password: regCreds.password,
        });
        if (problem !== null) fail(`${c.key}: ${problem}`);
        m = await reg.manifest(repo, named);
        if (m === null)
          fail(`${c.key} ${named} isn't in the registry after its push.`);
      }
      images[c.key] = `${REG}/${repo}@${m.digest}`;
      say(`  ${c.key} ${named} @${m.digest.slice(0, 19)}…`);
    }
  // Every image that isn't live yet, ready on Cloudflare's network before anything is uploaded: one that
  // isn't would stop the deploy at its Worker, with some of the others already on the new version.
  const toPrepare = new Map<string, ToPrepare>();
  for (const w of DEPLOYED)
    for (const c of prod[w.role].containers) {
      const image = images[c.key];
      if (image === undefined || image === liveNow.get(w.role)?.images[c.key])
        continue;
      toPrepare.set(c.key, {
        key: c.key,
        image,
        optional: c.base !== undefined && !newImages.has(c.key),
      });
    }
  if (toPrepare.size > 0) {
    say(
      `  asking Cloudflare to prepare ${[...toPrepare.keys()].join(", ")} (a minute or two each, at once)`,
    );
    const prepared = await prepareImages([...toPrepare.values()], {
      run: (args) => run(args),
      now: () => Date.now(),
      wait: (ms) => new Promise((done) => setTimeout(done, ms)),
    });
    const refused = prepared.filter(
      (p) => p.problem !== undefined && !p.optional,
    );
    for (const p of prepared)
      if (p.problem !== undefined && p.optional) {
        delete images[p.key];
        say(
          `  ${p.key}: Cloudflare didn't get it ready (${p.problem}); left out, so its agents start on the standard image`,
        );
      }
    if (refused.length > 0)
      fail(
        `Cloudflare didn't get these images ready, and nothing has been uploaded:\n${refused.map((p) => `  ${p.key}: ${p.problem}`).join("\n")}\nRun the same command again: asking again tries again.${keepImages ? " Or leave one out of --new-images to keep the image that's live." : ""}`,
      );
    say("  ready");
  }
  // A running Container keeps the image it started on (ARCHITECTURE.md); the next one starts on the new image, the
  // engine's with an empty cache: said, so it's no surprise.
  for (const w of DEPLOYED)
    for (const c of prod[w.role].containers) {
      const was = liveNow.get(w.role)?.images[c.key];
      if (was !== undefined && was !== images[c.key])
        say(
          `  !! ${c.key}: a new image (live: @${was.split("@")[1]?.slice(0, 19) ?? was}…); Containers that start from now on use it, and running ones keep theirs`,
        );
    }
}
/** The images, counted for the deploy's record: new to the Containers, as they were, and left out. */
const imageCount = { new: 0, kept: 0, left: 0 };
for (const w of DEPLOYED)
  for (const c of prod[w.role].containers) {
    const now = images[c.key];
    if (now === undefined) imageCount.left++;
    else if (now === liveNow.get(w.role)?.images[c.key]) imageCount.kept++;
    else imageCount.new++;
  }

// ---- 3. Secrets ----

step("Secrets");
// The key set (undefined with --keep-live: the live Workers keep theirs) and this instance's own
// values, from the secrets folder, which keeps them.
const packs = prod.engine.r2.find((b) => b.binding === "packs");
const packsBucket = packs !== undefined ? rn(packs.name) : undefined;
let keys: KeySet | undefined;
const own: Record<string, string> = {};
if (keepLive)
  say(
    "  kept where they are: each Worker's secrets are declared again and not given, so Cloudflare keeps their values; the public halves come from its live vars",
  );
else {
  mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
  chmodSync(secretsDir, 0o700);
  const kept = readEnvFile(keptFile);
  if (
    kept.HOST !== undefined &&
    kept.HOST !== host &&
    !(moving && kept.HOST === move.own)
  )
    fail(`${keptFile} is ${kept.HOST}'s, not ${host}'s.`);
  // Made once and kept: a rerun reuses every key, since a new one breaks what the old one made (a
  // new VAPID pair unsubscribes every device, a new DATA_KEYS can't open stored secrets). A key the
  // kept set predates (one makeKeys added later) is made now and kept from here on.
  const keptKeys =
    kept.KEYSET !== undefined ? (JSON.parse(kept.KEYSET) as KeySet) : undefined;
  const fresh = keysFor(host, keptKeys);
  keys =
    keptKeys === undefined
      ? fresh
      : { ...keptKeys, shared: { ...fresh.shared, ...keptKeys.shared } };
  if (flags["new-signing-keys"]) {
    if (keptKeys === undefined)
      fail("--new-signing-keys: this instance has no kept keys to replace.");
    keys = withNewSigningKeys(keys, fresh);
    say(
      "  signing keys: every one made new. Calls between the Workers fail until each Worker and Durable Object has the new ones, up to five minutes after the last upload.",
    );
  }
  const added =
    keptKeys === undefined
      ? []
      : Object.keys(fresh.shared).filter((k) => !(k in keptKeys.shared));
  if (added.length > 0)
    say(`  keys made now, kept from here on: ${added.join(", ")}`);
  Object.assign(own, {
    ADMIN_CLAIM: kept.ADMIN_CLAIM ?? randomBytes(24).toString("base64url"),
    ...(flags.acceptance
      ? {
          ACCEPTANCE_TOKEN:
            kept.ACCEPTANCE_TOKEN ?? randomBytes(32).toString("hex"),
        }
      : {}),
  });
  for (const c of creds.on) {
    own[c.keys.clientId] = c.id;
    own[c.keys.clientSecret] = c.secret;
  }
  say(
    `  sign-in: ${creds.on.map((c) => c.keys.id).join(", ")} (from ${envFileName("auth", env)})`,
  );
  // Given to every Worker that declares them (auth), as the providers' are; never kept in the
  // system file, since the operator's file is already their copy.
  Object.assign(own, stripe.values);
  say(
    `  billing: ${Object.keys(stripe.values).length > 0 ? `Stripe's secrets (from ${envFileName("auth", env)})` : "off (no Stripe secrets)"}`,
  );

  // R2's S3 credentials for the packs bucket: a bucket-scoped API token, its id and the SHA-256 of
  // its value (R2's S3 secret). Made once and kept; the value never leaves this process.
  if (packsBucket !== undefined) {
    const tokenName = `${packsBucket}-s3`;
    const ours = (
      await listAll(run, LISTINGS(prefix)["API token"]).catch((e: unknown) =>
        fail((e as Error).message),
      )
    ).filter((t) => t.name === tokenName);
    if (
      kept.R2_ACCESS_KEY_ID !== undefined &&
      kept.R2_SECRET_ACCESS_KEY !== undefined &&
      ours.some((t) => t.id === kept.R2_ACCESS_KEY_ID)
    ) {
      own.R2_ACCESS_KEY_ID = kept.R2_ACCESS_KEY_ID;
      own.R2_SECRET_ACCESS_KEY = kept.R2_SECRET_ACCESS_KEY;
      say(`  R2 S3 credentials: the kept token ${tokenName}`);
    } else {
      const r = await must([
        "accounts",
        "tokens",
        "create",
        "--name",
        tokenName,
        "--policies",
        JSON.stringify([
          {
            effect: "allow",
            // Workers R2 Storage Bucket Item Write: read, write and list objects; nothing else.
            permission_groups: [{ id: "2efd5506f9c8494dacb1fa10a3e7d5b6" }],
            resources: {
              [`com.cloudflare.edge.r2.bucket.${accountId}_default_${packsBucket}`]:
                "*",
            },
          },
        ]),
      ]);
      let t: { id?: unknown; value?: unknown } = {};
      try {
        t = JSON.parse(r.stdout) as typeof t;
      } catch {
        // Reported below, without the output.
      }
      if (typeof t.id !== "string" || typeof t.value !== "string")
        fail(
          `cf accounts tokens create (${tokenName}) printed no token id and value.`,
        );
      own.R2_ACCESS_KEY_ID = t.id;
      own.R2_SECRET_ACCESS_KEY = createHash("sha256")
        .update(t.value)
        .digest("hex");
      created.push(`API token ${tokenName}`);
      say(`  created the API token ${tokenName}`);
    }
  }

  // Keep the key set and the instance's own values in the secrets folder, before anything uploads them.
  const keepValues: Record<string, string> = {
    HOST: host,
    PREFIX: prefix,
    KEYSET: JSON.stringify(keys),
  };
  for (const k of [
    "ADMIN_CLAIM",
    "ACCEPTANCE_TOKEN",
    "R2_ACCESS_KEY_ID",
    "R2_SECRET_ACCESS_KEY",
  ])
    if (own[k] !== undefined) keepValues[k] = own[k];
  writeEnvFile(keptFile, keepValues);
  refreshReadme(secretsDir);
  say(`  kept in ${keptFile}`);
}

/** A secret's value for `role`, or undefined when this instance has none (left undeclared). */
const secretFor = (role: Role, name: string): string | undefined =>
  (keys !== undefined ? keyFor(keys, role, name) : undefined) ?? own[name];

// ---- 4. The instance ----

step("Instance");
const workers: Partial<Record<Role, WorkerInstance>> = {};
const secretsByRole = new Map<Role, Record<string, string>>();
/** What a deploy would leave a Worker without, or pointing at this machine; all said at once. */
const problems: string[] = [];
/** A key set only to tell which vars are keys' public halves; its values go nowhere. */
const keyNames: KeySet = makeKeys();
const declaredByRole = new Map<Role, string[]>();
for (const w of DEPLOYED) {
  const r = prod[w.role];
  const secrets: Record<string, string> = {};
  for (const s of r.secrets) {
    const v = secretFor(w.role, s);
    if (v !== undefined && v !== "") secrets[s] = v;
  }
  secretsByRole.set(w.role, secrets);
  // What it declares: what's given, or with --keep-live, what it has live and keeps.
  const live = liveNow.get(w.role);
  const declared =
    live !== undefined ? keptSecrets(r.secrets, live) : Object.keys(secrets);
  declaredByRole.set(w.role, declared);
  const vars: Record<string, string> = {};
  for (const name of Object.keys(r.vars)) {
    // The config derives these from the instance's hosts (config/worker-config.ts).
    if (name === "MCP_ORIGIN" || name === "OWN_HOSTS") continue;
    const k = keys !== undefined ? keyFor(keys, w.role, name) : undefined;
    const kept = live?.vars[name];
    // The instance's config says what it means for the names it lists, over what's live: that's how
    // an operator changes one (AGENT_CONTAINERS turned on, say, or blanked to turn it off again).
    const configured = cfg.vars?.[name];
    if (configured !== undefined) vars[name] = configured;
    else if (kept !== undefined) vars[name] = kept;
    else if (k !== undefined) vars[name] = k;
    else if (live !== undefined && name === "PLANS") {
      // auth and repo hold the same plans, so one newly declaring them takes the other's.
      const elsewhere = [...liveNow.values()]
        .map((l) => l.vars[name])
        .find((v) => v !== undefined && v !== "");
      if (elsewhere !== undefined) vars[name] = elsewhere;
    } else if (
      live !== undefined &&
      keyFor(keyNames, w.role, name) !== undefined
    ) {
      // A key's public half is the same on every Worker that declares it (one ring, config/keys.ts),
      // so one Worker newly declaring it takes it from another that has it live: the engine's
      // KEYS_PUBLIC_KEYS, say, which repo holds too.
      const elsewhere = [...liveNow.values()]
        .map((l) => l.vars[name])
        .find((v) => v !== undefined);
      if (elsewhere !== undefined) vars[name] = elsewhere;
      else
        problems.push(
          `${workerName(w.role)}: ${name}, a key's public half, isn't live, so --keep-live can't keep it: deploy from the secrets folder`,
        );
    } else if (name === "PUBLIC_ORIGIN") vars[name] = `https://${host}`;
    else if (name === "RUNNER_GATEWAY") vars[name] = `https://${host}`;
    else if (name === "VAPID_SUBJECT") vars[name] = `https://${host}`;
    else if (name === "R2_S3_ENDPOINT")
      vars[name] = `https://${accountId}.r2.cloudflarestorage.com`;
    else if (name === "R2_BUCKET" && packsBucket !== undefined)
      vars[name] = packsBucket;
    else if (signinVars[name] !== undefined) vars[name] = signinVars[name]!;
  }
  // Unreadable plans would leave accounts at their old limits, and fail every request that shows a plan.
  try {
    parsePlans(vars["PLANS"] ?? "");
  } catch (e) {
    problems.push(
      `${workerName(w.role)}: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  // A missing value would otherwise deploy and fail only when a request needs it.
  for (const p of secretProblems(r, new Set(declared)))
    problems.push(
      `${workerName(w.role)}: ${p}${live !== undefined ? " (not live, so --keep-live can't keep it: deploy from the secrets folder)" : ""}`,
    );
  for (const [name, declared] of Object.entries(r.vars)) {
    if (name === "MCP_ORIGIN" || name === "OWN_HOSTS") continue;
    const value = vars[name] ?? declared;
    if (/\/\/(localhost|127\.|\[::1\])/.test(value))
      problems.push(`${workerName(w.role)}: ${name} is ${value}`);
  }
  for (const d of r.d1)
    if (d1Ids[rn(d.name)] === undefined)
      problems.push(`${workerName(w.role)}: no database ${rn(d.name)}`);
  for (const k of r.kv)
    if (kvIds[rn(k.name)] === undefined)
      problems.push(`${workerName(w.role)}: no namespace ${rn(k.name)}`);
  // A devcontainer image CI hasn't built yet is left out (above); any other missing image is a fault.
  const containers = r.containers.filter(
    (c) => c.base === undefined || images[c.key] !== undefined,
  );
  for (const c of containers)
    if (images[c.key] === undefined)
      problems.push(`${workerName(w.role)}: no image for ${rn(c.name)}`);
  const resources: WorkerResources = {
    ...r,
    d1: r.d1.map((d) => ({ ...d, name: rn(d.name), id: d1Ids[rn(d.name)] })),
    r2: r.r2.map((b) => ({ ...b, name: rn(b.name) })),
    kv: r.kv.map((k) => ({ ...k, name: rn(k.name), id: kvIds[rn(k.name)] })),
    queues: {
      producers: r.queues.producers.map((p) => ({ ...p, queue: rn(p.queue) })),
      consumers: r.queues.consumers.map((c) => ({
        ...c,
        queue: rn(c.queue),
        ...(c.deadLetterQueue !== undefined
          ? { deadLetterQueue: rn(c.deadLetterQueue) }
          : {}),
      })),
    },
    containers: containers.map((c) => ({
      ...c,
      name: rn(c.name),
      image: images[c.key],
    })),
    // Only the secrets this instance gives or keeps: cf refuses one declared and neither had nor given.
    secrets: declared,
  };
  workers[w.role] = {
    name: workerName(w.role),
    resources,
    vars,
    ...(HOSTS[w.role] !== undefined ? { host: HOSTS[w.role] } : {}),
  };
}
if (problems.length > 0)
  fail(`this deploy would be missing:\n  ${problems.join("\n  ")}`);
const instance: Instance = {
  host,
  workers,
};
const instanceDir = join(root, ".cloudflare", "selfhost-system", host);
mkdirSync(instanceDir, { recursive: true });
const instanceFile = join(instanceDir, "instance.json");
writeFileSync(instanceFile, JSON.stringify(instance, null, 2) + "\n");
say(`  ${relative(root, instanceFile)}`);
for (const w of DEPLOYED) {
  const names = declaredByRole.get(w.role) ?? [];
  say(
    `  ${workerName(w.role)}${HOSTS[w.role] !== undefined ? ` (${HOSTS[w.role]}${w.www === true ? `, www.${HOSTS[w.role]}` : ""})` : ""}: secrets ${names.length > 0 ? names.join(", ") : "none"}${keepLive ? " (kept)" : ""}`,
  );
}

// While an address moves, web goes last: it has the main hostname, and until it's up the instance that's leaving
// answers there, saying to come back later, rather than this one with half its Workers elsewhere.
const order = moving
  ? [...deployOrder().filter((role) => role !== "web"), "web" as const]
  : deployOrder();
say(`  order: ${order.map(workerName).join(" → ")}`);

// ---- 5. Migrations and deploy ----

// Every Worker is built before anything is uploaded, so one that doesn't build leaves the instance
// as it was.
step("Build every Worker for the instance");
// Each version carries the commit it's from (its tag, and COMMIT_VAR, which a secret's change keeps),
// so what serves afterwards can be checked against it. Taken before the build, which bakes in the var.
const commit = headCommit();
// Every build and upload below inherits it.
process.env[RELEASE_VAR] = releaseHere();
// The wasm git and repo load is staged output that `cf build` bundles as it finds it: left from
// another commit, its answers don't fit this one's TypeScript, and every push is refused.
const unlock = await lock();
try {
  await buildWasm();
} catch (e) {
  fail(
    `the wasm modules didn't build (Rust's stable toolchain with the wasm32-unknown-unknown target builds them): ${(e as Error).message}`,
  );
} finally {
  unlock();
}
for (const role of order) {
  const r = await run(["build", "--mode", "production"], {
    cwd: roleDir(role),
    env: { [INSTANCE_ENV]: instanceFile, [COMMIT_VAR]: commit },
  });
  if (r.code !== 0) fail(`cf build (${role}) failed:\n${said(r)}`);
  say(`  ${workerName(role)}: built`);
}
// Pages open now go on asking for the scripts they were built with. While an address moves, what answers there is
// another instance or nothing, so there are none to keep.
if (order.includes("web") && !moving)
  await keepOldScripts(join(webOutput, "assets"), host, { say });

// Which Workers are live already: on a fresh instance, the first to go up can't bind those that aren't yet.
const live = new Set<Role>();
for (const role of order)
  if (await isLive(run, workerName(role))) live.add(role);

step("D1 migrations");
for (const d of d1s) {
  if (!existsSync(d.migrations)) {
    say(`  ${d.name}: no migrations directory`);
    continue;
  }
  const r = await must([
    "d1",
    "migrations",
    "apply",
    d1Ids[d.name]!,
    "--dir",
    d.migrations,
  ]);
  say(`  ${d.name}: ${said(r).trim().split("\n").at(-1) ?? "applied"}`);
}

// The deploying agent's token, to ask for sign-in with (scripts/selfhost/sign-in.ts). It has to work before the
// upload: one already refused (an account suspended, a token revoked) would read as the deploy breaking sign-in.
// In a move nothing can: the address answers 503 until the last Worker is up, and the move asks then.
const tokenFound = moving ? undefined : gitToken(host);
const askWith = (token: string, repo?: string) =>
  askSignIn({ probe: () => checkSignedIn(host, token, repo), say });
const refusedBefore =
  tokenFound === undefined ? undefined : await askWith(tokenFound);
const token = refusedBefore === undefined ? tokenFound : undefined;
say(
  token !== undefined
    ? "  sign-in works before the upload"
    : moving
      ? `  sign-in is checked once ${host} has moved`
      : refusedBefore === undefined
        ? `  !! git has no credential for https://${host}: nothing checks sign-in`
        : `  !! the deploying agent's token is refused before anything is uploaded (${refusedBefore.name}, ${refusedBefore.detail}): nothing checks sign-in. If nobody can sign in now, that isn't this deploy's doing.`,
);
// A repository that token reads now, to read again after each upload.
const picked = token === undefined ? undefined : await pickRepo(host, token);
const askRepo =
  picked !== undefined && "repo" in picked ? picked.repo : undefined;
if (picked !== undefined)
  say(
    "repo" in picked
      ? `  after each upload it also reads ${picked.repo}`
      : `  !! no repository to read with that token (${picked.why}): after each upload only sign-in and MCP's whoami are asked, so clone one yourself at the end`,
  );

step("Deploy");
const deployStart = new Date().toISOString();
const uploadDir = mkdtempSync(join(tmpdir(), "githost-selfhost-system-"));
process.on("exit", () => rmSync(uploadDir, { recursive: true, force: true }));
const logs = join(root, ".cloudflare/logs");
mkdirSync(logs, { recursive: true });
/** A Worker's upload of what's built in its directory. */
const deployOf = (role: Role): Deploy => {
  // --keep-live gives no secret: each declared one keeps the value the Worker has.
  const secretsFile = keepLive ? undefined : join(uploadDir, `${role}.json`);
  if (secretsFile !== undefined)
    writeFileSync(secretsFile, JSON.stringify(secretsByRole.get(role) ?? {}), {
      mode: 0o600,
    });
  return {
    dir: roleDir(role),
    worker: workerName(role),
    instance: instanceFile,
    prebuilt: true,
    secretsFile,
    tag: commit,
  };
};
const buildFor = async (role: Role, env: Record<string, string> = {}) => {
  const r = await run(["build", "--mode", "production"], {
    cwd: roleDir(role),
    env: { [INSTANCE_ENV]: instanceFile, [COMMIT_VAR]: commit, ...env },
  });
  if (r.code !== 0) fail(`cf build (${role}) failed:\n${said(r)}`);
};
// On a fresh instance, a Worker whose edge against the order binds one that isn't live yet (hooks → api, repo → auth)
// goes up twice: in its place without that edge, and again with it after its target (scripts/selfhost/order.ts).
const without = new Map<Deploy, Role>();
const deploys = uploads(order, (role) => live.has(role)).map((u) => {
  const deploy = deployOf(u.role);
  if (u.without) without.set(deploy, u.role);
  return deploy;
});
/** The last answer on sign-in: what failed, or undefined when it works. */
let failing: Checked | undefined;
const deployed = await deployInOrder(deploys, {
  deploy: async (d) => {
    const role = without.get(d);
    if (role === undefined) return await cf.deploy(d);
    say(
      `  ${d.worker}: without its binding against the order, which isn't live yet; again with it later`,
    );
    await buildFor(role, { [WITHOUT_AGAINST_ENV]: "1" });
    const up = await cf.deploy(d);
    await buildFor(role);
    return up;
  },
  say,
  keep: (worker, r) => {
    const at = new Date().toISOString().replace(/[:.]/g, "-");
    const logFile = join(logs, `${worker}-${at}.log`);
    writeFileSync(logFile, `${r.stdout}\n---- stderr ----\n${r.stderr}`);
    return relative(root, logFile);
  },
  // A failure here is said at once, and the rest still go up: two versions can disagree partway, and the
  // instance ends on one. The last Worker's answer decides whether the deploy failed.
  ...(token !== undefined
    ? {
        uploaded: async (worker: string) => {
          failing = await askWith(token, askRepo);
          say(
            failing === undefined
              ? `  ${worker}: sign-in held after its upload`
              : `  !! ${worker}: sign-in stopped working after its upload (${failing.name}, ${failing.detail}); the rest still go up`,
          );
        },
      }
    : {}),
});
rmSync(uploadDir, { recursive: true, force: true });
if (deployed !== undefined) fail(deployed);
if (failing !== undefined)
  fail(
    [
      `!! SIGN-IN IS BROKEN: ${failing.name}, ${failing.detail}`,
      `The deploy is live on ${commit}, and people and agents may be locked out now. Tell whoever can fix it, by a way that doesn't need this instance.`,
      "Deploy a fix: nothing goes back by itself, and older code may not read what this one has stored.",
    ].join("\n"),
  );

step("Every Worker on this version");
const serving = await Promise.all(
  order.map((role) => readServing(run, workerName(role))),
);
const notServing = servingProblems(serving, commit, deployStart);
if (notServing.length > 0)
  fail(
    [
      `the deploy finished, but not every Worker serves ${commit}:`,
      ...notServing.map((p) => `  ${p}`),
      "Its Workers read each other's seals, and on two versions they may not. Run the same command again.",
    ].join("\n"),
  );
say(`  ${order.length} Workers, each wholly on ${commit}`);
recordEnd(
  "success",
  `${order.length} Workers on ${commit}; images ${imageCount.new} new, ${imageCount.kept} as they were, ${imageCount.left} left out`,
);
recordFailure = undefined;

// Quiet since a move was undone, this instance is at work again, so its queues are too.
if (move?.stage === "undone") {
  if (move.toQuieted !== undefined)
    await unpause(move.toQuieted, { run, say, now: Date.now }).catch(
      (e: unknown) =>
        fail(
          `${prefix} is up, but its queues are still paused: ${(e as Error).message}\nRun the same command again.`,
        ),
    );
  forgetMove(secretsDir);
}

// Last, once the deploy is done: the saved disks of codespaces their people deleted, with the sign-ins and
// files in them. githost can't remove one itself, so each deploy does, and none of it can fail the deploy.
const folders = prod.engine.r2.find((b) => b.binding === "folders");
if (folders !== undefined) {
  step("Deleted codespaces' disks");
  if (flags["keep-disks"]) say("  left where they are (--keep-disks)");
  else
    for (const line of await removeForgotten(run, rn(folders.name), Date.now()))
      say(`  ${line}`);
}

step("Done");
say(`  created: ${created.length > 0 ? created.join(", ") : "nothing new"}`);
say(`  https://${host} (api.${host}, mcp.${host})`);
// Once someone has claimed the instance, the page says so (410) and the link does nothing. A page that
// can't be reached yet (a new hostname's certificate takes minutes) is a new instance's.
const claimPage = `https://${host}/join/claim`;
const claimed = await fetch(claimPage, { signal: AbortSignal.timeout(20_000) })
  .then((r) => r.status === 410)
  .catch(() => false);
say(
  claimed
    ? "  it has its administrator"
    : own.ADMIN_CLAIM === undefined
      ? `  ${claimPage} isn't claimed yet; its link is in the secrets folder`
      : `\n  Claim the first administrator account (one use; anyone with this link can claim it). A new hostname\n  can take some minutes to answer, while Cloudflare makes its certificate:\n  ${claimPage}?code=${own.ADMIN_CLAIM}`,
);
// Said before it happens (apps/auth/src/release/release-ops.ts): the first read is a day after the claim.
say(
  `\n  About once a day, this githost reads the public list of githost's releases from GitHub, which can see\n  your domain. To turn that off: https://${host}/settings/instance/version`,
);
