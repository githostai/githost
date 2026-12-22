// A walk, not a test: what an agent's container under Remote Control hands back of a refreshed Claude login,
// and what the next container starts from. Logins here are made up (`sk-ant-oat01-stand-in-<account>-…`), and
// whose each is comes from the claude stand-in (scripts/claude-key-stand-in.ts): nothing reaches Anthropic.
//
//   docker build -f crates/githostd/Dockerfile -t githost-agent:walk . &&
//     GITHOST_AGENT_IMAGE=githost-agent:walk node tests/system/walk-login-refresh.ts
//
// One agent at a time, each in a real container with githostd and a fake `claude` that sits idle:
//   first    starts from the login its person set. A refresh to another account's login is written where
//            Claude Code keeps it, as if Claude Code had refreshed it; then its agent is stopped.
//   second   starts from what was kept: still the person's own. A refresh to the same account's next login is
//            written; then its agent is stopped.
//   third    starts from that next login.
//   fourth   starts from a login Claude turns away: it sleeps, its person is told, and saving another wakes it.
//   fifth    an organization's, which another owner adopts while it runs: its machine stops without ever opening
//            to them, and the next one has no login.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { servePort } from "../port.ts";
import {
  claimFirstAdminSession,
  claimIdp,
  signInByLink,
} from "../signin/claim.ts";
import { keepModelSecret } from "./model-secret.ts";

const ROOT = join(import.meta.dirname, "../..");
const PERSON = "rhea";
const SHOP = `${PERSON}/shop`;
/** Another owner of the organization, who adopts its agent. */
const NEXT = "theo";
const ORG = "crew";
/** githostd's own idle timeout here, where a job says none. */
const IDLE_SECS = 10;
/** The longest a container may take to go once nothing keeps it. */
const GONE_SECS = 120;
/** The longest a container may take to start and its first turn to end. */
const UP_SECS = 120;

const scratch = mkdtempSync(join(tmpdir(), "walk-login-refresh-"));
const claude = join(scratch, "claude");
const fake = readFileSync(
  join(ROOT, "crates/githostd/tests/fake-claude.ts"),
).toString("base64");
/** The account whose login Claude turns away, and how a turn on it ends. */
const TURNED_AWAY = "cut";
const turnedAway = JSON.stringify({
  stayAlive: true,
  answer: {
    isApiErrorMessage: true,
    apiErrorStatus: 401,
    message: {
      model: "<synthetic>",
      content: [
        { type: "text", text: "API Error: 401 OAuth token has been revoked" },
      ],
    },
  },
});
// One file, since one is mounted: it unpacks the fake beside the container's own files and runs it, and
// tells each session to stay alive and idle once its turn is over. The fake keeps everything in one folder,
// where Claude Code, and so githostd, keeps its trusted folders beside it in ~/.claude.json.
writeFileSync(
  claude,
  `#!/bin/sh
export CLAUDE_CONFIG_DIR="\${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
mkdir -p "$CLAUDE_CONFIG_DIR"
[ -e "$CLAUDE_CONFIG_DIR/.claude.json" ] || ln -s "$HOME/.claude.json" "$CLAUDE_CONFIG_DIR/.claude.json"
f=/tmp/fake-claude.ts
if [ ! -s "$f" ]; then echo ${fake} | base64 -d > "$f.$$" && mv "$f.$$" "$f"; fi
case " $* " in *" --bg "*|*" --resume "*|*" respawn "*)
  if grep -q "stand-in-${TURNED_AWAY}-" "$HOME/.claude/.credentials.json"; then echo '${turnedAway}'
  else echo '{"stayAlive": true}'; fi > .fake-claude.json ;;
esac
exec node "$f" "$@"
`,
  { mode: 0o755 },
);

