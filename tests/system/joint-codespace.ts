// A githost served here, with one agent whose machine is a codespace (githost/program#474), for people to
// sit in front of: its page reaches the machine as in production, so the door's key stays inside.
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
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
    GITHOST_AGENT_ENV: "GITHOST_MACHINE=codespace",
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

const field = (o: unknown, key: string): unknown =>
  Reflect.get(Object(o), key) as unknown;

try {
  const { token, session } = await claimFirstAdminSession(BASE, code, PERSON);
  // An agent's container won't start without one; a codespace never uses it.
  await keepModelSecret((method, path, body) =>
    rest(method, "/api/v3" + path, token, body),
  );
  const garden = `${PERSON}/garden`;
  await rest("POST", "/api/v3/user/repos", token, {
    name: "garden",
    auto_init: true,
  });
  const issue = await rest("POST", `/api/v3/repos/${garden}/issues`, token, {
    title: "What can I plant this month?",
    body:
      "A small command-line tool: given a month and a climate (cool, mild or warm), it lists what to sow " +
      "and what to plant out. Python with no dependencies, tests beside it, and a README a gardener can " +
      "follow. Open a pull request when it's ready to look at.",
  });
  const agent = await rest("POST", "/api/v3/user/agents", token, {
    name: "wren",
    grant: {
      permissions: {
        contents: "write",
        issues: "write",
        pull_requests: "write",
      },
      repositories: [garden],
    },
  });
  const login = String(field(agent, "login"));
  await rest(
    "PUT",
    `/api/v3/repos/${garden}/collaborators/${encodeURIComponent(login)}`,
    token,
    { permission: "push" },
  );
  await tool(token, "start_agent", {
    agent: login,
    goal: { repo: garden, number: field(issue, "number") },
  });
  let name = "";
  for (let i = 0; i < 100 && name === ""; i++) {
    await new Promise((r) => setTimeout(r, 3_000));
    if ((await machine(session, "used", { agent: login })).status < 500)
      name = execFileSync(
        "docker",
        ["ps", "--format", "{{.Names}}", "--filter", "name=githost-ac-"],
        { encoding: "utf8" },
      ).trim();
  }
  step("up", { page: `${BASE}/agents/${login}`, container: name });
  // The session's cookie opens the page as its person: kept in this log, on this machine.
  console.log(`cookie: githost_session=${session}`);
  console.log(
    "Ctrl-C, or this process ending, stops it and removes its container.",
  );
  await new Promise((r) =>
    setTimeout(r, Number(process.env.WALK_HOURS ?? "2") * 3600_000),
  );
} finally {
  serve.kill("SIGTERM");
  await new Promise((r) => serve.once("exit", r));
  await idp.close();
}
