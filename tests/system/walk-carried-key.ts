// A walk, not a test: a saved key and a held-back secret carried to another instance by a backup and a
// restore, and used there by an agent, as after restoring onto a fresh instance in place of a damaged one
// with `pnpm selfhost --saved-keys-from` (docs/selfhost/backup.md, "In place of a damaged instance").
// Every value is made up, and nothing leaves this machine.
//
//   docker build -f crates/githostd/Dockerfile -t githost-agent:walk . &&
//     sudo sysctl -w net.ipv4.ip_unprivileged_port_start=443 &&
//     echo "127.0.0.3 named.example.com second.example.com api.anthropic.com" | sudo tee -a /etc/hosts &&
//     GITHOST_AGENT_IMAGE=githost-agent:walk node tests/system/walk-carried-key.ts      (Linux, away.ts)
//
// 1. Instance A: a repository with a saved key (its value for named.example.com) and a held-back
//    Codespaces secret (its value for second.example.com), both for an agent there.
// 2. A is backed up whole (scripts/backup.ts), and stopped.
// 3. Instance B is served with its own keys but A's for saved keys: withSavedKeysOf, which is what
//    --saved-keys-from deploys (scripts/selfhost-system.ts keysFor). A's backup is restored onto it as
//    its Container runs a restore (tests/backup/restore-local.ts).
// 4. On B, the agent is started, and its Bash calls both hosts with what it was given, stand-ins.
//    Each host receiving the real value is the evidence: B's engine opened boxes A sealed. A control
//    call with no key shows the hosts see only what the engine puts in.
//
// On both, a limited token that manages an organization's agents can't replace the token of one given a
// key, nor of the agent above it, and can replace one with neither (auth's requireNoKeys).
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer as createHttp } from "node:http";
import { createServer as createHttps } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { keysIn, makeKeys, withSavedKeysOf } from "../../config/keys.ts";
import { sealValue } from "../../apps/repo/src/ci/secret-seal.ts";
import { backupAll, client } from "../../scripts/backup.ts";
import { restoreLocally } from "../backup/restore-local.ts";
import { instances } from "../upgrade/serve.ts";
import { standIn } from "../runner/container/stand-in.ts";

const ROOT = "root";
const SHOP = `${ROOT}/shop`;
const AGENT = "carrier";
const ORG = "walkers";
const STOCK = `${ORG}/stock`;
const NAMED = "named.example.com";
const SECOND = "second.example.com";
/** Made here, so no file holds them: who receives each is the walk's evidence. */
const VALUES = {
  WALK_KEY: "walk-key-" + randomBytes(16).toString("hex"),
  // Given before the agent's access ended on A: over there, and over on B too.
  OLD_KEY: "old-key-" + randomBytes(16).toString("hex"),
  WALK_REPO: "walk-repo-" + randomBytes(16).toString("hex"),
  ORG_KEY: "org-key-" + randomBytes(16).toString("hex"),
  // The engine sends a stand-in for Claude only a key that says it's made up.
  ANTHROPIC_API_KEY: "sk-ant-stand-in-" + randomBytes(30).toString("hex"),
};
const named = (text: string): string =>
  Object.entries(VALUES).reduce(
    (t, [name, value]) => t.replaceAll(value, `<the value of ${name}>`),
    text,
  );
const sleep = (ms: number): Promise<void> =>
  new Promise((r) => setTimeout(r, ms));

let failed = false;
/** Whether a check has failed so far: read through a call, which the checker can't narrow. */
const failedYet = (): boolean => failed;
const step = (what: string, v: unknown): void => {
  const text = typeof v === "string" ? v : JSON.stringify(v, null, 2);
  console.log(`\n## ${what}\n${named(text).slice(0, 4000)}`);
};
const check = (what: string, ok: boolean): void => {
  if (!ok) failed = true;
  console.log(`${ok ? "ok    " : "FAILED"} ${what}`);
};
const field = (o: unknown, key: string): unknown =>
  Reflect.get(Object(o), key) as unknown;

// ---- the services: one server for every host here, recording what arrives ----

