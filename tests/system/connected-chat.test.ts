// A connected chat on serve:system (docs/using/connect.md): an app a person approved over OAuth reads
// their repositories through mcp, as them, and uses every tool it's listed. Reached as the app, so what's held to
// is the whole path: the app's metadata document as auth fetches it, the consent page, the seal that
// names the app, and the reads it makes as the person.
import { deepStrictEqual, match, ok, strictEqual } from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, describe, it } from "node:test";
import { servePort } from "../port.ts";
import { claimFirstAdminSession, claimIdp } from "../signin/claim.ts";
import { joinComputer } from "../runner/join.ts";

const ROOT = join(import.meta.dirname, "../..");
const CLAIM = "0123456789abcdef0123456789abcdef";
const REPO = "ines/shop";
const REDIRECT = "http://127.0.0.1/callback";

/** A JSON value's field, or undefined. */
function field(v: unknown, ...keys: readonly (string | number)[]): unknown {
  let at: unknown = v;
  for (const k of keys) {
    if (typeof at !== "object" || at === null) return undefined;
    at = Reflect.get(at, k);
  }
  return at;
}

void describe("a connected chat on serve:system", () => {
  let serve: ChildProcess | undefined;
  let exited: Promise<number | null> = Promise.resolve(null);
  let idp: Awaited<ReturnType<typeof claimIdp>> | undefined;
  let app: Server | undefined;
  let base = "";
  let log = "";
  let person = { token: "", session: "" };
  let chat = "";

  async function call(
    method: string,
    path: string,
    body?: unknown,
    token = person.token,
  ): Promise<{ status: number; body: unknown }> {
    const res = await fetch(base + path, {
      method,
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return {
      status: res.status,
      body: text === "" ? null : (JSON.parse(text) as unknown),
    };
  }

  let id = 0;
  async function rpc(
    token: string,
    method: string,
    params: unknown,
  ): Promise<unknown> {
    const { status, body } = await (async () => {
      const res = await fetch(base + "/mcp", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + token,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": "2025-06-18",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
      });
      const body: unknown = await res.json();
      return { status: res.status, body };
    })();
    strictEqual(status, 200, JSON.stringify(body));
    ok(field(body, "error") === undefined, JSON.stringify(body));
    return field(body, "result");
  }
  /** A tool's whole result, refused or not, on the repository. */
  const asked = (token: string, name: string, args: object) =>
    rpc(token, "tools/call", { name, arguments: { repo: REPO, ...args } });
  async function tool(
    token: string,
    name: string,
    args: object,
  ): Promise<unknown> {
    const result = await asked(token, name, args);
    ok(field(result, "isError") !== true, name + ": " + JSON.stringify(result));
    return field(result, "structuredContent");
  }

  /** `read` until it answers something `good` (search and the Inbox follow a commit). */
  async function until<T>(
    what: string,
    read: () => Promise<T>,
    good: (v: T) => boolean,
  ): Promise<T> {
    let last: T | undefined;
    for (let i = 0; i < 100; i++) {
      last = await read();
      if (good(last)) return last;
      await new Promise((r) => setTimeout(r, 300));
    }
    throw new Error(what + " never came: " + JSON.stringify(last));
  }

  const asBrowser = (method: string, path: string, form?: object) =>
    fetch(base + path, {
      method,
      redirect: "manual",
      headers: {
        cookie: "githost_session=" + person.session,
        ...(form === undefined
          ? {}
          : {
              origin: base,
              "content-type": "application/x-www-form-urlencoded",
            }),
      },
      ...(form === undefined
        ? {}
        : { body: new URLSearchParams({ ...form }).toString() }),
    });

  /** The app's connection to the person: authorize, their consent on the page, the code for a token. */
  async function connect(clientId: string): Promise<string> {
    const verifier = randomBytes(32).toString("base64url");
    const asking = new URLSearchParams({
      client_id: clientId,
      redirect_uri: REDIRECT,
      response_type: "code",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      state: "s1",
    });
    const sent = await asBrowser(
      "GET",
      "/oauth/authorize?" + asking.toString(),
    );
    const consent = new URL(sent.headers.get("location") ?? "", base);
    const req = consent.searchParams.get("req");
    ok(req !== null, "authorize went to " + consent.href);
    const page = await (
      await asBrowser("GET", consent.pathname + consent.search)
    ).text();
    // The person is told what they're giving it before they give it.
    match(page, /Read what you can read/);
    match(page, /Comment on issues and pull requests as you/);
    match(page, /Send messages as you/);
    match(page, /Start your agents that aren(?:'|&#39;)t running/);
    match(page, /Write down a program for you to start/);
    const approved = await asBrowser(
      "POST",
      consent.pathname + consent.search,
      { req, action: "approve" },
    );
    const back = new URL(approved.headers.get("location") ?? "", base);
    const code = back.searchParams.get("code");
    ok(code !== null, "consent went to " + back.href);
    const res = await fetch(base + "/oauth/token", {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: clientId,
        redirect_uri: REDIRECT,
        code,
        code_verifier: verifier,
      }),
    });
    const body: unknown = await res.json();
    strictEqual(res.status, 200, JSON.stringify(body));
    return String(field(body, "access_token"));
  }

  before(async () => {
    const port = await servePort("");
    base = `http://127.0.0.1:${String(port)}`;
    idp = await claimIdp(base, ["ines"]);
    const docs = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          client_id: clientId,
          client_name: "Claude",
          redirect_uris: [REDIRECT],
        }),
      );
    });
    app = docs;
    await new Promise<void>((r) => docs.listen(0, "127.0.0.1", r));
    const at = docs.address();
    ok(typeof at === "object" && at !== null);
    const host = `r${String(at.port)}.receiver.test`;
    const clientId = `https://${host}/client.json`;
    const child = spawn(process.execPath, ["scripts/serve-system.ts"], {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: String(port),
        ACCEPTANCE_TOKEN: "t",
        ADMIN_CLAIM: CLAIM,
        GITHOST_TEST_RECEIVERS: "1",
        ...idp.env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    serve = child;
    exited = new Promise((r) =>
      child.on("exit", (code) => {
        r(code);
      }),
    );
    createInterface({ input: child.stderr }).on("line", (l) => {
      log += l + "\n";
    });
    const ready = await new Promise<boolean>((resolve) => {
      createInterface({ input: child.stdout }).on("line", (l) => {
        if (l.includes("ready")) resolve(true);
      });
      void exited.then(() => {
        resolve(false);
      });
    });
    ok(ready, "serve exited before ready:\n" + log.slice(-4000));
    person = await claimFirstAdminSession(base, CLAIM, "ines");
    const repo = await call("POST", "/api/v3/user/repos", { name: "shop" });
    strictEqual(repo.status, 201, JSON.stringify(repo.body));
    await tool(person.token, "commit_files", {
      message: "Start",
      edits: [
        {
          path: "README.md",
          content: "# Shop\n\nSells kettles.\n",
          base: null,
        },
      ],
    });
    chat = await connect(clientId);
  });

  after(async () => {
    serve?.kill("SIGTERM");
    await exited;
    await idp?.close();
    app?.close();
  });

  void it("lists what a connection has, and of the writing tools only a person's own words and a restart", async () => {
    const tools = field(await rpc(chat, "tools/list", {}), "tools");
    ok(Array.isArray(tools));
    const names = tools.map((t: unknown) => field(t, "name"));
    for (const name of ["record", "search"]) ok(names.includes(name), name);
    deepStrictEqual(
      tools
        .filter(
          (t: unknown) => field(t, "annotations", "readOnlyHint") === false,
        )
        .map((t: unknown) => field(t, "name"))
        .sort((a: unknown, b: unknown) => String(a).localeCompare(String(b))),
      // A person reaches their agents from Claude (program#379): a comment and a message are the
      // person's own words, and start_agent only restarts (it takes no grant, so it makes none).
      ["comment", "propose_program", "send", "start_agent"],
    );
  });

  void it("reads a file, a directory, the history and a search as the person", async () => {
    const readme = await tool(chat, "record", {
      read: "file",
      path: "README.md",
    });
    match(JSON.stringify(readme), /Sells kettles/);
    const tree = await tool(chat, "record", { read: "tree" });
    match(JSON.stringify(tree), /README\.md/);
    const history = await tool(chat, "record", { read: "history" });
    match(JSON.stringify(history), /Start/);
    await until(
      "the search's index",
      async () =>
        JSON.stringify(await tool(chat, "search", { query: "kettles" })),
      (s) => s.includes("README.md"),
    );
  });

  void it("uses every tool it's listed, on the person's own agent", async () => {
    // A computer for the agent to start on, and what each tool reads or answers.
    await joinComputer(base, {
      session: person.session,
      name: "box",
      capacity: 4,
    });
    const made = await call("POST", "/api/v3/user/agents", { name: "scout" });
    strictEqual(made.status, 201, JSON.stringify(made.body));
    const issue = await call("POST", `/api/v3/repos/${REPO}/issues`, {
      title: "Sell teapots",
    });
    strictEqual(issue.status, 201, JSON.stringify(issue.body));
    const project = await call("POST", "/api/graphql", {
      query: "query { viewer { id } }",
    });
    const owner = field(project.body, "data", "viewer", "id");
    const launch = await call("POST", "/api/graphql", {
      query:
        'mutation($o: ID!) { createProjectV2(input: {ownerId: $o, title: "Launch"}) { projectV2 { number } } }',
      variables: { o: owner },
    });
    const number = field(
      launch.body,
      "data",
      "createProjectV2",
      "projectV2",
      "number",
    );
    ok(typeof number === "number", JSON.stringify(launch.body));
    const agent = "ines/scout";
    const uses: readonly (readonly [string, object])[] = [
      ["repos", {}],
      ["record", { repo: REPO, read: "tree" }],
      ["projects", { owner: "ines" }],
      ["project_view", { owner: "ines", number }],
      ["search", { repo: REPO, query: "kettles" }],
      ["issue", { repo: REPO, number: 1 }],
      ["comment", { repo: REPO, number: 1, markdown: "Blue ones first." }],
      ["agents", {}],
      ["agent", { agent }],
      ["statuses", { agent }],
      ["timeline", {}],
      ["send", { to: agent, text: "Start with the blue ones." }],
      ["start_agent", { agent, message: "Look at issue 1." }],
      ["propose_program", { words: "A field guide to our valley's birds." }],
    ];
    let sent: unknown;
    for (const [name, args] of uses) {
      const result = await rpc(chat, "tools/call", { name, arguments: args });
      ok(field(result, "isError") !== true, name + JSON.stringify(result));
      if (name === "send") sent = field(result, "structuredContent", "sent");
    }
    ok(Array.isArray(sent) && sent.length === 1, JSON.stringify(sent));
    const messages = sent.map((m: unknown) => ({
      to: field(m, "to"),
      id: field(m, "id"),
    }));
    const receipts = await rpc(chat, "tools/call", {
      name: "receipts",
      arguments: { messages },
    });
    ok(field(receipts, "isError") !== true, JSON.stringify(receipts));
    // A tool added to its list is used here too.
    const tools = field(await rpc(chat, "tools/list", {}), "tools");
    ok(Array.isArray(tools));
    deepStrictEqual(
      new Set(tools.map((t: unknown) => field(t, "name"))),
      new Set([...uses.map(([name]) => name), "receipts"]),
    );
  });
});
