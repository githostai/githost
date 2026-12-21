// The administrator who starts a restore across its accounts step (githost/githost#300): a backup
// that names them, as another person, not a site administrator, revoked, with identities and a plan,
// changes nothing about them. restoreAccounts takes an account whose login is taken as it is, and
// every step after "create" goes only to the accounts this run made.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  restoreAccounts,
  keyReposOf,
  restoreHomes,
  restoreSignin,
  type Client,
} from "../../scripts/backup.ts";

const STARTER = "ada";

/** A client that records each call, answers 409 to making the starter (who exists) and 201 to the rest. */
function recording(): { c: Client; calls: string[] } {
  const calls: string[] = [];
  const req = (method: string, path: string, opts?: { body?: unknown }) => {
    calls.push(`${method} ${path} ${JSON.stringify(opts?.body ?? null)}`);
    const taken = method === "PUT" && path === `/api/admin/accounts/${STARTER}`;
    return Promise.resolve(
      taken
        ? new Response("{}", { status: 409 })
        : Response.json(
            path.endsWith("/invitations")
              ? { restored: 1, unresolved: [] }
              : path.endsWith("/settings")
                ? { notChosen: path.includes("/acme/") ? ["gone"] : [] }
                : {},
            {
              status:
                method === "GET" || path.endsWith("/settings") ? 200 : 201,
            },
          ),
    );
  };
  return {
    calls,
    c: {
      base: "http://githost.internal",
      req,
      json: async <T>(
        method: string,
        path: string,
        opts?: { body?: unknown },
      ) => (await (await req(method, path, opts)).json()) as T,
    },
  };
}

const invited = (login: string, expiresAt: number) => ({
  login,
  role: "member",
  refs: null,
  paths: null,
  by: "bob",
  createdAt: 1,
  expiresAt,
});

