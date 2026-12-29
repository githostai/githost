// The org audit log as an owner reads it (src/lib/account/audit.ts): each entry a sentence, with
// everyone and every team it names by name, and only what moved below it, in words.
import {
  deepStrictEqual,
  doesNotMatch,
  ok,
  strictEqual,
} from "node:assert/strict";
import { test } from "node:test";
import type * as Audit from "@githost/lib/audit";
import {
  acceptedActs,
  askedKey,
  emptyWords,
  narrowedTo,
  oneAsked,
  rowOf,
} from "../src/lib/account/audit.ts";

const AGENT = 2 ** 40 + 10;
const listed = (
  entry: Partial<Audit.Entry>,
  l: Partial<Audit.Listed> = {},
): Audit.Listed => ({
  seq: 7,
  origin: null,
  names: [
    { id: 101, name: "mona" },
    { id: AGENT, name: "geo/atlas" },
  ],
  deleted: [],
  teams: [{ id: 8_000_001, name: "core" }],
  projects: [],
  repository: null,
  signIn: null,
  key: null,
  reason: null,
  ...l,
  entry: {
    v: 1,
    act: "a",
    at: 1_000,
    by: { kind: "user", id: 101, owner: null, chain: [] },
    admin: false,
    through: { kind: "signed-in", id: null, session: null },
    from: null,
    what: "role",
    who: null,
    on: { kind: "organization", id: 104 },
    before: null,
    after: null,
    ...entry,
  },
});
const ORBIT = { on: { kind: "repository", id: 7 } } as const;
const read = { role: "read", refs: null, paths: null };

void test("names an agent by its login and a team by its slug", () => {
  const to = (who: Audit.Entry["who"]) =>
    rowOf(
      "geo",
      listed({ ...ORBIT, who, after: read }, { repository: "orbit" }),
    ).sentence;
  strictEqual(
    to({ kind: "account", id: AGENT }),
    "mona gave geo/atlas Read on geo/orbit",
  );
  strictEqual(
    to({ kind: "team", id: 8_000_001 }),
    "mona gave team core Read on geo/orbit",
  );
  strictEqual(
    rowOf("geo", listed({ on: { kind: "agent", id: AGENT } })).on,
    "geo/atlas",
  );
});

void test("an agent or a team nothing has a name for any more is still a sentence", () => {
  const gone = { names: [{ id: 101, name: "mona" }], teams: [] };
  strictEqual(
    rowOf(
      "geo",
      listed({ ...ORBIT, who: { kind: "team", id: 9 }, before: read }, gone),
    ).sentence,
    "mona took team 9's Read on repository 7 away",
  );
  strictEqual(
    rowOf(
      "geo",
      listed(
        { what: "member", who: { kind: "account", id: 55 }, after: read },
        gone,
      ),
    ).sentence,
    "mona added account 55 to geo as read",
  );
});

void test("an account deleted since is said to be, by its id, as its name went with it (githost#435)", () => {
  const gone = {
    names: [{ id: 101, name: "mona" }],
    deleted: [55],
    repository: "orbit",
  };
  const said = (entry: Partial<Audit.Entry>) =>
    rowOf("geo", listed(entry, gone)).sentence;
  const member = (id: number) =>
    said({ what: "member", who: { kind: "account", id }, after: read });
  strictEqual(
    member(55),
    "mona added account 55 (since deleted) to geo as read",
  );
  strictEqual(member(56), "mona added account 56 to geo as read");
  strictEqual(
    said({ ...ORBIT, who: { kind: "account", id: 55 }, before: read }),
    "mona took account 55's (since deleted) Read on geo/orbit away",
  );
  strictEqual(
    said({
      by: { kind: "user", id: 55, owner: null, chain: [] },
      ...ORBIT,
      who: { kind: "account", id: 101 },
      after: read,
    }),
    "Account 55 (since deleted) gave mona Read on geo/orbit",
  );
  // The entry of the deletion itself says it once.
  strictEqual(
    said({ what: "account", on: { kind: "account", id: 55 }, before: {} }),
    "Account 55 was removed",
  );
});

