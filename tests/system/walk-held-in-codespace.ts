// A walk, not a test: secrets held back for agents who work in a person's own codespace (githost/githost#272), in a
// real container. The codespace starts holding none. Then its person saves two, one for each of two agents and both
// for the same service, and starts the agents there. Each has a stand-in, the service gets each one's value, taking
// one away stops that one alone, and a finished session's stand-in stops working though the agent still has the secret.
// Then a saved key given to an agent at work (githost/githost#757), there and in a machine of the agent's own: it asks,
// its person answers, and it's told and uses the key with nobody starting it again.
// Every value is made up, and nothing leaves this machine.
//
//   docker build --target agent -f crates/githostd/Dockerfile -t githost-agent:walk . &&
//     sudo sysctl -w net.ipv4.ip_unprivileged_port_start=443 &&
//     echo "127.0.0.3 named.example.com" | sudo tee -a /etc/hosts &&
//     echo "127.0.0.1 api.anthropic.com platform.claude.com claude.ai console.anthropic.com" | sudo tee -a /etc/hosts &&
//     GITHOST_AGENT_IMAGE=githost-agent:walk node tests/system/walk-held-in-codespace.ts      (Linux, away.ts)
//
// What stands in for Cloudflare is Docker and the intercept (scripts/agent-container-host.ts). The engine's key door,
// githostd, the image and its trust in the certificate are githost's own.
import { execFile, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer as createHttp } from "node:http";
import { createServer as createHttps } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { sealValue } from "../../apps/repo/src/ci/secret-seal.ts";
import { servePort } from "../port.ts";
import { standIn } from "../runner/container/stand-in.ts";
import { claimFirstAdminSession, claimIdp } from "../signin/claim.ts";

const PERSON = "rhea";
const REPO = `${PERSON}/garden`;
const NAMED = "named.example.com";
const SIGN_IN = "/home/agent/.claude/.credentials.json"; // paths-ok: the image's own user
/** Each agent's secret. Made here, so no file holds them: who receives each is the walk's evidence. */
const VALUES = {
  fern: "walk-fern-" + randomBytes(16).toString("hex"),
  moss: "walk-moss-" + randomBytes(16).toString("hex"),
  // Given while they work: iris in the codespace, and wren in a machine of its own.
  iris: "walk-iris-" + randomBytes(16).toString("hex"),
  wren: "walk-wren-" + randomBytes(16).toString("hex"),
};
type Name = keyof typeof VALUES;
const NAMES = ["fern", "moss"] as const;
const ASKING = ["iris", "wren"] as const;
const secretOf = (name: Name): string => name.toUpperCase() + "_TOKEN";
const named = (text: string): string =>
  Object.entries(VALUES).reduce(
    (t, [name, value]) => t.replaceAll(value, `<the value of ${name}'s>`),
    text,
  );
const sleep = (ms: number): Promise<void> =>
  new Promise((r) => setTimeout(r, ms));

let failed = false;
const check = (what: string, ok: boolean, got?: unknown): void => {
  if (!ok) failed = true;
  console.log(
    `${ok ? "ok    " : "FAILED"} ${what}` +
      (got === undefined
        ? ""
        : `: ${named(typeof got === "string" ? got : JSON.stringify(got)).slice(0, ok ? 800 : 6000)}`),
  );
};
const field = (v: unknown, ...keys: readonly (string | number)[]): unknown => {
  let at: unknown = v;
  for (const k of keys)
    at = typeof at === "object" && at !== null ? Reflect.get(at, k) : undefined;
  return at;
};
const docker = (...args: string[]): string =>
  execFileSync("docker", args, {
    encoding: "utf8",
    stdio: "pipe",
    maxBuffer: 1 << 26,
  }).trim();
async function until<T>(
  what: string,
  f: () => T | undefined | Promise<T | undefined>,
  seconds = 180,
): Promise<T> {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    const v = await f();
    if (v !== undefined) return v;
    await sleep(500);
  }
  throw new Error("never: " + what);
}

