import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  DESCRIPTION_MAX,
  REPO_VAR,
  TOKEN_VAR,
  described,
  endDeployment,
  recordingFrom,
  startDeployment,
  type Recording,
  type Started,
} from "./deployment.ts";

const SHA = "6eccbdae70".padEnd(40, "0");
const deploy = {
  sha: SHA,
  host: "githost.ai",
  dirty: false,
  workers: ["gh-auth", "gh-web"],
};
const rec = (over: Partial<Recording> = {}): Recording => ({
  api: "https://githost.ai/api/v3",
  repo: "githost/githost",
  page: "https://githost.ai/githost/githost",
  token: "t",
  label: "43",
  ...over,
});

void test("recordingFrom: off with neither setting, and says what's missing with one", () => {
  assert.equal(recordingFrom({}), undefined);
  assert.equal(recordingFrom({ [REPO_VAR]: "", [TOKEN_VAR]: "" }), undefined);
  assert.match(
    JSON.stringify(recordingFrom({ [TOKEN_VAR]: "t" })),
    /GITHOST_DEPLOYMENTS_REPO isn't set/,
  );
  assert.match(
    JSON.stringify(
      recordingFrom({ [REPO_VAR]: "https://githost.ai/githost/githost" }),
    ),
    /GITHOST_DEPLOYMENTS_TOKEN isn't set/,
  );
});

void test("recordingFrom: a githost's API is at /api/v3, GitHub's at api.github.com", () => {
  assert.deepEqual(
    recordingFrom({
      [REPO_VAR]: "https://githost.ai/githost/githost/",
      [TOKEN_VAR]: "t",
      GITHOST_DEPLOY_LABEL: "43",
    }),
    rec(),
  );
  const gh = recordingFrom({
    [REPO_VAR]: "https://github.com/maya/notes",
    [TOKEN_VAR]: "t",
  });
  assert.equal(typeof gh === "object" ? gh.api : gh, "https://api.github.com");
  assert.equal(typeof gh === "object" ? gh.label : gh, "");
});

void test("recordingFrom: refuses an address that isn't one repository over https", () => {
  for (const address of [
    "githost/githost",
    "http://githost.ai/githost/githost",
    "https://githost.ai/githost",
    "https://githost.ai/githost/githost/issues",
  ])
    assert.equal(
      typeof recordingFrom({ [REPO_VAR]: address, [TOKEN_VAR]: "t" }),
      "string",
      address,
    );
  assert.equal(
    typeof recordingFrom({
      [REPO_VAR]: "http://127.0.0.1:8787/a/b",
      [TOKEN_VAR]: "t",
    }),
    "object",
  );
});

void test("described keeps within GitHub's 140 characters", () => {
  assert.equal(described("short"), "short");
  const long = described("x".repeat(300));
  assert.equal(long.length, DESCRIPTION_MAX);
  assert.ok(long.endsWith("…"));
});

interface Call {
  url: string;
  body: Record<string, unknown>;
  auth: string | null;
}
const fake = (answers: Response[]) => {
  const calls: Call[] = [];
  const fetcher = async (url: string, init: RequestInit) => {
    calls.push({
      url,
      body: JSON.parse(
        typeof init.body === "string" ? init.body : "",
      ) as Record<string, unknown>,
      auth: new Headers(init.headers).get("authorization"),
    });
    const next = answers.shift();
    if (next === undefined) throw new Error("no more answers");
    return next;
  };
  return { calls, fetcher };
};
/** What went wrong, or that it started. */
const why = (r: Started | string): string =>
  typeof r === "string" ? r : "started";
const STATUSES =
  "https://githost.ai/api/v3/repos/githost/githost/deployments/7/statuses";