interface Arrived {
  readonly host: string;
  readonly call: string;
  readonly auth: string;
}
const arrived: Arrived[] = [];
const work = mkdtempSync(join(tmpdir(), "walk-carried-key-"));
const at = (name: string): string => join(work, name);
const openssl = (...args: string[]): void => {
  execFileSync("openssl", args, { cwd: work, stdio: "pipe" });
};
openssl(
  ...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2"],
  ...["-subj", "/CN=walk services", "-keyout", "ca.key", "-out", "ca.crt"],
);
openssl(
  ...["req", "-new", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=walk"],
  ...["-keyout", "service.key", "-out", "service.csr"],
);
writeFileSync(
  at("ext"),
  `subjectAltName=${[NAMED, SECOND, "api.anthropic.com"].map((h) => "DNS:" + h).join(",")}\n`,
);
openssl(
  ...["x509", "-req", "-in", "service.csr", "-CA", "ca.crt", "-CAkey"],
  ...["ca.key", "-CAcreateserial", "-days", "2", "-extfile", "ext"],
  ...["-out", "service.crt"],
);
const services = createHttps(
  {
    key: readFileSync(at("service.key")),
    cert: readFileSync(at("service.crt")),
  },
  (req, res) => {
    arrived.push({
      host: String(req.headers.host),
      call: `${String(req.method)} ${String(req.url)}`,
      auth: String(req.headers.authorization ?? ""),
    });
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("ok\n");
  },
);
await new Promise<void>((ok) => services.listen(443, "127.0.0.3", ok));

const claudeApi = createHttp((req, res) => {
  const path = new URL(req.url ?? "/", "http://claude").pathname;
  if (path === "/v1/models") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"data":[],"has_more":false}');
  } else void standIn.handle(req, res, path);
});
await new Promise<void>((ok) => claudeApi.listen(0, "127.0.0.1", ok));

// Both instances run agents in containers, calling out through the engine to the services above.
Object.assign(process.env, {
  GITHOST_AGENT_CONTAINERS: "1",
  GITHOST_AGENT_HTTPS: "1",
  GITHOST_AGENT_ENV: "GITHOSTD_IDLE_SECS=900",
  GITHOST_CLAUDE_API: `http://127.0.0.1:${String((claudeApi.address() as AddressInfo).port)}`,
  NODE_EXTRA_CA_CERTS: at("ca.crt"),
});
const { serve, cleanup } = instances({
  work,
  root: resolve(import.meta.dirname, "../.."),
  log: (s) => {
    process.stderr.write(`[walk] ${s}\n`);
  },
  acceptance: randomBytes(16).toString("hex"),
});