// ---- the service, recording each credential as it arrived ----

const scratch = mkdtempSync(join(tmpdir(), "walk-held-"));
const at = (name: string): string => join(scratch, name);
const openssl = (...args: string[]): void => {
  execFileSync("openssl", args, { cwd: scratch, stdio: "pipe" });
};
openssl(
  ...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2"],
  ...["-subj", "/CN=walk services", "-keyout", "ca.key", "-out", "ca.crt"],
);
openssl(
  ...["req", "-new", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=walk"],
  ...["-keyout", "service.key", "-out", "service.csr"],
);
writeFileSync(at("ext"), `subjectAltName=DNS:${NAMED}\n`);
openssl(
  ...["x509", "-req", "-in", "service.csr", "-CA", "ca.crt", "-CAkey"],
  ...["ca.key", "-CAcreateserial", "-days", "2", "-extfile", "ext"],
  ...["-out", "service.crt"],
);
const arrived: { readonly at: number; readonly auth: string }[] = [];
const service = createHttps(
  {
    key: readFileSync(at("service.key")),
    cert: readFileSync(at("service.crt")),
  },
  (req, res) => {
    arrived.push({
      at: Date.now(),
      auth: String(req.headers.authorization ?? ""),
    });
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("ok\n");
  },
);
await new Promise<void>((ok) => service.listen(443, "127.0.0.3", ok));
/** How many calls came with this agent's value. */
const used = (name: Name): number =>
  arrived.filter((a) => a.auth === "Bearer " + VALUES[name]).length;

const model = createHttp((req, res) => {
  // As githost asks about a Claude key when it's saved.
  if (req.url?.startsWith("/v1/models") === true) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"data":[],"has_more":false}');
    return;
  }
  void standIn.handle(req, res, (req.url ?? "/").split("?")[0] ?? "/");
});
await new Promise<void>((ok) => model.listen(0, "127.0.0.1", ok));

// ---- githost ----

