// The record aspect's work: keeping what a repository says about itself (its status and plan, its
// project folders, their work and its branches) current with its branches, and reading it.
//
// A branch update (RefsOps' one door) arms record/compute COMPUTE_DELAY_MS later, coalesced by a
// mark. A compute makes one engine call (the record pass), and at most two directory reads (the
// owner's login for the status documents' links, then authors' logins), and stores the summary and
// the projects in one transaction: cost 3, whatever the repository's size.
import type { SqlStorage } from "@cloudflare/workers-types";
import type {
  CodeActions,
  CodeRecordAnswer,
  CodeRecordCommit,
  CodeRecordPlaces,
  CodeRecordProject,
} from "@githost/engine/contract";
import { isAgentId } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { codeGrant } from "../code/code-ops.ts";
import type * as Repo from "../repo/repo.ts";
import {
  configOf,
  rolesOf,
  settingWarnings,
  transcriptDaysOf,
} from "./record-config.ts";
import * as RecordPeople from "./record-people.ts";
import * as RecordProjects from "./record-projects.ts";
import * as RecordSql from "./record-sql.ts";
import * as RecordTips from "./record-tips.ts";
import * as Record_ from "./record.ts";

const HEADS = "refs/heads/";
/** An armed mark older than this may have lost its message: arming again looks for it. */
const ARM_STALE_MS = 60_000;

type Who = (a: RecordPeople.GitAuthor) => Record_.Who;

// ---- keeping it current ----

/**
 * Arm record/compute at `due` unless one is armed. Past ARM_STALE_MS its message was lost, or waits
 * in a queue that's behind: ensure tells which, and queues another only for one that's gone.
 */
function arm(sql: SqlStorage, due: number, now: number): void {
  const armed = RecordSql.metaGet(sql, "armed");
  if (armed !== undefined && Number(armed) > now - ARM_STALE_MS) return;
  RecordSql.metaSet(sql, "armed", String(due));
  QueueSql.ensure(
    sql,
    { type: "record/compute" },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: due },
  );
}

/**
 * The tips a pass reads (record-tips.ts), and how many branches there are: the default branch, the
 * branch of each project the last pass found, by the config's pattern, and those moved last.
 */
function currentTips(
  context: Repo.Context,
): ReturnType<typeof RecordTips.current> {
  const { sql } = context;
  const row = RecordSql.selectSummary(sql);
  const pattern =
    row === undefined
      ? null
      : ((JSON.parse(row.body) as Record_.Stored | null)?.config.branch ??
        null);
  const projects =
    pattern === null
      ? []
      : (placesKept(sql)?.projects ?? [])
          .filter((p) => p !== "")
          .map(
            (p) =>
              HEADS +
              pattern.replace("{name}", p.slice(p.lastIndexOf("/") + 1)),
          );
  return RecordTips.current(sql, [
    HEADS + context.entity.defaultBranch,
    ...projects,
  ]);
}

/** Branches moved (`moves`; RefsOps.applyRefs, inside its transaction): keeps their tips and arms a compute. */
function refsMoved(
  access: Repo.ContextAccess,
  now: number,
  moves: readonly RecordTips.Move[],
): void {
  const { sql } = access.context;
  RecordTips.moved(sql, moves);
  arm(sql, now + Record_.COMPUTE_DELAY_MS, now);
}

/**
 * Where a status document's relative links go, as a README's (web's readmeLinks): the blob, tree
 * and raw pages at `{ref}` (the engine fills it with the document's branch) and `{path}`. Paths
 * from the site's root, so no origin is stored. The owner's login is read once per pass; a later
 * rename still resolves (an old name redirects). Null when the owner isn't found: rendered without
 * links resolved rather than with wrong ones.
 */
async function statusLinks(
  directory: Repo.Ports["directory"],
  entity: Repo.Val,
): Promise<{ blob: string; tree: string; raw: string } | null> {
  const owner = (await directory.logins([entity.ownerId])).get(entity.ownerId);
  if (owner === undefined) return null;
  const page =
    "/" + encodeURIComponent(owner) + "/" + encodeURIComponent(entity.name);
  const at = "?ref={ref}&path={path}";
  return {
    blob: page + "/blob" + at,
    tree: page + "/tree" + at,
    raw: page + "/raw" + at,
  };
}

