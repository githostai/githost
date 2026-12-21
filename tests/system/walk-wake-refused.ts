// A walk, not a test: an agent asleep in githost's containers whose container can't start again when it's
// woken (githost#556). Its session should stay asleep and say why, on the API and on its page, its person
// should hear it, and once what refused it is put right, its person starts it again from its page.
//
//   docker build -f crates/githostd/Dockerfile -t githost-agent:walk . &&
//     GITHOST_AGENT_IMAGE=githost-agent:walk node tests/system/walk-wake-refused.ts           (Linux, away.ts)
//
// The agent runs in a real container with githostd and a fake `claude` (crates/githostd/tests/fake-claude.ts)
// that ends its turn and sits idle, so githostd puts it to sleep and its container stops. What refuses the wake
// is its person's Claude key: swapped, while it sleeps, for one Claude's stand-in refuses as Anthropic refuses a
// key (scripts/claude-key-stand-in.ts). A container's start asks about its key first, so none starts.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { sealValue } from "../../apps/repo/src/ci/secret-seal.ts";
import { servePort } from "../port.ts";
import { claimFirstAdminSession, claimIdp } from "../signin/claim.ts";

const ROOT = join(import.meta.dirname, "../..");
const PERSON = "rhea";
const SHOP = `${PERSON}/shop`;
/** githostd's own idle timeout here, where a job says none. */
const IDLE_SECS = 10;
/** The longest a container may take to start and its first turn to end. */
const UP_SECS = 180;
/** The longest a container may take to go once its agent is idle. */
const GONE_SECS = 120;
/** The longest githost may take to give up on a wake whose container is refused, and say so. */
const SAID_SECS = 120;
const GOOD_KEY = "sk-ant-stand-in-" + "w".repeat(40);
const REFUSED_KEY = "sk-ant-stand-in-refused-" + "w".repeat(32);

const scratch = mkdtempSync(join(tmpdir(), "walk-wake-refused-"));
const claude = join(scratch, "claude");
const fake = readFileSync(
  join(ROOT, "crates/githostd/tests/fake-claude.ts"),
).toString("base64");
// As walk-idle.ts: one file, mounted, that unpacks the fake and runs it, idle once its turn is over.
writeFileSync(
  claude,
  `#!/bin/sh
export CLAUDE_CONFIG_DIR="\${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
mkdir -p "$CLAUDE_CONFIG_DIR"
[ -e "$CLAUDE_CONFIG_DIR/.claude.json" ] || ln -s "$HOME/.claude.json" "$CLAUDE_CONFIG_DIR/.claude.json"
f=/tmp/fake-claude.ts
if [ ! -s "$f" ]; then echo ${fake} | base64 -d > "$f.$$" && mv "$f.$$" "$f"; fi
case " $* " in *" --bg "*) [ -e .fake-claude.json ] || echo '{"stayAlive": true}' > .fake-claude.json ;; esac
exec node "$f" "$@"
`,
  { mode: 0o755 },
);

const BASE = `http://127.0.0.1:${String(await servePort(""))}`;
const idp = await claimIdp(BASE, [PERSON]);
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
let session = "";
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

/** The person's Codespaces secret ANTHROPIC_API_KEY, for every agent of theirs, set to `value`. */
async function keepKey(value: string): Promise<void> {
  const path = "/user/codespaces/secrets";
  const key = await rest("GET", path + "/public-key");
  const encrypted = sealValue(value, String(field(key, "key")));
  if (encrypted === undefined) throw new Error(path + ": no public key");
  await rest("PUT", path + "/ANTHROPIC_API_KEY", {
    encrypted_value: encrypted,
    key_id: field(key, "key_id"),
    agents: "all",
  });
}

/** A page as its person reads it. */
async function page(path: string): Promise<string> {
  const res = await fetch(BASE + path, {
    headers: { cookie: `githost_session=${session}` },
  });
  if (!res.ok) throw new Error(`${path} answered ${String(res.status)}`);
  return await res.text();
}

