// POST /issues/import {path}: an issue file made a numbered issue, as piece 5 of ISSUES-DB.md moves a
// repository's issues into the database. The importer names the file and nothing else. The Repo
// reads the rest from its own record and the engine, so an import claims nothing githost hasn't
// already seen (rev-auth's rules, 2026-12-16):
//
// - The issue keeps the number the file holds (a new one only for a file that holds none), and its
//   title, state, labels, parent and assignees are the file's front matter as the record holds it now.
// - Its body is the file's text as the commit that added it wrote it. Text others added later comes
//   in a later step, by commit, as their own comments.
// - Each comment file becomes a comment, at the time the commit that added it was made.
// - Each change the record's history keeps to the state, labels or assignees becomes that event.
// - Each part is credited by the commit it came from. A real account is credited only when the
//   commit's verified pusher (provenance) is the account its author email names, or when it names
//   one of the owner's agents and the owner's own side pushed it: the owner, a person who owns the
//   organization, or another of its agents. Otherwise the part is ghost's (account 0), and the
//   identity the commit names is kept beside it. Every part's commit, identity and credit are in
//   issue_import_credits, and the issue's import in issue_imports.
// - Nothing is announced: no subscription, notification, webhook or feed entry. An assignee is
//   history, as the file named them, and nobody is asked to act.
//
// A file the record reads from a project's own branch is imported from there, from the tip pinned
// when the issue is made. A later merge of that branch into main keeps the issue one, under its
// number (tested). That such a merge isn't announced as a new issue file is not tested: if one ever
// is, the fix is in the record's events path, not here.
//
// Idempotent by number: importing a file already imported brings in what the file gained since
// (`update`), and answers the issue.
// Only a repository admin may import. Bounds: can() 1, then for a file not yet imported its history
// (1 engine read) and its comment folder's (1, when it has comments), its text when it was added
// (1), and the people its front matter names (≤ 2): 6 subrequests. A file whose history and
// comments together pass MAX_IMPORT_COMMITS commits is refused (413), never cut short.
import * as Acts from "../acts/acts.ts";
import type { CodeActions, CodeEngineCommit } from "@githost/engine/contract";
import { HttpError } from "@githost/lib/http-error";
import * as AuditSql from "@githost/lib/audit-sql";
import { parse as parseYaml } from "yaml";
import * as AuditActs from "../audit/audit-acts.ts";
import { codeGrant } from "../code/code-ops.ts";
import { noreplyHost } from "../merge/merge-path.ts";
import * as ProvenanceSql from "../provenance/provenance-sql.ts";
import * as RecordPeople from "../record/record-people.ts";
import * as RecordText from "../record/record-text.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import * as DirectoryPort from "../repo/directory-port.ts";
import { recorded } from "../repo/acting.ts";
import type * as Repo from "../repo/repo.ts";
import * as ReplicationOps from "../replication/replication-ops.ts";
import * as IssueLinks from "./issue-links.ts";
import * as ImportRecord from "./issues-import-record.ts";
import * as IssuesImportSql from "./issues-import-sql.ts";
import * as IssuesOps from "./issues-ops.ts";
import * as IssuesSql from "./issues-sql.ts";
import type * as Issues from "./issues.ts";

/** The most commits one import reads for a file and its comments; past it, 413. */
const MAX_IMPORT_COMMITS = 100;
/** The most comment files one import takes; past it, 413. */
const MAX_IMPORT_COMMENTS = 100;

/** Who a ghost part is: no account. */
const GHOST: Repo.Actor = { accountId: 0, ownerId: null };

/** githost's noreply address with its account id: `<id>+<login>@noreply.<host>`. */
const NOREPLY_ID = /^(\d+)\+[^@\s]+@(?:users\.)?noreply\.[^@\s]+$/i;

/** A noreply address as a mapping key, lowercased: its account id, its login and its host. */
const NOREPLY_KEY = /^(\d+)\+([^@\s]+)@noreply\.([^@\s]+)$/;

const fail = (status: number, type: string, message: string): never => {
  throw new HttpError({ status, type, message });
};

/** A commit's credit: an account, and how. */
interface Credited {
  readonly actor: Repo.Actor;
  readonly credit: IssuesImportSql.Credit;
  readonly source: string;
  readonly sha: string | null;
  readonly at: number | null;
  /** For `mapped`: the commit of the identity mapping that named the account. */
  readonly mappedIn: string | null;
}

/** Where the repository's owner maps identities from before githost to its agents (resolver step 2). */
const MAPPING_PATH = ".githost/imported-identities.yml";

/**
 * The owner's identity mapping, as verified: the commit that last changed it, the person who owns the
 * repository's owner that committed and pushed it, and each identity's email (lowercased) to the
 * owner's agent it names.
 */
interface Mapping {
  readonly sha: string;
  readonly by: Repo.AccountId;
  /**
   * When githost recorded the mapping's own push: it maps only commits pushed here at or before then,
   * since an email is anyone's to write in a commit made after it.
   */
  readonly cutoff: number;
  readonly to: ReadonlyMap<string, Repo.Actor>;
}

/** What the engine said of the file: the commits that touched it and its comments, and its first text. */
interface Read {
  readonly commits: ReadonlyMap<string, CodeEngineCommit>;
  /** The commit that added the file at this path: its history's oldest. */
  readonly opening: CodeEngineCommit;
  readonly text: string;
}

/** Rewrites followed to a commit's original: a rebase of a rebase, and one more. */
const MAX_ORIGINS = 3;

/**
 * The push that brought each commit's words, by its id. A rebase merge's commits are recorded under
 * whoever merged, and keep their author lines: each is followed to the original, so merging a
 * stranger's commit never vouches for the name on it. One whose original githost never saw pushed
 * here, as a fork's, has no push. One statement, and one more for each level of rewrite.
 */
function broughtBy(
  sql: Repo.Context["sql"],
  shas: readonly string[],
): ReadonlyMap<string, ProvenanceSql.CommitPush> {
  const rows = new Map(ProvenanceSql.selectCommitPushes(sql, shas));
  for (let i = 0; i < MAX_ORIGINS; i++) {
    const more = [...rows.values()].flatMap((r) =>
      r.origin === null || rows.has(r.origin) ? [] : [r.origin],
    );
    if (more.length === 0) break;
    for (const [oid, row] of ProvenanceSql.selectCommitPushes(sql, more))
      rows.set(oid, row);
  }
  return new Map(
    shas.flatMap((sha) => {
      let row = rows.get(sha);
      for (let i = 0; i < MAX_ORIGINS && row !== undefined; i++) {
        if (row.origin === null) break;
        row = rows.get(row.origin);
      }
      return row === undefined || row.origin !== null ? [] : [[sha, row]];
    }),
  );
}

/**
 * Credit each commit: a real account only where its verified pusher is the account its author email
 * names by id. One read of commit_pushes for them all.
 */