const BASE = `http://127.0.0.1:${String(await servePort(""))}`;
const idp = await claimIdp(BASE, [PERSON, NEXT]);
const code = randomBytes(24).toString("base64url");
const serve = spawn(process.execPath, ["scripts/serve-system.ts"], {
  cwd: ROOT,
  env: {
    ...process.env,
    ...idp.env,
    PORT: new URL(BASE).port,
    ACCEPTANCE_TOKEN: randomBytes(12).toString("hex"),
    ADMIN_CLAIM: code,
    GITHOST_AGENT_CONTAINERS: "1",
    GITHOST_AGENT_KEEP: "1",
    GITHOST_AGENT_CLAUDE: claude,
    GITHOST_AGENT_ENV: `GITHOSTD_IDLE_SECS=${String(IDLE_SECS)}`,
  },
  stdio: ["ignore", "pipe", "pipe"],
});
const said: string[] = [];
createInterface({ input: serve.stderr }).on("line", (l) => {
  said.push(l);
  if (l.includes("[agent-containers]")) console.error(l);
});
const ready = await new Promise<boolean>((resolve) => {
  createInterface({ input: serve.stdout }).on("line", (l) => {
    said.push(l);
    if (l.includes("ready")) resolve(true);
  });
  serve.on("exit", () => {
    resolve(false);
  });
});
if (!ready)
  throw new Error("serve exited before ready:\n" + said.slice(-60).join("\n"));

const sleep = (ms: number): Promise<void> =>
  new Promise((r) => setTimeout(r, ms));
const field = (v: unknown, ...path: (string | number)[]): unknown =>
  path.reduce<unknown>((o, k) => Reflect.get(Object(o), k), v);

