// Local development's agent containers: what Cloudflare's Containers platform does for ContainerDomain
// in production, done with Docker on this machine (apps/engine/src/agent-container-stand-in.ts).
// serve:system starts it with GITHOST_AGENT_CONTAINERS=1. Nothing deployed uses it.
//
//   node scripts/agent-container-host.ts --listen 127.0.0.1:<port> --door http://127.0.0.1:<door port>
//
// Environment: AGENT_CONTAINER_SECRET (what every call carries, x-githost-stand-in), and optionally
// GITHOST_AGENT_IMAGE (default githost-agent:main, one of the images already built from
// crates/githostd/Dockerfile), GITHOST_AGENT_GITHOSTD (a Linux githostd to mount over the image's, so a
// walk runs the checkout's: scripts/agent-githostd.ts builds one), GITHOST_AGENT_PLUGIN (default the
// checkout's plugins/githost), and GITHOST_AGENT_CLAUDE (an executable mounted as `claude`: a fake harness
// for walks that need no model), GITHOST_AGENT_ENV (`NAME=value` pairs, space-separated, added to every
// start's environment: GITHOSTD_IDLE_SECS=10 for a walk of sleep), and GITHOST_AGENT_KEEP=1 (an exited
// container is left for `docker logs`; removed when the host stops).
//
// GITHOST_AGENT_HTTPS=1 (Linux, where this may listen on port 443) answers the container's HTTPS to the hosts a start
// intercepts (saved keys' and held-back secrets'), as the platform does: the container's own hosts file sends them
// to a loopback address here, with a certificate made here that the image's trust-intercept.sh trusts.
//
// On Linux the container shares the machine's network (one at a time, since each door is port 7703).
// On a Mac (Docker Desktop) it can't, so GITHOST_URL is rewritten to host.docker.internal, and a forwarder in the
// container carries the instance's loopback port, where githost says it serves MCP, to this host. The machine
// door listens on all the container's addresses, as Cloudflare's getTcpPort needs, and Docker publishes it on this
// Mac's loopback alone.
//
// To kill one mid-turn, as a machine dies: `docker kill githost-ac-<ContainerDomain's name>`.
//
// For ContainerDomain's stand-in, under /c/<name>:
//   GET            whether it runs: {running}
//   POST /start    {env, instance, internet, disk, entrypoint}: `docker run` with that environment, its calls to
//                  githost's own hosts sent back here (below); `disk`, a saved one's id, instead of the image; and
//                  `entrypoint`, the whole command, instead of the image's own
//   POST /disk     saves its disk as it is (`docker commit`): {id, size}. Its environment isn't part of it.
//   POST /wait     answers {exitCode} when it exits, then removes it
//   POST /destroy  `docker rm -f`;  POST /signal?n=  `docker kill -s`
//   ANY  /port/<port>/<path>  its port, WebSockets included (the machine door, the tunnel)
// For the container itself, under /e/<name>/<host>/<path>: a call it made to one of githost's hosts
// (GITHOST_GATEWAY, GITHOST_LOGIN_DOOR), carried to the engine's AgentContainerDoor with the secret, as the
// platform's intercept carries it to ContainerEgress.
//
// Every container it starts is named githost-ac-* and labeled with this checkout. When it stops it removes
// its checkout's containers and their volumes, since the disk is shared, and leaves other checkouts' alone.
import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { createServer as createTlsServer, type Server } from "node:https";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createSecureContext,
  type SecureContext,
  type TLSSocket,
} from "node:tls";
import { parseArgs } from "node:util";
import { promisify } from "node:util";
import { TRUST_ENV } from "../apps/engine/src/agent-keys.ts";

const run = promisify(execFile);
const SECRET_HEADER = "x-githost-stand-in";
const PREFIX = "githost-ac-";
/** The saved disks' images: `githost-ac-disk:<id>`. */
const DISKS = PREFIX + "disk";
/** Marks this checkout's containers: several checkouts can be walking on one machine. */
const LABEL = `githost.agent-containers=${join(import.meta.dirname, "..")}`;

const { values } = parseArgs({
  options: { listen: { type: "string" }, door: { type: "string" } },
});
const [listenHost = "127.0.0.1", listenPort = "0"] = (
  values.listen ?? ""
).split(":");
const door = (values.door ?? "").replace(/\/+$/, "");
const secret = process.env.AGENT_CONTAINER_SECRET ?? "";
if (door === "" || secret === "")
  throw new Error(
    "agent-container-host: --door and AGENT_CONTAINER_SECRET are needed",
  );
