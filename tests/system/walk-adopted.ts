// A walk, not a test: saved keys in the machine of an agent another person takes over (githost/githost#757). An
// organization's agent has two keys, its first person's own and the organization's. Its first person uses both from a
// terminal in its machine. Then another owner adopts it while the machine is up, and runs the same commands in a
// terminal of theirs: the organization's key goes on working, the first person's is refused, and neither terminal, nor
// anything else in the machine, ever has a key's value. Last, the new person is removed from the organization with a
// terminal open, which closes.
//
//   docker build --target agent -f crates/githostd/Dockerfile -t githost-agent:walk . &&
//     sudo sysctl -w net.ipv4.ip_unprivileged_port_start=443 &&
//     echo "127.0.0.3 named.example.com" | sudo tee -a /etc/hosts &&
//     GITHOST_AGENT_IMAGE=githost-agent:walk node tests/system/walk-adopted.ts                (Linux, away.ts)
//
// Every value is made up, and nothing leaves this machine. What stands in for Cloudflare is Docker and the intercept
// (scripts/agent-container-host.ts), as in walk-secret.ts.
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
import {
  claimFirstAdminSession,
  claimIdp,
  signInByLink,
} from "../signin/claim.ts";

const ADMIN = "ada";
const FIRST = "rhea";
const NEXT = "theo";
const ORG = "crew";
const SHOP = `${ORG}/shop`;
const NAMED = "named.example.com";
/** Made here, so no file holds them: who receives each is the walk's evidence. */
const VALUES = {
  FIRST_TOKEN: "walk-first-" + randomBytes(16).toString("hex"),
  ORG_TOKEN: "walk-org-" + randomBytes(16).toString("hex"),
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

// ---- the service, recording what arrives ----

const arrived: { readonly call: string; readonly auth: string }[] = [];
const scratch = mkdtempSync(join(tmpdir(), "walk-adopted-"));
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
const service = createHttps(
  {
    key: readFileSync(at("service.key")),
    cert: readFileSync(at("service.crt")),
  },
  (req, res) => {
    const auth = String(req.headers.authorization ?? "");
    arrived.push({ call: String(req.url), auth });
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("served\n");
  },
);
await new Promise<void>((ok) => service.listen(443, "127.0.0.3", ok));

const claudeApi = createHttp((req, res) => {
  const path = new URL(req.url ?? "/", "http://claude").pathname;
  if (path === "/v1/models") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"data":[],"has_more":false}');
  } else void standIn.handle(req, res, path);
});
await new Promise<void>((ok) => claudeApi.listen(0, "127.0.0.1", ok));

// ---- githost ----

const BASE = `http://127.0.0.1:${String(await servePort(""))}`;
const idp = await claimIdp(BASE, [ADMIN, FIRST, NEXT]);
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

interface Who {
  readonly login: string;
  readonly token: string;
  readonly session: string;
}

async function rest(
  as: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<unknown> {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      Authorization: "Bearer " + as,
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

const container = (): string =>
  execFileSync("docker", ["ps", "-q", "--filter", "name=githost-ac-"], {
    encoding: "utf8",
  })
    .trim()
    .split("\n")[0] ?? "";
const inside = (...args: string[]): Buffer =>
  spawnSync("docker", ["exec", container(), ...args], { maxBuffer: 1 << 30 })
    .stdout;

/** One person's terminal on the agent's machine, as its page opens it: what it showed, and how it closed. */
class Terminal {
  seen = "";
  closed: number | undefined;
  readonly #ws: WebSocket;

  constructor(who: Who, agent: string) {
    const query = new URLSearchParams({ agent, cols: "200", rows: "50" });
    const made: unknown = Reflect.construct(WebSocket, [
      `${BASE.replace("http", "ws")}/-/machine/shell?${query.toString()}`,
      // Node's WebSocket takes headers, which the standard's type doesn't say.
      {
        headers: { Origin: BASE, Cookie: `githost_session=${who.session}` },
      },
    ]);
    if (!(made instanceof WebSocket)) throw new Error("no socket");
    this.#ws = made;
    this.#ws.binaryType = "arraybuffer";
    let bytes = 0;
    this.#ws.addEventListener("message", (e) => {
      if (!(e.data instanceof ArrayBuffer)) return;
      bytes += e.data.byteLength;
      this.seen += new TextDecoder().decode(e.data);
      this.#ws.send(JSON.stringify({ ack: bytes }));
    });
    this.#ws.addEventListener("close", (e) => {
      this.closed = e.code;
    });
    this.#ws.addEventListener("error", () => {
      this.closed ??= -1;
    });
  }
  async shows(words: RegExp, seconds: number): Promise<boolean> {
    const until = Date.now() + seconds * 1000;
    while (!words.test(this.seen)) {
      if (this.closed !== undefined || Date.now() > until) return false;
      await sleep(100);
    }
    return true;
  }
  type(text: string): void {
    if (this.#ws.readyState === WebSocket.OPEN)
      this.#ws.send(new TextEncoder().encode(text));
  }
  leave(): void {
    this.#ws.close();
  }
}

