// Export and restore (docs/selfhost/backup.md), on the backup test's seeded state (tests/backup/run.ts):
// export the seeded repository `upa` with scripts/backup.ts, verify the files, restore them into a
// new repository on the same instance, back up the whole instance (accounts too), and restore the
// backup onto a second, empty instance; then read each copy as the original was read (snapshot.ts)
// and compare, and compare the accounts. Says problems as readable lines.
import { STRAY, STRAY_ROWS } from "./stray.ts";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import {
  backupAll,
  client,
  type Client,
  exportAccounts,
  exportRepo,
  localPath,
  regrant,
  restoreRepo,
  verifyExport,
} from "../../scripts/backup.ts";
import type { Manifest, SeedPrincipal } from "../upgrade/seed.ts";
import {
  backupStatuses,
  statusesDir,
  statusOwners,
} from "../../scripts/backup-statuses.ts";
import { comparedWhole } from "./compared.ts";
import { makeProject, projectFacts } from "../upgrade/project.ts";
import { backupAudit } from "../../scripts/backup-audit.ts";
import { compareAudit } from "../../scripts/backup-compare.ts";
import { compare, snapshot, withoutItsId } from "../upgrade/snapshot.ts";
import type { Snapshot } from "../upgrade/snapshot.ts";
import { signInByLink } from "../signin/claim.ts";
import { restoreLocally, restoreSession } from "./restore-local.ts";

/** An account as GET /api/v3/users/:login answers (the fields read here). */
interface Tree {
  chain?: { login: string }[];
  grant?: { repositories?: string[] };
}
/** A line of an accounts file (the fields read here). */
interface AccountLine {
  login: string;
  type?: string;
  id?: number;
  /** Its ids on instances before this one (#197): a restore adds `id` to them. */
  formerIds?: number[];
  /** An owner's agents holding all of its repositories: {login, role, giverRoot}. */
  agentsAll?: unknown[];
  /** A person's choice for an agent (#105): {by: login | null, at, grant}. */
  chosen?: unknown;
  /** An organization's base role: none, read, write or admin. */
  baseRole?: string | null;
  /** An organization's that nobody has answered (#197). */
  invitations?: { login: string }[] | undefined;
  identities?: unknown[] | undefined;
  siteAdmin?: boolean | undefined;
  signin?:
    | { invites?: { usedBy?: string | undefined }[] | undefined }
    | undefined;
}

/**
 * What legitimately differs in a restored copy, beside its name and its ids (withoutItsId): its
 * webhooks come back switched off, as rows of their own.
 * Not here on purpose: CI runs in flight. A restore starts no run (the export leaves out
 * ci_dispatches), so one that was queued or in progress comes back completed and `cancelled`,
 * saying so (apps/repo/src/export/restore-sql.ts), and its waiting_for_runner goes from an object
 * to null. The seed's run always completes before a seed is cached (run.ts), so this compare never
 * meets one; if it does, the difference should show.
 */
const DIFFERS = [
  /^repos\.upa\.hooks\.\d+\.active$/,
  // Accounts by their ids here: a commit's chain, and the app a person signed in through, whose slug
  // holds its person's id (github-shapes' appSlug). The accounts themselves are compared by login.
  /\.provenance\.chain_ids\.\d+$/,
  /\.performed_via_github_app\.slug$/,
  // A saved key comes back still sealed, and says so (program#364): restoredKeys checks it.
  /^repos\.upa\.keys\.[^.]+\.restored$/,
];

/** `manifest` with upa pointing at `name`, and only upa. */
function aimed(
  manifest: Manifest,
  name: string,
  principals: Record<string, SeedPrincipal> = manifest.principals,
  owner = "acceptance",
): Manifest {
  const repos = {
    upa: {
      ...manifest.repos.upa,
      name,
      full: `${owner}/${name}`,
      api: owner === "acceptance" ? name : `${owner}/${name}`,
      v3: `/api/v3/repos/${owner}/${name}`,
      git: `${owner}/${name}`,
    },
  };
  if (owner === "acceptance") return { ...manifest, principals, repos };
  // Saved keys and secrets open only under the owner they were saved under: another's copy has none.
  const { keys: _keys, secrets: _secrets, ...rest } = manifest;
  return { ...rest, principals, repos };
}

/** A copy's snapshot of upa, without its own ids, its name and URLs read as the original's. */
function asOriginal(snap: Snapshot, name: string): Record<string, unknown> {
  const { upa } = snap.repos;
  if (upa === undefined) throw new Error("a snapshot without upa");
  return JSON.parse(
    JSON.stringify(withoutItsId(upa)).replace(
      new RegExp(`\\b${name}\\b`, "g"),
      "upa",
    ),
  ) as Record<string, unknown>;
}

/** `s` up to its first `sep` (all of it when there's none). */
function upTo(s: string, sep: string): string {
  const i = s.indexOf(sep);
  return i < 0 ? s : s.slice(0, i);
}

/** A copy's keys each say they came back from a backup, as the original's don't. */
function restoredKeys(
  where: string,
  want: Record<string, unknown>,
  got: Record<string, unknown>,
): string[] {
  const keysOf = (r: Record<string, unknown>) =>
    (r.keys ?? {}) as Record<string, { restored?: unknown }>;
  return Object.entries(keysOf(want)).flatMap(([name, k]) =>
    k.restored === false && keysOf(got)[name]?.restored === true
      ? []
      : [
          `${where}: key ${name} restored ${String(keysOf(got)[name]?.restored)}, the original's ${String(k.restored)}`,
        ],
  );
}

/** What differs between an original and its copy: lost or changed in the copy, or only in it. */
function differences(
  want: Record<string, unknown>,
  got: Record<string, unknown>,
): string[] {
  const [was, is] = [{ repos: { upa: want } }, { repos: { upa: got } }];
  const added = compare(is, was)
    .filter((d) => /^[^ ]*: (missing|had \d+ elements)/.test(d))
    .map((d) => d.replace(/: (missing|had)/, ": only in the copy, $1"));
  return [...compare(was, is), ...added].filter(
    (d) => !DIFFERS.some((re) => re.test(upTo(d, ":"))),
  );
}

/**
 * A repository's wiki (program#395), from its first page through export, verify and restore: every file
 * of its export comes whole, who has access left to its repository, and its page is in the copy.
 */
async function wikiCopied(
  base: string,
  admin: ReturnType<typeof client>,
  restorer: Client,
  hal: string,
  work: string,
): Promise<string[]> {
  const text = "A page kept in a backup.\n";
  const halC = client(base, hal);
  await halC.json("POST", "/api/v3/user/repos", { body: { name: "kept" } });
  await saveHome(base, hal, "kept", text);
  const dir = join(work, "export-wiki");
  const contents = await exportRepo(admin, "hal/kept.wiki", dir);
  const problems = (await verifyExport(dir)).map(
    (p) => `the wiki's export: ${p}`,
  );
  if (contents.keys === undefined)
    problems.push("the wiki's export stopped before its keys");
  const grants = JSON.parse(readFileSync(join(dir, "grants.json"), "utf8")) as {
    collaborators: unknown[];
    teams: unknown[];
  };
  if (grants.collaborators.length + grants.teams.length > 0)
    problems.push(`the wiki's export has grants: ${JSON.stringify(grants)}`);
  await restoreRepo(restorer, dir, "hal/kept-copy");
  const page = await halC.json<{ content: string }>(
    "GET",
    "/api/v3/repos/hal/kept-copy/contents/Home.md",
  );
  const got = Buffer.from(page.content, "base64").toString("utf8");
  if (got !== text)
    problems.push(`the wiki's page came back as ${JSON.stringify(got)}`);
  return problems;
}

/** hal's repository for the cases a real backup has and the rest of the round trip doesn't. */
const CASES = "restore-cases";
/** The one an agent of hal's made, which it reaches by having made it and not by its grant's names. */
const MADE = "made-by-agent";
/** Over scripts/backup.ts's 64 MiB a single PUT takes: the restore sends it in parts. */
const BIG = (64 << 20) + 1;

/**
 * What a real backup has that the restore must bring back through its own routes, on hal's
 * (the acceptance interface's are left out of a restore, so its revoked agent and saved key never
 * reach one): an agent of hal's, revoked; hal's rate limit and plan, set by an administrator; a
 * saved key on a repository of hal's; a release asset too big for one request; what an agent said
 * there, naming a repository that's public and one that's private; invitations to uporg and to that
 * repository which upid hasn't answered; a repository one of hal's agents made; and what an agent of
 * hal's committed and said there before it was retired.
 */