/** What a page says, as text. */
const text = (html: string): string =>
  html
    .replace(/<script[\s\S]*?<\/script>/g, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");

/** Containers of this walk: `docker ps`'s ids. */
const containers = (): string[] =>
  execFileSync("docker", ["ps", "-q", "--filter", "name=githost-ac-"], {
    encoding: "utf8",
  })
    .split("\n")
    .filter((s) => s !== "");

/** Seconds until `met`, or null when `secs` passed first. */
async function until(
  secs: number,
  met: () => boolean | Promise<boolean>,
): Promise<number | null> {
  const began = Date.now();
  while (Date.now() - began < secs * 1000) {
    if (await met()) return Math.round((Date.now() - began) / 1000);
    await sleep(1_000);
  }
  return null;
}

const failures: string[] = [];
function check(what: string, ok: boolean, detail: string): void {
  console.log(`${ok ? "ok  " : "FAIL"}  ${what}: ${detail}`);
  if (!ok) failures.push(what);
}

const sessionOf = async (login: string): Promise<unknown> =>
  field(
    await rest("GET", `/users/${encodeURIComponent(login)}/sessions`),
    "sessions",
    0,
  );

try {
  ({ token, session } = await claimFirstAdminSession(BASE, code, PERSON));
  await keepKey(GOOD_KEY);
  await rest("POST", "/user/repos", { name: "shop", auto_init: true });
  const login = String(
    field(
      await rest("POST", "/user/agents", {
        name: "sleeper",
        grant: { permissions: { contents: "write" }, repositories: [SHOP] },
      }),
      "login",
    ),
  );
  const path = encodeURIComponent(login);
  await rest("PUT", `/repos/${SHOP}/collaborators/${path}`, {
    permission: "push",
  });
  await rest("POST", `/users/${path}/sessions`, { message: "walk" });

  // Up, its turn over, then asleep with its container gone.
  const came = await until(UP_SECS, () => containers().length > 0);
  if (came === null) throw new Error("no container started");
  const slept = await until(
    UP_SECS + GONE_SECS,
    async () =>
      containers().length === 0 &&
      field(await sessionOf(login), "state") === "asleep",
  );
  const s0 = await sessionOf(login);
  check(
    "the agent ran in its container and went to sleep",
    slept !== null,
    `container up after ${String(came)} s; ${String(field(s0, "state"))} after ${String(slept ?? "never")} s more, failed ${JSON.stringify(field(s0, "failed"))}`,
  );
  if (slept === null) throw new Error("the rest would prove nothing");
  const id = String(field(s0, "id"));

  // While it sleeps, its person's key is replaced with one Anthropic refuses; then it's woken.
  await keepKey(REFUSED_KEY);
  await rest("POST", `/users/${path}/sessions/${id}/wake`, {});
  let s1: unknown = null;
  const refused = await until(SAID_SECS, async () => {
    s1 = await sessionOf(login);
    return field(s1, "failed") !== null;
  });
  check(
    "a wake whose container can't start leaves the session asleep, saying why",
    refused !== null &&
      field(s1, "state") === "asleep" &&
      field(s1, "failed", "why") === "wake-refused" &&
      field(s1, "ending", "cause") === "key-refused",
    `after ${String(refused ?? SAID_SECS)} s: ${String(field(s1, "state"))}, failed ${JSON.stringify(field(s1, "failed"))}, ending ${JSON.stringify(field(s1, "ending"))}`,
  );
  check(
    "no container started for it",
    containers().length === 0,
    `${String(containers().length)} running`,
  );

  // Its page says so in words, beside a way to start it again.
  const html = await page(`/agents/${login}`);
  const words = text(html);
  const why = String(field(s1, "ending", "why"));
  check(
    "its page says why, in words",
    why !== "" && why !== "undefined" && words.includes(why.slice(0, 40)),
    `the page ${words.includes(why.slice(0, 40)) ? "says" : "doesn't say"} "${why.slice(0, 80)}"; its state line: ${/id="ah-state"[^>]*>(?:\s*<svg[\s\S]*?<\/svg>)?\s*([^<]+)/.exec(html)?.[1]?.trim() ?? "none"}`,
  );
  const form =
    /<form\b[^>]*>(?:(?!<\/form>)[\s\S])*<button\b[^>]*\bvalue="wake"(?:(?!<\/form>)[\s\S])*<\/form>/.exec(
      html,
    )?.[0] ?? "";
  const state =
    /id="ah-state"[^>]*>(?:\s*<svg[\s\S]*?<\/svg>)?\s*([^<]+)/
      .exec(html)?.[1]
      ?.trim() ?? "none";
  check(
    "its page doesn't call it Waking",
    state !== "Waking",
    `its state line: ${state}`,
  );
  check(
    "its page offers to start it again",
    form !== "",
    form === "" ? "no wake form" : "a wake form",
  );

  // Its person was told, once.
  const notices = async (): Promise<string[]> => {
    const res = await fetch(BASE + "/api/v3/user/notices?all=true", {
      // As its person signed in: a token leaves out what's about their account.
      headers: { Authorization: "Bearer " + session },
    });
    if (!res.ok) throw new Error(`notices answered ${String(res.status)}`);
    const all = (await res.json()) as { subject: { title: string } }[];
    return all.map((n) => n.subject.title).filter((t) => t.includes(login));
  };
  let heard: string[] = [];
  await until(30, async () => {
    heard = await notices();
    return heard.length > 0;
  });
  check(
    "its person heard it, once",
    heard.length === 1,
    heard.length === 0 ? "nothing names it" : heard.join(" | "),
  );

  // Put right, and started again from its page: it runs.
  await keepKey(GOOD_KEY);
  const to = (/<form\b[^>]*action="([^"]*)"/.exec(form)?.[1] ?? "").replace(
    /&amp;/g,
    "&",
  );
  const posted = new URLSearchParams();
  for (const m of form.matchAll(
    /<input\b[^>]*name="([^"]+)"[^>]*value="([^"]*)"/g,
  ))
    posted.set(m[1] ?? "", (m[2] ?? "").replace(/&amp;/g, "&"));
  // The button pressed says what it does.
  posted.set("action", "wake");
  const res = await fetch(BASE + (to === "" ? `/agents/${login}` : to), {
    method: "POST",
    redirect: "manual",
    headers: {
      cookie: `githost_session=${session}`,
      Origin: BASE,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: posted.toString(),
  });
  check(
    `pressing it is taken (${String(res.status)})`,
    res.status === 303,
    res.headers.get("location") ?? "",
  );
  let s2: unknown = null;
  const back = await until(UP_SECS, async () => {
    s2 = await sessionOf(login);
    return field(s2, "state") === "running" && containers().length > 0;
  });
  check(
    "it runs again, and no longer says it was refused",
    back !== null && field(s2, "failed") === null,
    `after ${String(back ?? UP_SECS)} s: ${String(field(s2, "state"))}, failed ${JSON.stringify(field(s2, "failed"))}, ${String(containers().length)} container(s)`,
  );
} catch (e) {
  failures.push("the walk itself");
  console.error(e);
} finally {
  if (failures.length > 0)
    console.log(
      "\n## the serve's log\n" +
        said
          .filter((l) => !l.includes('"status":200'))
          .slice(-120)
          .join("\n"),
    );
  for (const c of containers())
    spawnSync("docker", ["rm", "-f", c], { encoding: "utf8" });
  serve.kill("SIGTERM");
  await idp.close();
  rmSync(scratch, { recursive: true, force: true });
}
console.log(
  failures.length > 0 ? `\nWALK FAILED: ${failures.join("; ")}` : "\nWALK OK",
);
process.exit(failures.length > 0 ? 1 : 0);
