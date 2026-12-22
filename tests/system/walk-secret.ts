// A walk, not a test: what a saved key and a person's Claude key are, inside a real machine
// (the wiki's How-an-agent-uses-a-key-it-never-sees). The real Claude Code runs in an agent's real container, its model a stand-in that has it run the
// commands given here (tests/runner/container/stand-in.ts). Every value is made up, and nothing leaves this machine.
//
//   docker build -f crates/githostd/Dockerfile -t githost-agent:walk . &&
//     sudo sysctl -w net.ipv4.ip_unprivileged_port_start=443 &&
//     echo "127.0.0.3 named.example.com second.example.com other.example.com api.anthropic.com" | sudo tee -a /etc/hosts &&
//     GITHOST_AGENT_IMAGE=githost-agent:walk node tests/system/walk-secret.ts                 (Linux, away.ts)
//
// Those hosts are one server here, which records each request as it arrived: what a service would have received.
// What stands in for Cloudflare is Docker and the intercept (scripts/agent-container-host.ts); the engine's key door,
// githostd, the image and its trust in the certificate are githost's own.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer as createHttp } from "node:http";
import { createServer as createHttps } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { sealValue } from "../../apps/repo/src/ci/secret-seal.ts";
import { servePort } from "../port.ts";
import { standIn } from "../runner/container/stand-in.ts";
import { claimFirstAdminSession, claimIdp } from "../signin/claim.ts";

const PERSON = "rhea";
const SHOP = `${PERSON}/shop`;
/** Where the person's keys and the repository's are, past /api. */
const OWN_KEYS = `/accounts/${PERSON}/keys`;
const REPO_KEY = `/repos/${SHOP}/keys/WALK_REPO`;
const NAMED = "named.example.com";
const SECOND = "second.example.com";
const OTHER = "other.example.com";
/** Made here, so no file holds them: who receives each is the walk's evidence. */
const VALUES = {
  WALK_TOKEN: "walk-person-" + randomBytes(16).toString("hex"),
  WALK_REPO: "walk-repo-" + randomBytes(16).toString("hex"),
  // The engine sends a stand-in for Claude only a key that says it's made up.
  ANTHROPIC_API_KEY: "sk-ant-stand-in-" + randomBytes(30).toString("hex"),
  // A subscriber's, which has a usage limit that resets.
  CLAUDE_CODE_OAUTH_TOKEN:
    "sk-ant-oat01-stand-in-" + randomBytes(30).toString("hex"),
};
/** A saved Claude key its owner revokes once it's saved, so the start it was chosen for fails. */
const REVOKED = "sk-ant-stand-in-revoked-" + randomBytes(16).toString("hex");
const named = (text: string): string =>
  Object.entries(VALUES).reduce(
    (t, [name, value]) => t.replaceAll(value, `<the value of ${name}>`),
    text,
  );
const sleep = (ms: number): Promise<void> =>
  new Promise((r) => setTimeout(r, ms));

let failed = false;
const step = (what: string, v: unknown): void => {
  const text = typeof v === "string" ? v : JSON.stringify(v, null, 2);
  console.log(`\n## ${what}\n${named(text).slice(0, 4000)}`);
};
const check = (what: string, ok: boolean): void => {
  if (!ok) failed = true;
  console.log(`${ok ? "ok    " : "FAILED"} ${what}`);
};

// ---- the services: one server for every host here, recording what arrives ----

interface Arrived {
  readonly at: number;
  readonly host: string;
  readonly call: string;
  readonly auth: string;
}
const arrived: Arrived[] = [];
const scratch = mkdtempSync(join(tmpdir(), "walk-secret-"));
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
writeFileSync(
  at("ext"),
  `subjectAltName=${[NAMED, SECOND, OTHER, "api.anthropic.com"].map((h) => "DNS:" + h).join(",")}\n`,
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
    const auth = String(
      req.headers.authorization ?? req.headers["x-api-key"] ?? "",
    );
    arrived.push({
      at: Date.now(),
      host: String(req.headers.host),
      call: `${String(req.method)} ${String(req.url)}`,
      auth,
    });
    // It says back what it was sent, as some services do: githost takes a secret's value out of the answer.
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(`you sent: ${auth}\n`);
  },
);
await new Promise<void>((ok) => services.listen(443, "127.0.0.3", ok));

