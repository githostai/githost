// A repository's record page (docs/api/projects.md, the record summary): where a program's
// repository stands, from its own files. The Repo object computes it (repo/record-ops.ts); this is
// its answer as the fronts give it, snake_case as the gateway's, with logins for the commits'
// authors (one directory batch, at most MAX_LOOKUP of them; past that an author keeps only its git
// name). api's GET /api/repos/:owner/:repo/record and mcp's `record` tool answer it alike.
import {
  MAX_LOOKUP,
  namedByIds,
  repoByName,
  type Named,
} from "@githost/directory/read";
import { iso } from "@githost/github-shapes/time";
import { HttpError } from "@githost/lib/http-error";
import type * as Record_ from "@githost/repo/record";
import * as RecordClient from "@githost/repo/record-client";
import type { Deps } from "./deps.ts";
import { notFound, signedIn } from "./names.ts";

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const BOUNDS = {
  getRecord: 3,
  getProjects: 3,
  createProject: 2,
} as const;

/** An id's login, else its id as text (an account the directory no longer has). */
function loginOf(named: Named, id: number | null): string | null {
  if (id === null) return null;
  return (
    named.accounts.get(id)?.login ?? named.agents.get(id)?.login ?? String(id)
  );
}

/** The account ids a summary names: its commits' authors, its projects' authors. */
export function authorIds(s: Record_.Summary): number[] {
  const ids: number[] = [];
  const add = (c: Record_.Commit | null): void => {
    if (c !== null && c.author.accountId !== null) ids.push(c.author.accountId);
  };
  const project = (p: Record_.Project): void => {
    ids.push(...projectIds(p));
  };
  add(s.status?.last ?? null);
  if (s.project !== null) project(s.project);
  for (const p of s.projects) project(p);
  for (const n of s.notes) add(n.last);
  for (const b of s.branches) add(b.last);
  for (const a of s.activity) add(a);
  for (const a of s.projectActivity) add(a);
  return [...new Set(ids)].slice(0, MAX_LOOKUP);
}

/** A project as a page or list gives it: its facts, its branch, and how many projects are below. */
function projectShape(
  p: Record_.ProjectPage,
  who: (w: Record_.Who) => { login: string | null; name: string },
) {
  const commit = (c: Record_.Commit) => ({
    sha: c.sha,
    subject: c.subject,
    date: iso(c.at),
    author: who(c.author),
    ...(c.merge === true ? { merge: true } : {}),
  });
  return {
    path: p.path,
    name: p.name,
    parent: p.parent,
    status_path: p.statusPath,
    status_line: p.statusLine,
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
            ahead_capped: p.branch.aheadCapped,
            behind_capped: p.branch.behindCapped,
            last: commit(p.branch.last),
            status_line: p.branch.statusLine,
          },
    below: p.below,
  };
}

/** The account ids a project names: its last commit's, its branch's and its authors. */
function projectIds(p: Record_.Project): number[] {
  const ids: number[] = [];
  for (const c of [p.last, p.branch?.last ?? null])
    if (c !== null && c.author.accountId !== null) ids.push(c.author.accountId);
  for (const a of p.authors) if (a.accountId !== null) ids.push(a.accountId);
  return ids;
}

/** A record page as the tool answers it; `brief`, the top of it (the gateway's briefOf). */
export function recordShape(
  s: Record_.Summary,
  named: Named,
  page: string,
  brief: boolean,
): Readonly<Record<string, unknown>> {
  const who = (w: Record_.Who) => ({
    login: loginOf(named, w.accountId),
    name: w.name,
  });
  const commit = (c: Record_.Commit) => ({
    sha: c.sha,
    subject: c.subject,
    date: iso(c.at),
    author: who(c.author),
    ...(c.merge === true ? { merge: true } : {}),
  });
  const last = (c: Record_.Commit | null) => (c === null ? null : commit(c));
  const activity = (a: Record_.Activity) => ({
    ...commit(a),
    branch: a.branch,
    project: a.project,
  });
  const project = (p: Record_.ProjectPage) => projectShape(p, who);
  const slim = (p: Record_.ProjectPage) => ({
    path: p.path,
    name: p.name,
    status_line: p.statusLine,
    last: p.last === null ? null : iso(p.last.at),
    branch:
      p.branch === null
        ? null
        : {
            name: p.branch.name,
            ahead: p.branch.ahead,
            behind: p.branch.behind,
          },
    below: p.below,
  });
  if (brief)
    return {
      brief: true,
      config: s.config,
      config_error: s.configError,
      pending: s.pending,
      computed_at: iso(s.computedAt),
      built_from: s.builtFrom,
      project: s.project === null ? null : slim(s.project),
      status:
        s.status === null
          ? null
          : { path: s.status.path, branch: s.status.branch },
      plan: s.plan,
      projects: s.projects.map(slim),
      projects_total: s.projectsTotal,
      page,
    };
  const root = s.project === null || s.project.path === "";
  return {
    config: s.config,
    config_error: s.configError,
    config_warnings: s.configWarnings,
    ref: s.ref,
    built_from: s.builtFrom,
    computed_at: iso(s.computedAt),
    pending: s.pending,
    project: s.project === null ? null : project(s.project),
    status:
      s.status === null
        ? null
        : {
            path: s.status.path,
            branch: s.status.branch,
            markdown: s.status.markdown,
            html: s.status.html,
            truncated: s.status.truncated,
            too_large: s.status.tooLarge,
            last: last(s.status.last),
          },
    plan: s.plan,
    projects: s.projects.map(project),
    projects_total: s.projectsTotal,
    projects_truncated: s.projectsTruncated,
    notes: s.notes.map((n) => ({
      path: n.path,
      project: n.project,
      heading: n.heading,
      last: commit(n.last),
    })),
    branches: s.branches.map((b) => ({
      name: b.name,
      sha: b.sha,
      ahead: b.ahead,
      behind: b.behind,
      capped: b.capped,
      ahead_capped: b.aheadCapped,
      behind_capped: b.behindCapped,
      last: commit(b.last),
    })),
    branches_total: s.branchesTotal,
    branches_truncated: s.branchesTruncated,
    activity: (root ? s.activity : s.projectActivity).map(activity),
    activity_more: s.activityMore,
    page,
  };
}

