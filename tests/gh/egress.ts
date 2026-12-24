// The proxy gh and git are given (HTTP_PROXY, HTTPS_PROXY): the suite's own, so it can see every attempt to reach
// beyond the host. It answers https for githost.test, the host the suite's gh is pointed at, with a certificate made
// for the run, and passes each request on to serve as githost's Worker gets it. The host's own address,
// 127.0.0.1:$PORT, which githost's URLs name, goes on unchanged. Anything else, another host or another tunnel, is
// refused with 403, never forwarded, and recorded: tests/gh fails on any. Serve has no proxy of its own (Miniflare
// binds $PORT itself), so the record has to be taken on this side.
//
// githost.test and not github.localhost: gh takes the second for github.com and sends it queries it sends no other
// host, so what it asks of a githost was never tried (githost#1035).
//
// It runs as a process of its own (this file, run by Node), never in the suite's: the suite runs git
// with execFileSync, which blocks its event loop, and a proxy there would never answer git's push.
// The child stays in the suite's process group, so stopping the suite stops it too.
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import https from "node:https";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";

/** The host gh is pointed at: an Enterprise host to gh, as every githost is. `.test` never resolves (RFC 2606). */
export const GH_HOST = "githost.test";

/** Hop-by-hop headers, which a proxy doesn't pass on (RFC 9110 §7.6.1). */
const HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "upgrade",
]);

export interface Egress {
  /** The proxy's URL, for HTTP_PROXY and HTTPS_PROXY. */
  url: string;
  /** The certificate it answers GH_HOST with, for SSL_CERT_FILE and GIT_SSL_CAINFO. */
  cert: string;
  /** What was refused since the last `clear()`, one line each: `METHOD target`. */
  refused(): string[];
  clear(): void;
  close(): void;
}

/** The proxy, in this process: on a free loopback port, forwarding the host's names to
 * 127.0.0.1:`port`, each refusal appended to `log` as a line. Resolves to its own port. */
async function serveEgress(
  port: number,
  log: string,
  tls: { readonly key: string; readonly cert: string },
): Promise<number> {
  const self = `127.0.0.1:${port}`;
  const forward = (req: http.IncomingMessage, res: http.ServerResponse) => {
    const target = req.url ?? "";
    // Inside GH_HOST's tunnel the target is a path; to the proxy itself it's a whole URL.
    if (!target.startsWith("/") && !target.startsWith(`http://${self}/`)) {
      appendFileSync(log, `${req.method} ${target}\n`);
      res.writeHead(403, { "content-type": "text/plain", connection: "close" });
      res.end("this proxy forwards only the host's own names\n");
      return;
    }
    const headers: http.OutgoingHttpHeaders = {};
    for (const [k, v] of Object.entries(req.headers))
      if (!HOP.has(k)) headers[k] = v;
    headers["host"] = self;
    const up = http.request(
      { host: "127.0.0.1", port, method: req.method, path: target, headers },
      (r) => {
        const out: http.OutgoingHttpHeaders = {};
        for (const [k, v] of Object.entries(r.headers))
          if (!HOP.has(k)) out[k] = v;
        res.writeHead(r.statusCode ?? 502, out);
        r.pipe(res);
      },
    );
    up.on("error", (e) => {
      if (!res.headersSent)
        res.writeHead(502, { "content-type": "text/plain" });
      res.end(`upstream: ${e.message}\n`);
    });
    res.on("close", () => {
      if (!res.writableFinished) up.destroy();
    });
    req.pipe(up);
  };
  const server = http.createServer((req, res) => {
    if (req.url?.startsWith("/") === true) {
      res.writeHead(400, { "content-type": "text/plain", connection: "close" });
      res.end("this is a proxy\n");
    } else forward(req, res);
  });
  const secure = https.createServer(tls, forward);
  secure.keepAliveTimeout = 120_000;
  // Past the 5 s Node keeps an idle connection by default: gh's device login polls that often on one connection,
  // and a poll sent as it closes is a reset, which gh doesn't retry.
  server.keepAliveTimeout = 120_000;
  // An https tunnel to GH_HOST ends here; one to anywhere else is refused.
  server.on("connect", (req, socket) => {
    if (req.url === `${GH_HOST}:443`) {
      socket.write("HTTP/1.1 200 Connection established\r\n\r\n");
      secure.emit("connection", socket);
      return;
    }
    appendFileSync(log, `CONNECT ${req.url ?? ""}\n`);
    socket.end("HTTP/1.1 403 Forbidden\r\nconnection: close\r\n\r\n");
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  return (server.address() as AddressInfo).port;
}

/** Start the proxy in a child process, recording refusals in `log`; resolves once it listens. */
export async function startEgress(port: number, log: string): Promise<Egress> {
  writeFileSync(log, "");
  const key = `${log}.key.pem`;
  const cert = `${log}.cert.pem`;
  execFileSync(
    "openssl",
    [
      ...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2"],
      ...["-keyout", key, "-out", cert, "-subj", `/CN=${GH_HOST}`],
      ...["-addext", `subjectAltName=DNS:${GH_HOST}`],
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  const child: ChildProcess = spawn(
    process.execPath,
    [fileURLToPath(import.meta.url), String(port), log, key, cert],
    // Its stdin is a pipe from this process: when this process is gone, however it went, the pipe
    // closes and the proxy exits, so it never outlives the suite.
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  const own = await new Promise<number>((resolve, reject) => {
    child.once("exit", (code) =>
      reject(new Error(`the egress proxy exited (${code}) before listening`)),
    );
    createInterface({ input: child.stdout! }).once("line", (l) =>
      resolve(Number(l)),
    );
  });
  return {
    url: `http://127.0.0.1:${own}`,
    cert,
    refused: () =>
      existsSync(log)
        ? readFileSync(log, "utf8")
            .split("\n")
            .filter((l) => l !== "")
        : [],
    clear: () => writeFileSync(log, ""),
    close: () => {
      child.kill("SIGTERM");
    },
  };
}

// Run as a process: `node tests/gh/egress.ts <serve port> <refused log> <key> <certificate>`; prints its own port.
if (import.meta.main) {
  const [port, log, key, cert] = process.argv.slice(2);
  if (
    port === undefined ||
    log === undefined ||
    key === undefined ||
    cert === undefined
  )
    throw new Error(
      "usage: node tests/gh/egress.ts <serve port> <refused log> <key> <certificate>",
    );
  console.log(
    await serveEgress(Number(port), log, {
      key: readFileSync(key, "utf8"),
      cert: readFileSync(cert, "utf8"),
    }),
  );
  process.stdin.on("end", () => process.exit(0));
  process.stdin.resume();
}
