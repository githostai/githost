// Use mods for real on a running demo (scripts/demo-team.ts): land a register.ts on harbor/host
// with a hook that comments and starts an agent on a labeled issue, and a pre-receive hook; label
// an issue; report the started session's usage as its runner would; print what happened.
//   BASE=http://127.0.0.1:8851 SEED=<workdir>/seed.json node use-mods.ts
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BASE = process.env.BASE ?? "http://127.0.0.1:8851";
const seed = JSON.parse(readFileSync(process.env.SEED ?? "", "utf8")) as Record<
  string,
  unknown
>;
const pick = (k: string): string => {
  const v = seed[k];
  if (typeof v !== "string")
    throw new Error(`seed.json has no ${k}: ${Object.keys(seed).join(", ")}`);
  return v;
};
const MARA = pick(process.env.TOKEN_KEY ?? "token");
const REPO = "harbor/host";
const AGENT = process.env.AGENT ?? "harbor/lead";
const ON = process.env.ON ?? REPO;

async function call(
  method: string,
  path: string,
  body?: unknown,
  token = MARA,
): Promise<{ status: number; json: any }> {
  const r = await fetch(BASE + path, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/vnd.github+json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await r.text();
  let json: any = text;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: r.status, json };
}

const REGISTER = `export function register(on) {
  // A labeled issue gets an agent on it, and says so.
  on("issues.labeled", { start: "${AGENT}" }, function tryIt($, e) {
    if (e.label.name !== "try") return;
    $.comment({ issue: e.issue.number }, "Starting ${AGENT} on this.");
    $.start({ goal: e.issue.number, message: "Look into this issue and say what you find." });
  });
  // No file named forbidden.txt on any branch.
  on("pre-receive", { name: "noForbidden", paths: ["**/forbidden.txt", "forbidden.txt"] }, function noForbidden($, e, next) {
    if (e.changes.some((c) => c.status !== "D")) return { refuse: "forbidden.txt isn't allowed here: rename it." };
    return next(e);
  });
}
`;

