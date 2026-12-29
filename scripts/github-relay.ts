// The real GitHub for a githost served here, where the network is reached through a proxy (HTTPS_PROXY): workerd doesn't
// use one, and Node does. It passes on what's sent to it as it was sent, a person's token too, and keeps nothing of its own accord.
//
// GitHub answers whoever sends no token 60 requests an hour, which two or three small projects use up. KEEP=<folder> has it
// keep what api.github.com answers them, so that a project brought again asks nothing. Nothing asked with a token is kept.
//
//   NODE_USE_ENV_PROXY=1 node scripts/github-relay.ts &
//   GITHOST_GITHUB_API=http://127.0.0.1:7811 GITHOST_GITHUB=http://127.0.0.1:7812 pnpm serve
//
// Both names are scripts/workers.ts's (testReceivers), and set for the relay too they give it other ports, where
// somebody else on this machine has those. It listens on this machine alone.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { Readable } from "node:stream";

const API = process.env["GITHOST_GITHUB_API"] ?? "http://127.0.0.1:7811";
const WEB = process.env["GITHOST_GITHUB"] ?? "http://127.0.0.1:7812";

const KEEP = process.env["KEEP"];
if (KEEP !== undefined) mkdirSync(KEEP, { recursive: true });

/** An answer of GitHub's to somebody it doesn't know. */
interface Kept {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

/** What's asked of `at`, asked of `origin` as it was sent. */
async function relay(at: string, origin: string): Promise<void> {
  const server = createServer((req, res) => {
    void (async () => {
      const { host: _, connection: __, ...headers } = req.headers;
      const file =
        KEEP !== undefined &&
        origin === "https://api.github.com" &&
        req.method === "GET" &&
        headers.authorization === undefined
          ? join(
              KEEP,
              createHash("sha256")
                .update(`${headers.accept ?? ""} ${req.url ?? ""}`)
                .digest("hex"),
            )
          : undefined;
      if (file !== undefined && existsSync(file)) {
        const was = JSON.parse(readFileSync(file, "utf8")) as Kept;
        res.writeHead(was.status, was.headers);
        res.end(was.body);
        return;
      }
      const got = await fetch(origin + (req.url ?? "/"), {
        method: req.method ?? "GET",
        headers: Object.entries(headers).flatMap(
          ([name, value]): [string, string][] =>
            typeof value === "string" && !/^(cf|mf)-/.test(name)
              ? [[name, value]]
              : [],
        ),
        redirect: "manual",
        ...(req.method === "POST"
          ? { body: Readable.toWeb(req), duplex: "half" as const }
          : {}),
      });
      // Read already, and so neither packed nor as long as it was.
      const sent = [...got.headers].filter(
        ([name]) =>
          !/^(content-encoding|content-length|transfer-encoding|connection)$/.test(
            name,
          ),
      );
      if (file !== undefined && (got.status === 200 || got.status === 404)) {
        const answer: Kept = {
          status: got.status,
          headers: Object.fromEntries(
            sent.filter(([name]) => !name.startsWith("x-ratelimit")),
          ),
          body: await got.text(),
        };
        writeFileSync(file, JSON.stringify(answer));
        res.writeHead(got.status, Object.fromEntries(sent));
        res.end(answer.body);
        return;
      }
      res.writeHead(got.status, Object.fromEntries(sent));
      if (got.body !== null) for await (const part of got.body) res.write(part);
      res.end();
    })().catch((error: unknown) => {
      console.log(`relay to ${origin}: ${String(error)}`);
      res.destroy();
    });
  });
  await new Promise<void>((up) =>
    server.listen(Number(new URL(at).port), "127.0.0.1", up),
  );
}

await Promise.all([
  relay(API, "https://api.github.com"),
  relay(WEB, "https://github.com"),
]);
console.log("github-relay: api.github.com and github.com are answered here");