async function seedRestoreCases(
  admin: ReturnType<typeof client>,
  hal: ReturnType<typeof client>,
): Promise<string[]> {
  const problems: string[] = [];
  const agent = await hal.json<{ login?: string }>(
    "POST",
    "/api/v3/user/agents",
    { body: { name: "bot-revoked" } },
  );
  const login = agent.login ?? "hal/bot-revoked";
  const revoked = await admin.req(
    "POST",
    `/api/admin/accounts/${encodeURIComponent(login)}/revoke`,
    { ok: [200] },
  );
  await revoked.arrayBuffer();
  await admin.json("PATCH", "/api/admin/users/hal/rate_limit", {
    body: { rate_limit: { core: 4321, writes_per_minute: 77 } },
  });
  await admin.json("PUT", "/api/admin/accounts/hal/plan", {
    body: { plan: "team", reason: "the round trip's" },
  });
  await hal.json("POST", "/api/v3/user/repos", {
    body: { name: CASES, private: true },
  });
  await hal.json("PUT", `/api/v3/repos/hal/${CASES}/contents/README.md`, {
    body: {
      message: "A first commit, for a release",
      content: Buffer.from("restore cases\n").toString("base64"),
    },
  });
  const key = await hal.req(
    "PUT",
    `/api/repos/hal/${CASES}/keys/ROUND_TRIP_KEY`,
    {
      body: {
        value: "made-up-round-trip-" + "k".repeat(24),
        about: "The round trip's key",
        where: {
          hosts: ["api.example.com"],
          headers: [{ header: "authorization", how: "bearer" }],
          calls: [{ name: "me", method: "GET", path: "/v1/me" }],
        },
      },
      ok: [201],
    },
  );
  await key.arrayBuffer();
  const rel = await hal.json<{ id: number }>(
    "POST",
    `/api/v3/repos/hal/${CASES}/releases`,
    { body: { tag_name: "v1", name: "One" } },
  );
  const asset = await hal.req(
    "POST",
    `/api/v3/repos/hal/${CASES}/releases/${String(rel.id)}/assets?name=big.bin`,
    {
      raw: Buffer.alloc(BIG, 7),
      headers: { "content-type": "application/octet-stream" },
      ok: [201],
    },
  );
  await asset.arrayBuffer();
  const issue = await hal.json<{ number: number }>(
    "POST",
    `/api/v3/repos/hal/${CASES}/issues`,
    { body: { title: "What an agent said" } },
  );
  const says = await hal.json<{ login: string; token: string }>(
    "POST",
    "/api/v3/user/agents",
    {
      body: {
        name: "bot-says",
        grant: {
          permissions: { issues: "write", metadata: "read" },
          repositories: [`hal/${CASES}`],
        },
      },
    },
  );
  await givenCases(admin, hal, says);
  for (const beside of Object.values(SAYS)) {
    const said = await callTool(admin.base, says.token, "status", {
      text: `On hal/${CASES}#${String(issue.number)}, beside ${beside}`,
    });
    // Kept on the repository: unless its words name the private one, it's shown there too.
    if (beside !== SAYS.private && !said.includes("People with access to"))
      problems.push(`the status beside ${beside} was answered ${said}`);
  }
  problems.push(...(await saysShown(hal, "before the backup", true)));
  // Someone named only inside a row's JSON, never in a column of its own here: upid, who has only an
  // invitation to it, mentioned in a comment (the event's `mentions`). The export has to count them
  // among who its rows name, or they come back as the ghost (#197).
  await hal.json(
    "POST",
    `/api/v3/repos/hal/${CASES}/issues/${String(issue.number)}/comments`,
    { body: { body: "@upid, could you look at this once you're in?" } },
  );
  problems.push(...(await mentionFound(hal, "before the backup")));
  await hal.json("PUT", "/api/v3/orgs/uporg/memberships/upid", {
    body: { role: "member" },
  });
  await hal.json("PUT", `/api/v3/repos/hal/${CASES}/collaborators/upid`, {
    body: { permission: "push" },
  });
  const maker = await hal.json<{ token: string }>(
    "POST",
    "/api/v3/user/agents",
    {
      body: {
        name: "tr-maker",
        grant: {
          permissions: {
            administration: "write",
            contents: "write",
            metadata: "read",
          },
          repositories: [`hal/${CASES}`],
          make_repositories: true,
        },
      },
    },
  );
  const makerC = client(admin.base, maker.token);
  await makerC.json("POST", "/api/v3/user/repos", {
    body: { name: MADE, private: true },
  });
  await makerC.json("PUT", `/api/v3/repos/hal/${MADE}/contents/README.md`, {
    body: {
      message: "A first commit, by the agent that made it",
      content: Buffer.from("made by an agent\n").toString("base64"),
    },
  });
  const left = await hal.json<{ login: string; token: string }>(
    "POST",
    "/api/v3/user/agents",
    {
      body: {
        name: "tr-left",
        grant: {
          permissions: { contents: "write", issues: "write", metadata: "read" },
          repositories: [`hal/${CASES}`],
        },
      },
    },
  );
  await givenCases(admin, hal, left);
  const leftC = client(admin.base, left.token);
  await leftC.json("PUT", `/api/v3/repos/hal/${CASES}/contents/left.md`, {
    body: {
      message: LEFT_SAID,
      content: Buffer.from("by an agent retired since\n").toString("base64"),
    },
  });
  await leftC.json(
    "POST",
    `/api/v3/repos/hal/${CASES}/issues/${String(issue.number)}/comments`,
    { body: { body: LEFT_SAID } },
  );
  const retiring = await hal.req(
    "POST",
    `/api/v3/users/${encodeURIComponent(LEFT)}/retire`,
    { body: {}, ok: [202] },
  );
  await retiring.arrayBuffer();
  // Its retirement ends in its own time: a backup lists it as live until then.
  const t1 = Date.now();
  for (;;) {
    const listed = await admin.req(
      "GET",
      `/api/admin/accounts/${encodeURIComponent(LEFT)}`,
      { ok: [200, 404] },
    );
    await listed.arrayBuffer();
    if (listed.status === 404) break;
    if (Date.now() - t1 > 30_000)
      throw new Error(`${LEFT} isn't retired after 30 s`);
    await new Promise((d) => setTimeout(d, 250));
  }
  problems.push(...(await leftNamed(hal, "before the backup")));
  return problems;
}

/**
 * hal gives `agent`, one of its own, a role on restore-cases, and it can reach it. Its owner's
 * repositories are its own only where it's given a role (reach-ops.ts made): its token's grant limits
 * what it does there, and gives it nothing.
 */
async function givenCases(
  admin: ReturnType<typeof client>,
  hal: ReturnType<typeof client>,
  agent: { readonly login: string; readonly token: string },
): Promise<void> {
  const added = await hal.req(
    "PUT",
    `/api/v3/repos/hal/${CASES}/collaborators/${encodeURIComponent(agent.login)}`,
    { body: { permission: "push" }, ok: [201, 204] },
  );
  await added.arrayBuffer();
  // Its owner's Tenant lists the repository for it once it has heard of it, in a moment.
  const t0 = Date.now();
  for (;;) {
    const its = await callTool(admin.base, agent.token, "repos", {});
    if (its.includes(`hal/${CASES}`)) return;
    if (Date.now() - t0 > 15_000)
      throw new Error(
        `${agent.login} can't read its repository after 15 s: ${its}`,
      );
    await new Promise((d) => setTimeout(d, 250));
  }
}

/** An agent of hal's own, retired before the backup, and the words of its commit and its comment. */
const LEFT = "hal/tr-left";
const LEFT_SAID = "Said by an agent that has since been retired";

/** Whether tr-left's commit and comment on restore-cases are still under its name (githost#596). */
async function leftNamed(
  hal: ReturnType<typeof client>,
  when: string,
): Promise<string[]> {
  const at = `/api/v3/repos/hal/${CASES}`;
  const commits = await hal.json<
    { commit: { message: string }; author: { login: string } | null }[]
  >("GET", `${at}/commits?per_page=100`);
  const comments = await hal.json<
    { body: string; user: { login: string } | null }[]
  >("GET", `${at}/issues/comments?per_page=100`);
  const commit = commits.find((c) => c.commit.message === LEFT_SAID);
  const comment = comments.find((c) => c.body === LEFT_SAID);
  return [
    ["commit", commit?.author?.login],
    ["comment", comment?.user?.login],
  ].flatMap(([what, login]) =>
    login === LEFT
      ? []
      : [`${when}: ${LEFT}'s ${String(what)} is ${String(login)}'s`],
  );
}

/** What a backup has of who was invited to a repository and which agents made it. */
async function waitingOf(
  c: ReturnType<typeof client>,
  repo: string,
): Promise<string> {
  // As they stand now: these two reads aren't the snapshot's, so they take any export's name.
  const at = `/api/repos/${repo}/export/now`;
  const { invitations } = await c.json<{ invitations: unknown[] }>(
    "GET",
    `${at}/invitations`,
  );
  const { agents } = await c.json<{ agents: string[] }>("GET", `${at}/makers`);
  return JSON.stringify({ invitations, agents });
}

/** The invitations and makers the backup in `all` has, and the same on the instance restored from it. */
async function waitingBack(
  o: ReturnType<typeof client>,
  all: string,
  accounts: readonly AccountLine[],
): Promise<string[]> {
  const problems: string[] = [];
  const uporg = accounts.find((a) => a.login === "uporg")?.invitations ?? [];
  if (uporg.length !== 1 || uporg[0]?.login !== "upid")
    problems.push(
      `backup: uporg's invitations are ${JSON.stringify(uporg)}, not one to upid`,
    );
  for (const [name, who] of [
    [CASES, "upid"],
    [MADE, "hal/tr-maker"],
  ] as const) {
    const was = JSON.parse(
      readFileSync(join(all, "hal", name, "grants.json"), "utf8"),
    ) as { invitations: unknown[]; makers: string[] };
    const saved = JSON.stringify({
      invitations: was.invitations,
      agents: was.makers,
    });
    if (!saved.includes(`"${who}"`))
      problems.push(`backup: hal/${name} doesn't have ${who}: ${saved}`);
    const is = await waitingOf(o, `hal/${name}`);
    if (is !== saved)
      problems.push(
        `restore: hal/${name}'s invitations and makers differ:\n    was   ${saved}\n    is    ${is}`,
      );
  }
  return problems;
}