const step = process.argv[2] ?? "land";
if (step === "land") {
  const at = await call(
    "GET",
    `/api/v3/repos/${REPO}/contents/.githost/register.ts`,
  );
  const put = await call(
    "PUT",
    `/api/v3/repos/${REPO}/contents/.githost/register.ts`,
    {
      message: "mods: start an agent on a labeled issue; refuse forbidden.txt",
      content: Buffer.from(REGISTER).toString("base64"),
      ...(at.status === 200 ? { sha: at.json.sha } : {}),
    },
  );
  console.log("land", put.status, put.json?.commit?.sha ?? put.json);
} else if (step === "label") {
  const made = await call("POST", `/api/v3/repos/${REPO}/issues`, {
    title: "Try the mod",
    body: "Label me.",
  });
  console.log("issue", made.status, made.json.number);
  const l = await call(
    "POST",
    `/api/v3/repos/${REPO}/issues/${made.json.number}/labels`,
    { labels: ["try"] },
  );
  console.log("label", l.status);
} else if (step === "look") {
  const newest = await call(
    "GET",
    `/api/v3/repos/${ON}/issues?state=all&sort=created&direction=desc&per_page=${process.argv[3] ?? "3"}`,
  );
  for (const i of newest.json as any[]) {
    const c = await call(
      "GET",
      `/api/v3/repos/${ON}/issues/${i.number}/comments`,
    );
    console.log(
      `#${i.number} ${i.title} [${i.state}; ${i.labels?.map((l: any) => l.name).join(",")}] by ${i.user?.login}`,
    );
    console.log(
      "comments",
      c.status,
      JSON.stringify(
        (c.json as any[]).map?.((x) => ({
          user: x.user?.login,
          avatar: x.user?.avatar_url,
          html: x.user?.html_url,
          body: x.body,
        })) ?? c.json,
        null,
        1,
      ),
    );
  }
  const h = await call("GET", `/api/v3/repos/${REPO}/push-hooks?per_page=10`);
  console.log(
    "runs",
    JSON.stringify(
      (h.json.runs ?? h.json).slice?.(0, 6) ?? h.json,
      null,
      1,
    ).slice(0, 3000),
  );
} else if (step === "run") {
  // As the team's runner: take the start the hook asked for, and report what the session spent.
  const runner = (seed.runner as { token: string }).token;
  const usd = Number(process.argv[3] ?? "1.5");
  const R = (method: string, path: string, body?: unknown) =>
    call(method, `/api/runner${path}`, body, runner);
  // Take what's waiting; only the start for AGENT gets usage, and then sleeps, as a runner's
  // session does between turns. With usd 0, only print what's waiting (a wake is a job of its own).
  let job: {
    id: number;
    session: number;
    agent?: unknown;
    kind?: string;
  } | null = null;
  for (let i = 0; i < 5; i++) {
    const got = await R("POST", "/jobs/take", { wait: 5 });
    const j = got.json.job as typeof job;
    console.log("job", got.status, JSON.stringify(j).slice(0, 900));
    if (j === null || j === undefined) break;
    if (
      usd > 0 &&
      job === null &&
      JSON.stringify(j).includes(AGENT) &&
      j.kind !== "wake"
    ) {
      job = j;
      break;
    }
    const ack = await R("POST", `/jobs/${j.id}/ack`, { ok: true });
    console.log("ack", ack.status);
    // A wake for AGENT: its session hears what waits, acks it, and sleeps again, as a turn does.
    if (j.kind === "wake" && JSON.stringify(j).includes(AGENT)) {
      const t = (await R("POST", `/sessions/${j.session}/token`)).json
        .token as string;
      for (let k = 0; k < 4; k++) {
        const took = await call("GET", "/api/v3/notifications?wait=1", undefined, t);
        const d = took.json?.delivery ?? took.json;
        const id = d?.deliveryId ?? d?.delivery_id ?? d?.id;
        console.log(
          "heard",
          took.status,
          JSON.stringify(
            (d?.lines ?? []).map((l: any) => [l.reason, l.tier, l.subject?.type, l.subject?.title]),
          ),
        );
        if (typeof id !== "string") break;
        const acked = await call("POST", `/api/v3/notifications/deliveries/${id}/ack`, {}, t);
        console.log("acked", acked.status);
      }
      const slept = await R("POST", `/sessions/${j.session}/state`, { state: "asleep" });
      console.log("asleep again", slept.status);
    }
  }
  if (job !== null) {
    const ack = await R("POST", `/jobs/${job.id}/ack`, {
      ok: true,
      native_id: "a1b2c3d4-0b7f-4a52-9a43-000000000001",
      workdir: "/srv/harbor/agents/try",
    });
    console.log("ack", ack.status);
    const t = (await R("POST", `/sessions/${job.session}/token`)).json
      .token as string;
    const u = await call(
      "POST",
      `/api/v3/users/${AGENT}/sessions/${job.session}/usage`,
      {
        turns: [
          {
            turn: `try-${Date.now()}`,
            state: "idle",
            at: new Date().toISOString(),
            usage: [
              {
                model: "claude-opus-5-5",
                requests: 3,
                input_tokens: 1000,
                output_tokens: Math.round(usd / 20e-6),
                cache_creation_input_tokens: 0,
                cache_read_input_tokens: 0,
              },
            ],
          },
        ],
      },
      t,
    );
    console.log("usage", u.status, JSON.stringify(u.json).slice(0, 300));
    // As the session's harness does as it starts: it takes once, so its Inbox has been listened to
    // and may be woken (an Inbox never listened to has no session to wake).
    const took = await call("GET", "/api/v3/notifications?wait=1", undefined, t);
    console.log("took", took.status);
    const slept = await R("POST", `/sessions/${job.session}/state`, {
      state: "asleep",
    });
    console.log(
      "asleep",
      job.session,
      slept.status,
      JSON.stringify(slept.json).slice(0, 200),
    );
  }
} else if (step === "refuse") {
  // A push that adds forbidden.txt, by the owner and by an agent with write that isn't an admin; then one that doesn't.
  const writer = process.env.WRITER ?? "harbor/lead";
  const made = await call("POST", `/api/v3/users/${writer}/tokens`, {
    name: `use-mods-${Date.now()}`,
    permissions: { contents: "write" },
  });
  if (typeof made.json.token !== "string")
    throw new Error(
      `a token for ${writer}: ${made.status} ${JSON.stringify(made.json)}`,
    );
  for (const [who, token] of [
    ["mara", MARA],
    [writer, made.json.token as string],
  ] as const)
    for (const file of ["forbidden.txt", "allowed.txt"]) {
      const dir = mkdtempSync(join(tmpdir(), "use-mods-"));
      const git = (...a: string[]) =>
        execFileSync("git", ["-C", dir, ...a], {
          stdio: "pipe",
          env: {
            ...process.env,
            GIT_TERMINAL_PROMPT: "0",
            GIT_CONFIG_GLOBAL: "/dev/null",
          },
        });
      const url = `${BASE.replace("://", `://${encodeURIComponent(who)}:${token}@`)}/${REPO}.git`;
      git("clone", "-q", "--depth", "1", url, ".");
      writeFileSync(join(dir, file), "hi\n");
      git("add", file);
      git(
        "-c",
        "user.name=try",
        "-c",
        "user.email=try@example.invalid",
        "commit",
        "-qm",
        `try ${file}`,
      );
      const p = spawnSync(
        "git",
        ["-C", dir, "push", "origin", `HEAD:refs/heads/try-${Date.now()}`],
        { encoding: "utf8" },
      );
      console.log(
        `${who} pushes ${file}: exit ${p.status}\n${p.stderr.replaceAll(token, "…").trim()}\n`,
      );
    }
  const h = await call(
    "GET",
    `/api/v3/repos/${REPO}/push-hooks?per_page=6`,
    undefined,
    made.json.token,
  );
  console.log(
    `${writer} reads push-hooks:`,
    h.status,
    JSON.stringify(
      {
        registration: h.json.registration,
        runs: h.json.runs?.map((r: any) => [
          r.hook,
          r.outcome,
          r.message,
          r.pusher.login,
        ]),
      },
      null,
      1,
    ).slice(0, 2500),
  );
  const put = await call(
    "PUT",
    `/api/v3/repos/${REPO}/contents/forbidden.txt`,
    {
      message: "by the API",
      content: Buffer.from("hi").toString("base64"),
      branch: "main",
    },
    made.json.token,
  );
  console.log(
    `${writer} writes forbidden.txt over the API:`,
    put.status,
    put.json.message,
  );
} else if (step === "limited-land") {
  // harbor/lead, with a fine-grained token, puts the starting register.ts in place: its starts are refused.
  const writer = process.env.WRITER ?? "harbor/lead";
  const made = await call("POST", `/api/v3/users/${writer}/tokens`, {
    name: `use-mods-limited-${Date.now()}`,
    permissions: { contents: "write", workflows: "write" },
  });
  const at = await call(
    "GET",
    `/api/v3/repos/${REPO}/contents/.githost/register.ts`,
  );
  const put = await call(
    "PUT",
    `/api/v3/repos/${REPO}/contents/.githost/register.ts`,
    {
      message:
        "mods: start an agent on a labeled issue, put in place with a fine-grained token",
      content: Buffer.from(
        REGISTER.replace("Starting", "Starting (again)"),
      ).toString("base64"),
      ...(at.status === 200 ? { sha: at.json.sha } : {}),
    },
    made.json.token,
  );
  console.log(
    "limited-land",
    made.status,
    put.status,
    put.json?.commit?.sha ?? put.json?.message,
  );
  const h = await call("GET", `/api/v3/repos/${REPO}/push-hooks?per_page=2`);
  console.log("landed", JSON.stringify(h.json.registration?.landed));
} else if (step === "fork") {
  // nell, with read only, forks harbor/host and proposes a register.ts with a hook of its own; then a label.
  const NELL = process.env.NELL ?? "";
  const added = await call("PUT", `/api/v3/repos/${REPO}/collaborators/nell`, {
    permission: "read",
  });
  console.log("nell reads", added.status);
  const invited = await call(
    "GET",
    "/api/v3/user/repository_invitations",
    undefined,
    NELL,
  );
  for (const i of (invited.json as any[]) ?? []) {
    const took = await call(
      "PATCH",
      `/api/v3/user/repository_invitations/${i.id}`,
      undefined,
      NELL,
    );
    console.log("nell accepts", i.id, took.status);
  }
  const fork = await call("POST", `/api/v3/repos/${REPO}/forks`, {}, NELL);
  console.log(
    "fork",
    fork.status,
    fork.json?.full_name ?? JSON.stringify(fork.json).slice(0, 300),
  );
  const theirs = fork.json?.full_name ?? "nell/host";
  for (let i = 0; i < 10; i++) {
    const at = await call(
      "GET",
      `/api/v3/repos/${theirs}/contents/.githost/register.ts`,
      undefined,
      NELL,
    );
    if (at.status === 200) {
      const put = await call(
        "PUT",
        `/api/v3/repos/${theirs}/contents/.githost/register.ts`,
        {
          message: "mods: say so on an issue labeled fork",
          content: Buffer.from(`export function register(on) {
  on("issues.labeled", function fromFork($, e) {
    if (e.label.name !== "fork") return;
    $.comment({ issue: e.issue.number }, "From nell's pull request.");
  });
}
`).toString("base64"),
          sha: at.json.sha,
        },
        NELL,
      );
      console.log("nell changes register.ts on the fork", put.status);
      break;
    }
    await new Promise((d) => setTimeout(d, 3000));
  }
  const pr = await call(
    "POST",
    `/api/v3/repos/${REPO}/pulls`,
    { title: "A mod from a fork", head: "nell:main", base: "main" },
    NELL,
  );
  console.log(
    "pull",
    pr.status,
    pr.json?.number ?? JSON.stringify(pr.json).slice(0, 300),
  );
  const direct = await call(
    "PUT",
    `/api/v3/repos/${REPO}/contents/.githost/register.ts`,
    {
      message: "nell, directly",
      content: Buffer.from("export function register(on) {}\n").toString(
        "base64",
      ),
    },
    NELL,
  );
  console.log(
    "nell writes register.ts on harbor/host directly",
    direct.status,
    direct.json?.message,
  );
} else if (step === "merge") {
  const pulls = await call(
    "GET",
    `/api/v3/repos/${REPO}/pulls?state=open&per_page=50`,
  );
  const pr = (pulls.json as any[]).find((p) => p.title === "A mod from a fork");
  const m = await call(
    "PUT",
    `/api/v3/repos/${REPO}/pulls/${pr?.number}/merge`,
    { merge_method: "merge" },
  );
  console.log(
    "mara merges",
    pr?.number,
    m.status,
    m.json?.sha ?? m.json?.message,
  );
} else if (step === "relabel") {
  // Take every label off the newest issue, then put "fork" back, as two writes a second apart.
  const newest = await call(
    "GET",
    `/api/v3/repos/${REPO}/issues?state=all&sort=created&direction=desc&per_page=1`,
  );
  const n = newest.json[0].number;
  const off = await call("PUT", `/api/v3/repos/${REPO}/issues/${n}/labels`, {
    labels: [],
  });
  await new Promise((d) => setTimeout(d, 1000));
  const on = await call("PUT", `/api/v3/repos/${REPO}/issues/${n}/labels`, {
    labels: ["fork"],
  });
  console.log("relabel", n, off.status, on.status);
} else if (step === "get") {
  const r = await call(
    process.argv[4] ?? "GET",
    process.argv[3] ?? "/",
    process.argv[5] === undefined ? undefined : JSON.parse(process.argv[5]),
  );
  console.log(r.status, JSON.stringify(r.json, null, 1).slice(0, 4000));
}

