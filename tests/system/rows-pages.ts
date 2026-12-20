// Rows a list reads for a later page, asked for by its number (`?page=`) and by following the Link header's
// next, on a repository holding ITEMS of each thing: whether a deep page costs more than the first
// (githost/githost#220).
//
//   node tests/system/rows-pages.ts [items]
//
// `items` is how many of each thing the lists hold (60 when not given, at least 20). Run it at two sizes to
// see whether a first page costs more as its list grows.
//
// In the rows world (rows-world.ts). Each page is asked for alone, once its first has warmed the
// objects, and its rows are everything it caused. Prints a Markdown table: a list a line, the rows read at
// each page, what each skipped row costs, the same last page reached by its links, and what the Link
// header's next page carries. Under the table, what each first page's rows went on: its uses, and their
// costliest statements.
// What it couldn't make or read is listed under it, and the rest goes on.
import {
  actionsQuiet,
  causedUses,
  field,
  readWindow,
  statementName,
  traceNow,
  useKey,
  wholeRows,
  type Use,
} from "./rows.ts";
import { startWorld } from "./rows-world.ts";

/** How many of each thing the lists hold. */
const ITEMS = Number(process.argv[2] ?? 60);
if (!Number.isInteger(ITEMS) || ITEMS < 20)
  throw new Error("items is a whole number, 20 or more");
const PER_PAGE = 2;
/** The last is the list's last full page. */
const PAGES = [1, 2, 10, ITEMS / PER_PAGE] as const;

const world = await startWorld();
const { base, repo, issue, writer, reader } = world;
const api = `/api/v3/repos/${repo}`;
const problems: string[] = [];

