// A walk, not a test: an agent retired on githost's own machine leaves what it hadn't pushed on its `ended/`
// branch (githost#780), however it was when it was retired: at work, asleep, or stopped as it slept, which starts
// no machine and so saves nothing by itself. One stopped as it slept and then started on its person's computer leaves
// it there too, as it goes on, and is retired after.
//
//   docker build --target agent -f crates/githostd/Dockerfile -t githost-agent:walk . &&
//     GITHOST_AGENT_IMAGE=githost-agent:walk node tests/system/walk-retire.ts
//
// A real container for each, with githostd and a fake `claude` (crates/githostd/tests/fake-claude.ts), and an
// uncommitted file in its clone of a private repository.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { servePort } from "../port.ts";
import { claimFirstAdminSession, claimIdp } from "../signin/claim.ts";
import { joinComputer } from "../runner/join.ts";
import { keepModelSecret } from "./model-secret.ts";

const ROOT = join(import.meta.dirname, "../..");
const PERSON = "rhea";
const REPO = `${PERSON}/notes`;

const scratch = mkdtempSync(join(tmpdir(), "walk-retire-"));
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
    GITHOST_AGENT_ENV: "GITHOSTD_IDLE_SECS=30",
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
  const claimed = await claimFirstAdminSession(BASE, code, PERSON);
  ({ token } = claimed);
  await keepModelSecret(rest);
  await rest("POST", "/user/repos", {
    name: "notes",
    private: true,
    auto_init: true,
  });
  const computer = await joinComputer(BASE, {
    session: claimed.session,
    name: "rhea-laptop",
  });
  for (const how of ["working", "asleep", "stopped", "moved"] as const) {
    const agent = `${PERSON}/${how}`;
    const sessions = `/users/${encodeURIComponent(agent)}/sessions`;
    const session = async (): Promise<unknown> =>
      field(await rest("GET", sessions), "sessions", 0);
    const reaches = (state: string): Promise<true> =>
      until(`${how}: ${state}`, 300, async () =>
        field(await session(), "state") === state ? true : undefined,
      );
    await rest("POST", "/user/agents", {
      name: how,
      repositories: [REPO],
      role: "write",
    });
    const before = container();
    await rest("POST", sessions, {
      runner: "githost",
      repos: [REPO],
      message: "Read the notes",
    });
    const id = await until(`${how}: container`, 300, () => {
      const now = container();
      return now === before ? undefined : now;
    });
    await until(`${how}: its file`, 300, () =>
      inside(
        id,
        "d=$(find /home/agent -type d -name .git -path '*notes/.git' | head -1) && [ -n \"$d\" ] && " + // paths-ok: the container's own home
          `git -C "$d/.." rev-parse HEAD && echo 'from ${how}' > "$d/../unsaved.txt"`,
      ),
    );
    if (how === "working") await reaches("running");
    else await reaches("asleep");
    if (how === "stopped" || how === "moved") {
      await rest(
        "POST",
        `${sessions}/${String(field(await session(), "id"))}/cancel`,
      );
      await reaches("ended");
    }
    const ended = async (): Promise<string | undefined> => {
      const refs = await rest(
        "GET",
        `/repos/${REPO}/git/matching-refs/heads/ended/${agent}/`,
      );
      const ref = field(refs, 0, "ref");
      return typeof ref === "string" ? ref : undefined;
    };
    if ((await ended()) !== undefined)
      throw new Error(`${how}: an ended branch before it's retired`);
    // Its last session on githost's machine is the one its work is told of.
    let nth = 0;
    if (how === "moved") {
      await rest("POST", sessions, {
        runner: computer.id,
        message: "Go on there",
      });
      nth = 1;
    } else await rest("POST", `/users/${encodeURIComponent(agent)}/retire`);
    const ref = await until(`${how}: its ended branch`, 300, ended);
    const file = await rest(
      "GET",
      `/repos/${REPO}/contents/unsaved.txt?ref=${encodeURIComponent(ref.replace("refs/heads/", ""))}`,
    );
    const text = Buffer.from(
      String(field(file, "content")),
      "base64",
    ).toString();
    if (text.trim() !== `from ${how}`)
      throw new Error(`${how}: unsaved.txt on ${ref} is ${text}`);
    // Its session names the branch, and it has no role once that's over.
    await until(`${how}: its session naming the branch`, 120, async () =>
      JSON.stringify(
        field(await rest("GET", sessions), "sessions", nth, "kept"),
      ).includes(ref.replace("refs/heads/", ""))
        ? true
        : undefined,
    );
    if (how === "moved") {
      // Its folder is there still, and goes once it's retired, with nothing more pushed.
      if (
        inside(container() ?? "", "find /home/agent -name unsaved.txt") === ""
      )
        // paths-ok: the container's own home
        throw new Error("moved: its folder went as it was saved");
      await rest("POST", `/users/${encodeURIComponent(agent)}/retire`);
    }
    await until(`${how}: no role left`, 120, async () =>
      JSON.stringify(
        await rest("GET", `/repos/${REPO}/collaborators`),
      ).includes(`"${agent}"`)
        ? undefined
        : true,
    );
    const refs = await rest(
      "GET",
      `/repos/${REPO}/git/matching-refs/heads/ended/${agent}/`,
    );
    if (field(refs, "length") !== 1)
      throw new Error(`${how}: ${JSON.stringify(refs)}`);
    console.log(
      `${how}: saved on ${ref}; ${String(field(await session(), "ended_why"))}`,
    );
  }
  console.log("WALK OK");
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
