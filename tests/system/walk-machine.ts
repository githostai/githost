// What the walks through an agent's machine share (walk-ports.ts, walk-app.ts): a serve of their own with agents'
// containers on, a person signed in, an agent whose machine is up, and the real gh signed in as that person.
// `machineWalk` runs a walk in it, prints what each step answered, and ends the process: 1 if any step failed.
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { ghPath } from "../gh/fetch-gh.ts";
import { servePort } from "../port.ts";
import { claimFirstAdminSession, claimIdp } from "../signin/claim.ts";
import { keepModelSecret } from "./model-secret.ts";

const PERSON = "rhea";

/** What a command did. */
interface Ran {
  readonly code: number | null;
  readonly out: string;
}

/** What a walk has to go on. */
interface MachineWalk {
  /** The serve's origin. */
  readonly base: string;
  /** The person's full token, and the session of the browser they signed in with. */
  readonly token: string;
  readonly session: string;
  /** The agent whose machine it is, and its codespace's name to gh. */
  readonly agent: string;
  readonly agentId: number;
  readonly codespace: string;
  /** A folder of the walk's own, the commands' HOME. */
  readonly home: string;
  /** The environment its commands run in: gh signed in as that person. */
  readonly env: Readonly<Record<string, string>>;
  readonly step: (what: string, v: unknown) => void;
  readonly fail: (why: string) => void;
  /** One command to its end, as that person; ended itself after `ms`. */
  readonly ran: (
    cmd: string,
    args: readonly string[],
    input?: string,
    ms?: number,
  ) => Promise<Ran>;
  /** `gh codespace …`. */
  readonly cs: (...args: string[]) => Promise<Ran>;
  /** A script run in the machine, over `gh codespace ssh`. */
  readonly inside: (script: string) => Promise<Ran>;
  /** A command's answer, said, and whether it's as it should be. */
  readonly check: (what: string, r: Ran, ok: boolean) => void;
  /** A command left running until the walk ends. */
  readonly hold: (cmd: string, args: readonly string[]) => ChildProcess;
}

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
    GITHOST_AGENT_KEEP: "1",
    // Longer than a walk, unless the walk is to see its machine asleep.
    GITHOST_AGENT_ENV: `GITHOSTD_IDLE_SECS=${process.env.WALK_IDLE_SECS ?? "3000"}`,
  },
  stdio: ["ignore", "pipe", "pipe"],
});
// Everything the serve said, for a walk that fails: a boot that never reaches Docker says why only here.
const said: string[] = [];
createInterface({ input: serve.stderr }).on("line", (l) => {
  said.push(l);
  if (process.env.SYSTEM_LOG === "1" || l.includes("[agent-containers]"))
    console.error(l);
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
if (!ready)
  throw new Error("serve exited before ready (SYSTEM_LOG=1 shows why)");

const step = (what: string, v: unknown): void => {
  console.log(
    `\n## ${what}\n${typeof v === "string" ? v : JSON.stringify(v, null, 2).slice(0, 1500)}`,
  );
};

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

let rpc = 0;
async function tool(
  token: string,
  name: string,
  args: unknown,
): Promise<unknown> {
  const res = await fetch(BASE + "/mcp", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: ++rpc,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const answer = (await res.json()) as {
    result?: {
      isError?: boolean;
      structuredContent?: unknown;
      content?: unknown;
    };
  };
  if (answer.result?.isError === true)
    throw new Error(`${name}: ${JSON.stringify(answer).slice(0, 600)}`);
  return answer.result?.structuredContent ?? answer.result?.content;
}

/** The machine page's endpoint, as the page's island calls it: the person's session, same origin. */
async function machine(
  session: string,
  op: string,
  query: Record<string, string>,
): Promise<Response> {
  return await fetch(
    `${BASE}/-/machine/${op}?${new URLSearchParams(query).toString()}`,
    {
      headers: { Cookie: `githost_session=${session}`, Origin: BASE },
    },
  );
}

/** A field of what an answer said, typed as nothing in particular. */
const field = (o: unknown, key: string): unknown =>
  Reflect.get(Object(o), key) as unknown;

let failed = false;

/** What a walk's agent finds, where that isn't an empty repository and nothing to do. */
interface Begins {
  /** Its repository's files, by path. */
  readonly files?: Readonly<Record<string, string>> | undefined;
  /** The first thing said to it. */
  readonly message?: string | undefined;
}

async function machineWalk(
  walk: (w: MachineWalk) => Promise<void>,
  begins: Begins = {},
): Promise<never> {
  const fail = (why: string): void => {
    failed = true;
    console.log("FAILED: " + why);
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
    for (const [path, text] of Object.entries(begins.files ?? {}))
      await rest("PUT", `/api/v3/repos/${shop}/contents/${path}`, token, {
        message: `Add ${path}`,
        content: Buffer.from(text).toString("base64"),
      });
    const issue = await rest("POST", `/api/v3/repos/${shop}/issues`, token, {
      title: "Walk the codespace",
    });
    const agent = await rest("POST", "/api/v3/user/agents", token, {
      name: "walker",
      repositories: [shop],
      role: "write",
    });
    await rest(
      "PUT",
      `/api/v3/repos/${shop}/collaborators/${encodeURIComponent(String(field(agent, "login")))}`,
      token,
      { permission: "push" },
    );
    const started = await tool(token, "start_agent", {
      agent: field(agent, "login"),
      goal: { repo: shop, number: field(issue, "number") },
      message: begins.message ?? "walk",
    });
    step("MCP start_agent", started);
    const agentLogin = String(field(started, "agent"));
    // Until its machine is up: its folder lists.
    const until = Date.now() + Number(process.env.WALK_MINUTES ?? "6") * 60_000;
    let up = false;
    while (Date.now() < until && !up) {
      await new Promise((r) => setTimeout(r, 5_000));
      up = (await machine(session, "ls", { agent: agentLogin, path: "" })).ok;
    }
    if (!up) throw new Error("its machine never came up");

    const home = mkdtempSync(join(tmpdir(), "walk-ports-"));
    const env = {
      PATH: process.env.PATH ?? "",
      HOME: home,
      // To gh, this host is an enterprise one: it sends GH_ENTERPRISE_TOKEN, never GH_TOKEN (docs/api/codespaces.md).
      GH_ENTERPRISE_TOKEN: token,
      GH_NO_UPDATE_NOTIFIER: "1",
      GITHUB_API_URL: BASE + "/api/v3",
      GITHUB_SERVER_URL: BASE,
      GH_PROMPT_DISABLED: "1",
      NO_COLOR: "1",
    };
    /** One command to its end, on that environment; ended itself after `ms`. */
    const ran = (
      cmd: string,
      args: readonly string[],
      input = "",
      ms = 60_000,
    ): Promise<Ran> =>
      new Promise((done) => {
        const p = spawn(cmd, args, { env, stdio: ["pipe", "pipe", "pipe"] });
        let out = "";
        for (const from of [p.stdout, p.stderr])
          from.on("data", (d: Buffer) => (out += d.toString()));
        const late = setTimeout(() => {
          out += `\n[ended after ${String(ms / 1000)} s]`;
          p.kill("SIGKILL");
        }, ms);
        p.stdin.end(input);
        p.on("close", (ended) => {
          clearTimeout(late);
          done({ code: ended, out: out.trim() });
        });
      });
    const cs = (...args: string[]): Promise<Ran> =>
      ran(ghPath(), ["codespace", ...args]);
    /** A command's answer, said, and whether it's as it should be. */
    const check = (what: string, r: Ran, ok: boolean): void => {
      step(what, `exit ${String(r.code)}\n${r.out.slice(0, 1500)}`);
      if (!ok) fail(what);
    };
    /** A command left running until the walk ends. */
    const held: ChildProcess[] = [];
    const hold = (cmd: string, args: readonly string[]): ChildProcess => {
      const p = spawn(cmd, args, {
        env,
        stdio: ["ignore", "inherit", "inherit"],
      });
      held.push(p);
      return p;
    };
    try {
      const listed = await cs("list", "--json", "name");
      const names: unknown = JSON.parse(listed.out);
      const name = String(
        field(Array.isArray(names) ? (names as unknown[])[0] : null, "name"),
      );
      await walk({
        base: BASE,
        token,
        session,
        agent: agentLogin,
        agentId: Number(field(agent, "id")),
        codespace: name,
        home,
        env,
        step,
        fail,
        ran,
        cs,
        inside: (script) => cs("ssh", "-c", name, "--", script),
        check,
        hold,
      });
    } finally {
      for (const p of held) p.kill("SIGKILL");
    }
  } catch (e) {
    failed = true;
    console.error(e);
  } finally {
    if (failed)
      step(
        "the serve's log (the end)",
        "\n" +
          said
            .filter((l) => !l.includes("outcome=viewer"))
            .slice(-200)
            .join("\n"),
      );
    serve.kill("SIGTERM");
    await idp.close();
  }
  console.log(failed ? "\nWALK FAILED" : "\nWALK OK");
  process.exit(failed ? 1 : 0);
}

export { field, machineWalk, type MachineWalk, type Ran };
