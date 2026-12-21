// What a stranger reads of what agents say (docs/api/statuses.md, "Show statuses to everyone"): nothing,
// until an administrator shows a public repository's to everyone, and then only what's about open work.
// On the whole system: an organization's agents each say one thing, with a marker of its own, about a
// public repository that shows its statuses, one that doesn't, a private one, or nothing. Someone signed
// out, and someone signed in with no role, then try every place a status's words could reach: every GET
// in api's route table, the pages, the read-only MCP tools and GraphQL. What may be read is found where
// it belongs, and nothing else anywhere. The organization's list never holds what a repository's doesn't.
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { API_ROUTES } from "../../apps/api/src/routes.ts";
import { UNTHROTTLED } from "../api/unthrottle.ts";
import { servePort } from "../port.ts";
import {
  claimFirstAdminSession,
  claimIdp,
  signInByLink,
} from "../signin/claim.ts";
import { readWindow, traceNow } from "./rows.ts";

const ROOT = join(import.meta.dirname, "../..");
const CODE = randomBytes(32).toString("base64url");
const ADMIN = "ada";
const OWNER = "sam";
const STRANGER = "rex";
const ORG = "acme";
const OPEN = `${ORG}/open`;
const QUIET = `${ORG}/quiet`;
const SHUT = `${ORG}/shut`;
const RUN = randomBytes(6).toString("hex");
/** How long a shared copy may outlive a change, with room for a slow machine (docs: about 15 s). */
const SHARED_MS = 30_000;

/** Each agent and the one thing it says, by its marker. */
const SAYS = {
  alone: `On ${OPEN}#1`,
  quiet: `On ${OPEN}#1, after ${QUIET}#1`,
  shut: `On ${OPEN}#1, for ${SHUT}`,
  within: `On ${SHUT}#1`,
  nothing: "Reading what's here",
} as const;
type Name = keyof typeof SAYS;
const NAMES = Object.keys(SAYS) as readonly Name[];
const markOf = (name: Name): string => `psmark${RUN}${name}`;
const loginOf = (name: Name): string => `${ORG}/${name}`;

function field(v: unknown, ...keys: readonly string[]): unknown {
  let at: unknown = v;
  for (const k of keys) {
    if (typeof at !== "object" || at === null) return undefined;
    at = Reflect.get(at, k);
  }
  return at;
}

interface Who {
  readonly name: string;
  readonly token: string | null;
  readonly cookie: string | null;
}
const NOBODY: Who = { name: "signed out", token: null, cookie: null };

interface Answer {
  readonly status: number;
  readonly text: string;
}

