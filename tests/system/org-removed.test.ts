// A deleted organization is removed for good once its 90 days are over, on the whole system
// (githost/githost#862). It holds something of every kind: a repository with a push, an issue and a
// secret, a Project, an agent at work on the organization's computer with a goal, a status and a
// conversation, secrets of its own, and a member. Each has a rare word in it. Around it is what belongs to
// others: a member's own repository, where the organization's agent wrote, their fork, and another
// person's agent. The organization is deleted, its time to be restored is moved into the past in the
// stored state while nothing serves it, and it's served again until the removal has ended. Then the word is
// in no Durable Object's tables, no database and no stored object's name, read from disk, so a store nobody
// thought of fails here too. What others have is as it was, and anybody may take the name.
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { sealValue } from "../../apps/web/src/lib/secrets/seal.ts";
import { servePort } from "../port.ts";
import { joinComputer } from "../runner/join.ts";
import { stated } from "../runner/stated.ts";
import {
  claimFirstAdminSession,
  claimIdp,
  signInByLink,
} from "../signin/claim.ts";
import { letGo } from "../upgrade/serve.ts";
import { holdSuiteRows } from "./rows.ts";
import { alarmsQuiet, countSubrequests } from "./subrequests.ts";

const ROOT = join(import.meta.dirname, "../..");
const CODE = randomBytes(32).toString("base64url");
const ADMIN = "ada";
const OWNER = "bob";
const MEMBER = "cal";
const ORG = "harbor";
const AGENT = `${ORG}/porter`;
/** Another, as one stands that was deleted before a deletion queued its own removal. */
const EARLIER = "skiff";
/** Deleted a day before the removal was built, reached by a request since, and restored. */
const BACK = "pontoon";
/** In everything the organization has, and in nothing anybody else has. */
const MARK = "zyxquartz";
const DAY_MS = 24 * 3600_000;
/** Past the 90 days, and past any wait of the removal's own. */
const LATER_MS = 91 * DAY_MS;
/** Times it's served again: each part looks again only after a while, and some wait for others. */
const ROUNDS = 14;
/** What workerd keeps here of its own requests. */
const TRACES = "miniflare-wobs-trace-store";
/**
 * What outlives it, by design. A person's notifications are theirs, and expire by themselves
 * (docs/selfhost/retention.md); none is shown once its repository is gone. The words of a public repository's
 * description are out of the search with their row, and out of the index's own pages as FTS5 merges them.
 */
const OUTLIVES = [
  "InboxDomain involved.title",
  "InboxDomain involved_fts",
  "InboxDomain threads.subject",
  "InboxDomain slots.subject",
  "D1DatabaseObject repos_fts_data.block",
];

const tmp = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "system-org-"));
const state = join(tmp, "state");

function field(v: unknown, ...keys: readonly (string | number)[]): unknown {
  let at: unknown = v;
  for (const k of keys) {
    if (typeof at !== "object" || at === null) return undefined;
    at = Reflect.get(at, k);
  }
  return at;
}

const said = (): string =>
  [
    { type: "user", message: { role: "user", content: `${MARK} asked` } },
    {
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "text", text: `${MARK} answered` }],
      },
    },
  ]
    .map((l) => JSON.stringify({ ...l, timestamp: new Date().toISOString() }))
    .join("\n") + "\n";

/** Every table of every database the stopped serve left, with its columns. */
function* tables(): Generator<{
  readonly db: DatabaseSync;
  readonly kind: string;
  /** The object's id, as workerd names its file. */
  readonly object: string;
  readonly table: string;
  readonly columns: readonly string[];
}> {
  const from = join(state, "workers");
  for (const name of readdirSync(from, { recursive: true, encoding: "utf8" })) {
    if (!name.endsWith(".sqlite") || name.includes(TRACES)) continue;
    const db = new DatabaseSync(join(from, name));
    const kind = name.split("/").at(-2) ?? name;
    const object = (name.split("/").at(-1) ?? name).replace(/\.sqlite$/, "");
    const listed = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all();
    for (const { name: at } of listed) {
      const table = String(at);
      let columns: string[];
      try {
        columns = db
          .prepare(`SELECT name FROM pragma_table_info(?)`)
          .all(table)
          .map((c) => String(c["name"]));
      } catch {
        // A virtual table whose module isn't here: its own shadow tables are read by name.
        continue;
      }
      yield { db, kind, object, table, columns };
    }
    db.close();
  }
}

