// Who gets past each part of a branch rule, tried on `pnpm serve:system` with real git, REST and merges
// (githost#603): what a rule's page says about who may, held to what the server does. Each part is a rule of
// its own on its own branches, three ways: administrators held, administrators exempt, and people and a team named.
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, describe, it } from "node:test";
import { servePort } from "../port.ts";
import {
  claimFirstAdminSession,
  claimIdp,
  signInByLink,
} from "../signin/claim.ts";

const ROOT = join(import.meta.dirname, "../..");
const CODE = randomBytes(32).toString("base64url");
const ORG = "geo";
const REPO = `/api/v3/repos/${ORG}/atlas`;
/** ines runs githost; the rest work here: an administrator, a writer, one named in rules, one in a named team. */
const ACTORS = ["bob", "wes", "lena", "tam"] as const;
type Actor = (typeof ACTORS)[number];
const tmp = mkdtempSync(join(tmpdir(), "rules-who-"));

let serve: ChildProcess | undefined;
let closeIdp: (() => Promise<unknown>) | undefined;
let base = "";
const tokens = new Map<string, string>();

const field = (v: unknown, k: string): unknown =>
  typeof v === "object" && v !== null ? Reflect.get(v, k) : undefined;

interface Answer {
  readonly status: number;
  readonly body: unknown;
}