/**
 * `GET /api/repos/:owner/:repo/record?project=&brief=`: the root's page, or `project`'s, `brief` its
 * top. The page's URL is `page` under the repository. 3 calls: the repository, the summary, the names.
 */
export async function getRecord(
  deps: Deps,
  owner: string,
  name: string,
  project: string,
  brief: boolean,
): Promise<Readonly<Record<string, unknown>>> {
  const repo = await repoByName(deps.directory, owner, name);
  if (repo === undefined) throw notFound();
  const summary = await RecordClient.readRecord(deps.collab, repo.id, project);
  const named = await namedByIds(deps.directory, authorIds(summary));
  return recordShape(summary, named, pageOf(deps.origin, repo, project), brief);
}

/**
 * A record page's URL, as the web has it (its lib/record.ts recordPath): the root's is the
 * repository's Overview, a project folder's /projects/<its path>.
 */
export function pageOf(
  origin: string,
  repo: { readonly owner: string; readonly name: string },
  project: string,
): string {
  const at = origin + "/" + repo.owner + "/" + repo.name;
  return project === ""
    ? at
    : at + "/projects/" + project.split("/").map(encodeURIComponent).join("/");
}

/**
 * `GET /api/repos/:owner/:repo/projects`: with `path` (`""` the root), that project's page, the
 * record page without the root's branches (the gateway's readProject); without it, the projects at
 * and below `under`, a page of PROJECTS_PAGE in path order after `after`. 3 calls: the repository,
 * the Repo's read, the names.
 */
export async function getProjects(
  deps: Deps,
  owner: string,
  name: string,
  q: {
    readonly path: string | null;
    readonly under: string;
    readonly after: string | null;
  },
): Promise<Readonly<Record<string, unknown>>> {
  const repo = await repoByName(deps.directory, owner, name);
  if (repo === undefined) throw notFound();
  if (q.path !== null) {
    const summary = await RecordClient.readRecord(deps.collab, repo.id, q.path);
    const named = await namedByIds(deps.directory, authorIds(summary));
    const {
      branches: _branches,
      branches_total: _total,
      branches_truncated: _truncated,
      ...page
    } = recordShape(summary, named, pageOf(deps.origin, repo, q.path), false);
    return page;
  }
  const list = await RecordClient.listProjects(
    deps.collab,
    repo.id,
    q.under,
    q.after,
  );
  const named = await namedByIds(
    deps.directory,
    [...new Set(list.projects.flatMap(projectIds))].slice(0, MAX_LOOKUP),
  );
  const who = (w: Record_.Who) => ({
    login: loginOf(named, w.accountId),
    name: w.name,
  });
  return {
    projects: list.projects.map((p) => projectShape(p, who)),
    next: list.next,
    truncated: list.truncated,
    pending: list.pending,
  };
}

/**
 * `POST /api/repos/:owner/:repo/projects` `{name, parent?}`: a new project, its status file one
 * commit by the caller on the default branch (the Repo object decides, as for any commit). 201
 * `{path, commit}`. 2 calls: the repository, the commit.
 */
export async function createProject(
  deps: Deps,
  owner: string,
  name: string,
  body: Readonly<Record<string, unknown>>,
): Promise<Record_.ProjectMade> {
  signedIn(deps);
  const project = body["name"];
  const parent = body["parent"] ?? "";
  if (typeof project !== "string")
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "name must be a project's name",
    });
  if (typeof parent !== "string")
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "parent must be a folder's path",
    });
  const repo = await repoByName(deps.directory, owner, name);
  if (repo === undefined) throw notFound();
  return RecordClient.createProject(deps.collab, repo.id, {
    name: project,
    parent,
  });
}
