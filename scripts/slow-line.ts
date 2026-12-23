// A slow connection for one browser: a proxy on loopback that holds back everything between it and one host, both
// ways and in order, as a train's does. Only that browser is slowed, and only to that host; it reaches nothing else.
// `node scripts/live.ts --slow` gives a walk one. What passes is TLS, which this can't read, and it prints nothing.
import { connect, createServer, type Socket } from "node:net";
import { env } from "./env.ts";

export interface SlowLine {
  /** For Playwright's `newContext({ proxy: { server } })`. */
  readonly server: string;
  /** From now on, everything takes `each` ms each way, and up to `uneven` more. 0 is as quick as it was. */
  readonly slow: (each: number, uneven?: number) => void;
  readonly close: () => void;
}

/** A line to `to` ("githost.ai:443"), through the machine's own proxy where it has one. */
export async function slowLine(to: string): Promise<SlowLine> {
  let each = 0;
  let uneven = 0;
  /** What `from` sends goes on to `on`, late. Each piece also waits for the one before it: a socket keeps its order. */
  const carry = (from: Socket, on: Socket): void => {
    let last = Promise.resolve();
    const late = (then: () => void): void => {
      const due = performance.now() + each + Math.random() * uneven;
      last = last.then(async () => {
        const left = due - performance.now();
        if (left > 0) await new Promise((done) => setTimeout(done, left));
        then();
      });
    };
    from.on("data", (piece) => {
      late(() => {
        if (!on.destroyed) on.write(piece);
      });
    });
    from.on("close", () => {
      late(() => {
        on.end();
      });
    });
  };

  const way = env("HTTPS_PROXY") ?? env("https_proxy");
  // The address holds a password, and the error for one that can't be read would quote it.
  if (way !== undefined && !URL.canParse(way))
    throw new Error("HTTPS_PROXY isn't an address");
  const proxy = way === undefined ? undefined : new URL(way);
  const [host = "", port = "443"] = to.split(":");
  const sockets = new Set<Socket>();
  const held = (s: Socket): Socket => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
    // A connection that breaks ends, as it would without this. The error's words would name the proxy.
    s.on("error", () => s.destroy());
    return s;
  };
  const server = createServer((browser) => {
    held(browser).once("data", (asked) => {
      if (!asked.toString("latin1").startsWith(`CONNECT ${to} `)) {
        browser.end("HTTP/1.1 403 Forbidden\r\n\r\n");
        return;
      }
      const through = (far: Socket): void => {
        browser.write("HTTP/1.1 200 OK\r\n\r\n");
        carry(browser, far);
        carry(far, browser);
      };
      if (proxy === undefined) {
        const far = held(connect(Number(port), host, () => through(far)));
        far.on("error", () => browser.destroy());
        return;
      }
      const user = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
      const far = held(
        connect(Number(proxy.port), proxy.hostname, () => {
          far.write(
            `CONNECT ${to} HTTP/1.1\r\nHost: ${to}\r\n${user === ":" ? "" : `Proxy-Authorization: Basic ${Buffer.from(user).toString("base64")}\r\n`}\r\n`,
          );
        }),
      );
      far.on("error", () => browser.destroy());
      far.once("data", (answer) => {
        if (/^HTTP\/1\.\d 200/.test(answer.toString("latin1"))) through(far);
        else {
          browser.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
          far.destroy();
        }
      });
    });
  });
  await new Promise<void>((up) => server.listen(0, "127.0.0.1", up));
  const at = server.address();
  if (at === null || typeof at === "string") throw new Error("no port");
  return {
    server: `http://127.0.0.1:${String(at.port)}`,
    slow: (ms, more = 0) => {
      each = ms;
      uneven = more;
    },
    close: () => {
      server.close();
      for (const s of sockets) s.destroy();
    },
  };
}
