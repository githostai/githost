// The record summary (docs/api/record.md "Record"; apps/repo/src/record/, crates/engine/src/
// record.rs), end to end through real git pushes on a real serve. One agent (the sync identity,
// as on a mirror) pushes commits other people wrote to several branches, and the summary,
// computed after the pushes and read in one Repo DO call, says who wrote what: the status
// document, projects with their branch's ahead/behind, notes, every branch, activity across
// branches (the merge queue's left out), and "for you" lines filtered for each viewer. A later
// push shows within seconds. Every repository answers, its parts read by convention (a folder
// holding a STATUS.md or PLAN.md is a project, nested, the root included) and .githost/config
// overriding; `?project=` (and …/projects?path=) reads one project's page.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { must, type Helpers } from "./types.ts";

/** A commit as the record names it, and who wrote it (an agent mapped to the person it works for). */
interface Author {
  login: string | null;
  name: string;
}
interface Last {
  sha: string;
  author: Author;
}
interface ProjectBranch {
  name: string;
  sha: string;
  ahead: number;
  behind: number;
  capped: boolean;
  ahead_capped: boolean;
  behind_capped: boolean;
  last: Last;
  status_line: string;
}
interface Project {
  name: string;
  path: string;
  parent: string | null;
  below: number;
  status_path: string | null;
  plan: string | null;
  status_line: string;
  last: Last;
  authors: Author[];
  branch: ProjectBranch | null;
}
/** GET /api/repos/:repo/record (docs/api/record.md "Record"). */
interface Record_ {
  pending: boolean;
  built_from: string | null;
  branches_total: number;
  ref: string;
  config: {
    status: string[];
    plan: string[];
    include: string[];
    exclude: string[];
    branch: string | null;
  };
  config_error: string | null;
  config_warnings: string[];
  project: Project;
  projects_total: number;
  projects_truncated: boolean;
  plan: string | null;
  computed_at: string | null;
  status: { path: string; branch: string; markdown: string; last: Last };
  projects: Project[];
  notes: {
    path: string;
    project: string | null;
    heading: string;
    last: Last;
  }[];
  branches: { name: string; sha: string; ahead: number; behind: number }[];
  branches_truncated: boolean;
  activity: {
    sha: string;
    branch: string;
    project: string;
    author: Author;
    date: string;
  }[];
}