/** What bot-says's statuses on restore-cases name besides it: a repository of each kind, and none at all. */
const SAYS = {
  public: "hal/wiki-public",
  private: "hal/wiki-private",
  none: "a fix/branch",
} as const;

/**
 * Which of bot-says's statuses hal, who owns all three, is shown on restore-cases: one naming another
 * repository only while that one is public (said-names-ops.ts), so never the one naming the private one.
 */
async function saysShown(
  hal: ReturnType<typeof client>,
  when: string,
  published: boolean,
): Promise<string[]> {
  const statuses = await hal.json<{ text: string }[]>(
    "GET",
    `/api/v3/repos/hal/${CASES}/agent-statuses`,
  );
  const want = { public: published, private: false, none: true };
  return (["public", "private", "none"] as const).flatMap((kind) => {
    const shown = statuses.some((s) => s.text.endsWith(`beside ${SAYS[kind]}`));
    return shown === want[kind]
      ? []
      : [
          `${when}: the status naming ${SAYS[kind]} is ${shown ? "" : "not "}shown on hal/${CASES}`,
        ];
  });
}

/** Whether hal's search finds restore-cases' issue by its mention of upid, within 30 s (lists are told late). */
async function mentionFound(
  hal: ReturnType<typeof client>,
  when: string,
): Promise<string[]> {
  const asked = `/api/v3/search/issues?q=${encodeURIComponent(`repo:hal/${CASES} mentions:upid`)}`;
  const t0 = Date.now();
  for (;;) {
    const { items } = await hal.json<{ items: { title: string }[] }>(
      "GET",
      asked,
    );
    if (items.some((i) => i.title === "What an agent said")) return [];
    if (Date.now() - t0 > 30_000)
      return [
        `${when}: hal/${CASES}'s issue isn't found by its mention of upid, who only a comment's JSON names`,
      ];
    await new Promise((d) => setTimeout(d, 500));
  }
}

/** The release asset over 64 MiB, back whole on the other instance, as its owner reads it. */
async function bigAssetBack(o: ReturnType<typeof client>): Promise<string[]> {
  const res = await o.req("GET", `/api/v3/repos/hal/${CASES}/releases`, {
    ok: [200, 404],
  });
  if (res.status !== 200) {
    await res.arrayBuffer();
    return [`restore: ${CASES} isn't there to read its release from`];
  }
  const rels = (await res.json()) as {
    assets: { name: string; size: number }[];
  }[];
  const big = rels.flatMap((r) => r.assets).find((a) => a.name === "big.bin");
  return big?.size === BIG
    ? []
    : [`restore: ${CASES}'s big.bin came back as ${JSON.stringify(big)}`];
}

/** hal's repositories with a wiki each (program#395), and what's set on each once its page is in. */
const WIKIS: Readonly<Record<string, Record<string, unknown>>> = {
  "wiki-public": { private: false },
  "wiki-private": {},
  "wiki-off": { has_wiki: false },
  "wiki-archived": { archived: true },
};
const pageOf = (repo: string): string => `The page of ${repo}\n`;

/** hal's repository of that name, or the one `owner/name` names. */
const full = (repo: string): string =>
  repo.includes("/") ? repo : `hal/${repo}`;

/** A wiki's address for git, the way to read and write one as files: REST answers for no wiki, as GitHub's. */
const wikiGit = (base: string, repo: string): string =>
  `${base}/${full(repo)}.wiki.git`;

/** The header `token` signs git in with; none signed out. */
const gitAuth = (token: string | undefined): Record<string, string> =>
  token === undefined
    ? {}
    : {
        authorization:
          "Basic " + Buffer.from(`x-access-token:${token}`).toString("base64"),
      };

/** What git is answered when it first asks to read a wiki, or to write it. */
async function gitStatus(
  base: string,
  repo: string,
  service: "git-upload-pack" | "git-receive-pack",
  token?: string,
): Promise<number> {
  const r = await fetch(`${wikiGit(base, repo)}/info/refs?service=${service}`, {
    headers: gitAuth(token),
  });
  await r.arrayBuffer();
  return r.status;
}

