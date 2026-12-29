// Taking access away holds on the very next request, over the API and over git (docs/api/accounts.md,
// "When a change of access takes effect"), on the whole system with real credentials. Each case reads
// first, so the repository holds its owner's yes, then takes it away and reads again at once, with no
// wait and no retry: a collaborator removed, a role lowered, a member leaving an organization, and
// someone taken off a team; an approval whose giver can't write any more; and the event feed, read from a cursor held from before. The
// many-repositories case is apps/repo/test/tenant-domain.test.ts's.
import { deepStrictEqual, ok, rejects, strictEqual } from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, describe, it } from "node:test";
import { promisify } from "node:util";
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
const OWNER = "ada";
const KEEPER = "bob";
const MEMBER = "cal";
const AGENT = OWNER + "/scout";
const ORG = "acme";
const DEN = `${OWNER}/den`;
const VAULT = `${ORG}/vault`;

function field(v: unknown, ...keys: readonly string[]): unknown {
  let at: unknown = v;
  for (const k of keys) {
    if (typeof at !== "object" || at === null) return undefined;
    at = Reflect.get(at, k);
  }
  return at;
}

void describe("access taken away holds on the next request", () => {
  let serve: ChildProcess | undefined;
  let idp: { close: () => Promise<unknown> } | undefined;
  let base = "";
  let ada = "";
  let bob = "";
  let cal = "";
  let bobCookie = "";
  let calCookie = "";
  let scout = "";
  let ready = 0;

  const call = (
    credential: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Response> =>
    fetch(base + path, {
      method,
      redirect: "manual",
      headers: {
        Authorization: "Bearer " + credential,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  /** A call that must succeed; its JSON answer, or null for none. */
  async function did(
    credential: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    const res = await call(credential, method, path, body);
    const text = await res.text();
    ok(res.ok, `${method} ${path}: ${String(res.status)} ${text}`);
    return text === "" ? null : JSON.parse(text);
  }

  /** The status git gets asking for `repo`'s refs, to fetch or to push. */
  async function git(
    credential: string,
    repo: string,
    service: "git-upload-pack" | "git-receive-pack",
  ): Promise<number> {
    const res = await fetch(
      `${base}/${repo}.git/info/refs?service=${service}`,
      {
        headers: {
          Authorization:
            "Basic " + Buffer.from("x:" + credential).toString("base64"),
        },
      },
    );
    await res.arrayBuffer();
    return res.status;
  }

  /** What the API and git each answer a read of `repo`. */
  async function reads(
    credential: string,
    repo: string,
  ): Promise<{ readonly api: number; readonly git: number }> {
    const res = await call(credential, "GET", `/api/v3/repos/${repo}/issues`);
    await res.arrayBuffer();
    return {
      api: res.status,
      git: await git(credential, repo, "git-upload-pack"),
    };
  }

  const READS = { api: 200, git: 200 };
  const NOTHING = { api: 404, git: 404 };

  /** The member in the organization, whether or not the case before left them in it. */
  async function joinOrg(): Promise<void> {
    const membership = await did(
      bob,
      "PUT",
      `/api/v3/orgs/${ORG}/memberships/${MEMBER}`,
      { role: "member" },
    );
    if (field(membership, "state") !== "pending") return;
    await did(cal, "PATCH", `/api/v3/user/memberships/orgs/${ORG}`, {
      state: "active",
    });
  }

  before(async () => {
    const port = await servePort("");
    base = `http://127.0.0.1:${String(port)}`;
    const provider = await claimIdp(base, [OWNER, KEEPER, MEMBER]);
    idp = provider;
    const child = spawn(process.execPath, ["scripts/serve-system.ts"], {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: String(port),
        ADMIN_CLAIM: CODE,
        ...provider.env,
        GITHOST_COUNT_SUBREQUESTS: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    serve = child;
    let tail = "";
    createInterface({ input: child.stderr }).on("line", (l) => {
      tail = (tail + l + "\n").slice(-4000);
    });
    const up = await new Promise<boolean>((resolve) => {
      createInterface({ input: child.stdout }).on("line", (l) => {
        if (l.includes("ready")) resolve(true);
      });
      child.on("exit", () => {
        resolve(false);
      });
    });
    ok(up, "serve exited before ready:\n" + tail);

    const admin = await claimFirstAdminSession(base, CODE, OWNER);
    ada = admin.token;
    // Only the account itself makes a full token, so each signs in by the administrator's link.
    const person = async (
      login: string,
    ): Promise<{ readonly token: string; readonly session: string }> => {
      await did(ada, "POST", "/api/v3/admin/users", { login });
      // A sign-in link is made in a session the administrator signed in to, never with a token.
      const link = await did(admin.session, "POST", "/api/admin/signin/links", {
        login,
      });
      const url = String(field(link, "url"));
      return signInByLink(base, url, login, login);
    };
    // The organization is a person's own: an administrator's has only the owners it names.
    const keeper = await person(KEEPER);
    bob = keeper.token;
    bobCookie = "githost_session=" + keeper.session;
    const member = await person(MEMBER);
    cal = member.token;
    calCookie = "githost_session=" + member.session;
    scout = String(
      field(
        await did(ada, "POST", "/api/v3/user/agents", { name: "scout" }),
        "token",
      ),
    );
    await did(ada, "POST", "/api/v3/user/repos", {
      name: "den",
      private: true,
    });
    await did(bob, "POST", "/api/v3/admin/organizations", { login: ORG });
    await did(bob, "POST", `/api/v3/orgs/${ORG}/repos`, {
      name: "vault",
      private: true,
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
    await idp?.close();
  });

  const scoutAt = `/api/v3/repos/${DEN}/collaborators/${encodeURIComponent(AGENT)}`;

  void it("an agent removed from a repository", async () => {
    deepStrictEqual(await reads(scout, DEN), NOTHING);
    await did(ada, "PUT", scoutAt, { permission: "push" });
    deepStrictEqual(await reads(scout, DEN), READS);
    await did(ada, "DELETE", scoutAt);
    deepStrictEqual(await reads(scout, DEN), NOTHING);
  });

  // Every door that answers with what a repository holds is read first, so each is shown to hold it.
  void it("an agent stopped: it saves its work to ended/ and reads nothing, until it's started again", async () => {
    const mark = "stopmark" + randomBytes(8).toString("hex");
    await did(ada, "PUT", scoutAt, { permission: "push" });
    const issue = await did(ada, "POST", `/api/v3/repos/${DEN}/issues`, {
      title: mark,
      body: `${mark} for @${AGENT}`,
    });
    const graphql = async (
      credential: string,
      query: string,
      variables: unknown,
    ): Promise<unknown> => {
      const answer = await did(credential, "POST", "/api/graphql", {
        query,
        variables,
      });
      strictEqual(field(answer, "errors"), undefined, JSON.stringify(answer));
      return field(answer, "data");
    };
    // Its person's Project, with the issue on it: an agent's own account owns none, and it works in theirs.
    const viewer = await graphql(ada, "{ viewer { id } }", {});
    const made = await graphql(
      ada,
      "mutation($o: ID!, $t: String!) { createProjectV2(input: { ownerId: $o, title: $t }) { projectV2 { id number } } }",
      { o: field(viewer, "viewer", "id"), t: "Stops" },
    );
    const project = field(made, "createProjectV2", "projectV2");
    await graphql(
      ada,
      "mutation($p: ID!, $c: ID!) { addProjectV2ItemById(input: { projectId: $p, contentId: $c }) { item { id } } }",
      { p: field(project, "id"), c: field(issue, "node_id") },
    );
    const doors: readonly (readonly [string, string, unknown?])[] = [
      ["GET", `/api/v3/repos/${DEN}/issues`],
      ["GET", `/api/v3/search/issues?q=${mark}`],
      ["GET", "/api/v3/notifications"],
      [
        "GET",
        `/api/v3/users/${OWNER}/projectsV2/${String(field(project, "number"))}/items`,
      ],
      [
        "POST",
        "/api/graphql",
        {
          query: `{ repository(owner: "${OWNER}", name: "den") { issues(first: 5) { nodes { title } } } }`,
        },
      ],
      [
        "POST",
        "/api/graphql",
        {
          query: `{ search(query: "repo:${DEN} ${mark}", type: ISSUE, first: 5) { nodes { ... on Issue { title } } } }`,
        },
      ],
    ];
    const holding = async (): Promise<readonly string[]> => {
      const out: string[] = [];
      for (const [method, path, body] of doors) {
        const res = await call(scout, method, path, body);
        if ((await res.text()).includes(mark))
          out.push(path + (body === undefined ? "" : JSON.stringify(body)));
      }
      return out;
    };
    const all = doors.map(
      ([, path, body]) =>
        path + (body === undefined ? "" : JSON.stringify(body)),
    );
    // What's told is delivered a moment after the issue is opened.
    const until = Date.now() + 60_000;
    let before = await holding();
    while (before.length < all.length && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 500));
      before = await holding();
    }
    deepStrictEqual(before, all);
    deepStrictEqual(await reads(scout, DEN), READS);

    const suspended = `/api/v3/users/${encodeURIComponent(AGENT)}/suspended`;
    await did(ada, "PUT", suspended, { reason: "a test" });
    deepStrictEqual(await holding(), []);
    deepStrictEqual(await reads(scout, DEN), { api: 403, git: 403 });

    // Its work is still saved, with the same token: one new ended/ branch, and nothing else.
    const dir = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "stopped-"));
    try {
      const run = promisify(execFile);
      const inDir = async (...args: string[]): Promise<void> => {
        await run("git", args, {
          cwd: dir,
          env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
        });
      };
      await inDir("init", "-q");
      await writeFile(join(dir, "left.txt"), "not pushed\n");
      await inDir("add", "left.txt");
      await inDir(
        "-c",
        "user.name=scout",
        "-c",
        "user.email=scout@example.com",
        "commit",
        "-qm",
        "left",
      );
      const url = `${base.replace("http://", `http://x:${scout}@`)}/${DEN}.git`;
      const saved = `refs/heads/ended/${AGENT}/20261220T0400Z`;
      await inDir("push", "-q", url, `HEAD:${saved}`);
      strictEqual(
        typeof field(
          await did(
            ada,
            "GET",
            `/api/v3/repos/${DEN}/git/ref/${saved.slice("refs/".length)}`,
          ),
          "object",
          "sha",
        ),
        "string",
      );
      await rejects(inDir("push", "-q", url, "HEAD:refs/heads/other"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }

    await did(ada, "DELETE", suspended);
    deepStrictEqual(await holding(), all);
    deepStrictEqual(await reads(scout, DEN), READS);
  });

  void it("a role lowered from write to read", async () => {
    const pushes = async (): Promise<unknown> =>
      field(
        await did(scout, "GET", `/api/v3/repos/${DEN}`),
        "permissions",
        "push",
      );
    await did(ada, "PUT", scoutAt, { permission: "push" });
    deepStrictEqual(await reads(scout, DEN), READS);
    strictEqual(await pushes(), true);
    strictEqual(await git(scout, DEN, "git-receive-pack"), 200);
    await did(ada, "PUT", scoutAt, { permission: "pull" });
    strictEqual(await pushes(), false);
    strictEqual(await git(scout, DEN, "git-receive-pack"), 403);
    deepStrictEqual(await reads(scout, DEN), READS);
  });

  // Asked of the repository's Tenant as the merge is judged (apps/repo/src/merge/merge-reviewers.ts).
  void it("an approval counts while whoever gave it can write, and again once they can", async () => {
    const loft = `${OWNER}/loft`;
    const at = `/api/v3/repos/${loft}`;
    await did(ada, "POST", "/api/v3/user/repos", {
      name: "loft",
      private: true,
      auto_init: true,
    });
    const role = (login: string, permission: string): Promise<unknown> =>
      did(ada, "PUT", `${at}/collaborators/${login}`, { permission });
    for (const [login, credential] of [
      [KEEPER, bob],
      [MEMBER, cal],
    ] as const) {
      await role(login, "push");
      const invited = await did(
        credential,
        "GET",
        "/api/v3/user/repository_invitations",
      );
      for (const invite of Array.isArray(invited) ? invited : [])
        await did(
          credential,
          "PATCH",
          `/api/v3/user/repository_invitations/${String(field(invite, "id"))}`,
        );
    }
    await did(ada, "PUT", `${at}/branches/main/protection`, {
      required_status_checks: null,
      enforce_admins: true,
      required_pull_request_reviews: { required_approving_review_count: 1 },
      restrictions: null,
    });
    const main = field(
      await did(bob, "GET", `${at}/git/ref/heads/main`),
      "object",
      "sha",
    );
    await did(bob, "POST", `${at}/git/refs`, {
      ref: "refs/heads/ladder",
      sha: main,
    });
    await did(bob, "PUT", `${at}/contents/ladder.md`, {
      message: "Say where the ladder is",
      content: Buffer.from("Behind the door.\n").toString("base64"),
      branch: "ladder",
    });
    const opened = await did(bob, "POST", `${at}/pulls`, {
      title: "Say where the ladder is",
      head: "ladder",
      base: "main",
    });
    const pull = `${at}/pulls/${String(field(opened, "number"))}`;

    /** Where it stands on every surface that says so: REST, a list's GraphQL, and its page. */
    const stands = async (): Promise<readonly unknown[]> => {
      const view = await did(bob, "POST", "/api/graphql", {
        query: `{ repository(owner: "${OWNER}", name: "loft") { pullRequests(first: 5, states: OPEN) { nodes { reviewDecision mergeStateStatus } } } }`,
      });
      const row = field(
        view,
        "data",
        "repository",
        "pullRequests",
        "nodes",
        "0",
      );
      const page = await fetch(
        `${base}/${loft}/pull/${String(field(opened, "number"))}`,
        { headers: { Cookie: bobCookie } },
      );
      const text = await page.text();
      strictEqual(page.status, 200, text.slice(0, 300));
      return [
        field(await did(bob, "GET", pull), "mergeable_state"),
        field(row, "reviewDecision"),
        field(row, "mergeStateStatus"),
        // Its words, past the label shown only once the page is out of date.
        /id="merge-h"[^>]*>(?:<span class="mb-past"[^>]*>[^<]*<\/span>)?([^<]*)</.exec(
          text,
        )?.[1],
      ];
    };
    const READY = ["clean", "APPROVED", "CLEAN", "Nothing blocks merging"];
    const WAITS = ["blocked", "REVIEW_REQUIRED", "BLOCKED", "Review required"];

    await did(cal, "POST", `${pull}/reviews`, { event: "APPROVE" });
    // Whether it merges cleanly is worked out a moment after it opens.
    const until = Date.now() + 60_000;
    while (
      field(await did(bob, "GET", pull), "mergeable") !== true &&
      Date.now() < until
    )
      await new Promise((r) => setTimeout(r, 250));
    deepStrictEqual(await stands(), READY);

    const refused = async (): Promise<void> => {
      const res = await call(bob, "PUT", `${pull}/merge`, {});
      const text = await res.text();
      strictEqual(res.status, 405, text);
      ok(
        text.includes(
          "1 approval is by someone who no longer has write access",
        ),
        text,
      );
    };
    await role(MEMBER, "pull");
    deepStrictEqual(await stands(), WAITS);
    await refused();
    await did(ada, "DELETE", `${at}/collaborators/${MEMBER}`);
    deepStrictEqual(await stands(), WAITS);
    await refused();

    await role(MEMBER, "push");
    const again = await did(cal, "GET", "/api/v3/user/repository_invitations");
    for (const invite of Array.isArray(again) ? again : [])
      await did(
        cal,
        "PATCH",
        `/api/v3/user/repository_invitations/${String(field(invite, "id"))}`,
      );
    deepStrictEqual(await stands(), READY);
    strictEqual(
      field(await did(bob, "PUT", `${pull}/merge`, {}), "merged"),
      true,
    );
    // The event feed, below, counts on cal reading nothing but what the organization shows them.
    await did(ada, "DELETE", `${at}/collaborators/${MEMBER}`);
  });

  // The engine compares each change with what was approved (apps/repo/src/merge/merge-same-change.ts; #344).
  void it("the approval above a squashed pull request stays for the same change, and goes when that can't be told", async () => {
    const loft = `/api/v3/repos/${OWNER}/loft`;
    const branch = async (name: string, from: string): Promise<void> => {
      const tip = await did(bob, "GET", `${loft}/git/ref/heads/${from}`);
      await did(bob, "POST", `${loft}/git/refs`, {
        ref: "refs/heads/" + name,
        sha: field(tip, "object", "sha"),
      });
    };
    const write = async (
      on: string,
      path: string,
      text: string,
      sha?: unknown,
    ): Promise<unknown> =>
      field(
        await did(bob, "PUT", `${loft}/contents/${path}`, {
          message: `Write ${path}`,
          content: Buffer.from(text).toString("base64"),
          branch: on,
          sha,
        }),
        "content",
        "sha",
      );
    const approved = async (head: string, into: string): Promise<string> => {
      const made = await did(bob, "POST", `${loft}/pulls`, {
        title: `The ${head}`,
        head,
        base: into,
      });
      const number = String(field(made, "number"));
      await did(ada, "POST", `${loft}/pulls/${number}/reviews`, {
        event: "APPROVE",
      });
      return number;
    };
    await branch("mast", "main");
    const mast = await write("mast", "mast.md", "Oak.\n");
    const lower = await approved("mast", "main");
    await branch("sail", "mast");
    await write("sail", "sail.md", "Canvas.\n");
    const same = await approved("sail", "mast");
    // It rewrites what the lower one adds, so it conflicts with that squashed.
    await branch("pine", "mast");
    await write("pine", "mast.md", "Pine.\n", mast);
    const other = await approved("pine", "mast");

    strictEqual(
      field(
        await did(bob, "PUT", `${loft}/pulls/${lower}/merge`, {
          merge_method: "squash",
        }),
        "merged",
      ),
      true,
    );
    await did(bob, "DELETE", `${loft}/git/refs/heads/mast`);
    /** Its base, its review, and what its timeline says of its approvals. */
    const stands = async (number: string): Promise<readonly unknown[]> => {
      const events = await did(bob, "GET", `${loft}/issues/${number}/events`);
      const listed: readonly unknown[] = Array.isArray(events) ? events : [];
      const moved = listed.find(
        (e) => field(e, "event") === "automatic_base_change_succeeded",
      );
      return [
        field(await did(bob, "GET", `${loft}/pulls/${number}`), "base", "ref"),
        field(
          await did(bob, "GET", `${loft}/pulls/${number}/reviews`),
          "0",
          "state",
        ),
        field(moved, "approvals"),
      ];
    };
    const until = Date.now() + 60_000;
    while ((await stands(other))[0] !== "main" && Date.now() < until)
      await new Promise((r) => setTimeout(r, 500));
    deepStrictEqual(await stands(same), ["main", "APPROVED", "kept"]);
    deepStrictEqual(await stands(other), ["main", "DISMISSED", "unknown"]);
  });

  // Anyone may message anyone (#105): a message never waited on a repository in common, so taking
  // access away doesn't take it away either.
  void it("someone writes to another owner's agent, with no repository in common", async () => {
    const write = async (words: string): Promise<number> => {
      const res = await call(
        bob,
        "POST",
        `/api/v3/users/${encodeURIComponent(AGENT)}/messages`,
        { text: words },
      );
      await res.arrayBuffer();
      return res.status;
    };
    await did(ada, "PUT", scoutAt, { permission: "pull" });
    const text = "Is the den ready?";
    strictEqual(await write(text), 201);
    // It reaches the agent, among what has no repository: GitHub's list holds only what has one.
    const until = Date.now() + 20_000;
    let heard = "";
    while (!heard.includes(text) && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 250));
      heard = JSON.stringify(
        await did(scout, "GET", "/api/v3/user/notices?all=true"),
      );
    }
    ok(heard.includes(text), heard.slice(0, 600));
    // Only messaging is open: the den is still not bob's to read.
    const den = await call(bob, "GET", `/api/v3/repos/${DEN}`);
    await den.arrayBuffer();
    strictEqual(den.status, 404);
  });

  void it("an agent mentioned before it's let in hears of it once it is, and not before", async () => {
    const title = "Who sweeps the den?";
    const inbox = async (): Promise<string> =>
      JSON.stringify(await did(scout, "GET", "/api/v3/notifications?all=true"));
    await did(ada, "DELETE", scoutAt);
    await did(ada, "POST", `/api/v3/repos/${DEN}/issues`, {
      title,
      body: `@${AGENT} could you?`,
    });
    await new Promise((r) => setTimeout(r, 10_000));
    ok(!(await inbox()).includes(title));
    await did(ada, "PUT", scoutAt, { permission: "pull" });
    const until = Date.now() + 90_000;
    while (!(await inbox()).includes(title) && Date.now() < until)
      await new Promise((r) => setTimeout(r, 1000));
    ok((await inbox()).includes(title), await inbox());
  });

  void it("a member removed from an organization", async () => {
    deepStrictEqual(await reads(cal, VAULT), NOTHING);
    await joinOrg();
    deepStrictEqual(await reads(cal, VAULT), READS);
    await did(bob, "DELETE", `/api/v3/orgs/${ORG}/members/${MEMBER}`);
    deepStrictEqual(await reads(cal, VAULT), NOTHING);
  });

  // An owner's tokens for the organization's agents end with their place in it, however they came by it:
  // an administrator may put anyone in one (PUT /api/admin/orgs/:org/members/:login), themselves too.
  void it("an owner an administrator put there, with the agent's token they made", async () => {
    const agent = `${ORG}/porter`;
    const tokens = `/api/v3/users/${encodeURIComponent(agent)}/tokens`;
    const asked = { name: "lasting", permissions: { metadata: "read" } };
    const answers = async (token: string): Promise<number> => {
      const res = await call(token, "GET", "/api/v3/user");
      await res.arrayBuffer();
      return res.status;
    };
    await did(bob, "POST", `/api/v3/orgs/${ORG}/agents`, { name: "porter" });
    await did(ada, "PUT", `/api/admin/orgs/${ORG}/members/${OWNER}`, {
      role: "owner",
    });
    const made = String(field(await did(ada, "POST", tokens, asked), "token"));
    const kept = String(field(await did(bob, "POST", tokens, asked), "token"));
    strictEqual(await answers(made), 200);

    await did(bob, "DELETE", `/api/v3/orgs/${ORG}/members/${OWNER}`);
    // cal, neither an owner nor an administrator, may give it none (ada, an administrator, still may).
    const refused = await call(cal, "POST", tokens, asked);
    const refusal = await refused.text();
    ok(!refused.ok, refusal);
    // The organization's Account ends what they made on its queue, a moment after they leave.
    const until = Date.now() + 60_000;
    while ((await answers(made)) !== 401 && Date.now() < until)
      await new Promise((r) => setTimeout(r, 250));
    strictEqual(await answers(made), 401);
    // Only theirs: one an owner still there made goes on.
    strictEqual(await answers(kept), 200);
  });

  void it("someone taken off a team, its grant their only way in", async () => {
    await did(bob, "PATCH", `/api/v3/orgs/${ORG}`, {
      default_repository_permission: "none",
    });
    await joinOrg();
    deepStrictEqual(await reads(cal, VAULT), NOTHING);
    await did(bob, "POST", `/api/v3/orgs/${ORG}/teams`, { name: "keepers" });
    const team = `/api/v3/orgs/${ORG}/teams/keepers`;
    await did(bob, "PUT", `${team}/repos/${VAULT}`, { permission: "pull" });
    await did(bob, "PUT", `${team}/memberships/${MEMBER}`);
    deepStrictEqual(await reads(cal, VAULT), READS);
    await did(bob, "DELETE", `${team}/memberships/${MEMBER}`);
    deepStrictEqual(await reads(cal, VAULT), NOTHING);
  });

  void it("the lists of what they watch, muted and were told, over REST, MCP and the web", async () => {
    await did(bob, "PATCH", `/api/v3/orgs/${ORG}`, {
      default_repository_permission: "read",
    });
    await joinOrg();
    await did(bob, "POST", `/api/v3/orgs/${ORG}/repos`, {
      name: "attic",
      private: true,
    });
    const attic = `/api/v3/repos/${ORG}/attic`;
    const rest = async (path: string): Promise<string> =>
      JSON.stringify(await did(cal, "GET", path));
    // Told of an issue there while they read it.
    const title = "Who has the ladder?";
    const told = "/api/v3/notifications?all=true";
    await did(bob, "POST", `${attic}/issues`, {
      title,
      body: `@${MEMBER} could you look?`,
    });
    const heard = Date.now() + 60_000;
    while (!(await rest(told)).includes(title) && Date.now() < heard)
      await new Promise((r) => setTimeout(r, 500));
    await did(cal, "PUT", `${attic}/watches/all`, { paths: ["**"] });
    await did(cal, "PUT", `${attic}/subscription`, { ignored: true });
    const mcp = async (
      name: string,
      args: Readonly<Record<string, unknown>>,
    ): Promise<string> => {
      const res = await fetch(base + "/mcp", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + cal,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      });
      const text = await res.text();
      ok(res.ok && !text.includes('"isError":true'), text.slice(0, 600));
      return text;
    };
    const page = async (path: string): Promise<string> => {
      const res = await fetch(base + path, {
        headers: { Cookie: calCookie },
        redirect: "manual",
      });
      const text = await res.text();
      strictEqual(res.status, 200, path + " " + text.slice(0, 300));
      return text;
    };
    // The Inbox hears of a watch on its stream, a moment after the repository keeps it.
    const until = Date.now() + 20_000;
    while (
      !(await rest("/api/v3/user/watches")).includes("attic") &&
      Date.now() < until
    )
      await new Promise((r) => setTimeout(r, 250));
    const every = async (): Promise<Record<string, string>> => ({
      watches: await rest("/api/v3/user/watches"),
      mutes: await rest("/api/v3/user/mutes"),
      told: await rest(told),
      mcp: await mcp("watches", {}),
      mcpTold: await mcp("notifications", { all: true }),
      inbox: await page("/notifications?view=all"),
      watching: await page("/settings/watching"),
      notifications: await page("/settings/notifications"),
    });
    const before = await every();
    for (const [where, text] of Object.entries(before))
      ok(text.includes(`${ORG}/attic`), where + ": " + text.slice(0, 600));
    const listed: unknown = JSON.parse(before["told"] ?? "null");
    const thread: unknown = (Array.isArray(listed) ? listed : []).find(
      (t: unknown) => field(t, "subject", "title") === title,
    );
    const threadId = String(field(thread, "id"));

    await did(bob, "DELETE", `/api/v3/orgs/${ORG}/members/${MEMBER}`);
    await did(bob, "PATCH", attic, { name: "cellar" });
    const after = await every();
    for (const [where, text] of Object.entries(after))
      ok(!text.includes("cellar"), where + " says the new name");
    strictEqual(after["watches"], "[]");
    // What they were told there is gone, as on GitHub: no title, no words, no name, on every surface.
    for (const where of ["told", "mcpTold", "inbox"]) {
      const text = after[where] ?? "";
      ok(
        !text.includes(title),
        where + " shows the title: " + text.slice(0, 600),
      );
      ok(!text.includes(`${ORG}/attic`), where + " says the old name");
    }
    const alone = await fetch(
      `${base}/api/v3/notifications/threads/${threadId}`,
      { headers: { Authorization: "Bearer " + cal } },
    );
    strictEqual(alone.status, 404, await alone.text());
    // The mute stays theirs to lift, by the name it had when they made it.
    const mutes: unknown = JSON.parse(after["mutes"] ?? "null");
    strictEqual(field(mutes, "0", "repository"), null);
    strictEqual(field(mutes, "0", "label"), `${ORG}/attic`);
    await did(
      cal,
      "DELETE",
      `/api/v3/user/mutes?kind=repo&target=${String(field(mutes, "0", "target"))}`,
    );
    strictEqual(await rest("/api/v3/user/mutes"), "[]");
  });

  // The feed a program follows its work by (docs/api/events.md): one cursor, read before and after.
  void it("the event feed, whatever cursor is held", async () => {
    interface Feed {
      readonly cursor: string;
      readonly seen: readonly (readonly [unknown, unknown, unknown])[];
    }
    const feed = async (credential: string, q: string): Promise<Feed> => {
      const a = await did(credential, "GET", `/api/events?${q}`);
      const events = field(a, "events");
      const cursor = field(a, "cursor");
      ok(typeof cursor === "string", JSON.stringify(a));
      return {
        cursor,
        seen: (Array.isArray(events) ? events : []).map((e: unknown) => [
          field(e, "type"),
          field(e, "repo", "name"),
          field(e, "actor", "login"),
        ]),
      };
    };
    /** Follows from `cursor` as a program does, until something comes; the last cursor with it. */
    const follow = async (
      credential: string,
      q: string,
      cursor: string,
    ): Promise<Feed> => {
      let at = cursor;
      for (let i = 0; i < 6; i++) {
        const next = await feed(
          credential,
          `${q}&wait=20&after=${encodeURIComponent(at)}`,
        );
        if (next.seen.length > 0) return next;
        at = next.cursor;
      }
      return { cursor: at, seen: [] };
    };

    await did(bob, "PATCH", `/api/v3/orgs/${ORG}`, {
      default_repository_permission: "read",
    });
    await joinOrg();
    deepStrictEqual(await reads(cal, VAULT), READS);
    const opened = ["IssuesEvent", VAULT, KEEPER];
    const start = (await feed(cal, "limit=1")).cursor;
    const inVault = (await feed(cal, `repo=${VAULT}&limit=1`)).cursor;
    const waiting = follow(cal, "limit=10", start);
    await did(bob, "POST", `/api/v3/repos/${VAULT}/issues`, {
      title: "Count the vault",
    });
    deepStrictEqual((await waiting).seen, [opened]);
    deepStrictEqual((await follow(cal, `repo=${VAULT}`, inVault)).seen, [
      opened,
    ]);

    // What one agent did is the same feed, by its name.
    const scoutFrom = (await feed(ada, `actor=${AGENT}&limit=1`)).cursor;
    await did(ada, "PUT", scoutAt, { permission: "push" });
    await did(ada, "POST", `/api/v3/repos/${DEN}/issues`, { title: "Ours" });
    await did(scout, "POST", `/api/v3/repos/${DEN}/issues`, { title: "Mine" });
    deepStrictEqual((await follow(ada, `actor=${AGENT}`, scoutFrom)).seen, [
      ["IssuesEvent", DEN, AGENT],
    ]);

    // The same cursors, once cal has left: what they showed is gone with the access.
    await did(bob, "DELETE", `/api/v3/orgs/${ORG}/members/${MEMBER}`);
    const held = encodeURIComponent(start);
    deepStrictEqual((await feed(cal, `after=${held}`)).seen, []);
    deepStrictEqual((await feed(cal, "limit=100")).seen, []);
    const gone = await call(
      cal,
      "GET",
      `/api/events?repo=${VAULT}&after=${encodeURIComponent(inVault)}`,
    );
    strictEqual(gone.status, 404);
  });

  // GitHub's list of what somebody did (docs/api/v3.md), for a reader of one of their repositories.
  void it("what somebody did elsewhere is in no part of the list of what they did", async () => {
    const LOBBY = `${OWNER}/lobby`;
    const den = (title: string): Promise<unknown> =>
      did(ada, "POST", `/api/v3/repos/${DEN}/issues`, { title });
    /** Their events a page of one at a time, by its Link, as `credential` is given them. */
    const pages = async (credential: string): Promise<unknown[][]> => {
      const all: unknown[][] = [];
      let next: string | undefined = `/api/v3/users/${OWNER}/events?per_page=1`;
      while (next !== undefined && all.length < 50) {
        const r = await call(credential, "GET", next);
        const text = await r.text();
        strictEqual(r.status, 200, text);
        const page: unknown = JSON.parse(text);
        ok(Array.isArray(page), text);
        all.push(
          page.map((e: unknown) => [
            field(e, "type"),
            field(e, "repo", "name"),
          ]),
        );
        const to = /<([^>]+)>; rel="next"/.exec(
          r.headers.get("link") ?? "",
        )?.[1];
        next = to?.slice(new URL(to).origin.length);
      }
      return all;
    };
    await den("Before the lobby");
    // Someone who reads nothing of theirs: one page, with nothing in it and none after.
    deepStrictEqual(await pages(cal), [[]]);
    await did(ada, "POST", "/api/v3/user/repos", {
      name: "lobby",
      private: true,
    });
    const asked = await did(
      ada,
      "PUT",
      `/api/v3/repos/${LOBBY}/collaborators/${MEMBER}`,
      { permission: "pull" },
    );
    const invitation = field(asked, "id");
    if (typeof invitation === "number")
      await did(
        cal,
        "PATCH",
        `/api/v3/user/repository_invitations/${String(invitation)}`,
      );
    for (const title of ["Mats", "Bins"])
      await did(ada, "POST", `/api/v3/repos/${LOBBY}/issues`, { title });
    await den("After the lobby");
    // The lobby's own two, and no page past the older of them, though the den has older ones.
    const lobby = [[["IssuesEvent", LOBBY]], [["IssuesEvent", LOBBY]]];
    let given = await pages(cal);
    for (let i = 0; i < 40 && given.flat().length < 2; i++) {
      await new Promise((r) => setTimeout(r, 500));
      given = await pages(cal);
    }
    deepStrictEqual(given, lobby);
    ok(
      (await pages(ada)).flat().some((e) => field(e, "1") === DEN),
      "they read their own",
    );
  });

  // One agent's events across repositories (docs/api/events.md), for two readers of the same agent: cal
  // reads the lobby since the test before, and never the den.
  void it("what an agent did in a repository its reader can't read is in no answer about that agent", async () => {
    const LOBBY = `${OWNER}/lobby`;
    await did(ada, "PUT", scoutAt, { permission: "push" });
    await did(
      ada,
      "PUT",
      `/api/v3/repos/${LOBBY}/collaborators/${encodeURIComponent(AGENT)}`,
      { permission: "push" },
    );
    // Each reader's own: a cursor is only for whoever was given it.
    const newSince = async (credential: string): Promise<string> => {
      const cursor = field(
        await did(credential, "GET", `/api/events?actor=${AGENT}&limit=1`),
        "cursor",
      );
      ok(typeof cursor === "string");
      return `actor=${AGENT}&after=${encodeURIComponent(cursor)}`;
    };
    const [adas, cals] = [await newSince(ada), await newSince(cal)];
    // The den's on both sides of the lobby's, so neither end of a page is all there is to leave out.
    for (const [repo, title] of [
      [DEN, "Under the den"],
      [LOBBY, "Sweep the lobby"],
      [DEN, "Over the den"],
    ] as const)
      await did(scout, "POST", `/api/v3/repos/${repo}/issues`, { title });
    const asked = async (
      credential: string,
      q: string,
    ): Promise<{ text: string; repos: unknown[] }> => {
      const a = await did(credential, "GET", `/api/events?${q}`);
      const events = field(a, "events");
      return {
        text: JSON.stringify(a),
        repos: (Array.isArray(events) ? events : []).map((e: unknown) => {
          strictEqual(field(e, "actor", "login"), AGENT);
          return field(e, "repo", "name");
        }),
      };
    };
    // Its owner is told of all three, so they've reached the feed before the other reader asks.
    let all = await asked(ada, adas);
    for (let i = 0; i < 40 && all.repos.length < 3; i++) {
      await new Promise((r) => setTimeout(r, 500));
      all = await asked(ada, adas);
    }
    deepStrictEqual(all.repos, [DEN, LOBBY, DEN]);
    for (const q of [cals, `actor=${AGENT}`, `actor=${AGENT}&limit=1`]) {
      const { text, repos } = await asked(cal, q);
      deepStrictEqual([...new Set(repos)], [LOBBY], q);
      ok(!text.includes(DEN) && !text.includes("the den"), q + " " + text);
    }
    // Asked of the den itself, it's as if it weren't there.
    const den = await call(
      cal,
      "GET",
      `/api/events?actor=${AGENT}&repo=${DEN}`,
    );
    strictEqual(den.status, 404);
  });

  void it("kept every Durable Object use within its rows ceiling", async () => {
    const over = await holdSuiteRows(base);
    ok(
      over.length === 0,
      `rows over their ceilings (routes.ts OBJECT_ROWS, a route's or a message policy's rows):\n${over.join("\n")}`,
    );
  });
  void it("kept every invocation within its bound", async () => {
    const count = await countSubrequests(base);
    ok(count.invocations.some((i) => i.start >= ready));
    deepStrictEqual(
      count.over.filter((e) => e.invocation.start >= ready),
      [],
    );
  });
});