const BASE = `http://127.0.0.1:${String(await servePort(""))}`;
const idp = await claimIdp(BASE, [PERSON]);
const code = randomBytes(24).toString("base64url");
const serve = spawn(process.execPath, ["scripts/serve-system.ts"], {
  cwd: join(import.meta.dirname, "../.."),
  env: {
    ...process.env,
    ...idp.env,
    PORT: new URL(BASE).port,
    ADMIN_CLAIM: code,
    GITHOST_AGENT_CONTAINERS: "1",
    GITHOST_AGENT_HTTPS: "1",
    GITHOST_AGENT_ENV: "GITHOSTD_IDLE_SECS=900",
    GITHOST_CLAUDE_API: `http://127.0.0.1:${String((model.address() as AddressInfo).port)}`,
    // What the engine's own calls out trust: the service above.
    NODE_EXTRA_CA_CERTS: at("ca.crt"),
  },
  stdio: ["ignore", "pipe", "pipe"],
});
const said: string[] = [];
createInterface({ input: serve.stderr }).on("line", (l) => {
  said.push(l);
  if (l.includes("[agent-containers]")) console.error(named(l));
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

let token = "";
async function api(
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
  if (res.status >= 300 || text.includes('"isError":true'))
    throw new Error(
      `${method} ${path}: ${String(res.status)} ${text.slice(0, 600)}`,
    );
  return text === "" ? null : JSON.parse(text);
}
const tool = async (name: string, args: unknown): Promise<unknown> =>
  field(
    await api("POST", "/mcp", {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
    "result",
    "structuredContent",
  );

let container = "";
const inside = (script: string, user = "agent"): string => {
  for (let tries = 0; ; tries++)
    try {
      return docker("exec", "-u", user, container, "bash", "-c", script);
    } catch (e) {
      // It's paused for a moment whenever its disk is saved.
      if (tries === 240 || !String(e).includes("is paused")) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
    }
};
/** What an agent runs, with its name and its secret's: what that is there, then a call every half second. */
const PROGRAM = `#!/bin/bash
cd /tmp
token=$(printenv "$2")
echo "$token" > "$1.standin"
while :; do
  curl -s -m 20 -w ' [%{http_code}]' -H "Authorization: Bearer $token" https://${NAMED}/ | tr '\\n' ' '
  echo
  sleep 0.5
done > "$1.out" 2>&1 &
echo started
`;
const lastOf = (name: Name): string => inside(`tail -n 3 /tmp/${name}.out`);
/** Whether `name`'s value goes on arriving, over the next few seconds. */
const goesOn = async (name: Name): Promise<boolean> => {
  const before = used(name);
  await sleep(4000);
  return used(name) > before;
};

try {
  if (!ready) throw new Error("serve exited before ready");
  ({ token } = await claimFirstAdminSession(BASE, code, PERSON));
  const repo = await api("POST", "/api/v3/user/repos", {
    name: "garden",
    auto_init: true,
  });
  const agents: Record<string, { login: string; id: number }> = {};
  for (const name of [...NAMES, ...ASKING]) {
    const a = await api("POST", "/api/v3/user/agents", {
      name,
      repositories: [REPO],
      role: "write",
    });
    agents[name] = {
      login: String(field(a, "login")),
      id: Number(field(a, "id")),
    };
  }

  // The codespace first, with no secret held back anywhere: what's below comes while it runs.
  const created = await api("POST", "/api/v3/user/codespaces", {
    repository_id: field(repo, "id"),
    ref: "main",
    machine: "standard-1",
  });
  const codespace = String(field(created, "name"));
  await until(
    "the codespace Available",
    async () =>
      field(
        await api("GET", `/api/v3/user/codespaces/${codespace}`),
        "state",
      ) === "Available"
        ? true
        : undefined,
    600,
  );
  container =
    docker("ps", "-q", "--filter", "name=githost-ac-").split("\n")[0] ?? "";
  check(
    "it starts trusting the key door's certificate",
    inside(
      "openssl verify -CAfile /etc/ssl/certs/ca-certificates.crt /etc/cloudflare/certs/cloudflare-containers-ca.crt",
    ).endsWith("OK"),
  );
  const settings = JSON.stringify({
    env: {
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${String((model.address() as AddressInfo).port)}`,
    },
    // Auto mode's check can't answer here, and auto mode ignores a rule that allows every command.
    permissions: { allow: ["Bash(walk-held:*)", "mcp__githost__ask_for_key"] },
  });
  inside(
    `mkdir -p /etc/claude-code && printf %s '${settings}' > /etc/claude-code/managed-settings.json`,
    "root",
  );
  const program = `echo ${Buffer.from(PROGRAM).toString("base64")} | base64 -d > /usr/local/bin/walk-held && chmod 755 /usr/local/bin/walk-held`;
  inside(program, "root");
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

  const secrets = "/api/v3/user/codespaces/secrets";
  const key = await api("GET", secrets + "/public-key");
  for (const name of NAMES)
    await api("PUT", `${secrets}/${secretOf(name)}`, {
      encrypted_value: sealValue(VALUES[name], String(field(key, "key"))),
      key_id: field(key, "key_id"),
      agents: "selected",
      selected_agent_ids: [agents[name]?.id],
      selected_repository_ids: [field(repo, "id")],
      held_back: { hosts: [NAMED] },
    });
  for (const name of NAMES)
    await tool("start_agent", {
      agent: agents[name]?.login,
      message: `RUN walk-held ${name} ${secretOf(name)}`,
      runner: codespace,
    });
  for (const name of NAMES) {
    await until(`${name}'s value at the service`, () =>
      used(name) > 0 ? true : undefined,
    );
    const standInThere = inside(`cat /tmp/${name}.standin`);
    check(
      `${name} has a stand-in, and the service gets the value`,
      standInThere.length > 20 && !standInThere.includes(VALUES[name]),
      standInThere,
    );
  }
  check(
    "neither value is anywhere in the machine's files or its processes' environments",
    inside(
      `grep -rlE '${Object.values(VALUES).join("|")}' /tmp /home /proc/[0-9]*/environ 2>/dev/null || true`, // paths-ok: in the container
      "root",
    ) === "",
  );
  check(
    "neither has the other's",
    inside(
      `grep -l -- "$(cat /tmp/moss.standin)" /tmp/fern.out /tmp/fern.standin || true`,
    ) === "",
  );

  await api("DELETE", `${secrets}/${secretOf("moss")}`);
  const deleted = Date.now();
  await sleep(15_000);
  const last =
    arrived.findLast((a) => a.auth === "Bearer " + VALUES.moss)?.at ?? 0;
  check(
    `moss's stops within 10 s of being deleted: the last came ${String(last - deleted)} ms after`,
    last - deleted <= 10_000 && !(await goesOn("moss")),
    lastOf("moss"),
  );
  check(
    "fern's goes on, to the same host",
    await goesOn("fern"),
    lastOf("fern"),
  );

  const fern = agents.fern?.login ?? "";
  const session = field(
    await api("GET", `/api/v3/users/${fern}/sessions`),
    "sessions",
    0,
    "id",
  );
  // The stand-in copied out first, and used by the codespace's person, so what stops it isn't its program's end.
  const copy = inside("cat /tmp/fern.standin");
  // Not waited for in place, as `inside` does: this process is also the service it calls.
  const byHand = async (): Promise<string> => {
    const call = `curl -s -m 20 -w ' [%{http_code}]' -H 'Authorization: Bearer ${copy}' https://${NAMED}/`;
    for (let tries = 0; ; tries++)
      try {
        const { stdout } = await promisify(execFile)("docker", [
          ...["exec", "-u", "agent", container, "bash", "-c", call],
        ]);
        return stdout.trim();
      } catch (e) {
        if (tries === 240 || !String(e).includes("is paused")) throw e;
        await sleep(500);
      }
  };
  check(
    "fern's works while its session is live",
    (await byHand()).includes("[200]"),
  );
  await api(
    "POST",
    `/api/v3/users/${fern}/sessions/${String(session)}/cancel`,
    {},
  );
  await until("fern's session ended", async () =>
    field(
      await api("GET", `/api/v3/users/${fern}/sessions`),
      "sessions",
      0,
      "state",
    ) === "ended"
      ? true
      : undefined,
  );
  await sleep(11_000);
  const after = await byHand();
  check(
    "once its session has ended, its stand-in is refused, by name",
    after.includes("[403]") && after.includes(secretOf("fern")),
    after,
  );

  // ---- a saved key, given to an agent at work ----
  await api("PUT", `${secrets}/ANTHROPIC_API_KEY`, {
    // The engine sends a stand-in for Claude only a key that says it's made up.
    encrypted_value: sealValue(
      "sk-ant-stand-in-" + randomBytes(30).toString("hex"),
      String(field(key, "key")),
    ),
    key_id: field(key, "key_id"),
    agents: "selected",
    selected_agent_ids: [agents.wren?.id],
    selected_repository_ids: [field(repo, "id")],
  });
  const where = {
    hosts: [NAMED],
    headers: [{ header: "authorization", how: "bearer" }],
    calls: null,
  };
  const machines = (): string[] =>
    docker("ps", "-q", "--filter", "name=githost-ac-").split("\n");
  const keys = `/api/repos/${REPO}/keys`;
  for (const name of ASKING) {
    const login = agents[name]?.login;
    const ask = JSON.stringify({
      repo: REPO,
      name: secretOf(name),
      why: "To read the garden's readings",
      hosts: [NAMED],
      calls: [{ name: "read", method: "GET", path: "/" }],
    });
    const before = machines();
    await tool("start_agent", {
      agent: login,
      message: `CALL mcp__githost__ask_for_key ${ask}`,
      runner: name === "iris" ? codespace : "githost",
    });
    const asked = await until(
      `${name}'s ask`,
      async () => {
        const list = field(await api("GET", `${keys}/asks`), "asks");
        return field(list, 0, "name") === secretOf(name)
          ? field(list, 0, "id")
          : undefined;
      },
      360,
    );
    if (name === "wren") {
      container = machines().find((id) => !before.includes(id)) ?? "";
      inside(program, "root");
      check(
        "a machine of its own trusts the key door with no key to its name; adding the certificate takes",
        inside(
          "openssl verify -CAfile /etc/ssl/certs/ca-certificates.crt /etc/cloudflare/certs/cloudflare-containers-ca.crt",
        ).endsWith("OK"),
        inside("{ time update-ca-certificates; } 2>&1 | grep real", "root"),
      );
    }
    // Its turn over, so what it hears is what wakes it.
    await sleep(5000);
    const given = Date.now();
    await api("PUT", `${keys}/asks/${String(asked)}`, {
      value: VALUES[name],
      where,
    });
    const told = await until(`${name} told it has the key`, () =>
      standIn.answers.find((a) =>
        a.said.includes(`$${secretOf(name)} is set in each command`),
      ),
    );
    check(
      `${name} is told, and works again, ${String(Date.now() - given)} ms after its person answered`,
      told.said !== "",
      told.said,
    );
    await tool("send", {
      to: login,
      text: `RUN walk-held ${name} ${secretOf(name)}`,
    });
    await until(`${name}'s value at the service`, () =>
      used(name) > 0 ? true : undefined,
    );
    const there = inside(`cat /tmp/${name}.standin`);
    check(
      `${name} has a stand-in in the session it had, and the service gets the value`,
      there.length > 20 && !there.includes(VALUES[name]),
      there,
    );
    check(
      `${name}'s value isn't in the machine's files or its processes' environments`,
      inside(
        `grep -rlE '${VALUES[name]}' /tmp /home /dev/shm /proc/[0-9]*/environ 2>/dev/null || true`, // paths-ok: in the container
        "root",
      ) === "",
    );
    await api("DELETE", `${keys}/${secretOf(name)}`);
    const taken = Date.now();
    await sleep(5000);
    const lastUse =
      arrived.findLast((a) => a.auth === "Bearer " + VALUES[name])?.at ?? 0;
    check(
      `${name}'s stops at the next request: the last came ${String(lastUse - taken)} ms after it was removed`,
      !(await goesOn(name)),
      lastOf(name),
    );
  }
} catch (e) {
  failed = true;
  console.log(`FAILED ${named(String(e))}`);
  console.log(
    "\n--- serve, last lines ---\n" + named(said.slice(-60).join("\n")),
  );
  console.log(
    "model answered: " +
      named(
        JSON.stringify(
          standIn.answers.map((a) =>
            "text" in a ? a.text.slice(0, 500) : "command" in a ? a.command : a,
          ),
        ),
      ),
  );
  if (container !== "")
    try {
      console.log(named(docker("logs", "--tail", "60", container)));
      console.log(named(inside("tail -n 5 /tmp/*.out /etc/hosts")));
    } catch (error) {
      console.log("couldn't look inside: " + String(error));
    }
} finally {
  serve.kill("SIGTERM");
  await new Promise((r) => serve.once("exit", r));
  if (container !== "")
    try {
      docker("rm", "-f", "-v", container);
    } catch {
      // Gone already.
    }
  await idp.close();
  model.close();
  service.close();
}
console.log(failed ? "\nwalk: FAILED" : "\nwalk: passed");
process.exit(failed ? 1 : 0);
