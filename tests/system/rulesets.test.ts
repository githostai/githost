// GitHub's rulesets API on `pnpm serve:system`, through Octokit as a workflow or script calls it:
// create, update and delete write the same rules the branch rule page edits, so a ruleset that
// requires a queue is the branch's queue, read back by classic protection too. One mechanism, two
// views. Admin only, and every call within its declared subrequests.
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout } from "node:timers/promises";
import { after, before, describe, it } from "node:test";
import { Octokit } from "@octokit/rest";
import { servePort } from "../port.ts";
import {
  claimFirstAdminSession,
  claimIdp,
  signInByLink,
} from "../signin/claim.ts";
import { countSubrequests } from "./subrequests.ts";
import { holdSuiteRows } from "./rows.ts";

const ROOT = join(import.meta.dirname, "../..");
const CODE = randomBytes(32).toString("base64url");
const ADMIN = "ines";
const WRITER = "ravi";
const REPO = { owner: ADMIN, repo: "atlas" };

let serve: ChildProcess | undefined;
let closeIdp: (() => Promise<unknown>) | undefined;
let base = "";
let ready = 0;
let admin: Octokit;
let writer: Octokit;

const field = (v: unknown, k: string): unknown =>
  typeof v === "object" && v !== null ? Reflect.get(v, k) : undefined;

const kit = (token: string): Octokit =>
  new Octokit({
    baseUrl: `${base}/api/v3`,
    auth: token,
    log: { debug() {}, info() {}, warn() {}, error() {} },
  });

/** The status a refused call answered, or 0 when it wasn't refused. */
const refusal = (p: Promise<unknown>): Promise<number> =>
  p.then(
    () => 0,
    (e: unknown) => Number(field(e, "status")),
  );

before(async () => {
  const port = await servePort("");
  base = `http://127.0.0.1:${String(port)}`;
  const idp = await claimIdp(base, [ADMIN, WRITER]);
  closeIdp = idp.close;
  const child = spawn(process.execPath, ["scripts/serve-system.ts"], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      ADMIN_CLAIM: CODE,
      GITHOST_COUNT_SUBREQUESTS: "1",
      ...idp.env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  serve = child;
  let tail = "";
  createInterface({ input: child.stderr }).on("line", (l) => {
    tail = (tail + l + "\n").slice(-4000);
    if (process.env.SYSTEM_LOG === "1") console.error(l);
  });
  const up = await new Promise<boolean>((resolve) => {
    createInterface({ input: child.stdout }).on("line", (l) => {
      if (l.includes("ready")) resolve(true);
    });
    child.on("exit", () => {
      resolve(false);
    });
  });
  ok(up, `serve exited before ready:\n${tail}`);

  const claimed = await claimFirstAdminSession(base, CODE, ADMIN);
  admin = kit(claimed.token);
  await admin.request("POST /api/v3/admin/users", {
    login: WRITER,
    baseUrl: base,
  });
  const link = await fetch(`${base}/api/admin/signin/links`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${claimed.session}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ login: WRITER }),
  });
  ok(link.ok, `sign-in link: ${String(link.status)}`);
  const url = String(field(await link.json(), "url"));
  writer = kit((await signInByLink(base, url, WRITER, WRITER)).token);

  await admin.rest.repos.createForAuthenticatedUser({
    name: REPO.repo,
  });
  await admin.rest.repos.createOrUpdateFileContents({
    ...REPO,
    path: "README.md",
    message: "Start",
    content: Buffer.from("# atlas\n").toString("base64"),
  });
  const invited = await admin.rest.repos.addCollaborator({
    ...REPO,
    username: WRITER,
    permission: "push",
  });
  await writer.rest.repos.acceptInvitationForAuthenticatedUser({
    invitation_id: Number(field(invited.data, "id")),
  });
  await admin.rest.repos.updateBranchProtection({
    ...REPO,
    branch: "main",
    required_status_checks: { strict: false, contexts: ["test"] },
    enforce_admins: false,
    required_pull_request_reviews: null,
    restrictions: null,
  });
  ready = Date.now();
});

after(async () => {
  const child = serve;
  if (child !== undefined && child.exitCode === null) {
    const exited = new Promise((r) => child.on("exit", r));
    child.kill("SIGTERM");
    await exited;
  }
  await closeIdp?.();
});

const QUEUE = {
  type: "merge_queue" as const,
  parameters: {
    check_response_timeout_minutes: 45,
    grouping_strategy: "ALLGREEN" as const,
    max_entries_to_build: 5,
    max_entries_to_merge: 5,
    merge_method: "MERGE" as const,
    min_entries_to_merge: 1,
    min_entries_to_merge_wait_minutes: 0,
  },
};

