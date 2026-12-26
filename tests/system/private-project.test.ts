// What a private Project's name reaches, on the whole system with real credentials: nobody who may not open the
// Project reads its title, or learns that its number names one, from any page that is about it or that goes back
// to it. The Project answers for itself (apps/repo/src/projects/projects-ops.ts roleOf); a page that takes a title
// from the directory without asking it would pass every test of the Project's own.
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, describe, it } from "node:test";
import { servePort } from "../port.ts";
import {
  claimFirstAdminSession,
  claimIdp,
  signInByLink,
} from "../signin/claim.ts";

const ROOT = join(import.meta.dirname, "../..");
const CODE = randomBytes(32).toString("base64url");
const ADMIN = "zoe";
const OWNER = "ada";
const STRANGER = "rex";
const TITLE = "Titlemark" + randomBytes(6).toString("hex");
/** A number no Project of theirs has. */
const NONE = "99";

function field(v: unknown, ...keys: readonly string[]): unknown {
  let at: unknown = v;
  for (const k of keys) {
    if (typeof at !== "object" || at === null) return undefined;
    at = Reflect.get(at, k);
  }
  return at;
}

interface Person {
  readonly login: string;
  readonly token: string;
  readonly session: string;
}

interface Answer {
  readonly status: number;
  readonly text: string;
  readonly location: string;
}

