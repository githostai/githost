// A walk, not a test: a person's codespace (program#474) by hand, before the engine boots one. One container
// with this checkout's githost-runner as a codespace, on a served githost, Claude Code itself in it on a
// made-up sign-in answered by a made-up model, and one agent. The container is joined as a computer of the
// person's, the one step a codespace won't have.
//
//   GITHOST_AGENT_GITHOSTD=$(node scripts/agent-githostd.ts) node tests/system/walk-own-codespace.ts [--keep]
//
// Also GITHOST_AGENT_IMAGE (default githost-agent:main) and GITHOST_PREBUILT (scripts/prebuild.ts). --keep
// leaves it all up, to sit with, and says how to get in; Ctrl-C ends it. The model does what
// tests/runner/container/stand-in.ts says: "RUN <command>" runs one, anything else is answered "ok".
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { servePort } from "../port.ts";
import { standIn } from "../runner/container/stand-in.ts";
import { joinComputer } from "../runner/join.ts";
import { claimFirstAdminSession, claimIdp } from "../signin/claim.ts";

const ROOT = join(import.meta.dirname, "../..");
const PERSON = "rhea";
const KEEP = process.argv.includes("--keep");
const githostd = process.env.GITHOST_AGENT_GITHOSTD ?? "";
if (githostd === "") throw new Error("GITHOST_AGENT_GITHOSTD isn't set");
const image = process.env.GITHOST_AGENT_IMAGE ?? "githost-agent:main";
const port = String(await servePort(""));
const BASE = `http://127.0.0.1:${port}`;
const NAME = `githost-own-codespace-${port}`;
const SIGN_IN = "/home/agent/.claude/.credentials.json"; // paths-ok: the image's own user

const field = (v: unknown, ...keys: readonly (string | number)[]): unknown => {
  let at: unknown = v;
  for (const k of keys)
    at = typeof at === "object" && at !== null ? Reflect.get(at, k) : undefined;
  return at;
};

let failed = false;
const check = (what: string, ok: boolean, got: unknown): void => {
  if (!ok) failed = true;
  console.log(
    `${ok ? "ok  " : "FAIL"} ${what}: ${JSON.stringify(got).slice(0, 600)}`,
  );
};

const docker = (...args: string[]): string =>
  execFileSync("docker", args, { encoding: "utf8", stdio: "pipe" }).trim();
const inside = (script: string): string =>
  docker("exec", NAME, "sh", "-c", script);