/** The places the last pass found, sent back so the engine detects again only when they changed. */
function placesKept(sql: SqlStorage): CodeRecordPlaces | null {
  if (RecordSql.selectSummary(sql) === undefined) return null;
  const v = RecordSql.metaGet(sql, "places");
  return v === undefined ? null : (JSON.parse(v) as CodeRecordPlaces);
}

/** Every author email in an answer. */
function emailsOf(raw: Extract<CodeRecordAnswer, { githost: true }>): string[] {
  const commits = [
    raw.status?.last,
    ...raw.projects.flatMap((p) => [
      p.last,
      p.branch?.last,
      p.status?.last,
      ...p.activity,
    ]),
    ...raw.notes.map((n) => n.last),
    ...raw.branches.map((b) => b.last),
    ...raw.activity,
  ];
  return [
    ...commits.flatMap((c) => c?.author.email ?? []),
    ...raw.projects.flatMap((p) => p.authors.map((a) => a.email)),
  ];
}

function commitOf(c: CodeRecordCommit, who: Who): Record_.Commit {
  return {
    sha: c.sha,
    subject: c.subject,
    at: c.at,
    author: who(c.author),
    ...(c.merge === true ? { merge: true as const } : {}),
  };
}

function docOf(
  d: NonNullable<CodeRecordProject["status"]>,
  who: Who,
): Record_.Doc {
  return {
    path: d.path,
    branch: d.branch,
    markdown: d.markdown,
    html: d.html ?? null,
    truncated: d.truncated,
    tooLarge: d.too_large ?? null,
    last: d.last === null ? null : commitOf(d.last, who),
  };
}

/** The summary and projects one full answer stores. */
function shape(
  raw: Extract<CodeRecordAnswer, { githost: true }>,
  who: Who,
  branchesTotal: number,
): { body: Record_.Stored; projects: RecordSql.StoredProject[] } {
  const parsed = raw.config.parsed;
  const commit = (c: CodeRecordCommit): Record_.Commit => commitOf(c, who);
  const activity = (
    a: CodeRecordCommit & { branch: string; project: string },
  ): Record_.Activity => ({
    ...commit(a),
    branch: a.branch,
    project: a.project,
  });
  const top = (p: string | null): string | null => (p === "" ? null : p);
  return {
    body: {
      config: configOf(parsed),
      transcriptDays: transcriptDaysOf(parsed),
      roles: rolesOf(parsed),
      ref: raw.ref,
      builtFrom: raw.built_from,
      configError: "error" in parsed ? parsed.error : null,
      configWarnings:
        "error" in parsed
          ? []
          : [...parsed.warnings, ...settingWarnings(parsed)],
      status: raw.status === null ? null : docOf(raw.status, who),
      plan: raw.plan,
      projectsTruncated: raw.projects_truncated,
      notes: raw.notes.map((n) => ({
        path: n.path,
        project: top(n.project),
        heading: n.heading,
        last: commit(n.last),
      })),
      branches: raw.branches.map((b) => ({
        name: b.name,
        sha: b.sha,
        ahead: b.ahead,
        behind: b.behind,
        capped: b.capped,
        aheadCapped: b.ahead_capped,
        behindCapped: b.behind_capped,
        last: commit(b.last),
      })),
      branchesTotal,
      activity: raw.activity.map(activity),
    },
    projects: raw.projects.map((p) => ({
      project: {
        path: p.path,
        name: p.name,
        title: RecordProjects.titleOf(p.name, p.heading),
        // Null for the root only, "" for a top project.
        parent: p.path === "" ? null : (p.parent ?? ""),
        statusPath: p.status_path,
        statusLine: p.status_line,
        plan: p.plan,
        last: p.last === null ? null : commit(p.last),
        authors: p.authors.map(who),
        branch:
          p.branch === null
            ? null
            : {
                name: p.branch.name,
                sha: p.branch.sha,
                ahead: p.branch.ahead,
                behind: p.branch.behind,
                capped: p.branch.capped,
                aheadCapped: p.branch.ahead_capped,
                behindCapped: p.branch.behind_capped,
                last: commit(p.branch.last),
                statusLine: p.branch.status_line,
              },
      },
      doc: p.status === null ? null : docOf(p.status, who),
      activity: p.activity.map(activity),
    })),
  };
}

/** How long a write waits to be read into the record before it answers anyway (settle). */
const SETTLE_MS = 3_000;