/** Where a text is, by kind of object, table and column: how many rows. */
function stored(has: (text: string) => boolean): Record<string, number> {
  const seen: Record<string, number> = {};
  for (const { db, kind, table } of tables()) {
    let rows: Record<string, unknown>[];
    try {
      rows = db.prepare(`SELECT * FROM "${table}"`).all();
    } catch {
      continue;
    }
    for (const row of rows)
      for (const [column, v] of Object.entries(row)) {
        const text =
          typeof v === "string"
            ? v
            : v instanceof Uint8Array
              ? Buffer.from(v).toString("latin1")
              : "";
        if (!has(text.toLowerCase())) continue;
        const key = `${kind} ${table}.${column}`;
        seen[key] = (seen[key] ?? 0) + 1;
      }
  }
  return seen;
}

/** How far each part of the removal is. */
const parts = (): string[] => {
  const seen: string[] = [];
  for (const { db, table } of tables())
    if (table === "OrgRemovalPart")
      for (const r of db.prepare(`SELECT * FROM OrgRemovalPart`).all())
        seen.push(
          `${String(r["part"])} ${r["doneAt"] === null ? `round ${String(r["rounds"])}` : "done"}`,
        );
  return seen;
};

/** What auth's objects still have queued: what a part that isn't done may be waiting for. */
const queued = (): string[] => {
  const seen: string[] = [];
  for (const { db, kind, object, table } of tables())
    if (table === "actor_queue" && kind.includes("AccountDomain"))
      for (const q of db.prepare("SELECT * FROM actor_queue").all())
        seen.push(
          `${object.slice(0, 8)} ${String(q["payload"]).slice(0, 200)} attempts ${String(q["attempts"])}`,
        );
  return seen;
};

/** The deleted organization `orgId`'s Account, as a githost that queued nothing with a deletion left it. */
function asEarlier(orgId: number): void {
  let account = "";
  for (const { db, object, table } of tables())
    if (
      table === "OrgDeletion" &&
      db.prepare("SELECT 1 FROM OrgDeletion WHERE accountId = ?").get(orgId) !==
        undefined
    ) {
      account = object;
      db.exec(`DELETE FROM actor_queue WHERE type IN
          ('runner/org-gone', 'billing/end', 'deletion/remind', 'deletion/end');
        DROP TABLE OrgRemovalPart;
        DELETE FROM _migrations WHERE aspect = 'deletion' AND version >= 2;
        DELETE FROM _schema;
        DELETE FROM _cf_METADATA WHERE key = 1`);
      break;
    }
  ok(account !== "", "its Account isn't stored");
  for (const { db, table } of tables())
    if (table === "_cf_ALARM")
      db.prepare("DELETE FROM _cf_ALARM WHERE actor_id = ?").run(account);
}

/** A token of a githost token's form that's nobody's, naming account `id`. */
const nobodys = (id: number): string =>
  `ghp_${randomBytes(32).toString("base64url")}.1.${String(id)}`;

/** The deleted organization `orgId`'s mark, made a day older: until when it can be restored now. */
function dayGone(orgId: number): number {
  for (const { db, table } of tables())
    if (table === "OrgDeletion") {
      const mark = db
        .prepare(
          "UPDATE OrgDeletion SET at = at - ?1, until = until - ?1 WHERE accountId = ?2 RETURNING until",
        )
        .get(DAY_MS, orgId);
      if (mark !== undefined) return Number(mark["until"]);
    }
  throw new Error("it isn't deleted");
}

