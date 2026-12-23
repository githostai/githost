// The pages a person opens and what their agents read, asked for while some objects still answer as the
// version before did (run.ts, a deploy's first minutes): a new Worker that reads a field an older object
// doesn't send fails here, not for the person who opens the page (githost#931). Whether each page is right is the web
// suite's to say.
import { fetchSaying } from "./client.ts";

const ORG = "uporg";
const REPO = `${ORG}/svc`;
/** seed-more.ts's agent whose session runs, and the one of the organization's that writes in every repository. */
const AGENT = "root/in-running";
const ORG_AGENT = `${ORG}/granted-all`;

const field = (o: unknown, ...keys: readonly string[]): unknown =>
  keys.reduce<unknown>((v, k) => Reflect.get(Object(v), k), o);

/** Those that didn't open, each with what it said. Makes an issue, and gives AGENT a goal, first. */
export async function opens({
  base,
  admin,
  adminSession,
}: {
  readonly base: string;
  readonly admin: string;
  readonly adminSession: string;
}): Promise<string[]> {
  const problems: string[] = [];
  const ask = async (
    method: string,
    path: string,
    headers: Record<string, string>,
    body?: unknown,
  ): Promise<string> => {
    const r = await fetchSaying(base + path, {
      method,
      redirect: "manual",
      headers: {
        ...headers,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    if (!r.ok)
      problems.push(
        `${method} ${path} -> ${String(r.status)} ${r.headers.get("location") ?? ""} ${text
          .replace(/<(style|script)[\s\S]*?<\/\1>|<[^>]+>/g, " ")
          .replace(/\s+/g, " ")
          .slice(0, 300)}`,
      );
    return r.ok && text !== "" ? text : "null";
  };
  const rest = async (
    method: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> =>
    JSON.parse(
      await ask(method, path, { authorization: `Bearer ${admin}` }, body),
    ) as unknown;

  await rest("PUT", `/api/v3/users/${encodeURIComponent(AGENT)}/goal`, {
    sentence: "Every page opens while githost is deployed.",
  });
  const issue = field(
    await rest("POST", `/api/v3/repos/${REPO}/issues`, {
      title: "Assigned to an agent",
      assignees: [ORG_AGENT],
    }),
    "number",
  );
  const pulls = await rest("GET", `/api/v3/repos/${REPO}/pulls?state=all`);
  const projects = await rest("GET", `/api/v3/orgs/${ORG}/projectsV2`);
  const [pull, project] = [pulls, projects].map((l) => field(l, "0", "number"));
  for (const [what, n] of Object.entries({ issue, pull, project }))
    if (typeof n !== "number") problems.push(`no ${what} to open`);

  const board = `/orgs/${ORG}/projects/${String(project)}`;
  for (const path of [
    "/",
    "/agents",
    "/agents/spend",
    "/agents/stopped",
    "/agents/tree",
    `/${AGENT}`,
    `/agents/${AGENT}/goals`,
    `/${ORG_AGENT}`,
    "/notifications",
    "/settings/agents",
    "/settings/codespaces",
    "/settings/keys",
    "/settings/runners",
    "/settings/tokens",
    `/${ORG}`,
    `/orgs/${ORG}/people`,
    `/orgs/${ORG}/settings/keys`,
    board,
    `${board}/settings`,
    `/${REPO}`,
    `/${REPO}/commits`,
    `/${REPO}/issues`,
    `/${REPO}/issues/${String(issue)}`,
    `/${REPO}/pulls`,
    `/${REPO}/pull/${String(pull)}`,
    `/${REPO}/mods`,
    `/${REPO}/people`,
    `/${REPO}/settings/access`,
    `/${REPO}/settings/keys`,
  ])
    await ask("GET", path, { cookie: `githost_session=${adminSession}` });

  const agent = `/api/v3/users/${encodeURIComponent(AGENT)}`;
  for (const path of [
    "/api/v3/user/agents",
    "/api/v3/user/codespaces",
    "/api/v3/user/home/needs",
    "/api/v3/user/home/spend",
    "/api/v3/user/home/statuses",
    "/api/v3/user/home/stops",
    "/api/v3/user/spend",
    `${agent}/goal`,
    `${agent}/goal/history`,
    `${agent}/reach`,
    `${agent}/sessions`,
  ])
    await rest("GET", path);

  for (const [name, args] of [
    ["issues", { repo: REPO }],
    ["issue", { repo: REPO, number: issue }],
    ["pull_request", { repo: REPO, number: pull }],
    ["agents", {}],
  ] as const) {
    const text = await ask(
      "POST",
      "/mcp",
      {
        authorization: `Bearer ${admin}`,
        accept: "application/json, text/event-stream",
      },
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      },
    );
    const said = JSON.parse(text) as unknown;
    if (
      field(said, "error") !== undefined ||
      field(said, "result", "isError") === true
    )
      problems.push(`MCP ${name}: ${text.slice(0, 300)}`);
  }
  return problems;
}
