// The upgrade test's reader (run.ts): read back everything seed.ts made, as a plain object, so what one
// version answers and what the next does can be compared.
//
//   snapshot({ base, admin, manifest, work }) → object
//   compare(before, after) → [difference] (human-readable strings; [] when nothing seeded was lost)
//
// CLI (debugging):
//   node tests/upgrade/snapshot.ts <base> <admin> <manifest.json> <work>   → the snapshot on stdout
//   node tests/upgrade/snapshot.ts --compare <before.json> <after.json>    → differences, exit 1 if any
//
// What differs legitimately between two serves is normalized here: the origin inside URLs is
// replaced with <BASE> (and host:port with <HOST>), arrays of objects are sorted (and compared) by
// identity (id, number, name, …), and the few volatile fields are listed in RULES below.
// Node built-ins plus the git CLI.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Manifest } from "./seed.ts";
import { pairOf } from "../../packages/github-shapes/src/ids.ts";
import { fetchSaying } from "./client.ts";

/** A JSON object whose fields aren't named: the snapshot's structure is the API's, read as unknown. */
type Rec = Record<string, unknown>;

/** A snapshot: `repos` keyed by the manifest's repository keys; the rest is whatever the API said. */
export interface Snapshot {
  repos: Record<string, Rec>;
  [k: string]: unknown;
}

/** One difference-rule: see RULES. */
interface Rule {
  re: RegExp;
  kind: "ignore" | "gte" | "filled";
  why: string;
}

/** The organization as its owner reads it. GitHub's lists carry no role, so each role is its own read. */
interface OrgSnap {
  org: unknown;
  owners: unknown;
  members: unknown;
  teams: unknown;
  teamMaintainers: Rec;
  teamMembers: Rec;
  teamRepos: Rec;
  memberOrgs: Rec;
}

/** The error execFileSync throws: the child's output beside the message. */
interface ExecError extends Error {
  stderr?: string | undefined;
  stdout?: string | undefined;
}
/** What a failed git said: its stderr, or the error's message where it wrote none. */
const said = (e: ExecError): string => {
  const err = e.stderr ?? "";
  return err !== "" ? err : e.message;
};

const list = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);

const sha256 = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");