const image = process.env.GITHOST_AGENT_IMAGE ?? "githost-agent:main";
const githostd = process.env.GITHOST_AGENT_GITHOSTD ?? "";
const plugin =
  process.env.GITHOST_AGENT_PLUGIN ??
  join(import.meta.dirname, "..", "plugins", "githost");
const claude = process.env.GITHOST_AGENT_CLAUDE ?? "";
const scratch = mkdtempSync(join(tmpdir(), "agent-containers-"));

/** Docker's name for ContainerDomain's: its characters, and short enough. */
const dockerName = (name: string): string =>
  PREFIX + name.replace(/[^a-zA-Z0-9_.-]/g, "-").slice(0, 60);

const log = (line: string): void => {
  console.error(`[agent-containers] ${line}`);
};

async function docker(...args: string[]): Promise<string> {
  const { stdout } = await run("docker", args, { maxBuffer: 1 << 20 });
  return stdout.trim();
}

async function runs(name: string): Promise<boolean> {
  try {
    return (
      (await docker(
        "inspect",
        "-f",
        "{{.State.Running}}",
        dockerName(name),
      )) === "true"
    );
  } catch {
    return false;
  }
}

/** The machine door's port in the container (apps/engine/src/machine-door.ts DOOR_PORT). */
const DOOR_PORT = 7703;

/** The loopback port Docker published the container's `port` on. */
async function published(name: string, port: number): Promise<number> {
  if (HOST_NETWORK) return port;
  const out = await docker("port", dockerName(name), `${String(port)}/tcp`);
  const m = /:(\d+)\s*$/m.exec(out.split("\n")[0] ?? "");
  if (m === null) throw new Error(`port ${String(port)} isn't published`);
  return Number(m[1]);
}

/**
 * Linux (GitHub's machines, through away.ts): the container shares the machine's network, so loopback is
 * the same loopback and nothing needs rewriting. Docker Desktop (a Mac) can't share it, so the container
 * reaches the machine by Docker's name for it and its door is published on loopback.
 */
const HOST_NETWORK = process.platform === "linux";
/** Where the container reaches this host. */
const HOST_IN_CONTAINER = HOST_NETWORK ? "127.0.0.1" : "host.docker.internal";
let selfPort = 0;

/**
 * The start's environment as the container must have it here: githost's own hosts (http://<host>,
 * which the platform intercepts) sent back here, and the instance's loopback origin as the container
 * reaches it.
 */
