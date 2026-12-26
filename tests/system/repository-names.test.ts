// A form on a page that names a repository answers one the sender can't read as one that isn't there, whatever else is
// wrong with what was sent and whoever sends it: otherwise anybody signed in learns which private names exist, a name at
// a time. repository-access.test.ts holds the same for the API, git and the pages that are read.
//
// Each form goes twice, naming a private repository and one nobody has, and the two answers have to be the same. It's
// sent by the owner of the Project or the agent, and by somebody who reads it and can't change it: what's refused first
// depends on which. A new form that names a repository goes in FORMS.
import { notStrictEqual, ok, strictEqual } from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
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
/** Reads the Projects below and can't change them. */
const READER = "sam";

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

void describe("a form that names a repository its sender can't read", () => {
  let serve: ChildProcess | undefined;
  let idp: { close: () => Promise<unknown> } | undefined;
  let base = "";
  const people = new Map<string, Person>();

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

  before(async () => {
    const port = await servePort("");
    base = `http://127.0.0.1:${String(port)}`;
    const logins = [ADMIN, OWNER, STRANGER, READER];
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
    for (const login of [OWNER, STRANGER, READER]) {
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

  void it("answers as if there were none of that name", async () => {
    const rex = person(STRANGER).token;
    const ada = person(OWNER).token;
    await did(ada, "POST", "/api/v3/user/repos", {
      name: "den",
      private: true,
    });
    await did(ada, "POST", `/api/v3/repos/${OWNER}/den/issues`, { title: "x" });
    await did(rex, "POST", "/api/v3/user/repos", {
      name: "mine",
      private: false,
    });
    await did(rex, "POST", `/api/v3/repos/${STRANGER}/mine/issues`, {
      title: "an issue",
    });
    const gql = async (
      query: string,
      variables: unknown = {},
    ): Promise<unknown> => {
      const a = await did(rex, "POST", "/api/graphql", { query, variables });
      strictEqual(field(a, "errors"), undefined, JSON.stringify(a));
      return field(a, "data");
    };
    const viewer = field(await gql("{ viewer { id } }"), "viewer", "id");
    const made = field(
      await gql(
        'mutation($o: ID!) { createProjectV2(input: { ownerId: $o, title: "open" }) { projectV2 { id number } } }',
        { o: viewer },
      ),
      "createProjectV2",
      "projectV2",
    );
    const p = field(made, "id");
    const n = String(field(made, "number"));
    await gql(
      "mutation($p: ID!) { updateProjectV2(input: { projectId: $p, public: true }) { clientMutationId } }",
      { p },
    );
    await gql(
      'mutation($p: ID!) { addProjectV2DraftIssue(input: { projectId: $p, title: "dr" }) { projectItem { id } } }',
      { p },
    );
    const issue = await did(
      rex,
      "GET",
      `/api/v3/repos/${STRANGER}/mine/issues/1`,
    );
    await gql(
      "mutation($p: ID!, $c: ID!) { addProjectV2ItemById(input: { projectId: $p, contentId: $c }) { item { id } } }",
      { p, c: field(issue, "node_id") },
    );
    const items = await did(
      rex,
      "GET",
      `/api/v3/users/${STRANGER}/projectsV2/${n}/items`,
    );
    ok(Array.isArray(items));
    const list: readonly unknown[] = items;
    const draft = String(
      field(
        list.find((i) => field(i, "content_type") === "DraftIssue"),
        "id",
      ),
    );
    const joined = String(
      field(
        list.find((i) => field(i, "content_type") === "Issue"),
        "id",
      ),
    );
    await did(rex, "POST", "/api/v3/user/agents", { name: "bee" });
    const mark = createHash("sha256")
      .update(JSON.stringify(["dr", ""]))
      .digest("hex");
    const at = `/users/${STRANGER}/projects/${n}`;
    type Form = readonly [
      string,
      readonly string[],
      string,
      (r: string) => Record<string, string>,
    ];
    const both = [READER, STRANGER];
    const forms: readonly Form[] = [
      ["add", both, `${at}/views/1`, (r) => ({ op: "add", title: `${r}#1` })],
      [
        "add-batch",
        both,
        `${at}/views/1`,
        (r) => ({ op: "add-batch", repo: r, n: "1" }),
      ],
      [
        "add-batch, a field that isn't there",
        both,
        `${at}/views/1`,
        (r) => ({
          op: "add-batch",
          repo: r,
          n: "1",
          field: "999999",
          to: "t:x",
        }),
      ],
      [
        "convert, nothing to save",
        both,
        `${at}/items/${draft}`,
        (r) => ({ op: "convert", title: "dr", body: "", was: mark, repo: r }),
      ],
      [
        "convert, something to save",
        both,
        `${at}/items/${draft}`,
        (r) => ({ op: "convert", title: "dr2", body: "", was: mark, repo: r }),
      ],
      [
        "convert, not a draft",
        both,
        `${at}/items/${joined}`,
        (r) => ({ op: "convert", title: "dr", body: "", was: mark, repo: r }),
      ],
      [
        "auto-add",
        both,
        `${at}/workflows`,
        (r) => ({ op: "add-new", repo: r, filter: "is:open", enabled: "on" }),
      ],
      [
        "auto-add, a filter that isn't one",
        both,
        `${at}/workflows`,
        (r) => ({
          op: "add-new",
          repo: r,
          filter: "nosuchfield:x",
          enabled: "on",
        }),
      ],
      [
        "take-away",
        [READER, STRANGER],
        `/agents/${STRANGER}/bee`,
        (r) => ({ action: "take-away", repo: r }),
      ],
      [
        "add-repos",
        [READER, STRANGER],
        `/agents/${STRANGER}/bee`,
        (r) => ({ action: "add-repos", repo: r, gives: "read" }),
      ],
    ];
    const wiki = await send(
      {
        Authorization: "Bearer " + ada,
        Accept: "application/json, text/event-stream",
      },
      "POST",
      "/mcp",
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "save_wiki_page",
          arguments: {
            repo: `${OWNER}/den`,
            page: "Home",
            content: "a page\n",
            base: null,
          },
        },
      },
    );
    ok(
      wiki.status === 200 &&
        !wiki.text.includes('"isError":true') &&
        wiki.text.includes("blob"),
      wiki.text,
    );
    await did(rex, "POST", `/api/accounts/${STRANGER}/keys`, {
      name: "KEYONE",
      value: "v",
      about: "a",
      where: {
        hosts: ["api.example.com"],
        headers: [{ header: "authorization", how: "bearer" }],
        calls: null,
      },
      agents: [],
    });
    const wrong: string[] = [];
    const session = `/agents/${STRANGER}/bee/sessions/1`;
    const tip = "a".repeat(40);
    const more: readonly Form[] = [
      [
        "give a key",
        [STRANGER],
        "/settings/keys/1",
        (r) => ({
          action: "give",
          to: `Any agent working in ${r}`,
          version: "1",
        }),
      ],
      [
        "wiki publish",
        both,
        session,
        (r) => ({
          action: "publish-wiki",
          wiki: `${r}.wiki`,
          branch: "ended/x/1",
          tip,
        }),
      ],
      [
        "wiki publish, a tip that isn't one",
        both,
        session,
        (r) => ({
          action: "publish-wiki",
          wiki: `${r}.wiki`,
          branch: "ended/x/1",
          tip: "x",
        }),
      ],
      [
        "wiki publish, no branch",
        both,
        session,
        (r) => ({ action: "publish-wiki", wiki: `${r}.wiki`, tip }),
      ],
      [
        "wiki discard",
        both,
        session,
        (r) => ({
          action: "discard-wiki",
          wiki: `${r}.wiki`,
          branch: "ended/x/1",
          tip,
        }),
      ],
      [
        "close a question",
        both,
        `/agents/${STRANGER}/bee/close`,
        (r) => ({ on: `/${r}/issues/1`, back: `/agents/${STRANGER}/bee` }),
      ],
    ];
    for (const [name, who, path, form] of [...forms, ...more])
      for (const login of who) {
        const said: string[] = [];
        for (const r of [`${OWNER}/den`, `${OWNER}/dun`]) {
          const a = await page(login, path, new URLSearchParams(form(r)));
          const words = (
            decodeURIComponent(a.location.replaceAll("+", " ")) +
            "\n" +
            a.text
              .replaceAll("&#x2F;", "/")
              .replace(/<(script|style)[\s\S]*?<\/\1>/g, "")
              .replace(/<[^>]+>/g, "\n")
          )
            .replaceAll(r, "R")
            .replaceAll(encodeURIComponent(r), "R")
            .replaceAll(r.replace("/", " / "), "R")
            .replace(/at=\d{13}\b/g, "at=T");
          said.push(
            String(a.status) +
              " " +
              words
                .split("\n")
                .map((l) => l.trim())
                .filter((l) => l !== "")
                .join("\n"),
          );
        }
        const [x = "", y = ""] = said;
        if (x !== y)
          wrong.push(
            `${name}, sent by ${login}:\n${x.slice(0, 400)}\n${y.slice(0, 400)}`,
          );
      }
    ok(wrong.length === 0, wrong.join("\n\n"));
    // The forms are read as far as the name: one the sender can read is answered otherwise.
    for (const name of ["add", "auto-add", "take-away"]) {
      const form = forms.find(([is]) => is === name);
      ok(form !== undefined, name);
      const [, , path, fields] = form;
      const [there, gone] = [
        await page(
          STRANGER,
          path,
          new URLSearchParams(fields(`${STRANGER}/mine`)),
        ),
        await page(
          STRANGER,
          path,
          new URLSearchParams(fields(`${STRANGER}/none`)),
        ),
      ];
      const said = (a: Answer): string =>
        decodeURIComponent(a.location.replaceAll("+", " "))
          .replaceAll(/mine|none/g, "R")
          .replaceAll(/at=\d+/g, "at=T");
      notStrictEqual(said(there), said(gone), name);
    }
  });
});
