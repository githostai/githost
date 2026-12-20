// A walk, not a test: what an agent's person hears when its session is stopped with work its githostd can
// neither push nor save: one notice, saying both.
//
//   docker build --target agent -f crates/githostd/Dockerfile -t githost-agent:walk . &&
//     GITHOST_AGENT_IMAGE=githost-agent:walk node tests/system/walk-save-fails.ts
//
// A real container with githostd and a fake `claude` (crates/githostd/tests/fake-claude.ts). Its agent may only
// read the repository it works in, so a commit there can't be pushed. The save fails as it does when another
// container saves the same agent: its manifest in githost's storage is written over from inside the container,
// and githostd won't write over one it hasn't read (memory.rs).
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { servePort } from "../port.ts";
import { claimFirstAdminSession, claimIdp } from "../signin/claim.ts";
import { keepModelSecret } from "./model-secret.ts";

const ROOT = join(import.meta.dirname, "../..");
const PERSON = "rhea";
const REPO = `${PERSON}/notes`;
const AGENT = `${PERSON}/reader`;

const scratch = mkdtempSync(join(tmpdir(), "walk-save-"));
const claude = join(scratch, "claude");
const fake = readFileSync(
  join(ROOT, "crates/githostd/tests/fake-claude.ts"),
).toString("base64");
// One file, since one is mounted: it unpacks the fake beside the container's own files and runs it.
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
    GITHOST_AGENT_ENV: "GITHOSTD_IDLE_SECS=900",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
const said: string[] = [];
createInterface({ input: serve.stderr }).on("line", (l) => said.push(l));
const ready = await new Promise<boolean>((resolve) => {
  createInterface({ input: serve.stdout }).on("line", (l) => {
    said.push(l);
    if (l.includes("ready")) resolve(true);
  });
  serve.on("exit", () => {
    resolve(false);
  });
});

const field = (v: unknown, ...path: (string | number)[]): unknown =>
  path.reduce<unknown>((o, k) => Reflect.get(Object(o), k), v);

let token = "";
async function call(
  method: string,
  path: string,
  body?: unknown,
): Promise<unknown> {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (res.status >= 300)
    throw new Error(
      `${method} ${path}: ${String(res.status)} ${text.slice(0, 400)}`,
    );
  return text === "" ? undefined : JSON.parse(text);
}
const rest = (method: string, path: string, body?: unknown): Promise<unknown> =>
  call(method, "/api/v3" + path, body);

async function until<T>(
  what: string,
  secs: number,
  read: () => Promise<T | undefined> | T | undefined,
): Promise<T> {
  const end = Date.now() + secs * 1000;
  for (;;) {
    const v = await read();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error(`no ${what} in ${String(secs)} s`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

const container = (): string | undefined =>
  execFileSync(
    "docker",
    ["ps", "-aq", "--latest", "--filter", "name=githost-ac-"],
    { encoding: "utf8" },
  )
    .split("\n")
    .find((s) => s !== "");
/** What `command` prints in the container, as the agent; undefined when it fails. */
const inside = (id: string, command: string): string | undefined => {
  const r = spawnSync("docker", ["exec", id, "sh", "-c", command], {
    encoding: "utf8",
  });
  if (r.status !== 0) said.push(`inside: ${command}: ${r.stdout}${r.stderr}`);
  return r.status === 0 ? r.stdout.trim() : undefined;
};

let failed = false;
try {
  if (!ready) throw new Error("serve exited before ready");
  ({ token } = await claimFirstAdminSession(BASE, code, PERSON));
  await keepModelSecret(rest);
  await rest("POST", "/user/repos", { name: "notes", auto_init: true });
  await rest("POST", "/user/agents", {
    name: "reader",
    grant: { permissions: { contents: "write" }, repositories: [REPO] },
  });
  await rest(
    "PUT",
    `/repos/${REPO}/collaborators/${encodeURIComponent(AGENT)}`,
    { permission: "pull" },
  );
  await call("POST", "/mcp", {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "start_agent",
      arguments: {
        agent: "reader",
        goal: { text: "Read the notes" },
        repos: [REPO],
        message: "first",
      },
    },
  });
  const id = await until("container", 300, container);
  const clone = await until("clone", 300, () => {
    const at = inside(
      id,
      "find /home/agent -type d -name .git -path '*notes/.git'", // paths-ok: the container's own home
    );
    return at === undefined || at === ""
      ? undefined
      : at.split("\n")[0]?.replace(/\/\.git$/, "");
  });
  await until("saved folder", 300, () =>
    inside(id, 'curl -fsS -o /dev/null "$GITHOST_GATEWAY/disk/manifest"'),
  );
  await until("commit", 30, () =>
    inside(
      id,
      `cd '${clone}' && echo mine > mine.txt && git add mine.txt && git -c user.name=a -c user.email=a@example.invalid commit -qm Mine`,
    ),
  );
  await until("manifest written over", 30, () =>
    inside(
      id,
      'curl -fsS -X PUT --data-binary another "$GITHOST_GATEWAY/disk/manifest"',
    ),
  );
  const sessions = `/users/${encodeURIComponent(AGENT)}/sessions`;
  const session = field(await rest("GET", sessions), "sessions", 0, "id");
  await rest("POST", `${sessions}/${String(session)}/cancel`);
  await until("end of its session", 240, async () =>
    field(await rest("GET", sessions), "sessions", 0, "state") === "ended"
      ? true
      : undefined,
  );
  const told = async (): Promise<string[]> => {
    const list = await rest("GET", "/notifications");
    return (Array.isArray(list) ? list : [])
      .map((n) => String(field(n, "subject", "title")))
      .filter((t) => t.includes("session ended"));
  };
  await until("notice", 60, async () =>
    (await told()).length > 0 ? true : undefined,
  );
  const want = `${AGENT}'s session ended with work in ${REPO} that couldn't be pushed, and its folder couldn't be saved, so that work may be lost`;
  const got = await told();
  if (got.length !== 1 || got[0] !== want)
    throw new Error(`told ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
  console.log(`WALK OK: told once: ${want}`);
} catch (e) {
  failed = true;
  console.error(e);
  const id = container();
  if (id !== undefined) {
    const logs = spawnSync("docker", ["logs", "--tail", "60", id], {
      encoding: "utf8",
    });
    console.log(`## docker logs\n${logs.stdout}${logs.stderr}`);
  }
  console.log(
    "## the serve's log\n" +
      said
        .filter((l) => !l.includes('"status":200'))
        .slice(-80)
        .join("\n"),
  );
} finally {
  serve.kill("SIGTERM");
  await idp.close();
  rmSync(scratch, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