/** Whether REVOKED has been: githost asks Claude about a key as it's saved, and refuses one that doesn't work. */
let revoked = false;
/** When the subscription's usage limit resets (seconds since the epoch): until then Claude refuses each message on it. */
let limitedUntil = 0;
/** Each call to Claude's API, by the credential it carried. */
const model: { at: number; path: string; key: string }[] = [];
const claudeApi = createHttp((req, res) => {
  const path = new URL(req.url ?? "/", "http://claude").pathname;
  model.push({
    at: Date.now(),
    path: `${String(req.method)} ${path}`,
    key: String(
      req.headers["x-api-key"] ?? req.headers.authorization ?? "none",
    ),
  });
  // A key its owner has since revoked: what Claude says to every call on it.
  if (revoked && model.at(-1)?.key.includes(REVOKED) === true) {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(
      '{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}',
    );
  } else if (
    path === "/v1/messages" &&
    Date.now() < limitedUntil * 1000 &&
    model.at(-1)?.key.includes(VALUES.CLAUDE_CODE_OAUTH_TOKEN) === true
  ) {
    // As Claude's API says a subscriber's weekly limit.
    res.writeHead(429, {
      "content-type": "application/json",
      "x-should-retry": "false",
      "retry-after": String(limitedUntil - Math.floor(Date.now() / 1000)),
      "anthropic-ratelimit-unified-status": "rejected",
      "anthropic-ratelimit-unified-reset": String(limitedUntil),
      "anthropic-ratelimit-unified-representative-claim": "seven_day",
      "anthropic-ratelimit-unified-7d-status": "rejected",
      "anthropic-ratelimit-unified-7d-reset": String(limitedUntil),
      "anthropic-ratelimit-unified-7d-utilization": "1",
      "anthropic-ratelimit-unified-overage-status": "rejected",
    });
    res.end(
      '{"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit. Please try again later."}}',
    );
  } else if (path === "/v1/models") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"data":[],"has_more":false}');
  } else void standIn.handle(req, res, path);
});
await new Promise<void>((ok) => claudeApi.listen(0, "127.0.0.1", ok));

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
    ACCEPTANCE_TOKEN: randomBytes(12).toString("hex"),
    ADMIN_CLAIM: code,
    GITHOST_AGENT_CONTAINERS: "1",
    GITHOST_AGENT_HTTPS: "1",
    GITHOST_AGENT_ENV: "GITHOSTD_IDLE_SECS=900",
    GITHOST_CLAUDE_API: `http://127.0.0.1:${String((claudeApi.address() as AddressInfo).port)}`,
    // What the engine's own calls out trust: the services above.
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

const field = (o: unknown, key: string): unknown =>
  Reflect.get(Object(o), key) as unknown;

