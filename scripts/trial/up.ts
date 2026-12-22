// A trial githost beside a real one: `pnpm selfhost`, with a sign-in provider of its own (./signin), so
// nothing has to be registered with GitHub or Google, and its administrator claimed. For trying a deploy
// or a load (./load.ts) on Cloudflare without touching an instance
// people use.
//
//   node scripts/trial/up.ts --host trial.example.com --prefix trial [--acceptance]
//
// Run it again to bring the trial to the checkout's commit. Take it down, its provider included, with
//   pnpm selfhost --remove --host trial.example.com --prefix trial --confirm trial
// then delete its folder.
//
// Whoever has the passphrase can sign in as anyone, so nothing private belongs on a trial unless its
// folder is kept as carefully as that. The folder (--dir, ~/.config/githost/<prefix> by default, mode 700)
// holds every credential, none of which is printed: signin.json has the passphrase, operator.env the
// administrator's token and session, and githost.config.jsonc the settings, which are yours to edit.
//
// --also-at is another address its sign-in works at, for rehearsing a move to it (`pnpm selfhost
// --take-address-from`). --saved-keys-from is `pnpm selfhost`'s, for a trial that a restore goes onto.
//
// --directory-in is where a new trial's directory has its primary (wnam, enam, weur, eeur, apac or oc), for
// reading it from far away, as people on other continents do: its nearest read replica answers.
//
// --namespace is the first of eight rate limiters' ids, which are the account's: take ones no other
// instance has (githost's default is 3001 on).
import { spawn } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { WORKERS } from "../../config/workers.ts";
import { jsonOf, realCf, said } from "../selfhost/cf.ts";
import {
  DEFAULTS,
  loadConfig,
  saveConfig,
  validHost,
} from "../selfhost/config.ts";
import { addressProblemsNow } from "../selfhost/dns.ts";
import { removeInstance } from "../selfhost/remove.ts";
import {
  defaultSecretsDir,
  envFileName,
  inside,
  readEnvFile,
  writeEnvFile,
} from "../selfhost/secrets.ts";
import { zoneOf, type Zone } from "../selfhost/zone.ts";
import { claim } from "./claim.ts";

const { values: flags } = parseArgs({
  options: {
    host: { type: "string" },
    prefix: { type: "string" },
    dir: { type: "string" },
    acceptance: { type: "boolean", default: false },
    "also-at": { type: "string" },
    "directory-in": { type: "string" },
    "saved-keys-from": { type: "string" },
  },
});
const { host = "", prefix = "" } = flags;
if (!validHost(host))
  throw new Error("--host <hostname>: the trial's, in a zone on the account");
if (!/^[a-z][a-z0-9-]{0,20}$/.test(prefix))
  throw new Error("--prefix <name>: lowercase letters, digits and dashes");

if (flags["also-at"] !== undefined && !validHost(flags["also-at"]))
  throw new Error("--also-at <hostname>");
const directoryIn = flags["directory-in"];
if (
  directoryIn !== undefined &&
  !["wnam", "enam", "weur", "eeur", "apac", "oc"].includes(directoryIn)
)
  throw new Error("--directory-in wnam, enam, weur, eeur, apac or oc");

const ADMIN = "operator";
const root = resolve(import.meta.dirname, "../..");
const folder = resolve(flags.dir ?? join(dirname(defaultSecretsDir()), prefix));
if (inside(folder, root))
  throw new Error("--dir is outside the checkout: it holds credentials");
const at = (file: string): string => join(folder, file);
process.umask(0o077);

const cf = realCf();
const zone = await zoneOf(host, async (name) =>
  jsonOf<Zone[]>(
    await cf.run(["zones", "list", "--name", name]),
    "cf zones list",
  ),
);
if (zone === undefined)
  throw new Error(`cf's profile reaches no zone that holds ${host}`);
cf.setAccount(zone.account.id);

// Its five hostnames, all of them before the first upload: `cf deploy` takes a name from whatever holds it
// (scripts/selfhost/dns.ts), and the provider's goes up before `pnpm selfhost` checks its own four.
const problems = await addressProblemsNow(
  (args) => cf.run(args),
  zone.name,
  [host, `www.${host}`, `api.${host}`, `mcp.${host}`, `signin.${host}`],
  {
    web: `${prefix}-web`,
    all: [...WORKERS.map((w) => `${prefix}-${w.role}`), `${prefix}-signin`],
  },
);
if (problems.length > 0)
  throw new Error(
    `prefix ${prefix} can't have ${host}:\n  ${problems.join("\n  ")}\nCheck --host and --prefix.`,
  );

if (directoryIn !== undefined && existsSync(at("signin.json")))
  throw new Error(
    "--directory-in is for a new trial: a database doesn't move once it's made",
  );

