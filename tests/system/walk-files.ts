// A walk, not a test: two in one file on an agent's machine, through every Worker on the way (program#489). A person
// saves from a page while a command in the machine writes the same file, and the page hears of it.
//
//   docker build -f crates/githostd/Dockerfile -t githost-agent:walk . &&
//     GITHOST_AGENT_IMAGE=githost-agent:walk node tests/system/walk-files.ts   (Linux, away.ts)
//
// Starts its own serve with agents' containers on, as walk-terminals.ts does. The model is a stand-in.
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { servePort } from "../port.ts";
import { claimFirstAdminSession, claimIdp } from "../signin/claim.ts";
import { keepModelSecret } from "./model-secret.ts";

const PERSON = "rhea";
const BASE = `http://127.0.0.1:${String(await servePort(""))}`;
const idp = await claimIdp(BASE, [PERSON]);
const code = randomBytes(24).toString("base64url");
const serve = spawn(process.execPath, ["scripts/serve-system.ts"], {
  cwd: join(import.meta.dirname, "../.."),
  env: {
    ...process.env,
    ...idp.env,
    PORT: new URL(BASE).port,
    ACCEPTANCE_TOKEN: randomBytes(12).toString("hex"),
    ADMIN_CLAIM: code,
    GITHOST_AGENT_CONTAINERS: "1",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
const said: string[] = [];
createInterface({ input: serve.stderr }).on("line", (l) => {
  said.push(l);
  if (l.includes("[agent-containers]")) console.error(l);
});
const ready = await new Promise<boolean>((resolve) => {
  createInterface({ input: serve.stdout }).on("line", (l) => {
    said.push(l);
    if (l.includes("ready")) resolve(true);
  });
  serve.on("exit", () => {
    resolve(false);
  });
});
if (!ready) {
  console.error(said.slice(-60).join("\n"));
  throw new Error("serve exited before ready");
}

const field = (o: unknown, key: string): unknown =>
  Reflect.get(Object(o), key) as unknown;
const sleep = (ms: number): Promise<void> =>
  new Promise((r) => setTimeout(r, ms));

async function rest(
  method: string,
  path: string,
  token: string,
  body?: unknown,
): Promise<unknown> {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (res.status >= 300)
    throw new Error(
      `${method} ${path}: ${String(res.status)} ${text.slice(0, 400)}`,
    );
  return text === "" ? null : JSON.parse(text);
}

async function startAgent(token: string, args: unknown): Promise<unknown> {
  const res = await fetch(BASE + "/mcp", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "start_agent", arguments: args },
    }),
  });
  const result = field(await res.json(), "result");
  if (field(result, "isError") === true)
    throw new Error("start_agent: " + JSON.stringify(result).slice(0, 600));
  return field(result, "structuredContent");
}

/** One page's socket to the machine, `op` being `watch` or `shell`: what it was told, and what it says. */
class Page {
  told: unknown[] = [];
  closed: number | undefined;
  readonly #ws: WebSocket;

  constructor(op: string, session: string, agent: string) {
    const url = `${BASE.replace("http", "ws")}/-/machine/${op}?${new URLSearchParams({ agent }).toString()}`;
    // Node's WebSocket takes headers, which the standard's type doesn't say.
    const withHeaders: Record<string, unknown> = {
      headers: { Origin: BASE, Cookie: `githost_session=${session}` },
    };
    const made: unknown = Reflect.construct(WebSocket, [url, withHeaders]);
    if (!(made instanceof WebSocket)) throw new Error("no socket");
    this.#ws = made;
    this.#ws.binaryType = "arraybuffer";
    this.#ws.addEventListener("message", (e) => {
      if (typeof e.data === "string") this.told.push(JSON.parse(e.data));
    });
    this.#ws.addEventListener("close", (e) => {
      this.closed = e.code;
    });
  }

  async ready(): Promise<void> {
    await this.until("open", () => this.#ws.readyState === WebSocket.OPEN);
  }
  say(v: unknown): void {
    this.#ws.send(JSON.stringify(v));
  }
  type(text: string): void {
    this.#ws.send(new TextEncoder().encode(text));
  }
  leave(): void {
    this.#ws.close();
  }
  async until(what: string, done: () => boolean, ms = 20_000): Promise<number> {
    const from = Date.now();
    while (!done()) {
      if (Date.now() - from > ms)
        throw new Error(
          `${what}: not in ${String(ms)} ms (closed ${String(this.closed)}, told ${JSON.stringify(this.told).slice(0, 400)})`,
        );
      await sleep(10);
    }
    return Date.now() - from;
  }
  /** Wait until it's told that `file` holds `etag`. */
  hears(file: string, etag: string | null): Promise<number> {
    return this.until(`${file} is ${String(etag)}`, () =>
      this.told.some(
        (n) => field(n, "file") === file && field(n, "etag") === etag,
      ),
    );
  }
}