/**
 * githost's own commit to the default branch, read into the record before the write answers: the
 * pass the commit armed, run now (compute's engine 1, directory ≤ 2), so whoever wrote a status
 * reads it back at once. A failure leaves it to the armed pass, as a push's: the commit has landed either way.
 *
 * Waited on for SETTLE_MS at most: past it the write answers, and the pass runs on (its engine call
 * under the port's deadline), or the armed one does it. On a warm engine the pass takes well under a
 * second; on a cold or stuck one, waiting on it held every commit to program's default branch until
 * its caller gave up (githost.ai, 2026-12-16), though the commit had landed.
 */
async function settle(access: Repo.ContextAccess, now: number): Promise<void> {
  const pass = compute(access, now).then(
    () => true,
    (e: unknown) => {
      console.warn(
        "record: reading a write at once failed, left to the pass",
        e,
      );
      return true;
    },
  );
  const late = Promise.withResolvers<false>();
  const timer = setTimeout(() => {
    late.resolve(false);
  }, SETTLE_MS);
  const done = await Promise.race([pass, late.promise]);
  clearTimeout(timer);
  if (!done)
    console.warn(
      `record: reading a write at once took over ${String(SETTLE_MS)} ms; answered, the pass runs on`,
    );
}

/** What the engine read at `tips`; null when it refused (logged: the next push asks again). */
async function ask(
  context: Repo.Context,
  tips: readonly RecordTips.Tip[],
): Promise<CodeRecordAnswer | null> {
  const answer = await context.ports.engine.code<
    CodeActions["record"]["answer"]
  >(await codeGrant(context, null), "record", {
    head: HEADS + context.entity.defaultBranch,
    tips: [...tips],
    places: placesKept(context.sql),
    links: await statusLinks(context.ports.directory, context.entity),
  } satisfies CodeActions["record"]["params"]);
  if (answer.ok) return answer.value;
  if (answer.status >= 500)
    throw new Error(
      `record/compute: the engine failed (${String(answer.status)}): ${answer.message}`,
    );
  console.info(`record/compute: refused: ${answer.message}`);
  return null;
}

/**
 * record/compute: one pass. Engine 1, directory ≤ 2. A refusal is logged and stored as nothing; a
 * transient failure throws, and the next ref update arms another. Arms the next pass when the refs
 * moved meanwhile.
 */
async function compute(access: Repo.ContextAccess, now: number): Promise<void> {
  const { context } = access;
  const { sql } = context;
  RecordSql.metaSet(sql, "armed", undefined);
  const g = RecordTips.generation(sql);
  const { tips, total } = currentTips(context);
  let raw: Extract<CodeRecordAnswer, { githost: true }> | null = null;
  if (tips.length > 0) {
    const answer = await ask(context, tips);
    if (answer === null) return;
    if (answer.githost === true) raw = answer;
  }
  const emails = raw === null ? [] : emailsOf(raw);
  const { who } = await RecordPeople.people(context, emails);
  const workers = new Set(
    emails.flatMap((email) => {
      const { accountId } = who({ name: "", email });
      return accountId !== null && isAgentId(accountId) ? [accountId] : [];
    }),
  );
  context.storage.transactionSync(() => {
    // The input gate opens across the awaits, so a write's settle and the armed pass can both be
    // out at once: one that read older branches than what's stored has nothing to add.
    if ((RecordSql.selectSummary(sql)?.gen ?? 0) > g) return;
    RecordSql.putWorkers(sql, [...workers], now);
    if (raw === null) {
      // No branches, or no default branch: nothing to read. Kept as a row, so a read isn't pending.
      RecordSql.putSummary(sql, false, null, g, now);
      RecordSql.replaceProjects(sql, []);
      RecordSql.metaSet(sql, "places", undefined);
    } else {
      const { body, projects: found } = shape(raw, who, total);
      RecordSql.putSummary(sql, true, body, g, now);
      RecordSql.replaceProjects(sql, found);
      RecordSql.metaSet(sql, "places", JSON.stringify(raw.places));
    }
    // Read again: the refs may have moved, and a project this pass found may have a branch that
    // moved too long ago to be sent.
    if (
      RecordTips.generation(sql) !== g ||
      JSON.stringify(tips) !== JSON.stringify(currentTips(context).tips)
    )
      arm(sql, now, now);
  });
}

// ---- reads ----