void describe("rulesets on serve:system", () => {
  void it("refuses a writer, and makes nothing", async () => {
    strictEqual(
      await refusal(
        writer.rest.repos.createRepoRuleset({
          ...REPO,
          name: "release",
          enforcement: "active",
          conditions: { ref_name: { include: ["release/*"], exclude: [] } },
          rules: [{ type: "deletion" }],
        }),
      ),
      403,
    );
    const names = (await admin.rest.repos.getRepoRulesets(REPO)).data.map(
      (r) => r.name,
    );
    deepStrictEqual(names, ["main"]);
  });

  void it("requires a queue as a workflow would, on the default branch's own rule", async () => {
    const made = await admin.rest.repos.createRepoRuleset({
      ...REPO,
      name: "queue",
      enforcement: "active",
      conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
      rules: [QUEUE],
    });
    strictEqual(made.status, 201);
    deepStrictEqual(
      [
        made.data.conditions?.ref_name?.include,
        made.data.rules?.some((r) => r.type === "required_status_checks"),
        made.data.rules?.find((r) => r.type === "merge_queue")?.parameters,
      ],
      [["refs/heads/main"], true, QUEUE.parameters],
    );
    // One rule, two views: classic protection reads the ruleset's queue.
    const classic = await admin.request(
      "GET /repos/{owner}/{repo}/branches/{branch}/protection",
      { ...REPO, branch: "main" },
    );
    strictEqual(
      field(
        field(classic.data, "merge_queue"),
        "check_response_timeout_minutes",
      ),
      45,
    );
  });

  void it("creates, reads, moves and deletes a ruleset of its own", async () => {
    const rel = await admin.rest.repos.createRepoRuleset({
      ...REPO,
      name: "release",
      target: "branch",
      enforcement: "active",
      bypass_actors: [
        { actor_id: 5, actor_type: "RepositoryRole", bypass_mode: "always" },
      ],
      conditions: {
        ref_name: { include: ["refs/heads/release/*"], exclude: [] },
      },
      rules: [
        { type: "creation" },
        { type: "deletion" },
        { type: "non_fast_forward" },
        {
          type: "pull_request",
          parameters: {
            required_approving_review_count: 2,
            dismiss_stale_reviews_on_push: true,
            require_code_owner_review: false,
            require_last_push_approval: false,
            required_review_thread_resolution: true,
          },
        },
      ],
    });
    const got = await admin.rest.repos.getRepoRuleset({
      ...REPO,
      ruleset_id: rel.data.id,
    });
    deepStrictEqual(
      [
        got.data.rules?.map((r) => r.type).sort(),
        got.data.bypass_actors?.map((a) => a.actor_type),
      ],
      [
        ["creation", "deletion", "non_fast_forward", "pull_request"],
        ["RepositoryRole"],
      ],
    );
    const made = got.data.created_at;
    ok(made !== undefined && made === got.data.updated_at, "made just now");
    await setTimeout(1_100);
    const moved = await admin.rest.repos.updateRepoRuleset({
      ...REPO,
      ruleset_id: rel.data.id,
      conditions: { ref_name: { include: ["refs/heads/rel/*"], exclude: [] } },
      rules: [{ type: "deletion" }],
    });
    deepStrictEqual(
      [
        moved.data.conditions?.ref_name?.include,
        moved.data.rules?.map((r) => r.type),
      ],
      [["refs/heads/rel/*"], ["deletion"]],
    );
    // Changed, and even moved to another pattern, it was still made when it was made.
    strictEqual(moved.data.created_at, made);
    ok(String(moved.data.updated_at) > made, "and changed since");
    const names = async (): Promise<string[]> =>
      (await admin.rest.repos.getRepoRulesets(REPO)).data
        .map((r) => r.name)
        .sort();
    deepStrictEqual(await names(), ["main", "release"]);
    await admin.rest.repos.deleteRepoRuleset({
      ...REPO,
      ruleset_id: moved.data.id,
    });
    deepStrictEqual(await names(), ["main"]);
  });

  void it("holds a branch to every ruleset that covers it, less what each leaves out", async () => {
    const tip = await admin.rest.git.getRef({ ...REPO, ref: "heads/main" });
    for (const name of ["two/1", "wip/a"])
      await admin.rest.git.createRef({
        ...REPO,
        ref: `refs/heads/${name}`,
        sha: tip.data.object.sha,
      });
    const make = (
      include: string,
      exclude: string[],
      rules: { type: "deletion" | "required_linear_history" }[],
    ) =>
      admin.rest.repos.createRepoRuleset({
        ...REPO,
        name: include,
        enforcement: "active",
        conditions: { ref_name: { include: [include], exclude } },
        rules,
      });
    const all = await make(
      "~ALL",
      ["wip/**", "~DEFAULT_BRANCH"],
      [{ type: "deletion" }],
    );
    deepStrictEqual(all.data.conditions?.ref_name, {
      include: ["refs/heads/**"],
      exclude: ["refs/heads/wip/**", "refs/heads/main"],
    });
    const two = await make("two/*", [], [{ type: "required_linear_history" }]);
    const on = async (branch: string): Promise<unknown[]> =>
      (await admin.rest.repos.getBranchRules({ ...REPO, branch })).data.map(
        (r) => [r.type, r.ruleset_id],
      );
    deepStrictEqual(await on("two/1"), [
      ["required_linear_history", two.data.id],
      ["deletion", all.data.id],
    ]);
    deepStrictEqual(await on("wip/a"), []);
    // The narrower ruleset says nothing of deleting, and the broader one still refuses it.
    const gone = (name: string): Promise<number> =>
      refusal(admin.rest.git.deleteRef({ ...REPO, ref: `heads/${name}` }));
    ok((await gone("two/1")) >= 400, "two/1 isn't deleted");
    strictEqual(await gone("wip/a"), 0);
    // Left out now, it's held by its own ruleset alone. What isn't named stays as it was.
    const change = (more: object) =>
      admin.request("PUT /repos/{owner}/{repo}/rulesets/{ruleset_id}", {
        ...REPO,
        ruleset_id: all.data.id,
        ...more,
      });
    await change({ enforcement: "active" });
    deepStrictEqual((await on("two/1")).length, 2);
    // Nothing would be left of it.
    strictEqual(
      await refusal(
        change({
          conditions: { ref_name: { include: ["~ALL"], exclude: ["~ALL"] } },
        }),
      ),
      422,
    );
    await change({
      conditions: { ref_name: { include: ["~ALL"], exclude: ["two/*"] } },
    });
    strictEqual(await gone("two/1"), 0);
    for (const r of [all, two])
      await admin.rest.repos.deleteRepoRuleset({
        ...REPO,
        ruleset_id: r.data.id,
      });
  });

  void it("reads back as it was written, as a tool that manages it compares", async () => {
    const written = {
      name: "Hotfixes, checked",
      target: "branch" as const,
      enforcement: "active" as const,
      bypass_actors: [],
      conditions: {
        ref_name: { include: ["refs/heads/hotfix/*"], exclude: [] },
      },
      rules: [
        { type: "required_conversation_resolution" },
        {
          type: "required_status_checks",
          parameters: {
            strict_required_status_checks_policy: false,
            do_not_enforce_on_create: false,
            required_status_checks: [{ context: "test" }],
          },
        },
      ],
    };
    const made = await admin.request("POST /repos/{owner}/{repo}/rulesets", {
      ...REPO,
      ...(written as object),
    } as never);
    const id = Number(field(made.data, "id"));
    const { data } = await admin.rest.repos.getRepoRuleset({
      ...REPO,
      ruleset_id: id,
    });
    deepStrictEqual(
      {
        name: data.name,
        target: data.target,
        enforcement: data.enforcement,
        bypass_actors: data.bypass_actors,
        conditions: data.conditions,
        rules: data.rules,
      },
      written,
    );
    const rules = await admin.rest.repos.getBranchRules({
      ...REPO,
      branch: "hotfix/1",
    });
    deepStrictEqual(
      rules.data.map((r) => String(r.type)),
      ["required_conversation_resolution", "required_status_checks"],
    );
    // Its checks hold a new branch, which main's tip hasn't passed.
    const tip = await admin.rest.git.getRef({ ...REPO, ref: "heads/main" });
    const make = (): Promise<number> =>
      refusal(
        writer.rest.git.createRef({
          ...REPO,
          ref: "refs/heads/hotfix/1",
          sha: tip.data.object.sha,
        }),
      );
    ok((await make()) >= 400, "held until its checks pass");
    await writer.rest.repos.createCommitStatus({
      ...REPO,
      sha: tip.data.object.sha,
      state: "success",
      context: "test",
    });
    strictEqual(await make(), 0);
    await admin.rest.repos.deleteRepoRuleset({ ...REPO, ruleset_id: id });
  });

  void it("refuses by name what its rules can't hold, rather than answering with less", async () => {
    strictEqual(
      await refusal(
        admin.rest.repos.createRepoRuleset({
          ...REPO,
          name: "two",
          enforcement: "evaluate",
          conditions: { ref_name: { include: ["a", "b"], exclude: [] } },
          rules: [],
        }),
      ),
      422,
    );
  });

  void it("kept every Durable Object use within its rows ceiling", async () => {
    const over = await holdSuiteRows(base);
    ok(
      over.length === 0,
      `rows over their ceilings (routes.ts OBJECT_ROWS, a route's or a message policy's rows):\n${over.join("\n")}`,
    );
  });
  void it("kept every call within its declared subrequests", async () => {
    const count = await countSubrequests(base);
    deepStrictEqual(
      count.over.filter((e) => e.invocation.start >= ready),
      [],
    );
  });
});