async function ask(
  who: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<Answer> {
  const res = await fetch(base + path, {
    method,
    headers: {
      Authorization: `Bearer ${tokens.get(who) ?? ""}`,
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  // One account may only do so much a minute: wait it out, as a client would.
  if (res.status === 429) {
    await res.body?.cancel();
    await new Promise((r) => setTimeout(r, 5_000));
    return ask(who, method, path, body);
  }
  const text = await res.text();
  const json: unknown = text === "" ? null : JSON.parse(text);
  return { status: res.status, body: json };
}

async function did(
  who: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<unknown> {
  const a = await ask(who, method, path, body);
  ok(
    a.status < 300,
    `${who} ${method} ${path}: ${String(a.status)} ${JSON.stringify(a.body)}`,
  );
  return a.body;
}

/** git's output and whether it succeeded: a refused push is an answer here. */
const git = (cwd: string, ...args: string[]): Promise<string> =>
  new Promise((resolve) => {
    execFile(
      "git",
      args,
      {
        cwd,
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          GIT_CONFIG_NOSYSTEM: "1",
          HOME: tmp,
          GIT_AUTHOR_NAME: "system",
          GIT_AUTHOR_EMAIL: "system@example.invalid",
          GIT_COMMITTER_NAME: "system",
          GIT_COMMITTER_EMAIL: "system@example.invalid",
        },
      },
      (_error, stdout, stderr) => {
        resolve(stdout + stderr);
      },
    );
  });

const work = join(tmp, "work");
const url = (who: string): string =>
  `${base.replace("://", `://${who}:${tokens.get(who) ?? ""}@`)}/${ORG}/atlas.git`;

before(async () => {
  const port = await servePort("");
  base = `http://127.0.0.1:${String(port)}`;
  const idp = await claimIdp(base, ["ines", ...ACTORS]);
  closeIdp = idp.close;
  const child = spawn(process.execPath, ["scripts/serve-system.ts"], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), ADMIN_CLAIM: CODE, ...idp.env },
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
  ok(up, `serve exited before ready:\n${tail}`);
  const admin = await claimFirstAdminSession(base, CODE, "ines");
  tokens.set("ines", admin.token);
  tokens.set("session", admin.session);
  for (const login of ACTORS) {
    await did("ines", "POST", "/api/v3/admin/users", { login });
    const link = await did("session", "POST", "/api/admin/signin/links", {
      login,
    });
    const at = String(field(link, "url"));
    tokens.set(login, (await signInByLink(base, at, login, login)).token);
  }
  await did("bob", "POST", "/api/v3/admin/organizations", { login: ORG });
  await did("bob", "POST", `/api/v3/orgs/${ORG}/repos`, { name: "atlas" });
  await did("bob", "POST", `/api/v3/orgs/${ORG}/teams`, { name: "keepers" });
  for (const login of ["wes", "lena", "tam"]) {
    await did("bob", "PUT", `/api/v3/orgs/${ORG}/memberships/${login}`, {
      role: "member",
    });
    await did(login, "PATCH", `/api/v3/user/memberships/orgs/${ORG}`, {
      state: "active",
    });
    await did("bob", "PUT", `${REPO}/collaborators/${login}`, {
      permission: "push",
    });
  }
  await did("bob", "PUT", `/api/v3/orgs/${ORG}/teams/keepers/memberships/tam`);
  mkdirSync(work);
  const commit = async (name: string): Promise<void> => {
    writeFileSync(join(work, `${name}.txt`), `${name}\n`);
    await git(work, "add", "-A");
    await git(work, "commit", "-qm", name);
    await git(work, "tag", name);
  };
  await git(work, "init", "-q", "-b", "main");
  await commit("first");
  // Every branch starts at `start`; `next` adds to it, `other` replaces it, `joined` merges into it.
  await commit("start");
  await commit("next");
  await git(work, "checkout", "-q", "-b", "side", "first");
  await commit("other");
  await git(work, "checkout", "-q", "-b", "join", "start");
  await git(work, "merge", "-q", "--no-ff", "-m", "joined", "other");
  await git(work, "tag", "joined");
  await git(work, "push", "-q", url("bob"), "start:refs/heads/main");
  await git(
    work,
    "push",
    "-q",
    url("bob"),
    "next:refs/heads/src/next",
    "other:refs/heads/src/other",
    "joined:refs/heads/src/joined",
  );
});

after(async () => {
  const child = serve;
  if (child !== undefined && child.exitCode === null) {
    const exited = new Promise((r) => child.on("exit", r));
    child.kill("SIGTERM");
    await exited;
  }
  await closeIdp?.();
  rmSync(tmp, { recursive: true, force: true });
});

/** Everything allowed, so each part below is tried alone. */
const OPEN = {
  required_status_checks: null,
  enforce_admins: true,
  required_pull_request_reviews: null,
  restrictions: null,
  allow_force_pushes: true,
  allow_deletions: true,
  block_creations: false,
};
const NAMED = {
  bypass_pull_request_allowances: { users: ["lena"], teams: ["keepers"] },
};
const PARTS: Readonly<Record<string, object>> = {
  lock: { lock_branch: true },
  approval: {
    required_pull_request_reviews: { required_approving_review_count: 1 },
  },
  check: { required_status_checks: { strict: false, contexts: ["test"] } },
  linear: { required_linear_history: true },
  "no force": { allow_force_pushes: false },
  "no delete": { allow_deletions: false },
  "no new": { block_creations: true },
  conversations: { required_conversation_resolution: true },
  queue: {
    merge_queue: {
      check_response_timeout_minutes: 45,
      grouping_strategy: "ALLGREEN",
      max_entries_to_build: 5,
      max_entries_to_merge: 5,
      merge_method: "MERGE",
      min_entries_to_merge: 1,
      min_entries_to_merge_wait_minutes: 0,
    },
  },
};
/** Who tries, and how the rule treats people. Naming anybody needs `required_pull_request_reviews`. */
const WAYS: Readonly<
  Record<string, { readonly who: readonly Actor[]; readonly rule: object }>
> = {
  held: { who: ["bob", "wes"], rule: {} },
  exempt: { who: ["bob", "wes"], rule: { enforce_admins: false } },
  named: { who: ["lena", "tam", "wes"], rule: {} },
};
const PUSHES = ["push", "join", "force", "delete", "create"] as const;
const FROM = {
  push: "next",
  join: "joined",
  force: "other",
  delete: "",
  create: "next",
} as const;

interface Tried {
  readonly who: Actor;
  readonly said: readonly string[];
}

let opens = 0;
/** A pull request, opened by each of the four in turn: one account opens only so many a minute. */
async function opened(title: string, body: object): Promise<unknown> {
  const by = ACTORS[opens++ % ACTORS.length] ?? "wes";
  return did(by, "POST", `${REPO}/pulls`, { title, ...body });
}

/** A refusal in a few words. */
const brief = (why: string): string =>
  why
    .replaceAll("protected: ", "")
    .replace(/ \(.*$/, "")
    .replace("merge a pull request instead", "PR ONLY")
    .replace("the branch is locked", "LOCKED");

/** What each of one rule's people tried: "+" and its name for what went through, and why not for the rest. */
async function tryRule(part: string, way: string): Promise<Tried[]> {
  const under = `${part}/${way}`.replaceAll(" ", "-");
  const { who, rule } = WAYS[way] ?? { who: [], rule: {} };
  const oid = async (tag: string): Promise<string> =>
    (await git(work, "rev-parse", tag)).trim();
  const refs = who.flatMap((w) =>
    [...PUSHES.filter((p) => p !== "create"), "squash", "merge", "file"].map(
      (op) => `start:refs/heads/${under}/${w}-${op}`,
    ),
  );
  await git(work, "push", "-q", url("bob"), ...refs);
  const extra = PARTS[part] ?? {};
  const reviews: unknown = Reflect.get(extra, "required_pull_request_reviews");
  await did(
    "bob",
    "PUT",
    `${REPO}/branches/${encodeURIComponent(`${under}/*`)}/protection`,
    {
      ...OPEN,
      ...extra,
      ...rule,
      ...(way === "named"
        ? {
            required_pull_request_reviews: {
              required_approving_review_count: 0,
              ...(typeof reviews === "object" ? reviews : {}),
              ...NAMED,
            },
          }
        : {}),
    },
  );
  const tried: Tried[] = [];
  for (const w of who) {
    const said: string[] = [];
    const note = (op: string, why: string | null): void => {
      said.push(why === null ? `+${op}` : `${op}: ${brief(why)}`);
    };
    const out = await git(
      work,
      "push",
      "--porcelain",
      url(w),
      ...PUSHES.map(
        (p) =>
          `${p === "force" ? "+" : ""}${FROM[p]}:refs/heads/${under}/${w}-${p}`,
      ),
    );
    for (const p of PUSHES) {
      const line = out
        .split("\n")
        .find((l) => l.includes(`refs/heads/${under}/${w}-${p}\t`));
      note(
        p,
        line === undefined
          ? `no answer ${out.slice(0, 300)}`
          : line.startsWith("!")
            ? (/\((.*)\)\s*$/.exec(line)?.[1] ?? line)
            : null,
      );
    }
    const api = async (
      op: string,
      method: string,
      path: string,
      body?: unknown,
    ): Promise<void> => {
      const a = await ask(w, method, REPO + path, body);
      note(
        op,
        a.status < 300
          ? null
          : `${String(a.status)} ${String(field(a.body, "message"))}`,
      );
    };
    await api("file", "PUT", `/contents/note.txt`, {
      message: "note",
      content: "bm90ZQo=",
      branch: `${under}/${w}-file`,
    });
    for (const method of part === "linear"
      ? (["squash", "merge"] as const)
      : (["squash"] as const)) {
      const pull = await opened(`${under} ${w} ${method}`, {
        head: "src/next",
        base: `${under}/${w}-${method}`,
      });
      const n = String(field(pull, "number"));
      if (part === "conversations")
        await did("bob", "POST", `${REPO}/pulls/${n}/comments`, {
          body: "why?",
          commit_id: await oid("next"),
          path: "next.txt",
          line: 1,
          side: "RIGHT",
        });
      let a = await ask(w, "PUT", `${REPO}/pulls/${n}/merge`, {
        merge_method: method,
      });
      // Whether it merges cleanly is worked out after it's opened.
      for (
        let i = 0;
        i < 40 && JSON.stringify(a.body).includes('"unknown"');
        i++
      ) {
        await new Promise((r) => setTimeout(r, 250));
        a = await ask(w, "PUT", `${REPO}/pulls/${n}/merge`, {
          merge_method: method,
        });
      }
      // A merge commit has two parents.
      const made =
        a.status < 300 && method === "merge"
          ? field(
              await did(
                "bob",
                "GET",
                `${REPO}/git/commits/${String(field(a.body, "sha"))}`,
              ),
              "parents",
            )
          : null;
      const blockers = field(a.body, "merge_blockers");
      note(
        Array.isArray(made) ? `merge (${String(made.length)} parents)` : method,
        a.status < 300
          ? null
          : `${String(a.status)} ${Array.isArray(blockers) ? blockers.map((b) => String(field(b, "rule"))).join(",") : String(field(a.body, "message"))}`,
      );
    }
    tried.push({ who: w, said });
  }
  return tried;
}

const ALL = "+push +join +force +delete +create +file +squash";
const LINEAR = "+push +force +delete +create +file +squash";
const NO_FORCE = "+push +join +delete +create +file +squash";
const NO_DELETE = "+push +join +force +create +file +squash";
const NO_NEW = "+push +join +force +delete +file +squash";
const NO_MERGE = "+push +join +force +delete +create +file";
/**
 * What goes through under each part, by who: `bob`, an administrator, held and exempt; `named`, somebody the rule
 * names and somebody in a team it names; and `wes`, who can write here, however the rule treats the others.
 */
const MAY: Readonly<
  Record<
    string,
    {
      readonly held: string;
      readonly exempt: string;
      readonly named: string;
      readonly wes: string;
    }
  >
> = {
  lock: { held: "", exempt: ALL, named: "", wes: "" },
  approval: {
    held: "+delete +create",
    exempt: ALL,
    named: ALL,
    wes: "+delete +create",
  },
  check: {
    held: "+delete +create",
    exempt: ALL,
    named: NO_MERGE,
    wes: "+delete +create",
  },
  linear: {
    held: LINEAR,
    exempt: `${ALL} +merge (2 parents)`,
    named: LINEAR,
    wes: LINEAR,
  },
  "no force": {
    held: NO_FORCE,
    exempt: ALL,
    named: NO_FORCE,
    wes: NO_FORCE,
  },
  "no delete": {
    held: NO_DELETE,
    exempt: ALL,
    named: NO_DELETE,
    wes: NO_DELETE,
  },
  "no new": { held: NO_NEW, exempt: ALL, named: ALL, wes: NO_NEW },
  conversations: {
    held: NO_MERGE,
    exempt: ALL,
    named: NO_MERGE,
    wes: NO_MERGE,
  },
  queue: { held: NO_MERGE, exempt: ALL, named: NO_MERGE, wes: NO_MERGE },
};

void describe("who gets past each part of a branch rule", () => {
  for (const [part, may] of Object.entries(MAY))
    void it(`"${part}" holds who its page says, and nobody else`, async () => {
      const got: string[] = [];
      const want: string[] = [];
      for (const way of ["held", "exempt", "named"] as const)
        for (const { who, said } of await tryRule(part, way)) {
          // Named rules ask for a pull request too, which is all that wes meets there first.
          if (way === "named" && who === "wes") continue;
          const why = said.filter((x) => !x.startsWith("+"));
          const went = said.filter((x) => x.startsWith("+")).join(" ");
          got.push(`${way} ${who}: ${went}`);
          want.push(`${way} ${who}: ${who === "wes" ? may.wes : may[way]}`);
          if (got.at(-1) !== want.at(-1))
            console.log(`${part} | ${way} | ${who} | ${why.join(" | ")}`);
        }
      deepStrictEqual(got, want);
    });

  void it("judges each branch of one push by its own rule", async () => {
    for (const [name, enforce_admins] of [
      ["two-held", true],
      ["two-free", false],
    ] as const) {
      await git(work, "push", "-q", url("bob"), `start:refs/heads/${name}`);
      await did("bob", "PUT", `${REPO}/branches/${name}/protection`, {
        ...OPEN,
        lock_branch: true,
        enforce_admins,
      });
    }
    const said = await git(
      work,
      "push",
      url("bob"),
      "next:refs/heads/two-held",
      "next:refs/heads/two-free",
    );
    ok(/! \[remote rejected\] next -> two-held .*locked/.test(said), said);
    ok(/\w+\.\.\w+ +next -> two-free/.test(said), said);
  });

  void it("holds nobody while it's off, and everybody again once it's on, kept as it was", async () => {
    const at = `${REPO}/branches/${encodeURIComponent("spell/*")}/protection`;
    await git(work, "push", "-q", url("bob"), "start:refs/heads/spell/one");
    await did("bob", "PUT", at, { ...OPEN, lock_branch: true });
    const sets = `${REPO}/rulesets`;
    const list = async (): Promise<unknown[]> => {
      const all = await did("wes", "GET", sets);
      const each: unknown[] = Array.isArray(all) ? all : [];
      return each.filter((r) => field(r, "name") === "spell/*");
    };
    const id = String(field((await list())[0], "id"));
    const push = (): Promise<string> =>
      git(work, "push", url("wes"), "+other:refs/heads/spell/one");
    const rules = `${REPO}/rules/branches/spell/one`;
    const whole = await did("bob", "GET", `${sets}/${id}`);
    ok((await push()).includes("the branch is locked"));
    const off = await did("bob", "PUT", `${sets}/${id}`, {
      enforcement: "disabled",
    });
    deepStrictEqual(
      [field(off, "enforcement"), field(off, "rules")],
      ["disabled", field(whole, "rules")],
    );
    deepStrictEqual(field((await list())[0], "enforcement"), "disabled");
    deepStrictEqual(await did("wes", "GET", rules), []);
    deepStrictEqual((await ask("bob", "GET", at)).status, 404);
    ok(!(await push()).includes("rejected"));
    const on = await did("bob", "PUT", `${sets}/${id}`, {
      enforcement: "active",
    });
    deepStrictEqual(field(on, "rules"), field(whole, "rules"));
    ok(
      (
        await git(work, "push", url("wes"), "+next:refs/heads/spell/one")
      ).includes("the branch is locked"),
    );
  });

  void it("refuses, as it's saved, what it wouldn't do", async () => {
    const set = (more: object): object => ({
      name: "x",
      enforcement: "active",
      conditions: { ref_name: { include: ["never/*"], exclude: [] } },
      rules: [{ type: "deletion" }],
      ...more,
    });
    const actor = (more: object): object =>
      set({
        bypass_actors: [{ actor_type: "RepositoryRole", actor_id: 5, ...more }],
      });
    const pull = (more: object): object =>
      set({
        rules: [
          {
            type: "pull_request",
            parameters: { required_approving_review_count: 1, ...more },
          },
        ],
      });
    const said: string[] = [];
    for (const body of [
      set({ enforcement: "evaluate" }),
      actor({ actor_id: 2 }),
      actor({ actor_type: "OrganizationAdmin", actor_id: 1 }),
      actor({ actor_type: "User", actor_id: 1 }),
      actor({ bypass_mode: "pull_request" }),
      pull({ allowed_merge_methods: ["squash"] }),
      pull({ required_approving_review_count: 7 }),
      pull({ required_reviewers: [{ minimum_approvals: 1 }] }),
      set({
        rules: [
          {
            type: "update",
            parameters: { update_allows_fetch_and_merge: true },
          },
        ],
      }),
      set({ conditions: { ref_name: { include: ["v[0-9]"], exclude: [] } } }),
    ]) {
      const a = await ask("bob", "POST", `${REPO}/rulesets`, body);
      said.push(`${String(a.status)}`);
    }
    deepStrictEqual(
      said,
      Array.from({ length: 10 }, () => "422"),
    );
    deepStrictEqual(
      (
        await ask("bob", "PUT", `${REPO}/branches/never/protection`, {
          ...OPEN,
          lock_branch: true,
          allow_fork_syncing: true,
        })
      ).status,
      422,
    );
    // Pull requests always have a way to land: here, and under a rule that refuses merge commits.
    const methods = async (...on: string[]): Promise<number> =>
      (
        await ask(
          "bob",
          "PATCH",
          REPO,
          Object.fromEntries(
            ["merge_commit", "squash_merge", "rebase_merge"].map((m) => [
              `allow_${m}`,
              on.includes(m),
            ]),
          ),
        )
      ).status;
    strictEqual(await methods(), 422);
    await did("bob", "PUT", `${REPO}/branches/straight/protection`, {
      ...OPEN,
      required_linear_history: true,
    });
    strictEqual(await methods("merge_commit"), 422);
    strictEqual(await methods("squash_merge"), 200);
  });
});