/** A REST call as `token` on `base`, its answer's JSON, thrown on a refusal. */
async function rest(
  base: string,
  token: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<unknown> {
  const res = await fetch(base + path, {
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
  return text === "" ? null : (JSON.parse(text) as unknown);
}

/** A tool's answer, or its refusal in words. */
async function tool(
  base: string,
  token: string,
  name: string,
  args: unknown,
): Promise<{ ok: boolean; answer: unknown }> {
  const res = await fetch(base + "/mcp", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const { result, error } = (await res.json()) as {
    result?: {
      isError?: boolean;
      structuredContent?: unknown;
      content?: unknown;
    };
    error?: unknown;
  };
  return {
    ok: error === undefined && result?.isError !== true,
    answer: error ?? result?.structuredContent ?? result?.content,
  };
}

/** ORG's agents: one above another that's given a key, and one with nothing to do with either. */
async function makeOrgAgents(base: string, admin: string): Promise<void> {
  const as = (token: string, path: string, body: unknown, method = "POST") =>
    rest(base, token, method, path, body);
  await as(admin, "/api/v3/admin/organizations", { login: ORG });
  await as(admin, `/api/v3/orgs/${ORG}/repos`, { name: "stock" });
  const grant = {
    permissions: { contents: "read", metadata: "read" },
    repositories: [STOCK],
  };
  const agents = `/api/v3/orgs/${ORG}/agents`;
  const lead = await as(admin, agents, { name: "lead", grant });
  await as(admin, agents, { name: "neither", grant });
  // Made by the lead itself, so it stands under it.
  await as(String(field(lead, "token")), "/api/v3/user/agents", {
    name: "keyed",
    grant,
  });
  const key = `/api/repos/${STOCK}/keys/ORG_KEY`;
  const where = {
    hosts: [NAMED],
    headers: [{ header: "authorization", how: "bearer" }],
    calls: [{ name: "org", method: "GET", path: "/org" }],
  };
  await as(
    admin,
    key,
    { value: VALUES.ORG_KEY, about: "An organization's agent's key", where },
    "PUT",
  );
  await as(
    admin,
    `${key}/agents/${encodeURIComponent(`${ORG}/keyed`)}`,
    {},
    "PUT",
  );
}

/** What a limited token made here, signed in, is told when it replaces each of ORG's agents' tokens. */
async function checkLimitedToken(
  on: string,
  base: string,
  session: string,
): Promise<void> {
  const made = await rest(base, session, "POST", "/api/v3/user/tokens", {
    name: `limited on ${on}`,
    permissions: { contents: "read", metadata: "read" },
    repositories: [STOCK],
    organization: { login: ORG, permissions: { agents: "write" } },
    expires_at: null,
  });
  const token = String(field(made, "token"));
  for (const [name, status, what] of [
    ["keyed", 403, "an agent given a key: refused"],
    ["lead", 403, "the agent above it: refused"],
    ["neither", 201, "an agent with neither: replaced"],
  ] as const) {
    const res = await fetch(`${base}/api/v3/agents/${ORG}/${name}/token`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    // The new token is in a 201's body, so only a refusal's is printed.
    const said = res.status === 201 ? "" : await res.text();
    const ok =
      res.status === status && (status === 201 || said.includes("saved key"));
    check(`on ${on}, a limited token replacing the token of ${what}`, ok);
    if (!ok) step(`${name}: ${String(res.status)}`, said);
  }
}

/** A Codespaces secret set as gh does: sealed to its level's key. */
async function setSecret(
  base: string,
  token: string,
  level: string,
  name: keyof typeof VALUES,
  more: object,
): Promise<void> {
  const key = await rest(base, token, "GET", `${level}/public-key`);
  await rest(base, token, "PUT", `${level}/${name}`, {
    encrypted_value: sealValue(VALUES[name], String(field(key, "key"))),
    key_id: field(key, "key_id"),
    ...more,
  });
}

const container = (): string =>
  execFileSync("docker", ["ps", "-q", "--filter", "name=githost-ac-"], {
    encoding: "utf8",
  })
    .trim()
    .split("\n")[0] ?? "";
const inside = (...args: string[]): string => {
  const r = spawnSync("docker", ["exec", container(), ...args], {
    encoding: "utf8",
    maxBuffer: 1 << 26,
  });
  return r.stdout + r.stderr;
};

/** What the agent runs, in its own Bash. */
const SCRIPT = `cd /tmp; exec > walk.out 2>&1
try() { echo; echo "# $1"; shift; curl -s -m 20 -w '[%{http_code}]\\n' "$@"; }
try 'WALK_KEY to the host it names' -H "Authorization: Bearer $WALK_KEY" https://${NAMED}/one
try 'OLD_KEY, given before its access ended' -H "Authorization: Bearer $OLD_KEY" https://${NAMED}/old
try 'WALK_REPO, the call it allows' -H "Authorization: Bearer $WALK_REPO" https://${SECOND}/allowed
try 'nothing, to the named host' https://${NAMED}/bare
echo done
`;

/** Start `agent` on `base` to run SCRIPT in its own Bash, and answer what it printed. */
async function runAgent(
  base: string,
  token: string,
  agent: string,
  number: unknown,
): Promise<string> {
  const script = Buffer.from(SCRIPT).toString("base64");
  const started = await tool(base, token, "start_agent", {
    agent,
    goal: { repo: SHOP, number },
    message: `RUN echo ${script} | base64 -d > /tmp/walk.sh; bash /tmp/walk.sh; cat /tmp/walk.out`,
  });
  step("start_agent", started);
  if (!started.ok) throw new Error("the agent didn't start");
  let out = "";
  for (let i = 0; i < 360 && !out.includes("\ndone"); i++) {
    await sleep(1000);
    if (container() !== "") out = inside("cat", "/tmp/walk.out");
  }
  check("the agent ran the commands", out.includes("\ndone"));
  step("what the agent saw", out);
  return out;
}

/** The agent's machines gone, so the next start's container is the only one. */
function removeContainers(): void {
  const ids = execFileSync(
    "docker",
    ["ps", "-aq", "--filter", "name=githost-ac-"],
    { encoding: "utf8" },
  )
    .trim()
    .split("\n")
    .filter((x) => x !== "");
  if (ids.length > 0)
    execFileSync("docker", ["rm", "-f", ...ids], { stdio: "ignore" });
}

/** What `label`'s serve said about keys, egress and the named host. */
const serveSaid = (label: string): string =>
  readFileSync(join(work, `serve-${label}.log`), "utf8")
    .split("\n")
    .filter((l) =>
      /key|egress|named\.example|intercept|refus|seal|open/i.test(l),
    )
    .filter((l) => !l.includes('"status":200'))
    .slice(-60)
    .map((l) => l.slice(0, 300))
    .join("\n");

/** What arrived since `from`, by call. */
const gotSince =
  (from: number) =>
  (call: string): string =>
    arrived.slice(from).find((x) => x.call.startsWith(call))?.auth ??
    "nothing arrived";

try {
  // ---- 1. Instance A: a key and a held-back secret, for an agent ----
  const states = ["a", "b"].map((n) => join(work, n));
  for (const s of states) mkdirSync(s, { recursive: true });
  const [stateA = "", stateB = ""] = states;
  const a = await serve(stateA, "a", { served: false });
  const onA = (method: string, path: string, body?: unknown) =>
    rest(a.base, a.admin, method, path, body);
  await onA("POST", "/api/v3/user/repos", { name: "shop", auto_init: true });
  await onA("POST", `/api/v3/repos/${SHOP}/issues`, {
    title: "Use what came across",
  });
  const agent = await onA("POST", "/api/v3/user/agents", {
    name: AGENT,
    grant: {
      permissions: { contents: "write", issues: "write" },
      repositories: [SHOP],
    },
  });
  const login = String(field(agent, "login"));
  await onA(
    "PUT",
    `/api/v3/repos/${SHOP}/collaborators/${encodeURIComponent(login)}`,
    { permission: "push" },
  );
  // A key given, then the agent's access ended and given back: what it was given before stays over.
  const oldPath = `/api/repos/${SHOP}/keys/OLD_KEY`;
  await onA("PUT", oldPath, {
    value: VALUES.OLD_KEY,
    about: "Given before the agent's access ended",
    where: {
      hosts: [NAMED],
      headers: [{ header: "authorization", how: "bearer" }],
      calls: [{ name: "old", method: "GET", path: "/old" }],
    },
  });
  await onA("PUT", `${oldPath}/agents/${encodeURIComponent(login)}`, {});
  await sleep(20);
  const agentPath = `/api/v3/agents/${ROOT}/${AGENT}`;
  await onA("POST", `${agentPath}/revoke`);
  await sleep(20);
  await onA("POST", `${agentPath}/restore`);
  await sleep(20);
  const keyPath = `/api/repos/${SHOP}/keys/WALK_KEY`;
  await onA("PUT", keyPath, {
    value: VALUES.WALK_KEY,
    about: "The carried-key walk's key",
    where: {
      hosts: [NAMED],
      headers: [{ header: "authorization", how: "bearer" }],
      calls: [{ name: "one", method: "GET", path: "/one" }],
    },
  });
  await onA("PUT", `${keyPath}/agents/${encodeURIComponent(login)}`, {});
  await setSecret(
    a.base,
    a.admin,
    `/api/v3/repos/${SHOP}/codespaces/secrets`,
    "WALK_REPO",
    {
      held_back: {
        hosts: [SECOND],
        calls: [{ name: "read", method: "GET", path: "/allowed" }],
      },
    },
  );
  step("on A, the key", await onA("GET", keyPath));
  // Where it was saved first: what the walk itself needs, apart from any carrying.
  await setSecret(
    a.base,
    a.admin,
    "/api/v3/user/codespaces/secrets",
    "ANTHROPIC_API_KEY",
    {
      agents: "selected",
      selected_agent_ids: [field(agent, "id")],
      selected_repository_ids: [
        field(await onA("GET", `/api/v3/repos/${SHOP}`), "id"),
      ],
    },
  );
  const issuesA = await onA("GET", `/api/v3/repos/${SHOP}/issues`);
  const firstA: unknown = Array.isArray(issuesA) ? issuesA[0] : undefined;
  const fromA = arrived.length;
  const outA = await runAgent(a.base, a.admin, login, field(firstA, "number"));
  const gotA = gotSince(fromA);
  check(
    "on A, the saved key's host received its real value",
    gotA("GET /one") === `Bearer ${VALUES.WALK_KEY}`,
  );
  check(
    "on A, a key given before the agent's access ended is over",
    gotA("GET /old") !== `Bearer ${VALUES.OLD_KEY}`,
  );
  check(
    "on A, the held-back secret's host received its real value",
    gotA("GET /allowed") === `Bearer ${VALUES.WALK_REPO}`,
  );
  if (!outA.includes("[200]") || failedYet())
    step("A's serve, on keys and egress", serveSaid("a"));
  await tool(a.base, a.admin, "suspend_agent", {
    agent: login,
    reason: "walked on A",
  });
  removeContainers();

  await makeOrgAgents(a.base, a.admin);
  await checkLimitedToken("A", a.base, a.adminSession);

  // ---- 2. A backed up, and stopped ----
  const dir = join(work, "backup");
  const backup = await backupAll(client(a.base, a.admin), dir);
  check(
    "A backed up with nothing failed",
    backup.failed.length === 0 && backup.accounts !== null,
  );
  if (backup.failed.length > 0) step("what failed", backup.failed);
  const agentName = encodeURIComponent(`${ROOT}/${AGENT}`);
  const endedOnA = field(
    await onA("GET", `/api/admin/accounts/${agentName}`),
    "endedAt",
  );
  await a.stop();

  // ---- 3. B: its own keys, but A's for saved keys, as --saved-keys-from deploys; A's backup restored ----
  const keysA = keysIn(join(stateA, "keys.json"));
  const keysB = withSavedKeysOf(makeKeys(), keysA);
  writeFileSync(join(stateB, "keys.json"), JSON.stringify(keysB), {
    mode: 0o600,
  });
  check(
    "B signs with keys of its own",
    keysB.service.engine !== keysA.service.engine &&
      keysB.principal !== keysA.principal,
  );
  const b = await serve(stateB, "b", { served: false });
  const r = await restoreLocally({
    base: b.base,
    admin: b.admin,
    engineKeys: keysB.service.engine ?? "",
    dir,
    scratch: join(work, "scratch"),
  });
  check(
    "A's backup restored onto B with nothing failed",
    r.exit === 0 && r.failed.length === 0,
  );
  if (r.failed.length > 0) step("what failed", r.failed);
  const onB = (method: string, path: string, body?: unknown) =>
    rest(b.base, b.admin, method, path, body);
  step("on B, the key as restored", await onB("GET", keyPath));
  // Its access ended on A when it was revoked, before WALK_KEY was given: B keeps that end, not the restore's.
  const endedOnB = field(
    await onB("GET", `/api/admin/accounts/${agentName}`),
    "endedAt",
  );
  step("when the agent's access last ended", { onA: endedOnA, onB: endedOnB });
  check(
    "B keeps the end A had, not the restore's",
    typeof endedOnA === "string" && endedOnB === endedOnA,
  );

  await checkLimitedToken("B", b.base, b.adminSession);

  // ---- 4. On B, the agent uses both ----
  const agents = await onB("GET", "/api/v3/user/agents");
  const listed: readonly unknown[] = Array.isArray(agents) ? agents : [];
  const restored = listed.find((x) => field(x, "login") === login);
  if (restored === undefined) throw new Error(`${login} isn't on B`);
  // Claude's key is the person's, entered again after a restore (Codespaces secrets of a person aren't kept).
  await setSecret(
    b.base,
    b.admin,
    "/api/v3/user/codespaces/secrets",
    "ANTHROPIC_API_KEY",
    {
      agents: "selected",
      selected_agent_ids: [field(restored, "id")],
      selected_repository_ids: [
        field(await onB("GET", `/api/v3/repos/${SHOP}`), "id"),
      ],
    },
  );
  // Stopped on A before its backup, it comes back stopped (#197): its owner lifts that first.
  const lifted = await tool(b.base, b.admin, "unsuspend_agent", {
    agent: login,
  });
  check("the agent came back stopped, and its owner lifted it", lifted.ok);
  if (!lifted.ok) step("unsuspend_agent", lifted);
  const issues = await onB("GET", `/api/v3/repos/${SHOP}/issues`);
  const firstB: unknown = Array.isArray(issues) ? issues[0] : undefined;
  const fromB = arrived.length;
  const out = await runAgent(b.base, b.admin, login, field(firstB, "number"));
  const got = gotSince(fromB);
  step(
    "what the services received",
    arrived.map((x) => `${x.host} ${x.call} ${x.auth}`).join("\n"),
  );
  check(
    "the saved key's host received its real value: B opened A's saved key",
    got("GET /one") === `Bearer ${VALUES.WALK_KEY}`,
  );
  check(
    "a key given before the agent's access ended on A is over on B too",
    got("GET /old") !== `Bearer ${VALUES.OLD_KEY}`,
  );
  check(
    "the held-back secret's host received its real value: B opened A's secret",
    got("GET /allowed") === `Bearer ${VALUES.WALK_REPO}`,
  );
  check(
    "a call carrying nothing arrived with nothing",
    got("GET /bare") === "",
  );
  check(
    "no value in anything the agent saw",
    Object.values(VALUES).every((v) => !out.includes(v)),
  );
  if (failedYet()) step("B's serve, on keys and egress", serveSaid("b"));
} catch (e) {
  failed = true;
  console.error(named(String(e instanceof Error ? e.stack : e)));
} finally {
  await cleanup();
  services.close();
  claudeApi.close();
}
console.log(failed ? "\nWALK FAILED" : "\nWALK OK");
// Always 1 where asked: away.ts keeps the log of a command that failed, and only that.
process.exit(failed || process.env.WALK_KEEP_LOG === "1" ? 1 : 0);
