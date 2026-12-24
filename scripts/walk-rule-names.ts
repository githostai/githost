// Whether the people, teams and agents a branch rule names get past it on a deployed githost, and nobody beside them
// does (githost#603). Three test accounts, each in its own run, at the same time: WALK_OWNER makes an organization, a
// repository in it and the rule, and names somebody new on the rule's page at each step. WALK_A and WALK_B can both
// write there, and try what the owner's run asks of them.
//
//   WALK_MEET=<a new folder> WALK_OWNER=<login> WALK_A=<login> WALK_B=<login> GITHOST_WALK_TOKEN="$(cat <file>)" \
//     node scripts/live.ts --stand-in <login> scripts/walk-rule-names.ts
//
// They talk through files in WALK_MEET, which hold no token. The organization goes at the end with all that's in it, and
// so do the push tokens and the agent, which never runs.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "./env.ts";
import type { LiveWalk } from "./live.ts";

export const minutes = 20;

const need = (name: string): string => {
  const v = env(name);
  if (v === undefined) throw new Error(`${name} isn't set`);
  return v;
};

function field(body: unknown, key: string): string {
  const v: unknown = Reflect.get(Object(body), key);
  if (typeof v === "string" || typeof v === "number") return String(v);
  throw new Error("no " + key);
}

/** What the owner's run asks of another's: a call as that account, or a push as it or as its agent. */
type Ask =
  | {
      readonly do: "api";
      readonly method: string;
      readonly path: string;
      readonly body?: unknown;
    }
  | { readonly do: "clone"; readonly repo: string }
  | { readonly do: "agent"; readonly repo: string; readonly name: string }
  | {
      readonly do: "push";
      readonly as: "me" | "agent";
      readonly to: string;
      readonly force?: boolean;
    }
  | { readonly do: "bye" };

interface Told {
  readonly ok: boolean;
  readonly status?: number;
  /** An answer's `message`, `number`, `login` and `state`, or git's own lines. */
  readonly said: string;
  readonly number?: number;
}

const pause = (ms: number): Promise<void> =>
  new Promise((done) => setTimeout(done, ms));

async function put(file: string, what: unknown): Promise<void> {
  await writeFile(file + ".part", JSON.stringify(what));
  await rename(file + ".part", file);
}

async function take<T>(meet: string, file: string): Promise<T> {
  for (let left = 1_200; left > 0; left--) {
    const at = join(meet, file);
    if (existsSync(at)) return JSON.parse(await readFile(at, "utf8")) as T;
    if (existsSync(join(meet, "over")))
      throw new Error("another run ended early");
    await pause(500);
  }
  throw new Error("the other run never came to it");
}

/** The runs of WALK_A and WALK_B: do what's asked, one thing at a time, until told goodbye. */
async function hand(w: LiveWalk, meet: string, me: string): Promise<void> {
  const secrets: { me?: string; agent?: string } = {};
  let tokenId: string | undefined;
  let agent: string | undefined;
  let at: string | undefined;
  let changes = 0;
  const git = (secret: string, ...args: string[]): Promise<Told> =>
    new Promise((done) => {
      execFile(
        "git",
        [
          "-C",
          at ?? "",
          "-c",
          `user.name=${me}`,
          "-c",
          "user.email=walk@example.com",
          "-c",
          "credential.helper=",
          "-c",
          'credential.helper=!f() { echo username=x; echo "password=$RULE_WALK_TOKEN"; }; f',
          ...args,
        ],
        {
          env: {
            ...process.env,
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_TERMINAL_PROMPT: "0",
            RULE_WALK_TOKEN: secret,
          },
          timeout: 90_000,
        },
        (error, stdout, stderr) => {
          done({
            ok: error === null,
            said: (stdout + stderr)
              .split("\n")
              .filter((l) => /^remote:|rejected|error:|fatal:/.test(l))
              .map((l) => l.trim())
              .join("\n"),
          });
        },
      );
    });
  const does = async (a: Ask): Promise<Told> => {
    if (a.do === "api") {
      const r = await w.api(a.method, a.path, a.body);
      const n: unknown = Reflect.get(Object(r.body), "number");
      const said: unknown = Reflect.get(Object(r.body), "message");
      return {
        ok: r.status < 300,
        status: r.status,
        said: typeof said === "string" ? said : "",
        ...(typeof n === "number" ? { number: n } : {}),
      };
    }
    if (a.do === "clone") {
      const r = await w.api("POST", "/user/tokens", {
        name: "walk a rule's names",
        permissions: { contents: "write" },
        repositories: [a.repo],
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });
      if (r.status !== 201)
        return { ok: false, status: r.status, said: "no push token" };
      tokenId = field(r.body, "id");
      secrets.me = field(r.body, "token");
      at = await mkdtemp(join(tmpdir(), "rule-names-"));
      return await git(
        secrets.me,
        "clone",
        "-q",
        `${w.base}/${a.repo}.git`,
        ".",
      );
    }
    if (a.do === "agent") {
      const r = await w.api("POST", "/user/agents", {
        name: a.name,
        repositories: [a.repo],
        role: "write",
      });
      if (r.status !== 201)
        return {
          ok: false,
          status: r.status,
          said: String(Reflect.get(Object(r.body), "message")),
        };
      agent = field(r.body, "login");
      secrets.agent = field(r.body, "token");
      return { ok: true, status: r.status, said: agent };
    }
    if (a.do === "push") {
      const secret = secrets[a.as];
      if (secret === undefined || at === undefined)
        return { ok: false, said: "nothing to push with" };
      await git(secret, "fetch", "-q", "origin");
      await git(secret, "checkout", "-q", "-B", "work", "origin/main");
      changes += 1;
      const name = `${me}-${a.as}-${String(changes)}`;
      if (a.force === true)
        await git(secret, "commit", "-q", "--amend", "-m", name);
      else {
        await writeFile(join(at, `${name}.md`), name + "\n");
        await git(secret, "add", "-A");
        await git(secret, "commit", "-qm", name);
      }
      return await git(
        secret,
        "push",
        ...(a.force === true ? ["--force"] : []),
        "origin",
        `HEAD:refs/heads/${a.to}`,
      );
    }
    return { ok: true, said: "" };
  };
  try {
    for (let n = 1; ; n++) {
      const a = await take<Ask>(meet, `${me}-${String(n)}.ask`);
      w.step(`${a.do} (${String(n)})`);
      await put(join(meet, `${me}-${String(n)}.told`), await does(a));
      if (a.do === "bye") return;
    }
  } finally {
    w.step("ends what it made");
    if (at !== undefined) await rm(at, { recursive: true, force: true });
    if (tokenId !== undefined) {
      const r = await w.api("DELETE", `/user/tokens/${tokenId}`);
      w.check("the push token is ended", r.status < 300, r.status);
    }
    if (agent !== undefined) {
      const r = await w.api(
        "DELETE",
        `/user/agents/${encodeURIComponent(agent)}`,
      );
      w.check("the agent is retired", r.status < 300, r.status);
    }
  }
}