function creditor(
  sql: Repo.Context["sql"],
  commits: ReadonlyMap<string, CodeEngineCommit>,
  mapping: Mapping | undefined,
  placeholders: Placeholders,
): (sha: string | null, fallback: string) => Credited {
  const pushes = broughtBy(sql, [...commits.keys()]);
  return (sha, fallback) => {
    const c = sha === null ? undefined : commits.get(sha);
    if (c === undefined)
      return {
        actor: GHOST,
        credit: "ghost",
        source: fallback,
        sha,
        at: null,
        mappedIn: null,
      };
    const source = c.author.name + " <" + c.author.email + ">";
    const id = NOREPLY_ID.exec(c.author.email.trim())?.[1];
    const push = pushes.get(c.oid);
    if (
      id !== undefined &&
      push !== undefined &&
      push.agentId !== null &&
      push.agentId === Number(id)
    )
      return {
        actor: { accountId: push.agentId, ownerId: push.ownerId },
        credit: "push",
        source,
        sha: c.oid,
        at: c.author.at,
        mappedIn: null,
      };
    // Step 2: the owner's mapping names the identity's email, for a commit githost recorded pushed by
    // the mapping's own push (rev-auth): one written later under the same email is anyone's, and
    // one with no push recorded is nobody's.
    const mapped =
      mapping === undefined || push === undefined || push.at > mapping.cutoff
        ? undefined
        : mapping.to.get(c.author.email.trim().toLowerCase());
    if (mapping !== undefined && mapped !== undefined)
      return {
        actor: mapped,
        credit: "mapped",
        source,
        sha: c.oid,
        at: c.author.at,
        mappedIn: mapping.sha,
      };
    // Step 3: the owner's imported identity (a placeholder agent) of the commit's bare agent name,
    // for a commit githost recorded pushed before the import began, by the owner itself or one of its
    // own agents (projects-ux, by id from the push row: no read): one written under the name since is
    // anyone's, and one an outsider with write access pushed doesn't borrow a legacy name.
    const name = AGENT_NAME.exec(c.author.email.trim().toLowerCase())?.[1];
    const ownPush =
      push !== undefined &&
      (push.agentId === placeholders.ownerId ||
        push.ownerId === placeholders.ownerId ||
        (push.agentId !== null && placeholders.owners.has(push.agentId)));
    // What one of the owner's agents wrote is that agent's, whoever of the owner's pushed it: its own
    // noreply address, by id and login, or its name at agents.invalid, on a commit the owner, an owner of the organization or
    // another of its agents pushed.
    const agent = ownAgentOf(c, placeholders.host);
    const its =
      agent !== undefined && placeholders.agents.get(agent.login) === agent.id
        ? agent.id
        : name !== undefined
          ? placeholders.named.get(name)
          : undefined;
    if (its !== undefined && push !== undefined && ownPush)
      return {
        actor: { accountId: its, ownerId: placeholders.ownerId },
        credit: "push",
        source,
        sha: c.oid,
        at: c.author.at,
        mappedIn: null,
      };
    const placeholder =
      name === undefined ||
      push === undefined ||
      !ownPush ||
      push.at >= placeholders.before
        ? undefined
        : placeholders.to.get(name);
    if (placeholder !== undefined)
      return {
        actor: { accountId: placeholder, ownerId: placeholders.ownerId },
        credit: "placeholder",
        source,
        sha: c.oid,
        at: c.author.at,
        mappedIn: null,
      };
    return {
      actor: GHOST,
      credit: "ghost",
      source,
      sha: c.oid,
      at: c.author.at,
      mappedIn: null,
    };
  };
}

/** A legacy agent's address, `<name>@agents.invalid`: its bare name. */
const AGENT_NAME = /^([a-z0-9][a-z0-9-]{0,38})@agents\.invalid$/;

/** The agent a commit's noreply address on this deployment names: its id and its login (`owner/name`). */
function ownAgentOf(
  c: CodeEngineCommit,
  host: string,
): { readonly id: Repo.AccountId; readonly login: string } | undefined {
  const m = NOREPLY_KEY.exec(c.author.email.trim().toLowerCase());
  return m?.[2] === undefined || m[3] !== host || !m[2].includes(".")
    ? undefined
    : { id: Number(m[1]), login: m[2].replace(".", "/") };
}

/** The owner's imported identities and agents the commits name, and the push time a commit must precede. */
interface Placeholders {
  readonly ownerId: Repo.AccountId;
  readonly to: ReadonlyMap<string, Repo.AccountId>;
  readonly before: number;
  /** This deployment's noreply host. */
  readonly host: string;
  /** The owner's agents the commits' authors name, by login. */
  readonly agents: ReadonlyMap<string, Repo.AccountId>;
  /** The owner's agents a legacy address names, where the name is no placeholder's, by bare name. */
  readonly named: ReadonlyMap<string, Repo.AccountId>;
  /** The people among the commits' pushers who own the organization that owns the repository. */
  readonly owners: ReadonlySet<Repo.AccountId>;
}

/** The most people asked of, whether they own the organization: pushers of one file's commits. */
const MAX_PUSHERS = 3;

/**
 * The owner's agents that commits someone else pushed name as author, and which of the people who
 * pushed them own the organization. `names` are the legacy names no placeholder has. At most two
 * directory reads and MAX_PUSHERS ownership reads, none when every commit was pushed by its author.
 */
async function ownAgents(
  context: Repo.Context,
  commits: readonly CodeEngineCommit[],
  names: readonly string[],
): Promise<Pick<Placeholders, "host" | "agents" | "named" | "owners">> {
  const { ownerId } = context.entity;
  const host = noreplyHost(context.env.PUBLIC_ORIGIN);
  const pushes = broughtBy(
    context.sql,
    commits.map((c) => c.oid),
  );
  const logins = new Set<string>();
  const people = new Set<Repo.AccountId>();
  for (const c of commits) {
    const push = pushes.get(c.oid);
    if (push === undefined || push.agentId === null) continue;
    const agent = ownAgentOf(c, host);
    const legacy = AGENT_NAME.test(c.author.email.trim().toLowerCase());
    if (agent === undefined && !legacy) continue;
    if (agent?.id === push.agentId) continue;
    if (agent !== undefined) logins.add(agent.login);
    if (push.ownerId === null && push.agentId !== ownerId)
      people.add(push.agentId);
  }
  // A legacy address has only the agent's name: the owner's login makes it whole.
  const home =
    names.length === 0
      ? undefined
      : (await context.ports.directory.logins([ownerId]))
          .get(ownerId)
          ?.toLowerCase();
  if (home !== undefined) for (const n of names) logins.add(home + "/" + n);
  if (logins.size > DirectoryPort.MAX_OWNER_NAMES)
    fail(413, "too-large", "more agents wrote it than one read can name");
  const found =
    logins.size === 0
      ? undefined
      : await context.ports.directory.codeOwners(ownerId, [...logins]);
  const owner = found?.owner?.login.toLowerCase();
  const owns = await Promise.all(
    [...people]
      .slice(0, MAX_PUSHERS)
      .map(async (id) =>
        (await context.ports.tenant.owns(ownerId, id)) ? [id] : [],
      ),
  );
  const agents = new Map(
    [...(found?.ids ?? [])].filter(
      ([login]) => owner !== undefined && login.startsWith(owner + "/"),
    ),
  );
  return {
    host,
    agents,
    named: new Map(
      names.flatMap((n) => {
        const id = agents.get((owner ?? "") + "/" + n);
        return id === undefined ? [] : [[n, id] as const];
      }),
    ),
    owners: new Set(owns.flat()),
  };
}

/**
 * The owner's placeholder agents for the bare agent names the commits' authors carry (resolver step
 * 3): one directory read, none when no commit names one. Only placeholders, never a real agent of
 * the name (DirectoryPort.placeholders). Past MAX_OWNER_NAMES names, 413: never some named and the
 * rest left to ghost.
 */
async function placeholdersOf(
  context: Repo.Context,
  of: Iterable<CodeEngineCommit>,
  before: number,
): Promise<Placeholders> {
  const { ownerId } = context.entity;
  const commits = [...of];
  const names = [
    ...new Set(
      commits.flatMap((c) => {
        const n = AGENT_NAME.exec(c.author.email.trim().toLowerCase())?.[1];
        return n === undefined ? [] : [n];
      }),
    ),
  ];
  if (names.length > DirectoryPort.MAX_OWNER_NAMES)
    fail(
      413,
      "too-large",
      "more than " +
        String(DirectoryPort.MAX_OWNER_NAMES) +
        " identities from before githost",
    );
  const to =
    names.length === 0
      ? new Map<string, Repo.AccountId>()
      : await context.ports.directory.placeholders(ownerId, names);
  return {
    ownerId,
    to,
    before,
    ...(await ownAgents(
      context,
      commits,
      names.filter((n) => !to.has(n)),
    )),
  };
}

/**
 * The tip of `branch` (a short name, as the record names a project's own branch), or of the default
 * branch for null. The branch is only ever the record's for the path, never the caller's.
 */
function tipOf(context: Repo.Context, branch: string | null): string {
  const { sql, entity } = context;
  const ref =
    branch === null
      ? RefsSql.selectHead(sql, entity.defaultBranch)
      : "refs/heads/" + branch;
  const tip = ref === undefined ? undefined : RefsSql.select(sql, ref)?.oid;
  if (tip === undefined)
    return fail(
      404,
      "not-found",
      branch === null
        ? "the repository has no default branch"
        : "no branch " + branch,
    );
  return tip;
}

/**
 * The owner's identity mapping at the default branch's tip, verified, or none when there's no file
 * (resolver step 2). Its last commit must have been pushed by a person, as githost saw it, and that
 * person must be the repository's owner or an owner of the organization that is, as it stands. A file that fails that, or names what isn't the
 * owner's agent, refuses the import (409): an import is final, so a mapping is never half taken. The
 * history 1, the text 1, ownership 1, the names 1: 4 subrequests, none without a file.
 */