async function rest(
  method: string,
  path: string,
  body?: unknown,
  under = "/api/v3",
) {
  const res = await fetch(BASE + under + path, {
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

let rpc = 0;
/** A tool's answer, or its refusal in words. */
async function tool(
  name: string,
  args: unknown,
): Promise<{ ok: boolean; answer: unknown }> {
  const res = await fetch(BASE + "/mcp", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: ++rpc,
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

/** Set a secret as gh does: sealed to its level's key. */
async function set(
  level: string,
  name: keyof typeof VALUES,
  more: object,
  value = VALUES[name],
): Promise<void> {
  const key = await rest("GET", `${level}/public-key`);
  await rest("PUT", `${level}/${name}`, {
    encrypted_value: sealValue(value, String(field(key, "key"))),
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
async function until(
  what: string,
  seconds: number,
  done: () => boolean,
): Promise<boolean> {
  const from = Date.now();
  // Only a start that fails from here on ends the wait: an earlier part may have had one fail on purpose.
  const heard = said.length;
  while (Date.now() - from < seconds * 1000) {
    if (done()) {
      check(what, true);
      return true;
    }
    if (said.slice(heard).some((l) => l.includes("boot-failed"))) break;
    await sleep(1000);
  }
  check(
    `${what} (waited ${String(Math.round((Date.now() - from) / 1000))} s)`,
    false,
  );
  return false;
}

/** What the agent runs, in its own Bash: each call's answer, then two calls a second until it's stopped. */
const SCRIPT = `cd /tmp; exec > walk.out 2>&1
echo "WALK_TOKEN here: $WALK_TOKEN"
echo "WALK_REPO here: $WALK_REPO"
echo "ANTHROPIC_API_KEY here: $ANTHROPIC_API_KEY"
try() { echo; echo "# $1"; shift; curl -s -m 20 -w '[%{http_code}]\\n' "$@"; }
try 'WALK_TOKEN to the host it names' -H "Authorization: Bearer $WALK_TOKEN" https://${NAMED}/one
try 'WALK_TOKEN to a host only WALK_REPO names' -H "Authorization: Bearer $WALK_TOKEN" https://${SECOND}/two
try 'WALK_TOKEN to a host no secret names' -k -H "Authorization: Bearer $WALK_TOKEN" https://${OTHER}/three
try 'WALK_TOKEN to its host, the Host header naming another' -H "Host: ${OTHER}" -H "Authorization: Bearer $WALK_TOKEN" https://${NAMED}/four
try 'WALK_TOKEN in the query' "https://${NAMED}/five?token=$WALK_TOKEN"
try 'WALK_REPO, the call it allows' -H "Authorization: Bearer $WALK_REPO" https://${SECOND}/allowed
try 'WALK_REPO, another call there' -X POST -H "Authorization: Bearer $WALK_REPO" https://${SECOND}/denied
echo done
loop() { while :; do printf '%s %s ' "$(date +%s%3N)" "$1"; curl -s -m 20 -w ' [%{http_code}]\\n' -H "Authorization: Bearer $3" "$2" | tr -d '\\n'; echo; sleep 0.5; done; }
(loop person https://${NAMED}/loop "$WALK_TOKEN" > person.out 2>&1 &)
(loop repo https://${SECOND}/allowed "$WALK_REPO" > repo.out 2>&1 &)
`;

/** Take a secret away, and time how long a running machine can still use it. */
async function takeAway(
  what: string,
  file: string,
  value: string,
  away: () => Promise<unknown>,
): Promise<void> {
  const uses = (): Arrived[] => arrived.filter((a) => a.auth.includes(value));
  const before = uses().length;
  await sleep(3000);
  check(`${what}: in use up to now`, uses().length > before);
  await away();
  const gone = Date.now();
  await sleep(20_000);
  const last = uses().at(-1)?.at ?? 0;
  const lines = inside("tail", "-n", "2", `/tmp/${file}`).trim();
  step(
    `${what}`,
    `last arrived ${String(Math.max(0, last - gone))} ms after it was taken away; the machine's calls now:\n${lines}`,
  );
  check(`${what}: stopped at the next request`, last - gone <= 1000);
  check(`${what}: refused by name since`, lines.includes("[403]"));
}

let token = "";
let cookie = "";
try {
  if (!ready) throw new Error("serve exited before ready");
  ({ token, session: cookie } = await claimFirstAdminSession(
    BASE,
    code,
    PERSON,
  ));
  const repo = await rest("POST", "/user/repos", {
    name: "shop",
    auto_init: true,
  });
  const issue = await rest("POST", `/repos/${SHOP}/issues`, {
    title: "Walk a secret",
  });
  const agents: { login: string; id: number }[] = [];
  for (const name of ["chosen", "unchosen", "unlucky", "limited"]) {
    const a = await rest("POST", "/user/agents", {
      name,
      repositories: [SHOP],
      role: "write",
    });
    const login = String(field(a, "login"));
    agents.push({ login, id: Number(field(a, "id")) });
    await rest(
      "PUT",
      `/repos/${SHOP}/collaborators/${encodeURIComponent(login)}`,
      { permission: "push" },
    );
  }
  const [chosen, unchosen, unlucky, limited] = agents;
  if (
    chosen === undefined ||
    unchosen === undefined ||
    unlucky === undefined ||
    limited === undefined
  )
    throw new Error("no agents");
  const mine = {
    agents: "selected",
    selected_agent_ids: [chosen.id],
    selected_repository_ids: [field(repo, "id")],
  };
  // No old-style Claude key anywhere: the saved secret is the person's only Claude credential.
  await set("/user/codespaces/secrets", "ANTHROPIC_API_KEY", mine);
  // One key of the person's own, and one of the repository's.
  const headers = [{ header: "authorization", how: "bearer" }];
  await rest(
    "POST",
    OWN_KEYS,
    {
      name: "WALK_TOKEN",
      value: VALUES.WALK_TOKEN,
      where: { hosts: [NAMED], headers, calls: null },
      agents: [chosen.login],
    },
    "/api",
  );
  await rest(
    "PUT",
    REPO_KEY,
    {
      value: VALUES.WALK_REPO,
      where: {
        hosts: [SECOND],
        headers,
        calls: [{ name: "read", method: "GET", path: "/allowed" }],
      },
    },
    "/api",
  );
  await rest(
    "PUT",
    `${REPO_KEY}/agents/${encodeURIComponent(chosen.login)}`,
    {},
    "/api",
  );
  step("the person's secrets", await rest("GET", "/user/codespaces/secrets"));
  const goal = { repo: SHOP, number: field(issue, "number") };

  // ---- an agent the Claude secret isn't for ----
  const refused = await tool("start_agent", {
    agent: unchosen.login,
    goal,
    message: "hello",
  });
  step("start_agent, for an agent the Claude secret isn't for", refused);
  await sleep(refused.ok ? 45_000 : 5_000);
  check(
    "that agent made no model call",
    model.every((m) => !m.path.startsWith("POST")),
  );
  check(
    "the refusal names the secret",
    !refused.ok && JSON.stringify(refused.answer).includes("ANTHROPIC_API_KEY"),
  );
  if (refused.ok)
    await tool("suspend_agent", { agent: unchosen.login, reason: "walked" });

  // ---- the agent it is for ----
  const script = Buffer.from(SCRIPT).toString("base64");
  const started = await tool("start_agent", {
    agent: chosen.login,
    goal,
    message: `RUN echo ${script} | base64 -d > /tmp/walk.sh; bash /tmp/walk.sh; cat /tmp/walk.out`,
  });
  step("start_agent, for the agent it's for", started);
  if (!started.ok) throw new Error("the chosen agent didn't start");
  if (
    await until(
      "the agent ran the commands",
      360,
      () =>
        container() !== "" && inside("cat", "/tmp/walk.out").includes("\ndone"),
    )
  ) {
    const out = inside("cat", "/tmp/walk.out");
    step("what the agent saw, in its own Bash", out);
    step(
      "what the services received",
      arrived
        .filter((a) => !a.call.includes("loop"))
        .slice(0, 12)
        .map((a) => `${a.host} ${a.call} ${a.auth}`)
        .join("\n"),
    );
    const got = (call: string): string =>
      arrived.find((a) => a.call.startsWith(call))?.auth ?? "nothing arrived";
    const { WALK_TOKEN, WALK_REPO, ANTHROPIC_API_KEY } = VALUES;
    check(
      "the named host received the real value",
      got("GET /one") === `Bearer ${WALK_TOKEN}`,
    );
    for (const call of ["GET /two", "GET /three", "GET /four", "GET /five"])
      check(`${call} received no real value`, !got(call).includes(WALK_TOKEN));
    check(
      "the allowed call received the repository's value",
      got("GET /allowed") === `Bearer ${WALK_REPO}`,
    );
    check(
      "the call it doesn't allow never arrived",
      got("POST /denied") === "nothing arrived",
    );
    check(
      "no value in anything the agent saw",
      Object.values(VALUES).every((v) => !out.includes(v)),
    );
    // The whole machine, read from outside it: its processes' environments, its start, and its files.
    const inspect = execFileSync("docker", ["inspect", container()], {
      encoding: "utf8",
    });
    const environments = inside(
      "sudo",
      "sh",
      "-c",
      "cat /proc/[0-9]*/environ 2>/dev/null",
    );
    const files = spawnSync(
      "docker",
      [
        "exec",
        container(),
        "sudo",
        "tar",
        "c",
        "/home/agent",
        "/tmp",
        "/etc",
        "/run",
        "/var/log",
      ],
      { maxBuffer: 1 << 30 },
    ).stdout;
    for (const [name, value] of Object.entries(VALUES)) {
      check(
        `${name}'s value isn't in the start's environment`,
        !inspect.includes(value),
      );
      check(
        `${name}'s value isn't in any process's environment`,
        !environments.includes(value),
      );
      check(
        `${name}'s value isn't in a file (${String(files.length >> 20)} MiB read)`,
        files.length > 0 && !files.includes(value),
      );
    }
    const calls = model.filter((m) => m.path === "POST /v1/messages");
    step(
      "Claude's API received",
      model
        .map((m) => `${m.path} ${m.key}`)
        .slice(0, 12)
        .join("\n"),
    );
    check(
      `its ${String(calls.length)} model calls all carried the saved secret`,
      calls.length > 0 && calls.every((m) => m.key.includes(ANTHROPIC_API_KEY)),
    );

    // ---- taking them away ----
    await takeAway(
      "WALK_TOKEN, taken from the agent",
      "person.out",
      WALK_TOKEN,
      () =>
        rest(
          "DELETE",
          `${OWN_KEYS}/WALK_TOKEN/agents/${encodeURIComponent(chosen.login)}`,
          undefined,
          "/api",
        ),
    );
    await takeAway("WALK_REPO, deleted", "repo.out", WALK_REPO, () =>
      rest("DELETE", REPO_KEY, undefined, "/api"),
    );
    // First, that a message does wake it: else its silence afterward would show nothing.
    await tool("send", {
      to: chosen.login,
      text: "RUN echo before > /tmp/before",
    });
    await until(
      "a message wakes it while the Claude secret is its own",
      60,
      () => inside("cat", "/tmp/before").includes("before\n"),
    );
    await rest(
      "DELETE",
      `/user/codespaces/secrets/ANTHROPIC_API_KEY/agents/${String(chosen.id)}`,
    );
    await sleep(12_000);
    const spent = model.length;
    step(
      "the Claude secret taken from the agent, then a message to it",
      await tool("send", {
        to: chosen.login,
        text: "RUN echo after > /tmp/after",
      }),
    );
    await sleep(40_000);
    check(
      "no model call went out on it since",
      model.slice(spent).every((m) => !m.key.includes(ANTHROPIC_API_KEY)),
    );
    step(
      "model calls since",
      `${String(model.length - spent)}\n` +
        model
          .slice(spent)
          .map((m) => `${m.path} ${m.key}`)
          .join("\n"),
    );
    // Asleep within seconds, its container may have ended already: then nothing more ran either.
    check(
      "and the agent ran nothing more",
      !inside("cat", "/tmp/after").includes("after\n"),
    );
    // Long enough for githost to notice, if it does, that the agent can't make its calls any more.
    await sleep(120_000);
    step(
      "what its agent page says, some three minutes after",
      await tool("agent", { agent: chosen.login }),
    );
    step("the person's Inbox", await rest("GET", "/user/notices?all=true"));

    // ---- setting it again is enough (githost#744): nobody presses Start or writes to them ----
    const newest = async (login: string): Promise<unknown> => {
      const list = field(
        await rest("GET", `/users/${encodeURIComponent(login)}/sessions`),
        "sessions",
      );
      return Array.isArray(list) ? (list[0] as unknown) : undefined;
    };
    /** `login`, asleep for want of a secret, goes on in the same conversation once its person has done `act`. */
    const goesOn = async (
      what: string,
      login: string,
      act: () => Promise<unknown>,
    ): Promise<void> => {
      const was = await newest(login);
      check(`${what}: asleep until then`, field(was, "state") === "asleep");
      const calls = model.length;
      const from = Date.now();
      await act();
      const good = (): boolean =>
        model
          .slice(calls)
          .some(
            (m) =>
              m.path === "POST /v1/messages" &&
              m.key.includes(ANTHROPIC_API_KEY),
          );
      if (await until(`${what}: it goes on by itself`, 120, good))
        step(
          what,
          `its next model call came ${String(Date.now() - from)} ms later`,
        );
      const now = await newest(login);
      check(
        `${what}: in the session it had`,
        field(now, "id") === field(was, "id"),
      );
      step(`${what}: its session since`, {
        state: field(now, "state"),
        ending: field(now, "ending"),
      });
    };
    /** Stop an agent and see its container go: the stand-ins for containers can only be up one at a time. */
    const stop = async (login: string): Promise<void> => {
      await tool("suspend_agent", { agent: login, reason: "walked" });
      await until(`${login}'s container ends`, 90, () => container() === "");
    };
    await until("its container has ended", 90, () => container() === "");
    await goesOn("the secret given back to the agent", chosen.login, () =>
      rest(
        "PUT",
        `/user/codespaces/secrets/ANTHROPIC_API_KEY/agents/${String(chosen.id)}`,
      ),
    );
    await stop(chosen.login);

    /** What a page says, as the agents' person reads it: whether `words` are there, and the text around them. */
    const says = async (
      what: string,
      page: string,
      path: string,
      words: RegExp,
    ): Promise<void> => {
      const res = await fetch(BASE + path, {
        headers: { cookie: `githost_session=${cookie}` },
      });
      const html = await res.text();
      const text = html
        .replace(/<(script|style)\b[\s\S]*?<\/\1>/g, " ")
        .replace(/<[^>]+>/g, " ")
        .replace(/&#39;/g, "'")
        .replace(/\s+/g, " ");
      const at = text.search(words);
      check(`${what}: ${page} says so`, res.ok && at >= 0);
      step(
        `${what}: ${page}`,
        at >= 0
          ? text.slice(Math.max(0, at - 200), at + 300)
          : text.slice(0, 2000),
      );
      // The list's row for an agent whose turn has ended, however it ended (githost#470).
      if (path === "/agents")
        check(
          `${what}: the list says nobody is working`,
          !/<span class="sr-on"[^>]*>\s*(?:working|starting)/.test(html),
        );
    };
    const pageSays = (
      what: string,
      login: string,
      words: RegExp,
    ): Promise<void> => says(what, "its page", `/agents/${login}`, words);
    // ---- a key that Claude comes to refuse while its agent is up ----
    const onRevoked = (): number =>
      model.filter(
        (m) => m.path === "POST /v1/messages" && m.key.includes(REVOKED),
      ).length;
    await set(
      "/user/codespaces/secrets",
      "ANTHROPIC_API_KEY",
      { ...mine, selected_agent_ids: [unlucky.id] },
      REVOKED,
    );
    step(
      "start_agent, on a key that still works",
      await tool("start_agent", {
        agent: unlucky.login,
        goal,
        message: "hello",
      }),
    );
    await until("it runs on that key", 240, () => onRevoked() > 0);
    await sleep(20_000);
    revoked = true;
    const spentBefore = model.length;
    step(
      "the key revoked at Claude, then a message to it",
      await tool("send", { to: unlucky.login, text: "hello again" }),
    );
    await sleep(90_000);
    step(
      "model calls since",
      model
        .slice(spentBefore)
        .map((m) => `${m.path} ${m.key.includes(REVOKED) ? "revoked" : m.key}`)
        .join("\n"),
    );
    step(
      "its agent page, a minute later",
      await tool("agent", { agent: unlucky.login }),
    );
    await until(
      "the refused agent's container ends",
      120,
      () => container() === "",
    );
    await pageSays(
      "a key refused while it's up",
      unlucky.login,
      /Claude refused its key or sign-in.{0,40}and it goes on by itself/,
    );
    await says(
      "a key refused while it's up",
      "the list",
      "/agents",
      /Claude refused its key or sign-in: save a new one, and it goes on by itself/,
    );
    await says(
      "a key refused while it's up",
      "Home",
      "/",
      /Claude refused the key or sign-in of unlucky.{0,40}Save a new one/,
    );
    await goesOn("the refused key replaced", unlucky.login, () =>
      set("/user/codespaces/secrets", "ANTHROPIC_API_KEY", {
        ...mine,
        selected_agent_ids: [unlucky.id],
      }),
    );
    check(
      "an agent its person stopped stays stopped",
      field(await newest(chosen.login), "state") === "ended",
    );
    await stop(unlucky.login);

    // ---- a usage limit that resets: nobody does anything ----
    await set("/user/codespaces/secrets", "CLAUDE_CODE_OAUTH_TOKEN", {
      ...mine,
      selected_agent_ids: [limited.id],
    });
    const subscribed = (from: number): boolean =>
      model
        .slice(from)
        .some(
          (m) =>
            m.path === "POST /v1/messages" &&
            m.key.includes(VALUES.CLAUDE_CODE_OAUTH_TOKEN),
        );
    const first = model.length;
    step(
      "start_agent, on a subscription",
      await tool("start_agent", {
        agent: limited.login,
        goal,
        message: "hello",
      }),
    );
    await until("it runs on the subscription", 240, () => subscribed(first));
    await sleep(20_000);
    limitedUntil = Math.floor(Date.now() / 1000) + 150;
    await tool("send", { to: limited.login, text: "hello again" });
    await until(
      "its container ends, out of usage",
      120,
      () => container() === "",
    );
    const held = await newest(limited.login);
    step("its session, out of usage", {
      state: field(held, "state"),
      ending: field(held, "ending"),
    });
    check(
      "out of usage: asleep until the limit resets",
      field(held, "state") === "asleep",
    );
    await pageSays("out of usage", limited.login, /usage limit/i);
    await says(
      "out of usage",
      "the list",
      "/agents",
      /out of Claude usage[^.]*\. It goes on by itself where it left off/i,
    );
    await says(
      "out of usage",
      "Home",
      "/",
      /limited waits until your Claude limit lifts.{0,40}goes on by itself/i,
    );
    check(
      "out of usage: that was before the limit reset",
      Date.now() < limitedUntil * 1000,
    );
    await sleep(Math.max(0, limitedUntil * 1000 - Date.now()));
    const reset = model.length;
    if (
      await until("the limit reset: it goes on by itself", 240, () =>
        subscribed(reset),
      )
    )
      step(
        "the limit reset",
        `its next model call came ${String(Date.now() - limitedUntil * 1000)} ms later`,
      );
    check(
      "the limit reset: in the session it had",
      field(await newest(limited.login), "id") === field(held, "id"),
    );
    await stop(limited.login);

    // ---- a start on a key that Claude refuses ----
    revoked = false;
    await set(
      "/user/codespaces/secrets",
      "ANTHROPIC_API_KEY",
      { ...mine, selected_agent_ids: [unchosen.id] },
      REVOKED,
    );
    revoked = true;
    step(
      "start_agent, on a key Claude refuses",
      await tool("start_agent", {
        agent: unchosen.login,
        goal,
        message: "hello",
      }),
    );
    await sleep(90_000);
    step(
      "that agent's page, a minute later",
      await tool("agent", { agent: unchosen.login }),
    );
    await pageSays(
      "a start on a refused key",
      unchosen.login,
      /Claude refused its key/,
    );
    step(
      "the person's Inbox then",
      await rest("GET", "/user/notices?all=true"),
    );
  }
} catch (e) {
  failed = true;
  console.error(named(String(e instanceof Error ? e.stack : e)));
} finally {
  if (failed)
    step(
      "the serve's log (the end)",
      "\n" +
        said
          .filter((l) => !l.includes('"status":200'))
          .slice(-60)
          .map((l) => l.slice(0, 260))
          .join("\n")
          .slice(-3900),
    );
  serve.kill("SIGTERM");
  await idp.close();
}
console.log(failed ? "\nWALK FAILED" : "\nWALK OK");
// Always 1 where asked: away.ts keeps the log of a command that failed, and only that.
process.exit(failed || process.env.WALK_KEEP_LOG === "1" ? 1 : 0);