/** Use both keys as `who`, from a terminal of theirs; what each call was answered. */
async function useBoth(
  who: Who,
  agent: string,
  when: string,
): Promise<{ first: string; org: string }> {
  const terminal = new Terminal(who, agent);
  check(
    `${when}: ${who.login}'s terminal opens`,
    await terminal.shows(/./, 60),
  );
  const calls = (["FIRST", "ORG"] as const)
    .map(
      (k) =>
        `echo "${k} is [$${k}_TOKEN]"; curl -s -m 20 -w '${k} answered [%{http_code}]\\n' -H "Authorization: Bearer $${k}_TOKEN" https://${NAMED}/${when}-${k}`,
    )
    .join("; ");
  // What's typed is echoed, so the words waited for are put together only as they're printed.
  terminal.type(`${calls}; echo all-$((1+1))-done\r`);
  check(
    `${when}: ${who.login}'s commands ran`,
    await terminal.shows(/all-2-done/, 60),
  );
  terminal.leave();
  step(`${when}: what ${who.login}'s terminal showed`, terminal.seen);
  check(
    `${when}: no value in ${who.login}'s terminal`,
    Object.values(VALUES).every((v) => !terminal.seen.includes(v)),
  );
  const answered = (k: string): string =>
    new RegExp(`${k} answered \\[(\\d+)\\]`).exec(terminal.seen)?.[1] ??
    "nothing";
  return { first: answered("FIRST"), org: answered("ORG") };
}

/** Every process's environment and every file in the machine, looked through for the values. */
function lookThrough(when: string): void {
  const environments = inside(
    ...["sudo", "sh", "-c", "cat /proc/[0-9]*/environ 2>/dev/null"],
  );
  const files = inside(
    ...["sudo", "tar", "c", "/home/agent", "/tmp", "/etc", "/run", "/var/log"], // paths-ok: the image's own user
  );
  for (const [name, value] of Object.entries(VALUES))
    check(
      `${when}: ${name}'s value is nowhere in the machine (${String(files.length >> 20)} MiB of files read)`,
      files.length > 0 &&
        environments.length > 0 &&
        !files.includes(value) &&
        !environments.includes(value),
    );
}

const received = (when: string, k: "FIRST" | "ORG"): string =>
  arrived.find((a) => a.call === `/${when}-${k}`)?.auth ?? "nothing arrived";

