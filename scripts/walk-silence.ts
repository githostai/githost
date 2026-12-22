// A repository, and then its owner's account, that stop answering while people and agents use them (githost#787): what
// the API, MCP, git and the pages say, how soon, and to whom, on a served githost (scripts/silence.ts).
//   GITHOST_SILENCE=<a file to write> node scripts/look.ts --walk scripts/walk-silence.ts
import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import type { Walk } from "./look.ts";

export const minutes = 12;

/** mara's team's private repository, and one nobody made. */
const SILENT = "harbor/host";
const MISSING = "harbor/nowhere";

export default async function walk(w: Walk): Promise<void> {
  const { base, check, page, seed, shot } = w;
  const file = process.env.GITHOST_SILENCE;
  if (file === undefined || file === "")
    throw new Error("start this with GITHOST_SILENCE=<a file to write>");
  const silence = (...who: string[]): void => {
    writeFileSync(file, JSON.stringify(who));
  };
  silence();
  const ask = async (
    path: string,
    o: {
      token?: string | undefined;
      method?: string;
      body?: unknown;
      key?: string;
    } = {},
  ) => {
    const from = Date.now();
    const r = await fetch(base + path, {
      method: o.method ?? "GET",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        ...(o.token === undefined
          ? {}
          : { authorization: `Bearer ${o.token}` }),
        ...(o.key === undefined ? {} : { "idempotency-key": o.key }),
      },
      ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }),
    });
    const text = await r.text();
    const seconds = (Date.now() - from) / 1000;
    return { status: r.status, text, seconds };
  };
  const say = (
    what: string,
    a: { status: number; text: string; seconds: number },
  ) => {
    console.log(
      `SAID ${what}: ${String(a.status)} in ${a.seconds.toFixed(1)} s: ${a.text.slice(0, 600)}`,
    );
    return a;
  };
  const v3 = (repo: string) => `/api/v3/repos/${repo}`;
  const { token } = seed;
  const made = await ask(v3(SILENT), { token });
  const { id, owner } = JSON.parse(made.text) as {
    id: number;
    owner: { id: number };
  };
  const issue = JSON.parse(
    (
      await ask(v3(SILENT) + "/issues", {
        token,
        method: "POST",
        body: { title: "Said once" },
      })
    ).text,
  ) as { number: number };
  const at = `${v3(SILENT)}/issues/${String(issue.number)}`;
  const repo = `RepoDomain r${String(id)}`;
  const tenant = `TenantDomain t${String(owner.id)}`;
  const tool = (name: string, args: object) =>
    ask("/mcp", {
      token,
      method: "POST",
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      },
    });

  silence(repo);
  const read = say("a reader, REST", await ask(at, { token }));
  check("REST answers a reader within 15 s", read.seconds < 15, read.seconds);
  check(
    "REST names it to a reader",
    read.text.includes(`${SILENT} isn't answering`),
  );
  const stranger = say("a stranger, REST", await ask(at));
  const missing = say(
    "a stranger, a name nobody made",
    await ask(v3(MISSING) + "/issues/1"),
  );
  check(
    "REST tells a stranger what it says of one that isn't there",
    stranger.status === missing.status && stranger.text === missing.text,
    [stranger.text, missing.text],
  );
  const mcp = say(
    "a reader, MCP",
    await tool("issue", { repo: SILENT, number: issue.number }),
  );
  check(
    "MCP names it to a reader",
    mcp.text.includes(`${SILENT} isn't answering`),
  );
  // `gh` reads issues so, and comments with a mutation it sends no key against posting twice.
  const graphql = (query: string, variables: object, as = token) =>
    ask("/api/graphql", {
      token: as,
      method: "POST",
      body: { query, variables },
    });
  const [login, name] = SILENT.split("/");
  const view = say(
    "a reader, GraphQL",
    await graphql(
      "query($o:String!,$n:String!,$i:Int!){repository(owner:$o,name:$n){issue(number:$i){id title}}}",
      { o: login, n: name, i: issue.number },
    ),
  );
  check(
    "GraphQL names it to a reader",
    view.text.includes(`${SILENT} isn't answering`),
  );
  // gh itself (docs/api/gh.md, "Local"): what it prints, and how it ends.
  const gh = (...args: string[]): Promise<string> =>
    new Promise((done) => {
      execFile(
        "gh",
        args,
        {
          timeout: 90_000,
          env: {
            ...process.env,
            GH_HOST: "github.localhost",
            GH_TOKEN: token,
            GH_ENTERPRISE_TOKEN: token,
            HTTP_PROXY: base,
            HTTPS_PROXY: base,
            NO_PROXY: "",
            GH_TELEMETRY: "false",
            GH_NO_UPDATE_NOTIFIER: "1",
            GH_PROMPT_DISABLED: "1",
          },
        },
        (error, out, stderr) =>
          done((error === null ? "ok: " : "failed: ") + out + stderr),
      );
    });
  const number = String(issue.number);
  const ghView = await gh("issue", "view", number, "--repo", SILENT);
  console.log(`SAID gh issue view: ${ghView}`);
  check(
    "gh names it to a reader",
    ghView.includes(`${SILENT} isn't answering`),
    ghView,
  );
  const cloned = await new Promise<string>((done) => {
    execFile(
      "git",
      [
        "-c",
        `http.extraheader=Authorization: Basic ${Buffer.from("x:" + token).toString("base64")}`,
        "ls-remote",
        `${base}/${SILENT}.git`,
      ],
      { timeout: 90_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } },
      (_e, _out, stderr) => done(stderr),
    );
  });
  console.log(`SAID git ls-remote: ${cloned}`);
  check("git says so", cloned.includes("isn't answering just now"), cloned);
  await page.goto(`${base}/${SILENT}`);
  await shot("page-silent", true);

  silence(repo, tenant);
  const unsure = say(
    "a reader, its owner's Tenant silent too",
    await ask(at, { token }),
  );
  check(
    "not told it's gone",
    unsure.status === 503 && !unsure.text.includes(SILENT),
  );
  const both = say("a stranger, both silent", await ask(at));
  check(
    "a stranger still finds it missing",
    both.text === missing.text,
    both.text,
  );

  // Sent while it's silent, and again by its sender, who had no answer: one comment.
  silence(repo);
  const key = "walk-silence-1";
  const post = () =>
    ask(at + "/comments", {
      token,
      method: "POST",
      body: { body: "Once" },
      key,
    });
  const first = post();
  const again = post();
  await new Promise((r) => setTimeout(r, 5_000));
  silence();
  const answers = await Promise.all([first, again]);
  for (const a of answers) say("a comment sent twice", a);
  const comments = JSON.parse(
    (await ask(at + "/comments", { token })).text,
  ) as unknown[];
  check(
    "a comment sent twice is there once",
    comments.length === 1,
    comments.length,
  );
  // An agent's comment over MCP: it's told it can't be told, and sends it again with the id it's given.
  const there = async (words: string): Promise<number> =>
    (
      JSON.parse((await ask(at + "/comments", { token })).text) as {
        body: string;
      }[]
    ).filter((c) => c.body === words).length;
  silence(repo);
  const words = { repo: SILENT, number: issue.number, markdown: "By MCP" };
  const lost = tool("comment", words);
  await new Promise((r) => setTimeout(r, 45_000));
  silence();
  const told = say("a comment, MCP", await lost);
  const sent = /sent_id\W+([0-9A-Za-z-]{8,})/.exec(told.text)?.[1];
  check("MCP gives an id to send it again with", sent !== undefined, told.text);
  if (sent !== undefined)
    say(
      "the same comment again, MCP",
      await tool("comment", { ...words, sent_id: sent }),
    );
  check("by MCP it's there once", (await there("By MCP")) === 1);
  // By GraphQL, as `gh issue comment` does: only looked at, since nothing in it says it's the same comment.
  const { node_id } = JSON.parse((await ask(at, { token })).text) as {
    node_id: string;
  };
  silence(repo);
  const byGh = graphql(
    "mutation($s:ID!,$b:String!){addComment(input:{subjectId:$s,body:$b}){commentEdge{node{url}}}}",
    { s: node_id, b: "By gh" },
  );
  await new Promise((r) => setTimeout(r, 45_000));
  silence();
  say("a comment, GraphQL", await byGh);
  console.log(
    `SAID by GraphQL it's there ${String(await there("By gh"))} time(s)`,
  );
  silence(repo);
  const said = gh("issue", "comment", number, "-R", SILENT, "-b", "From gh");
  await new Promise((r) => setTimeout(r, 45_000));
  silence();
  console.log(`SAID gh issue comment: ${await said}`);
  const once = await gh(
    ...["issue", "comment", number, "-R", SILENT, "-b", "From gh"],
  );
  console.log(`SAID gh issue comment, again: ${once}`);
  check("by gh, sent again, it's there once", (await there("From gh")) === 1);
  const back = say("a reader, once it answers", await ask(at, { token }));
  check("it answers again", back.status === 200);
  await page.goto(`${base}/${SILENT}`);
  await shot("page-back", true);
}
