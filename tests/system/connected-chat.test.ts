// A connected chat on serve:system (docs/using/connect.md): an app a person approved over OAuth reads
// their repositories through mcp, as them, and uses every tool it's listed. Reached as the app, so what's held to
// is the whole path: the app's metadata document as auth fetches it, the consent page, the seal that
// names the app, and the reads it makes as the person.
import {
  deepStrictEqual,
  doesNotMatch,
  match,
  ok,
  strictEqual,
} from "node:assert/strict";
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
  let computer = "";
  let scout = "";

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

  const asBrowser = (
    method: string,
    path: string,
    form?: Record<string, string> | readonly [string, string][],
  ) =>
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
        : { body: new URLSearchParams(form).toString() }),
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
    // The person is told what they're giving it before they give it: everything they can do.
    match(page, /can do anything you can do on githost/);
    doesNotMatch(page, /name="act"/);
    const approved = await asBrowser(
      "POST",
      consent.pathname + consent.search,
      [
        ["req", req],
        ["action", "approve"],
      ],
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

  void it("lists what its person does, and none of an agent's own session's", async () => {
    const tools = field(await rpc(chat, "tools/list", {}), "tools");
    ok(Array.isArray(tools));
    const names = tools.map((t: unknown) => String(field(t, "name")));
    for (const name of [
      "record",
      "search",
      "commit_files",
      "open_pull_request",
      "start_agent",
      "unsuspend_agent",
      "fund",
      "set_access",
      "waiting_for_me",
      "propose_program",
    ])
      ok(names.includes(name), name);
    for (const name of ["turn_end", "goal_done", "report_usage", "status"])
      ok(!names.includes(name), name);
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

  void it("uses the tools a chat reaches for, on the person's own agent", async () => {
    // A computer for the agent to start on, and what each tool reads or answers.
    const box = await joinComputer(base, {
      session: person.session,
      name: "box",
      capacity: 4,
    });
    computer = box.id;
    const made = await call("POST", "/api/v3/user/agents", { name: "scout" });
    strictEqual(made.status, 201, JSON.stringify(made.body));
    scout = String(field(made.body, "token"));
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
      ["waiting_for_me", {}],
      ["set_goal", { agent, goal: { text: "Every kettle has a photo" } }],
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
    // Each used here is listed. The connection lists all of its person's tools, and apps/mcp's
    // tools.test.ts calls each one as a connection.
    const tools = field(await rpc(chat, "tools/list", {}), "tools");
    ok(Array.isArray(tools));
    const listed = new Set(tools.map((t: unknown) => field(t, "name")));
    for (const [name] of uses) ok(listed.has(name), name);
  });

  void it("asks what's waiting, answers a goal in words, and stops an agent and starts it again", async () => {
    const agent = "ines/scout";
    const words = async (token: string, name: string, args: object) => {
      const r = await rpc(token, "tools/call", { name, arguments: args });
      return {
        refused: field(r, "isError") === true,
        text: String(field(r, "content", 0, "text")),
        data: field(r, "structuredContent"),
      };
    };
    const claims = async (): Promise<void> => {
      const said = await words(scout, "goal_done", {
        evidence: [{ kind: "comment", ref: "ines/shop#1" }],
      });
      ok(!said.refused, said.text);
    };
    const waiting = (shown: boolean) =>
      until(
        "what waits for the person",
        () => words(chat, "waiting_for_me", {}),
        (r) => r.text.includes("scout says its goal is done") === shown,
      );
    await claims();
    // The chat has no views: it's all in the words.
    const asked = await waiting(true);
    match(asked.text, /Every kettle has a photo/);
    match(asked.text, /ines\/shop#1/);
    match(asked.text, /Is it done, or not yet/);
    const seen = await words(chat, "agent", { agent });
    strictEqual(field(seen.data, "goal", "state"), "says_done");

    const notYet = await words(chat, "answer_goal", {
      agent,
      answer: "not_yet",
      reason: "The blue ones have no photo.",
    });
    ok(!notYet.refused, notYet.text);
    await waiting(false);
    const kept = await words(chat, "agent", { agent });
    match(String(field(kept.data, "goal", "sentence")), /Every kettle/);
    ok(field(kept.data, "goal", "state") !== "says_done");

    await claims();
    await waiting(true);
    const done = await words(chat, "answer_goal", {
      agent,
      answer: "done",
      reason: "All there now.",
    });
    ok(!done.refused, done.text);
    await waiting(false);
    strictEqual(
      field((await words(chat, "agent", { agent })).data, "goal"),
      null,
    );

    // Stopped from the chat, and started again from it, as its person would.
    const stopped = await words(chat, "suspend_agent", {
      agent,
      reason: "Enough for today.",
    });
    ok(!stopped.refused, stopped.text);
    match(
      stopped.text,
      /^Stopped\. scout can change nothing on githost until you start it again, here or from its page/,
    );
    const again = await words(chat, "start_agent", { agent });
    ok(again.refused);
    match(
      again.text,
      /^You stopped scout just now\. To start it again, lift the stop /,
    );
    const stands = await words(chat, "agent", { agent });
    match(JSON.stringify(field(stands.data, "suspended")), /Enough for today/);
    const lifted = await words(chat, "unsuspend_agent", { agent });
    ok(!lifted.refused, lifted.text);
    strictEqual(
      field((await words(chat, "agent", { agent })).data, "suspended"),
      null,
    );
  });

  void it("proposes it in a repository they have, and the page opens on it", async () => {
    const said = await tool(chat, "propose_program", {
      repo: undefined,
      words: "Add a page of our teapots to the shop.",
      repository: "ines/shop",
    });
    deepStrictEqual(
      ["state", "repository", "exists"].map((k) => field(said, k)),
      ["open", "ines/shop", true],
    );
    const link = new URL(String(field(said, "page")));
    const html = await (
      await asBrowser("GET", link.pathname + link.search)
    ).text();
    match(html, /<input[^>]*value="have"[^>]*checked/);
    match(html, /<input[^>]*name="have"[^>]*value="ines\/shop"/);
    // One they can't read is refused, and nothing is written.
    const r = await rpc(chat, "tools/call", {
      name: "propose_program",
      arguments: { words: "Anything.", repository: "someone/else" },
    });
    strictEqual(field(r, "isError"), true);
  });

  void it("proposes a program, which its person starts on githost, and hears that it started", async () => {
    // Said in the chat (githost/program#314): what it answers is what the page shows, and what Start makes.
    const words =
      "I want a site where people can look up old street names in Lisbon.\nIt has to work on a phone.";
    const first = await tool(chat, "propose_program", {
      repo: undefined,
      words,
    });
    strictEqual(field(first, "state"), "open");
    const id = String(field(first, "proposal"));
    const said = await tool(chat, "propose_program", {
      repo: undefined,
      proposal: id,
      budget_usd: 12.5,
      understood: "My guess: names since 1900 come first.",
    });
    deepStrictEqual(
      [
        "proposal",
        "words",
        "repository",
        "visibility",
        "lead",
        "budget_usd",
      ].map((k) => field(said, k)),
      [id, words, "ines/old-street-names-lisbon", "private", "ines/lead", 12.5],
    );
    const link = new URL(String(field(said, "page")));
    // Nothing is made by any of it.
    const repo = "/api/v3/repos/ines/old-street-names-lisbon";
    strictEqual((await call("GET", repo)).status, 404);

    // Asked to start it here, where githost has no Claude credential of hers: it says so, and makes nothing.
    const notYet = await tool(chat, "propose_program", {
      repo: undefined,
      proposal: id,
      start: true,
    });
    strictEqual(field(notYet, "state"), "open");
    strictEqual((await call("GET", repo)).status, 404);

    // The page it links to, with nothing left to type.
    const html = await (
      await asBrowser("GET", link.pathname + link.search)
    ).text();
    const value = (name: string): string =>
      new RegExp(`<input[^>]*name="${name}"[^>]*>`)
        .exec(html)?.[0]
        .match(/ value="([^"]*)"/)?.[1] ?? "";
    match(html, /old street names in Lisbon\.\s+It has to work on a phone\./);
    match(html, /names since 1900 come first/);
    deepStrictEqual(["owner", "name", "lead", "amount"].map(value), [
      "ines",
      "old-street-names-lisbon",
      "lead",
      "12.50",
    ]);
    match(html, /Start, with a \$12\.50 limit/);
    const pressed = {
      id: value("id"),
      version: value("version"),
      shown: value("shown"),
      words,
      kind: "new",
      owner: "ines",
      name: "old-street-names-lisbon",
      visibility: "private",
      lead: "lead",
      amount: "12.50",
      where: computer,
      action: "start",
    };
    // The chat can't press, and a press on what it has since changed is refused.
    const byChat = await fetch(base + link.pathname + link.search, {
      method: "POST",
      redirect: "manual",
      headers: {
        Authorization: "Bearer " + chat,
        origin: base,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(pressed).toString(),
    });
    ok(!(byChat.headers.get("location") ?? "").includes(id + "/"), "pressed");
    await tool(chat, "propose_program", {
      repo: undefined,
      proposal: id,
      budget_usd: 90,
    });
    const stale = await asBrowser("POST", link.pathname + link.search, pressed);
    strictEqual(stale.status, 422);
    match(await stale.text(), /Claude changed this after you opened it/);
    strictEqual((await call("GET", repo)).status, 404);

    // Opened again, and pressed once: they land on the program.
    const again = await tool(chat, "propose_program", {
      repo: undefined,
      proposal: id,
      budget_usd: 12.5,
    });
    strictEqual(field(again, "state"), "open");
    const now = await (
      await asBrowser("GET", link.pathname + link.search)
    ).text();
    const version = / name="version" value="(\d+)"/.exec(now)?.[1] ?? "";
    const start = await asBrowser("POST", link.pathname + link.search, {
      ...pressed,
      version,
    });
    const why = await start.text();
    strictEqual(start.status, 303, why.replace(/<[^>]*>/g, " ").slice(0, 3000));
    // `done` has the browser let go of the words it kept, so the next program's form opens empty.
    strictEqual(start.headers.get("location"), `/new/program/${id}?done=`);

    // Back in the chat, it's going on by itself, and once it's started the chat carries on from there.
    let started = await tool(chat, "propose_program", {
      repo: undefined,
      proposal: id,
    });
    for (let i = 0; i < 60 && field(started, "state") === "starting"; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      started = await tool(chat, "propose_program", {
        repo: undefined,
        proposal: id,
      });
    }
    strictEqual((await call("GET", repo)).status, 200);
    deepStrictEqual(
      ["state", "repository", "lead", "budget_usd"].map((k) =>
        field(started, k),
      ),
      ["started", "ines/old-street-names-lisbon", "ines/lead", 12.5],
    );
    ok(String(field(started, "page")).endsWith("/new/program/" + id));
    const issue = Number(String(field(started, "issue")).split("/").at(-1));
    const goal = await rpc(chat, "tools/call", {
      name: "issue",
      arguments: { repo: "ines/old-street-names-lisbon", number: issue },
    });
    match(JSON.stringify(goal), /old street names in Lisbon/);
    const agents = await tool(chat, "agents", { repo: undefined });
    match(JSON.stringify(agents), /ines\/lead/);
  });
});
