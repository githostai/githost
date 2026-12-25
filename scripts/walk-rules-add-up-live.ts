// Whether two branch rules over one branch both count on a deployed githost, a ruleset reads back as it was written, and
// an agent's work is saved under a rule on every branch (githost#1047, #1048, #1051); and whether gh asks a team and an
// agent for a review (#1035). One test account, with git and gh:
//
//   GITHOST_WALK_TOKEN="$(cat <file>)" node scripts/live.ts --stand-in <login> scripts/walk-rules-add-up-live.ts
//
// It makes an organization of its own, with one private repository, one team and two agents that never run, and deletes
// it all at the end.
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LiveWalk } from "./live.ts";

export const minutes = 15;

const at = (body: unknown, key: string): unknown =>
  Reflect.get(Object(body), key);

function field(body: unknown, key: string): string {
  const v = at(body, key);
  if (typeof v === "string" || typeof v === "number") return String(v);
  throw new Error("no " + key);
}

interface Ran {
  readonly ok: boolean;
  readonly said: string;
}

export default async function walk(w: LiveWalk): Promise<void> {
  const { page, base, step, check, api, shot } = w;
  page.setDefaultTimeout(30_000);
  const org = `walk-64-rules-${Date.now().toString(36)}`;
  const repo = `${org}/lamps`;
  const dir = await mkdtemp(join(tmpdir(), "rules-add-up-"));
  let secret = "";
  const run = (what: string, ...args: string[]): Promise<Ran> =>
    new Promise((done) => {
      execFile(
        what,
        args,
        {
          cwd: join(dir, "clone"),
          env: {
            ...process.env,
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_TERMINAL_PROMPT: "0",
            RULE_WALK_TOKEN: secret,
            GH_CONFIG_DIR: join(dir, "gh"),
            GH_HOST: new URL(base).host,
            GH_ENTERPRISE_TOKEN: secret,
            GH_PROMPT_DISABLED: "1",
          },
          timeout: 90_000,
        },
        (error, stdout, stderr) => {
          done({
            ok: error === null,
            said: (stdout + stderr)
              .split("\n")
              .filter(
                (l) =>
                  what === "gh" || /^remote:|rejected|error:|fatal:/.test(l),
              )
              .map((l) => l.trim())
              .join("\n"),
          });
        },
      );
    });
  const git = (...args: string[]): Promise<Ran> =>
    run(
      "git",
      "-c",
      "user.name=lamp",
      "-c",
      "user.email=walk@example.com",
      "-c",
      "credential.helper=",
      "-c",
      'credential.helper=!f() { echo username=x; echo "password=$RULE_WALK_TOKEN"; }; f',
      ...args,
    );
  const mine = async (
    method: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> => {
    const r = await api(method, path, body);
    if (r.status >= 300) {
      check(`${method} ${path}`, false, [r.status, at(r.body, "message")]);
      throw new Error("it can't go on without that");
    }
    return r.body;
  };
  let changes = 0;
  const commit = async (): Promise<void> => {
    changes += 1;
    await writeFile(join(dir, "clone", `lamp-${String(changes)}.md`), "Lit.\n");
    await git("add", "-A");
    await git("commit", "-qm", `Light lamp ${String(changes)}`);
  };
  const push = (to: string): Promise<Ran> =>
    git("push", "origin", `HEAD:refs/heads/${to}`);
  const words = async (): Promise<string> =>
    (await page.locator("main").innerText()).replace(/\s+/g, " ");
  const views = async (name: string): Promise<void> => {
    for (const [width, colorScheme] of [
      [1440, "light"],
      [390, "dark"],
    ] as const) {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme });
      await shot(`${name}-${String(width)}-${colorScheme}`, true);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };

  let made = false;
  const agents: string[] = [];
  try {
    step("makes the organization, its repository, its team and two agents");
    await page.goto(`${base}/organizations/new`);
    await page.fill("#org-login", org);
    await page
      .locator("main")
      .getByRole("button", { name: "Create organization", exact: true })
      .click();
    await page.waitForURL((u) => u.pathname !== "/organizations/new");
    made = (await api("GET", `/orgs/${org}`)).status === 200;
    check("the organization is made", made);
    if (!made) return;
    await mine("POST", `/orgs/${org}/repos`, {
      name: "lamps",
      description: "A scratch repository for trying two branch rules.",
      private: true,
      auto_init: true,
    });
    await mine("POST", `/orgs/${org}/teams`, { name: "Keepers" });
    await mine("PUT", `/orgs/${org}/teams/keepers/repos/${repo}`, {
      permission: "push",
    });
    for (const name of ["lamp", "wick"]) {
      const a = await mine("POST", `/orgs/${org}/agents`, {
        name,
        // Every one: an organization's agent with only some isn't shown its teams, and gh looks there for one.
        repositories: "all",
        role: "write",
      });
      agents.push(name);
      if (name === "lamp") secret = field(a, "token");
    }

    step("its agent opens a pull request with gh, and asks for reviews");
    await writeFile(join(dir, "x"), "");
    const cloned = await new Promise<boolean>((done) => {
      execFile("mkdir", ["-p", join(dir, "clone"), join(dir, "gh")], (e) => {
        done(e === null);
      });
    });
    check("a folder to work in", cloned);
    const clone = await git("clone", "-q", `${base}/${repo}.git`, ".");
    check("the agent clones it", clone.ok, clone.said);
    await git("checkout", "-q", "-b", "second-lamp");
    await commit();
    const first = await push("second-lamp");
    check("it pushes a branch", first.ok, first.said);
    const opened = await run(
      "gh",
      "pr",
      "create",
      "--repo",
      repo,
      "--head",
      "second-lamp",
      "--base",
      "main",
      "--title",
      "Light a second lamp",
      "--body",
      "One more by the door.",
      "--reviewer",
      `${org}/keepers`,
    );
    check("gh pr create asks a team", opened.ok, opened.said);
    const edited = await run(
      "gh",
      "pr",
      "edit",
      "1",
      "--repo",
      repo,
      "--add-reviewer",
      `${org}/wick`,
    );
    check("gh pr edit asks an agent", edited.ok, edited.said);
    const asked = JSON.stringify(
      await mine("GET", `/repos/${repo}/pulls/1/requested_reviewers`),
    );
    check(
      "both are asked",
      asked.includes('"slug":"keepers"') && asked.includes(`${org}/wick"`),
      asked.slice(0, 400),
    );

    step("two rules over main");
    await mine("PUT", `/repos/${repo}/branches/main/protection`, {
      required_pull_request_reviews: null,
      required_status_checks: null,
      enforce_admins: true,
      restrictions: null,
    });
    const written = {
      name: "Every branch, twice read",
      target: "branch",
      enforcement: "active",
      conditions: { ref_name: { include: ["~ALL"], exclude: [] } },
      rules: [
        { type: "deletion" },
        { type: "non_fast_forward" },
        { type: "required_linear_history" },
        {
          type: "pull_request",
          parameters: {
            required_approving_review_count: 1,
            dismiss_stale_reviews_on_push: false,
            require_code_owner_review: false,
            require_last_push_approval: false,
            required_review_thread_resolution: false,
          },
        },
        {
          type: "required_status_checks",
          parameters: {
            required_status_checks: [{ context: "test" }],
            strict_required_status_checks_policy: false,
            do_not_enforce_on_create: false,
          },
        },
      ],
    };
    const set = await mine("POST", `/repos/${repo}/rulesets`, written);
    const read = await mine(
      "GET",
      `/repos/${repo}/rulesets/${field(set, "id")}`,
    );
    check(
      "it keeps its name",
      at(read, "name") === written.name,
      at(read, "name"),
    );
    check(
      "and that its checks hold a new branch",
      JSON.stringify(read).includes('"do_not_enforce_on_create":false'),
      at(read, "rules"),
    );

    step("both rules hold the pull request");
    const held = await api("PUT", `/repos/${repo}/pulls/1/merge`, {
      merge_method: "squash",
    });
    check(
      "main's own rule asks for nothing, and the merge is refused all the same",
      held.status === 405,
      [held.status, at(held.body, "message")],
    );
    const settings = `${base}/${repo}/settings/branches`;
    await page.goto(settings);
    await views("rules");
    await page.goto(`${settings}/main`);
    check(
      "main's page says another rule counts",
      (await words()).includes("Another rule counts here too."),
    );
    await views("rule-main");
    await page.goto(`${base}/${repo}/pull/1`);
    await views("pull-held");

    step("an agent's work is saved under the rule on every branch");
    await commit();
    const branch = await push("third-lamp");
    check("an ordinary new branch is refused", !branch.ok, branch.said);
    const stamp = new Date().toISOString().replace(/[-:]|\.\d+/g, "");
    const save = `ended/${org}/lamp/${stamp}`;
    const saved = await push(save);
    check("its save is taken", saved.ok, saved.said);
    await commit();
    const more = await push(save);
    check("and what's added to it", more.ok, more.said);

    step("the broad rule leaves main out");
    await page.goto(`${settings}/**`);
    await page.locator("#except").fill("main");
    await page.locator('button[name="action"][value="except"]').click();
    await page.waitForURL(/done=/);
    check(
      "the rule's page keeps what it leaves out",
      (await page.locator("#except").inputValue()) === "main",
    );
    await views("rule-every-branch");
    const merged = await api("PUT", `/repos/${repo}/pulls/1/merge`, {
      merge_method: "squash",
    });
    check("now the pull request merges", merged.status === 200, [
      merged.status,
      at(merged.body, "message"),
    ]);
  } finally {
    step("deletes what it made");
    await rm(dir, { recursive: true, force: true });
    if (made) {
      for (const name of agents) {
        const r = await api("POST", `/agents/${org}/${name}/revoke`);
        check(`${name} is retired`, r.status < 300, r.status);
      }
      const r = await api("DELETE", `/repos/${repo}`);
      check("the repository is deleted", r.status === 204, r.status);
      const o = await api("DELETE", `/orgs/${org}`);
      check("the organization is deleted", o.status < 300, o.status);
    }
  }
}