// What a workflow's job, and a mod, say to a sleeping agent, and where issues are files.
const wf = (name: string, label: string, run: string): string => `name: ${name}
on:
  issues:
    types: [labeled]
permissions:
  issues: write
jobs:
  say:
    if: github.event.label.name == '${label}'
    runs-on: ubuntu-latest
    steps:
      - run: |
${run
  .split("\n")
  .map((l) => "          " + l)
  .join("\n")}
        env:
          GH: \${{ github.token }}
          N: \${{ github.event.issue.number }}
          API: \${{ github.api_url }}/repos/\${{ github.repository }}
`;
async function putFile(
  repo: string,
  path: string,
  text: string,
  message: string,
): Promise<void> {
  const at = await call("GET", `/api/v3/repos/${repo}/contents/${path}`);
  const put = await call("PUT", `/api/v3/repos/${repo}/contents/${path}`, {
    message,
    content: Buffer.from(text).toString("base64"),
    ...(at.status === 200 ? { sha: at.json.sha } : {}),
  });
  console.log("put", path, put.status, put.json?.commit?.sha ?? put.json);
}
if (step === "workflow") {
  const C = `curl -sS -w ' %{http_code}\\n' -H "Authorization: Bearer $GH"`;
  await putFile(
    ON,
    ".github/workflows/say.yml",
    wf(
      "say",
      "job",
      `${C} -X POST "$API/issues/$N/comments" -d '{"body":"@${AGENT} a job failed: please look."}'
${C} -X POST "$API/issues/$N/labels" -d '{"labels":["from-job"]}'
${C} -X PATCH "$API/issues/$N" -d '{"state":"closed"}'`,
    ),
    "ci: a job that mentions an agent",
  );
} else if (step === "mod-mention") {
  await putFile(
    ON,
    ".githost/register.ts",
    `export function register(on) {
  on("issues.labeled", function askThem($, e) {
    if (e.label.name !== "mod") return;
    $.comment({ issue: e.issue.number }, "@${AGENT} please look at this.");
  });
  on("issues.labeled", function tellThem($, e) {
    if (e.label.name !== "tell") return;
    $.notify("${AGENT}", "A labeled issue waits for you");
  });
}
`,
    "mods: mention an agent on a labeled issue",
  );
} else if (step === "issue") {
  const made = await call("POST", `/api/v3/repos/${ON}/issues`, {
    title: `Try ${process.argv[3]}`,
    body: "Label me.",
  });
  console.log("issue", made.status, made.json.number, made.json.html_url);
  const l = await call(
    "POST",
    `/api/v3/repos/${ON}/issues/${made.json.number}/labels`,
    { labels: [process.argv[3]] },
  );
  console.log("label", l.status);
}