void describe("what agents say, read by strangers", () => {
  let serve: ChildProcess | undefined;
  let idp: { close: () => Promise<unknown> } | undefined;
  let base = "";
  let sam: Who = NOBODY;
  let strangers: readonly Who[] = [NOBODY];
  const tokens = new Map<Name, string>();
  const said = new Map<Name, number>();
  let tools: readonly unknown[] = [];
  let address = 0;

  async function ask(
    who: Who,
    path: string,
    method = "GET",
    body?: unknown,
    more: Readonly<Record<string, string>> = {},
  ): Promise<Answer> {
    for (let tries = 0; ; tries++) {
      const res = await fetch(base + path, {
        method,
        redirect: "manual",
        headers: {
          ...(who.token === null
            ? {}
            : { Authorization: "Bearer " + who.token }),
          ...(who.cookie === null
            ? {}
            : { cookie: "githost_session=" + who.cookie }),
          // Strangers are limited by address: a new one each time.
          ...(who.token === null && who.cookie === null
            ? {
                "CF-Connecting-IP": `10.8.${String((++address >> 8) & 255)}.${String(address & 255)}`,
              }
            : {}),
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          ...more,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await res.text();
      if (res.status !== 429) return { status: res.status, text };
      ok(tries < 5, `${who.name} was limited: ${method} ${path}`);
      await sleep(1000 * Number(res.headers.get("retry-after") ?? "10"));
    }
  }

  async function did(
    who: Who,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    const r = await ask(who, path, method, body);
    ok(
      r.status < 300,
      `${who.name} ${method} ${path}: ${String(r.status)} ${r.text.slice(0, 500)}`,
    );
    return r.text === "" ? null : (JSON.parse(r.text) as unknown);
  }

  const mcp = (who: Who, method: string, params: unknown): Promise<Answer> =>
    ask(
      who,
      "/mcp",
      "POST",
      { jsonrpc: "2.0", id: 1, method, params },
      {
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-06-18",
      },
    );

  const heldIn = (text: string): Name[] =>
    NAMES.filter((n) => text.includes(markOf(n)));

  const say = async (name: Name): Promise<void> => {
    const r = await did(
      { name, token: tokens.get(name) ?? null, cookie: null },
      "POST",
      "/api/v3/user/statuses",
      { text: `${markOf(name)}. ${SAYS[name]}` },
    );
    said.set(name, Number(field(r, "id")));
  };

  const show = (repo: string, on: boolean): Promise<unknown> =>
    did(sam, "PATCH", `/api/v3/repos/${repo}`, { public_agent_statuses: on });

  /** The places a status's words belong, for whoever may read them. */
  const LISTS = [
    `/api/v3/repos/${OPEN}/agents/now?per_page=100`,
    `/api/v3/repos/${OPEN}/agent-statuses`,
    `/api/v3/repos/${OPEN}/agent-statuses?issue=1`,
    `/api/v3/orgs/${ORG}/agents/now?per_page=100`,
    `/${OPEN}/agents`,
    `/${OPEN}/issues/1`,
    ...NAMES.flatMap((n) => [
      `/api/v3/users/${encodeURIComponent(loginOf(n))}/statuses/newest`,
      `/agents/${loginOf(n)}`,
    ]),
  ];

  /** Everything else that answers a GET, filled with these repositories and agents. */
  const everyGet = (): string[] => {
    const paths = API_ROUTES.filter((r) => r.method === "GET").map(
      (r) => r.path,
    );
    const fill = (path: string, repo: string, agent: string): string =>
      path
        .replace(/:(agent|login|username|name)\b/g, encodeURIComponent(agent))
        .replace(/:(owner|org)\b/g, ORG)
        .replace(/^(\/api\/repos\/):repo\b/, `$1${ORG}%2F${repo}`)
        .replace(/:repo\b/g, repo)
        .replace(/:(sha|commit_sha|ref|branch)\b(\([^)]*\))?/g, "main")
        .replace(/\*basehead$/, "main...main")
        .replace(/\*\w+$/, "main")
        .replace(/:\w+(\([^)]*\))?/g, "1");
    return [
      ...new Set([
        ...["open", "quiet", "shut"].flatMap((repo) =>
          paths.map((p) => fill(p, repo, loginOf("alone"))),
        ),
        ...NAMES.flatMap((n) => paths.map((p) => fill(p, "open", loginOf(n)))),
        ...paths.map((p) => fill(p, "open", ORG)),
        ...[markOf("shut"), RUN, ORG].flatMap((q) => [
          `/api/v3/search/issues?q=${q}`,
          `/api/v3/search/repositories?q=${q}`,
          `/api/v3/search/users?q=${q}`,
        ]),
      ]),
    ];
  };

  const PAGES = [
    "/",
    `/${ORG}`,
    `/orgs/${ORG}/agents`,
    `/orgs/${ORG}/people`,
    ...[OPEN, QUIET, SHUT].flatMap((r) => [
      `/${r}`,
      `/${r}/agents`,
      `/${r}/issues`,
      `/${r}/issues/1`,
      `/${r}/pulls`,
      `/${r}/activity`,
    ]),
    ...NAMES.flatMap((n) => [
      `/${loginOf(n)}`,
      `/agents/${loginOf(n)}`,
      `/agents/${loginOf(n)}?tab=activity`,
      `/-/read/activity/${loginOf(n)}`,
    ]),
    `/search?q=${RUN}`,
    `/search?q=${RUN}&repo=${OPEN}`,
    "/-/read/events",
  ];

  /** Try each path as each stranger; `most` is what any may hold. Where one holds more, it's named. */
  const none = async (
    paths: readonly string[],
    most: readonly Name[],
  ): Promise<void> => {
    const found: string[] = [];
    for (const who of strangers)
      for (const path of paths) {
        const { text } = await ask(who, path);
        const held = heldIn(text).filter((n) => !most.includes(n));
        if (held.length > 0) found.push(`${who.name} ${path}: ${held.join()}`);
      }
    strictEqual(found.join("\n"), "");
  };

  /** Ask until every list holds no more than `most`: a shared copy may outlive a change by a little. */
  const settles = async (most: readonly Name[]): Promise<void> => {
    const end = Date.now() + SHARED_MS;
    for (;;)
      try {
        await none(LISTS, most);
        return;
      } catch (error) {
        if (Date.now() > end) throw error;
        await sleep(1000);
      }
  };

  const orgList = async (who: Who = NOBODY): Promise<Name[]> =>
    heldIn(
      (await ask(who, `/api/v3/orgs/${ORG}/agents/now?per_page=100`)).text,
    );
  const repoList = async (repo: string): Promise<Name[]> =>
    heldIn(
      (await ask(NOBODY, `/api/v3/repos/${repo}/agents/now?per_page=100`)).text,
    );

  /** Ask until a list holds exactly `names`. */
  const becomes = async (
    list: () => Promise<Name[]>,
    names: readonly Name[],
  ): Promise<void> => {
    const end = Date.now() + SHARED_MS;
    for (;;) {
      const held = await list();
      if (held.join() === names.join() || Date.now() > end)
        return deepStrictEqual(held, [...names]);
      await sleep(1000);
    }
  };

  before(async () => {
    const port = await servePort("");
    base = `http://127.0.0.1:${String(port)}`;
    const provider = await claimIdp(base, [ADMIN, OWNER, STRANGER]);
    idp = provider;
    const child = spawn(process.execPath, ["scripts/serve-system.ts"], {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: String(port),
        ADMIN_CLAIM: CODE,
        GITHOST_COUNT_SUBREQUESTS: "1",
        ...provider.env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    serve = child;
    let tail = "";
    createInterface({ input: child.stderr }).on("line", (l) => {
      tail = (tail + l + "\n").slice(-4000);
    });
    const up = await new Promise<boolean>((resolve) => {
      createInterface({ input: child.stdout }).on("line", (l) => {
        if (l.includes("ready")) resolve(true);
      });
      child.on("exit", () => {
        resolve(false);
      });
    });
    ok(up, "serve exited before ready:\n" + tail);

    const admin = await claimFirstAdminSession(base, CODE, ADMIN);
    const ada: Who = { name: ADMIN, token: admin.token, cookie: null };
    const person = async (login: string) => {
      await did(ada, "POST", "/api/v3/admin/users", { login });
      const link = await did(
        { name: ADMIN, token: admin.session, cookie: null },
        "POST",
        "/api/admin/signin/links",
        { login },
      );
      return signInByLink(base, String(field(link, "url")), login, login);
    };
    sam = { name: OWNER, token: (await person(OWNER)).token, cookie: null };
    const rex = await person(STRANGER);
    // These two ask for everything there is, one thing after another.
    for (const login of [OWNER, STRANGER])
      await did(
        { name: ADMIN, token: admin.session, cookie: null },
        "PATCH",
        `/api/admin/users/${login}/rate_limit`,
        { rate_limit: UNTHROTTLED },
      );
    strangers = [
      NOBODY,
      { name: "a stranger's token", token: rex.token, cookie: null },
      { name: "a stranger signed in", token: null, cookie: rex.session },
    ];

    await did(ada, "POST", "/api/v3/admin/organizations", { login: ORG });
    await did(ada, "PUT", `/api/v3/orgs/${ORG}/memberships/${OWNER}`, {
      role: "admin",
    });
    await did(sam, "PATCH", `/api/v3/user/memberships/orgs/${ORG}`, {
      state: "active",
    });
    for (const name of ["open", "quiet", "shut"]) {
      await did(sam, "POST", `/api/v3/orgs/${ORG}/repos`, {
        name,
        private: name === "shut",
        auto_init: true,
      });
      await did(sam, "POST", `/api/v3/repos/${ORG}/${name}/issues`, {
        title: `Work in ${name}`,
      });
    }
    for (const name of NAMES) {
      const made = await did(sam, "POST", `/api/v3/orgs/${ORG}/agents`, {
        name,
      });
      tokens.set(name, String(field(made, "token")));
      for (const repo of [OPEN, QUIET, SHUT])
        await did(
          sam,
          "PUT",
          `/api/v3/repos/${repo}/collaborators/${encodeURIComponent(loginOf(name))}`,
          { permission: "push" },
        );
    }
    const listed = await mcp(sam, "tools/list", {});
    const data = listed.text
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .at(-1);
    const all = field(
      JSON.parse(data === undefined ? listed.text : data.slice(5)),
      "result",
      "tools",
    );
    ok(Array.isArray(all) && all.length > 20, listed.text.slice(0, 300));
    tools = all.filter(
      (t: unknown) => field(t, "annotations", "readOnlyHint") === true,
    );
    for (const name of NAMES) await say(name);
  });

  after(async () => {
    const child = serve;
    if (child !== undefined && child.exitCode === null) {
      const exited = new Promise((r) => child.on("exit", r));
      child.kill("SIGTERM");
      await exited;
    }
    await idp?.close();
  });

  void it("shows none until an administrator chooses to", async () => {
    // They were said, and whoever answers for the agents reads them.
    const own = await ask(
      sam,
      `/api/v3/users/${ORG}/statuses/agents?per_page=100`,
    );
    deepStrictEqual(heldIn(own.text), [...NAMES]);
    await none([...LISTS, ...PAGES], []);
  });

  void it("shows then only what's about open work, on every surface", async () => {
    await show(OPEN, true);
    await becomes(() => repoList(OPEN), ["alone"]);
    await becomes(orgList, ["alone"]);
    // A member gets the same list as anyone.
    deepStrictEqual(await orgList(sam), ["alone"]);
    const holds = async (path: string): Promise<void> => {
      for (const who of strangers.slice(0, 2)) {
        const r = await ask(who, path);
        deepStrictEqual(heldIn(r.text), ["alone"], `${who.name} ${path}`);
      }
    };
    await sleep(6000); // Past any copy kept while it was off.
    for (const path of [
      ...LISTS.slice(0, 4),
      `/${OPEN}/agents`,
      `/api/v3/users/${encodeURIComponent(loginOf("alone"))}/statuses/newest`,
      `/agents/${loginOf("alone")}`,
    ])
      await holds(path);

    await none([...LISTS, ...PAGES], ["alone"]);
    // The routes, with a credential and with none: a cookie is how the pages are signed in to.
    const gets = everyGet();
    ok(gets.length > 400, String(gets.length));
    const found: string[] = [];
    const look = (who: Who, where: string, text: string): void => {
      const held = heldIn(text).filter((n) => n !== "alone");
      if (held.length > 0) found.push(`${who.name} ${where}: ${held.join()}`);
    };
    for (const who of strangers.slice(0, 2))
      for (const path of gets) look(who, path, (await ask(who, path)).text);
    const rex = strangers[1] ?? NOBODY;
    for (const tool of tools)
      for (const agent of NAMES) {
        const props = field(tool, "inputSchema", "properties") ?? {};
        const name = String(field(tool, "name"));
        const given = {
          agent: loginOf(agent),
          login: loginOf(agent),
          under: ORG,
          org: ORG,
          repo: agent === "within" ? SHUT : OPEN,
          number: 1,
          issue: 1,
          query: RUN,
          q: RUN,
        };
        const args = Object.fromEntries(
          Object.entries(given).filter(([k]) => k in Object(props)),
        );
        const r = await mcp(rex, "tools/call", { name, arguments: args });
        look(rex, `MCP ${name} ${JSON.stringify(args)}`, r.text);
      }
    for (const agent of NAMES) {
      const r = await ask(rex, "/api/graphql", "POST", {
        query:
          "query($a: String!, $q: String!) { user(login: $a) { login status { message } } search(query: $q, type: ISSUE, first: 20) { nodes { __typename ... on Issue { title body } } } }",
        variables: { a: loginOf(agent), q: RUN },
      });
      look(rex, `GraphQL ${agent}`, r.text);
    }
    strictEqual(found.join("\n"), "");
  });

  void it("costs about the same for a thousand readers as for one", async (t) => {
    const LISTS_READ = [
      `/api/v3/repos/${OPEN}/agents/now?per_page=100`,
      `/api/v3/orgs/${ORG}/agents/now?per_page=100`,
    ];
    const READERS = 1000;
    const TOGETHER = 20;
    await sleep(6000);
    const since = await traceNow(base);
    const began = Date.now();
    let next = 0;
    await Promise.all(
      Array.from({ length: TOGETHER }, async () => {
        while (next < READERS) {
          next++;
          for (const path of LISTS_READ) {
            const r = await ask(NOBODY, path);
            deepStrictEqual(heldIn(r.text), ["alone"], path);
          }
        }
      }),
    );
    const took = Date.now() - began;
    const uses = await readWindow(base, since);
    // One copy each 5 seconds, asked for by at most those reading at the moment it ran out.
    const copies = Math.floor(took / 5000) + 1;
    for (const [cls, path] of [
      ["RepoDomain", "/agents/now"],
      ["TenantDomain", "/statuses/shown"],
    ]) {
      const asked = uses.filter(
        (u) => u.class === cls && u.path?.split("?")[0] === path,
      ).length;
      t.diagnostic(
        `${String(READERS)} readers in ${String(took)} ms: ${String(cls)} asked ${String(asked)} times, ${String(copies)} copies`,
      );
      ok(asked > 0, `${String(cls)} was never counted`);
      ok(
        asked <= copies * TOGETHER,
        `${String(cls)} was asked ${String(asked)} times for ${String(READERS)} readers`,
      );
    }
  });

  void it("shows one that names two repositories only while both do", async () => {
    await show(QUIET, true);
    await becomes(() => repoList(OPEN), ["alone", "quiet"]);
    await becomes(orgList, ["alone", "quiet"]);
    await show(QUIET, false);
    await settles(["alone"]);
  });

  void it("never shows what was said about a repository while it was private", async () => {
    await did(sam, "PATCH", `/api/v3/repos/${SHUT}`, { private: false });
    await show(SHUT, true);
    await sleep(6000);
    deepStrictEqual(await repoList(OPEN), ["alone"]);
    deepStrictEqual(await repoList(SHUT), []);
    deepStrictEqual(await orgList(), ["alone"]);
    await none([...LISTS, ...PAGES], ["alone"]);
    // What's said of it from now on is anyone's.
    await say("within");
    await becomes(() => repoList(SHUT), ["within"]);
    await becomes(orgList, ["alone", "within"]);
  });

  void it("takes one away once it's removed, the repository made private, or the choice undone", async () => {
    await did(sam, "PATCH", `/api/v3/repos/${SHUT}`, { private: true });
    await settles(["alone"]);
    await did(
      sam,
      "DELETE",
      `/api/v3/users/${encodeURIComponent(loginOf("alone"))}/statuses/${String(said.get("alone"))}`,
    );
    await settles([]);
    await say("alone");
    await becomes(orgList, ["alone"]);
    await show(OPEN, false);
    await settles([]);
    await none(PAGES, []);
  });
});
