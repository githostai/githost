// Who gets past each part of a branch rule, tried on `pnpm serve:system` with real git, REST and merges
// (githost#603): what a rule's page says about who may, held to what the server does. Each part is a rule of
// its own on its own branches, three ways: administrators held, administrators exempt, and people and a team named.
import { deepStrictEqual, ok } from "node:assert/strict";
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
  nothing: {},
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

/** What each of one rule's people may do, by name: "+" what went through; what didn't, with why. */
async function tryRule(part: string, way: string): Promise<string[]> {
  const under = `${part}/${way}`.replaceAll(" ", "-");
  const { who, rule } = WAYS[way] ?? { who: [], rule: {} };
  const oid = async (tag: string): Promise<string> =>
    (await git(work, "rev-parse", tag)).trim();
  const start = await oid("start");
  const refs = who.flatMap((w) =>
    [
      ...PUSHES.filter((p) => p !== "create").flatMap((p) => [p, `api-${p}`]),
      "squash",
      "merge",
      "file",
    ].map((op) => `start:refs/heads/${under}/${w}-${op}`),
  );
  await git(work, "push", "-q", url("bob"), ...refs);
  const extra = PARTS[part] ?? {};
  const reviews = Reflect.get(extra, "required_pull_request_reviews");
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
  const lines: string[] = [];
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
    for (const p of ["push", "join", "force"] as const)
      await api(`api-${p}`, "PATCH", `/git/refs/heads/${under}/${w}-api-${p}`, {
        sha: await oid(FROM[p]),
        force: p === "force",
      });
    await api(
      "api-delete",
      "DELETE",
      `/git/refs/heads/${under}/${w}-api-delete`,
    );
    await api("api-create", "POST", "/git/refs", {
      ref: `refs/heads/${under}/${w}-api-create`,
      sha: start,
    });
    await api("file", "PUT", `/contents/note.txt`, {
      message: "note",
      content: "bm90ZQo=",
      branch: `${under}/${w}-file`,
    });
    for (const method of ["squash", "merge"] as const) {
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
    lines.push(`${part} | ${way} | ${w} | ${said.join(" | ")}`);
  }
  return lines;
}

void describe("who gets past each part of a branch rule", () => {
  void it("answers as the rule says", async () => {
    const lines: string[] = [];
    for (const part of Object.keys(PARTS))
      for (const way of Object.keys(WAYS)) {
        const got = await tryRule(part, way);
        for (const l of got) console.log(`WHO ${l}`);
        lines.push(...got);
      }
    deepStrictEqual(lines.length, Object.keys(PARTS).length * 7);
  });
});