void describe("a private Project, to whoever may not open it", () => {
  let serve: ChildProcess | undefined;
  let idp: { close: () => Promise<unknown> } | undefined;
  let base = "";
  const people = new Map<string, Person>();
  let own = "";

  const person = (login: string): Person => {
    const p = people.get(login);
    ok(p !== undefined, login);
    return p;
  };

  async function send(
    headers: Readonly<Record<string, string>>,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Answer> {
    const form = body instanceof URLSearchParams;
    const res = await fetch(base + path, {
      method,
      redirect: "manual",
      headers: {
        ...headers,
        ...(body === undefined || form
          ? {}
          : { "Content-Type": "application/json" }),
      },
      ...(body === undefined
        ? {}
        : { body: form ? body : JSON.stringify(body) }),
    });
    return {
      status: res.status,
      text: await res.text(),
      location: res.headers.get("location") ?? "",
    };
  }

  const api = (token: string, method: string, path: string, body?: unknown) =>
    send({ Authorization: "Bearer " + token }, method, path, body);
  /** A page as they see it, signed in; a form posted when there's a body. */
  const page = (login: string, path: string, body?: URLSearchParams) =>
    send(
      { cookie: "githost_session=" + person(login).session, origin: base },
      body === undefined ? "GET" : "POST",
      path,
      body,
    );

  async function did(
    token: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    const r = await api(token, method, path, body);
    ok(
      r.status < 300,
      `${method} ${path}: ${String(r.status)} ${r.text.slice(0, 500)}`,
    );
    return r.text === "" ? null : (JSON.parse(r.text) as unknown);
  }

  async function graphql(query: string, variables: unknown): Promise<unknown> {
    const answer = await did(person(OWNER).token, "POST", "/api/graphql", {
      query,
      variables,
    });
    strictEqual(field(answer, "errors"), undefined, JSON.stringify(answer));
    return field(answer, "data");
  }

  /** A private Project of `ownerId`'s with one repository linked: its number. */
  async function project(ownerId: unknown, repo: unknown): Promise<string> {
    const made = field(
      await graphql(
        "mutation($o: ID!, $t: String!) { createProjectV2(input: { ownerId: $o, title: $t }) { projectV2 { id number } } }",
        { o: ownerId, t: TITLE },
      ),
      "createProjectV2",
      "projectV2",
    );
    await graphql(
      "mutation($p: ID!, $r: ID!) { linkProjectV2ToRepository(input: { projectId: $p, repositoryId: $r }) { clientMutationId } }",
      { p: field(made, "id"), r: repo },
    );
    return String(field(made, "number"));
  }

  before(async () => {
    const port = await servePort("");
    base = `http://127.0.0.1:${String(port)}`;
    const logins = [ADMIN, OWNER, STRANGER];
    const provider = await claimIdp(base, logins);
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
    for (const login of [OWNER, STRANGER]) {
      await did(admin.token, "POST", "/api/v3/admin/users", { login });
      const link = await did(admin.session, "POST", "/api/admin/signin/links", {
        login,
      });
      const made = await signInByLink(
        base,
        String(field(link, "url")),
        login,
        login,
      );
      people.set(login, { login, token: made.token, session: made.session });
    }
    const ada = person(OWNER).token;
    // The stranger works in one of the owner's repositories, which the Project is linked to.
    const shared = await did(ada, "POST", "/api/v3/user/repos", {
      name: "shared",
      private: true,
    });
    const asked = await did(
      ada,
      "PUT",
      `/api/v3/repos/${OWNER}/shared/collaborators/${STRANGER}`,
      { permission: "push" },
    );
    await did(
      person(STRANGER).token,
      "PATCH",
      `/api/v3/user/repository_invitations/${String(field(asked, "id"))}`,
    );
    const viewer = await graphql("{ viewer { id } }", {});
    own = await project(
      field(viewer, "viewer", "id"),
      field(shared, "node_id"),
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

  /** Each page that's about a Project, or goes back to one, by its number. */
  const pagesOf = (owner: string, n: string): readonly string[] => {
    const at = `/${owner}/projects/${n}`;
    const back = encodeURIComponent(`${at}/views/1`);
    return [
      at,
      `${at}/settings`,
      `${at}/settings/access`,
      `${at}/updates`,
      `${at}/archive`,
      `${at}/insights`,
      `${at}/workflows`,
      `${at}/views/1`,
      `${at}/views/1/export`,
      `${at}/views/1/add`,
      `${at}/views/1/add?repo=${OWNER}%2Fshared`,
      `${at}/views/1/new`,
      `${at}/views/1/new?choose=1`,
      `${at}/views/1/new?in=${OWNER}%2Fshared`,
      `/${OWNER}/shared/issues/new?back=${back}`,
      `/${OWNER}/shared/issues/new?back=${back}&v=1:x&field=1`,
    ];
  };

  void it("is as one that isn't there on every page about it, or that goes back to it", async () => {
    const theirs = pagesOf(`users/${OWNER}`, own);
    const missing = pagesOf(`users/${OWNER}`, NONE);
    const wrong: string[] = [];
    for (const [i, path] of theirs.entries()) {
      const none = await page(STRANGER, missing[i] ?? "");
      const there = await page(STRANGER, path);
      if ((there.location + there.text).includes(TITLE))
        wrong.push(`${path} gives the title away`);
      const said = there.location.replace(
        `projects/${own}`,
        `projects/${NONE}`,
      );
      if (there.status !== none.status || said !== none.location)
        wrong.push(
          `${path}: ${String(there.status)} ${there.location}, and ${String(none.status)} ${none.location} for no Project`,
        );
    }
    deepStrictEqual(wrong, []);
    const mine = await page(
      OWNER,
      `/users/${OWNER}/projects/${own}/views/1/new?choose=1`,
    );
    ok(mine.text.includes(TITLE), "the owner's own page doesn't name it");
    const from = await page(
      OWNER,
      theirs.find((p) => p.includes("issues/new")) ?? "",
    );
    ok(
      from.text.includes(TITLE),
      "New issue doesn't name the Project it's for",
    );
  });

  void it("opens an issue as if no Project was asked for", async () => {
    const opened = await page(
      STRANGER,
      `/${OWNER}/shared/issues/new`,
      new URLSearchParams({
        title: "Fence",
        back: `/users/${OWNER}/projects/${own}/views/1`,
      }),
    );
    strictEqual(opened.status, 303, opened.text.slice(0, 500));
    strictEqual(opened.location, `/${OWNER}/shared/issues/1?done=`);
  });
});