export async function snapshot({
  base,
  admin,
  manifest: m,
  work,
}: {
  base: string;
  admin: string;
  manifest: Manifest;
  work: string;
}): Promise<Snapshot> {
  const P = m.principals;
  /** The seeded principal `name`: one the manifest must hold. */
  const principal = (name: string) => {
    const p = P[name];
    if (p === undefined) throw new Error(`manifest: no principal ${name}`);
    return p;
  };
  async function get(
    path: string,
    token = admin,
    {
      raw = false,
      accept,
    }: { raw?: boolean | undefined; accept?: string | undefined } = {},
  ): Promise<{
    status: number;
    json?: unknown;
    sha256?: string | null;
    bytes?: number;
  }> {
    const ask = (): Promise<Response> =>
      fetchSaying(path.startsWith("http") ? path : base + path, {
        headers: {
          authorization: `Bearer ${token}`,
          ...(accept !== undefined ? { accept } : {}),
        },
      });
    let r = await ask();
    // Past a limit a fast machine reaches: wait as told and ask again, as backup.ts does.
    for (let attempt = 0; r.status === 429 && attempt < 5; attempt++) {
      await r.arrayBuffer();
      await sleep(1000 * Number(r.headers.get("retry-after") ?? 2 ** attempt));
      r = await ask();
    }
    if (raw) {
      const b = Buffer.from(await r.arrayBuffer());
      return {
        status: r.status,
        sha256: r.status === 200 ? sha256(b) : null,
        bytes: b.length,
      };
    }
    const t = await r.text();
    let json: unknown = null;
    try {
      json = t !== "" ? JSON.parse(t) : null;
    } catch {
      json = t;
    }
    return { status: r.status, json };
  }
  /** Each read that was refused: one is a fault, and the snapshot fails at its end naming them all. */
  const refusals: string[] = [];
  /**
   * The body of a GET, which must succeed: a refusal kept as the answer compares as equal when the
   * copy's is refused too, and then says nothing of what either holds.
   */
  async function must(path: string, token: string): Promise<unknown> {
    const r = await get(path, token);
    if (r.status === 200) return r.json;
    refusals.push(
      `GET ${path} -> ${String(r.status)} ${JSON.stringify(r.json)}`,
    );
    return null;
  }
  /** What a file's read answers: its bytes' hash, which must be there. */
  async function bytes(url: string, token: string): Promise<unknown> {
    const r = await get(url, token, { raw: true });
    if (r.status !== 200) refusals.push(`GET ${url} -> ${String(r.status)}`);
    return { sha256: r.sha256, bytes: r.bytes };
  }
  const status = async (path: string, token?: string) =>
    (await get(path, token)).status;

  const s: {
    principals: Record<string, Rec>;
    refused: Rec;
    tokens: Rec;
    org: unknown;
    repos: Record<string, Rec>;
  } = { principals: {}, refused: {}, tokens: {}, org: {}, repos: {} };

  // ---- Principals: each token-bearing one, as itself; and as everyone sees it ----
  for (const [name, p] of Object.entries(P)) {
    const e: Rec = (s.principals[name] = {});
    if (p.revoked !== true) e.user = await must("/api/v3/user", p.token);
    if (p.absent !== true)
      e.public = await must(
        `/api/v3/users/${encodeURIComponent(p.name)}`,
        admin,
      );
    if (p.fineGrained !== undefined)
      e.fineGrainedUser = await must("/api/v3/user", p.fineGrained.token);
  }
  // Refusals: the revoked principal's token, and the rotated one's old token (401 both, and stays so).
  s.refused.revoked = await status("/api/v3/user", principal("gone").token);
  s.refused.rotatedOld = await status(
    "/api/v3/user",
    principal("rot").oldToken,
  );
  s.refused.revokedGit = gitStatus(
    base,
    "acceptance/upa",
    principal("gone"),
    work,
  );
  // Tokens: bot-b's, listed by its owner.
  s.tokens["hal/bot-b"] = await must(
    "/api/v3/users/hal%2Fbot-b/tokens",
    principal("hal").token,
  );

  // ---- The organization ----
  if (m.org !== null) {
    const o = m.org.login,
      hal = principal("hal").token;
    const org: OrgSnap = {
      org: await must(`/api/v3/orgs/${o}`, hal),
      owners: await must(`/api/v3/orgs/${o}/members?role=admin`, hal),
      members: await must(`/api/v3/orgs/${o}/members?role=member`, hal),
      teams: await must(`/api/v3/orgs/${o}/teams`, hal),
      teamMaintainers: {},
      teamMembers: {},
      teamRepos: {},
      memberOrgs: {},
    };
    s.org = org;
    for (const t of Object.keys(m.org.teams)) {
      const T = `/api/v3/orgs/${o}/teams/${t}`;
      org.teamMaintainers[t] = await must(`${T}/members?role=maintainer`, hal);
      org.teamMembers[t] = await must(`${T}/members?role=member`, hal);
      org.teamRepos[t] = await must(`${T}/repos`, hal);
    }
    for (const who of m.org.members)
      org.memberOrgs[who] = await must(
        "/api/v3/user/orgs",
        principal(who).token,
      );
  }

  // ---- Repositories ----
  // Git as bot-b, with its stored fine-grained token where the seed could make one, else with its own
  // (the system makes no fine-grained token through its API yet). The API as someone who can read all
  // of the repository: ada, whom the seed made upa's admin, and hal for his organization's svc. Never
  // the administrator's token, which has no role in either.
  const botb = principal("hal/bot-b");
  const puller = {
    name: "hal/bot-b",
    token: botb.fineGrained?.token ?? botb.token,
  };
  for (const [key, repo] of Object.entries(m.repos)) {
    const V = repo.v3;
    const reader = principal(key === "svc" ? "hal" : "ada");
    const read = (path: string): Promise<unknown> =>
      must(V + path, reader.token);
    /**
     * Each of `rows` read further, by where it stands in its list: a restored row keeps its place,
     * and has the copy's own id.
     */
    const each = async (
      rows: unknown,
      further: (row: { id: number }) => Promise<unknown>,
    ): Promise<Rec> => {
      const out: Rec = {};
      for (const [i, row] of list<{ id: number }>(rows)
        .sort((x, y) => x.id - y.id)
        .entries())
        out[String(i)] = await further(row);
      return out;
    };
    const r: Rec = (s.repos[key] = {});
    r.git = gitState(
      base,
      repo.git,
      key === "svc" ? reader : puller,
      join(work, `snap-${key}`),
    );
    r.v3 = await read("");
    r.refs = await read("/git/refs?per_page=100");
    r.commits = await read("/commits?sha=main&per_page=100");
    r.branches = await read("/branches?per_page=100");
    // Direct grants (`all` adds every source), which only those who can push may list.
    r.collaborators = await read(
      "/collaborators?affiliation=direct&per_page=100",
    );
    if (!repo.full.startsWith("acceptance/")) r.teams = await read("/teams"); // acceptance repositories have no teams (404)
    r.tags = await read("/tags?per_page=100");
    const tagRefs = await read("/git/matching-refs/tags");
    const tagObjects: Rec = {};
    r.tagObjects = tagObjects;
    for (const t of list<{
      ref: string;
      object?: { type: string; sha: string };
    }>(tagRefs))
      if (t.object?.type === "tag")
        tagObjects[t.ref] = await read(`/git/tags/${t.object.sha}`);
    const protection: Rec = {};
    r.protection = protection;
    for (const b of m.protection?.[key] ?? []) {
      protection[b] = await read(`/branches/${b}/protection`);
      protection[`${b} rules`] = await read(`/rules/branches/${b}`);
    }
    // Labels, milestones, issues (pulls included), comments, reactions, timelines.
    r.labels = await read("/labels?per_page=100");
    r.milestones = await read("/milestones?state=all&per_page=100");
    // A pull's mergeability and size are computed when it is read alone and stored; lists show what was
    // last computed. So read each pull first, then the lists, which then show stored values.
    const pull: Record<string, Rec> = {};
    r.pull = pull;
    for (const { number } of list<{ number: number }>(
      await read("/pulls?state=all&per_page=100"),
    )) {
      const P = `/pulls/${String(number)}`;
      const x: Rec = (pull[number] = {});
      x.one = await read(P);
      x.reviews = await read(`${P}/reviews?per_page=100`);
      x.comments = await read(`${P}/comments?per_page=100`);
      x.threads = await read(`${P}/threads?per_page=100`);
      x.requestedReviewers = await read(`${P}/requested_reviewers`);
      x.merged = await status(`${V}${P}/merge`, reader.token); // 204 merged, 404 not
      x.commits = await read(`${P}/commits?per_page=100`);
      x.files = await read(`${P}/files?per_page=100`);
      x.reviewComments = await each(x.reviews, (rv) =>
        read(`${P}/reviews/${String(rv.id)}/comments`),
      );
    }
    r.pulls = await read("/pulls?state=all&per_page=100");
    r.issues = await read("/issues?state=all&per_page=100");
    const issue: Record<string, Rec> = {};
    r.issue = issue;
    for (const { number } of list<{ number: number }>(r.issues)) {
      const I = `/issues/${String(number)}`;
      const x: Rec = (issue[number] = {});
      x.one = await read(I);
      x.comments = await read(`${I}/comments?per_page=100`);
      x.reactions = await read(`${I}/reactions?per_page=100`);
      x.events = await read(`${I}/events?per_page=100`);
      x.timeline = await read(`${I}/timeline?per_page=100`);
      x.commentReactions = await each(x.comments, (c) =>
        read(`/issues/comments/${String(c.id)}/reactions`),
      );
    }
    // Releases and their assets' bytes (the published asset through its download URL).
    r.releases = await read("/releases?per_page=100");
    r.release = await each(r.releases, async (rel) => {
      const assets = await read(`/releases/${String(rel.id)}/assets`);
      const held: Rec = {};
      for (const a of list<{ name: string; browser_download_url: string }>(
        assets,
      ))
        held[a.name] = await bytes(a.browser_download_url, reader.token);
      return {
        one: await read(`/releases/${String(rel.id)}`),
        assets,
        bytes: held,
      };
    });
    // CI on the seeded sha(s): check runs (and annotations), statuses, suites, workflow runs, jobs, logs.
    const ci = m.ci?.[key];
    if (ci !== undefined) {
      const rci: Rec = {};
      r.ci = rci;
      for (const sha of new Set(
        [ci.sha, ci.runSha].filter((x) => x !== undefined),
      )) {
        const C = `/commits/${sha}`;
        const checkRuns = (await read(`${C}/check-runs?per_page=100`)) as {
          check_runs: unknown[];
        } | null;
        rci[sha] = {
          checkRuns,
          statuses: await read(`${C}/statuses?per_page=100`),
          status: await read(`${C}/status`),
          suites: await read(`${C}/check-suites`),
          annotations: await each(checkRuns?.check_runs, (cr) =>
            read(`/check-runs/${String(cr.id)}/annotations`),
          ),
          runs: await read(`/actions/runs?head_sha=${sha}&per_page=100`),
        };
      }
      rci.run = await each(
        ci.workflowRuns.map((id) => ({ id })),
        async ({ id }) => {
          const jobs = (await read(`/actions/runs/${String(id)}/jobs`)) as {
            jobs: unknown[];
          } | null;
          return {
            one: await read(`/actions/runs/${String(id)}`),
            jobs,
            logs: await each(jobs?.jobs, (j) =>
              bytes(`${V}/actions/jobs/${String(j.id)}/logs`, reader.token),
            ),
          };
        },
      );
      rci.workflows = await read("/actions/workflows");
    }
    // Saved keys, as upa's admin ada reads them: never a value or a box. Agents by count, since a
    // view names them by id, which another instance doesn't share.
    const keyNames = m.keys?.[key];
    if (keyNames !== undefined) {
      const keys: Rec = {};
      r.keys = keys;
      for (const name of keyNames) {
        const k = (await must(
          `/api/repos/${repo.full}/keys/${encodeURIComponent(name)}`,
          principal("ada").token,
        )) as {
          name?: unknown;
          about?: unknown;
          where?: unknown;
          users?: unknown[];
          workflows?: unknown;
          restored?: unknown;
        } | null;
        keys[name] = {
          name: k?.name,
          about: k?.about,
          where: k?.where,
          agents: Array.isArray(k?.users) ? k.users.length : null,
          workflows: k?.workflows !== null && k?.workflows !== undefined,
          restored: k?.restored,
        };
      }
    }
    // Codespaces secrets, as ada reads them: names, dates and where one may go, never a value.
    const secretNames = m.secrets?.[key];
    if (secretNames !== undefined) {
      const secrets: Rec = {};
      r.secrets = secrets;
      for (const name of secretNames)
        secrets[name] = await must(
          `${V}/codespaces/secrets/${name}`,
          principal("ada").token,
        );
    }
    // Its webhooks, which a restore brings back switched off and so as rows of their own (DIFFERS).
    if (m.hooks?.[key] !== undefined) r.hooks = await read("/hooks");
  }
  if (refusals.length > 0)
    throw new Error(
      `snapshot: ${String(refusals.length)} reads refused:\n  ${refusals.join("\n  ")}`,
    );
  return canonical(normalize(s, base)) as Snapshot;
}