export default async function walk(w: LiveWalk): Promise<void> {
  const { page, base, step, check, api, shot } = w;
  const meet = need("WALK_MEET");
  const a = need("WALK_A");
  const b = need("WALK_B");
  const me = field((await api("GET", "/user")).body, "login");
  if (me !== need("WALK_OWNER")) {
    let ended = false;
    try {
      await hand(w, meet, me);
      ended = true;
    } finally {
      if (!ended) await writeFile(join(meet, "over"), "");
    }
    return;
  }

  page.setDefaultTimeout(30_000);
  const org = `walk-rule-${Date.now().toString(36)}`;
  const repo = `${org}/lamps`;
  const turns = new Map<string, number>();
  const ask = async (who: string, what: Ask): Promise<Told> => {
    const n = (turns.get(who) ?? 0) + 1;
    turns.set(who, n);
    await put(join(meet, `${who}-${String(n)}.ask`), what);
    return await take<Told>(meet, `${who}-${String(n)}.told`);
  };
  const must = async (what: string, told: Promise<Told>): Promise<Told> => {
    const t = await told;
    check(what, t.ok, t);
    if (!t.ok) throw new Error("it can't go on without that");
    return t;
  };
  const mine = async (
    method: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> => {
    const r = await api(method, path, body);
    if (r.status >= 300) {
      check(`${method} ${path}`, false, r.status);
      throw new Error("it can't go on without that");
    }
    return r.body;
  };
  const tip = async (): Promise<string> =>
    field(await mine("GET", `/repos/${repo}/commits/main`), "sha");
  /** A push to main, looked at from both sides: what git was told, and whether main moved. */
  const push = async (
    what: string,
    who: string,
    lands: boolean,
    as: "me" | "agent" = "me",
    force = false,
  ): Promise<void> => {
    const before = await tip();
    const t = await ask(who, { do: "push", as, to: "main", force });
    const moved = (await tip()) !== before;
    check(what, t.ok === lands && moved === lands, { moved, said: t.said });
  };
  const pull = async (who: string, branch: string): Promise<number> => {
    await must(
      `${who} pushes a branch`,
      ask(who, { do: "push", as: "me", to: branch }),
    );
    const t = await must(
      `${who} opens a pull request`,
      ask(who, {
        do: "api",
        method: "POST",
        path: `/repos/${repo}/pulls`,
        body: { title: `Mend the ${branch}`, head: branch, base: "main" },
      }),
    );
    return t.number ?? 0;
  };
  const merge = async (
    what: string,
    who: string,
    number: number,
    lands: boolean,
  ): Promise<void> => {
    const t = await ask(who, {
      do: "api",
      method: "PUT",
      path: `/repos/${repo}/pulls/${String(number)}/merge`,
      body: { merge_method: "squash" },
    });
    check(what, lands ? t.ok : t.status === 405, t);
  };
  const rulePage = `${base}/${repo}/settings/branches/main`;
  const words = async (): Promise<string> =>
    (await page.locator("main").innerText()).replace(/\s+/g, " ");
  const four = async (name: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await shot(`${name}-${String(width)}-${colorScheme}`, true);
      }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };
  const name = async (login: string): Promise<void> => {
    await page.goto(rulePage);
    await page.fill("#skip-login", login);
    await page.locator('button[value="skip-account"]').click();
    await page.waitForURL(/[?&]done=/);
    const said = await words();
    check(`the rule's page names ${login}`, said.includes(login), said);
  };
  const unname = async (who: string): Promise<void> => {
    await page.goto(rulePage);
    await page.getByRole("button", { name: `Remove ${who}` }).click();
    await page.waitForURL(/anymore|[?&]done=/);
  };

  let made = false;
  let whole = false;
  try {
    step("makes the organization, its people and its team");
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
      description: "A scratch repository for trying a branch rule.",
      private: true,
      auto_init: true,
    });
    for (const who of [a, b]) {
      await mine("PUT", `/orgs/${org}/memberships/${who}`, { role: "member" });
      await must(
        `${who} joins`,
        ask(who, {
          do: "api",
          method: "PATCH",
          path: `/user/memberships/orgs/${org}`,
          body: { state: "active" },
        }),
      );
      await mine("PUT", `/repos/${repo}/collaborators/${who}`, {
        permission: "push",
      });
    }
    await mine("POST", `/orgs/${org}/teams`, { name: "Keepers" });
    await mine("PUT", `/orgs/${org}/teams/keepers/repos/${repo}`, {
      permission: "push",
    });
    await mine("PUT", `/orgs/${org}/teams/keepers/memberships/${b}`, {
      role: "member",
    });

    step("sets the rule: a pull request with an approval, for everybody");
    await mine("PUT", `/repos/${repo}/branches/main/protection`, {
      required_pull_request_reviews: { required_approving_review_count: 1 },
      required_status_checks: null,
      enforce_admins: true,
      restrictions: null,
    });
    for (const who of [a, b])
      await must(`${who} clones it`, ask(who, { do: "clone", repo }));
    const agent = (
      await must(
        `${a} makes an agent that can write there`,
        ask(a, { do: "agent", repo, name: `${org}-lamp` }),
      )
    ).said;
    const pulls = {
      a: await pull(a, "lamp-a"),
      a2: await pull(a, "lamp-c"),
      b: await pull(b, "lamp-b"),
      b2: await pull(b, "lamp-d"),
    };

    step("nobody is named");
    await push("nobody named: A's push to main is refused", a, false);
    await push("and B's", b, false);
    await push("and A's agent's", a, false, "agent");
    await merge("A's merge without an approval is refused", a, pulls.a, false);
    await merge("and B's", b, pulls.b, false);

    step("the rule names A");
    await name(a);
    await four("names-a");
    await push("A named: A's push lands", a, true);
    await merge("A's merge without an approval lands", a, pulls.a, true);
    await push("A's force push is refused all the same", a, false, "me", true);
    await push("B, with the same role, is still refused", b, false);
    await merge("and B's merge", b, pulls.b, false);
    await push("A's agent isn't let past with A", a, false, "agent");

    step("the rule names B's team instead");
    await unname(a);
    await page.goto(rulePage);
    await page.selectOption("#skip-team", { label: "Keepers" });
    await page.locator('button[value="skip-team"]').click();
    await page.waitForURL(/[?&]done=/);
    await four("names-a-team");
    await push("the team named: B's push lands", b, true);
    await merge("B's merge without an approval lands", b, pulls.b, true);
    await push("A, taken off and in no team, is refused", a, false);
    await merge("and A's merge", a, pulls.a2, false);

    step("B leaves the team");
    await mine("DELETE", `/orgs/${org}/teams/keepers/memberships/${b}`);
    await push("out of the team, B's push is refused at once", b, false);
    await merge("and B's merge", b, pulls.b2, false);

    step("the rule names A's agent");
    await name(agent);
    await four("names-an-agent");
    await push("the agent named: its push lands", a, true, "agent");
    await push("A, whose agent it is, is refused", a, false);
    await push("and B", b, false);

    step("the agent is taken off");
    await unname(agent);
    await push("taken off: its push is refused", a, false, "agent");

    for (const who of [a, b]) await ask(who, { do: "bye" });
    whole = true;
  } finally {
    step("deletes what it made");
    if (!whole) await writeFile(join(meet, "over"), "");
    if (made) {
      // Its repository goes first, as a person has to.
      const r = await api("DELETE", `/repos/${repo}`);
      check("the repository is deleted", r.status === 204, r.status);
      const o = await api("DELETE", `/orgs/${org}`);
      check("the organization is deleted", o.status < 300, o.status);
    }
  }
}