function envFor(
  name: string,
  env: Readonly<Record<string, string>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    let value = v;
    if (k === "GITHOST_GATEWAY" || k === "GITHOST_LOGIN_DOOR") {
      const host = new URL(v).host;
      value = `http://${HOST_IN_CONTAINER}:${String(selfPort)}/e/${encodeURIComponent(name)}/${host}`;
    } else if (k === "GITHOST_URL" && !HOST_NETWORK)
      value = v.replace(
        /\/\/(127\.0\.0\.1|localhost)(?=[:/]|$)/,
        "//" + HOST_IN_CONTAINER,
      );
    out[k] = value;
  }
  for (const pair of (process.env.GITHOST_AGENT_ENV ?? "").split(/\s+/)) {
    const eq = pair.indexOf("=");
    if (eq > 0) out[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return out;
}

// ---- the container's HTTPS to the hosts a start intercepts (GITHOST_AGENT_HTTPS=1) ----

const HTTPS_HERE = HOST_NETWORK && process.env.GITHOST_AGENT_HTTPS === "1";
/** Where the platform puts its certificate in a container (agent-keys.ts INTERCEPT_CA). */
const INTERCEPT_CA = "/etc/cloudflare/certs/cloudflare-containers-ca.crt";
const caFile = join(scratch, "ca.crt");
/** Each container's intercepts: a host given one while it runs joins them (interceptAlso). */
const intercepted = new Map<
  string,
  { readonly server: Server; readonly add: (hosts: readonly string[]) => void }
>();
let nextAddress = 1;

const openssl = (...args: string[]): void => {
  execFileSync("openssl", args, { cwd: scratch, stdio: "pipe" });
};
const NEW_KEY = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1"];

if (HTTPS_HERE)
  openssl(
    ...["req", "-x509", ...NEW_KEY, "-nodes", "-days", "2"],
    ...["-subj", "/CN=githost stand-in", "-keyout", "ca.key", "-out", "ca.crt"],
  );

/** A certificate for `host`, signed by the one the container trusts. */
function certificateOf(host: string): { key: Buffer; cert: Buffer } {
  const at = host.replace(/[^a-z0-9.-]/g, "_");
  writeFileSync(
    join(scratch, `${at}.ext`),
    `subjectAltName=DNS:${host}\nbasicConstraints=CA:FALSE\n`,
  );
  openssl(
    ...["req", "-new", ...NEW_KEY, "-nodes", "-subj", "/CN=intercepted"],
    ...["-keyout", `${at}.key`, "-out", `${at}.csr`],
  );
  openssl(
    ...[
      "x509",
      "-req",
      "-in",
      `${at}.csr`,
      "-CA",
      "ca.crt",
      "-CAkey",
      "ca.key",
    ],
    ...["-CAcreateserial", "-days", "2", "-extfile", `${at}.ext`],
    ...["-out", `${at}.crt`],
  );
  return {
    key: readFileSync(join(scratch, `${at}.key`)),
    cert: readFileSync(join(scratch, `${at}.crt`)),
  };
}

/** Docker's arguments for a container whose HTTPS to `hosts` is answered here, its listener up. */
async function intercepting(
  name: string,
  hosts: readonly string[],
): Promise<string[]> {
  intercepted.get(name)?.server.close();
  const contexts = new Map<string, SecureContext>();
  const tls = createTlsServer(
    {
      SNICallback: (sni, done) => {
        const context = contexts.get(sni.toLowerCase());
        if (context === undefined) done(new Error(`not intercepted: ${sni}`));
        else done(null, context);
      },
    },
    (req, res) => {
      const { servername } = req.socket as TLSSocket;
      const doorUrl = new URL(door);
      proxy(req, res, {
        port: Number(doorUrl.port),
        path: `/${encodeURIComponent(name)}/https:${String(servername)}${req.url ?? "/"}`,
        headers: {
          ...req.headers,
          [SECRET_HEADER]: secret,
          "x-githost-asked-host": req.headers.host,
          host: doorUrl.host,
        },
      });
    },
  );
  const address = `127.0.1.${String(nextAddress++)}`;
  await new Promise<void>((ok, no) => {
    tls.once("error", no);
    tls.listen(443, address, ok);
  });
  const file = join(scratch, `${dockerName(name)}.hosts`);
  const add = (more: readonly string[]): void => {
    for (const h of more)
      if (!contexts.has(h))
        contexts.set(h, createSecureContext(certificateOf(h)));
    // The machine's own names, but for these. Written in place, so the container, which has this very file, reads it.
    const others = readFileSync("/etc/hosts", "utf8")
      .split("\n")
      .map((l) => {
        const [at, ...names] = l.replace(/#.*/, "").trim().split(/\s+/);
        return [at, ...names.filter((n) => !contexts.has(n.toLowerCase()))];
      })
      .filter((l) => l.length > 1)
      .map((l) => l.join(" "));
    writeFileSync(
      file,
      [...others, ...[...contexts.keys()].map((h) => `${address} ${h}`)].join(
        "\n",
      ) + "\n",
    );
    log(`answering ${more.join(", ")} for ${dockerName(name)} on ${address}`);
  };
  add(hosts);
  intercepted.set(name, { server: tls, add });
  return ["-v", `${caFile}:${INTERCEPT_CA}:ro`, "-v", `${file}:/etc/hosts:ro`];
}

/** One more host of a running container's, as the platform takes one. */
function interceptAlso(name: string, body: unknown): void {
  const host: unknown = Reflect.get(Object(body), "host");
  if (typeof host !== "string") throw new Error("intercept: no host");
  intercepted.get(name)?.add([host]);
}

/** `env` for a container whose HTTPS nobody answers here: no certificate to wait for, or to trust. */
function untrusting(
  env: Readonly<Record<string, string>>,
): Record<string, string> {
  const pass = (env.GITHOST_PASS_ENV ?? "")
    .split(" ")
    .filter((n) => n !== "" && !(n in TRUST_ENV));
  const out = Object.fromEntries(
    Object.entries(env).filter(
      ([k]) =>
        !(k in TRUST_ENV) &&
        k !== "GITHOST_INTERCEPT" &&
        k !== "GITHOST_PASS_ENV",
    ),
  );
  return pass.length === 0 ? out : { ...out, GITHOST_PASS_ENV: pass.join(" ") };
}

async function start(name: string, body: unknown): Promise<void> {
  const env = Reflect.get(Object(body), "env") as
    | Record<string, string>
    | undefined;
  // A stopped one left behind (its waiter gone with an earlier host) goes first.
  await docker("rm", "-f", "-v", dockerName(name)).catch(() => "");
  const https = Reflect.get(Object(body), "https") as string[] | undefined;
  const disk: unknown = Reflect.get(Object(body), "disk");
  const from = typeof disk === "string" ? `${DISKS}:${disk}` : image;
  const command = Reflect.get(Object(body), "entrypoint") as
    | string[]
    | null
    | undefined;
  const [program, ...words] = command ?? [];
  const intercepts =
    HTTPS_HERE && https !== undefined && https.length > 0
      ? await intercepting(name, https)
      : [];
  // The environment holds the start's secrets: a file only this host reads, gone once Docker has it.
  const file = join(scratch, `${dockerName(name)}.env`);
  writeFileSync(
    file,
    Object.entries(
      envFor(
        name,
        intercepts.length === 0 ? untrusting(env ?? {}) : (env ?? {}),
      ),
    )
      .map(([k, v]) => `${k}=${v.replace(/\n/g, "\\n")}`)
      .join("\n") + "\n",
    { mode: 0o600 },
  );
  const args = [
    "run",
    "-d",
    "--name",
    dockerName(name),
    "--label",
    LABEL,
    "--env-file",
    file,
    // The machine door (apps/engine/src/machine-door.ts DOOR_PORT), published on this machine's loopback only.
    ...(HOST_NETWORK
      ? ["--network", "host"]
      : [
          "--add-host",
          `${HOST_IN_CONTAINER}:host-gateway`,
          "-p",
          `127.0.0.1::${String(DOOR_PORT)}`,
        ]),
    ...intercepts,
    ...(githostd === ""
      ? []
      : ["-v", `${githostd}:/usr/local/bin/githost-runner:ro`]),
    ...(plugin === "" ? [] : ["-v", `${plugin}:/opt/githost/plugin:ro`]),
    ...(claude === "" ? [] : ["-v", `${claude}:/usr/local/bin/claude:ro`]),
    ...(program === undefined ? [] : ["--entrypoint", program]),
    from,
    ...words,
  ];
  try {
    await docker(...args);
  } finally {
    rmSync(file, { force: true });
  }
  if (!HOST_NETWORK) {
    await carryLoopback(name, env?.GITHOST_URL);
  }
  log(`started ${dockerName(name)} (${from})`);
}

/**
 * Docker Desktop: githost tells githostd where it serves MCP as the instance's loopback origin
 * (`mcp_url` from MCP_ORIGIN, http://127.0.0.1:<port>), which githostd writes into the session as it is.
 * In the container that's its own loopback, where nothing listens, so the session's githost server was
 * refused at every connect (githost#470). A forwarder in the container carries that port to this host,
 * as GITHOST_URL is rewritten to it. It runs as the container's root beside its entrypoint, and is up
 * well before githostd takes its first job and starts Claude Code. Linux shares the machine's network,
 * so there's nothing to carry.
 */
async function carryLoopback(
  name: string,
  url: string | undefined,
): Promise<void> {
  const m = /^http:\/\/(?:127\.0\.0\.1|localhost):(\d+)(?:\/|$)/.exec(
    url ?? "",
  );
  if (m === null) return;
  const port = Number(m[1] ?? "");
  await carry(name, "127.0.0.1", port, HOST_IN_CONTAINER, port);
}

/**
 * A forwarder in the container, as its root beside its entrypoint: what reaches `host`:`port` there goes on to
 * `toHost`:`toPort`. Waits until it takes a connection, since `exec -d` answers before node listens.
 */
async function carry(
  name: string,
  host: string,
  port: number,
  toHost: string,
  toPort: number,
): Promise<void> {
  const forward =
    `const net=require("node:net");` +
    `net.createServer((c)=>{const u=net.connect(${String(toPort)},${JSON.stringify(toHost)});` +
    `c.pipe(u);u.pipe(c);c.on("error",()=>u.destroy());u.on("error",()=>c.destroy());})` +
    `.listen(${String(port)},${JSON.stringify(host)});`;
  await docker(
    "exec",
    "-d",
    "-u",
    "0",
    dockerName(name),
    "node",
    "-e",
    forward,
  ).catch((e: unknown) => {
    log(`carrying port ${String(port)} in ${dockerName(name)}: ${String(e)}`);
  });
  const listening = `require("node:net").connect(${String(port)},${JSON.stringify(host)}).on("connect",()=>process.exit(0)).on("error",()=>process.exit(1));`;
  for (let i = 0; i < 50; i++) {
    const up = await docker("exec", dockerName(name), "node", "-e", listening)
      .then(() => true)
      .catch(() => false);
    if (up) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  log(`port ${String(port)} in ${dockerName(name)} isn't listening`);
}

/**
 * Save the running container's disk, as the platform's snapshotContainer does. Docker keeps a container's
 * environment in the image it makes, and the platform doesn't: each name is blanked, and the next start gives its own.
 */
async function saveDisk(name: string): Promise<{ id: string; size: number }> {
  const id = randomUUID();
  const of = dockerName(name);
  const env = JSON.parse(
    await docker("inspect", "-f", "{{json .Config.Env}}", of),
  ) as string[];
  const theirs = new Set(
    JSON.parse(
      await docker("inspect", "-f", "{{json .Config.Env}}", image),
    ) as string[],
  );
  const blank = env.flatMap((pair) =>
    theirs.has(pair) ? [] : ["-c", `ENV ${pair.split("=")[0] ?? ""}=`],
  );
  await docker(
    "commit",
    "-c",
    `LABEL ${LABEL}`,
    ...blank,
    of,
    `${DISKS}:${id}`,
  );
  const size = await docker("inspect", "-f", "{{.Size}}", `${DISKS}:${id}`);
  log(`saved the disk of ${of}`);
  return { id, size: Number(size) };
}

/** Answers when the container exits, with its code, and removes it and its volumes. */
async function wait(name: string): Promise<number> {
  let code: number;
  try {
    code = Number(await docker("wait", dockerName(name)));
  } catch {
    // Gone already (destroyed, or never started): as a kill.
    code = 137;
  }
  if (process.env.GITHOST_AGENT_KEEP !== "1")
    await docker("rm", "-f", "-v", dockerName(name)).catch(() => "");
  log(`${dockerName(name)} exited ${String(code)}`);
  return code;
}

function reply(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const text = Buffer.concat(chunks).toString();
  return text === "" ? null : JSON.parse(text);
}

/** Carry `req` to `port` on loopback at `path`, as it came (WebSocket upgrades are `upgrade`'s). */
function proxy(
  req: IncomingMessage,
  res: ServerResponse,
  target: {
    port: number;
    path: string;
    headers: Record<string, string | string[] | undefined>;
  },
): void {
  const out = httpRequest(
    {
      host: "127.0.0.1",
      port: target.port,
      method: req.method,
      path: target.path,
      headers: target.headers,
    },
    (answer) => {
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(res);
    },
  );
  out.on("error", (e) => {
    if (!res.headersSent) reply(res, 502, { message: String(e) });
    else res.destroy();
  });
  req.pipe(out);
}

/** A raw upgrade to `port`: the request line and headers written, then bytes both ways. */
function tunnel(
  req: IncomingMessage,
  socket: Socket,
  head: Buffer,
  target: {
    port: number;
    path: string;
    headers: Record<string, string | string[] | undefined>;
  },
): void {
  const upstream = connect(target.port, "127.0.0.1", () => {
    const lines = [`${req.method ?? "GET"} ${target.path} HTTP/1.1`];
    for (const [k, v] of Object.entries(target.headers))
      if (v !== undefined)
        for (const one of Array.isArray(v) ? v : [v])
          lines.push(`${k}: ${one}`);
    upstream.write(lines.join("\r\n") + "\r\n\r\n");
    if (head.length > 0) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  const end = (): void => {
    upstream.destroy();
    socket.destroy();
  };
  upstream.on("error", end);
  socket.on("error", end);
}

/** Where a request goes, from its path: the container's port, or the door; null for this host's own. */
async function targetOf(req: IncomingMessage): Promise<{
  port: number;
  path: string;
  headers: Record<string, string | string[] | undefined>;
} | null> {
  const url = new URL(req.url ?? "/", "http://host");
  const headers: Record<string, string | string[] | undefined> = {
    ...req.headers,
  };
  const e = /^\/e\/([^/]+)\/([^/]+)(\/.*)?$/.exec(url.pathname);
  if (e !== null) {
    // The container's call out: to the door, with the secret, as the platform's intercept would carry it.
    const doorUrl = new URL(door);
    headers[SECRET_HEADER] = secret;
    headers.host = doorUrl.host;
    return {
      port: Number(doorUrl.port),
      path: `/${e[1] ?? ""}/${e[2] ?? ""}${e[3] ?? "/"}${url.search}`,
      headers,
    };
  }
  const p = /^\/c\/([^/]+)\/port\/(\d+)(\/.*)?$/.exec(url.pathname);
  if (p === null) return null;
  if (req.headers[SECRET_HEADER] !== secret) throw new Refused();
  delete headers[SECRET_HEADER];
  const name = decodeURIComponent(p[1] ?? "");
  const port = await published(name, Number(p[2]));
  headers.host = `127.0.0.1:${String(port)}`;
  return { port, path: (p[3] ?? "/") + url.search, headers };
}

class Refused extends Error {}

const server = createServer((req, res) => {
  void (async () => {
    try {
      const target = await targetOf(req);
      if (target !== null) {
        proxy(req, res, target);
        return;
      }
      if (req.headers[SECRET_HEADER] !== secret) throw new Refused();
      const url = new URL(req.url ?? "/", "http://host");
      const m = /^\/c\/([^/]+)(\/[a-z]+)?$/.exec(url.pathname);
      if (m === null) {
        reply(res, 404, { message: "not found" });
        return;
      }
      const name = decodeURIComponent(m[1] ?? "");
      switch (`${req.method ?? ""} ${m[2] ?? ""}`) {
        case "GET ":
          reply(res, 200, { running: await runs(name) });
          return;
        case "POST /start":
          await start(name, await readJson(req));
          reply(res, 200, {});
          return;
        case "POST /intercept":
          interceptAlso(name, await readJson(req));
          reply(res, 200, {});
          return;
        case "POST /wait":
          reply(res, 200, { exitCode: await wait(name) });
          return;
        case "POST /destroy":
          await docker("rm", "-f", "-v", dockerName(name)).catch(() => "");
          reply(res, 200, {});
          return;
        case "POST /disk":
          reply(res, 200, await saveDisk(name));
          return;
        case "POST /signal":
          await docker(
            "kill",
            "-s",
            url.searchParams.get("n") ?? "15",
            dockerName(name),
          );
          reply(res, 200, {});
          return;
        default:
          reply(res, 405, { message: "not allowed" });
      }
    } catch (e) {
      if (e instanceof Refused)
        reply(res, 403, { message: "not the stand-in's caller" });
      else {
        const message = e instanceof Error ? e.message : String(e);
        log(`${req.method ?? ""} ${req.url ?? ""} failed: ${message}`);
        reply(res, 500, { message });
      }
    }
  })();
});

server.on("upgrade", (req: IncomingMessage, socket: Socket, head: Buffer) => {
  void targetOf(req).then(
    (target) => {
      if (target === null) socket.destroy();
      else tunnel(req, socket, head, target);
    },
    () => {
      socket.destroy();
    },
  );
});

/** Removes every container this checkout's hosts started, with their volumes, and every disk they saved. */
async function removeAll(): Promise<void> {
  const ids = (
    await docker("ps", "-aq", "--filter", `label=${LABEL}`).catch(() => "")
  )
    .split("\n")
    .filter((s) => s !== "");
  if (ids.length > 0) await docker("rm", "-f", "-v", ...ids).catch(() => "");
  const disks = (
    await docker("images", "-q", "--filter", `label=${LABEL}`, DISKS).catch(
      () => "",
    )
  )
    .split("\n")
    .filter((s) => s !== "");
  if (disks.length > 0) await docker("rmi", "-f", ...disks).catch(() => "");
}

for (const sig of ["SIGTERM", "SIGINT"] as const)
  process.on(sig, () => {
    void removeAll().finally(() => {
      rmSync(scratch, { recursive: true, force: true });
      process.exit(0);
    });
  });

// What an earlier host of this checkout left behind, if it was killed before it could clean up.
await removeAll().catch(() => undefined);
server.listen(Number(listenPort), listenHost, () => {
  const a = server.address();
  selfPort = typeof a === "object" && a !== null ? a.port : 0;
  log(`on http://${listenHost}:${String(selfPort)} (image ${image})`);
  console.log(`agent containers ready on ${String(selfPort)}`);
});