/** When the removal of the deleted organization `orgId` is queued for. */
function endsAt(orgId: number): number[] {
  let account = "";
  for (const { db, object, table } of tables())
    if (
      table === "OrgDeletion" &&
      db.prepare("SELECT 1 FROM OrgDeletion WHERE accountId = ?").get(orgId) !==
        undefined
    )
      account = object;
  for (const { db, object, table } of tables())
    if (object === account && table === "actor_queue")
      return db
        .prepare(
          "SELECT scheduled FROM actor_queue WHERE type = 'deletion/end'",
        )
        .all()
        .map((q) => Number(q["scheduled"]));
  return [];
}

/** As if `ms` had passed for what waits: every queue, the deletion's own times, and every alarm due. */
function pass(ms: number): void {
  for (const { db, table, columns } of tables()) {
    const back = (column: string): void => {
      if (columns.includes(column))
        db.exec(
          `UPDATE "${table}" SET "${column}" = "${column}" - ${String(ms)} WHERE "${column}" > ${String(ms)}`,
        );
    };
    if (table === "actor_queue")
      for (const column of ["scheduled", "latest", "heldUntil"]) back(column);
    if (table === "OrgDeletion") back("until");
    if (table === "repo_deletion") back("purged_at");
    // A conversation's stored pieces stay a while after it goes, for whoever is reading them.
    if (table === "TranscriptGone") back("after");
    if (table === "TranscriptRetention") back("dueAt");
    back("restorable_until");
    // workerd's own: each object's alarm, and the list it wakes them by. Both have to say the same.
    if (table === "_cf_ALARM")
      db.exec(`UPDATE "_cf_ALARM" SET scheduled_time = 1000000000`);
    if (table === "_cf_METADATA")
      db.exec(
        `UPDATE "_cf_METADATA" SET value = 1000000000 WHERE key = 1 AND value IS NOT NULL`,
      );
  }
}