void test("shows only what moved, in words, with who gave it by name", () => {
  const r = rowOf(
    "geo",
    listed({
      who: { kind: "account", id: AGENT },
      before: { ...read, givenBy: null },
      after: {
        role: "read",
        refs: ["refs/heads/main", "refs/heads/release/*"],
        paths: null,
        givenBy: AGENT,
      },
    }),
  );
  deepStrictEqual(r.changes, [
    { name: "Branches", before: "all", after: "main, release/*" },
    { name: "Given by", before: "none", after: "geo/atlas" },
  ]);
  doesNotMatch(JSON.stringify(r.changes), /refs\/heads|\{\\"/);
});

void test("an invitation taken up reads as accepted only where its own act ended the invitation", () => {
  const me = { kind: "account", id: 101 } as const;
  const orbit = { repository: "orbit" };
  const role = listed({ ...ORBIT, who: me, after: read }, orbit);
  const end = listed(
    { ...ORBIT, what: "invitation", who: me, before: read },
    orbit,
  );
  const other = listed({ ...end.entry, act: "b" }, orbit);
  deepStrictEqual([...acceptedActs([role, end])], ["a"]);
  deepStrictEqual([...acceptedActs([role, other])], []);
  strictEqual(
    rowOf("geo", role, true).sentence,
    "mona got Read on geo/orbit by accepting an invitation",
  );
  strictEqual(
    rowOf("geo", end, true).sentence,
    "mona accepted an invitation to geo/orbit",
  );
  strictEqual(
    rowOf("geo", role).sentence,
    "mona gave themselves Read on geo/orbit",
  );
});

/** harbor's log, as a signed-in owner read it: an agent made, given its grant, suspended, retired. */
const onAgent = {
  who: { kind: "account", id: AGENT },
  on: { kind: "agent", id: AGENT },
} as const;
const GRANT = {
  scopes: { contents: "write", issues: "write", pull_requests: "write" },
  repos: [1, 2, 3],
  refs: null,
  paths: null,
  expiresAt: null,
  makesRepos: false,
};

void test("an agent's grant is said in words, never as it's stored", () => {
  const given = rowOf(
    "geo",
    listed({ ...onAgent, what: "grant", after: { grant: GRANT } }),
  );
  strictEqual(given.sentence, "mona set what geo/atlas may do");
  deepStrictEqual(given.changes, [
    {
      name: "Permissions",
      before: "—",
      after: "write contents, issues, pull requests",
    },
    { name: "Repositories", before: "—", after: "3 repositories" },
  ]);
  const changed = rowOf(
    "geo",
    listed({
      ...onAgent,
      what: "grant",
      before: { grant: GRANT },
      after: {
        grant: {
          ...GRANT,
          scopes: { contents: "write", issues: "read" },
          repos: [1, 2, 4],
          refs: ["refs/heads/atlas/*"],
        },
      },
    }),
  );
  deepStrictEqual(changed.changes, [
    {
      name: "Permissions",
      before: "write contents, issues, pull requests",
      after: "write contents; read issues",
    },
    {
      name: "Repositories",
      before: "3 repositories",
      after: "3 repositories (1 added, 1 taken off)",
    },
    { name: "Branches", before: "all", after: "atlas/*" },
  ]);
  // What it may start agents on: its own words, the models by name.
  const capped = rowOf(
    "geo",
    listed({
      ...onAgent,
      what: "grant",
      before: { grant: GRANT },
      after: {
        grant: { ...GRANT, models: ["claude-sonnet-5-5"], effort: "high" },
      },
    }),
  );
  deepStrictEqual(capped.changes, [
    { name: "Models it may give them", before: "any", after: "Sonnet 5.5" },
    { name: "Highest effort it may give them", before: "any", after: "high" },
  ]);
  const lifted = rowOf(
    "geo",
    listed({
      ...onAgent,
      what: "grant",
      before: { grant: GRANT },
      after: { grant: null },
    }),
  );
  doesNotMatch(JSON.stringify(lifted.changes), /scopes/);
});

void test("an agent suspended, retired, restored or moved is a sentence with no numbers under it", () => {
  const row = (entry: Partial<Audit.Entry>) =>
    rowOf("geo", listed({ ...onAgent, ...entry }));
  const mark = { at: 1_797_650_285_345, by: 101, rank: "owner" };
  const suspended = row({ what: "stop", after: mark });
  strictEqual(suspended.sentence, "mona suspended geo/atlas");
  deepStrictEqual(suspended.changes, []);
  strictEqual(
    row({ what: "stop", before: mark }).sentence,
    "mona lifted geo/atlas's suspension",
  );
  const state = { creator: 101, revokedAt: null, retiredAt: null };
  const retired = row({
    what: "agent",
    before: state,
    after: { ...state, retiredAt: 2_000 },
  });
  strictEqual(retired.sentence, "mona retired geo/atlas");
  deepStrictEqual(retired.changes, []);
  strictEqual(
    row({
      what: "agent",
      before: { ...state, revokedAt: 2_000 },
      after: state,
    }).sentence,
    "mona restored geo/atlas",
  );
  strictEqual(
    row({ what: "creator", before: { creator: 5 }, after: { creator: 101 } })
      .sentence,
    "mona took over geo/atlas",
  );
  // Moved under someone else, it's a move, not an adoption.
  ok(
    row({
      what: "creator",
      before: { creator: 101 },
      after: { creator: 5 },
    }).sentence.startsWith("mona moved geo/atlas under "),
  );
});

void test("a Project is named by its title, and by its number only when nothing has its name", () => {
  const on = { kind: "project", id: 5 } as const;
  const def = {
    on,
    who: { kind: "account", id: 101 },
    after: { role: "admin" },
  } as const;
  strictEqual(
    rowOf("geo", listed(def, { projects: [{ id: 5, name: "Launch plan" }] }))
      .on,
    "the Project “Launch plan”",
  );
  strictEqual(rowOf("geo", listed(def)).on, "project 5");
});

void test("a goal's state reads in words, not as it's stored", () => {
  const { changes } = rowOf(
    "geo",
    listed({
      on: { kind: "agent", id: AGENT },
      what: "goal",
      before: { state: "says_done" },
      after: { state: "working" },
    }),
  );
  deepStrictEqual(changes, [
    { name: "State", before: "says it's done", after: "working on it" },
  ]);
});

void test("an organization's people read as sentences: a role with its article, and who ended an invitation", () => {
  const names = [
    { id: 101, name: "mona" },
    { id: 102, name: "ines" },
  ];
  const ines = { kind: "account", id: 102 } as const;
  const by = (id: number) =>
    ({ kind: "user", id, owner: null, chain: [] }) as const;
  const say = (entry: Partial<Audit.Entry>, l: Partial<Audit.Listed> = {}) =>
    rowOf("geo", listed(entry, { names, ...l })).sentence;
  strictEqual(
    say({
      what: "member",
      who: ines,
      before: { role: "member" },
      after: { role: "owner" },
    }),
    "mona made ines an owner of geo",
  );
  strictEqual(
    say({ what: "invitation", who: ines, after: { role: "member" } }),
    "mona invited ines to geo as a member",
  );
  strictEqual(
    say({ what: "invitation", who: ines, before: { role: "member" } }),
    "mona canceled ines's invitation to geo",
  );
  strictEqual(
    say({
      what: "invitation",
      who: ines,
      before: { role: "member" },
      by: by(102),
    }),
    "ines declined an invitation to geo",
  );
  strictEqual(
    say(
      { ...ORBIT, what: "repository", after: { visibility: "private" } },
      { repository: "orbit" },
    ),
    "mona made the private repository geo/orbit",
  );
});

void test("the reader is you in the log: you, yourself and your, a capital where a sentence starts", () => {
  const mona = { kind: "account", id: 101 } as const;
  const atlas = { kind: "account", id: AGENT } as const;
  const member = { role: "member" };
  const self = listed({ what: "member", who: mona, after: member });
  strictEqual(
    rowOf("geo", self, false, "mona").sentence,
    "You added yourself to geo as a member",
  );
  strictEqual(
    rowOf("geo", self, false, "ines").sentence,
    "mona added mona to geo as a member",
  );
  const theirs = listed({
    what: "invitation",
    by: { kind: "user", id: AGENT, owner: null, chain: [] },
    who: mona,
    before: member,
  });
  strictEqual(
    rowOf("geo", theirs, false, "MONA").sentence,
    "geo/atlas canceled your invitation to geo",
  );
  strictEqual(
    rowOf(
      "geo",
      listed({ what: "member", who: atlas, after: member }),
      false,
      "mona",
    ).sentence,
    "You added geo/atlas to geo as a member",
  );
});

void test("a moment in a change is kept as a moment, for the page to write in its reader's zone", () => {
  const r = rowOf(
    "geo",
    listed({
      what: "invitation",
      who: { kind: "account", id: AGENT },
      after: { role: "member", expiresAt: 5_000 },
    }),
  );
  deepStrictEqual(r.changes.find((c) => c.name === "Expires")?.after, {
    at: 5_000,
  });
});

void test("a codespace an owner stopped is said whose, in the organization's log and in its person's", () => {
  const stop = (l: Partial<Audit.Entry>, viewer: string | null = null) =>
    rowOf(
      "geo",
      listed(
        { what: "codespace", who: { kind: "account", id: AGENT }, ...l },
        { repository: "orbit" },
      ),
      false,
      viewer,
    );
  const org = stop({ ...ORBIT, after: { op: "stop", codespace: 12 } });
  strictEqual(org.sentence, "mona stopped geo/atlas's codespace on geo/orbit");
  deepStrictEqual(org.changes, []);
  strictEqual(
    stop(
      { on: { kind: "computer", id: "r1" }, after: { op: "stop", org: 104 } },
      "geo/atlas",
    ).sentence,
    "mona stopped your codespace",
  );
});

void test("a computer and a codespace are named as they were then, with who removed one", () => {
  const said = (
    before: Audit.State | null,
    after: Audit.State | null,
    more: Partial<Audit.Entry> = {},
  ) => {
    const row = rowOf(
      "geo",
      listed(
        {
          what: "computer",
          on: { kind: "computer", id: "d03051aa6c7643e3" },
          before,
          after,
          ...more,
        },
        { repository: "orbit" },
      ),
    );
    deepStrictEqual(row.changes, []);
    return row.sentence;
  };
  const local = { name: "sams-laptop", kind: "local", createdBy: 101 };
  const by = { by: null };
  strictEqual(said(null, local), "mona added the computer sams-laptop");
  strictEqual(
    said({ ...local, removedAs: "owner" }, null),
    "mona removed the computer sams-laptop",
  );
  strictEqual(
    said({ ...local, removedAs: "self" }, null, by),
    "The computer sams-laptop was removed, from the computer itself",
  );
  strictEqual(
    said({ ...local, removedAs: "token" }, null, by),
    "githost removed the computer sams-laptop",
  );
  // Recorded before names were kept.
  strictEqual(
    said({ kind: "local", removedAs: "self" }, null, by),
    "A computer (d03051aa) was removed, from the computer itself",
  );
  strictEqual(
    said(
      null,
      { kind: "local" },
      { ...by, from: { act: null, why: "already-there" } },
    ),
    "A computer (d03051aa) was here",
  );
  strictEqual(
    said(
      { name: "ip-10-2-41-7" },
      { name: "Studio" },
      { what: "computer-name" },
    ),
    "mona renamed the computer “ip-10-2-41-7” to “Studio”",
  );
  const codespace = { name: "tidy-kite", kind: "codespace" };
  strictEqual(said(null, codespace), "mona made the codespace tidy-kite");
  strictEqual(said(codespace, null), "mona deleted the codespace tidy-kite");
  const uses = {
    what: "computer-use",
    who: { kind: "account", id: AGENT },
  } as const;
  strictEqual(
    said(null, { name: "desk" }, uses),
    "mona let geo/atlas start agents on the computer desk",
  );
  strictEqual(
    said({ name: "desk" }, null, uses),
    "mona stopped geo/atlas starting agents on the computer desk",
  );
  const runs = {
    what: "computer-workflows",
    who: { kind: "workflows", id: "r7" },
  } as const;
  strictEqual(
    said(null, { name: "desk" }, runs),
    "mona let geo/orbit's workflows run on the computer desk",
  );
  strictEqual(
    said({ name: "desk" }, null, runs),
    "mona stopped geo/orbit's workflows running on the computer desk",
  );
});

void test("a workflow turned off or on is named by its file, and the sentence says all of it", () => {
  const path = ".github/workflows/nightly.yml";
  const turned = (from: string, to: string) => {
    const row = rowOf(
      "geo",
      listed(
        {
          what: "workflow",
          on: { kind: "repository", id: 7 },
          before: { path, state: from },
          after: { path, state: to },
        },
        { repository: "orbit" },
      ),
    );
    strictEqual(row.changes.length, 0);
    deepStrictEqual(row.place, {
      href: "/geo/orbit/actions?workflow=nightly.yml",
      label: "Workflow",
    });
    return row.sentence;
  };
  strictEqual(
    turned("active", "disabled_manually"),
    "mona turned off the workflow nightly.yml on geo/orbit",
  );
  strictEqual(
    turned("disabled_inactivity", "active"),
    "mona turned the workflow nightly.yml on geo/orbit back on",
  );
});

void test("a secret and who gets it are sentences that name it, with no version or value under them", () => {
  const secret = {
    name: "DEPLOY",
    for: "codespaces",
    version: 1,
    visibility: "all",
    agents: "all",
    where: null,
  };
  const said = (
    before: Audit.State | null,
    after: Audit.State | null,
    more: Partial<Audit.Entry> = {},
    l: Partial<Audit.Listed> = {},
  ) => rowOf("geo", listed({ what: "secret", before, after, ...more }, l));
  strictEqual(
    said(null, secret).sentence,
    "mona added the Codespaces secret DEPLOY to geo",
  );
  const again = said(secret, { ...secret, version: 2 });
  strictEqual(
    again.sentence,
    "mona gave the Codespaces secret DEPLOY in geo a new value",
  );
  deepStrictEqual(again.changes, []);
  const reach = said(secret, { ...secret, visibility: "selected" });
  strictEqual(
    reach.sentence,
    "mona changed who gets the Codespaces secret DEPLOY in geo",
  );
  deepStrictEqual(reach.changes, [
    {
      name: "Repositories",
      before: "all repositories",
      after: "selected repositories",
    },
  ]);
  strictEqual(
    said({ name: "NPM", for: "actions", updatedAt: 5 }, null, ORBIT, {
      repository: "orbit",
    }).sentence,
    "mona removed the Actions secret NPM from geo/orbit",
  );
  const use = said(
    null,
    { name: "DEPLOY", for: "codespaces" },
    { what: "secret-use", who: { kind: "repository", id: 7 } },
    { repository: "orbit" },
  );
  strictEqual(
    use.sentence,
    "mona let geo/orbit have the Codespaces secret DEPLOY in geo",
  );
  deepStrictEqual(use.changes, []);
});

void test("an environment's variable says who set, changed or removed it, and where", () => {
  const host = { name: "HOST", environment: "production", updatedAt: 1 };
  const said = (before: Audit.State | null, after: Audit.State | null) => {
    const r = rowOf(
      "geo",
      listed(
        { ...ORBIT, what: "variable", before, after },
        { repository: "orbit" },
      ),
    );
    deepStrictEqual(r.changes, []);
    return r.sentence;
  };
  strictEqual(
    said(null, host),
    "mona added the variable HOST of production in geo/orbit",
  );
  strictEqual(
    said(host, { ...host, updatedAt: 2 }),
    "mona changed the variable HOST of production in geo/orbit",
  );
  strictEqual(
    said(host, { ...host, name: "PLACE" }),
    "mona changed the variable HOST of production in geo/orbit, now PLACE",
  );
  strictEqual(
    said(host, null),
    "mona removed the variable HOST of production in geo/orbit",
  );
});

void test("a repository's mods say who landed them, by which commit, and what they may do", () => {
  const r = rowOf(
    "geo",
    listed(
      {
        ...ORBIT,
        what: "mods",
        before: {
          name: "triage.ts",
          file: "f1",
          permissions: { contents: "read" },
          declared: false,
          starts: [],
          commit: "a".repeat(40),
          pull: null,
        },
        after: {
          name: "triage.ts",
          file: "f2",
          permissions: { contents: "write" },
          declared: true,
          starts: ["geo/atlas", { assignee: ["geo/*"] }],
          commit: "b".repeat(40),
          pull: 12,
        },
      },
      { repository: "orbit" },
    ),
  );
  strictEqual(r.sentence, "mona changed the mod triage.ts in geo/orbit");
  deepStrictEqual(r.changes, [
    {
      name: "Mods may",
      before: "read contents",
      after: "write contents",
    },
    {
      name: "Can start",
      before: "no agents",
      after: "geo/atlas, an assigned agent that matches geo/*",
    },
    { name: "Commit", before: "aaaaaaa", after: "bbbbbbb" },
    { name: "Pull request", before: "none", after: "#12" },
  ]);
});

void test("an account's own entries say it was made, suspended, restored or removed", () => {
  const mona = { kind: "account", id: 101 } as const;
  const self = { kind: "user", id: 101, owner: null, chain: [] } as const;
  const say = (e: Partial<Audit.Entry>, viewer: string | null = null): string =>
    rowOf(
      "geo",
      listed({ what: "account", on: mona, who: mona, ...e }),
      false,
      viewer,
    ).sentence;
  const open = { revokedAt: null, retiredAt: null };
  strictEqual(say({ after: open }, "mona"), "You signed up");
  strictEqual(say({ after: open }), "mona signed up");
  strictEqual(
    say({ by: null, after: open }, "mona"),
    "githost made your account",
  );
  strictEqual(
    say(
      { by: null, before: open, after: { revokedAt: 5, retiredAt: null } },
      "mona",
    ),
    "githost suspended your account",
  );
  strictEqual(
    say({ by: null, before: { revokedAt: 5, retiredAt: null }, after: open }),
    "githost restored mona's account",
  );
  strictEqual(
    say({ by: self, before: { login: "mona" } }, "mona"),
    "Your account was removed",
  );
  // Removed by a site administrator, it has no name left to show: it's named by its id, once.
  strictEqual(
    say({
      on: { kind: "account", id: 8 },
      who: { kind: "account", id: 8 },
      before: { login: "walk" },
    }),
    "Account 8 was removed",
  );
  strictEqual(
    say({
      on: { kind: "organization", id: 104 },
      who: null,
      before: { deleted: false },
      after: { deleted: true, restorableUntil: 9 },
    }),
    "mona deleted geo",
  );
});

void test("a fine-grained token's permissions are words, and one made with a token says another", () => {
  const me = { kind: "account", id: 101 } as const;
  const row = rowOf(
    "geo",
    listed({
      what: "token",
      who: me,
      on: me,
      through: { kind: "token", id: "t0", session: null },
      after: {
        token: "t1",
        full: false,
        permissions: { contents: "read", issues: "write" },
      },
    }),
    false,
    "mona",
  );
  strictEqual(row.sentence, "You made a personal token");
  strictEqual(row.through, "with another token");
  deepStrictEqual(
    row.changes.find((c) => c.name === "Permissions")?.after,
    "write issues; read contents",
  );
});

void test("a token is said by its name: made, renamed and revoked, by its person or by another", () => {
  const me = { kind: "account", id: 101 } as const;
  const ci = { token: "t1", name: "ci", full: true, permissions: null };
  const said = (e: Partial<Parameters<typeof listed>[0]>, viewer = "mona") =>
    rowOf(
      "geo",
      listed({ what: "token", who: me, on: me, ...e }),
      false,
      viewer,
    );
  const made = said({ before: null, after: ci });
  strictEqual(made.sentence, "You made the token “ci”");
  strictEqual(
    made.changes.some((c) => c.before === "ci" || c.after === "ci"),
    false,
  );
  strictEqual(
    said({ before: ci, after: null }).sentence,
    "You revoked the token “ci”",
  );
  const renamed = said({ before: ci, after: { ...ci, name: "deploys" } });
  strictEqual(renamed.sentence, "You changed the token “ci”");
  strictEqual(renamed.changes[0]?.after, "deploys");
  // Another's hand, on hers.
  strictEqual(
    said({
      before: ci,
      after: null,
      by: { kind: "user", id: 102, owner: null, chain: [] },
    }).sentence.endsWith("revoked your token “ci”"),
    true,
  );
});

void test("a token's access is said as the Tokens page says it", () => {
  const me = { kind: "account", id: 101 } as const;
  const access = (full: boolean) =>
    rowOf(
      "geo",
      listed({
        what: "token",
        who: me,
        on: me,
        after: { token: "t1", full, permissions: null },
      }),
    ).changes.find((c) => c.name === "Access")?.after;
  strictEqual(access(true), "full access");
  strictEqual(access(false), "fine-grained");
});

void test("money moved between agents' budgets names the other one, and says when an old one was written down", () => {
  const funds = (before: number, after: Audit.State) =>
    rowOf(
      "geo",
      listed({
        what: "funds",
        who: { kind: "account", id: AGENT },
        on: { kind: "agent", id: AGENT },
        before: { allotted: before },
        after: { kind: "transfer", entry: "k1", ...after },
      }),
    ).changes;
  const money = (before: string, after: string) => ({
    name: "Budget",
    before,
    after,
  });
  deepStrictEqual(funds(1e6, { allotted: 3e6, from: 101, recorded: 5_000 }), [
    money("$1.00", "$3.00"),
    { name: "From", before: "—", after: "mona" },
    { name: "Recorded", before: "—", after: { at: 5_000 } },
  ]);
  deepStrictEqual(funds(3e6, { allotted: 1e6, from: 101 }), [
    money("$3.00", "$1.00"),
    { name: "Returned to", before: "—", after: "mona" },
  ]);
  // From nobody's budget: whoever gave it is in the sentence.
  deepStrictEqual(funds(1e6, { allotted: 3e6, from: null }), [
    money("$1.00", "$3.00"),
  ]);
});

void test("a sign-in, a sign-in link and a restore each say what they are, with an administrator's reason", () => {
  const mine = {
    who: { kind: "account", id: 101 },
    on: { kind: "account", id: 101 },
  } as const;
  const row = (
    entry: Partial<Audit.Entry>,
    l: Partial<Audit.Listed> = {},
  ): ReturnType<typeof rowOf> =>
    rowOf("mona", listed({ ...mine, ...entry }, l));
  // A browser signed in, by a provider or a token: no link was made.
  const signedIn = row({ what: "sign-in", after: { session: "s1" } });
  ok(signedIn.sentence.endsWith(" signed in on the web"), signedIn.sentence);
  strictEqual(signedIn.reason, null);
  const link = row(
    {
      what: "sign-in",
      admin: true,
      by: { kind: "user", id: 102, owner: null, chain: [] },
      after: { link: "made", expiresAt: 5 },
    },
    {
      names: [
        { id: 101, name: "mona" },
        { id: 102, name: "chris" },
      ],
      reason: "Mona lost her phone",
    },
  );
  ok(link.sentence.includes("made a link to sign in to"), link.sentence);
  strictEqual(link.reason, "Mona lost her phone");
  // Used, by whoever had it: nobody knows who until they're in.
  const used = row({
    what: "sign-in",
    by: null,
    from: { act: "act-1", why: "sign-in-link" },
    before: { link: "made", expiresAt: 5 },
  });
  strictEqual(used.sentence, "Somebody signed in to mona's account");
  strictEqual(used.whyWords, "with an administrator's sign-in link");
  const restore = row({
    what: "restore",
    who: null,
    admin: true,
    after: { wasAt: 5 },
  });
  ok(restore.sentence.includes("back as it was"), restore.sentence);
});

void test("money moved says so in words, and never that githost did it where nobody kept who", () => {
  const said = (recorded: Audit.State) =>
    rowOf(
      "geo",
      listed({
        by: null,
        through: null,
        from: { act: null, why: "budget-moved" },
        what: "funds",
        who: { kind: "account", id: AGENT },
        on: { kind: "agent", id: AGENT },
        after: { allotted: 1e6, kind: "open", entry: "k1", ...recorded },
      }),
    );
  const old = said({ recorded: 5_000 });
  strictEqual(
    old.sentence,
    "geo/atlas's budget was set, and who did it wasn't kept",
  );
  strictEqual(old.whyWords, null);
  strictEqual(old.whatWords, "budget");
  strictEqual(said({}).sentence, "githost set geo/atlas's budget");
});

void test("a key's entries say what was done with it", () => {
  const key = { on: { kind: "key", id: "r7.4" } } as const;
  const said = (
    e: Partial<Audit.Entry>,
    l: Partial<Audit.Listed> = { key: "NPM_TOKEN", repository: "orbit" },
  ) => rowOf("geo", listed({ ...key, ...e }, l)).sentence;
  const who = { kind: "account", id: AGENT } as const;
  strictEqual(
    said({ what: "key", before: {} }),
    "mona removed key NPM_TOKEN in geo/orbit",
  );
  // A new value is told from a change of where it may go.
  strictEqual(
    said({
      what: "key",
      before: { version: 1, savedAt: 1_000 },
      after: { version: 2, savedAt: 2_000 },
    }),
    "mona replaced key NPM_TOKEN in geo/orbit",
  );
  strictEqual(
    said({
      what: "key",
      before: { version: 1, savedAt: 1_000, where: { hosts: ["a.example"] } },
      after: { version: 2, savedAt: 1_000, where: { hosts: ["b.example"] } },
    }),
    "mona changed where key NPM_TOKEN in geo/orbit may go",
  );
  strictEqual(
    said({ what: "key-use", who, after: {} }),
    "mona let geo/atlas use key NPM_TOKEN in geo/orbit",
  );
  strictEqual(
    said({ what: "key-use", who, before: {} }),
    "mona stopped geo/atlas using key NPM_TOKEN in geo/orbit",
  );
  // The repository is said once.
  for (const kind of ["workflows", "mirror"] as const)
    strictEqual(
      said({ what: "key-use", who: { kind, id: "r7" }, after: {} }),
      `mona let geo/orbit's ${kind} use key NPM_TOKEN`,
    );
  // An organization's key given to a repository isn't saved in it.
  strictEqual(
    said({
      what: "key-use",
      on: { kind: "key", id: "a5.3" },
      who: { kind: "repository", id: 7 },
      after: {},
    }),
    "mona let geo/orbit use key NPM_TOKEN",
  );
  // The organization's own is in no repository, and one nothing kept a name for still has its id.
  strictEqual(
    said({ what: "key", after: {} }, { key: "NPM_TOKEN" }),
    "mona saved key NPM_TOKEN",
  );
  strictEqual(
    said({ what: "key", after: {} }, { repository: "orbit" }),
    "mona saved a key in geo/orbit (r7.4)",
  );
});

void test("what moved in a key's entries is in words, never as it's kept", () => {
  const key = { on: { kind: "key", id: "a104.4" } } as const;
  const where = {
    hosts: ["api.example.com"],
    headers: [{ header: "authorization", how: "bearer" }],
    calls: null,
  };
  const state = { version: 1, savedBy: 101, savedAt: 1_000, where };
  const changes = (e: Partial<Audit.Entry>) =>
    rowOf("geo", listed({ ...key, ...e }, { key: "NPM_TOKEN" })).changes;
  deepStrictEqual(
    changes({
      what: "key",
      after: {
        ...state,
        saverHome: 104,
        restoredFrom: "r9.2",
        sentDespite: "Stripe",
      },
    }),
    [
      { name: "Saved by", before: "—", after: "mona" },
      { name: "Saved", before: "—", after: { at: 1_000 } },
      { name: "Sent to", before: "—", after: "api.example.com" },
      {
        name: "Saved though it looked like a key for",
        before: "—",
        after: "Stripe",
      },
      { name: "Sent as", before: "—", after: "a bearer token" },
      { name: "Requests", before: "—", after: "any" },
    ],
  );
  // Only the part that changed.
  deepStrictEqual(
    changes({
      what: "key",
      before: state,
      after: {
        ...state,
        version: 2,
        where: {
          ...where,
          calls: [{ name: "read", method: "GET", path: "/v1/**" }],
        },
      },
    }),
    [{ name: "Requests", before: "any", after: "GET /v1/**" }],
  );
  const use = { givenBy: 101, givenAt: 1_000, until: null, mayPassOn: true };
  const who = { kind: "account", id: AGENT } as const;
  deepStrictEqual(
    changes({ what: "key-use", who, after: { from: AGENT, ...use } }),
    [
      { name: "Passed on by", before: "—", after: "geo/atlas" },
      { name: "Given by", before: "—", after: "mona" },
      { name: "Given", before: "—", after: { at: 1_000 } },
      { name: "May pass it on", before: "—", after: "yes" },
    ],
  );
  deepStrictEqual(
    changes({ what: "key-use", who, after: { from: null, ...use } }).map(
      (c) => c.name,
    ),
    ["Given by", "Given", "May pass it on"],
  );
});

void test("a skipped branch rule says which branch, what was skipped and the commits, in words", () => {
  const changes = (after: Record<string, unknown>, before = {}) =>
    rowOf(
      "geo",
      listed(
        {
          ...ORBIT,
          what: "bypass",
          before: { ref: "refs/heads/main", oid: "a".repeat(40), ...before },
          after: {
            ref: "refs/heads/main",
            oid: "b".repeat(40),
            pull: null,
            pattern: null,
            blockers: null,
            checks: null,
            ...after,
          },
        },
        { repository: "orbit" },
      ),
    ).changes.map((c) => [c.name, c.before, c.after]);
  // A merge: the merge gate's own words, a check by its name.
  deepStrictEqual(
    changes({
      skipped: ["required_pull_request_reviews", "required_status_checks"],
      pull: 12,
      pattern: "refs/heads/main",
      blockers: [
        {
          rule: "required_pull_request_reviews",
          reason: "1 approving review required",
        },
        { rule: "required_status_checks", reason: "checks haven't passed" },
      ],
      checks: [{ context: "test", state: "failure" }],
    }),
    [
      ["Branch", "—", "main"],
      ["Skipped", "—", "failing check test, 1 approving review required"],
      ["Pull request", "—", "#12"],
      ["Commit", "aaaaaaa", "bbbbbbb"],
    ],
  );
  // A push, and a branch it made: nothing to come from.
  deepStrictEqual(changes({ skipped: ["pull_request", "non_fast_forward"] }), [
    ["Branch", "—", "main"],
    ["Skipped", "—", "changes only through a pull request, no force pushes"],
    ["Commit", "aaaaaaa", "bbbbbbb"],
  ]);
  deepStrictEqual(
    changes({ skipped: ["creation"] }, { oid: "0".repeat(40) }).at(-1),
    ["Commit", "—", "bbbbbbb"],
  );
});

void test("one agent's log says when it did nothing, and narrowing it further keeps whose it is", () => {
  const none = { first: true, narrowed: false, more: false, of: null };
  strictEqual(
    emptyWords({ ...none, by: "harbor/scribe" }),
    "harbor/scribe changed nothing that this log keeps.",
  );
  strictEqual(
    emptyWords({ ...none, narrowed: true, by: "harbor/scribe" }),
    "harbor/scribe changed nothing of this kind.",
  );
  strictEqual(emptyWords({ ...none, by: null }), "Nothing recorded yet.");
  strictEqual(
    emptyWords({
      ...none,
      by: null,
      of: { param: "key", value: "r12.3", name: "that key" },
    }),
    "This log has nothing about that key.",
  );
  strictEqual(
    emptyWords({
      ...none,
      by: "tomas",
      of: { param: "key", value: "r12.3", name: "that key" },
    }),
    "tomas changed nothing about that key.",
  );
  const at = "https://githost.test/settings/security-log";
  strictEqual(
    narrowedTo(
      new URL(`${at}?by=harbor%2Fscribe&why=blocked&after=9`),
      "what",
      "role",
    ),
    "/settings/security-log?by=harbor%2Fscribe&what=role",
  );
  strictEqual(
    narrowedTo(new URL(at), "why", "repository-made"),
    "/settings/security-log?why=repository-made",
  );
  // One key's log stays that key's, and only an id githost writes asks for one.
  strictEqual(
    narrowedTo(new URL(`${at}?key=r12.3`), "what", "key-use"),
    "/settings/security-log?key=r12.3&what=key-use",
  );
  strictEqual(askedKey(new URL(`${at}?key=NPM_TOKEN`)), null);
  // Nor does one secret's, and every kind can be shown again without losing whose, or which.
  const one = `${at}?by=ada&secret=r12%2Factions%2FNPM_TOKEN%2Fa%2Fb`;
  strictEqual(
    narrowedTo(new URL(one), "what", "secret"),
    "/settings/security-log?by=ada&secret=r12%2Factions%2FNPM_TOKEN%2Fa%2Fb&what=secret",
  );
  strictEqual(
    narrowedTo(new URL(`${one}&what=secret`), null),
    "/settings/security-log?by=ada&secret=r12%2Factions%2FNPM_TOKEN%2Fa%2Fb",
  );
  strictEqual(
    oneAsked(new URL(one), [{ on: "ada/orbit" }])?.name,
    "the a/b secret NPM_TOKEN in ada/orbit",
  );
  strictEqual(
    oneAsked(new URL(`${at}?secret=a5/codespaces/TIDE`), [])?.name,
    "the Codespaces secret TIDE",
  );
  // One of two agents that had the name stays that one.
  strictEqual(
    narrowedTo(new URL(`${at}?by=harbor%2Fscribe&id=12`), "what", "role"),
    "/settings/security-log?by=harbor%2Fscribe&id=12&what=role",
  );
});

void test("a webhook's entry says where it sends, and leads to the webhooks", () => {
  const hook = {
    webhookId: 3,
    host: "deploy.example",
    events: ["push"],
    active: true,
    insecureSsl: false,
    hasSecret: false,
    version: 1,
  };
  const row = (before: Audit.State | null, after: Audit.State | null) =>
    rowOf("geo", listed({ what: "webhook", before, after }));
  const added = row(null, hook);
  strictEqual(added.sentence, "mona added a webhook for deploy.example to geo");
  deepStrictEqual(added.place, {
    href: "/orgs/geo/settings/hooks",
    label: "Webhooks",
  });
  deepStrictEqual(
    added.changes.map((c) => c.name),
    ["Events", "Active"],
  );
  strictEqual(
    row(hook, { ...hook, host: "other.example", version: 2 }).sentence,
    "mona changed the webhook for other.example on geo",
  );
  // Only its count of edits moved: the entry never keeps a path or a secret, so it says it was one of them.
  const secret = row(hook, { ...hook, version: 2 });
  strictEqual(
    secret.sentence,
    "mona changed the address or secret of the webhook for deploy.example on geo",
  );
  deepStrictEqual(secret.changes, []);
  deepStrictEqual(row(hook, { ...hook, events: ["*"] }).changes, [
    { name: "Events", before: "push", after: "everything" },
  ]);
  const removed = row(hook, null);
  strictEqual(
    removed.sentence,
    "mona removed the webhook for deploy.example from geo",
  );
  strictEqual(removed.place, null);
});