async function ask(
  method: string,
  path: string,
  token: string,
  body?: unknown,
): Promise<{ json: unknown; link: string }> {
  const res = await fetch(base + path, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (!res.ok)
    throw new Error(
      `${method} ${path}: ${String(res.status)} ${text.slice(0, 300)}`,
    );
  const json: unknown = text === "" ? null : JSON.parse(text);
  return { json, link: res.headers.get("link") ?? "" };
}

/** Make one kind of thing; a failure is said at the end, and the other kinds go on. */
async function fill(what: string, make: () => Promise<void>): Promise<void> {
  try {
    await make();
  } catch (error) {
    problems.push(`making ${what}: ${String(error)}`);
  }
}

/** `one`, for each of the ITEMS, in turn. */
async function each(one: (i: number) => Promise<unknown>): Promise<void> {
  for (let i = 0; i < ITEMS; i++) await one(i);
}

const post = async (path: string, body: unknown): Promise<unknown> =>
  (await ask("POST", api + path, writer.token, body)).json;

/** The items a list answered: its array, or the one array in its object (`workflow_runs`, `jobs`, …). */
function itemsIn(json: unknown): number {
  if (Array.isArray(json)) return json.length;
  if (typeof json !== "object" || json === null) return 0;
  const list: unknown = Object.values(json).find((v) => Array.isArray(v));
  return Array.isArray(list) ? list.length : 0;
}

/** A use's rows and its costliest statements', a line each. */
const whereSpent = (u: Use): string[] => [
  `  ${String(u.read)} ${useKey(u)}`,
  ...u.top.map((s) => `    ${String(s.read)} ${statementName(s)}`),
];

try {
  const sha = String(
    field((await ask("GET", `${api}/commits/main`, writer.token)).json, "sha"),
  );
  let deployment = 0;
  let jobsRun = 0;
  await fill("issues, each naming the reader", () =>
    each((i) =>
      post("/issues", {
        title: `page ${String(i)}`,
        body: `@acceptance-agents/${reader.name}`,
      }),
    ),
  );
  await fill("comments", () =>
    each((i) =>
      post(`/issues/${String(issue)}/comments`, { body: `page ${String(i)}` }),
    ),
  );
  await fill("branches", () => world.growWork(ITEMS));
  await fill("pull requests", () =>
    each((i) =>
      i === 0
        ? Promise.resolve() // growWork opened the first branch's
        : post("/pulls", {
            title: `page ${String(i)}`,
            head: `work-1-${String(i)}`,
            base: "release",
          }),
    ),
  );
  await fill("tags", () =>
    each((i) => post("/git/refs", { ref: `refs/tags/t${String(i)}`, sha })),
  );
  await fill("releases", () =>
    each((i) => post("/releases", { tag_name: `t${String(i)}` })),
  );
  await fill("check runs", () =>
    each((i) =>
      post("/check-runs", {
        name: `check ${String(i)}`,
        head_sha: sha,
        status: "completed",
        conclusion: "success",
      }),
    ),
  );
  await fill("commit statuses", () =>
    each((i) =>
      post(`/statuses/${sha}`, {
        state: "success",
        context: `status ${String(i)}`,
      }),
    ),
  );
  await fill("deployments", () =>
    each(async (i) => {
      const made = await post("/deployments", {
        ref: "main",
        environment: `place-${String(i)}`,
        required_contexts: [],
        auto_merge: false,
      });
      deployment = Number(field(made, "id"));
    }),
  );
  await fill("deployment statuses", () =>
    each(() =>
      post(`/deployments/${String(deployment)}/statuses`, {
        state: "in_progress",
      }),
    ),
  );
  // A runner githost doesn't have, so each job fails before its first step and nothing runs.
  await fill("workflow runs", async () => {
    const file = (name: string, jobs: string): Promise<unknown> =>
      ask(
        "PUT",
        `${api}/contents/.github/workflows/${name}.yml`,
        writer.token,
        {
          message: name,
          branch: "main",
          content: Buffer.from(
            `name: ${name}\non: workflow_dispatch\njobs:\n  one:\n    runs-on: windows-latest\n${jobs}    steps:\n      - run: echo\n`,
          ).toString("base64"),
        },
      );
    const many = Array.from({ length: ITEMS }, (_, i) => i).join(", ");
    await file("runs", "");
    await file("jobs", `    strategy:\n      matrix:\n        n: [${many}]\n`);
    await each(() =>
      post("/actions/workflows/runs.yml/dispatches", { ref: "main" }),
    );
    await post("/actions/workflows/jobs.yml/dispatches", { ref: "main" });
    await actionsQuiet(base);
    const { json } = await ask(
      "GET",
      `${api}/actions/workflows/jobs.yml/runs`,
      writer.token,
    );
    jobsRun = Number(field(json, "workflow_runs", "0", "id"));
  });

  const lists: readonly (readonly [string, string, string])[] = [
    ["issues", `${api}/issues?state=all`, writer.token],
    ["pull requests", `${api}/pulls?state=all`, writer.token],
    [
      "an issue's comments",
      `${api}/issues/${String(issue)}/comments`,
      writer.token,
    ],
    ["the repository's comments", `${api}/issues/comments`, writer.token],
    ["branches", `${api}/branches`, writer.token],
    ["tags", `${api}/tags`, writer.token],
    ["ref activity", `${api}/activity`, writer.token],
    ["releases", `${api}/releases`, writer.token],
    ["a commit's check runs", `${api}/commits/${sha}/check-runs`, writer.token],
    ["a commit's statuses", `${api}/commits/${sha}/statuses`, writer.token],
    ["deployments", `${api}/deployments`, writer.token],
    [
      "a deployment's statuses",
      `${api}/deployments/${String(deployment)}/statuses`,
      writer.token,
    ],
    ["workflow runs", `${api}/actions/runs`, writer.token],
    [
      "one workflow's runs",
      `${api}/actions/workflows/runs.yml/runs`,
      writer.token,
    ],
    ["runs by status", `${api}/actions/runs?status=failure`, writer.token],
    [
      "a run's jobs",
      `${api}/actions/runs/${String(jobsRun)}/jobs`,
      writer.token,
    ],
    ["notifications", "/api/v3/notifications?all=true", reader.token],
  ];
  const lines: string[] = [];
  const spent: string[] = [];
  for (const [name, path, token] of lists) {
    const at = (page: number): string =>
      `${path}${path.includes("?") ? "&" : "?"}per_page=${String(PER_PAGE)}&page=${String(page)}`;
    /** A page's items and the next page's path, as the Link header gives it. */
    const page = async (
      url: string,
    ): Promise<{ got: number; next: string | undefined }> => {
      const { json, link } = await ask("GET", url, token);
      const next = /<([^>]*)>; rel="next"/.exec(link)?.[1];
      const to = next === undefined ? undefined : new URL(next, base);
      return {
        got: itemsIn(json),
        next: to === undefined ? undefined : to.pathname + to.search,
      };
    };
    /** A page asked for alone: the rows it caused, and how many items if it wasn't full. */
    const cost = async (
      url: string,
    ): Promise<{ read: number; cell: string; uses: readonly Use[] }> => {
      await actionsQuiet(base);
      const since = await traceNow(base);
      const { got } = await page(url);
      await actionsQuiet(base);
      const uses = causedUses(await readWindow(base, since));
      const { read } = wholeRows(uses);
      return {
        read,
        uses,
        cell: `${String(read)}${got === PER_PAGE ? "" : ` (${String(got)} items)`}`,
      };
    };
    try {
      // Warm, and what the Link header offers as the next page.
      const { next } = await page(at(1));
      const by =
        next === undefined
          ? "none"
          : [...new URL(next, base).searchParams.keys()]
              .filter((k) => k !== "per_page")
              .join(", ");
      const cells: string[] = [];
      const reads: number[] = [];
      for (const n of PAGES) {
        const { read, cell, uses } = await cost(at(n));
        if (n === 1) spent.push(`${name}:`, ...uses.flatMap(whereSpent));
        reads.push(read);
        cells.push(cell);
      }
      // The last page again, reached as a client that follows links does: only its own read is measured.
      let last = next;
      for (let n = 2; n < PAGES[3] && last !== undefined; n++)
        last = (await page(last)).next;
      cells.push(last === undefined ? "no link" : (await cost(last)).cell);
      const skipped = (PAGES[3] - PAGES[1]) * PER_PAGE;
      const slope = ((reads[3] ?? 0) - (reads[1] ?? 0)) / skipped;
      lines.push(
        `| ${name} | ${cells.join(" | ")} | ${by} | ${slope.toFixed(2)} |`,
      );
      console.error(lines.at(-1));
    } catch (error) {
      problems.push(`reading ${name}: ${String(error)}`);
    }
  }
  console.log(
    `rows read a page, ${String(PER_PAGE)} a page, of ${String(ITEMS)} each:\n\n| List | ${PAGES.map((p) => `page ${String(p)}`).join(" | ")} | last page, by links | Link's next | rows per row skipped |\n|---|${"--:|".repeat(PAGES.length + 1)}---|--:|\n${lines.join("\n")}`,
  );
  console.log(`\nwhat a first page's rows went on:\n\n${spent.join("\n")}`);
  if (problems.length > 0)
    console.log(`\nnot measured as meant:\n${problems.join("\n")}`);
} finally {
  await world.stop();
}