/** Newest first, each commit once (a commit on two projects' branches counts once). */
function newestOnce(activity: readonly Record_.Activity[]): Record_.Activity[] {
  const seen = new Set<string>();
  const out: Record_.Activity[] = [];
  for (const a of [...activity].sort((x, y) => y.at - x.at)) {
    if (seen.has(a.sha)) continue;
    seen.add(a.sha);
    out.push(a);
  }
  return out;
}

/** What a pass read of `.githost/config` before any pass: nothing yet. */
const NO_CONFIG: Record_.Config = {
  status: [],
  plan: [],
  include: [],
  exclude: [],
  branch: null,
};

/**
 * GET /record/transcripts: how the sessions working toward this repository's goals keep their
 * transcripts, as the last pass read `.githost/config` (a moment after the push that changed it).
 */
function transcripts(access: Repo.ContextAccess): Record_.Transcripts {
  const row = RecordSql.selectSummary(access.context.sql);
  const stored =
    row === undefined ? null : (JSON.parse(row.body) as Record_.Stored | null);
  return {
    days: stored?.transcriptDays ?? null,
    error: stored?.configError ?? null,
  };
}

/** GET /record (?project=): the root's page or a project's. Fixed reads. */
function summary(access: Repo.ContextAccess, project: string): Record_.Summary {
  const { sql } = access.context;
  const row = RecordSql.selectSummary(sql);
  const stored: Record_.Stored | null =
    row === undefined || row.githost === 0
      ? null
      : (JSON.parse(row.body) as Record_.Stored);
  const here = RecordSql.selectProject(sql, project);
  if (project !== "" && here === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: `no project at ${project}`,
    });
  const children = RecordSql.selectChildren(
    sql,
    project,
    Record_.PAGE_PROJECTS,
  );
  const root = project === "";
  const config = stored?.config ?? NO_CONFIG;
  const within = (p: string | null): boolean =>
    root || p === project || (p?.startsWith(project + "/") ?? false);
  const branches = root ? (stored?.branches ?? []) : [];
  const branchesTotal = root ? (stored?.branchesTotal ?? 0) : 0;
  // A project page: its own work and its sub-projects', on any branch.
  const projectActivity = root
    ? []
    : newestOnce([
        ...(here?.activity ?? []),
        ...RecordSql.selectActivityBelow(sql, project),
      ]);
  return {
    pending: row === undefined,
    computedAt: row?.computed_at ?? null,
    config,
    ref: stored?.ref ?? null,
    builtFrom: stored?.builtFrom ?? null,
    configError: stored?.configError ?? null,
    configWarnings: stored?.configWarnings ?? [],
    status: root ? (stored?.status ?? null) : (here?.doc ?? null),
    plan: root ? (stored?.plan ?? null) : (here?.project.plan ?? null),
    projectsTruncated: stored?.projectsTruncated ?? false,
    notes: (stored?.notes ?? []).filter((n) => within(n.project)),
    branches,
    branchesTotal,
    branchesTruncated: branchesTotal > branches.length,
    activity: root ? (stored?.activity ?? []) : [],
    project:
      here === undefined
        ? null
        : { ...here.project, below: RecordSql.countBelow(sql, project) },
    projects: children.items,
    projectsTotal: children.total,
    workers: RecordSql.selectWorkers(sql),
    projectActivity: projectActivity.slice(0, Record_.PAGE_ACTIVITY),
    activityMore: projectActivity.length > Record_.PAGE_ACTIVITY,
  };
}

/** GET /record/projects: a page of the projects at and below `under`. 404 for an unknown `under`. */
function projects(
  access: Repo.ContextAccess,
  under: string,
  after: string | null,
): Record_.ProjectList {
  const { sql } = access.context;
  if (under !== "" && RecordSql.selectProject(sql, under) === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: `no project at ${under}`,
    });
  const rows = RecordSql.selectProjects(
    sql,
    under,
    after,
    Record_.PROJECTS_PAGE + 1,
  );
  const items = rows.slice(0, Record_.PROJECTS_PAGE);
  const row = RecordSql.selectSummary(sql);
  const stored: Record_.Stored | null =
    row === undefined || row.githost === 0
      ? null
      : (JSON.parse(row.body) as Record_.Stored);
  return {
    projects: items,
    next:
      rows.length > Record_.PROJECTS_PAGE ? (items.at(-1)?.path ?? null) : null,
    truncated: stored?.projectsTruncated ?? false,
    workers: RecordSql.selectWorkers(sql),
    pending: row === undefined,
  };
}

export { compute, projects, refsMoved, settle, summary, transcripts };