const tag = (text: string): string =>
  `"${createHash("sha256").update(text).digest("base64")}"`;

let failed = false;
const step = async (what: string, f: () => Promise<string>): Promise<void> => {
  try {
    console.log(`ok      ${what}: ${await f()}`);
  } catch (error) {
    failed = true;
    console.log(`FAILED  ${what}: ${String(error)}`);
  }
};
const must = (yes: boolean, why: string): void => {
  if (!yes) throw new Error(why);
};

try {
  const { token, session } = await claimFirstAdminSession(BASE, code, PERSON);
  await keepModelSecret((method, path, body) =>
    rest(method, "/api/v3" + path, token, body),
  );
  const shop = `${PERSON}/shop`;
  await rest("POST", "/api/v3/user/repos", token, {
    name: "shop",
    auto_init: true,
  });
  const issue = await rest("POST", `/api/v3/repos/${shop}/issues`, token, {
    title: "Walk the files",
  });
  const made = await rest("POST", "/api/v3/user/agents", token, {
    name: "walker",
    grant: {
      permissions: { contents: "write", issues: "write" },
      repositories: [shop],
    },
  });
  const agent = String(field(made, "login"));
  await rest(
    "PUT",
    `/api/v3/repos/${shop}/collaborators/${encodeURIComponent(agent)}`,
    token,
    { permission: "push" },
  );
  await startAgent(token, {
    agent,
    goal: { repo: shop, number: field(issue, "number") },
    message: "walk",
  });
  const until = Date.now() + Number(process.env.WALK_MINUTES ?? "6") * 60_000;
  let up = false;
  while (Date.now() < until && !up) {
    await sleep(2_000);
    const res = await fetch(
      `${BASE}/-/machine/ls?${new URLSearchParams({ agent }).toString()}`,
      { headers: { Cookie: `githost_session=${session}`, Origin: BASE } },
    );
    up = res.ok;
  }
  must(up, "its machine never came up");
  const call = (
    op: string,
    query: Record<string, string>,
    init: RequestInit = {},
  ): Promise<Response> =>
    fetch(
      `${BASE}/-/machine/${op}?${new URLSearchParams({ agent, ...query }).toString()}`,
      {
        ...init,
        headers: {
          Cookie: `githost_session=${session}`,
          Origin: BASE,
          ...Object.fromEntries(new Headers(init.headers)),
        },
      },
    );
  const save = (path: string, body: string, etag?: string): Promise<Response> =>
    call(
      "file",
      { path },
      {
        method: "PUT",
        body,
        headers: etag === undefined ? {} : { "If-Match": etag },
      },
    );
  const shell = new Page("shell", session, agent);
  await shell.until("its shell", () =>
    shell.told.some((n) => field(n, "terminal") !== undefined),
  );
  // What a page shows is relative to the agent's folder, where the shell starts too.
  const news = new Page("watch", session, agent);
  await news.ready();

  await step(
    "a save of what was opened is kept, bytes as they were",
    async () => {
      const text = "\ufeffone\r\ntwo\r\n";
      must((await save("walk/a.txt", text)).status === 201, "made");
      const read = await call("file", { path: "walk/a.txt" });
      must(
        read.headers.get("etag") === tag(text),
        "its tag: " + String(read.headers.get("etag")),
      );
      must(
        Buffer.from(await read.arrayBuffer()).equals(Buffer.from(text)),
        "its bytes",
      );
      const kept = await save("walk/a.txt", "mine", tag(text));
      must(kept.status === 200, "kept: " + String(kept.status));
      must(kept.headers.get("etag") === tag("mine"), "its new tag");
      return "200, with its new tag";
    },
  );

  await step(
    "an open page hears what a command wrote, and its save is refused with it",
    async () => {
      news.say({
        files: [{ path: "walk/a.txt", etag: tag("mine") }],
        folders: ["walk"],
      });
      await news.until("its folder", () =>
        news.told.some((n) => field(n, "folder") === "walk"),
      );
      must(
        !news.told.some((n) => field(n, "file") !== undefined),
        "told only what it lacks",
      );
      const from = Date.now();
      shell.type("printf theirs > walk/a.txt\r");
      await news.hears("walk/a.txt", tag("theirs"));
      const heard = Date.now() - from;
      const refused = await save("walk/a.txt", "mine again", tag("mine"));
      must(refused.status === 412, "refused: " + String(refused.status));
      must(refused.headers.get("etag") === tag("theirs"), "with the tag now");
      must((await refused.text()) === "theirs", "with what's there now");
      must(
        (await save("walk/a.txt", "both", tag("theirs"))).status === 200,
        "then kept",
      );
      await news.hears("walk/a.txt", tag("both"));
      return `heard ${String(heard)} ms after it was typed`;
    },
  );

  await step("a rename over it, and its deletion", async () => {
    shell.type("printf renamed > walk/n && mv walk/n walk/a.txt\r");
    await news.hears("walk/a.txt", tag("renamed"));
    shell.type("rm walk/a.txt\r");
    await news.hears("walk/a.txt", null);
    must(
      (await save("walk/a.txt", "x", tag("renamed"))).status === 410,
      "gone",
    );
    must(
      !(await call("file", { path: "walk/a.txt" })).ok,
      "and not made again",
    );
    return "heard both";
  });

  await step(
    "a folder made, a file moved into it, and both deleted",
    async () => {
      const act = async (query: Record<string, string>): Promise<number> =>
        (await call("file", query, { method: "PUT" })).status;
      must((await act({ path: "walk/new", act: "folder" })) === 200, "made");
      must(
        (await act({ path: "walk/new", act: "folder" })) === 412,
        "not twice",
      );
      must((await save("walk/b.txt", "b")).status === 201, "a file to move");
      const move = { path: "walk/new/b.txt", from: "walk/b.txt", act: "move" };
      must((await act(move)) === 200, "moved");
      must(
        (await (await call("file", { path: move.path })).text()) === "b",
        "whole",
      );
      must((await act({ path: "walk/new", act: "remove" })) === 200, "deleted");
      must(!(await call("ls", { path: "walk/new" })).ok, "gone");
      return "each done, and a second folder of the name refused";
    },
  );

  await step(
    "unsaved words outlive their tab, and a save lets them go",
    async () => {
      const base = "one\r\ntwo";
      must((await save("walk/d.txt", base)).status === 201, "a file");
      const keep = (tab: string, text: string): Promise<Response> =>
        call(
          "draft",
          { path: "walk/d.txt", tab },
          {
            method: "PUT",
            body: JSON.stringify({ etag: tag(base), base, text }),
          },
        );
      const drafts = async (): Promise<number> => {
        const all = field(await (await call("draft", {})).json(), "drafts");
        return Array.isArray(all) ? all.length : -1;
      };
      must((await keep("laptop", "one\r\nmine")).status === 200, "kept");
      must((await keep("phone", "other")).status === 200, "kept apart");
      must((await drafts()) === 2, "both listed");
      const back: unknown = await (
        await call("draft", { path: "walk/d.txt", tab: "laptop" })
      ).json();
      must(
        field(back, "text") === "one\r\nmine" && field(back, "base") === base,
        "back as they were",
      );
      const saved = await call(
        "file",
        { path: "walk/d.txt", tab: "laptop" },
        {
          method: "PUT",
          body: "one\r\nmine",
          headers: { "If-Match": tag(base) },
        },
      );
      must(saved.status === 200, "saved: " + String(saved.status));
      must((await drafts()) === 1, "the phone's are still there");
      const last: unknown = await (
        await call("draft", { path: "walk/d.txt", saved: "1" })
      ).json();
      must(field(last, "over") === base, "and what it was saved over");
      return "two tabs apart, exact, and one let go by its save";
    },
  );

  await step(
    "a commit is the person's, of the file named and no other",
    async () => {
      // A hook that prints shows git runs as in a terminal; what's staged beside it is somebody else's.
      shell.type(
        "git init -q walk/c && cd walk/c && printf '#!/bin/sh\\necho checked\\n' > .git/hooks/pre-commit && chmod +x .git/hooks/pre-commit && echo a > a && echo b > b && git add b && cd ../.. && touch walk/c-ready\r",
      );
      const until = Date.now() + 20_000;
      while (!(await call("file", { path: "walk/c-ready", auto: "1" })).ok) {
        must(Date.now() < until, "its clone was never ready");
        await sleep(200);
      }
      const res = await call(
        "commit",
        { path: "walk/c", author_name: "nobody", author_email: "no@body" },
        {
          method: "PUT",
          body: JSON.stringify({ files: ["a"], message: "First", push: true }),
        },
      );
      const text = await res.text();
      must(res.status === 200, `${String(res.status)} ${text}`);
      const lines = text
        .trimEnd()
        .split("\n")
        .map((l): unknown => JSON.parse(l));
      must(
        lines.some((l) => field(l, "said") === "checked\n"),
        "its hook was heard: " + text,
      );
      const done = field(lines.at(-1), "done");
      must(typeof field(done, "commit") === "string", "made: " + text);
      must(
        field(done, "pushed") === false &&
          field(done, "why") === "agents-machine",
        "and not pushed: " + text,
      );
      shell.type(
        "(cd walk/c && git log -1 --format='%an %ae' --name-only && git diff --cached --name-only) > walk/c-log.t; mv walk/c-log.t walk/c-log\r",
      );
      let log = "";
      while (log === "") {
        must(Date.now() < until + 20_000, "its log was never written");
        await sleep(200);
        const read = await call("file", { path: "walk/c-log", auto: "1" });
        if (read.ok) log = await read.text();
        else await read.arrayBuffer();
      }
      const [by, , file, staged, ...more] = log.trimEnd().split("\n");
      must(by?.startsWith(PERSON + " ") === true, "by: " + log);
      must(
        file === "a" && staged === "b" && more.length === 0,
        "only what was named: " + log,
      );
      return `by ${by ?? ""}, its hook heard, and what else was staged left staged`;
    },
  );

  await step(
    "many saves against a command that writes as fast as it can",
    async () => {
      // Every line the command wrote that a save replaced would be a line nobody was told of. It appends by reading and
      // renaming, as a careful program does, and each save adds its own line to what it last read.
      shell.type(
        "printf '' > walk/l; (i=0; while [ $i -lt 200 ]; do i=$((i+1)); cp walk/l walk/l.t; echo c$i >> walk/l.t; mv walk/l.t walk/l; done; touch walk/done) &\r",
      );
      let kept = 0;
      let refused = 0;
      let odd = "";
      const until = Date.now() + 60_000;
      for (;;) {
        if (Date.now() > until) throw new Error("the command never ended");
        const read = await call("file", { path: "walk/l", auto: "1" });
        if (!read.ok) continue;
        const etag = read.headers.get("etag") ?? "";
        const res = await save(
          "walk/l",
          (await read.text()) + `p${String(kept)}\n`,
          etag,
        );
        if (res.status === 200) kept += 1;
        else if (res.status === 412) refused += 1;
        else odd = String(res.status);
        await res.arrayBuffer();
        if ((await call("file", { path: "walk/done", auto: "1" })).ok) break;
      }
      must(odd === "", "a save answered " + odd);
      const last = (
        await (await call("file", { path: "walk/l" })).text()
      ).split("\n");
      const theirs = last.filter((l) => l.startsWith("c")).length;
      // The command's own rename can drop a save (it reads, then writes), and nothing here stops that: the page hears.
      must(
        theirs === 200,
        `${String(theirs)} of the command's 200 lines are there`,
      );
      return `${String(kept)} kept, ${String(refused)} refused; all 200 of the command's lines are there`;
    },
  );

  await step("a stranger's page hears nothing", async () => {
    const no = new Page("watch", "nobody", agent);
    await no.until("refused", () => no.closed !== undefined);
    must(no.told.length === 0, "told something");
    return "not opened";
  });
  shell.leave();
  news.leave();
} catch (error) {
  failed = true;
  console.log("FAILED  " + String(error));
  console.log(said.slice(-40).join("\n"));
} finally {
  serve.kill("SIGTERM");
}
await sleep(3_000);
process.exit(failed ? 1 : 0);