async function mappingOf(
  access: Repo.ContextAccess,
  tip: string,
): Promise<Mapping | undefined> {
  const { context } = access;
  const { sql, entity, ports } = context;
  const r = await ports.engine.code<{
    commits: CodeEngineCommit[];
    next: string | null;
  }>(await codeGrant(context, null), "history", {
    start: [tip],
    path: MAPPING_PATH,
    limit: 1,
  });
  if (!r.ok) return fail(503, "unavailable", "engine: " + r.message);
  const last = r.value.commits[0];
  if (last === undefined) return undefined;
  const refuse = (why: string): never =>
    fail(409, "conflict", MAPPING_PATH + " at " + last.oid + " " + why);
  const push = broughtBy(sql, [last.oid]).get(last.oid);
  if (push === undefined || push.agentId === null || push.ownerId !== null)
    return refuse("wasn't pushed by a person");
  const by = push.agentId;
  if (by !== entity.ownerId && !(await ports.tenant.owns(entity.ownerId, by)))
    return refuse("was pushed by someone who doesn't own this repository");
  const b = await ports.engine.code<CodeActions["blobs"]["answer"]>(
    await codeGrant(context, null),
    "blobs",
    { commit: last.oid, paths: [MAPPING_PATH] },
  );
  if (!b.ok) return fail(503, "unavailable", "engine: " + b.message);
  const text = b.value.files[0]?.text;
  if (text === undefined || text === null) return undefined;
  let doc: unknown;
  try {
    doc = parseYaml(text);
  } catch {
    return refuse("isn't YAML");
  }
  const identities =
    typeof doc === "object" && doc !== null && "identities" in doc
      ? doc.identities
      : undefined;
  if (typeof identities !== "object" || identities === null)
    return refuse("has no `identities:` map");
  const pairs = Object.entries(identities).map(
    ([email, name]: [string, unknown]) =>
      typeof name === "string"
        ? ([email.trim().toLowerCase(), name.trim().toLowerCase()] as const)
        : refuse("maps " + email + " to something that isn't a name"),
  );
  if (pairs.length > DirectoryPort.MAX_OWNER_NAMES)
    fail(
      413,
      "too-large",
      MAPPING_PATH +
        " maps more than " +
        String(DirectoryPort.MAX_OWNER_NAMES) +
        " identities",
    );
  // Live and retired agents alike (codeOwners reads retired ones too): a retired agent is still
  // credited for its own words (product-head, rev-auth), and its login is never anyone else's.
  const found = await ports.directory.codeOwners(
    entity.ownerId,
    pairs.map(([, name]) => name),
  );
  const owner = found.owner?.login.toLowerCase();
  const host = noreplyHost(context.env.PUBLIC_ORIGIN);
  const to = new Map<string, Repo.Actor>();
  for (const [email, name] of pairs) {
    const account = found.ids.get(name);
    if (
      owner === undefined ||
      !name.startsWith(owner + "/") ||
      account === undefined
    )
      return refuse(
        "maps " + email + " to " + name + ", which isn't this owner's agent",
      );
    // A githost noreply address names its account by construction: the mapping may say it's that
    // account only, by id and by login (`owner.name` for an agent), never another's (rev-auth). It's
    // how an owner speaks for its agents' own commits that someone else pushed, as a history push is.
    // Only this deployment's own: another host's noreply (GitHub's) is an ordinary email to map.
    const noreply = NOREPLY_KEY.exec(email);
    if (
      noreply !== null &&
      noreply[3] === host &&
      (Number(noreply[1]) !== account || noreply[2] !== name.replace("/", "."))
    )
      return refuse(
        "maps " +
          email +
          " to " +
          name +
          ", which isn't the account that address names",
      );
    to.set(email, { accountId: account, ownerId: entity.ownerId });
  }
  return { sha: last.oid, by, cutoff: push.at, to };
}

/**
 * The commit that added a comment file, among those the engine walked for its folder, and who the
 * record says wrote it. The record's own commit when the walk has it; otherwise (a history push gave
 * the commit a new sha the record hasn't caught up with) the one walked commit by the same author name
 * at the same time, or none. Only the commit found is credited, by its own author and push: the
 * record's signer is never a credit, only the identity a ghost part keeps, as `name`.
 */
function commentCommit(
  commits: ReadonlyMap<string, CodeEngineCommit>,
  c: ImportRecord.ListedRow,
): [string | null, string] {
  const who = whoOf(c.added_by);
  return [found(commits, c.added_sha, who, c.added_at), who];
}

/** `sha` when the walk has it, else the one walked commit by `name` at `at`, else none. */
function found(
  commits: ReadonlyMap<string, CodeEngineCommit>,
  sha: string | null,
  name: string,
  at: number | null,
): string | null {
  if (sha !== null && commits.has(sha)) return sha;
  const same =
    at === null || name === ""
      ? []
      : [...commits.values()].filter(
          (k) => k.author.at === at && k.author.name === name,
        );
  return same.length === 1 ? (same[0]?.oid ?? null) : null;
}

/**
 * The git name of the record's signer, or "" for none: what its commit's author line says, which the
 * row keeps as `claimed` where the pusher is someone else (record.ts RecordWho).
 */
function whoOf(stored: string | null): string {
  if (stored === null) return "";
  let v: unknown;
  try {
    v = JSON.parse(stored);
  } catch {
    return stored;
  }
  if (typeof v !== "object" || v === null) return "";
  const claimed: unknown = Reflect.get(v, "claimed");
  const name: unknown = Reflect.get(
    typeof claimed === "object" && claimed !== null ? claimed : v,
    "name",
  );
  return typeof name === "string" ? name : "";
}

/** The engine's history of `path` from the default branch's tip, oldest last. */
async function historyOf(
  context: Repo.Context,
  tip: string,
  path: string,
): Promise<CodeEngineCommit[]> {
  const r = await context.ports.engine.code<{
    commits: CodeEngineCommit[];
    next: string | null;
  }>(await codeGrant(context, null), "history", {
    start: [tip],
    path,
    limit: MAX_IMPORT_COMMITS + 1,
  });
  if (!r.ok) return fail(503, "unavailable", "engine: " + r.message);
  // A walk the engine stopped short of the file's first commit (its scan's cap) would misread who
  // opened it: refused, never guessed.
  if (r.value.next !== null && r.value.commits.length <= MAX_IMPORT_COMMITS)
    fail(
      503,
      "unavailable",
      "the engine didn't reach the start of " + path + "'s history in one read",
    );
  return r.value.commits;
}

/** A file's text without its front matter and, when the title is its heading, that heading. */
function bodyOf(text: string, title: string): string {
  const rest = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
  const heading = /^\s*#\s+(.+?)\s*$/m.exec(rest);
  return (
    heading !== null && heading[1] === title
      ? rest.slice(0, heading.index) +
        rest.slice(heading.index + heading[0].length)
      : rest
  ).trim();
}

