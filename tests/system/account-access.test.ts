// What anybody else reads or changes of a person's account, an organization, their agents and their private
// Projects, on the whole system with real credentials. tests/system/repository-access.test.ts does the same for a
// private repository.
//
// Everything made here holds one of two marks: what only its person (or its agents' chain) reads, and what every
// member of the organization reads. Then each of the API's routes outside repositories, and each page, is asked for
// by whoever shouldn't have it, with the ids of what's there, and no answer may hold a mark they may not read.
//
// The routes come from api's own table and the pages from their files, so one added later is held to this
// without anyone adding it here. A new kind of thing needs something marked: add it in `before`.
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { createInterface } from "node:readline";
import { after, before, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { API_ROUTES } from "../../apps/api/src/routes.ts";
import { sealValue } from "../../apps/web/src/lib/secrets/seal.ts";
import { TOKEN_PERMISSIONS } from "../../packages/lib/src/claims.ts";
import { UNTHROTTLED } from "../api/unthrottle.ts";
import { servePort } from "../port.ts";
import { joinComputer } from "../runner/join.ts";
import {
  claimFirstAdminSession,
  claimIdp,
  signInByLink,
} from "../signin/claim.ts";

const ROOT = join(import.meta.dirname, "../..");
const CODE = randomBytes(32).toString("base64url");
/** Administers the instance, and is in nothing else here. */
const ADMIN = "zoe";
const OWNER = "ada";
const MEMBER = "bob";
/** Was a member, and was removed. */
const FORMER = "cal";
const STRANGER = "rex";
const ORG = "guild";
const AGENT = OWNER + "/scout";
const ORG_AGENT = ORG + "/clerk";
const hex = randomBytes(6).toString("hex");
/** In what's only its person's, or the organization's owners'. No answer to anyone else holds it. */
const OWN = "ownmark" + hex;
/** In what every member of the organization reads, and nobody outside it. */
const INSIDE = "insmark" + hex;

function field(v: unknown, ...keys: readonly string[]): unknown {
  let at: unknown = v;
  for (const k of keys) {
    if (typeof at !== "object" || at === null) return undefined;
    at = Reflect.get(at, k);
  }
  return at;
}

/** Who asks: a token, a signed-in session's cookie, or neither (signed out). */
interface Who {
  readonly name: string;
  readonly token: string | null;
  readonly cookie?: string;
  /** The marks no answer to them may hold. */
  readonly never: readonly string[];
}

interface Answer {
  readonly status: number;
  readonly text: string;
  readonly location: string;
}

const NOBODY = [OWN, INSIDE] as const;
const isAdmins = (path: string): boolean => /^\/api\/(v3\/)?admin\//.test(path);
/** The routes outside repositories that a person or an agent asks. A runner's and a tunnel's take their own credential. */
const ROUTES = API_ROUTES.filter(
  (r) =>
    !/^\/api\/(v3\/)?repos\/:(owner|repo)\b/.test(r.path) &&
    !/^\/(acceptance|tunnels|api\/runner|api\/events)\b/.test(r.path),
);

void describe("what others reach of an account, an organization and their Projects", () => {
  let serve: ChildProcess | undefined;
  let idp: { close: () => Promise<unknown> } | undefined;
  let base = "";
  let ada: Who = { name: OWNER, token: null, never: [] };
  let adaPage: Who = ada;
  let bob: Who = { name: MEMBER, token: null, never: [OWN] };
  let bobPage: Who = bob;
  /** Each with no place in the organization, by token or signed out. */
  const outsiders: Who[] = [];
  const outsidersPages: Who[] = [];
  /** The owner's limited tokens: one that only sees, and one with every permission on one repository. */
  const limited: Who[] = [];
  /** The administrator's own limited token, with every permission. */
  let limitedAdmin: Who | undefined;
  /** What's there, by the route parameter that names it. */
  const ids = new Map<string, string>();
  /** A visitor's address, a new one each request: strangers are limited by address. */
  let address = 0;

  async function ask(
    who: Who,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Answer> {
    const signedOut = who.token === null && who.cookie === undefined;
    const once = (): Promise<Response> =>
      fetch(base + path, {
        method,
        redirect: "manual",
        headers: {
          ...(who.token === null
            ? {}
            : { Authorization: "Bearer " + who.token }),
          ...(who.cookie === undefined
            ? {}
            : { cookie: "githost_session=" + who.cookie }),
          ...(signedOut
            ? {
                "CF-Connecting-IP": `10.8.${String((++address >> 8) & 255)}.${String(address & 255)}`,
              }
            : {}),
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          ...(path === "/mcp"
            ? {
                Accept: "application/json, text/event-stream",
                "MCP-Protocol-Version": "2025-06-18",
              }
            : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    let res = await once();
    // A credential may ask only so often in ten seconds, and a fast machine does: wait as told.
    for (let i = 0; res.status === 429 && i < 5; i++) {
      await res.arrayBuffer();
      await sleep(1000 * Number(res.headers.get("retry-after") ?? "10"));
      res = await once();
    }
    ok(res.status !== 429, `${who.name} was limited: ${method} ${path}`);
    return {
      status: res.status,
      text: await res.text(),
      location: res.headers.get("location") ?? "",
    };
  }

  async function did(
    who: Who,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    const r = await ask(who, method, path, body);
    ok(
      r.status < 300,
      `${who.name} ${method} ${path}: ${String(r.status)} ${r.text.slice(0, 500)}`,
    );
    return r.text === "" ? null : (JSON.parse(r.text) as unknown);
  }

  async function graphql(who: Who, query: string, variables: unknown) {
    const answer = await did(who, "POST", "/api/graphql", { query, variables });
    strictEqual(field(answer, "errors"), undefined, JSON.stringify(answer));
    return field(answer, "data");
  }

  /** A route's path with what's there in it: the organization's things under /orgs/, else the person's. */
  function fill(path: string): string {
    const org = path.includes("/orgs/:org");
    const named = (p: string): string =>
      ids.get((org ? "org " : "own ") + p) ?? ids.get(p) ?? "1";
    return path
      .replace(/^(\/api\/accounts\/):login/, "$1" + OWNER)
      .replace(/:(\w+)(\([^)]*\))?/g, (_, p: string) =>
        encodeURIComponent(named(p)),
      )
      .replace(/\*\w+$/, "x");
  }

  /** What nobody else's request may change, as the owner reads it: without what reading or time moves. */
  async function held(): Promise<Readonly<Record<string, string>>> {
    const out: Record<string, string> = {};
    for (const r of ROUTES) {
      if (r.method !== "GET" || isAdmins(r.path)) continue;
      // What was done or said to them, which others may add to, and what follows a moment later.
      if (
        /rate_limit|transcript|\/events|notifications|\/search\/|\/home\b|user\/spend|timeline|messages/.test(
          r.path,
        )
      )
        continue;
      const path = fill(r.path);
      const a = await ask(ada, "GET", path);
      // A delivery that failed is tried again by itself: one asked for is a redelivery, or has a new guid.
      if (r.path.endsWith("/deliveries")) {
        const sent: unknown = JSON.parse(a.text);
        ok(Array.isArray(sent), a.text);
        out[path] = [
          ...new Set(
            sent.map(
              (d) =>
                String(field(d, "guid")) + " " + String(field(d, "redelivery")),
            ),
          ),
        ]
          .sort()
          .join(", ");
        continue;
      }
      out[path] =
        `${String(a.status)} ` +
        a.text.replace(
          /"(last_\w+|\w*seen\w*|request_id|updated_at|\w*_at|expires\w*|as_of|now|age\w*|\w*key_id|key)":("[^"]*"|[\d.]+|null)/g,
          "",
        );
    }
    return out;
  }

  before(async () => {
    const port = await servePort("");
    base = `http://127.0.0.1:${String(port)}`;
    const people = [ADMIN, OWNER, MEMBER, FORMER, STRANGER];
    const provider = await claimIdp(base, people);
    idp = provider;
    const child = spawn(process.execPath, ["scripts/serve-system.ts"], {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: String(port),
        ADMIN_CLAIM: CODE,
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
    const zoe: Who = { name: ADMIN, token: admin.token, never: [] };
    const person = async (
      login: string,
      never: readonly string[],
    ): Promise<{ readonly api: Who; readonly page: Who; session: string }> => {
      await did(zoe, "POST", "/api/v3/admin/users", { login });
      const link = await did(
        { ...zoe, token: admin.session },
        "POST",
        "/api/admin/signin/links",
        {
          login,
        },
      );
      const made = await signInByLink(
        base,
        String(field(link, "url")),
        login,
        login,
      );
      await did(zoe, "PATCH", `/api/admin/users/${login}/rate_limit`, {
        rate_limit: UNTHROTTLED,
      });
      return {
        api: { name: login, token: made.token, never },
        page: { name: login, token: null, cookie: made.session, never },
        session: made.session,
      };
    };
    const owner = await person(OWNER, []);
    ada = owner.api;
    adaPage = owner.page;
    const member = await person(MEMBER, [OWN]);
    bob = member.api;
    bobPage = member.page;
    const former = await person(FORMER, NOBODY);
    const stranger = await person(STRANGER, NOBODY);

    // The person's own: a private repository to work in, an agent with work, a computer, a token, secrets, a Project.
    await did(ada, "POST", "/api/v3/user/repos", {
      name: "den",
      private: true,
      description: OWN,
    });
    ids.set("owner", OWNER);
    ids.set("repo", "den");
    ids.set("username", OWNER);
    ids.set("login", AGENT);
    ids.set("agent", AGENT);
    ids.set("name", "scout");
    ids.set("org", ORG);
    ids.set(
      "account_id",
      String(field(await did(ada, "GET", "/api/v3/user"), "id")),
    );
    ids.set("user_id", ids.get("account_id") ?? "");
    const den = String(
      field(await did(ada, "GET", `/api/v3/repos/${OWNER}/den`), "id"),
    );
    ids.set("id", den);
    ids.set("repository_id", den);
    const issue = await did(ada, "POST", `/api/v3/repos/${OWNER}/den/issues`, {
      title: OWN + " issue",
      body: OWN,
    });
    const agentOf = async (
      login: string,
      path: string,
      repository: string,
      mark: string,
    ): Promise<Who> => {
      const made = await did(ada, "POST", path, {
        name: login.slice(login.indexOf("/") + 1),
      });
      const at = encodeURIComponent(login);
      await did(ada, "PUT", `/api/v3/repos/${repository}/collaborators/${at}`, {
        permission: "push",
      });
      await did(ada, "PUT", `/api/v3/users/${at}/goal`, {
        sentence: mark + " goal",
        body: mark + " brief",
      });
      await did(ada, "POST", `/api/v3/users/${at}/messages`, {
        text: mark + " message",
      });
      const who: Who = {
        name: login,
        token: String(field(made, "token")),
        never: [],
      };
      await did(who, "POST", "/api/v3/user/statuses", {
        text: `${mark} status on ${repository}#1`,
      });
      return who;
    };
    await agentOf(AGENT, "/api/v3/user/agents", `${OWNER}/den`, OWN);
    const seal = async (
      at: string,
      name: string,
      more: Readonly<Record<string, unknown>> = {},
    ): Promise<void> => {
      const key = await did(ada, "GET", at + "/public-key");
      await did(ada, "PUT", `${at}/${name}`, {
        encrypted_value: sealValue(OWN, String(field(key, "key"))),
        key_id: field(key, "key_id"),
        ...more,
      });
    };
    const secret = (OWN + "_SECRET").toUpperCase();
    ids.set("secret_name", secret);
    await seal("/api/v3/user/codespaces/secrets", secret);
    await did(ada, "POST", `/api/accounts/${OWNER}/keys`, {
      name: secret,
      value: OWN,
      about: OWN + " about",
      where: {
        hosts: ["api.example.com"],
        headers: [{ header: "authorization", how: "bearer" }],
        calls: null,
      },
      agents: [AGENT],
    });
    const token = await did(
      { ...ada, token: owner.session },
      "POST",
      "/api/v3/user/tokens",
      {
        name: OWN + " token",
        permissions: { contents: "read" },
        repositories: [`${OWNER}/den`],
      },
    );
    ids.set("token_id", String(field(token, "id")));
    const computer = await joinComputer(base, {
      session: owner.session,
      name: OWN + "-laptop",
    });
    ids.set("own runner_id", computer.id);
    const project = async (
      ownerId: unknown,
      path: string,
      mark: string,
    ): Promise<string> => {
      const made = field(
        await graphql(
          ada,
          "mutation($o: ID!, $t: String!) { createProjectV2(input: { ownerId: $o, title: $t }) { projectV2 { id number } } }",
          { o: ownerId, t: mark + " project" },
        ),
        "createProjectV2",
        "projectV2",
      );
      await graphql(
        ada,
        "mutation($p: ID!, $t: String!) { addProjectV2DraftIssue(input: { projectId: $p, title: $t }) { projectItem { id } } }",
        { p: field(made, "id"), t: mark + " draft" },
      );
      const number = String(field(made, "number"));
      const items = await did(ada, "GET", `${path}/projectsV2/${number}/items`);
      ids.set(
        (path.includes("/orgs/") ? "org" : "own") + " item_id",
        String(field(items, "0", "id")),
      );
      ids.set("node of " + path, String(field(made, "id")));
      return number;
    };
    const viewer = await graphql(ada, "{ viewer { id } }", {});
    ids.set(
      "own project_number",
      await project(
        field(viewer, "viewer", "id"),
        `/api/v3/users/${OWNER}`,
        OWN,
      ),
    );

    // The organization: what its members read holds one mark, what only its owners do the other.
    await did(ada, "POST", "/api/v3/admin/organizations", { login: ORG });
    await did(ada, "PATCH", `/api/v3/orgs/${ORG}`, {
      default_repository_permission: "read",
    });
    await did(ada, "POST", `/api/v3/orgs/${ORG}/repos`, {
      name: "vault",
      private: true,
      description: INSIDE,
    });
    await did(ada, "POST", `/api/v3/repos/${ORG}/vault/issues`, {
      title: INSIDE + " issue",
      body: INSIDE,
    });
    for (const who of [bob, former.api]) {
      await did(ada, "PUT", `/api/v3/orgs/${ORG}/memberships/${who.name}`, {
        role: "member",
      });
      await did(who, "PATCH", `/api/v3/user/memberships/orgs/${ORG}`, {
        state: "active",
      });
    }
    const orgs = `/api/v3/orgs/${ORG}`;
    await did(ada, "POST", `${orgs}/teams`, {
      name: INSIDE,
      description: INSIDE,
    });
    ids.set("team_slug", INSIDE);
    await did(ada, "PUT", `${orgs}/teams/${INSIDE}/memberships/${FORMER}`, {
      role: "member",
    });
    await did(ada, "PUT", `${orgs}/teams/${INSIDE}/repos/${ORG}/vault`, {
      permission: "push",
    });
    const hook = await did(ada, "POST", `${orgs}/hooks`, {
      name: "web",
      config: { url: `https://example.com/${OWN}` },
      events: ["push"],
    });
    ids.set("hook_id", String(field(hook, "id")));
    for (const at of ["codespaces", "actions"])
      await seal(`${orgs}/${at}/secrets`, secret, { visibility: "all" });
    await did(ada, "POST", `${orgs}/actions/variables`, {
      name: secret,
      value: OWN,
      visibility: "all",
    });
    ids.set("org name", secret);
    ids.set(
      "org runner_id",
      (
        await joinComputer(base, {
          session: owner.session,
          org: ORG,
          name: INSIDE + "-server",
        })
      ).id,
    );
    const orgNode = await graphql(
      ada,
      "query($l: String!) { organization(login: $l) { id } }",
      {
        l: ORG,
      },
    );
    ids.set(
      "org project_number",
      await project(field(orgNode, "organization", "id"), orgs, INSIDE),
    );
    await agentOf(ORG_AGENT, `${orgs}/agents`, `${ORG}/vault`, INSIDE);
    ids.set("issue node", String(field(issue, "node_id")));

    // One leaves, having had all a member has.
    ok(
      (
        await ask(former.api, "GET", `/api/v3/repos/${ORG}/vault`)
      ).text.includes(INSIDE),
    );
    await did(ada, "DELETE", `${orgs}/members/${FORMER}`);
    // An agent of somebody else's, which works in a repository of its own person's.
    await did(stranger.api, "POST", "/api/v3/user/repos", {
      name: "shed",
      private: true,
    });
    const bot = await did(stranger.api, "POST", "/api/v3/user/agents", {
      name: "sniff",
    });
    await did(
      zoe,
      "PATCH",
      `/api/admin/users/${encodeURIComponent(STRANGER + "/sniff")}/rate_limit`,
      { rate_limit: UNTHROTTLED },
    );
    const narrow = async (
      session: string,
      name: string,
      permissions: Readonly<Record<string, string>>,
      repositories: "all" | readonly string[],
    ): Promise<Who> => ({
      name,
      token: String(
        field(
          await did(
            { name, token: session, never: [] },
            "POST",
            "/api/v3/user/tokens",
            { name, permissions, repositories },
          ),
          "token",
        ),
      ),
      never: [],
    });
    const everything = Object.fromEntries(
      TOKEN_PERMISSIONS.map((p) => [p, p === "metadata" ? "read" : "write"]),
    );
    limited.push(
      await narrow(owner.session, "sees", { metadata: "read" }, "all"),
      await narrow(owner.session, "one", everything, [`${OWNER}/den`]),
    );
    limitedAdmin = await narrow(admin.session, "admins", everything, "all");
    outsiders.push(
      { name: "a visitor", token: null, never: NOBODY },
      { ...stranger.api, name: "a stranger" },
      { ...former.api, name: "a former member" },
      {
        name: "a stranger's agent",
        token: String(field(bot, "token")),
        never: NOBODY,
      },
    );
    outsidersPages.push(
      { name: "a visitor", token: null, never: NOBODY },
      { ...stranger.page, name: "a stranger" },
      { ...former.page, name: "a former member" },
    );
  });

  after(async () => {
    if (serve !== undefined && serve.exitCode === null) {
      const child = serve;
      const exited = new Promise((r) => child.on("exit", r));
      child.kill("SIGTERM");
      await exited;
    }
    await idp?.close();
  });

  const tells = (who: Who, what: string, a: Answer): string | undefined => {
    // An answer may say back the address it was asked by, as sign-in's `next` does.
    const asked = what.slice(what.indexOf("/"));
    const said = (a.location + "\n" + a.text)
      .replaceAll(encodeURIComponent(asked), "")
      .replaceAll(asked, "");
    const mark = who.never.find((m) => said.toLowerCase().includes(m));
    if (mark === undefined) return undefined;
    const at = said.toLowerCase().indexOf(mark);
    return `${who.name}: ${what}: ${String(a.status)} …${said.slice(Math.max(0, at - 160), at + 80)}`;
  };

  void it("answers nobody else with a word of it, on every route", async (t) => {
    const told: string[] = [];
    let holding = 0;
    const gets = ROUTES.filter((r) => r.method === "GET" && !isAdmins(r.path));
    const silent: string[] = [];
    // A search is asked for each mark, or it has nothing to answer with.
    const paths = gets.flatMap((r) =>
      /\/search\/(?!index)/.test(r.path)
        ? NOBODY.map((m) => `${fill(r.path)}?q=${m}`)
        : [fill(r.path)],
    );
    await each(paths, async (path) => {
      const own = await ask(ada, "GET", path);
      if (NOBODY.some((m) => own.text.toLowerCase().includes(m))) holding++;
      else silent.push(`${path} ${String(own.status)}`);
      for (const who of [...outsiders, bob]) {
        const said = tells(who, "GET " + path, await ask(who, "GET", path));
        if (said !== undefined) told.push(said);
      }
    });
    t.diagnostic(
      `${String(holding)} of ${String(paths.length)} answers hold a mark for their owner; not: ${silent.join(", ")}`,
    );
    ok(told.length === 0, told.join("\n"));
    // What's asked for is there to be told: a walk of empty answers proves nothing.
    ok(holding > 40, `only ${String(holding)} answers held anything`);
  });

  void it("shows a limited token what it was given, and no more", async () => {
    const [sees, one] = limited;
    ok(sees !== undefined && one !== undefined);
    const gets = ROUTES.filter((r) => r.method === "GET" && !isAdmins(r.path));
    /** The routes that told `who` something of `mark`'s. */
    const toldOf = async (who: Who, mark: string): Promise<string[]> => {
      const out: string[] = [];
      await each(gets, async (r) => {
        const search = /\/search\/(?!index)/.test(r.path);
        const path = fill(r.path) + (search ? "?q=" + mark : "");
        const a = await ask(who, "GET", path);
        if (a.status < 300 && a.text.toLowerCase().includes(mark))
          out.push(r.path.replace(/^\/api\/v3/, ""));
      });
      return out.sort();
    };
    // With `metadata: read` alone: the names of repositories, teams and computers, and of nothing inside them.
    const NAMES = ["/orgs/:org/runners", "/orgs/:org/runners/:runner_id"];
    deepStrictEqual(await toldOf(sees, INSIDE), [
      "/orgs/:org/repos",
      ...NAMES,
      "/orgs/:org/teams",
      "/orgs/:org/teams/:team_slug",
      "/search/repositories",
      "/user/repos",
    ]);
    deepStrictEqual(await toldOf(sees, OWN), [
      "/repositories/:id",
      "/search/repositories",
      "/user/repos",
      "/user/runners",
      "/user/runners/:runner_id",
      "/users/:username/repos",
    ]);
    // With every permission on one repository: nothing of the organization's repositories or its agents.
    const ofOthers = await toldOf(one, INSIDE);
    deepStrictEqual(
      ofOthers.filter(
        (p) => !/^\/orgs\/:org\/(projectsV2|teams|runners)\b/.test(p),
      ),
      [],
    );
  });

  void it("takes no change from a limited token beyond what it was given", async () => {
    const before = await held();
    const writes = ROUTES.filter(
      (r) => r.method !== "GET" && !isAdmins(r.path),
    );
    const [sees, one] = limited;
    ok(sees !== undefined && one !== undefined);
    const took: string[] = [];
    // `sees` holds no write at all, so nothing but its own notifications may answer a change that would stand.
    await each(writes, async (r) => {
      const a = await ask(
        sees,
        r.method,
        fill(r.path),
        bodyFor(r.method, r.path),
      );
      if (a.status < 300 && !/\/(notifications|graphql)\b/.test(r.path))
        took.push(
          `${r.method} ${r.path}: ${String(a.status)} ${a.text.slice(0, 200)}`,
        );
    });
    deepStrictEqual(took, []);
    // `one` may write its repository, which these routes aren't about.
    await each(writes, async (r) => {
      await ask(one, r.method, fill(r.path), bodyFor(r.method, r.path));
    });
    deepStrictEqual(await held(), before);
  });

  void it("takes nobody else's change to it, on every route", async (t) => {
    const before = await held();
    const told: string[] = [];
    let asked = 0;
    const writes = ROUTES.filter(
      (r) =>
        r.method !== "GET" &&
        !isAdmins(r.path) &&
        // Theirs alone, by whoever asks: nothing in the path is anybody's.
        r.path.includes(":"),
    );
    for (const who of outsiders)
      await each(writes, async (r) => {
        const path = fill(r.path);
        for (const body of [{}, bodyFor(r.method, r.path)]) {
          const a = await ask(who, r.method, path, body);
          asked++;
          const said = tells(who, `${r.method} ${path}`, a);
          if (said !== undefined) told.push(said);
        }
      });
    t.diagnostic(`${String(asked)} asked`);
    ok(told.length === 0, told.join("\n"));
    deepStrictEqual(await held(), before);
  });

  void it("lets nobody but an administrator use an administrator's route", async () => {
    const let_in: string[] = [];
    await each(
      // Anybody signed in makes an organization, on GitHub Enterprise's path for it.
      API_ROUTES.filter(
        (r) => isAdmins(r.path) && !r.path.endsWith("/admin/organizations"),
      ),
      async (r) => {
        const path = fill(r.path);
        ok(limitedAdmin !== undefined);
        for (const who of [...outsiders, bob, ada, limitedAdmin]) {
          // A person makes their own full token there, with one of theirs (auth's mint-authority.test.ts).
          if (who === ada && r.path.endsWith("/authorizations")) continue;
          const a = await ask(
            who,
            r.method,
            path,
            r.method === "GET" ? undefined : bodyFor(r.method, r.path),
          );
          if (![401, 403, 404].includes(a.status))
            let_in.push(
              `${who.name}: ${r.method} ${path}: ${String(a.status)} ${a.text.slice(0, 200)}`,
            );
        }
      },
    );
    ok(let_in.length === 0, let_in.join("\n"));
  });

  void it("shows nobody else a word of it on a page", async (t) => {
    const dir = join(ROOT, "apps/web/src/pages");
    const files: string[] = [];
    const walk = (at: string): void => {
      for (const f of readdirSync(at)) {
        const p = join(at, f);
        if (statSync(p).isDirectory()) walk(p);
        else files.push(relative(dir, p));
      }
    };
    walk(dir);
    const pages = files
      .filter((f) => !/^(\[owner\]|docs|changelog|login)\b/.test(f))
      .filter((f) => !f.startsWith("[owner]"))
      .map((f) => {
        const org = f.startsWith("orgs/");
        return (
          "/" +
          f
            .replace(/\.(astro|ts)$/, "")
            .replace(/(^|\/)index$/, "")
            .replace(/\[org\]/g, ORG)
            .replace(/\[(user|owner)\]/g, OWNER)
            .replace(/\[(agent|login)\]/g, AGENT)
            .replace(/\[name\]/g, "scout")
            .replace(/\[(team|slug)\]/g, INSIDE)
            .replace(
              /projects\/\[n\]/g,
              "projects/" +
                (ids.get((org ? "org" : "own") + " project_number") ?? "1"),
            )
            .replace(
              /runners\/\[\w+\]/g,
              "runners/" +
                (ids.get((org ? "org" : "own") + " runner_id") ?? "1"),
            )
            .replace(
              /tokens\/\[\w+\]/g,
              "tokens/" + (ids.get("token_id") ?? "1"),
            )
            .replace(/\[(\.\.\.)?\w+\]/g, "1")
        );
      });
    // An agent's own page and its owner's sit under [owner], beside repositories.
    pages.push(`/${OWNER}`, `/${AGENT}`, `/${ORG}`, `/${ORG_AGENT}`);
    const told: string[] = [];
    let holding = 0;
    await each([...new Set(pages)], async (path) => {
      const own = await ask(adaPage, "GET", path);
      if (NOBODY.some((m) => own.text.toLowerCase().includes(m))) holding++;
      for (const who of [...outsidersPages, bobPage]) {
        const said = tells(who, path, await ask(who, "GET", path));
        if (said !== undefined) told.push(said);
      }
    });
    t.diagnostic(
      `${String(holding)} of ${String(pages.length)} pages hold a mark for their owner`,
    );
    ok(told.length === 0, told.join("\n"));
    ok(holding > 15, `only ${String(holding)} pages held anything`);
  });

  void it("tells nobody else a word of it over MCP or GraphQL", async (t) => {
    const calls: readonly (readonly [string, Record<string, unknown>])[] = [
      AGENT,
      ORG_AGENT,
    ]
      .flatMap((agent): [string, Record<string, unknown>][] => [
        ["agent", { agent }],
        ["statuses", { agent }],
        ["statuses", { under: agent }],
        ["timeline", { login: agent }],
        ["timeline", { agent }],
        ["transcript", { agent }],
        ["budget", { agent }],
        ["agents", { under: agent }],
      ])
      .concat([
        ["agents", { org: ORG }],
        ["statuses", { under: OWNER }],
        ["projects", { owner: OWNER }],
        ["projects", { owner: ORG }],
        [
          "project_view",
          { owner: OWNER, number: Number(ids.get("own project_number")) },
        ],
        [
          "project_view",
          { owner: ORG, number: Number(ids.get("org project_number")) },
        ],
        ["search", { query: OWN.slice(0, 7) }],
        ["search", { query: INSIDE.slice(0, 7) }],
        ["repos", {}],
        ["notifications", { all: true }],
      ]);
    const query = `query($p: ID!, $q: ID!, $i: ID!) {
      user(login: "${OWNER}") { projectsV2(first: 5) { nodes { title } } }
      organization(login: "${ORG}") { projectsV2(first: 5) { nodes { title } } }
      a: node(id: $p) { ... on ProjectV2 { title items(first: 5) { nodes { id } } } }
      b: node(id: $q) { ... on ProjectV2 { title } }
      c: node(id: $i) { ... on Issue { title } }
    }`;
    const variables = {
      p: ids.get(`node of /api/v3/users/${OWNER}`),
      q: ids.get(`node of /api/v3/orgs/${ORG}`),
      i: ids.get("issue node"),
    };
    const told: string[] = [];
    let holding = 0;
    const told_by = async (who: Who): Promise<void> => {
      for (const [name, args] of calls) {
        const a = await ask(who, "POST", "/mcp", {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        });
        if (who === ada) {
          if (NOBODY.some((m) => a.text.includes(m))) holding++;
          continue;
        }
        const said = tells(who, `${name} ${JSON.stringify(args)}`, a);
        if (said !== undefined) told.push(said);
      }
      const a = await ask(who, "POST", "/api/graphql", { query, variables });
      if (who === ada)
        ok(a.text.includes(OWN) && a.text.includes(INSIDE), a.text);
      const said = tells(who, "graphql", a);
      if (said !== undefined) told.push(said);
    };
    await each([ada, bob, ...outsiders], told_by);
    t.diagnostic(
      `${String(holding)} of ${String(calls.length)} tools hold a mark for their owner`,
    );
    ok(told.length === 0, told.join("\n"));
    ok(holding > 8, `only ${String(holding)} tools held anything`);
  });
});

/** A body each write would act on, from someone who may: one its route refuses first proves nothing of who asks. */
function bodyFor(method: string, path: string): unknown {
  const at = path.replace(/^\/api\/(v3\/)?/, "/");
  for (const [m, pattern, body] of BODIES)
    if (m === method && pattern.test(at)) return body;
  return { name: "taken", title: "taken", text: "taken" };
}

const BODIES: readonly (readonly [string, RegExp, unknown])[] = [
  ["POST", /admin\/signin\/links$/, { login: OWNER }],
  ["PUT", /admin\/signin$/, { join: "open" }],
  ["POST", /admin\/signin\/invites$/, { email: "taken@example.com" }],
  ["POST", /admin\/users$/, { login: "taken" }],
  ["PUT", /\/goal$/, { sentence: "taken" }],
  ["PUT", /\/budget$/, { budget_usd: 1 }],
  ["POST", /\/budget$/, { amount_usd: 1, key: "k" }],
  ["PUT", /\/bio$/, { bio: "taken" }],
  ["PUT", /\/suspended$/, { reason: "taken" }],
  ["PUT", /\/model$/, { model: null }],
  ["PUT", /\/may_start$/, { may_start: true }],
  ["POST", /\/reassign$/, { to: STRANGER }],
  ["POST", /\/repositories$/, { repositories: [ORG + "/vault"], role: "read" }],
  ["PUT", /memberships\/:username$/, { role: "maintainer" }],
  ["PATCH", /user\/memberships/, { state: "active" }],
  ["PUT", /teams\/.*\/repos/, { permission: "admin" }],
  ["PATCH", /^\/orgs\/:org$/, { description: "taken" }],
  ["PUT", /machine-time$/, { limit_usd: 1 }],
  [
    "POST",
    /\/hooks$/,
    {
      name: "web",
      config: { url: "https://example.com/taken" },
      events: ["push"],
    },
  ],
  ["PATCH", /\/hooks\/:hook_id$/, { active: false }],
  ["PATCH", /\/config$/, { url: "https://example.com/taken" }],
  ["POST", /variables$/, { name: "TAKEN", value: "x", visibility: "all" }],
  ["PATCH", /variables\/:name$/, { value: "taken" }],
  ["PUT", /\/repositories$/, { selected_repository_ids: [] }],
  ["PUT", /codespaces\/access$/, { visibility: "disabled" }],
  ["PUT", /\/allowed\/:login$/, {}],
  ["PATCH", /\/runners\/:runner_id$/, { name: "taken", capacity: 1 }],
  ["POST", /\/drafts$/, { title: "taken" }],
  ["POST", /\/items$/, { type: "Issue", owner: OWNER, repo: "den", number: 1 }],
  ["PATCH", /\/items\/:item_id$/, { archived: true }],
  ["POST", /\/fields$/, { name: "taken", data_type: "text" }],
  ["POST", /\/views$/, { name: "taken", layout: "table" }],
  ["PATCH", /\/views\/:view_number$/, { name: "taken" }],
  ["PATCH", /\/tokens\/:token_id$/, { name: "taken" }],
  ["POST", /\/tokens$/, { name: "taken" }],
  ["PUT", /\/keys\/:name$/, { about: "taken" }],
  [
    "POST",
    /\/keys$/,
    {
      name: "TAKEN",
      value: "x",
      where: { hosts: ["example.com"], headers: [], calls: null },
    },
  ],
  ["POST", /\/repos$/, { name: "taken", private: true }],
  ["POST", /\/teams$/, { name: "taken" }],
  ["PATCH", /\/teams\/:team_slug$/, { name: "taken" }],
  ["PATCH", /\/repository_invitations/, {}],
];

/** `one` of each item, four at a time. */
async function each<T>(
  items: readonly T[],
  one: (item: T) => Promise<void>,
): Promise<void> {
  const left = items.values();
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      for (const item of left) await one(item);
    }),
  );
}