void test("startDeployment makes the deployment of the full commit, then says it's in progress", async () => {
  const { calls, fetcher } = fake([
    Response.json({ id: 7, statuses_url: STATUSES }, { status: 201 }),
    Response.json({ id: 1 }, { status: 201 }),
  ]);
  assert.deepEqual(await startDeployment(rec(), deploy, fetcher), {
    statuses: STATUSES,
  });
  assert.equal(
    calls[0]!.url,
    "https://githost.ai/api/v3/repos/githost/githost/deployments",
  );
  assert.equal(calls[0]!.auth, "Bearer t");
  assert.deepEqual(calls[0]!.body, {
    ref: SHA,
    environment: "githost.ai",
    production_environment: true,
    required_contexts: [],
    description: "Deploy 43",
    payload: { label: "43", dirty: false, workers: ["gh-auth", "gh-web"] },
  });
  assert.equal(calls[1]!.url, STATUSES);
  assert.deepEqual(calls[1]!.body, {
    state: "in_progress",
    log_url: `https://githost.ai/githost/githost/commit/${SHA}`,
    environment_url: "https://githost.ai",
    description: "Deploy 43: started",
  });
});

void test("startDeployment: a refusal or a network failure is a sentence, never a throw", async () => {
  const refused = fake([
    new Response('{"message":"agent_grant"}', { status: 403 }),
  ]);
  assert.match(
    why(await startDeployment(rec({ label: "" }), deploy, refused.fetcher)),
    /wasn't made: 403 .*agent_grant/,
  );
  assert.equal(refused.calls[0]!.body.description, "Deploy of 6eccbdae7000");
  const down = fake([]);
  assert.match(
    why(await startDeployment(rec(), deploy, down.fetcher)),
    /no more answers/,
  );
});

// endDeployment blocks this process while it waits, so what it calls answers from another.
const SERVER = `
import { createServer } from "node:http";
import { appendFileSync } from "node:fs";
const [log, status] = process.argv.slice(1);
const server = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    appendFileSync(log, JSON.stringify({ url: req.url, body, auth: req.headers.authorization }) + "\\n");
    res.writeHead(Number(status), { "content-type": "application/json" });
    res.end("{}");
  });
});
server.listen(0, "127.0.0.1", () => process.stdout.write(String(server.address().port) + "\\n"));
`;
async function serving(
  status: number,
): Promise<{ origin: string; log: string; stop: () => void }> {
  const log = join(
    mkdtempSync(join(tmpdir(), "deployment-test-")),
    "seen.jsonl",
  );
  const child = spawn(
    process.execPath,
    ["--input-type=module", "-e", SERVER, log, String(status)],
    {
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  const port = await new Promise<string>((ok) =>
    child.stdout.once("data", (d: Buffer) => ok(d.toString().trim())),
  );
  return { origin: `http://127.0.0.1:${port}`, log, stop: () => child.kill() };
}

void test("endDeployment records the end from another process, and says what went wrong", async () => {
  const end = {
    state: "failure" as const,
    sha: SHA,
    host: "githost.ai",
    description: "Deploy 43: failed at D1 migrations",
  };
  for (const status of [201, 422]) {
    const { origin, log, stop } = await serving(status);
    try {
      const recording = rec({
        api: `${origin}/api/v3`,
        page: `${origin}/githost/githost`,
      });
      const said = endDeployment(
        recording,
        {
          statuses: `${origin}/api/v3/repos/githost/githost/deployments/7/statuses`,
        },
        end,
      );
      if (status === 201) assert.equal(said, undefined);
      else assert.match(String(said), /wasn't recorded: 422/);
      const seen = readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map(
          (l) => JSON.parse(l) as { url: string; body: string; auth: string },
        );
      assert.equal(seen.length, 1);
      assert.equal(
        seen[0]!.url,
        "/api/v3/repos/githost/githost/deployments/7/statuses",
      );
      assert.equal(seen[0]!.auth, "Bearer t");
      assert.deepEqual(JSON.parse(seen[0]!.body), {
        state: "failure",
        log_url: `${origin}/githost/githost/commit/${SHA}`,
        environment_url: "https://githost.ai",
        description: "Deploy 43: failed at D1 migrations",
      });
    } finally {
      stop();
    }
  }
});

void test("endDeployment: nothing listening is a sentence, in bounded time", () => {
  const said = endDeployment(
    rec({
      api: "http://127.0.0.1:9/api/v3",
      page: "http://127.0.0.1:9/githost/githost",
    }),
    {
      statuses:
        "http://127.0.0.1:9/api/v3/repos/githost/githost/deployments/7/statuses",
    },
    {
      state: "success",
      sha: SHA,
      host: "githost.ai",
      description: "Deploy 43: done",
    },
  );
  assert.match(String(said), /wasn't recorded/);
});