/** `git ls-remote`, a fresh mirror clone's refs, and `git fsck`, with `who`'s token over HTTP Basic. */
function gitState(
  base: string,
  path: string,
  who: { name: string; token: string },
  dir: string,
): Rec {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const url =
    base.replace(
      "://",
      `://${encodeURIComponent(who.name)}:${encodeURIComponent(who.token)}@`,
    ) + `/${path}.git`;
  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    HOME: dir,
  };
  const git = (args: string[], cwd = dir) =>
    execFileSync("git", args, {
      cwd,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const out: Rec = {};
  try {
    out.lsRemote = Object.fromEntries(
      git(["ls-remote", url])
        .split("\n")
        .filter(Boolean)
        .map((l) => l.split("\t").reverse()),
    );
  } catch (err) {
    const e = err as ExecError;
    out.lsRemote = {
      __error: String(said(e)).trim().split("\n")[0],
    };
  }
  const M = join(dir, "mirror.git");
  try {
    git(["clone", "-q", "--mirror", url, M]);
    const refs: Record<string, string | { oid: string; peeled: string }> =
      Object.fromEntries(
        git(
          ["for-each-ref", "--format=%(refname) %(objectname) %(*objectname)"],
          M,
        )
          .split("\n")
          .filter(Boolean)
          .map((l): [string, string | { oid: string; peeled: string }] => {
            // %(*objectname) is empty but for an annotated tag.
            const [ref = "", oid = "", peeled = ""] = l.split(" ");
            return [ref, peeled !== "" ? { oid, peeled } : oid];
          }),
      );
    out.refs = refs;
    out.revParse = Object.fromEntries(
      Object.keys(refs).map((ref) => [
        ref,
        git(["rev-parse", `${ref}^{commit}`], M),
      ]),
    );
    try {
      git(["fsck", "--strict", "--no-dangling"], M);
      out.fsck = "ok";
    } catch (err) {
      const e = err as ExecError;
      out.fsck = String(e.stdout ?? "") + String(said(e));
    }
    out.objects = Number(
      git(["rev-list", "--all", "--objects"], M).split("\n").filter(Boolean)
        .length,
    );
  } catch (err) {
    const e = err as ExecError;
    out.clone = {
      __error: String(said(e)).trim().split("\n")[0],
    };
  }
  rmSync(dir, { recursive: true, force: true });
  return out;
}

/** git's answer to `who` (exit status and first line), for a principal whose token must be refused. */
function gitStatus(
  base: string,
  path: string,
  who: { name: string; token: string },
  work: string,
): string {
  const url =
    base.replace(
      "://",
      `://${encodeURIComponent(who.name)}:${encodeURIComponent(who.token)}@`,
    ) + `/${path}.git`;
  try {
    execFileSync("git", ["ls-remote", url], {
      cwd: work,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    return "accepted";
  } catch (err) {
    const e = err as ExecError;
    const m = /returned error: (\d+)|(Authentication failed)/.exec(
      String(e.stderr),
    );
    return m !== null ? `refused ${m[1] ?? "auth"}` : "refused";
  }
}

/** Replace this serve's origin (and host:port) in every string, so two serves on different ports compare. */
function normalize(obj: unknown, base: string): unknown {
  const u = new URL(base);
  const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const reBase = new RegExp(esc(base.replace(/\/$/, "")), "g"),
    reHost = new RegExp(esc(u.host), "g");
  return JSON.parse(JSON.stringify(obj), (_, v: unknown) =>
    typeof v === "string"
      ? v.replace(reBase, "<BASE>").replace(reHost, "<HOST>")
      : v,
  );
}

// Identity keys for arrays of objects, in order of preference: an array whose elements all carry one
// is sorted by it here and matched by it in compare().
const ID_KEYS = [
  "id",
  "number",
  "ref",
  "name",
  "login",
  "slug",
  "tag_name",
  "context",
  "path",
  "seq",
  "oid",
  "sha",
];
// unique within the array, so it is an identity, not a grouping (a ref log's `ref` repeats).
const isRec = (x: unknown): x is Rec =>
  typeof x === "object" && x !== null && !Array.isArray(x);
const idKey = (arr: readonly unknown[]): string | undefined => {
  if (arr.length === 0 || !arr.every(isRec)) return undefined;
  return ID_KEYS.find(
    (k) =>
      arr.every(
        (x) => x[k] !== undefined && x[k] !== null && typeof x[k] !== "object",
      ) && new Set(arr.map((x) => String(x[k]))).size === arr.length,
  );
};
const cmp = (a: unknown, b: unknown): number =>
  typeof a === "number" && typeof b === "number"
    ? a - b
    : String(a) < String(b)
      ? -1
      : String(a) > String(b)
        ? 1
        : 0;
function canonical(v: unknown): unknown {
  if (Array.isArray(v)) {
    const a = v.map(canonical) as Rec[],
      k = idKey(a);
    return k !== undefined ? a.sort((x, y) => cmp(x[k], y[k])) : a;
  }
  if (typeof v === "object" && v !== null)
    return Object.fromEntries(
      Object.entries(v)
        .filter(([, x]) => x !== undefined)
        .map(([k, x]) => [k, canonical(x)]),
    );
  return v;
}

// The volatile fields: what legitimately differs between two reads of the same stored state. Each is
// matched against the difference's path (`repos.upa.releases.3.assets.1.download_count`); keep this
// minimal, every entry is something a restore could lose without the test noticing.
//   ignore: not compared;  gte: `after` may be greater (counters only grow);
//   filled: a null may become a value, and a value may not change.
export const RULES: Rule[] = [
  // The snapshot itself downloads each asset once, which counts.
  {
    re: /\.download_count$/,
    kind: "gte",
    why: "the previous snapshot's own download counts",
  },
  // A webhook to a dead URL keeps retrying on its schedule (1 min, 5 min, …): its last answer moves.
  {
    re: /^repos\.[^.]+\.hooks\.[^.]+\.last_response$/,
    kind: "ignore",
    why: "dead-URL delivery retries move it",
  },
  // The acceptance interface's own agents are never in a backup (backup.ts interfaces): another
  // instance has none of them to list.
  {
    re: /^repos\.[^.]+\.collaborators\[login=acceptance-agents\/[^\]]+\]$/,
    kind: "ignore",
    why: "the interface's agents aren't backed up",
  },
  // Until deploy 58, a merged pull request in a list of issues said null for when it merged
  // (githost#881). It goes once githost.ai runs 58: nothing is upgraded from before it then.
  {
    re: /\.pull_request\.merged_at$/,
    kind: "filled",
    why: "a list of issues now says when a pull request merged",
  },
];

/** A node id's payload (github-shapes' ids.ts) whose object is in repository `repoId`: what follows the id. */
function nodeIn(s: string, repoId: number): string | undefined {
  const [, prefix, payload] = /^([A-Z]+)_([A-Za-z0-9_-]+)$/.exec(s) ?? [];
  if (prefix === undefined || payload === undefined) return undefined;
  const said = Buffer.from(payload, "base64url").toString("utf8");
  const its = `${String(repoId)}:`;
  return said.startsWith(its)
    ? `<${prefix} ${said.slice(its.length)}>`
    : undefined;
}

/**
 * A repository's snapshot as any copy of it would answer it, so that a list is matched by what its
 * rows are. A restored repository has an id of its own, which its issues' and rulesets' ids (pairId)
 * and its node ids hold: each is written by what it names within the repository. An account's or a
 * team's id is its instance's, so only its login or slug is kept.
 */
export function withoutItsId(repo: Rec): Rec {
  const repoId = (repo.v3 as { id?: unknown } | null)?.id;
  if (typeof repoId !== "number")
    throw new Error("snapshot: a repository without its id");
  const paired = (n: number): string | undefined => {
    const pair = pairOf(n);
    return pair?.scope === repoId
      ? `<number ${String(pair.number)}>`
      : undefined;
  };
  const walk = (v: unknown, key: string): unknown => {
    if (Array.isArray(v)) return v.map((x) => walk(x, key));
    if (isRec(v)) {
      // An account, a team or a repository: known by its login, slug or name, never its id here.
      const named =
        typeof v.login === "string" ||
        typeof v.slug === "string" ||
        typeof v.full_name === "string";
      return Object.fromEntries(
        Object.entries(v)
          .filter(([k]) => !(named && (k === "id" || k === "node_id")))
          .map(([k, x]) => [k, walk(x, k)]),
      );
    }
    // Where a repository is named by its id alone. Another field may hold the same number for itself.
    if (typeof v === "number")
      return v === repoId && /(^|_)repository_id$/.test(key)
        ? "<repository>"
        : (paired(v) ?? v);
    if (typeof v === "string")
      return (
        nodeIn(v, repoId) ??
        v.replace(
          /(?<![0-9a-f])\d{7,16}(?![0-9a-f])/g,
          (n) => paired(Number(n)) ?? n,
        )
      );
    return v;
  };
  return walk(repo, "") as Rec;
}

/** The paths of every kind field (`kind`, `author_kind`, `byKind`, …) that still says "human". */
export function humanKinds(v: unknown, path = ""): string[] {
  if (Array.isArray(v))
    return v.flatMap((x, i) => humanKinds(x, `${path}.${i}`));
  if (typeof v === "object" && v !== null)
    return Object.entries(v).flatMap(([k, x]) =>
      humanKinds(x, path !== "" ? `${path}.${k}` : k),
    );
  return v === "human" && /kind$/i.test(path) ? [path] : [];
}

/** Every leaf of `before` must be in `after` with the same value (after may add keys and elements). */
export function compare(
  before: unknown,
  after: unknown,
  rules: Rule[] = RULES,
): string[] {
  const out: string[] = [];
  const rule = (path: string) => rules.find((r) => r.re.test(path));
  // JSON.stringify answers undefined for undefined (and functions and symbols), though typed string.
  const stringify = (v: unknown): string | undefined => JSON.stringify(v);
  const show = (v: unknown) => {
    const t = stringify(v);
    return t === undefined
      ? "undefined"
      : t.length > 120
        ? t.slice(0, 117) + "..."
        : t;
  };
  function walk(a: unknown, b: unknown, path: string): void {
    const r = rule(path);
    if (r?.kind === "ignore") return;
    if (Array.isArray(a)) {
      if (!Array.isArray(b)) {
        out.push(`${path}: was an array of ${a.length}, now ${show(b)}`);
        return;
      }
      const k = idKey(a);
      if (k !== undefined && (b.length === 0 || idKey(b) === k)) {
        const byId = new Map((b as Rec[]).map((x) => [String(x[k]), x]));
        for (const x of a as Rec[]) {
          const y = byId.get(String(x[k]));
          if (y === undefined) {
            if (rule(`${path}[${k}=${String(x[k])}]`)?.kind !== "ignore")
              out.push(
                `${path}[${k}=${String(x[k])}]: missing (was ${show(x)})`,
              );
          } else walk(x, y, `${path}.${String(x[k])}`);
        }
      } else {
        if (b.length < a.length)
          out.push(
            `${path}: had ${a.length} elements, now ${b.length}: ${show(a)} → ${show(b)}`,
          );
        a.forEach((x, i) => i < b.length && walk(x, b[i], `${path}.${i}`));
      }
      return;
    }
    if (typeof a === "object" && a !== null) {
      if (b === null || typeof b !== "object" || Array.isArray(b)) {
        out.push(`${path}: was an object, now ${show(b)}`);
        return;
      }
      for (const [key, x] of Object.entries(a)) {
        const p = path !== "" ? `${path}.${key}` : key;
        if (!(key in b)) {
          if (rule(p)?.kind !== "ignore")
            out.push(`${p}: missing (was ${show(x)})`);
          continue;
        }
        walk(x, (b as Rec)[key], p);
      }
      return;
    }
    if (a === b) return;
    if (r?.kind === "filled" && a === null && typeof b === "string") return;
    if (
      r?.kind === "gte" &&
      b !== null &&
      b !== undefined &&
      (a === null || cmp(b, a) >= 0)
    )
      return;
    out.push(`${path}: ${show(a)} → ${show(b)}`);
  }
  walk(before, after, "");
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  if (args[0] === "--compare") {
    const [, beforePath = "", afterPath = ""] = args;
    if (beforePath === "" || afterPath === "") {
      console.error(
        "usage: node tests/upgrade/snapshot.ts --compare <a.json> <b.json>",
      );
      process.exit(2);
    }
    const d = compare(
      JSON.parse(readFileSync(beforePath, "utf8")),
      JSON.parse(readFileSync(afterPath, "utf8")),
    );
    for (const x of d) console.log(x);
    console.error(`${d.length} difference(s)`);
    process.exit(d.length > 0 ? 1 : 0);
  }
  const [base = "", admin = "", manifestPath = "", work = ""] = args;
  if (base === "" || admin === "" || manifestPath === "" || work === "") {
    console.error(
      "usage: node tests/upgrade/snapshot.ts <base> <admin> <manifest.json> <work> | --compare <a.json> <b.json>",
    );
    process.exit(2);
  }
  mkdirSync(work, { recursive: true });
  const t = Date.now();
  const snap = await snapshot({
    base,
    admin,
    manifest: JSON.parse(readFileSync(manifestPath, "utf8")) as Manifest,
    work,
  });
  console.error(`[snapshot] ${Date.now() - t} ms`);
  process.stdout.write(JSON.stringify(snap, null, 2) + "\n");
}