try {
  if (!ready) throw new Error("serve exited before ready");
  const admin = await claimFirstAdminSession(BASE, code, ADMIN);
  const person = async (login: string): Promise<Who> => {
    await rest(admin.token, "POST", "/api/v3/admin/users", { login });
    const link = await rest(admin.session, "POST", "/api/admin/signin/links", {
      login,
    });
    return {
      login,
      ...(await signInByLink(BASE, String(field(link, "url")), login, login)),
    };
  };
  const first = await person(FIRST);
  const next = await person(NEXT);
  await rest(admin.token, "POST", "/api/v3/admin/organizations", {
    login: ORG,
  });
  for (const who of [first, next]) {
    await rest(
      admin.token,
      "PUT",
      `/api/v3/orgs/${ORG}/memberships/${who.login}`,
      { role: "admin" },
    );
    await rest(who.token, "PATCH", `/api/v3/user/memberships/orgs/${ORG}`, {
      state: "active",
    });
  }
  await rest(first.token, "POST", `/api/v3/orgs/${ORG}/repos`, {
    name: "shop",
    auto_init: true,
  });
  const secrets = `/api/v3/orgs/${ORG}/codespaces/secrets`;
  const key = await rest(first.token, "GET", `${secrets}/public-key`);
  await rest(first.token, "PUT", `${secrets}/ANTHROPIC_API_KEY`, {
    encrypted_value: sealValue(
      VALUES.ANTHROPIC_API_KEY,
      String(field(key, "key")),
    ),
    key_id: field(key, "key_id"),
    visibility: "all",
  });
  const agent = `${ORG}/deckhand`;
  const path = encodeURIComponent(agent);
  await rest(first.token, "POST", `/api/v3/orgs/${ORG}/agents`, {
    name: "deckhand",
  });
  await rest(
    first.token,
    "PUT",
    `/api/v3/repos/${SHOP}/collaborators/${path}`,
    { permission: "push" },
  );
  for (const [login, name] of [
    [FIRST, "FIRST_TOKEN"],
    [ORG, "ORG_TOKEN"],
  ] as const)
    await rest(first.token, "POST", `/api/accounts/${login}/keys`, {
      name,
      value: VALUES[name],
      where: {
        hosts: [NAMED],
        headers: [{ header: "authorization", how: "bearer" }],
        calls: null,
      },
      agents: [agent],
    });
  step(
    "the agent starts, as its first person starts it",
    await rest(first.token, "POST", `/api/v3/users/${path}/sessions`, {
      runner: "githost",
      message: "hello",
    }),
  );
  const opens = async (who: Who): Promise<number> => {
    const res = await fetch(
      `${BASE}/-/machine/ls?${new URLSearchParams({ agent }).toString()}`,
      { headers: { Cookie: `githost_session=${who.session}`, Origin: BASE } },
    );
    await res.body?.cancel();
    return res.status;
  };
  const until = Date.now() + 6 * 60_000;
  while (Date.now() < until && (await opens(first)) !== 200) await sleep(2000);
  check("its machine is up", (await opens(first)) === 200);
  const machine = container();

  // ---- before ----
  const mine = await useBoth(first, agent, "before");
  check("before: both keys work", mine.first === "200" && mine.org === "200");
  for (const k of ["FIRST", "ORG"] as const)
    check(
      `before: the service received the ${k} key's value`,
      received("before", k) === `Bearer ${VALUES[`${k}_TOKEN`]}`,
    );
  step("before: another owner's request for the machine", await opens(next));
  lookThrough("before");

  // ---- another owner takes it over, its machine up ----
  const kept = new Terminal(first, agent);
  await kept.shows(/./, 30);
  step(
    "the adoption",
    await rest(next.token, "POST", `/api/v3/users/${path}/adopt`),
  );
  check("it's in the same machine", container() === machine);
  const theirs = await useBoth(next, agent, "after");
  step("after: answered", theirs);
  check("after: the organization's key works", theirs.org === "200");
  check("after: the first person's key is refused", theirs.first === "403");
  check(
    "after: the service received the organization's value",
    received("after", "ORG") === `Bearer ${VALUES.ORG_TOKEN}`,
  );
  check(
    "after: nothing arrived on the first person's",
    received("after", "FIRST") === "nothing arrived",
  );
  lookThrough("after");
  kept.type("echo still-$((1+1))-here\r");
  step("after: the first person's terminal, open since before", {
    answers: await kept.shows(/still-2-here/, 10),
    closed: kept.closed ?? null,
  });
  // The agent's own Account knows who's above it, so its relay closes this at once (auth's shell-relay.ts).
  const adopted = Date.now();
  while (kept.closed === undefined && Date.now() - adopted < 2 * 60_000)
    await sleep(1000);
  check(
    `after: that terminal closed as no longer theirs (${String(kept.closed ?? "still open")}, ${String(Math.round((Date.now() - adopted) / 1000))} s later)`,
    kept.closed === 4403,
  );
  step("after: the first person's request for the machine", await opens(first));

  step(
    "after: the first person's key, as its page has it",
    await rest(first.token, "GET", `/api/accounts/${FIRST}/keys/FIRST_TOKEN`),
  );

  // ---- its new person is removed from the organization, a terminal of theirs open ----
  const open = new Terminal(next, agent);
  check("removed: their terminal opens", await open.shows(/./, 30));
  open.type("while sleep 1; do date +%T; done\r");
  await open.shows(/\d\d:\d\d:\d\d/, 20);
  await rest(first.token, "DELETE", `/api/v3/orgs/${ORG}/members/${NEXT}`);
  const removed = Date.now();
  let last = removed;
  let length = open.seen.length;
  // The relay asks each minute whether they're still in the organization. It may close sooner, since the
  // organization also stops an agent whose person has left.
  while (open.closed === undefined && Date.now() - removed < 3 * 60_000) {
    await sleep(200);
    if (open.seen.length > length) last = Date.now();
    length = open.seen.length;
  }
  check(
    `removed: that terminal closed within 75 s (${String(open.closed ?? "still open")}, ${String(Math.round((Date.now() - removed) / 1000))} s later; its last line ${String(Math.round((last - removed) / 1000))} s after)`,
    open.closed !== undefined && Date.now() - removed < 75_000,
  );
  const refused = await opens(next);
  check(
    `removed: the machine doesn't open for them again (${String(refused)})`,
    refused === 403 || refused === 404,
  );
} catch (e) {
  failed = true;
  console.error(named(String(e instanceof Error ? e.stack : e)));
} finally {
  if (failed)
    step(
      "the serve's log (the end)",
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