/** A file's title as its own text gives it: front matter's `title`, else its first heading; null for neither. */
function titleIn(text: string): string | null {
  const { front, body } = RecordText.frontMatter(text);
  const named = front["title"];
  return typeof named === "string" && named !== ""
    ? named
    : (/^\s*#\s+(.+?)\s*$/m.exec(body)?.[1] ?? null);
}

/** The engine's part: the file's and its comments' commits, and the file's text when it was added. */
async function readFile(
  context: Repo.Context,
  path: string,
  title: string,
  comments: number,
  tip: string,
): Promise<Read> {
  const own = await historyOf(context, tip, path);
  const folder =
    comments === 0
      ? []
      : await historyOf(context, tip, path.replace(/\.md$/, ""));
  const commits = new Map<string, CodeEngineCommit>();
  for (const c of [...own, ...folder]) commits.set(c.oid, c);
  if (own.length > MAX_IMPORT_COMMITS || commits.size > MAX_IMPORT_COMMITS)
    fail(
      413,
      "too-large",
      path +
        " and its comments have more than " +
        String(MAX_IMPORT_COMMITS) +
        " commits; it can't be imported in one call",
    );
  const opening =
    own.at(-1) ??
    fail(404, "not-found", "no commit on the default branch adds " + path);
  const r = await context.ports.engine.code<CodeActions["blobs"]["answer"]>(
    await codeGrant(context, null),
    "blobs",
    { commit: opening.oid, paths: [path] },
  );
  if (!r.ok) return fail(503, "unavailable", "engine: " + r.message);
  const text = r.value.files[0]?.text;
  if (text === undefined || text === null)
    return fail(422, "unreadable", path + " wasn't text when it was added");
  return { commits, opening, text: bodyOf(text, title) };
}

const list = (v: string | readonly string[] | null | undefined): string[] =>
  v === null || v === undefined
    ? []
    : (typeof v === "string" ? v.split(",") : [...v])
        .map((x) => x.trim())
        .filter((x) => x !== "");

/**
 * Import the issue file at `path` (a repository admin), or answer the issue it already became.
 * Up to 5 subrequests after can(): see the header.
 */
async function importIssue(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  path: string,
  now: number,
): Promise<Imported> {
  if (!IssuesOps.atLeast(acting, "admin"))
    fail(403, "forbidden", "importing issues needs admin access");
  const { context } = access;
  const { sql } = context;
  // Imported already: walk its next commit, or answer it as it is when the walk is done.
  const walk = IssuesImportSql.selectWalk(sql, path);
  if (walk !== undefined) {
    const since = walk.done ? await update(access, path, walk, now) : undefined;
    const { outcome, conflicts = [] } =
      since ??
      (walk.done
        ? { outcome: await again(access, path, walk, now) }
        : await step(access, path, walk, now));
    if (outcome === "done" || outcome === "recredited")
      settle(access, path, walk.number, now);
    return {
      issue: IssuesOps.mustIssue(access, walk.number),
      outcome,
      ...(conflicts.length === 0 ? {} : { conflicts }),
    };
  }
  const row = ImportRecord.selectListed(sql, path);
  // The record's own reading of the path: the default branch, or the project's own branch it reads
  // that project's issues from (`branch: project/{name}`). Nobody else picks the branch.
  if (row === undefined || row.kind !== "issue")
    return fail(404, "not-found", path + " is no issue file the record reads");
  const comments = ImportRecord.selectComments(
    sql,
    path,
    MAX_IMPORT_COMMENTS + 1,
  );
  if (comments.length > MAX_IMPORT_COMMENTS)
    fail(
      413,
      "too-large",
      path + " has more than " + String(MAX_IMPORT_COMMENTS) + " comments",
    );
  // Pinned: every later step walks from this commit, never from the branch's tip as it moves.
  const pinned = tipOf(context, row.branch);
  const read = await readFile(
    context,
    path,
    row.title,
    comments.length,
    pinned,
  );
  const mapping = await mappingOf(access, tipOf(context, null));
  const placeholders = await placeholdersOf(
    context,
    read.commits.values(),
    now,
  );
  const front = ImportRecord.frontOf(row.front);
  const keys = ImportRecord.KEYS;
  const people = await RecordPeople.people(
    context,
    [],
    [
      ...ImportRecord.assigneesOf(front),
      ...ImportRecord.selectHistory(sql, path).flatMap((e) => [
        ...list(e.changed["assignees"]?.old),
        ...list(e.changed["assignees"]?.new),
      ]),
    ],
  );

  return AuditActs.byCaller(access, { now }, () => {
    // Read again inside: another import may have finished while this one read the engine.
    const now_ = IssuesImportSql.selectPathNumber(sql, path);
    if (
      now_?.kind === "issue" &&
      IssuesSql.selectRow(sql, now_.number) !== undefined
    )
      return {
        issue: IssuesOps.mustIssue(access, now_.number),
        outcome: "done",
      };
    const number =
      now_ === undefined
        ? IssuesImportSql.allocateImported(sql, path, now)
        : (IssuesImportSql.claimNumber(sql, now_.number), now_.number);
    const credit = creditor(sql, read.commits, mapping, placeholders);
    const opened = credit(read.opening.oid, "");
    const history = ImportRecord.selectHistory(sql, path);
    const stateOf = (v: string | readonly string[] | null | undefined) =>
      list(v)[0] ?? null;
    const isClosed = stateOf(front[keys.state.key]) === keys.state.closed;
    const closing = isClosed
      ? history
          .filter(
            (e) =>
              stateOf(e.changed[keys.state.key]?.new) === keys.state.closed,
          )
          .at(-1)
      : undefined;
    const closer =
      closing === undefined ? null : credit(closing.sha, closing.author.name);
    const createdAt = read.opening.author.at;
    const relation = (c: Credited): Issues.AuthorRelation =>
      c.credit !== "ghost" ? "contributor" : "none";
    IssuesImportSql.insertIssue(sql, {
      number,
      title: row.title,
      body: read.text,
      author: opened.actor,
      relation: relation(opened),
      createdAt,
      updatedAt: Math.max(createdAt, row.changed_at ?? createdAt),
      closed: isClosed
        ? {
            at: closing?.at ?? row.changed_at ?? createdAt,
            by: closer?.actor ?? null,
          }
        : null,
    });
    IssuesImportSql.insertImport(
      sql,
      number,
      path,
      acting.actor.accountId,
      now,
      pinned,
    );
    IssuesImportSql.updateWalk(sql, number, read.opening.oid, false, []);
    const credited: Credited[] = [];
    const kept = (part: string, c: Credited): void => {
      IssuesImportSql.insertCredit(sql, part, number, c);
      credited.push(c);
    };
    kept("issue/" + String(number), opened);

    // Labels, as the file names them now; a name the repository lacks is made, as opening makes it.
    for (const name of list(front["labels"])) {
      const label = labelOf(context, name, now);
      IssuesSql.insertIssueLabel(sql, number, label.labelId);
    }
    for (const name of ImportRecord.assigneesOf(front)) {
      const id = people.account(name);
      if (id !== null) IssuesImportSql.insertAssignee(sql, number, id);
    }

    // The parent the record settled on, by the number its file holds or its issue took.
    if (row.parent !== null) {
      const parent = IssuesImportSql.selectPathNumber(sql, row.parent);
      if (parent !== undefined)
        IssuesSql.setParent(
          sql,
          number,
          parent.number,
          IssuesImportSql.nextSubPosition(sql, parent.number),
        );
    }

    for (const c of comments) {
      const by = credit(...commentCommit(read.commits, c));
      const id = IssuesImportSql.insertComment(
        sql,
        number,
        by.actor,
        relation(by),
        c.body,
        c.added_at ?? createdAt,
      );
      kept("comment/" + String(id), by);
    }

    // The record's history of the front matter, each change its event.
    for (const e of history) {
      const by = credit(e.sha, e.author.name);
      const at = e.at;
      const events: Issues.EventData[] = [];
      const state = e.changed[keys.state.key];
      if (state !== undefined && e.created === false) {
        const was = stateOf(state.old) === keys.state.closed;
        const is = stateOf(state.new) === keys.state.closed;
        if (is && !was)
          events.push({
            event: "closed",
            stateReason: "completed",
            commitOid: e.sha,
            pull: null,
          });
        else if (was && !is) events.push({ event: "reopened" });
      }
      const labels = e.changed["labels"];
      if (labels !== undefined) {
        const before = list(labels.old);
        const after = list(labels.new);
        for (const name of after.filter((l) => !before.includes(l)))
          events.push({ event: "labeled", label: { name, color: "ededed" } });
        for (const name of before.filter((l) => !after.includes(l)))
          events.push({ event: "unlabeled", label: { name, color: "ededed" } });
      }
      const assignees = e.changed["assignees"];
      if (assignees !== undefined) {
        const before = list(assignees.old);
        const after = list(assignees.new);
        for (const [event, names] of [
          ["assigned", after.filter((a) => !before.includes(a))],
          ["unassigned", before.filter((a) => !after.includes(a))],
        ] as const)
          for (const name of names) {
            const id = people.account(name);
            if (id !== null) events.push({ event, assignee: id });
          }
      }
      for (const data of events) {
        const id = IssuesSql.insertEvent(
          sql,
          number,
          by.credit !== "ghost" ? by.actor : null,
          data,
          at,
        );
        kept("event/" + String(id), by);
      }
    }
    audit(access, number, "made", read.opening.oid, mapping, credited);
    return { issue: IssuesOps.mustIssue(access, number), outcome: "made" };
  });
}

/** What an import call did: made the issue, walked one more commit of its file, or found it done. */
interface Imported {
  readonly issue: Issues.Val;
  readonly outcome: "made" | "walked" | "done" | "recredited" | "updated";
  /** What the file and the issue both changed since the import: the issue's stands. */
  readonly conflicts?: readonly Issues.ImportConflict[] | undefined;
}

/**
 * The issue's body as the file's `text` left it, under the file's title or the issue's; undefined
 * when the issue says something else, so someone edited it there.
 */
function leftBy(
  context: Repo.Context,
  path: string,
  issue: { readonly title: string; readonly body: string },
  text: string,
  peeled: readonly string[],
): string | undefined {
  const stands = linked(context, path, issue.body.trim());
  return [titleIn(text) ?? issue.title, issue.title]
    .map((t) => without(peeled, bodyOf(text, t)))
    .find((body) => linked(context, path, body) === stands);
}

/** `body` without the blocks others added to it, which are their comments. */
const without = (peeled: readonly string[], body: string): string =>
  peeled.reduce(
    (b, block) =>
      b
        .replace(block, "")
        .replace(/\n{3,}/g, "\n\n")
        .trim(),
    body,
  );

/**
 * The text's links to issue files, as references to the issues they became: `path` is the text's own
 * file, or a file beside a comment's. A comment file's path is its issue's number.
 */
function linked(context: Repo.Context, path: string, text: string): string {
  const { sql } = context;
  // Its own repository goes unnamed: only its own files are looked up.
  return IssueLinks.linkIssues(text, { repo: "", path }, (repo, to) => {
    if (repo !== "") return undefined;
    const issue = IssuesImportSql.selectPathNumber(sql, to);
    if (issue !== undefined) return issue.number;
    // Only a file that's there: text that was in the issue's file names its neighbors the same way.
    return ImportRecord.selectListed(sql, to)?.kind === "comment"
      ? IssuesImportSql.selectPathNumber(sql, to.replace(/\/[^/]*$/, ".md"))
          ?.number
      : undefined;
  });
}

/**
 * An imported issue whose walk is done, settled: the links to issue files in its body and comments
 * become references, the words as they were kept as a version, and the owner's lists and search have
 * the issue as it stands. Nothing looks newer for it and nobody is told. No subrequest; nothing but
 * the index entry is written where the text has no such link.
 */
function settle(
  access: Repo.ContextAccess,
  path: string,
  number: number,
  now: number,
): void {
  const { context } = access;
  const { sql } = context;
  AuditActs.byCaller(access, { now }, () => {
    const body = IssuesSql.selectRow(sql, number)?.body ?? "";
    const is = linked(context, path, body);
    if (is !== body) {
      const thing = "issue/" + String(number) + "/body";
      IssuesOps.keep(access, null, thing, body, "links", now);
      IssuesImportSql.updateBody(sql, number, is, 0);
    }
    // A comment's links are written from its own folder, or from its issue's file.
    const folder = path.replace(/\.md$/, "/comment.md");
    for (const c of IssuesImportSql.selectLinking(sql, number)) {
      const said = linked(context, path, linked(context, folder, c.body));
      if (said === c.body) continue;
      const thing = "comment/" + String(c.id);
      IssuesOps.keep(access, null, thing, c.body, "links", now);
      IssuesImportSql.updateCommentBody(sql, c.id, said);
    }
    ReplicationOps.recordReview(context, number, now);
  });
}

/** Someone credited by a commit, as the versions table names who made a change; no act of theirs here. */
const actingAs = (actor: Repo.Actor): Issues.Acting =>
  recorded({
    actor,
    act: Acts.nobody,
    role: null,
    relation: "none",
  });

/**
 * One commit more of the file's history walked into the issue (can() 1, the history 1, the text
 * then 1). Text unchanged (a front matter change, whose event the import made) moves the walk on
 * alone. The opener's own edit moves the body forward, the prior text kept as a version credited to
 * that commit. Someone else's text added after the body as it stood becomes their comment, at that
 * commit's time, and later bodies leave the block out. Someone else's rewrite is a version credited
 * to them (or ghost), never folded silently into the opener's words. The walk ends at the file's
 * tip: the body is where it ends. A body someone edited on the issue since the last step stands: the
 * walk ends there, with a conflict. One text read more than the above, of the commit it stood at.
 */
async function step(
  access: Repo.ContextAccess,
  path: string,
  walk: IssuesImportSql.Walk,
  now: number,
): Promise<{
  readonly outcome: "walked" | "done" | "updated";
  readonly conflicts?: readonly Issues.ImportConflict[];
}> {
  const { context } = access;
  const { sql } = context;
  const issue = IssuesSql.selectRow(sql, walk.number);
  if (issue === undefined)
    return fail(404, "not-found", "no issue " + String(walk.number));
  // The commit pinned when the import began (an import from before 0020 was the default branch's).
  const tip = walk.tip ?? tipOf(context, null);
  const oldestFirst = (await historyOf(context, tip, path)).toReversed();
  const at =
    walk.walked === null
      ? -1
      : oldestFirst.findIndex((c) => c.oid === walk.walked);
  if (walk.walked !== null && at < 0)
    fail(
      409,
      "conflict",
      path +
        "'s history no longer has " +
        walk.walked +
        ", where its import stood",
    );
  const next = oldestFirst[at + 1];
  const mapping =
    next === undefined
      ? undefined
      : await mappingOf(access, tipOf(context, null));
  const placeholders = await placeholdersOf(
    context,
    next === undefined ? [] : [next],
    walk.at,
  );
  if (next === undefined) {
    context.storage.transactionSync(() =>
      IssuesImportSql.updateWalk(
        sql,
        walk.number,
        walk.walked,
        true,
        walk.peeled,
      ),
    );
    // One call more finds in the file's history what the record had no word of.
    return {
      outcome: IssuesImportSql.lacksPast(sql, walk.number) ? "walked" : "done",
    };
  }
  const grant = await codeGrant(context, null);
  const textAt = (commit: string) =>
    context.ports.engine.code<CodeActions["blobs"]["answer"]>(grant, "blobs", {
      commit,
      paths: [path],
    });
  const stood = oldestFirst[at];
  const [r, b] = await Promise.all([
    textAt(next.oid),
    stood === undefined ? undefined : textAt(stood.oid),
  ]);
  if (!r.ok) return fail(503, "unavailable", "engine: " + r.message);
  if (b?.ok === false) return fail(503, "unavailable", "engine: " + b.message);
  const before = b?.value.files[0]?.text ?? null;
  const text = r.value.files[0]?.text;
  const body =
    text === undefined || text === null
      ? null
      : without(walk.peeled, bodyOf(text, titleIn(text) ?? issue.title));
  return AuditActs.byCaller(access, { now }, () => {
    const held = IssuesSql.selectRow(sql, walk.number) ?? issue;
    const prior = held.body;
    const peeled = [...walk.peeled];
    if (
      before !== null &&
      body !== prior &&
      leftBy(context, path, held, before, peeled) === undefined
    ) {
      const last = oldestFirst.at(-1) ?? next;
      const conflicts: Issues.ImportConflict[] = [
        { field: "body", sha: last.oid },
      ];
      IssuesImportSql.updateWalk(sql, walk.number, last.oid, true, peeled);
      audit(access, walk.number, "updated", last.oid, mapping, [], conflicts);
      return { outcome: "updated" as const, conflicts };
    }
    if (body !== null && body !== prior) {
      const by = creditor(
        sql,
        new Map([[next.oid, next]]),
        mapping,
        placeholders,
      )(next.oid, "");
      const opener = IssuesImportSql.selectCredits(sql, walk.number).find(
        (c) => c.part === "issue/" + String(walk.number),
      );
      // The opener again: the same account where both are someone's (a git name changed between
      // commits is still them), the same identity where both are nobody's. Never one of each.
      const author = IssuesSql.selectRow(sql, walk.number)?.authorId;
      const same =
        opener !== undefined &&
        (opener.credit === "ghost"
          ? by.credit === "ghost" && by.source === opener.source
          : by.credit !== "ghost" && by.actor.accountId === author);
      const theirs = !same;
      const added = body.startsWith(prior)
        ? body.slice(prior.length).trim()
        : "";
      if (theirs && added !== "") {
        const id = IssuesImportSql.insertComment(
          sql,
          walk.number,
          by.actor,
          by.credit !== "ghost" ? "contributor" : "none",
          added,
          by.at ?? now,
        );
        IssuesImportSql.insertCredit(
          sql,
          "comment/" + String(id),
          walk.number,
          by,
        );
        peeled.push(added);
        audit(access, walk.number, "walked", next.oid, mapping, [by]);
      } else {
        const thing = "issue/" + String(walk.number) + "/body";
        const version = IssuesOps.keep(
          access,
          by.credit !== "ghost" ? actingAs(by.actor) : null,
          thing,
          prior,
          "import " + next.oid,
          now,
        );
        // Kept for good, past the restore window's sweep: it's who wrote what in the imported body.
        IssuesImportSql.keepForGood(sql, thing, version);
        IssuesImportSql.updateBody(sql, walk.number, body, by.at ?? now);
        IssuesImportSql.insertCredit(sql, "body/" + next.oid, walk.number, by);
        audit(access, walk.number, "walked", next.oid, mapping, [by]);
      }
    }
    IssuesImportSql.updateWalk(sql, walk.number, next.oid, false, peeled);
    return { outcome: "walked" as const };
  });
}

/** The most of a file's commits one call reads the text of, newest first. */
const MAX_TEXTS = 20;
/** The most comment files one call finds the commit of by their own history. */
const MAX_LOST = 10;

/** The lines `after` has and `before` hasn't, when `before`'s all stand in it in order; else undefined. */
function linesAdded(before: string, after: string): string | undefined {
  const old = before.split("\n").filter((l) => l.trim() !== "");
  const added: string[] = [];
  let at = 0;
  for (const line of after.split("\n"))
    if (at < old.length && line === old[at]) at += 1;
    else added.push(line);
  return at === old.length ? added.join("\n").trim() : undefined;
}

/** The least two texts must share to be one comment, and the lead that has to have over any other. */
const ALIKE = 0.5;
const CLEARLY = 0.2;

/** How alike two texts are: 2 the same, else the share of the longer one's words the other has. */
function likeness(a: string, b: string): number {
  if (a.trim() === b.trim()) return 2;
  const [x, y] = [a, b].map(
    (t) => new Set(t.toLowerCase().match(/[\p{L}\p{N}]+/gu)),
  );
  if (x === undefined || y === undefined) return 0;
  const size = Math.max(x.size, y.size);
  return size === 0 ? 0 : [...x].filter((w) => y.has(w)).length / size;
}

/**
 * Which of `files` each of `lost` is, by text: only where each is clearly the other's best match, so
 * nobody's name goes on words that may be someone else's. By index; the rest stay apart.
 */
function sameComments(
  lost: readonly string[],
  files: readonly string[],
): ReadonlyMap<number, number> {
  const scores = lost.map((a) => files.map((b) => likeness(a, b)));
  const clear = (all: readonly number[]): number | undefined => {
    const [best = 0, next = 0] = all.toSorted((a, b) => b - a);
    return best >= ALIKE && best - next >= CLEARLY
      ? all.indexOf(best)
      : undefined;
  };
  const out = new Map<number, number>();
  for (const [i, row] of scores.entries()) {
    const f = clear(row);
    if (f !== undefined && clear(scores.map((l) => l[f] ?? 0)) === i)
      out.set(i, f);
  }
  return out;
}

/** A comment file, and the commit that added it where git has one. */
interface Placed {
  readonly row: ImportRecord.ListedRow;
  readonly sha: string | null;
  readonly name: string;
  readonly at: number | null;
}

/**
 * Each comment file with the commit that added it: the record's, or where it has none, the oldest in
 * the file's own history. `commits` gains what's read.
 */
async function place(
  context: Repo.Context,
  tip: string,
  commits: Map<string, CodeEngineCommit>,
  rows: readonly ImportRecord.ListedRow[],
): Promise<Placed[]> {
  const known = rows.map(
    (row) => [row, ...commentCommit(commits, row)] as const,
  );
  const own = new Map(
    await Promise.all(
      known
        .filter(([, sha]) => sha === null)
        .slice(0, MAX_LOST)
        .map(async ([row]) => {
          const added = (await historyOf(context, tip, row.path)).at(-1);
          if (added !== undefined) commits.set(added.oid, added);
          return [row.path, added?.oid ?? null] as const;
        }),
    ),
  );
  return known.map(([row, sha, name]) => {
    const by = sha ?? own.get(row.path) ?? null;
    const at = (by === null ? undefined : commits.get(by))?.author.at;
    return { row, sha: by, name, at: at ?? row.added_at };
  });
}

/**
 * What an imported issue lacks of its file, added to it (the last pass, before the files go):
 * - comment files added since, as comments, and text added to the file, as its writer's comment;
 * - the front matter's changes since, each as its commit's event;
 * - where the import found none, the closing, reopening, labels and assignments from before it, by
 *   the commits that made them, and the closing time they give;
 * - the author and time of a comment the import found no commit for, where one file is clearly it.
 *
 * What's from before the import is read once, up to the commit the import stood at (`insertPast`).
 *
 * It only adds. The issue is the one people have used since, so its words, title, state and parent
 * stand wherever they differ from what the import left, and a rewrite of the file's text is never
 * brought in: each is a conflict, answered. Undefined when there was nothing to add. Tells nobody.
 *
 * The commit the import stood at is found in the file's history by its id, or where a history push
 * changed it by its author and time. Bounds: can() 1, the histories ≤ 3 and the comments' 1, theirs
 * one by one MAX_LOST, the texts MAX_TEXTS, the mapping ≤ 4, the authors ≤ 3 and MAX_PUSHERS, the
 * people ≤ 2.
 */
async function update(
  access: Repo.ContextAccess,
  path: string,
  walk: IssuesImportSql.Walk,
  now: number,
): Promise<
  | {
      readonly outcome: "updated";
      readonly conflicts: readonly Issues.ImportConflict[];
    }
  | undefined
> {
  const { context } = access;
  const { sql } = context;
  const { number } = walk;
  const row = ImportRecord.selectListed(sql, path);
  if (row === undefined || row.kind !== "issue" || walk.walked === null)
    return undefined;
  const tip = tipOf(context, row.branch);
  if (tip === walk.tip && !IssuesImportSql.lacksPast(sql, number))
    return undefined;
  const own = await historyOf(context, tip, path);
  let base = own.findIndex((c) => c.oid === walk.walked);
  if (base < 0 && walk.tip !== null) {
    const was = (await historyOf(context, walk.tip, path)).find(
      (c) => c.oid === walk.walked,
    );
    const same =
      was === undefined
        ? null
        : found(
            new Map(own.map((c) => [c.oid, c])),
            null,
            was.author.name,
            was.author.at,
          );
    base = own.findIndex((c) => c.oid === same);
  }
  const last = own[0];
  if (base < 0 || last === undefined)
    return fail(
      409,
      "conflict",
      path + "'s history no longer has where its import stood",
    );
  if (base >= MAX_TEXTS)
    fail(413, "too-large", path + " has changed too often since its import");
  const rows = ImportRecord.selectComments(sql, path, MAX_IMPORT_COMMENTS + 1);
  if (rows.length > MAX_IMPORT_COMMENTS)
    fail(
      413,
      "too-large",
      path + " has more than " + String(MAX_IMPORT_COMMENTS) + " comments",
    );
  const folder =
    rows.length === 0
      ? []
      : await historyOf(context, tip, path.replace(/\.md$/, ""));
  const commits = new Map([...own, ...folder].map((c) => [c.oid, c]));
  const placed = await place(context, tip, commits, rows);

  const grant = await codeGrant(context, null);
  const read = await Promise.all(
    own.slice(0, MAX_TEXTS).map(async (commit) => {
      const r = await context.ports.engine.code<CodeActions["blobs"]["answer"]>(
        grant,
        "blobs",
        { commit: commit.oid, paths: [path] },
      );
      if (!r.ok) return fail(503, "unavailable", "engine: " + r.message);
      const text = r.value.files[0]?.text;
      if (text === undefined || text === null) return undefined;
      const title = titleIn(text);
      return {
        commit,
        title,
        front: RecordText.frontMatter(text).front,
        body: bodyOf(text, title ?? ""),
        since: own.indexOf(commit) < base,
      };
    }),
  );
  // A commit that took the file away says nothing of the issue: its last text is where it stands.
  const texts = read.filter((t) => t !== undefined);
  const oldestFirst = texts.toReversed();
  const mapping = await mappingOf(access, tipOf(context, null));
  const placeholders = await placeholdersOf(context, commits.values(), now);
  const people = await RecordPeople.people(
    context,
    [],
    [...new Set(texts.flatMap((t) => ImportRecord.assigneesOf(t.front)))],
  );
  const keys = ImportRecord.KEYS;
  return AuditActs.byCaller(access, { now }, () => {
    // Read again inside: another call may have brought it in while this one read the engine.
    if (IssuesImportSql.selectWalk(sql, path)?.tip !== walk.tip)
      return { outcome: "updated" as const, conflicts: [] };
    const issue = IssuesOps.mustIssue(access, number);
    const credit = creditor(sql, commits, mapping, placeholders);
    const credited: Credited[] = [];
    const kept = (part: string, c: Credited): void => {
      IssuesImportSql.insertCredit(sql, part, number, c);
      credited.push(c);
    };
    const conflicts: Issues.ImportConflict[] = [];
    const comment = (by: Credited, body: string, at: number): void => {
      const id = IssuesImportSql.insertComment(
        sql,
        number,
        by.actor,
        by.credit !== "ghost" ? "contributor" : "none",
        body,
        at,
      );
      kept("comment/" + String(id), by);
    };

    // Told before any is added here: what a commit added to the file has the same time.
    const fresh = newComments(sql, number, placed);
    // What the import brought of each kind, and what people did here since, as it stands before this.
    const had = IssuesImportSql.selectImportedEvents(sql, number);
    const turned = IssuesImportSql.turnedSince(sql, number);
    const unread = !IssuesImportSql.hasPast(sql, number);
    const past = {
      state: unread && !had.has("closed") && !had.has("reopened"),
      labels: unread && !had.has("labeled") && !had.has("unlabeled"),
      assignees: unread && !had.has("assigned") && !had.has("unassigned"),
    };
    let closed = issue.state === "closed";
    let title = issue.title;
    const labels = new Map(
      issue.labels.map((l) => [l.name.toLowerCase(), l] as const),
    );
    const assignees = new Set(issue.assignees);
    let closing: { readonly at: number; readonly by: Credited } | undefined;

    const closedIn = (front: (typeof texts)[number]["front"]): boolean =>
      list(front[keys.state.key])[0] === keys.state.closed;
    const assigned = (front: (typeof texts)[number]["front"]) =>
      new Set(
        ImportRecord.assigneesOf(front).flatMap((n) => people.account(n) ?? []),
      );
    const whole = own.length <= MAX_TEXTS;
    for (const [i, is] of oldestFirst.entries()) {
      const was = oldestFirst[i - 1];
      // The oldest text read is the file's first only when all were read: it changed nothing otherwise.
      if (was === undefined && !whole) continue;
      const by = credit(is.commit.oid, "");
      const at = is.commit.author.at;
      const { since } = is;
      const events: Issues.EventData[] = [];

      const closes = closedIn(is.front);
      if (closes !== (was !== undefined && closedIn(was.front))) {
        const event: Issues.EventData = closes
          ? {
              event: "closed",
              stateReason: "completed",
              commitOid: is.commit.oid,
              pull: null,
            }
          : { event: "reopened" };
        if (!since) {
          if (past.state) events.push(event);
          if (unread) closing = closes ? { at, by } : undefined;
        } else if (closes !== closed) {
          // Closed or reopened on the issue since: that stands.
          if (turned) conflicts.push({ field: "state", sha: is.commit.oid });
          else {
            IssuesSql.update(sql, {
              number,
              state: closes ? "closed" : "open",
              stateReason: closes ? "completed" : "reopened",
              closedAt: closes ? at : null,
              closedBy: closes ? by.actor : null,
              updatedAt: at,
            });
            closed = closes;
            closing = undefined;
            events.push(event);
          }
        }
      }

      const labelsWere = list(was?.front["labels"]);
      const labelsAre = list(is.front["labels"]);
      for (const name of labelsAre.filter((l) => !labelsWere.includes(l))) {
        if (!since) {
          if (past.labels && was !== undefined)
            events.push({ event: "labeled", label: { name, color: "ededed" } });
          continue;
        }
        if (labels.has(name.toLowerCase())) continue;
        const label = labelOf(context, name, now);
        IssuesSql.insertIssueLabel(sql, number, label.labelId);
        labels.set(name.toLowerCase(), label);
        events.push({ event: "labeled", label: { name, color: label.color } });
      }
      for (const name of labelsWere.filter((l) => !labelsAre.includes(l))) {
        if (!since) {
          if (past.labels)
            events.push({
              event: "unlabeled",
              label: { name, color: "ededed" },
            });
          continue;
        }
        const label = labels.get(name.toLowerCase());
        if (label === undefined) continue;
        IssuesSql.deleteIssueLabel(sql, number, label.labelId);
        labels.delete(name.toLowerCase());
        events.push({
          event: "unlabeled",
          label: { name, color: label.color },
        });
      }

      const assignedWere = assigned(was?.front ?? {});
      const assignedAre = assigned(is.front);
      for (const id of assignedAre) {
        if (assignedWere.has(id)) continue;
        if (since) {
          if (assignees.has(id)) continue;
          IssuesImportSql.insertAssignee(sql, number, id);
          assignees.add(id);
        } else if (!past.assignees) continue;
        events.push({ event: "assigned", assignee: id });
      }
      for (const id of assignedWere) {
        if (assignedAre.has(id)) continue;
        if (since) {
          if (!assignees.has(id)) continue;
          IssuesSql.deleteAssignee(sql, number, id);
          assignees.delete(id);
        } else if (!past.assignees) continue;
        events.push({ event: "unassigned", assignee: id });
      }

      if (since && was !== undefined) {
        if (is.title !== null && is.title !== was.title && is.title !== title) {
          if (title === was.title) {
            IssuesSql.update(sql, { number, title: is.title, updatedAt: at });
            events.push({ event: "renamed", from: title, to: is.title });
            ({ title } = is);
          } else conflicts.push({ field: "title", sha: is.commit.oid });
        }
        if (is.body !== was.body) {
          const added = linesAdded(was.body, is.body);
          if (added === undefined)
            conflicts.push({ field: "body", sha: is.commit.oid });
          else if (added !== "") comment(by, added, at);
        }
      }
      for (const data of events) {
        const id = IssuesSql.insertEvent(
          sql,
          number,
          by.credit !== "ghost" ? by.actor : null,
          data,
          at,
        );
        kept("event/" + String(id), by);
      }
    }

    // Its closing time, where the import had only its opening's to give.
    if (
      closing !== undefined &&
      closed &&
      !turned &&
      issue.closedAt === issue.createdAt
    )
      IssuesImportSql.updateClosing(sql, number, closing.at, closing.by.actor);

    const atBase = oldestFirst.find((t) => t.commit === own[base]);
    const parentKey = (front: (typeof texts)[number]["front"]) =>
      list(front[keys.parent])[0];
    if (
      atBase !== undefined &&
      parentKey(atBase.front) !== parentKey(texts[0]?.front ?? {})
    ) {
      const parent =
        row.parent === null
          ? undefined
          : IssuesImportSql.selectPathNumber(sql, row.parent)?.number;
      if (parent !== undefined && issue.parent === null)
        IssuesSql.setParent(
          sql,
          number,
          parent,
          IssuesImportSql.nextSubPosition(sql, parent),
        );
      else if (parent !== (issue.parent ?? undefined))
        conflicts.push({ field: "parent", sha: last.oid });
    }

    // A comment the import found no commit for, and the file that's clearly it.
    const lost = IssuesImportSql.selectLost(sql, number);
    const inFolder = path.replace(/\.md$/, "/comment.md");
    const same = sameComments(
      lost.map((l) => l.body),
      fresh.files.map((c) =>
        linked(context, path, linked(context, inFolder, c.row.body)),
      ),
    );
    const matched = new Set<Placed>();
    for (const [l, f] of same) {
      const [was, file] = [lost[l], fresh.files[f]];
      // A file with no commit is weighed with the rest, so its comment goes to no other file.
      if (was === undefined || file === undefined || file.sha === null)
        continue;
      if (file.at === null) continue;
      matched.add(file);
      const by = credit(file.sha, file.name);
      const part = "comment/" + String(was.id);
      IssuesImportSql.recredit(sql, number, part, by.actor, by);
      IssuesImportSql.updateCommentTime(sql, was.id, file.at);
      credited.push(by);
    }
    // A file that may be a comment it has already, or one deleted here, isn't added: it's answered.
    const unsure = matched.size < lost.length;
    for (const c of fresh.files.filter((f) => !matched.has(f)))
      if (
        c.sha === null ||
        c.at === null ||
        fresh.gone ||
        (unsure && c.at <= walk.at)
      )
        conflicts.push({ field: "comment", sha: c.sha ?? last.oid });
      else comment(credit(c.sha, c.name), c.row.body, c.at);

    if (unread)
      IssuesImportSql.insertPast(sql, number, own[base]?.oid ?? last.oid);
    IssuesImportSql.updateTip(sql, number, last.oid, tip);
    if (credited.length === 0 && conflicts.length === 0) return undefined;
    audit(access, number, "updated", last.oid, mapping, credited, conflicts);
    return { outcome: "updated" as const, conflicts };
  });
}

/**
 * The comment files of an imported issue it has no comment from: each comment it has is one file's, by
 * the commit that added it, or by its time where a history push changed that. `gone` says a comment
 * was deleted for good here and no file was found to be it.
 */
function newComments(
  sql: Repo.Context["sql"],
  number: number,
  placed: readonly Placed[],
): { readonly files: readonly Placed[]; readonly gone: boolean } {
  let had = IssuesImportSql.selectStoredCredits(sql, number).filter(
    (c) => c.part.startsWith("comment/") && c.sha !== null,
  );
  const without = (
    files: readonly Placed[],
    is: (c: IssuesImportSql.StoredCredit, file: Placed) => boolean,
  ): readonly Placed[] =>
    files.filter((file) => {
      const one = had.find((c) => is(c, file));
      had = had.filter((c) => c !== one);
      return one === undefined;
    });
  const bySha = without(placed, (c, file) => c.sha === file.sha);
  const files = without(bySha, (c, file) => c.at !== null && c.at === file.at);
  return { files, gone: had.some((c) => c.at === null) };
}

/** The repository's label `name`, made when it has none. */
const labelOf = (
  context: Repo.Context,
  name: string,
  now: number,
): Issues.LabelVal =>
  IssuesSql.selectLabelByName(context.sql, context.entity.repoId, name) ??
  IssuesSql.insertLabel(
    context.sql,
    context.entity.repoId,
    { name, color: "ededed", description: null },
    now,
  );

/**
 * An import done, credited again by the same rules from the same pinned commit (product-head,
 * rev-auth): what a fresh import would credit each part now, with the mapping as it stands. Only who
 * each part is credited to changes, its actor and its credit row; never a number, a body, a part or
 * its order, and nothing at all when every credit is as it was. Each change is in the audit entry,
 * before and after. Bounds: can() 1, the file's history 1 and its comments' 1, the mapping ≤ 4,
 * placeholders 1: 8 subrequests.
 */
async function again(
  access: Repo.ContextAccess,
  path: string,
  walk: IssuesImportSql.Walk,
  now: number,
): Promise<"done" | "recredited"> {
  const { context } = access;
  const { sql } = context;
  const stored = IssuesImportSql.selectStoredCredits(sql, walk.number);
  const tip = walk.tip ?? tipOf(context, null);
  const own = await historyOf(context, tip, path);
  const folder = stored.some((c) => c.part.startsWith("comment/"))
    ? await historyOf(context, tip, path.replace(/\.md$/, ""))
    : [];
  const commits = new Map<string, CodeEngineCommit>();
  for (const c of [...own, ...folder]) commits.set(c.oid, c);
  const mapping = await mappingOf(access, tipOf(context, null));
  const placeholders = await placeholdersOf(context, commits.values(), walk.at);
  return AuditActs.byCaller(access, { now }, () => {
    const credit = creditor(sql, commits, mapping, placeholders);
    const changes: {
      readonly part: string;
      readonly before: IssuesImportSql.StoredCredit;
      readonly after: Credited;
    }[] = [];
    let closer:
      | { readonly id: number; readonly by: Credited; readonly was: number }
      | undefined;
    // Read again inside: another call may have credited it while this one read the engine.
    for (const was of IssuesImportSql.selectStoredCredits(sql, walk.number)) {
      // A comment's commit a history push replaced is found as the import finds it.
      const name = whoOf(was.source);
      const sha = was.part.startsWith("comment/")
        ? found(commits, was.sha, name, was.at)
        : was.sha;
      const by = credit(sha, sha === null || !commits.has(sha) ? name : "");
      // The record's signer never stands as a ghost's identity, only its name; another part's
      // commit gone from the walk keeps the credit row's own.
      const is =
        sha === null || commits.has(sha)
          ? by
          : {
              ...by,
              sha: was.sha,
              source: was.part.startsWith("comment/") ? name : was.source,
            };
      const someone = is.credit !== "ghost" ? is.actor.accountId : null;
      // Ghost is account 0 on an issue or comment, none on an event or version: either is nobody.
      const held = was.accountId === 0 ? null : was.accountId;
      if (was.event === "closed") {
        const id = Number(was.part.slice("event/".length));
        if (closer === undefined || id > closer.id)
          closer = { id, by: is, was: held ?? 0 };
      }
      if (
        is.credit === was.credit &&
        is.sha === was.sha &&
        is.source === was.source &&
        is.mappedIn === was.mappedIn &&
        someone === held
      )
        continue;
      // A part someone is credited with never becomes nobody's: a commit whose id changed, or whose
      // push was recorded again, is no reason to doubt it.
      if (held !== null && is.credit === "ghost") continue;
      IssuesImportSql.recredit(sql, walk.number, was.part, is.actor, is);
      changes.push({ part: was.part, before: was, after: is });
    }
    if (changes.length === 0) return "done";
    // Who closed it, only while its latest close is that imported one and still names who the import
    // said: a close since (a native act) is never moved (projects-ux, rev-auth).
    if (closer !== undefined && changes.some((c) => c.after === closer.by))
      IssuesImportSql.setClosedBy(
        sql,
        walk.number,
        closer.id,
        closer.was,
        closer.by.actor,
      );
    AuditSql.entry(sql, {
      what: "import",
      who: null,
      on: { kind: "repository", id: context.entity.repoId },
      before: {
        number: walk.number,
        credits: changes.map((c) => ({
          part: c.part,
          credit: c.before.credit,
          account: c.before.accountId,
          sha: c.before.sha,
        })),
      },
      after: {
        number: walk.number,
        step: "recredited",
        mapping: mapping?.sha ?? null,
        mappedBy: mapping?.by ?? null,
        mappedBefore: mapping?.cutoff ?? null,
        credits: changes.map((c) => ({
          part: c.part,
          credit: c.after.credit,
          account: c.after.credit !== "ghost" ? c.after.actor.accountId : null,
          sha: c.after.sha,
        })),
      },
    });
    return "recredited";
  });
}

/**
 * The import's entry in the repository's audit log, in the transaction that wrote it: the issue, the
 * commit it took (the file's opening, or the walk's next), the identity mapping it relied on and who
 * committed that, and how many parts it credited each way. Ids and commits only, never the file's
 * path or an identity's words.
 */
function audit(
  access: Repo.ContextAccess,
  number: number,
  step: "made" | "walked" | "updated",
  sha: string,
  mapping: Mapping | undefined,
  credited: readonly Credited[],
  conflicts: readonly Issues.ImportConflict[] = [],
): void {
  const count = (k: IssuesImportSql.Credit) =>
    credited.filter((c) => c.credit === k).length;
  AuditSql.entry(access.context.sql, {
    what: "import",
    who: null,
    on: { kind: "repository", id: access.context.entity.repoId },
    before: null,
    after: {
      number,
      step,
      sha,
      mapping: mapping?.sha ?? null,
      mappedBy: mapping?.by ?? null,
      mappedBefore: mapping?.cutoff ?? null,
      credits: {
        push: count("push"),
        mapped: count("mapped"),
        placeholder: count("placeholder"),
        ghost: count("ghost"),
      },
      ...(conflicts.length === 0
        ? {}
        : { conflicts: conflicts.map((c) => c.field) }),
    },
  });
}

export type { Imported };
export { MAX_IMPORT_COMMITS, MAX_IMPORT_COMMENTS, bodyOf, importIssue };