/** What one of an agent's tools answers. */
async function callTool(
  base: string,
  token: string,
  name: string,
  args: Readonly<Record<string, unknown>>,
): Promise<string> {
  const r = await fetch(base + "/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const said = await r.text();
  if (!r.ok || said.includes('"isError":true'))
    throw new Error(`${name}: ${String(r.status)} ${said}`);
  return said;
}

/** Home saved as the first page of `repo`'s wiki (full), as an agent's tools save one. */
async function saveHome(
  base: string,
  token: string,
  repo: string,
  content: string,
): Promise<void> {
  const said = await callTool(base, token, "save_wiki_page", {
    repo: full(repo),
    page: "Home",
    content,
    base: null,
  });
  if (!said.includes('"saved":true'))
    throw new Error(`the first page of ${repo}'s wiki: ${said}`);
}

/** Every status the backup in `dir` holds, by owner, without the ids each instance gives its repositories. */
function statusesIn(dir: string): string {
  return statusOwners(dir)
    .map((owner) => {
      const file = join(statusesDir(dir), "tables", `${owner}.jsonl`);
      return `${owner}\n${readFileSync(file, "utf8").replaceAll(/"repoId":\d+,/g, "")}`;
    })
    .join("\n");
}

/** hal's repository deleted with its wiki before the backup, and brought back after it (deletedWiki). */
const DELETED = "wiki-deleted";

/** Each of WIKIS made by hal, its wiki holding a page that names it, and DELETED the same, then deleted. */
async function makeWikis(
  base: string,
  admin: ReturnType<typeof client>,
  hal: ReturnType<typeof client>,
  halToken: string,
): Promise<void> {
  for (const [name, then] of Object.entries({ ...WIKIS, [DELETED]: {} })) {
    await hal.json("POST", "/api/v3/user/repos", {
      body: { name, private: true },
    });
    await admin.json("POST", "/api/admin/repos", {
      body: { owner: "hal", name: `${name}.wiki`, wiki: true },
    });
    await saveHome(base, halToken, name, pageOf(name));
    if (Object.keys(then).length > 0)
      await hal.json("PATCH", `/api/v3/repos/hal/${name}`, { body: then });
  }
  const gone = await hal.req("DELETE", `/api/v3/repos/hal/${DELETED}`, {
    ok: [204],
  });
  await gone.arrayBuffer();
  await untilListed(admin, `hal/${DELETED}`, "deleted");
  await hal.json("POST", "/api/v3/user/repos", { body: { name: PLAIN } });
  const open = await readOnce(base, "wiki-public", undefined, 200);
  if (open.status !== 200)
    throw new Error(
      `the original's public wiki answers ${String(open.status)} signed out`,
    );
}

/** Until the list a backup reads says `name` is deleted, or there again, within 15 s: each settles in seconds. */
async function untilListed(
  admin: ReturnType<typeof client>,
  name: string,
  as: "deleted" | "there",
): Promise<void> {
  const t0 = Date.now();
  for (;;) {
    const repos = await admin.json<
      { full_name: string; deletedAt: number | null }[]
    >("GET", "/api/admin/repos?limit=500");
    const it = repos.find((r) => r.full_name === name);
    if (it !== undefined && (it.deletedAt === null) === (as === "there"))
      return;
    if (Date.now() - t0 > 15_000)
      throw new Error(
        `${name} isn't listed as ${as} after 15 s (${JSON.stringify(it)})`,
      );
    await new Promise((d) => setTimeout(d, 250));
  }
}

/** A deleted repository's id among those its owner can undelete, at `path`, and when it was deleted. */
async function deletedAt(
  owner: ReturnType<typeof client>,
  path: string,
  name: string,
): Promise<{ id: number; at: number } | undefined> {
  const kept = await owner.json<
    { id: number; name: string; deletedAt?: unknown; deleted_at?: unknown }[]
  >("GET", path);
  const it = kept.find((r) => r.name === name);
  if (it === undefined) return undefined;
  const at = it.deletedAt ?? it.deleted_at;
  return {
    id: it.id,
    at: typeof at === "string" ? Date.parse(at) : Number(at),
  };
}

/** uporg's public repository, deleted before the backup with everything around it, and undeleted where it's restored. */
const PUT_AWAY = "uporg/put-away";
/** hal's agent whose grant names PUT_AWAY alone. */
const AWAY_AGENT = "bot-away";
const AWAY_LIST = "/api/v3/orgs/uporg/deleted-repos";

/**
 * PUT_AWAY made with a collaborator, a team, an agent shut out (`shutOut`), a wiki, an issue and an agent
 * whose grant names it, then deleted. What its people's page would say comes back as one export's
 * grants.json, taken before the deletion.
 */
async function putAway(
  base: string,
  admin: ReturnType<typeof client>,
  hal: ReturnType<typeof client>,
  halToken: string,
  shutOut: string,
  work: string,
): Promise<string> {
  const [owner, name] = PUT_AWAY.split("/") as [string, string];
  await hal.json("POST", `/api/v3/orgs/${owner}/repos`, {
    body: { name, private: false },
  });
  const at = `/api/admin/repos/${encodeURIComponent(PUT_AWAY)}/grants/`;
  for (const [who, role] of [
    ["ada", "write"],
    [shutOut, null],
  ] as const)
    await (
      await admin.req("PUT", at + encodeURIComponent(who), { body: { role } })
    ).arrayBuffer();
  await (
    await admin.req(
      "PUT",
      `/api/admin/orgs/${owner}/teams/core/repos/${name}`,
      { body: { role: "maintain" } },
    )
  ).arrayBuffer();
  await admin.json("POST", "/api/admin/repos", {
    body: { owner, name: `${name}.wiki`, wiki: true },
  });
  await saveHome(base, halToken, PUT_AWAY, pageOf(PUT_AWAY));
  await hal.json("POST", `/api/v3/repos/${PUT_AWAY}/issues`, {
    body: { title: "Put away with its repository" },
  });
  await hal.json("POST", "/api/v3/user/agents", {
    body: {
      name: AWAY_AGENT,
      grant: {
        permissions: { contents: "read", metadata: "read" },
        repositories: [PUT_AWAY],
      },
    },
  });
  const was = join(work, "put-away");
  await exportRepo(admin, PUT_AWAY, was);
  await (
    await hal.req("DELETE", `/api/v3/repos/${PUT_AWAY}`, { ok: [204] })
  ).arrayBuffer();
  await untilListed(admin, PUT_AWAY, "deleted");
  return readFileSync(join(was, "grants.json"), "utf8");
}

/**
 * PUT_AWAY on the instance the backup in `dir` was restored onto: deleted there too, with the time it had
 * left and nobody reading it; undeleted by its organization's owner, it's private, with its people, its
 * wiki, its agent's grant and its issue where they were.
 */
async function putAwayBack(
  base: string,
  admin: ReturnType<typeof client>,
  halToken: string,
  dir: string,
  grants: string,
  wasPublic: readonly string[],
  work: string,
): Promise<string[]> {
  const problems: string[] = [];
  const bad = (what: string, got?: unknown): void => {
    problems.push(
      `${PUT_AWAY}: ${what}${got === undefined ? "" : `: ${JSON.stringify(got)}`}`,
    );
  };
  const hal = client(base, halToken);
  const name = PUT_AWAY.slice(PUT_AWAY.indexOf("/") + 1);
  const m = JSON.parse(
    readFileSync(join(dir, ...PUT_AWAY.split("/"), "manifest.json"), "utf8"),
  ) as { deleted?: { by: string | null; at: string; left_ms: number } | null };
  if (m.deleted?.by !== "hal") bad("the backup's manifest says", m.deleted);
  if (wasPublic.includes(PUT_AWAY)) bad("listed to be made public again");
  const reads = async (): Promise<number> => {
    const r = await hal.req("GET", `/api/v3/repos/${PUT_AWAY}`, {
      ok: [200, 404],
    });
    await r.arrayBuffer();
    return r.status;
  };
  if ((await reads()) !== 404) bad("its owner reads it before undeleting it");
  const it = await deletedAt(hal, AWAY_LIST, name);
  if (it === undefined) {
    bad("not among the repositories its organization can undelete");
    return problems;
  }
  // Deleted as long ago, by its count, as when it was backed up: so never before the first deletion.
  const first = Date.parse(m.deleted?.at ?? "");
  if (!(it.at >= first - 1000 && it.at <= Date.now()))
    bad("its deletion's time there", { was: m.deleted?.at, is: it.at });
  await hal.json("POST", `/api/v3/deleted-repos/${String(it.id)}/restore`);
  await untilListed(admin, PUT_AWAY, "there");
  const back = await hal.json<{ private: boolean }>(
    "GET",
    `/api/v3/repos/${PUT_AWAY}`,
  );
  if (!back.private) bad("undeleted, it's public");
  const is = join(work, "put-away-back");
  await exportRepo(admin, PUT_AWAY, is);
  const now = readFileSync(join(is, "grants.json"), "utf8");
  if (now !== grants) bad("who has access differs", { was: grants, is: now });
  const page = await readOnce(base, PUT_AWAY, halToken, 200);
  if (page.text !== pageOf(PUT_AWAY)) bad("its wiki's page", page);
  const agent = await hal.json<Tree>(
    "GET",
    `/api/v3/users/${encodeURIComponent(`hal/${AWAY_AGENT}`)}`,
  );
  if (agent.grant?.repositories?.join() !== PUT_AWAY)
    bad("its agent's grant", agent.grant);
  // Its organization's search hears of its issue once it's undeleted, in a moment.
  const asked = `/api/v3/search/issues?q=${encodeURIComponent(`repo:${PUT_AWAY} is:issue`)}`;
  for (const t0 = Date.now(); ;) {
    const { items } = await hal.json<{ items: { title: string }[] }>(
      "GET",
      asked,
    );
    if (items.length === 1) break;
    if (Date.now() - t0 > 30_000) {
      bad("search finds its issue", items);
      break;
    }
    await new Promise((d) => setTimeout(d, 500));
  }
  return problems;
}

/**
 * A repository deleted with its wiki is in the backup as deleted (`first`, taken since), its wiki beside
 * it; brought back, both are in the next as any other, the wiki's page with it.
 */
async function deletedWiki(
  admin: ReturnType<typeof client>,
  restorer: Client,
  hal: ReturnType<typeof client>,
  first: Awaited<ReturnType<typeof backupAll>>,
  work: string,
): Promise<string[]> {
  const problems: string[] = [];
  const both = [`hal/${DELETED}`, `hal/${DELETED}.wiki`];
  for (const name of both)
    if (!first.done.includes(name))
      problems.push(`deleted: ${name} isn't in the backup`);
  if (!first.deleted.includes(`hal/${DELETED}`))
    problems.push(
      `deleted: the backup has deleted ${JSON.stringify(first.deleted)}`,
    );
  const id = (await deletedAt(hal, "/api/v3/user/deleted-repos", DELETED))?.id;
  if (id === undefined)
    return [...problems, `deleted: ${DELETED} isn't there to bring back`];
  await hal.json("POST", `/api/v3/deleted-repos/${String(id)}/restore`);
  await untilListed(admin, `hal/${DELETED}`, "there");
  const dir = join(work, "backup-brought-back");
  const next = await backupAll(admin, dir);
  for (const f of next.failed)
    problems.push(`brought back: ${f.repo} failed: ${f.error}`);
  if (next.deleted.includes(`hal/${DELETED}`))
    problems.push("brought back: the next backup has it as deleted");
  for (const name of both) {
    if (!next.done.includes(name)) {
      problems.push(`brought back: ${name} isn't in the next backup`);
      continue;
    }
    for (const p of await verifyExport(join(dir, ...name.split("/"))))
      problems.push(`brought back: ${name}: ${p}`);
  }
  if (!next.done.includes(`hal/${DELETED}.wiki`)) return problems;
  await restoreRepo(
    restorer,
    join(dir, "hal", `${DELETED}.wiki`),
    "hal/wiki-brought-back",
  );
  const page = await hal.json<{ content: string }>(
    "GET",
    "/api/v3/repos/hal/wiki-brought-back/contents/Home.md",
  );
  const text = Buffer.from(page.content, "base64").toString("utf8");
  if (text !== pageOf(DELETED))
    problems.push(
      `brought back: the wiki's page in the backup is ${JSON.stringify(text)}`,
    );
  return problems;
}

/** hal's repository with no wiki, whose `.wiki` name an ordinary private repository has in the backup. */
const PLAIN = "named-first";

/**
 * The backup in `dir` given a private repository named `<PLAIN>.wiki` before wikis were: none can be made
 * now, so it's another's export under that name, its row tied to no repository.
 */
function addNamedBefore(dir: string): void {
  const at = join(dir, "hal", `${PLAIN}.wiki`);
  cpSync(join(dir, "hal", "wiki-private.wiki"), at, { recursive: true });
  const table = join(at, "tables", "repo.jsonl");
  const [head = "", row = ""] = readFileSync(table, "utf8").split("\n");
  const { columns } = JSON.parse(head) as { columns: string[] };
  const values = JSON.parse(row) as unknown[];
  values[columns.indexOf("wiki_of")] = null;
  const text = `${head}\n${JSON.stringify(values)}\n`;
  writeFileSync(table, text);
  const listed = join(at, "contents.json");
  const contents = JSON.parse(readFileSync(listed, "utf8")) as {
    tables: Record<string, { sha256: string }>;
  };
  const repo = contents.tables.repo;
  if (repo === undefined) throw new Error("the export has no repo table");
  repo.sha256 = createHash("sha256").update(text).digest("hex");
  writeFileSync(listed, JSON.stringify(contents));
  const index = join(dir, "backup.json");
  const b = JSON.parse(readFileSync(index, "utf8")) as { done: string[] };
  b.done.push(`hal/${PLAIN}.wiki`);
  writeFileSync(index, JSON.stringify(b));
}

/** A wiki's page as `token` reads it with git (signed out without one): the status, and its text. */
async function readPage(
  base: string,
  repo: string,
  token?: string,
): Promise<{ status: number; text: string | undefined }> {
  const status = await gitStatus(base, repo, "git-upload-pack", token);
  if (status !== 200) return { status, text: undefined };
  const dir = mkdtempSync(join(tmpdir(), "wiki-"));
  const git = (...args: string[]): string =>
    execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
  try {
    const { authorization } = gitAuth(token);
    git(
      ...(authorization === undefined
        ? []
        : ["-c", `http.extraHeader=Authorization: ${authorization}`]),
      "clone",
      "--quiet",
      "--bare",
      wikiGit(base, repo),
      "wiki",
    );
    return { status, text: git("-C", "wiki", "show", "HEAD:Home.md") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** readPage, asked again for up to 15 s until it answers `status`: what a wiki follows reaches it within seconds (wiki/sync). */
async function readOnce(
  base: string,
  repo: string,
  token: string | undefined,
  status: number,
): ReturnType<typeof readPage> {
  const t0 = Date.now();
  let got = await readPage(base, repo, token);
  while (got.status !== status && Date.now() - t0 < 15_000) {
    await new Promise((d) => setTimeout(d, 250));
    got = await readPage(base, repo, token);
  }
  return got;
}

/**
 * Each wiki back with its own repository and following it: hal reads each one's own page, or none where
 * it's turned off; nobody else reads any, until the repository it belongs to is made public, and then
 * that one alone; an archived one takes no page.
 */
async function wikisBack(
  base: string,
  hal: string,
  stranger: string,
  publish: () => Promise<string[]>,
): Promise<string[]> {
  const problems: string[] = [];
  const expectPage = async (
    when: string,
    repo: string,
    who: string | undefined,
    seen: boolean,
  ): Promise<void> => {
    const want = seen
      ? { status: 200, text: pageOf(repo) }
      : // Signed out, what can't be read asks for credentials, whether it's there or not.
        { status: who === undefined ? 401 : 404, text: undefined };
    const got = await readOnce(base, repo, who, want.status);
    if (got.status !== want.status || got.text !== want.text)
      problems.push(
        `${when}: ${repo}'s wiki reads ${JSON.stringify(got)}, not ${JSON.stringify(want)}`,
      );
  };
  const halC = client(base, hal);
  for (const repo of Object.keys(WIKIS)) {
    await expectPage("to its owner", repo, hal, repo !== "wiki-off");
    await expectPage("to someone else", repo, stranger, false);
    await expectPage("signed out", repo, undefined, false);
  }
  const push = await gitStatus(base, "wiki-archived", "git-receive-pack", hal);
  if (push !== 403)
    problems.push(
      `wiki-archived's wiki answers a push ${String(push)}, not 403`,
    );
  // Each follows the repository it's named for, and no other.
  await halC.json("PATCH", "/api/v3/repos/hal/wiki-off", {
    body: { has_wiki: true },
  });
  await expectPage("turned on again", "wiki-off", hal, true);
  problems.push(...(await publish()));
  await expectPage("made public", "wiki-public", undefined, true);
  // The one whose name a private repository had: no wiki, and nothing of it to read.
  await halC.json("PATCH", `/api/v3/repos/hal/${PLAIN}`, {
    body: { private: false },
  });
  await expectPage("not its wiki", PLAIN, hal, false);
  await expectPage("not its wiki", PLAIN, undefined, false);
  for (const repo of ["wiki-private", "wiki-off", "wiki-archived"])
    await expectPage("with another made public", repo, undefined, false);
  return problems;
}

/**
 * What an owner's lists and search across repositories hold of `repo`, which a repository tells its
 * owner's Tenant as it changes: each question's issues and pulls, by number. A restore brings rows
 * that never changed there, so it has to tell them itself (replication-ops.ts retell).
 */
async function ownersLists(
  c: ReturnType<typeof client>,
  repo: string,
  bot: string,
): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const q of [
    "is:issue",
    "is:pr",
    "is:closed",
    "label:bug",
    "crashes",
    `assignee:${bot}`,
    `mentions:${bot}`,
    `commenter:${bot}`,
    "commenter:hal",
  ]) {
    const { items } = await c.json<{
      items: {
        number: number;
        title: string;
        state: string;
        comments: number;
        labels: { name: string }[];
        user: { login: string } | null;
      }[];
    }>(
      "GET",
      `/api/v3/search/issues?q=${encodeURIComponent(`repo:${repo} ${q}`)}`,
    );
    out[q] = items
      .map((i) => ({
        number: i.number,
        title: i.title,
        state: i.state,
        comments: i.comments,
        labels: i.labels.map((l) => l.name).sort(),
        by: i.user?.login,
      }))
      .sort((a, b) => a.number - b.number);
  }
  return out;
}

/** `there`'s lists as `was` had them, within 30 s: a restore says it's done before the last are told. */
async function listsBack(
  there: ReturnType<typeof client>,
  repo: string,
  bot: string,
  was: Record<string, unknown>,
): Promise<string[]> {
  const t0 = Date.now();
  let is = await ownersLists(there, repo, bot);
  while (JSON.stringify(is) !== JSON.stringify(was)) {
    if (Date.now() - t0 > 30_000)
      return Object.keys(was)
        .filter((q) => JSON.stringify(was[q]) !== JSON.stringify(is[q]))
        .map(
          (q) =>
            `${repo} in its owner's search, ${q}:\n    was   ${JSON.stringify(was[q])}\n    is    ${JSON.stringify(is[q])}`,
        );
    await new Promise((d) => setTimeout(d, 500));
    is = await ownersLists(there, repo, bot);
  }
  process.stderr.write(
    `[restore] ${repo}: its owner's lists whole ${((Date.now() - t0) / 1000).toFixed(1)}s after the first look\n`,
  );
  return [];
}

export async function exportRestoreCheck({
  base,
  admin,
  manifest,
  work,
  engineKeys,
  serveEmpty,
  problems,
}: {
  base: string;
  admin: string;
  manifest: Manifest;
  work: string;
  /** This instance's engine SERVICE_KEYS: a restore here goes through the restore's own door. */
  engineKeys: string;
  /** A second, empty instance, claimed: its administrator's token is `admin` there, and their session. */
  serveEmpty: () => Promise<{
    base: string;
    admin: string;
    adminSession: string;
    /** Its engine's SERVICE_KEYS, which sign the restore's claim as RestoreEgress does. */
    engineKeys: string;
    /** Its ACCEPTANCE_TOKEN, for /acceptance/*. */
    acceptance: string;
    stop: () => Promise<void>;
  }>;
  /** What it finds goes here as it's found, so a step that throws doesn't lose what came before it. */
  problems: string[];
}): Promise<void> {
  const c = client(base, admin);
  // Restores into names of the test's own go through the restore's door, as the Container's do: an
  // administrator's own token is refused there. The whole-instance restore below is another instance's.
  const restorer = (await restoreSession({ base, admin, engineKeys })).client;
  const one = aimed(manifest, "upa");
  const want = asOriginal(
    await snapshot({
      base,
      admin,
      manifest: one,
      work: join(work, "snap-original"),
    }),
    "upa",
  );
  const dir = join(work, "export-upa");
  const t0 = Date.now();
  const contents = await exportRepo(c, "acceptance/upa", dir);
  const rows = Object.values(contents.tables).reduce((a, t) => a + t.rows, 0);
  process.stderr.write(
    `[export] upa: ${rows} rows in ${Object.keys(contents.tables).length} tables, ${contents.objects.length} objects, ${((Date.now() - t0) / 1000).toFixed(1)}s\n`,
  );
  // A table githost doesn't know (stray.ts) came whole, and the restores below leave it in the copy.
  if (contents.tables[STRAY]?.rows !== STRAY_ROWS)
    problems.push(
      `${STRAY}: ${String(contents.tables[STRAY]?.rows)} rows came, not ${String(STRAY_ROWS)}`,
    );
  // Git's own checksum holds for every pack githost sent, and a repeat export links them all.
  const packs = contents.objects.filter((o) => o.path.startsWith("packs/"));
  if (packs.length === 0 || contents.damaged !== undefined)
    problems.push(
      `${String(packs.length)} packs came, damaged: ${(contents.damaged ?? []).join(", ")}`,
    );
  // The repository's own upkeep (a repack, a cover, a check's swap) may replace its packs between
  // two exports, and a pack that's new can't be linked. So export again until two exports in a row
  // hold the same packs, and judge the links on that pair.
  const packKeys = (export_: { objects: { path: string }[] }): string =>
    export_.objects
      .map((o) => o.path)
      .filter((p) => p.startsWith("packs/"))
      .sort()
      .join("\n");
  let held = dir;
  let heldKeys = packKeys(contents);
  let repeat = join(work, "export-upa-again-0");
  let second = await exportRepo(c, "acceptance/upa", repeat, held);
  for (let i = 1; packKeys(second) !== heldKeys && i < 4; i++) {
    process.stderr.write(
      `[export] upa: its packs changed between exports; again\n`,
    );
    held = repeat;
    heldKeys = packKeys(second);
    repeat = join(work, `export-upa-again-${String(i)}`);
    second = await exportRepo(c, "acceptance/upa", repeat, held);
  }
  const repeated = second.objects.filter((o) => o.path.startsWith("packs/"));
  const links = repeated.filter(
    (o) => statSync(join(repeat, localPath(o.path))).nlink > 1,
  ).length;
  if (packKeys(second) !== heldKeys)
    problems.push("upa's packs kept changing across four exports");
  else if (links !== repeated.length)
    problems.push(
      `a repeat export linked ${String(links)} of ${String(repeated.length)} packs`,
    );
  for (const b of await verifyExport(repeat))
    problems.push(`the repeat export isn't whole: ${b}`);
  const bad = await verifyExport(dir);
  if (bad.length > 0) {
    problems.push(`the export isn't whole: ${bad.join("; ")}`);
    return;
  }

  // The same instance, a new name.
  // As restoreAll does: an administrator's restore makes the repository with no role for them, and
  // grants its export's collaborators and teams again through the admin route (scripts/backup.ts).
  await restoreRepo(restorer, dir, "upa-copy");
  for (const f of await regrant(c, dir, "acceptance/upa-copy"))
    problems.push(`regranting upa-copy: ${JSON.stringify(f)}`);
  const same = await snapshot({
    base,
    admin,
    manifest: aimed(manifest, "upa-copy"),
    work: join(work, "snap-copy"),
  });
  for (const d of differences(want, asOriginal(same, "upa-copy")))
    problems.push(`restored on the same instance: ${d}`);
  problems.push(
    ...restoredKeys(
      "restored on the same instance",
      want,
      asOriginal(same, "upa-copy"),
    ),
  );

  // The copy the whole-instance restore is judged on: an ordinary organization's, since the
  // acceptance interface's own repositories are its fixtures, which a restore leaves out.
  await restoreRepo(restorer, dir, "uporg/upa-whole");
  for (const f of await regrant(c, dir, "uporg/upa-whole"))
    problems.push(`regranting upa-whole: ${JSON.stringify(f)}`);

  // Sign-in as a backup carries it: a person with a linked identity (no secret), the instance's
  // name and join policy, and invites, one used up by that person's identity.
  // A person, made as the seed makes them (an administrator's PUT /api/admin/accounts/:name), with no token.
  await c.json("PUT", "/api/admin/accounts/upid", {
    body: { admin: false, token: false },
  });
  await c.json("PUT", "/api/admin/instance", {
    body: { name: "Upgrade test" },
  });
  await c.json("PUT", "/api/admin/signin", {
    body: { join: "domains", domains: ["example.com"], verifiedEmail: true },
  });
  // upid's invite, already used by upid, as a restore gives it (by logins: docs/selfhost/backup.md),
  // since nobody signs up here. later@example.com's stays open, so the export has one of each.
  await c.json("POST", "/api/admin/signin/invites", {
    body: {
      email: "upid@example.com",
      invitedBy: "root",
      createdAt: 1_700_000_000_000,
      usedBy: "upid",
      usedAt: 1_700_000_050_000,
    },
  });
  await c.json("POST", "/api/admin/signin/invites", {
    body: { email: "later@example.com" },
  });
  // Linked by a restore, as an identity is by one or by an administrator signed in, never on a token.
  await restorer.json("POST", "/api/admin/accounts/upid/identities", {
    body: {
      provider: "oidc",
      issuer: "https://id.example.com",
      subject: "u-1",
      email: "upid@example.com",
      createdAt: 1_700_000_000_000,
      lastUsedAt: 1_700_000_100_000,
    },
  });

  // V2's agent tree, which a restore must rebuild no wider (accounts format 2): hal's own agent
  // tr-lead, its agent tr-kid with a grant on upa-whole alone, and uporg's agent tr-org that hal made.
  // bot-b (hal's, from the baseline) got hal as creator from its alarm; wait for that, so the
  // backup says so.
  const hal = manifest.principals.hal;
  if (hal === undefined) throw new Error("the manifest has no principal hal");
  const halC = client(base, hal.token);
  // An owned agent's login is `owner/name`; its first token comes from making it.
  interface Made {
    login?: string | undefined;
    token: string;
  }
  const made = (r: Made, owner: string, name: string): string =>
    r.login ?? `${owner}/${name}`;
  const lead = await halC.json<Made>("POST", "/api/v3/user/agents", {
    body: { name: "tr-lead" },
  });
  const trLead = made(lead, "hal", "tr-lead");
  // An agent a person made holds only the roles it's given (docs/api/accounts.md), so tr-lead reads
  // upa only once it has a role there; the backup's grants carry it, and regrant gives it back.
  await c.json(
    "PUT",
    `/api/admin/repos/${encodeURIComponent("uporg/upa-whole")}/grants/${encodeURIComponent(trLead)}`,
    { body: { role: "read" } },
  );
  const leadC = client(base, lead.token);
  const trKid = made(
    await leadC.json<Made>("POST", "/api/v3/user/agents", {
      body: {
        name: "tr-kid",
        grant: {
          permissions: { contents: "read", metadata: "read" },
          repositories: ["uporg/upa-whole"],
        },
      },
    }),
    trLead,
    "tr-kid",
  );
  // hal chooses tr-lead's ceiling (#105): a person's choice, which the backup keeps with its chooser
  // and time, and a restore puts back as it was (the accounts compare below holds it whole).
  const leadGrant = `/api/v3/agents/${trLead}/grant`;
  const { version } = await halC.json<{ version: number }>("GET", leadGrant);
  await halC.json("PUT", leadGrant, {
    body: {
      version,
      grant: {
        permissions: { contents: "read", metadata: "read" },
        repositories: ["uporg/upa-whole"],
      },
    },
  });
  const trOrg = made(
    await halC.json<Made>("POST", "/api/v3/orgs/uporg/agents", {
      body: { name: "tr-org" },
    }),
    "uporg",
    "tr-org",
  );
  // hal chooses tr-org's too: an organization's agent, whose chooser is in its chain and not its
  // owner, so the restore asks its tree whether hal still has standing (proof.githost.ai, Dec 19:
  // the admin grant route asked with a seal GET /tree refuses, and every restore with one stopped).
  const orgGrant = `/api/v3/agents/${trOrg}/grant`;
  const orgVersion = (await halC.json<{ version: number }>("GET", orgGrant))
    .version;
  await halC.json("PUT", orgGrant, {
    body: {
      version: orgVersion,
      grant: {
        permissions: { contents: "read", metadata: "read" },
        repositories: ["uporg/upa-whole"],
      },
    },
  });
  for (
    const t0 = Date.now();
    (
      await c.json<{ creator?: string }>(
        "GET",
        `/api/admin/accounts/${encodeURIComponent("hal/bot-b")}`,
      )
    ).creator !== "hal";
  ) {
    if (Date.now() - t0 > 15_000) {
      problems.push(
        "bot-b: its alarm didn't record hal as its creator within 15 s",
      );
      break;
    }
    await new Promise((d) => setTimeout(d, 200));
  }

  // tr-lead holds all of hal's repositories, given by its own tree (itself, the first agent of it): the
  // backup carries the row on hal's line with its giver, and the restore gives both back (the accounts
  // compare below holds it whole).
  await c.json(
    "PUT",
    `/api/admin/accounts/hal/agents/${encodeURIComponent(trLead)}/all`,
    { body: { role: "read", giverRoot: trLead } },
  );

  await makeWikis(base, c, halC, hal.token);

  // A Project of uporg's, private, with issues of three repositories and a draft (project.ts). One is
  // hal/wiki-public's, which is published after the restore: that's refused once anyone has acted in a
  // repository, so bringing its item back must record nothing there (restore-sql.ts publishable).
  const crash = manifest.issues?.upa?.crash;
  const port = manifest.issues?.svc?.port;
  if (crash === undefined || port === undefined)
    throw new Error("the manifest lacks the issues a Project is made of");
  const shown = await halC.json<{ number: number }>(
    "POST",
    "/api/v3/repos/hal/wiki-public/issues",
    { body: { title: "On a board", body: "In a public repository." } },
  );
  const project = await makeProject(halC, [
    // The whole copy's, since the acceptance interface's own repositories don't come back.
    { owner: "uporg", repo: "upa-whole", number: crash },
    { owner: "uporg", repo: "svc", number: port },
    { owner: "hal", repo: "wiki-public", number: shown.number },
  ]);
  const projectWas = await projectFacts(halC, project);

  // What agents said: about nothing here, about an issue, and one whose words its agent took back.
  await callTool(base, lead.token, "status", { text: "Reading the runbook" });
  await callTool(base, lead.token, "status", {
    text: `Finding the crash in acceptance/upa#${String(crash)}`,
  });
  const taken = await callTool(base, lead.token, "status", {
    text: "Said by mistake",
  });
  // The status's own id, not the request's ("id":1) that the answer starts with.
  const takenId = /"structuredContent":\{"id":(\d+)/.exec(taken)?.[1];
  if (takenId === undefined) throw new Error(`status: no id in ${taken}`);
  await callTool(base, lead.token, "remove_status", { id: Number(takenId) });

  problems.push(...(await seedRestoreCases(c, halC)));
  const awayGrants = await putAway(base, c, halC, hal.token, trOrg, work);

  // The instance backup: every repository and Project, one bounded request at a time, each export whole.
  const all = join(work, "backup");
  const b = await backupAll(c, all);
  for (const f of b.failed)
    problems.push(`backup: ${f.repo ?? f.project} failed: ${f.error}`);
  if (b.projects?.includes(project) !== true)
    problems.push(`backup: Project ${project} not backed up`);
  for (const name of [
    "acceptance/upa",
    "uporg/svc",
    "acceptance/upa-copy",
    "uporg/upa-whole",
  ]) {
    if (!b.done.includes(name))
      problems.push(
        `backup: ${name} not backed up (done: ${b.done.join(", ")})`,
      );
    else
      for (const p of await verifyExport(join(all, ...name.split("/"))))
        problems.push(`backup of ${name}: ${p}`);
  }

  const saidHere = statusesIn(all);
  for (const want of ["Reading the runbook", "Finding the crash"])
    if (!saidHere.includes(want))
      problems.push(`backup: the status "${want}" isn't in it`);
  if (saidHere.includes("Said by mistake"))
    problems.push("backup: a removed status kept its words");

  if ((b.accounts ?? 0) === 0) problems.push("backup: no accounts exported");
  // After the instance's backup, whose own wikis are makeWikis'.
  problems.push(...(await wikiCopied(base, c, restorer, hal.token, work)));

  problems.push(...(await deletedWiki(c, restorer, halC, b, work)));

  addNamedBefore(all);

  const wantWhole = await snapshot({
    base,
    admin,
    manifest: aimed(manifest, "upa-whole", manifest.principals, "uporg"),
    work: join(work, "snap-whole"),
  });

  // What the original's owner's lists say of it, and the copy's here, restored with nothing else done
  // to it: as hal, who reads both.
  const [halHere, bot] = [
    manifest.principals.hal,
    manifest.principals["bot-a"],
  ];
  if (halHere === undefined || bot === undefined)
    throw new Error("the seed has no hal or bot-a");
  const listsWas = await ownersLists(
    client(base, halHere.token),
    "acceptance/upa",
    bot.name,
  );
  for (const [q, found] of Object.entries(listsWas))
    if (Array.isArray(found) && found.length === 0)
      problems.push(`the original's search finds nothing for ${q}`);
  for (const p of await listsBack(
    client(base, halHere.token),
    "uporg/upa-whole",
    bot.name,
    listsWas,
  ))
    problems.push(`restored on the same instance: ${p}`);

  // A second, empty instance: the whole backup restored onto it, accounts first. Nobody there has
  // a credential until an administrator gives one, so each principal gets a new token (rotation).
  const other = await serveEmpty();
  try {
    const o = client(other.base, other.admin);
    const signedIn = client(other.base, other.adminSession);
    // The acceptance interface's own accounts aren't restored: it makes them, as on any instance
    // that serves it, and its first agent brings its org into being for upa to restore under.
    const iface = client(other.base, other.acceptance);
    const fromInterface = new Map<string, string>();
    const byInterface = async (login: string): Promise<string> => {
      const had = fromInterface.get(login);
      if (had !== undefined) return had;
      const { token } = await iface.json<{ token: string }>(
        "POST",
        "/acceptance/agents",
        { body: { name: login.slice(login.lastIndexOf("/") + 1) } },
      );
      fromInterface.set(login, token);
      return token;
    };
    await byInterface("acceptance-agents/bot-a");
    // As its Container runs it, stopped once partway and started again, as a deploy would.
    const r = await restoreLocally({
      base: other.base,
      admin: other.admin,
      engineKeys: other.engineKeys,
      dir: all,
      scratch: join(work, "restore-scratch"),
      stopAfter: 2,
    });
    const leftOut = new Set(r.leftOut);
    for (const x of r.refused) problems.push(`restore: api refused ${x}`);
    // Every route a restore may call, called: a route this backup never reaches is one whose refusal
    // nothing here would see (seedRestoreCases has what reaches the rarer ones).
    for (const x of r.unreached)
      problems.push(`restore: no request reached ${x}`);
    if (!r.stopped) problems.push("restore: it was never stopped partway");
    if (r.run.ended === undefined)
      problems.push(`restore: it never ended (exit ${String(r.exit)})`);
    const named = `hal/${PLAIN}.wiki`;
    if (
      !r.failed.some((f) => f.what === named) ||
      r.repos[named]?.state === "done"
    )
      problems.push(`restore: ${named}, no wiki, wasn't reported`);
    for (const f of r.failed.filter((x) => x.what !== named))
      problems.push(`restore: ${JSON.stringify(f)}`);
    // Private until the administrator asks: it names what was public and came back whole.
    if (!r.wasPublic.includes("hal/wiki-public"))
      problems.push(`restore: was public ${JSON.stringify(r.wasPublic)}`);
    /** The one that was public, published by the administrator, who has no role there; a private one refused. */
    const publish = async (): Promise<string[]> => {
      const tried = async (name: string): Promise<number> => {
        const res = await o.req("POST", `/api/repos/${name}/restore/publish`, {
          ok: [200, 409],
        });
        await res.arrayBuffer();
        return res.status;
      };
      const pub = await tried("hal/wiki-public");
      const refused = await tried("hal/wiki-private");
      return [
        ...(pub === 200
          ? []
          : [`publish: hal/wiki-public answered ${String(pub)}`]),
        ...(refused === 409
          ? []
          : ["publish: one the backup had private was made public"]),
      ];
    };
    // Every repository back, but the acceptance interface's own, which are left out and counted.
    const own = b.done.filter((n) => n.toLowerCase().startsWith("acceptance/"));
    for (const name of b.done)
      if (
        !own.includes(name) &&
        name !== named &&
        r.repos[name]?.state !== "done"
      )
        problems.push(`restore: ${name} not restored`);
    for (const name of own)
      if (r.repos[name] !== undefined)
        problems.push(`restore: ${name}, the interface's own, was restored`);
    if (r.run.counts.repositories.leftOut !== own.length)
      problems.push(
        `restore: ${String(r.run.counts.repositories.leftOut)} repositories counted as left out, not ${String(own.length)}`,
      );
    const me = await o.json<{ login: string }>("GET", "/api/v3/user");

    // Every status, as backed up again from there.
    const again = join(work, "backup-other");
    await backupStatuses(o, again);
    const saidThere = statusesIn(again);
    if (saidThere !== saidHere)
      problems.push(
        `statuses differ:\n    was   ${saidHere}\n    is    ${saidThere}`,
      );

    // Every audit entry, as backed up again from there: each one the backup held, when, by whom, what
    // and why, beside the entries the restore wrote itself.
    await backupAudit(o, again);
    const audited = compareAudit(all, again);
    if (audited.entries === 0)
      problems.push("audit: the backup held no entries");
    problems.push(...audited.differs.map((d) => `audit: ${d}`));
    // And uporg's owners read them there, below the restore's own, each said to be from a backup.
    let restoredSeen = 0;
    for (
      let path: string | null = "/api/v3/orgs/uporg/audit-log?per_page=100";
      path !== null && restoredSeen === 0;
    ) {
      const r = await o.req("GET", path);
      const rows = (await r.json()) as {
        _document_id: string;
        origin: string | null;
      }[];
      restoredSeen += rows.filter(
        (e) => e.origin === "restored" && Number(e._document_id) < 0,
      ).length;
      const next = /<([^>]+)>;\s*rel="next"/.exec(
        r.headers.get("link") ?? "",
      )?.[1];
      path =
        next === undefined
          ? null
          : new URL(next).pathname + new URL(next).search;
    }
    if (restoredSeen === 0)
      problems.push("audit: uporg's log there shows nothing from the backup");

    // The accounts, as exported again from there: the same, but for ids and creation times.
    const lines = (f: string): AccountLine[] =>
      readFileSync(f, "utf8")
        .split("\n")
        .filter(Boolean)
        .slice(1)
        .map((l) => JSON.parse(l) as AccountLine);
    await exportAccounts(o, join(work, "accounts-other.jsonl"));
    problems.push(
      ...(await waitingBack(o, all, lines(join(all, "accounts.jsonl")))),
    );
    // When each was made comes back too (#197): only the id is the new instance's own, and the
    // backup's joins the ids it had before, so its noreply commits are still its.
    const strip = (a: AccountLine) =>
      JSON.stringify({ ...a, id: undefined, formerIds: undefined });
    const theirs = new Map<string, AccountLine>(
      lines(join(work, "accounts-other.jsonl")).map((a) => [a.login, a]),
    );
    const halLine = lines(join(all, "accounts.jsonl")).find(
      (a) => a.login === "hal",
    );
    if (
      JSON.stringify(halLine?.agentsAll) !==
      JSON.stringify([{ login: trLead, role: "read", giverRoot: trLead }])
    )
      problems.push(
        `the backup's hal line holds all-of as ${JSON.stringify(halLine?.agentsAll)}, not tr-lead's at read, given by its own tree`,
      );
    for (const a of lines(join(all, "accounts.jsonl")))
      // Left out (the interface's own), or there already (root, who claimed each instance): neither
      // is the backup's to set.
      if (leftOut.has(a.login) || a.login === me.login) continue;
      else if (!theirs.has(a.login))
        problems.push(`accounts: ${a.login} not restored`);
      else if (strip(a) !== strip(theirs.get(a.login)!))
        problems.push(
          `accounts: ${a.login} differs:\n    was   ${strip(a)}\n    is    ${strip(theirs.get(a.login)!)}`,
        );
      else if (
        JSON.stringify(theirs.get(a.login)!.formerIds ?? []) !==
        JSON.stringify(
          a.type === "Organization" ? [] : [...(a.formerIds ?? []), a.id],
        )
      )
        problems.push(
          `accounts: ${a.login} has former ids ${JSON.stringify(theirs.get(a.login)!.formerIds)}, not the backup's ${JSON.stringify(a.formerIds)} then ${String(a.id)}`,
        );

    // Both instances' backups, as an operator compares them after a restore: the wiki that never was
    // one isn't there, and the claimer is each instance's own.
    problems.push(
      ...(await comparedWhole(o, all, work, [
        `${named}: not there`,
        // Whoever claimed each instance: there already, made when it was, with that instance's sign-in.
        `${me.login}: createdAt differs`,
        `${me.login}: identities differs`,
      ])),
    );

    if (theirs.get("ada")?.siteAdmin !== true)
      problems.push("accounts: ada isn't a site administrator there, as here");

    // The tree came back no wider: each agent's creator, chain and grant as they were (the accounts
    // compare above holds creator, grant and a person's choice by name), and tr-kid reaches upa alone.
    // An organization's base role, which the accounts' compare above holds as it was: the backup has
    // uporg's (the seed's organizations are made with read), not a null that would restore as none.
    const uporgWas = lines(join(all, "accounts.jsonl")).find(
      (a) => a.login === "uporg",
    );
    if (uporgWas?.baseRole !== "read")
      problems.push(
        `accounts: the backup has uporg's base role as ${String(uporgWas?.baseRole)}, not read`,
      );

    const chosen = theirs.get(trLead)?.chosen;
    if (
      typeof chosen !== "object" ||
      chosen === null ||
      Reflect.get(chosen, "by") !== "hal"
    )
      problems.push(
        `restored on another instance: tr-lead's choice is ${JSON.stringify(chosen)}, not hal's`,
      );
    const orgChosen = theirs.get(trOrg)?.chosen;
    if (
      typeof orgChosen !== "object" ||
      orgChosen === null ||
      Reflect.get(orgChosen, "by") !== "hal"
    )
      problems.push(
        `restored on another instance: tr-org's choice is ${JSON.stringify(orgChosen)}, not hal's`,
      );
    const tree = (l: string) =>
      o.json<Tree>("GET", `/api/v3/users/${encodeURIComponent(l)}`);
    const kid = await tree(trKid);
    if (
      JSON.stringify(kid.chain?.map((x) => x.login)) !==
      JSON.stringify([trLead, "hal"])
    )
      problems.push(
        `restored on another instance: tr-kid's chain is ${JSON.stringify(kid.chain)}`,
      );
    const org = await tree(trOrg);
    if (
      JSON.stringify(org.chain?.map((x) => x.login)) !== JSON.stringify(["hal"])
    )
      problems.push(
        `restored on another instance: tr-org's chain is ${JSON.stringify(org.chain)} (a member-made org agent must stay capped by its member)`,
      );
    const botb = await tree("hal/bot-b");
    if (
      JSON.stringify(botb.chain?.map((x) => x.login)) !==
      JSON.stringify(["hal"])
    )
      problems.push(
        `restored on another instance: bot-b's chain is ${JSON.stringify(botb.chain)}`,
      );

    const head = (f: string): AccountLine["signin"] =>
      (JSON.parse(upTo(readFileSync(f, "utf8"), "\n")) as AccountLine).signin;
    const [was, is] = [
      head(join(all, "accounts.jsonl")),
      head(join(work, "accounts-other.jsonl")),
    ];
    if (was?.invites?.some((i) => i.usedBy === "upid") !== true)
      problems.push(
        `sign-in: the export's invites lack the used one (${JSON.stringify(was)})`,
      );
    // Joining stays by invitation, and the restore says what it was.
    if (r.joinWas !== "domains")
      problems.push(`sign-in: joining was ${String(r.joinWas)}, not by domain`);
    if (JSON.stringify({ ...was, join: "invite" }) !== JSON.stringify(is))
      problems.push(
        `sign-in settings differ:\n    was   ${JSON.stringify(was)}\n    is    ${JSON.stringify(is)}`,
      );
    if (
      (lines(join(work, "accounts-other.jsonl")).find((a) => a.login === "upid")
        ?.identities?.length ?? 0) === 0
    )
      problems.push("sign-in: upid's identity not restored");

    // New credentials there, as an operator gives them after a restore: a person signs in with the
    // administrator's one-time link; an agent is revoked and restored, which answers a new token.
    // Parents first: revoking an agent ends the agents it made.
    const principals: Record<string, SeedPrincipal> = {};
    const entries = Object.entries(manifest.principals).sort(
      ([, a], [, b]) => a.name.split("/").length - b.name.split("/").length,
    );
    for (const [key, p] of entries) {
      if (p.revoked === true) {
        // Revoked there too: no token works, as here.
        principals[key] = {
          ...p,
          token: "ghp_none",
          absent: leftOut.has(p.name),
        };
        continue;
      }
      let token: string;
      if (p.kind === "user") {
        const { url } = await signedIn.json<{ url: string }>(
          "POST",
          "/api/admin/signin/links",
          { body: { login: p.name } },
        );
        token = (await signInByLink(other.base, url, p.name, p.name)).token;
      } else if (leftOut.has(p.name)) {
        // The interface's own agent: the interface made it here, and gives its token.
        token = await byInterface(p.name);
      } else {
        const at = p.name.lastIndexOf("/");
        const path = `/api/v3/agents/${encodeURIComponent(p.name.slice(0, at))}/${encodeURIComponent(p.name.slice(at + 1))}`;
        await o.json("POST", `${path}/revoke`);
        token = (await o.json<{ token: string }>("POST", `${path}/restore`))
          .token;
      }
      // Reads that used a fine-grained token use the account's own token there.
      principals[key] = {
        ...p,
        token,
        oldToken: "ghp_none",
        ...(p.fineGrained !== undefined
          ? { fineGrained: { ...p.fineGrained, token } }
          : {}),
      };
    }
    const there = await snapshot({
      base: other.base,
      admin: other.admin,
      manifest: aimed(manifest, "upa-whole", principals, "uporg"),
      work: join(work, "snap-other"),
    });
    const thereUpa = asOriginal(there, "upa-whole");
    const wasUpa = asOriginal(wantWhole, "upa-whole");
    for (const d of differences(wasUpa, thereUpa))
      problems.push(`restored on another instance: ${d}`);
    // Saved keys aren't judged here: they open only under the owner they were saved under, and this
    // copy is uporg's of an export of acceptance's, so it never had them. The same-instance copy
    // (upa-copy) judges them.
    const projectBack = r.repos[`_projects/${project}`]?.state === "done";
    if (!projectBack) problems.push(`restore: Project ${project} not restored`);

    // An org repository's team grant came back by slug (regrant).
    // Read as hal, uporg's owner: an administrator who isn't a member sees no org's teams.
    const halThere = principals.hal;
    if (halThere === undefined) throw new Error("no restored principal hal");
    // A grant's repositories are named to who can open them: hal, and not the administrator.
    const kidGrant = (
      await client(other.base, halThere.token).json<Tree>(
        "GET",
        `/api/v3/users/${encodeURIComponent(trKid)}`,
      )
    ).grant;
    if (
      JSON.stringify(kidGrant?.repositories) !==
      JSON.stringify(["uporg/upa-whole"])
    )
      problems.push(
        `restored on another instance: tr-kid's grant is ${JSON.stringify(kidGrant)}`,
      );
    for (const p of await listsBack(
      client(other.base, halThere.token),
      "uporg/upa-whole",
      bot.name,
      listsWas,
    ))
      problems.push(`restored on another instance: ${p}`);
    // restore-cases' big asset, read as hal: the restore gave the administrator no role there.
    problems.push(...(await bigAssetBack(client(other.base, halThere.token))));
    // The Project, read by its owner, is as it was: fields, views, items, values and draft.
    if (projectBack) {
      const is = await projectFacts(
        client(other.base, halThere.token),
        project,
      );
      for (const [k, was] of Object.entries(projectWas))
        if (JSON.stringify(was) !== JSON.stringify(is[k]))
          problems.push(
            `Project ${project}: ${k} differs:\n    was   ${JSON.stringify(was)}\n    is    ${JSON.stringify(is[k])}`,
          );
    }
    // What an agent said, judged there by what it names: all private until publish.
    const halReads = client(other.base, halThere.token);
    problems.push(
      ...(await saysShown(halReads, "restored, all private", false)),
    );
    const adaThere = principals.ada;
    if (adaThere === undefined) throw new Error("no restored principal ada");
    for (const p of await wikisBack(
      other.base,
      halThere.token,
      adaThere.token,
      publish,
    ))
      problems.push(`restored on another instance: ${p}`);
    problems.push(...(await saysShown(halReads, "restored, published", true)));
    problems.push(...(await mentionFound(halReads, "restored")));
    problems.push(...(await leftNamed(halReads, "restored")));
    for (const p of await putAwayBack(
      other.base,
      o,
      halThere.token,
      all,
      awayGrants,
      r.wasPublic,
      work,
    ))
      problems.push(`restored on another instance: ${p}`);
    const svc = await client(other.base, halThere.token).json<
      { full_name: string }[]
    >("GET", "/api/v3/orgs/uporg/teams/core/repos");
    if (!svc.some((x) => x.full_name.toLowerCase() === "uporg/svc"))
      problems.push(
        `restored on another instance: team core has no grant on uporg/svc (${JSON.stringify(svc)})`,
      );
    // Last, as it makes an account the backup doesn't have: an id given there since is above every
    // person's and organization's the backup holds (#197), so it's no noreply address's from before.
    const highest = Math.max(
      ...lines(join(all, "accounts.jsonl")).flatMap((a) =>
        a.type === "Bot" ? [] : [a.id ?? 0, ...(a.formerIds ?? [])],
      ),
    );
    const newcomer = await o.json<{ id: number }>(
      "PUT",
      "/api/admin/accounts/after-restore",
      { body: { token: false } },
    );
    if (newcomer.id <= highest)
      problems.push(
        `accounts: one made after the restore is ${String(newcomer.id)}, not above the backup's ${String(highest)}`,
      );
  } finally {
    await other.stop();
  }
}