let token = "";
async function rest(
  method: string,
  path: string,
  body?: unknown,
): Promise<unknown> {
  const res = await fetch(BASE + "/api/v3" + path, {
    method,
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (res.status >= 300)
    throw new Error(
      `${method} ${path}: ${String(res.status)} ${text.slice(0, 400)}`,
    );
  return text === "" ? null : JSON.parse(text);
}

/** `value` as GitHub's clients send a secret: sealed to the public key `key`. */
async function seal(value: string, key: string): Promise<string> {
  const from = join(ROOT, "apps/repo/package.json");
  const nacl = createRequire(from)("tweetnacl") as {
    box: {
      (
        m: Uint8Array,
        nonce: Uint8Array,
        to: Uint8Array,
        secret: Uint8Array,
      ): Uint8Array;
      keyPair: () => { publicKey: Uint8Array; secretKey: Uint8Array };
    };
  };
  const { blake2b } = (await import(
    pathToFileURL(join(from, "../node_modules/@noble/hashes/blake2.js")).href
  )) as {
    blake2b: (m: Uint8Array, o: { readonly dkLen: number }) => Uint8Array;
  };
  const to = new Uint8Array(Buffer.from(key, "base64"));
  const own = nacl.box.keyPair();
  const nonce = blake2b(new Uint8Array([...own.publicKey, ...to]), {
    dkLen: 24,
  });
  const boxed = nacl.box(
    new TextEncoder().encode(value),
    nonce,
    to,
    own.secretKey,
  );
  return Buffer.concat([own.publicKey, boxed]).toString("base64");
}

/** Containers of this walk, newest first: `docker ps`'s ids, with `all` those that exited too. */
const containers = (all: boolean): string[] =>
  execFileSync(
    "docker",
    ["ps", ...(all ? ["-a"] : []), "-q", "--filter", "name=githost-ac-"],
    { encoding: "utf8" },
  )
    .split("\n")
    .filter((s) => s !== "");

/** Seconds until `met`, or null when `secs` passed first. */
async function until(secs: number, met: () => boolean): Promise<number | null> {
  const began = Date.now();
  while (Date.now() - began < secs * 1000) {
    if (met()) return Math.round((Date.now() - began) / 1000);
    await sleep(1_000);
  }
  return null;
}

/** A file githostd keeps, copied out since its container may have exited. */
function kept(id: string, name: string): string {
  const to = join(scratch, name);
  const r = spawnSync(
    "docker",
    ["cp", `${id}:/home/agent/.githostd/${name}`, to], // paths-ok: the container's own home
    { encoding: "utf8" },
  );
  return r.status === 0 ? readFileSync(to, "utf8") : r.stderr;
}

const failures: string[] = [];
function check(what: string, ok: boolean, detail: string): void {
  console.log(`${ok ? "ok  " : "FAIL"}  ${what}: ${detail}`);
  if (!ok) failures.push(what);
}

const HOUR = 3_600_000;
/** A made-up login for `account`, its `n`th, whose token expires `hours` from now. */
const pair = (account: string, n: number, hours: number): string =>
  JSON.stringify({
    claudeAiOauth: {
      accessToken: `sk-ant-oat01-stand-in-${account}-${String(n)}`,
      refreshToken: `sk-ant-ort01-stand-in-${account}-${String(n)}`,
      expiresAt: Date.now() + hours * HOUR,
      scopes: ["user:inference", "user:sessions:claude_code"],
    },
  });

const CREDENTIALS = "/home/agent/.claude/.credentials.json"; // paths-ok: the container's own home

/** Which made-up login the container's Claude Code has now: its account and number, nothing more. */
function loginIn(id: string): string {
  const r = spawnSync("docker", ["exec", id, "cat", CREDENTIALS], {
    encoding: "utf8",
  });
  return /sk-ant-oat01-stand-in-([a-z]+-\d+)/.exec(r.stdout)?.[1] ?? "none";
}

/** As Claude Code does when it refreshes: the login file rewritten with the new pair. */
function refresh(id: string, to: string): void {
  const r = spawnSync(
    "docker",
    [
      "exec",
      "-i",
      "-u",
      "agent",
      id,
      "sh",
      "-c",
      `cat > ${CREDENTIALS}.new && mv ${CREDENTIALS}.new ${CREDENTIALS}`,
    ],
    { input: to, encoding: "utf8" },
  );
  if (r.status !== 0) throw new Error(`couldn't write the login: ${r.stderr}`);
}

/**
 * Make an agent under Remote Control, a person's or the organization `org`'s, and start it: its container, once its
 * turn is over (or at once, where it won't end well).
 */
async function up(
  name: string,
  {
    turnEnds = true,
    org,
  }: { readonly turnEnds?: boolean; readonly org?: string } = {},
): Promise<{ login: string; id: string }> {
  console.log(`\n## ${name}`);
  const login = String(
    field(
      await (org === undefined
        ? rest("POST", "/user/agents", {
            name,
            repositories: [SHOP],
            role: "write",
          })
        : rest("POST", `/orgs/${org}/agents`, { name })),
      "login",
    ),
  );
  await rest("POST", `/users/${encodeURIComponent(login)}/sessions`, {
    message: "walk",
    remote_control: true,
  });
  const came = await until(UP_SECS, () => containers(false).length > 0);
  if (came === null) throw new Error(`${name}: no container started`);
  const id = containers(false)[0] ?? "";
  if (!turnEnds) return { login, id };
  const idle = await until(UP_SECS, () => {
    const r = spawnSync("docker", ["exec", id, "claude", "agents", "--json"], {
      encoding: "utf8",
    });
    return /"state":\s*"done"/.test(r.stdout);
  });
  if (idle === null) throw new Error(`${name}: its turn never ended`);
  console.log(`its container started after ${String(came)} s`);
  return { login, id };
}

/** Stop the agent, and wait for its container to go: it hands back what it holds as it goes. */
async function down(login: string): Promise<void> {
  await rest("PUT", `/users/${encodeURIComponent(login)}/suspended`, {});
  if ((await until(GONE_SECS, () => containers(false).length === 0)) === null)
    throw new Error(`${login}: its container didn't go`);
}

/** As its person saves a login in their settings: `gh secret set`'s own two calls. */
async function save(login: string): Promise<void> {
  const key = await rest("GET", "/user/codespaces/secrets/public-key");
  await rest(
    "PUT",
    "/user/codespaces/secrets/REMOTE_CONTROL_CREDENTIALS_JSON",
    {
      key_id: field(key, "key_id"),
      encrypted_value: await seal(login, String(field(key, "key"))),
    },
  );
}

/** An agent's newest session, as its person reads it. */
async function newest(login: string): Promise<unknown> {
  const path = `/users/${encodeURIComponent(login)}/sessions`;
  return field(await rest("GET", path), "sessions", 0);
}

/** The words of a page, as the agents' person reads it. */
async function words(path: string, session: string): Promise<string> {
  const res = await fetch(BASE + path, {
    headers: { cookie: `githost_session=${session}` },
  });
  return (await res.text())
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replaceAll("&#39;", "'")
    .replace(/\s+/g, " ");
}

/** Long enough for githostd to hand a refresh back: a few of its ticks. */
const HANDED_SECS = 20;

try {
  const claimed = await claimFirstAdminSession(BASE, code, PERSON);
  ({ token } = claimed);
  await keepModelSecret(rest);
  await rest("POST", "/user/repos", { name: "shop", auto_init: true });
  await save(pair("ann", 1, 1));

  const first = await up("first");
  check(
    "the first container starts from the login its person set",
    loginIn(first.id) === "ann-1",
    loginIn(first.id),
  );
  refresh(first.id, pair("bob", 1, 2));
  await sleep(HANDED_SECS * 1000);
  await down(first.login);

  const second = await up("second");
  check(
    "a refresh to another account's login isn't kept: the next container starts from the person's own",
    loginIn(second.id) === "ann-1",
    loginIn(second.id),
  );
  refresh(second.id, pair("ann", 2, 3));
  await sleep(HANDED_SECS * 1000);
  await down(second.login);

  const third = await up("third");
  check(
    "a refresh to the same account's next login is kept: the next container starts from it",
    loginIn(third.id) === "ann-2",
    loginIn(third.id),
  );
  await down(third.login);

  await save(pair(TURNED_AWAY, 1, 4));
  const fourth = await up("fourth", { turnEnds: false });
  let was: unknown;
  for (let i = 0; i < GONE_SECS / 5; i++) {
    was = await newest(fourth.login);
    if (field(was, "state") === "asleep") break;
    await sleep(5_000);
  }
  check(
    "an agent whose login Claude turned away sleeps",
    field(was, "state") === "asleep",
    JSON.stringify({
      state: field(was, "state"),
      ending: field(was, "ending"),
    }),
  );
  const page = await words(`/agents/${fourth.login}`, claimed.session);
  const says =
    /the Claude sign-in saved for its Remote Control isn't working: save a new one, and the agent goes on by itself/i;
  check(
    "its page says which sign-in stopped working, and links to where it's saved",
    says.test(page) && page.includes("Save a new sign-in"),
    String(says.exec(page)?.[0]),
  );
  const list = await words("/agents", claimed.session);
  const home = await words("/", claimed.session);
  check(
    "so do the list and Home",
    says.test(list) &&
      list.includes("Save a new sign-in") &&
      home.includes("can't use the Claude sign-in saved for Remote Control") &&
      home.includes("Save a new sign-in"),
    `the list: ${String(says.exec(list)?.[0])}; Home: ${home.slice(0, 1_200)}`,
  );
  console.log(
    `its page: ${page.slice(0, 2_500)}\n\nthe list: ${list.slice(0, 1_500)}\n`,
  );
  const notices = JSON.stringify(await rest("GET", "/user/notices?all=true"));
  check(
    "its person has a notice of it",
    notices.includes("the Claude sign-in you saved for Remote Control"),
    notices.slice(0, 1_500),
  );
  await until(GONE_SECS, () => containers(false).length === 0);
  const from = Date.now();
  await save(pair("ann", 3, 5));
  const woke = await until(UP_SECS, () => containers(false).length > 0);
  check(
    "saving another login wakes it, with nobody writing to it",
    woke !== null,
    woke === null
      ? "no container"
      : `its container ran ${String(Math.round((Date.now() - from) / 1000))} s later`,
  );
  if (woke !== null) {
    const id = containers(false)[0] ?? "";
    await until(UP_SECS, () => loginIn(id) !== "none");
    check(
      "it goes on with the login just saved",
      loginIn(id) === "ann-3",
      loginIn(id),
    );
    const now = await newest(fourth.login);
    check(
      "in the session it had",
      field(now, "id") === field(was, "id"),
      String(field(now, "state")),
    );
    await down(fourth.login);
  }

  // ---- an organization's agent, adopted by another owner while it runs ----
  await rest("POST", "/admin/users", { login: NEXT });
  const link = await fetch(BASE + "/api/admin/signin/links", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + claimed.session,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ login: NEXT }),
  });
  const next = await signInByLink(
    BASE,
    String(field(await link.json(), "url")),
    NEXT,
    NEXT,
  );
  /** What `work` asks, asked by the other owner. */
  const asNext = async <T>(work: () => Promise<T>): Promise<T> => {
    token = next.token;
    try {
      return await work();
    } finally {
      ({ token } = claimed);
    }
  };
  await rest("POST", "/admin/organizations", { login: ORG });
  // Whoever makes it owns it already.
  await rest("PUT", `/orgs/${ORG}/memberships/${NEXT}`, { role: "admin" });
  await asNext(() =>
    rest("PATCH", `/user/memberships/orgs/${ORG}`, { state: "active" }),
  );
  const secrets = `/orgs/${ORG}/codespaces/secrets`;
  const key = await rest("GET", `${secrets}/public-key`);
  await rest("PUT", `${secrets}/ANTHROPIC_API_KEY`, {
    key_id: field(key, "key_id"),
    encrypted_value: await seal(
      "sk-ant-stand-in-" + "w".repeat(40),
      String(field(key, "key")),
    ),
    visibility: "all",
  });
  const fifth = await up("fifth", { org: ORG });
  const had = loginIn(fifth.id);
  check(
    "an organization's agent under Remote Control has its person's login",
    had.startsWith("ann-"),
    had,
  );
  /** Whether the other owner may open its machine: the page's own request. */
  const opens = async (): Promise<number> => {
    const res = await fetch(
      `${BASE}/-/machine/ls?${new URLSearchParams({ agent: fifth.login }).toString()}`,
      { headers: { Cookie: `githost_session=${next.session}`, Origin: BASE } },
    );
    await res.body?.cancel();
    return res.status;
  };
  const path = encodeURIComponent(fifth.login);
  await asNext(() => rest("POST", `/users/${path}/adopt`));
  const adopted = Date.now();
  const answers = new Set<number>();
  while (
    containers(false).includes(fifth.id) &&
    Date.now() - adopted < GONE_SECS * 1000
  ) {
    answers.add(await opens());
    await sleep(500);
  }
  check(
    "adopted by another owner, its machine stops",
    !containers(false).includes(fifth.id),
    `after ${String(Math.round((Date.now() - adopted) / 1000))} s`,
  );
  check(
    "and never opened to them",
    answers.size > 0 && !answers.has(200),
    [...answers].join(", "),
  );
  const over = await asNext(() => newest(fifth.login));
  check(
    "its session ended, with Remote Control off",
    field(over, "state") === "ended",
    JSON.stringify({
      state: field(over, "state"),
      ended_by: field(over, "ended_by"),
      ended_why: field(over, "ended_why"),
    }),
  );
  const told = JSON.stringify(await rest("GET", "/user/notices?all=true"));
  check(
    "its first person is told that it runs on their sign-in no more",
    told.includes(`Remote Control is off for ${fifth.login}`),
    /[^"]*Remote Control is off for[^"]*/.exec(told)?.[0] ?? "no such notice",
  );
  await asNext(() =>
    rest("POST", `/users/${path}/sessions`, { message: "walk on" }),
  );
  await until(UP_SECS, () => containers(false).length > 0);
  let open = 0;
  for (let i = 0; i < UP_SECS / 2 && open !== 200; i++) {
    open = await opens();
    await sleep(2_000);
  }
  const after = loginIn(containers(false)[0] ?? "");
  check(
    "started again by them, its machine opens to them and has no login",
    open === 200 && after === "none",
    `${String(open)}, ${after}`,
  );
  await asNext(() => down(fifth.login));
} catch (e) {
  failures.push("the walk itself");
  console.error(e);
} finally {
  if (failures.length > 0) {
    for (const id of containers(true)) {
      console.log(
        `\n## ${id}: githostd's records\n${kept(id, "records.jsonl")
          .split("\n")
          .slice(-30)
          .join("\n")
          .replace(/sk-ant-[a-z0-9]+-[A-Za-z0-9_-]+/g, "[a login]")}`,
      );
    }
    console.log(
      "\n## the serve's log\n" +
        said
          .filter((l) => !l.includes('"status":200'))
          .slice(-80)
          .join("\n"),
    );
  }
  serve.kill("SIGTERM");
  await idp.close();
  rmSync(scratch, { recursive: true, force: true });
}
console.log(
  failures.length > 0 ? `\nWALK FAILED: ${failures.join("; ")}` : "\nWALK OK",
);
process.exit(failures.length > 0 ? 1 : 0);