export async function run(t: Helpers) {
  const { check, eq, git, tmp, mk, mkRepo, bearer, remote, R: base } = t;
  const expect: Helpers["expect"] = t.expect;
  const R = `rec-${base}`;
  const poll = async <T>(
    f: () => Promise<T>,
    okf: (v: T) => boolean,
    what: string,
    ms = 20_000,
  ): Promise<T> => {
    const t0 = Date.now();
    for (;;) {
      const v = await f();
      if (okf(v)) return v;
      if (Date.now() - t0 > ms)
        throw new Error(
          `${what}: not after ${ms / 1000} s: ${JSON.stringify(v).slice(0, 400)}`,
        );
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  // The pusher (a mirror's sync identity), a person and the agent working for it (the commits'
  // authors), a second agent named in a line, and an outsider. The repository's administrator is
  // who the old suite's default token was: it reads the "for you" lines and sets columns.
  const sync = await mk("rec-sync");
  const adm = await mk("rec-adm");
  const ana = await mk("rec-ana", "user");
  const { login: botLogin } = await t.ok<{ login: string }>(
    "POST",
    "/api/v3/user/agents",
    { auth: bearer(ana), body: { name: `rec-bot-${base}` } },
  );
  const kim = await mk("rec-kim");
  const out = await mk("rec-out");
  const full = await mkRepo(R, {
    admins: [adm],
    writers: [sync],
    readers: [kim, ana.name],
  });
  // Without an `auth`, a call here is the repository's administrator's.
  const call: Helpers["call"] = (m, p, o = {}) =>
    t.call(m, p, o.auth === undefined ? { ...o, auth: bearer(adm) } : o);
  const ok: Helpers["ok"] = async (m, p, o) => {
    const r = await call(m, p, o);
    if (r.status >= 300) throw new Error(`${m} ${p} → ${r.status} ${r.text}`);
    return r.json as never;
  };
  const API = `/api/repos/${full}`;
  const path = `${API}/record`;
  const rec = (auth?: string) =>
    ok<Record_>("GET", path, auth !== undefined ? { auth } : undefined);

  const work = join(tmp, "record");
  await git(tmp, "init", "-q", "-b", "main", work);
  const put = (p: string, s: string) => {
    mkdirSync(join(work, p, ".."), { recursive: true });
    writeFileSync(join(work, p), s);
  };
  const bot = `Bot <${botLogin}@agents.invalid>`;
  const stranger = "Pat Doe <pat@example.com>";
  const commit = async (msg: string, author: string) => {
    await git(work, "add", ".");
    await git(work, "commit", "-qm", msg, `--author=${author}`);
    return git(work, "rev-parse", "HEAD");
  };
  // Before any status file: a repository like any other, whose parts are empty.
  put("README.md", "hello\n");
  const p0 = await commit("plain", stranger);
  await git(work, "push", "-q", remote(R, sync), "main");
  await check(
    "record: a repository without the files answers, every part empty",
    async () => {
      const r = await poll(
        () =>
          call<Record_ | null>("GET", path).then(
            (x) => x.json ?? ({} as Record_),
          ),
        (v) => !v.pending && v.built_from === p0,
        "an empty summary",
      );
      eq(
        [r.status, r.plan, r.project, r.projects, r.notes, r.branches],
        [null, null, null, [], [], []],
        "nothing to read",
      );
      const root = await call<{ project: unknown; status: unknown }>(
        "GET",
        `${API}/projects?path=`,
      );
      eq(
        [root.status, root.json.project, root.json.status],
        [200, null, null],
        "the root's page answers, empty",
      );
      const list = await ok<{ projects: unknown[]; next: string | null }>(
        "GET",
        `${API}/projects`,
      );
      eq([list.projects, list.next], [[], null], "no projects");
      eq(
        (await call("GET", `${API}/projects/nope`)).status,
        404,
        "no such project",
      );
    },
  );
  // Status files make projects; project/<name> is a project's branch.
  put(".githost/config", "status: STATUS.md\nbranch: project/{name}\n");
  put(
    "STATUS.md",
    "# The program\n\nEverything is green.\n\n## For you\n\n- Name the host.\n",
  );
  put("projects/alpha/STATUS.md", "# Alpha\n\nAlpha builds the page.\n");
  put("projects/beta/STATUS.md", "# Beta\n\nBeta measures.\n");
  put("projects/beta/parts/gauge/STATUS.md", "# Gauge\n\nThe gauge reads.\n");
  const c1 = await commit("start the record", bot);
  put("projects/beta/notebooks/plan.md", "# Beta's plan\n\nMeasure first.\n");
  const c2 = await commit("beta: a plan", stranger);
  await git(work, "push", "-q", remote(R, sync), "main");
  // project/alpha: a commit the default branch hasn't got, naming kim and asking the owner.
  await git(work, "checkout", "-q", "-b", "project/alpha");
  put(
    "projects/alpha/STATUS.md",
    "# Alpha\n\nAlpha is waiting on review.\n\n## For you\n\n- Approve alpha's spend.\n\n## Notes\n\nNot for the owner.\n",
  );
  const a1 = await commit("alpha: status", bot);
  await git(work, "push", "-q", remote(R, sync), "project/alpha");
  await git(work, "checkout", "-q", "-b", "fix/typo", c2);
  put("README.md", "typo fixed\n");
  const f1 = await commit("fix a typo", stranger);
  await git(
    work,
    "push",
    "-q",
    remote(R, sync),
    "fix/typo",
    `${f1}:refs/heads/gh-readonly-queue/main/pr-1`,
  );

  await check(
    "record: the summary is computed after pushes to several branches, by commit author",
    async () => {
      // Until the compute after the push, the last one's answer stands (empty: no files yet).
      const r = await poll(
        () =>
          call<Record_ | null>("GET", path).then(
            (x) => x.json ?? ({} as Record_),
          ),
        (v) => !v.pending && v.built_from === c2 && v.branches_total === 3,
        "summary",
      );
      eq(r.ref, "refs/heads/main", "ref");
      eq(
        [r.config, r.config_error, r.config_warnings],
        [
          {
            status: ["STATUS.md"],
            plan: ["PLAN.md"],
            include: [],
            exclude: [],
            branch: "project/{name}",
          },
          null,
          [],
        ],
        "the config as githost read it",
      );
      eq(
        [r.plan, must(r.projects[0], "the first project").plan],
        [null, null],
        "no PLAN.md, no plans",
      );
      // The root holds a status file, so it is a project; its sub-projects are the top ones.
      eq(
        [
          r.project.path,
          r.project.parent,
          r.project.status_path,
          r.project.below,
          r.project.branch,
        ],
        ["", null, "STATUS.md", 3, null],
        "the root's project",
      );
      eq(
        [r.projects_total, r.projects_truncated],
        [2, false],
        "two top projects (the nested one is beta's)",
      );
      // `GET /api/repos/:repo`'s `record: true` flag is retired: the system has no such route (the
      // record is read at …/record, above).
      expect(
        typeof r.computed_at === "string" && Date.parse(r.computed_at) > 0,
        `computed_at ${r.computed_at}`,
      );
      eq(r.status.path, "STATUS.md", "status path");
      eq(
        r.status.markdown,
        "# The program\n\nEverything is green.\n\n## For you\n\n- Name the host.\n",
        "status markdown",
      );
      eq(r.status.last.sha, c1, "status last");
      // Attributed to the author, mapped to the agent and the person it works for; never the pusher.
      eq(
        r.status.last.author,
        { login: botLogin, name: "Bot" },
        "status author (docs/api/projects.md: an author is {login, name}; the old record's email, kind and owner are gone)",
      );
      // Active first: alpha's own work on project/alpha is the newest.
      eq(
        r.projects.map((p) => [p.name, p.path, p.parent, p.below]),
        [
          ["alpha", "projects/alpha", "", 0],
          ["beta", "projects/beta", "", 1],
        ],
        "projects, most recently active first",
      );
      const alpha = must(r.projects[0], "project alpha");
      const beta = must(r.projects[1], "project beta");
      eq(
        [alpha.last.sha, alpha.authors.map((a) => a.login)],
        [a1, [botLogin]],
        "alpha's last is its branch's work",
      );
      eq(beta.status_line, "Beta measures.", "beta status line");
      eq(beta.last.sha, c2, "beta last");
      eq(
        beta.authors.map((a) => [a.login, a.name]),
        [
          [null, "Pat Doe"],
          [botLogin, "Bot"],
        ],
        "beta authors",
      );
      eq(
        alpha.status_line,
        "Alpha is waiting on review.",
        "alpha's status line: its branch wrote it last, so the list says what its page says",
      );
      eq(
        alpha.branch === null
          ? null
          : { ...alpha.branch, last: alpha.branch.last.sha },
        {
          name: "project/alpha",
          sha: a1,
          ahead: 1,
          behind: 0,
          capped: false,
          ahead_capped: false,
          behind_capped: false,
          last: a1,
          status_line: "Alpha is waiting on review.",
        },
        "alpha's project branch",
      );
      eq(
        r.notes.map((n) => [n.path, n.project, n.heading, n.last.sha]),
        [
          [
            "projects/beta/notebooks/plan.md",
            "projects/beta",
            "Beta's plan",
            c2,
          ],
          ["README.md", null, "hello", p0],
        ],
        "notes (status files left out)",
      );
      eq(
        r.branches.map((b) => [b.name, b.sha, b.ahead, b.behind]),
        [
          ["main", c2, 0, 0],
          ["fix/typo", f1, 1, 0],
          ["project/alpha", a1, 1, 0],
        ],
        "branches: the default first, then the newest",
      );
      expect(r.branches_truncated === false, "not truncated");
      const act = new Map(r.activity.map((a) => [a.sha, a.branch]));
      eq(
        [act.get(a1), act.get(f1), act.get(c2), act.get(c1)],
        ["project/alpha", "fix/typo", "main", "main"],
        "activity across branches",
      );
      eq(
        [r.activity.length, act.get(p0)],
        [5, "main"],
        "activity: the merge queue's branch adds nothing",
      );
      const where = new Map(r.activity.map((a) => [a.sha, a.project]));
      eq(
        [a1, f1, c2, c1, p0].map((s) => where.get(s)),
        ["projects/alpha", "", "projects/beta", "", ""],
        "each row's project: the deepest holding all its work, the root's \"\"",
      );
      for (const a of r.activity)
        expect(
          a.author.login !== sync.name && typeof a.date === "string",
          `activity row ${JSON.stringify(a)}`,
        );
    },
  );

  await check(
    "record: a project's page: its sub-projects, and its work and theirs",
    async () => {
      const page = (p: string, auth?: string) =>
        call<Record_>(
          "GET",
          `${path}?project=${encodeURIComponent(p)}`,
          auth !== undefined ? { auth } : undefined,
        );
      const beta = (await page("projects/beta")).json;
      eq(
        [beta.project.path, beta.project.status_line, beta.project.below],
        ["projects/beta", "Beta measures.", 1],
        "beta",
      );
      eq(
        beta.projects.map((p) => [p.path, p.parent, p.name, p.status_line]),
        [
          [
            "projects/beta/parts/gauge",
            "projects/beta",
            "gauge",
            "The gauge reads.",
          ],
        ],
        "the nearest project below, past a plain directory",
      );
      eq(
        beta.activity.map((a) => [a.sha, a.branch, a.project]),
        [
          [c2, "main", "projects/beta"],
          [c1, "main", ""],
        ],
        "beta's work and the gauge's, newest first, once each",
      );
      eq(
        [beta.notes.map((n) => n.path), beta.branches],
        [["projects/beta/notebooks/plan.md"], []],
        "its notes; branches are the root's",
      );
      eq(
        [beta.status.path, beta.status.branch, beta.status.markdown, beta.plan],
        ["projects/beta/STATUS.md", "main", "# Beta\n\nBeta measures.\n", null],
        "its own status document",
      );
      const alpha = (await page("projects/alpha")).json;
      eq(
        [alpha.status.branch, alpha.status.markdown.split("\n")[2]],
        ["project/alpha", "Alpha is waiting on review."],
        "a project's status from its branch",
      );
      eq(
        alpha.activity.map((a) => [a.sha, a.branch]),
        [
          [a1, "project/alpha"],
          [c1, "main"],
        ],
        "its work on any branch",
      );
      const gauge = (await page("projects/beta/parts/gauge/")).json;
      eq(
        [
          gauge.project.parent,
          gauge.projects,
          gauge.activity.map((a) => a.sha),
        ],
        ["projects/beta", [], [c1]],
        "a leaf (a trailing slash is the same project)",
      );
      eq(
        (await page("projects/beta/parts")).status,
        404,
        "a plain directory is no project",
      );
    },
  );

  await check(
    "projects: the list and a project's page, the old route's answer without branches",
    async () => {
      const list = await ok<{
        projects: { path: string; below: number }[];
        next: string | null;
        truncated: boolean;
      }>("GET", `${API}/projects`);
      eq(
        list.projects.map((p) => [p.path, p.below]),
        [
          ["", 3],
          ["projects/alpha", 0],
          ["projects/beta", 1],
          ["projects/beta/parts/gauge", 0],
        ],
        "every project, in path order, the root first",
      );
      eq([list.next, list.truncated], [null, false], "one page");
      const under = await ok<{ projects: { path: string }[] }>(
        "GET",
        `${API}/projects?under=projects/beta`,
      );
      eq(
        under.projects.map((p) => p.path),
        ["projects/beta", "projects/beta/parts/gauge"],
        "under a project",
      );
      const paged = await ok<{ projects: { path: string }[] }>(
        "GET",
        `${API}/projects?after=projects/alpha`,
      );
      eq(
        paged.projects[0]?.path,
        "projects/beta",
        "after a path: the next page",
      );
      const old = await ok<Record<string, unknown>>(
        "GET",
        `${path}?project=projects/beta`,
      );
      const now = await ok<Record<string, unknown>>(
        "GET",
        `${API}/projects?path=projects/beta`,
      );
      const {
        branches: _b,
        branches_total: _t,
        branches_truncated: _x,
        ...rest
      } = old;
      eq(now, rest, "projects?path= is the old page, less branches");
      const root = await ok<{
        project: { path: string } | null;
        status: { path: string; html?: string } | null;
      }>("GET", `${API}/projects?path=`);
      eq(
        [root.project?.path, root.status?.path],
        ["", "STATUS.md"],
        "`path=` is the root",
      );
      expect(
        root.status?.html?.includes("<h2") === true &&
          root.status.html.includes("Name the host."),
        `the status comes rendered: ${root.status?.html ?? "none"}`,
      );
    },
  );

  await check("record: an outsider is refused, a reader allowed", async () => {
    eq(
      (await call("GET", path, { auth: bearer(out) })).status,
      404,
      "outsider",
    );
    // GitHub's answer for a private repository to anyone who can't read it, a missing token
    // included, so nobody can tell it from a missing one (401 was the old gateway's).
    eq((await call("GET", path, { auth: null })).status, 404, "anonymous");
    eq((await call("GET", path, { auth: bearer(kim) })).status, 200, "reader");
  });

  await check("record: a later push shows within seconds", async () => {
    await git(work, "checkout", "-q", "main");
    put("STATUS.md", "# The program\n\nAlpha landed.\n");
    const c3 = await commit("status: alpha landed", stranger);
    await git(
      work,
      "push",
      "-q",
      remote(R, sync),
      "main",
      ":refs/heads/fix/typo",
    );
    const t0 = Date.now();
    const r = await poll(
      () => rec(),
      (v) => v.built_from === c3,
      "after the push",
      10_000,
    );
    console.log(
      `INFO record current ${Date.now() - t0} ms after the push returned`,
    );
    eq(r.status.markdown, "# The program\n\nAlpha landed.\n", "new status");
    eq(r.status.last.author.name, "Pat Doe", "its author");
    eq(
      r.branches.map((b) => b.name).sort(),
      ["main", "project/alpha"],
      "the deleted branch is gone",
    );
    eq(
      r.projects.find((p) => p.name === "alpha")!.branch!.behind,
      1,
      "alpha's branch is behind now",
    );
  });

  await check(
    "projects: any repository makes a project with no setup, one commit as the caller",
    async () => {
      const P = `${R}-plain`;
      await mkRepo(P, { writers: [sync], readers: [kim] });
      const plain = join(tmp, "record-plain");
      await git(tmp, "init", "-q", "-b", "main", plain);
      writeFileSync(join(plain, "README.md"), "code\n");
      await git(plain, "add", ".");
      await git(plain, "commit", "-qm", "code", `--author=${stranger}`);
      await git(plain, "push", "-q", remote(P, sync), "main");
      // The record reads a repository's first push before it has a project.
      await poll(
        () =>
          ok<Record_>("GET", `/api/repos/acceptance/${P}/record`, {
            auth: bearer(sync),
          }),
        (v) => !v.pending && v.built_from !== null,
        "the plain repository's record",
      );
      const made = await call<{ path: string; commit: string }>(
        "POST",
        `/api/repos/acceptance/${P}/projects`,
        { auth: bearer(sync), body: { name: "Web UI", parent: "projects" } },
      );
      eq(
        [made.status, made.json.path],
        [201, "projects/web-ui/STATUS.md"],
        "a project: its folder and status file",
      );
      eq(
        (
          await call("POST", `/api/repos/acceptance/${P}/projects`, {
            auth: bearer(sync),
            body: { name: "web ui", parent: "projects" },
          })
        ).status,
        409,
        "the folder holds one already",
      );
      eq(
        (
          await call("POST", `/api/repos/acceptance/${P}/projects`, {
            auth: bearer(kim),
            body: { name: "Mine" },
          })
        ).status,
        403,
        "a reader can't",
      );
      eq(
        (
          await call("POST", `/api/repos/acceptance/${P}/projects`, {
            auth: bearer(sync),
            body: { name: "x", parent: "../up" },
          })
        ).status,
        422,
        "a parent with .. is refused",
      );
      const page = await poll(
        () =>
          ok<{
            projects: { path: string; status_line: string | null }[];
          }>("GET", `/api/repos/acceptance/${P}/projects?path=`, {
            auth: bearer(sync),
          }),
        (v) => v.projects.length === 1,
        "the new project on the root's page",
      );
      eq(
        page.projects.map((p) => [p.path, p.status_line]),
        [["projects/web-ui", "Just started."]],
        "the project, after the pass",
      );
    },
  );
}