// The provider's values, made once and kept. Without them this is a new trial, so nothing may be there
// yet under its prefix: on an instance people use, the provider would let its passphrase be any of them.
if (!existsSync(at("signin.json"))) {
  const there = await removeInstance(prefix, false, {
    run: (args) => cf.run(args),
    say: () => undefined,
  });
  if (there.left.length > 0)
    throw new Error(
      `${prefix}- is an instance this didn't make (${there.left.slice(0, 3).join(", ")}…): take another prefix`,
    );
  // `pnpm selfhost` uses the database it finds under this name, so this one is made first, where it's asked for.
  if (directoryIn !== undefined) {
    const made = await cf.run([
      ...["d1", "create", "--name", `${prefix}-directory`],
      ...["--primary-location-hint", directoryIn],
    ]);
    if (made.code !== 0) throw new Error(`the directory: ${said(made)}`);
  }
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileSync(
    at("signin.json"),
    JSON.stringify({
      CLIENT_SECRET: randomBytes(32).toString("hex"),
      PASSPHRASE: randomBytes(18).toString("base64url"),
      SIGNING_JWK: JSON.stringify(privateKey.export({ format: "jwk" })),
    }),
    { mode: 0o600 },
  );
}
const signin = JSON.parse(readFileSync(at("signin.json"), "utf8")) as {
  readonly CLIENT_SECRET: string;
  readonly PASSPHRASE: string;
};
writeEnvFile(at(envFileName("auth", "prod")), {
  ...readEnvFile(at(envFileName("auth", "prod"))),
  OIDC_CLIENT_ID: "githost",
  OIDC_CLIENT_SECRET: signin.CLIENT_SECRET,
});
const config = loadConfig(at("githost.config.jsonc"));
saveConfig(at("githost.config.jsonc"), {
  ...DEFAULTS,
  ...config,
  signin: {
    ...config.signin,
    oidc: { issuer: `https://signin.${host}`, name: "the trial's sign-in" },
  },
});

// The provider. cf finds its config through a package's own dependencies, so it's built from a copy
// inside the checkout, with those of the smallest Worker.
const built = join(root, ".cloudflare", `${prefix}-signin`);
const like = join(root, "apps/hooks");
rmSync(built, { recursive: true, force: true });
cpSync(join(import.meta.dirname, "signin"), built, { recursive: true });
const { dependencies, devDependencies } = JSON.parse(
  readFileSync(join(like, "package.json"), "utf8"),
) as { dependencies?: object; devDependencies?: object };
writeFileSync(
  join(built, "package.json"),
  JSON.stringify({
    name: `${prefix}-signin`,
    private: true,
    type: "module",
    dependencies,
    devDependencies,
  }),
);
symlinkSync(join(like, "node_modules"), join(built, "node_modules"));
cpSync(join(like, "wrangler.config.ts"), join(built, "wrangler.config.ts"));
const up = await cf.run(
  ["deploy", "--mode", "production", "--secrets-file", at("signin.json")],
  {
    cwd: built,
    env: {
      TRIAL_PREFIX: prefix,
      TRIAL_HOST: host,
      ...(flags["also-at"] === undefined
        ? {}
        : { TRIAL_ALSO_AT: flags["also-at"] }),
    },
  },
);
if (up.code !== 0) throw new Error(`the sign-in provider: ${said(up)}`);
console.log(`signin.${host} is up`);

// githost. What it prints has the claim's link in it, so that goes to a file in the folder.
const log = at("deploy.out");
const out = openSync(log, "w", 0o600);
console.log(`deploying ${host}; its output is in ${log}`);
const code = await new Promise<number | null>((done, refuse) => {
  const child = spawn(
    process.execPath,
    [
      join(root, "scripts/selfhost-system.ts"),
      ...["--host", host, "--prefix", prefix],
      ...["--config", at("githost.config.jsonc"), "--secrets-dir", folder],
      ...(flags.acceptance ? ["--acceptance"] : []),
      ...(flags["saved-keys-from"] === undefined
        ? []
        : ["--saved-keys-from", flags["saved-keys-from"]]),
    ],
    { cwd: root, stdio: ["ignore", out, out] },
  );
  child.on("error", refuse);
  child.on("close", done);
});
if (code !== 0)
  throw new Error(`the deploy failed (${String(code)}): read ${log}`);

if (!existsSync(at("operator.env"))) {
  const secret = readEnvFile(at(envFileName("system", "prod")))["ADMIN_CLAIM"];
  if (secret === undefined) throw new Error(`no ADMIN_CLAIM in ${folder}`);
  const { token, session } = await claim(
    host,
    secret,
    ADMIN,
    signin.PASSPHRASE,
  );
  writeEnvFile(at("operator.env"), {
    OPERATOR_TOKEN: token,
    OPERATOR_SESSION: session,
  });
}
console.log(
  `https://${host} is up, and ${ADMIN} administers it: ${at("operator.env")}`,
);