/** `f`'s answer once it has one. */
async function until<T>(
  what: string,
  f: () => Promise<T | undefined>,
): Promise<T> {
  const end = Date.now() + 120_000;
  while (Date.now() < end) {
    const v = await f();
    if (v !== undefined) return v;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("never: " + what);
}

// The made-up model, and which sign-in each call to it came on.
const bearers = new Set<string>();
const model = createServer((req, res) => {
  const path = (req.url ?? "/").split("?")[0] ?? "/";
  if (path === "/v1/messages")
    bearers.add(req.headers.authorization ?? "no sign-in");
  void standIn.handle(req, res, path);
});
await new Promise<void>((r) => {
  model.listen(0, "127.0.0.1", r);
});
const modelPort = String((model.address() as AddressInfo).port);

const idp = await claimIdp(BASE, [PERSON]);
const code = randomBytes(24).toString("base64url");
const serve = spawn(process.execPath, ["scripts/serve-system.ts"], {
  cwd: ROOT,
  env: {
    ...process.env,
    ...idp.env,
    PORT: port,
    ACCEPTANCE_TOKEN: randomBytes(12).toString("hex"),
    ADMIN_CLAIM: code,
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let tail = "";
createInterface({ input: serve.stderr }).on("line", (l) => {
  tail = (tail + l + "\n").slice(-6000);
});

async function api(
  method: string,
  path: string,
  token: string,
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
  if (!res.ok || text.includes('"isError":true'))
    throw new Error(
      `${method} ${path}: ${String(res.status)} ${text.slice(0, 600)}`,
    );
  return text === "" ? null : JSON.parse(text);
}

try {
  const ready = await new Promise<boolean>((resolve) => {
    createInterface({ input: serve.stdout }).on("line", (l) => {
      if (l.includes("ready")) resolve(true);
    });
    serve.on("exit", () => {
      resolve(false);
    });
  });
  if (!ready) throw new Error("serve exited before ready:\n" + tail);
  console.log("githost is up");
  const { token, session } = await claimFirstAdminSession(BASE, code, PERSON);
  await api("POST", "/api/v3/user/repos", token, {
    name: "garden",
    auto_init: true,
  });
  const runner = await joinComputer(BASE, {
    session,
    name: "codespace",
    capacity: 4,
  });

  // The container's loopback carries githost's port and the model's to this machine, so every address
  // githost gives is one it can reach. Claude Code is sent to the made-up model by the
  // machine's settings (agents' sessions don't read the person's), and Anthropic can't be reached at all.
  const carry = [port, modelPort]
    .map(
      (p) =>
        `socat TCP-LISTEN:${p},bind=127.0.0.1,fork,reuseaddr TCP:host.docker.internal:${p} &`,
    )
    // The machine's door listens on the container's own loopback.
    .concat("socat TCP-LISTEN:17703,fork,reuseaddr TCP:127.0.0.1:7703 &")
    .join(" ");
  const claudeSettings = JSON.stringify({
    env: { ANTHROPIC_BASE_URL: `http://127.0.0.1:${modelPort}` },
  });
  const doorKey = randomBytes(16).toString("hex");
  const vars = {
    GITHOST_MACHINE: "codespace",
    GITHOST_URL: BASE,
    GITHOST_GATEWAY: BASE,
    GITHOSTD_TOKEN: runner.token,
    GITHOSTD_DOOR_KEY: doorKey,
  };
  docker(
    ...["run", "-d", "--name", NAME, "-p", "127.0.0.1::17703"],
    ...["--add-host", "host.docker.internal:host-gateway"],
    ...["api.anthropic.com", "platform.claude.com", "claude.ai"].flatMap(
      (h) => ["--add-host", `${h}:127.0.0.1`],
    ),
    ...["-v", `${githostd}:/usr/local/bin/githost-runner:ro`],
    ...["-v", `${join(ROOT, "plugins/githost")}:/opt/githost/plugin:ro`],
    ...Object.entries(vars).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
    ...["--entrypoint", "/usr/bin/tini", image, "--", "sh", "-c"],
    `${carry} sudo mkdir -p /etc/claude-code && printf %s '${claudeSettings}' | sudo tee /etc/claude-code/managed-settings.json >/dev/null && exec githost-runner container`,
  );
  // Docker publishes it on another port after a restart.
  const door = (): string =>
    `http://${docker("port", NAME, "17703/tcp").split("\n")[0] ?? ""}`;
  const machine = async (path = "", method = "GET"): Promise<unknown> => {
    const r = await fetch(`${door()}/machine${path}`, {
      method,
      headers: { "x-githost-door": doorKey },
    });
    const t = await r.text();
    return r.ok ? JSON.parse(t) : `${String(r.status)} ${t}`;
  };
  const says = (want: boolean): Promise<unknown> =>
    until(`signed_in ${String(want)}`, async () => {
      const v = await machine().catch(() => undefined);
      return field(v, "signed_in") === want ? v : undefined;
    });

  check("it says nobody is signed in", true, await says(false));
  const signIn = JSON.stringify({
    claudeAiOauth: {
      accessToken: "made-up-access",
      refreshToken: "made-up-refresh",
      expiresAt: Date.now() + 8 * 3600_000,
      scopes: ["user:inference", "user:profile"],
      subscriptionType: "max",
    },
  });
  inside(`umask 077; printf %s '${signIn}' > ${SIGN_IN}`);
  const before = inside(`sha256sum ${SIGN_IN}`);
  const at = Date.now();
  check("then that somebody is", true, await says(true));
  console.log(`     ${String(Date.now() - at)} ms after the sign-in`);

  const started = await api("POST", "/mcp", token, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "start_agent",
      arguments: {
        agent: "fern",
        grant: {
          permissions: { contents: "write", issues: "write" },
          repositories: [`${PERSON}/garden`],
        },
        message: "RUN echo hello from $(hostname) > hello.txt; ls -la",
        runner: runner.id,
      },
    },
  });
  const agent = String(field(started, "result", "structuredContent", "agent"));
  const path = `/api/v3/users/${agent}/sessions`;
  const asked = Date.now();
  const s = await until("the agent's session", async () => {
    const v = field(await api("GET", path, token), "sessions", 0);
    return field(v, "native_id") !== null || field(v, "state") === "ended"
      ? v
      : undefined;
  });
  check("the agent runs", field(s, "state") === "running", [
    field(s, "state"),
    field(s, "end_reason"),
  ]);
  await until("the model asked", () =>
    Promise.resolve(
      standIn.answers.some(
        (a) => "text" in a && a.text.startsWith("It printed"),
      )
        ? true
        : undefined,
    ),
  );
  console.log(`     its first command ran ${String(Date.now() - asked)} ms on`);
  check(
    "every call was on the person's sign-in",
    [...bearers].join() === "Bearer made-up-access",
    [...bearers],
  );
  const same = (): boolean => inside(`sha256sum ${SIGN_IN}`) === before;
  check("the sign-in is as it was", same(), same());

  const rested = await machine("/rest", "POST");
  check("it rests", field(rested, "resting") === true, rested);
  const asleep = field(await api("GET", path, token), "sessions", 0, "state");
  check("githost has the agent asleep", asleep === "asleep", asleep);
  check("the sign-in is as it was after a rest", same(), same());
  docker("stop", "-t", "60", NAME);
  docker("start", NAME);
  check("started again, somebody is signed in", true, await says(true));
  check("the sign-in is as it was after a stop", same(), same());
  await api("POST", "/mcp", token, {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name: "send",
      arguments: { to: [agent], text: "RUN cat hello.txt; echo woken" },
    },
  });
  const sent = Date.now();
  const woken = await until("the message answered", () =>
    Promise.resolve(
      standIn.answers.find(
        (a) =>
          "text" in a &&
          a.text.startsWith("It printed") &&
          a.text.includes("woken"),
      ),
    ),
  );
  check(
    `a message woke the agent, ${String(Date.now() - sent)} ms on, in the same conversation and folder`,
    "text" in woken && woken.text.includes("hello from") && woken.messages > 3,
    woken,
  );
  check("the sign-in is as it was after a wake", same(), same());

  if (KEEP) {
    console.log(`
Up. ${agent} is in ${NAME}, a codespace of ${PERSON}'s.
  Beside the agent:   docker exec -it ${NAME} claude agents   (Enter steps in)
  A shell there:      docker exec -it ${NAME} bash -l
  The machine's door: ${door()} (x-githost-door: ${doorKey})
  githost:            ${BASE}/agents/${agent}   as ${PERSON}: cookie githost_session=${session}
Ctrl-C ends it.`);
    await new Promise<void>((r) => process.once("SIGINT", r));
  }
} catch (e) {
  failed = true;
  console.log(`FAIL ${String(e)}`);
  try {
    console.log(docker("logs", "--tail", "40", NAME));
    console.log(inside("tail -c 4000 ~/.githostd/records.jsonl"));
  } catch {
    // No container yet.
  }
} finally {
  try {
    docker("rm", "-f", "-v", NAME);
  } catch {
    // Never made.
  }
  serve.kill("SIGTERM");
  await new Promise((r) => serve.once("exit", r));
  model.close();
  await idp.close();
}
process.exit(failed ? 1 : 0);