void test("the administrator who starts a restore keeps their id and site role", async () => {
  const dir = mkdtempSync(join(tmpdir(), "restore-accounts-"));
  try {
    const file = join(dir, "accounts.jsonl");
    const limits = {
      caps: { agents: 900 },
      jobs: null,
      sessions: null,
      machineMicros: null,
      ownMachineMicros: null,
    };
    const lines = [
      {
        format: 4,
        signin: {
          name: "old",
          join: "open",
          domains: [],
          verifiedEmail: false,
          invites: [],
        },
      },
      {
        login: STARTER,
        type: "User",
        siteAdmin: false,
        revoked: true,
        name: "Someone else",
        plan: { plan: "free" },
        rateLimit: 1,
        identities: [{ provider: "github", issuer: "x", subject: "1" }],
        limits,
      },
      { login: "bob", type: "User", siteAdmin: true, revoked: true, limits },
      {
        login: "bob/scout",
        type: "Bot",
        owner: "bob",
        stopped: null,
        may_start: false,
      },
      // A damaged line, which doesn't say whether it may start agents: not made.
      { login: "bob/torn", type: "Bot", owner: "bob", stopped: null },
      {
        login: "acme",
        type: "Organization",
        limits,
        invitations: [
          invited("Bob", Date.now() + 60_000),
          invited("bob", 1),
          invited(STARTER, Date.now() + 60_000),
        ],
      },
    ];
    writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    const { c, calls } = recording();
    const out = await restoreAccounts(c, file);
    assert.deepEqual(out.existing, [STARTER]);
    assert.deepEqual(out.made, ["bob", "acme", "bob/scout"]);
    // Invited again: only whom this run made, while the invitation stands. The starter here may be
    // another person than the backup's of that login; one that lapsed needs no word.
    assert.deepEqual(
      out.failed.map((f) => [f.login, f.step]),
      [
        ["acme", "codespaces for gone"],
        ["bob/torn", "may_start"],
        ["acme", `invitation to ${STARTER}`],
      ],
    );
    assert.ok(!calls.some((l) => l.includes("bob%2Ftorn")));
    const again = calls.filter((l) => l.includes("/orgs/acme/invitations"));
    assert.equal(again.length, 1);
    assert.match(again[0] ?? "", /"login":"Bob"/);
    assert.doesNotMatch(again[0] ?? "", /"login":"(bob|ada)"/);
    // The limits before the agents are made, which they count against (#197).
    const set = calls.indexOf(
      `POST /api/admin/accounts/bob/settings ${JSON.stringify({ limits, issueTypes: null, codespaces: null })}`,
    );
    const scout = calls.findIndex((l) => l.includes("bob%2Fscout"));
    assert.ok(set !== -1 && set < scout, calls.join("\n"));
    // Made with its switch as the backup kept it (githost#530).
    assert.match(calls[scout] ?? "", /"may_start":false/);
    const aboutStarter = calls.filter(
      (l) => l.includes(STARTER) && !l.includes("/invitations"),
    );
    // One call names them: the create, refused as taken. No token revoked, no identity, no plan.
    assert.equal(aboutStarter.length, 1, aboutStarter.join("\n"));
    assert.match(aboutStarter[0] ?? "", /^PUT \/api\/admin\/accounts\/ada /);
    // The account the run made gets its steps, as the backup has them.
    assert.ok(calls.includes("POST /api/admin/accounts/bob/revoke null"));
    // The accounts step leaves who may join alone: that's the restore's last step (restoreSignin).
    assert.ok(!calls.some((l) => l.includes("/api/admin/signin")));
    const signin = recording();
    // Joining stays by invitation; that it was open is said.
    assert.deepEqual(await restoreSignin(signin.c, file), {
      failed: [],
      joinWas: "open",
    });
    const [policy] = signin.calls.filter((l) =>
      l.startsWith("PUT /api/admin/signin "),
    );
    assert.match(policy ?? "", /"join":"invite"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("an agent's end comes back as the backup has it, and a line that can't say sends none (#188)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "restore-accounts-"));
  try {
    const file = join(dir, "accounts.jsonl");
    const ended = "2026-12-01T10:00:00.000Z";
    const lines = [
      {
        format: 4,
        signin: {
          name: "old",
          join: "invite",
          domains: [],
          verifiedEmail: false,
          invites: [],
        },
      },
      { login: "bob", type: "User", siteAdmin: false, revoked: false },
      {
        login: "bob/ended",
        type: "Bot",
        owner: "bob",
        may_start: false,
        endedAt: ended,
      },
      {
        login: "bob/never",
        type: "Bot",
        owner: "bob",
        may_start: false,
        endedAt: null,
      },
      {
        login: "bob/unsaid",
        type: "Bot",
        owner: "bob",
        may_start: false,
      },
    ];
    writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    const { c, calls } = recording();
    const out = await restoreAccounts(c, file);
    // Set at each agent's home last, once grants and repositories are back: the restore's own steps each
    // read as an end there, and nothing else tells it which repositories gave the agent keys.
    assert.deepEqual(out.homes, [
      { login: "bob/ended", endedAt: ended },
      { login: "bob/never", endedAt: null },
      { login: "bob/unsaid" },
    ]);
    const keyRepos = await keyReposOf(
      {
        file: (repo: string, path: string) =>
          Promise.resolve(
            path !== "keys.json" || repo === "bob/none"
              ? null
              : JSON.stringify({
                  keys: [],
                  users: [{ agent: "Bob/Ended" }, { agent: "bob/ended" }],
                  used: [],
                  secrets: [],
                }),
          ),
      },
      ["bob/shop", "bob/none", "bob/tools"],
    );
    assert.deepEqual([...keyRepos], [["bob/ended", ["bob/shop", "bob/tools"]]]);
    const last = recording();
    assert.deepEqual(await restoreHomes(last.c, out.homes, keyRepos), []);
    assert.deepEqual(last.calls, [
      `PUT /api/admin/accounts/bob%2Fended/home ${JSON.stringify({ endedAt: ended, keyRepos: ["bob/shop", "bob/tools"] })}`,
      `PUT /api/admin/accounts/bob%2Fnever/home ${JSON.stringify({ endedAt: null, keyRepos: [] })}`,
      // Absent, not null: null would say it never ended, and bring back what it was given before an end.
      `PUT /api/admin/accounts/bob%2Funsaid/home ${JSON.stringify({ keyRepos: [] })}`,
    ]);
    const restoreOf = (name: string): Record<string, unknown> => {
      const line = calls.find((l) =>
        l.startsWith(`PUT /api/admin/accounts/bob%2F${name} `),
      );
      assert.ok(line !== undefined, calls.join("\n"));
      const body: unknown = JSON.parse(line.slice(line.indexOf(" {") + 1));
      assert.ok(typeof body === "object" && body !== null && "restore" in body);
      const restore: unknown = body.restore;
      assert.ok(typeof restore === "object" && restore !== null);
      return { ...restore };
    };
    assert.equal(restoreOf("ended")["endedAt"], ended);
    assert.equal(restoreOf("never")["endedAt"], null);
    // Absent, not null: null would say it never ended, and bring back what it was given before an end.
    assert.ok(!("endedAt" in restoreOf("unsaid")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
