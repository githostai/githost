// A Cloudflare account over HTTP, for the tests that run `pnpm selfhost` whole with the real `cf`
// (taken.test.ts): what's in it by kind, and every change asked of it, in order. It knows what an install does up
// to its images, and what a removal does. Anything else is a 404, as an account that lacks it answers.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export interface Account {
  /** Workers' names. */
  workers: string[];
  /** Databases by name, each with its tables. */
  databases: Record<string, string[]>;
  /** Buckets by name, each with its files' names. */
  buckets: Record<string, string[]>;
  /** KV namespaces by name, each with its keys. */
  namespaces: Record<string, string[]>;
  /** Queues by name: how many send to or read each, and the messages waiting. */
  queues: Record<string, { ends: number; waiting: number }>;
}

export interface AccountServer {
  readonly account: Account;
  /** Every request that changes something, as `METHOD path`, without the account's part. */
  readonly changes: string[];
  /** Every request it had no answer for, the same way. */
  readonly unknown: string[];
  /** What `cf` needs in its environment to reach it. */
  readonly env: Readonly<Record<string, string>>;
  close: () => Promise<void>;
}

/** `cf` takes only an id of the real shape. */
const ZONE_ID = "0123456789abcdef0123456789abcdef";

/** An account holding the zone `zone`, with `has` in it, which answers nothing to a change named in `refuses`. */
export async function accountServer(
  zone: string,
  has: Partial<Account> = {},
  refuses: readonly string[] = [],
): Promise<AccountServer> {
  const account: Account = {
    workers: [],
    databases: {},
    buckets: {},
    namespaces: {},
    queues: {},
    ...has,
  };
  const changes: string[] = [];
  const unknown: string[] = [];
  const answer = (
    method: string,
    path: string,
    query: URLSearchParams,
    body: string,
  ): unknown => {
    const sent = (): Record<string, unknown> =>
      JSON.parse(body === "" ? "{}" : body) as Record<string, unknown>;
    const named = (kind: Record<string, unknown>, field: string) =>
      Object.keys(kind)
        .filter((n) => (query.get("name") ?? n) === n)
        .filter(() => Number(query.get("page") ?? 1) === 1)
        .map((n) => ({ [field]: n, name: n, uuid: n, id: n }));
    const at = path.split("/").slice(1).map(decodeURIComponent);
    const [kind, , name = ""] = at;
    if (path === "/zones")
      return query.get("name") === zone
        ? [
            {
              id: ZONE_ID,
              name: zone,
              account: { id: "a1", name: "An account" },
            },
          ]
        : [];
    if (path.startsWith(`/zones/${ZONE_ID}/dns_records`)) return [];
    if (path.startsWith(`/zones/${ZONE_ID}/settings/`))
      return { id: "browser_check", value: method === "GET" ? "on" : "off" };
    if (path === "/workers/workers" && method === "GET")
      return (Number(query.get("page") ?? 1) === 1 ? account.workers : []).map(
        (n) => ({ id: n, name: n }),
      );
    if (path.startsWith("/workers/workers/") && method === "GET")
      return account.workers.includes(name) ? { id: name, name } : undefined;
    if (kind === "workers" && method === "DELETE") {
      account.workers = account.workers.filter((n) => !at.includes(n));
      return null;
    }
    // Nothing for the image registry's credentials: an install stops there, before it asks the real registry.
    if (path === "/containers/applications") return [];
    if (path === "/workers/durable_objects/namespaces") return [];
    if (path === "/tokens") return [];
    if (path === "/d1/database") {
      if (method === "GET") return named(account.databases, "name");
      const made = String(sent()["name"]);
      account.databases[made] = [];
      return { uuid: made, name: made };
    }
    if (kind === "d1") {
      if (at[3] === "query")
        return [
          {
            success: true,
            results: (account.databases[name] ?? []).map((t) => ({ name: t })),
          },
        ];
      if (method === "DELETE") delete account.databases[name];
      return { uuid: name, name, read_replication: { mode: "auto" } };
    }
    if (path === "/r2/buckets") {
      // Twenty at a time whatever's asked for, by name, as a page Cloudflare cuts short would be.
      if (method === "GET")
        return {
          buckets: Object.keys(account.buckets)
            .filter((n) => n.includes(query.get("name_contains") ?? ""))
            .filter((n) => n > (query.get("start_after") ?? ""))
            .sort()
            .slice(0, 20)
            .map((n) => ({ name: n })),
        };
      const made = String(sent()["name"]);
      account.buckets[made] = [];
      return { name: made };
    }
    if (kind === "r2") {
      const files = account.buckets[name];
      if (files === undefined) return undefined;
      if (at[3] === "objects") {
        if (method === "DELETE") {
          const gone = JSON.parse(body) as string[];
          account.buckets[name] = files.filter((f) => !gone.includes(f));
          return gone.map((key) => ({ key }));
        }
        return files.map((key) => ({ key, size: 1 }));
      }
      if (at[3] === "lifecycle") return { rules: [] };
      if (method === "DELETE") delete account.buckets[name];
      return { name };
    }
    if (path === "/storage/kv/namespaces") {
      if (method === "GET") return named(account.namespaces, "title");
      const made = String(sent()["title"]);
      account.namespaces[made] = [];
      return { id: made, title: made };
    }
    if (kind === "storage") {
      const id = at[3] ?? "";
      if (at[4] === "keys")
        return (account.namespaces[id] ?? []).map((n) => ({ name: n }));
      delete account.namespaces[id];
      return null;
    }
    if (path === "/queues") {
      if (method === "GET")
        return Object.entries(
          Number(query.get("page") ?? 1) === 1 ? account.queues : {},
        ).map(([n, q]) => ({
          queue_id: n,
          queue_name: n,
          producers_total_count: q.ends,
          consumers_total_count: 0,
        }));
      const made = String(sent()["queue_name"]);
      account.queues[made] = { ends: 0, waiting: 0 };
      return { queue_id: made, queue_name: made };
    }
    if (kind === "queues") {
      const id = at[1] ?? "";
      if (at[2] === "metrics")
        return {
          backlog_bytes: 0,
          backlog_count: account.queues[id]?.waiting ?? 0,
          oldest_message_timestamp_ms: 0,
        };
      if (at[2] === "consumers") return [];
      delete account.queues[id];
      return null;
    }
    return undefined;
  };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d: Buffer) => {
      body += d.toString();
    });
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://account");
      const path = url.pathname
        .replace(/^\/client\/v4/, "")
        .replace(/^\/accounts\/a1(?=\/)/, "");
      const method = req.method ?? "GET";
      // A database is read with a POST.
      if (method !== "GET" && !path.endsWith("/query"))
        changes.push(`${method} ${path}`);
      const result = refuses.includes(`${method} ${path}`)
        ? undefined
        : answer(method, path, url.searchParams, body);
      if (result === undefined) unknown.push(`${method} ${path}`);
      res.writeHead(result === undefined ? 404 : 200, {
        "content-type": "application/json",
      });
      res.end(
        JSON.stringify(
          result === undefined
            ? {
                success: false,
                errors: [{ code: 10006, message: `no ${method} ${path}` }],
                messages: [],
                result: null,
              }
            : { success: true, errors: [], messages: [], result },
        ),
      );
    });
  });
  await new Promise<void>((up) => server.listen(0, "127.0.0.1", up));
  const { port } = server.address() as AddressInfo;
  return {
    account,
    changes,
    unknown,
    env: {
      CLOUDFLARE_API_BASE_URL: `http://127.0.0.1:${String(port)}/client/v4`,
      CLOUDFLARE_API_TOKEN: "a-test-token",
      CLOUDFLARE_ACCOUNT_ID: "",
      CLOUDFLARE_AUTH_PROFILE: "githost-selfhost-test",
    },
    close: () =>
      new Promise((done) => {
        server.closeAllConnections();
        server.close(() => {
          done();
        });
      }),
  };
}