void describe("an organization removed for good", () => {
  let serve: ChildProcess | undefined;
  let idp: Awaited<ReturnType<typeof claimIdp>> | undefined;
  let port = 0;
  let base = "";
  let ready = 0;
  let log = "";
  const over: string[] = [];
  let ada = { token: "", session: "" };
  let bob = { token: "", session: "" };
  let cal = { token: "", session: "" };

  const ask = (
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

  async function did(
    credential: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    const res = await ask(credential, method, path, body);
    const text = await res.text();
    ok(res.ok, `${method} ${path}: ${String(res.status)} ${text}`);
    return text === "" ? null : JSON.parse(text);
  }

  async function status(credential: string, path: string): Promise<number> {
    const res = await ask(credential, "GET", path);
    await res.arrayBuffer();
    return res.status;
  }

  async function graphql(
    query: string,
    variables: Readonly<Record<string, unknown>>,
  ): Promise<unknown> {
    const answer = await did(bob.token, "POST", "/api/graphql", {
      query,
      variables,
    });
    ok(field(answer, "errors") === undefined, JSON.stringify(answer));
    return field(answer, "data");
  }

  async function start(): Promise<void> {
    const child = spawn(process.execPath, ["scripts/serve-system.ts"], {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: String(port),
        ADMIN_CLAIM: CODE,
        ...idp?.env,
        GITHOST_COUNT_SUBREQUESTS: "1",
        GITHOST_STATE_DIR: state,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    serve = child;
    const keep = (l: string): void => {
      log = (log + l + "\n").slice(-8_000_000);
    };
    createInterface({ input: child.stderr }).on("line", keep);
    const up = await new Promise<boolean>((resolve) => {
      // The Workers' own words come here.
      createInterface({ input: child.stdout }).on("line", (l) => {
        keep(l);
        if (l.includes("ready")) resolve(true);
      });
      child.on("exit", () => {
        resolve(false);
      });
    });
    ok(up, "serve exited before ready:\n" + log.slice(-4000));
    ready = Date.now();
  }

  /** Somebody, or an agent, given a role in another's repository: who answers for them says yes. */
  async function invite(
    from: string,
    repo: string,
    who: string,
    answers: string,
  ): Promise<void> {
    const sent = await did(
      from,
      "PUT",
      `/api/v3/repos/${repo}/collaborators/${encodeURIComponent(who)}`,
      { permission: "push" },
    );
    await did(
      answers,
      "PATCH",
      `/api/v3/user/repository_invitations/${String(field(sent, "id"))}`,
    );
  }

  /** Stopped, once what it did is held to its ceilings: a serve's count goes with it. */
  async function stop(): Promise<void> {
    const child = serve;
    if (child === undefined || child.exitCode !== null) return;
    over.push(...(await holdSuiteRows(base)));
    const count = await countSubrequests(base);
    over.push(
      ...count.over
        .filter((e) => e.invocation.start >= ready)
        .map((e) => JSON.stringify(e)),
    );
    const exited = new Promise((r) => child.on("exit", r));
    child.kill("SIGTERM");
    await exited;
    await letGo(port);
    serve = undefined;
  }

  /** The alarms have been quiet for a while. */
  async function quiet(): Promise<void> {
    ok(await alarmsQuiet(base, 5_000, 180_000), "its alarms never went quiet");
  }

  before(async () => {
    port = await servePort("");
    base = `http://127.0.0.1:${String(port)}`;
    idp = await claimIdp(base, [ADMIN, OWNER, MEMBER]);
    mkdirSync(state);
    await start();
    ada = await claimFirstAdminSession(base, CODE, ADMIN);
    const person = async (login: string): Promise<typeof ada> => {
      await did(ada.token, "POST", "/api/v3/admin/users", { login });
      // A sign-in link is made in a session the administrator signed in to, never with a token.
      const link = await did(ada.session, "POST", "/api/admin/signin/links", {
        login,
      });
      return signInByLink(base, String(field(link, "url")), login, login);
    };
    bob = await person(OWNER);
    cal = await person(MEMBER);
  });

  after(async () => {
    const child = serve;
    if (child !== undefined && child.exitCode === null) {
      const exited = new Promise((r) => child.on("exit", r));
      child.kill("SIGTERM");
      await exited;
    }
    await idp?.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  void it("leaves nothing of its own, and everything of everyone else's", async () => {
    // ---- the organization, with something of every kind ----
    const org = await did(bob.token, "POST", "/api/v3/admin/organizations", {
      login: ORG,
      profile_name: MARK,
    });
    const orgId = Number(field(org, "id"));
    await did(bob.token, "PUT", `/api/v3/orgs/${ORG}/memberships/${MEMBER}`, {
      role: "member",
    });
    await did(cal.token, "PATCH", `/api/v3/user/memberships/orgs/${ORG}`, {
      state: "active",
    });
    const repo = await did(bob.token, "POST", `/api/v3/orgs/${ORG}/repos`, {
      name: "boats",
      private: false,
    });
    const repoId = Number(field(repo, "id"));
    const work = join(tmp, "work");
    mkdirSync(work);
    writeFileSync(join(work, "README.md"), "# Boats\n");
    const git = (...args: string[]): string =>
      execFileSync("git", args, {
        cwd: work,
        encoding: "utf8",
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
        timeout: 60_000,
      });
    git("init", "-q", "-b", "main");
    git("add", ".");
    git("commit", "-q", "-m", "First");
    const push = (): string =>
      git(
        "push",
        "-q",
        `${base.replace("://", `://x:${bob.token}@`)}/${ORG}/boats.git`,
        "main",
      );
    push();
    // Forked before the word is in it, since what a fork has is its own.
    await did(cal.token, "POST", `/api/v3/repos/${ORG}/boats/forks`, {});
    await quiet();
    writeFileSync(join(work, `${MARK}.md`), `${MARK}\n`);
    git("add", ".");
    git("commit", "-q", "-m", `Add the ${MARK}`);
    push();
    await did(bob.token, "PATCH", `/api/v3/repos/${ORG}/boats`, {
      description: MARK,
    });
    const issue = await did(
      bob.token,
      "POST",
      `/api/v3/repos/${ORG}/boats/issues`,
      { title: `The ${MARK} sail`, body: `${MARK} for @${MEMBER}` },
    );
    for (const at of [
      `/api/v3/repos/${ORG}/boats/actions/secrets`,
      `/api/v3/orgs/${ORG}/actions/secrets`,
      `/api/v3/orgs/${ORG}/codespaces/secrets`,
    ]) {
      const key = await did(bob.token, "GET", at + "/public-key");
      await did(bob.token, "PUT", `${at}/${MARK.toUpperCase()}`, {
        encrypted_value: sealValue("sails", String(field(key, "key"))),
        key_id: field(key, "key_id"),
        ...(at.includes("/orgs/") ? { visibility: "all" } : {}),
      });
    }
    const project = field(
      await graphql(
        "mutation($o: ID!, $t: String!) { createProjectV2(input: { ownerId: $o, title: $t }) { projectV2 { id number } } }",
        { o: field(org, "node_id"), t: MARK },
      ),
      "createProjectV2",
      "projectV2",
    );

    // ---- what belongs to others ----
    await did(cal.token, "POST", "/api/v3/user/repos", {
      name: "cottage",
      private: false,
      auto_init: true,
    });
    await did(ada.token, "POST", "/api/v3/user/agents", { name: "scout" });
    await invite(bob.token, `${ORG}/boats`, ADMIN, ada.token);
    await invite(bob.token, `${ORG}/boats`, `${ADMIN}/scout`, ada.token);
    const theirs = await did(
      cal.token,
      "POST",
      `/api/v3/repos/${MEMBER}/cottage/issues`,
      { title: "Paint the door" },
    );
    for (const content of [issue, theirs])
      await graphql(
        "mutation($p: ID!, $c: ID!) { addProjectV2ItemById(input: { projectId: $p, contentId: $c }) { item { id } } }",
        { p: field(project, "id"), c: field(content, "node_id") },
      );

    // ---- its agent, at work on its computer ----
    const computer = await joinComputer(base, {
      session: bob.session,
      org: ORG,
      name: `${MARK} box`,
      capacity: 2,
    });
    const agent = await did(bob.token, "POST", `/api/v3/orgs/${ORG}/agents`, {
      name: "porter",
      repositories: [`${ORG}/boats`],
    });
    // Its person too: an agent may do no more than who it works for.
    await invite(cal.token, `${MEMBER}/cottage`, OWNER, bob.token);
    await invite(cal.token, `${MEMBER}/cottage`, AGENT, bob.token);
    const at = `/api/v3/users/${encodeURIComponent(AGENT)}`;
    const session = String(
      field(
        await did(bob.token, "POST", `${at}/sessions`, {
          runner: computer.id,
          message: `${MARK}: begin`,
        }),
        "id",
      ),
    );
    for (let i = 0; ; i++) {
      const job = field(
        await did(computer.token, "POST", "/api/runner/jobs/take", { wait: 0 }),
        "job",
      );
      if (job !== undefined && job !== null) {
        await did(
          computer.token,
          "POST",
          `/api/runner/jobs/${String(field(job, "id"))}/ack`,
          { ok: true },
        );
        if (field(job, "session") === session) break;
        continue;
      }
      ok(i < 100, "no job queued for the session");
      await sleep(200);
    }
    const porter = String(
      field(
        await did(
          computer.token,
          "POST",
          `/api/runner/sessions/${session}/token`,
        ),
        "token",
      ),
    );
    const words = said();
    const put = await fetch(
      `${base}/api/runner/sessions/${session}/transcript?offset=0`,
      {
        method: "PUT",
        headers: {
          Authorization: "Bearer " + computer.token,
          ...stated(words),
        },
        body: words,
      },
    );
    strictEqual(put.status, 200, await put.text());
    await did(bob.token, "PUT", `${at}/goal`, {
      sentence: `${MARK} is afloat`,
    });
    await did(porter, "POST", "/api/v3/user/statuses", {
      text: `Raising the ${MARK} sail`,
    });
    const doorPath = `/api/v3/repos/${MEMBER}/cottage/issues/${String(field(theirs, "number"))}`;
    await did(porter, "POST", `${doorPath}/comments`, {
      body: "Painted it blue.",
    });
    await quiet();

    // ---- deleted, and its 90 days over ----
    await did(bob.token, "DELETE", `/api/v3/orgs/${ORG}`);
    const earlierId = Number(
      field(
        await did(bob.token, "POST", "/api/v3/admin/organizations", {
          login: EARLIER,
        }),
        "id",
      ),
    );
    await did(bob.token, "DELETE", `/api/v3/orgs/${EARLIER}`);
    const backId = Number(
      field(
        await did(bob.token, "POST", "/api/v3/admin/organizations", {
          login: BACK,
        }),
        "id",
      ),
    );
    await did(bob.token, "POST", `/api/v3/orgs/${BACK}/repos`, {
      name: "planks",
      private: true,
      auto_init: true,
    });
    await did(bob.token, "POST", `/api/v3/repos/${BACK}/planks/issues`, {
      title: "Oil the planks",
    });
    await did(bob.token, "POST", `/api/v3/orgs/${BACK}/agents`, {
      name: "mate",
      repositories: [`${BACK}/planks`],
    });
    await quiet();
    await did(bob.token, "DELETE", `/api/v3/orgs/${BACK}`);
    await quiet();
    strictEqual(await status(bob.token, `/api/v3/orgs/${ORG}`), 404);
    await stop();
    const held = stored((text) => text.includes(MARK));
    console.log("stored while deleted", JSON.stringify(held, null, 1));
    ok(Object.keys(held).length > 10, "the word is in what it has");

    asEarlier(earlierId);
    asEarlier(backId);

    // ---- one deleted yesterday loses nothing when a request reaches it, and comes back whole ----
    const until = dayGone(backId);
    await start();
    strictEqual(await status(nobodys(backId), "/api/v3/user"), 401);
    await quiet();
    await stop();
    deepStrictEqual(parts(), [], "no part of any removal has begun");
    deepStrictEqual(endsAt(backId), [until], "it's queued for its own day");
    await start();
    await did(bob.token, "POST", `/api/v3/orgs/${BACK}/restore`);
    await quiet();
    const whole = async (): Promise<void> => {
      for (const path of [
        `/api/v3/orgs/${BACK}`,
        `/api/v3/repos/${BACK}/planks/contents/README.md`,
        `/api/v3/users/${encodeURIComponent(`${BACK}/mate`)}`,
      ])
        strictEqual(await status(bob.token, path), 200, path);
      strictEqual(
        field(
          await did(bob.token, "GET", `/api/v3/repos/${BACK}/planks/issues/1`),
          "title",
        ),
        "Oil the planks",
      );
    };
    await whole();
    await stop();

    // ---- and the 90 days of the others over ----
    const endOf = (id: number): string =>
      `organization ${String(id)} is removed for good`;
    const all = (): boolean =>
      log.includes(endOf(orgId)) && log.includes(endOf(earlierId));
    let rounds = 0;
    while (!all() && rounds < ROUNDS) {
      rounds++;
      pass(rounds === 1 ? LATER_MS : DAY_MS);
      await start();
      await quiet();
      if (rounds === 3) {
        ok(
          !log.includes(endOf(earlierId)),
          "nothing wakes one deleted before: this test's own step does",
        );
        // Any request with a token of its form reaches its Account, which refuses it, and its queue begins.
        strictEqual(await status(nobodys(earlierId), "/api/v3/user"), 401);
        await quiet();
      }
      if (all()) break;
      await stop();
      console.log(`after round ${String(rounds)}: ${parts().join(", ")}`);
    }
    ok(
      all(),
      `not removed after ${String(rounds)} rounds:\n${serve === undefined ? queued().join("\n") : ""}\n${log
        .split("\n")
        .filter((l) => /deletion|error/i.test(l))
        .slice(-60)
        .join("\n")}`,
    );
    console.log(`removed in ${String(rounds)} rounds`);

    // ---- what others have is as it was ----
    await whole();
    strictEqual(await status(bob.token, `/api/v3/orgs/${ORG}`), 404);
    strictEqual(await status(cal.token, `/api/v3/repos/${ORG}/boats`), 404);
    strictEqual(
      await status(cal.token, `/api/v3/repos/${MEMBER}/cottage`),
      200,
    );
    strictEqual(
      await status(
        cal.token,
        `/api/v3/repos/${MEMBER}/boats/contents/README.md`,
      ),
      200,
      "the member's fork is read whole",
    );
    strictEqual(
      await status(
        ada.token,
        `/api/v3/users/${encodeURIComponent(`${ADMIN}/scout`)}`,
      ),
      200,
    );
    deepStrictEqual(await did(cal.token, "GET", "/api/v3/user/orgs"), []);
    const comments = await did(cal.token, "GET", `${doorPath}/comments`);
    strictEqual(field(comments, 0, "body"), "Painted it blue.");
    strictEqual(
      field(comments, 0, "user", "login"),
      `${ORG}_${String(orgId)}/porter`,
      "what its agent wrote is under a name nobody can take",
    );

    // ---- and nobody is shown a word of it ----
    const shown: string[] = [];
    for (const [who, { token, session }] of Object.entries({ ada, bob, cal })) {
      for (const [path, headers] of [
        ...[
          "/api/v3/notifications?all=true",
          "/api/v3/user/notices?all=true",
          `/api/v3/users/${who}/events`,
          "/api/v3/user/repos",
          `/api/v3/repos/${MEMBER}/cottage/issues/1/timeline`,
        ].map((p) => [p, { Authorization: "Bearer " + token }] as const),
        ...[
          "/",
          "/notifications",
          "/notifications?q=is%3Adone",
          "/issues",
          "/activity",
          "/agents",
          "/orgs",
          `/${MEMBER}`,
          `/${MEMBER}/cottage/issues/1`,
        ].map((p) => [p, { cookie: "githost_session=" + session }] as const),
      ]) {
        const res = await fetch(base + path, { headers, redirect: "manual" });
        const text = await res.text();
        ok(res.status < 400, `${who} ${path}: ${String(res.status)}`);
        if (text.toLowerCase().includes(MARK)) shown.push(`${who} ${path}`);
      }
    }
    deepStrictEqual(shown, []);

    // ---- anybody may take the name, and nothing of the first is theirs ----
    const taken = await did(cal.token, "POST", "/api/v3/admin/organizations", {
      login: ORG,
    });
    ok(field(taken, "id") !== orgId);
    deepStrictEqual(
      await did(cal.token, "GET", `/api/v3/orgs/${ORG}/repos`),
      [],
    );
    await quiet();
    await stop();

    // ---- and nothing of it is stored ----
    const left = stored((text) => text.includes(MARK));
    console.log("stored after", JSON.stringify(left, null, 1));
    const ids = [`r${String(repoId)}/`, `a${String(field(agent, "id"))}/`];
    console.log(
      "stored by id",
      JSON.stringify(
        stored((text) => ids.some((id) => text.startsWith(id))),
        null,
        1,
      ),
    );
    console.log(
      "stored by name",
      JSON.stringify(
        stored((text) => text.includes(ORG)),
        null,
        1,
      ),
    );
    deepStrictEqual(
      Object.keys(left).filter((at) => !OUTLIVES.some((x) => at.includes(x))),
      [],
    );
  });

  void it("kept every use within its ceilings", () => {
    ok(over.length === 0, [...new Set(over)].join("\n"));
  });
});
