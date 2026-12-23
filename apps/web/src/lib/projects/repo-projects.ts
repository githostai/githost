// A repository's Projects tab, read (docs/contributing/projects.md): its linked Projects as
// GitHub's tab lists them, each one click away.
//
// Bounds, in subrequests, past the repository's 2: the caller's standing with the repository's
// owner (1, signed in and not the owner: whether its private Projects show), then the directory's
// page of linked Projects with both counts (1, one batch); for a writer, what Link a project
// offers, those linked already first (1), and for who may make one, the owner's templates (1). At
// most 6; linking or unlinking adds the one write and redirects first. New project makes the Project
// at the owner's Tenant (1) and links it here (1), then redirects to it.

import type { AstroGlobal } from "astro";
import {
  linkChoices,
  listedProjects,
  projectsByIds,
  projectsNamed,
  MAX_PROJECTS_PAGE,
  ownerTemplates,
  type DirectoryProject,
  type LinkChoice,
  type ListPage,
} from "@githost/directory/project-reads";
import { HttpError } from "@githost/lib/http-error";
import * as ProjectItemsClient from "@githost/repo/project-items-client";
import * as ProjectsClient from "@githost/repo/projects-client";
import * as TenantClient from "@githost/repo/tenant";
import { viewerCan } from "../can";
import { failure } from "../collab-forms";
import { cursorAt, type CursorAt } from "../cursor-trail";
import { loadFound } from "../page";
import { repoPage, type FoundRepo } from "../repo/page";
import { projectsPath } from "../format";
import type { Services } from "../services/request";
import { onProject } from "./on-project";
import { onRepo } from "../repo/collab";
import {
  cursorOf,
  field,
  listHref,
  layoutOf,
  listSearch,
  madeHref,
  makeProject,
  PROJECTS_LISTED,
  sortOf,
  templateOf,
  TITLE_MAX,
  visibleTo,
  type ListSearch,
} from "./project-lists";

/** The tab's address for a search (none for the default, `is:open`). */
export const tabHref = (repo: string, text: string): string =>
  listHref(projectsPath(repo), text);

/** The most Projects Link a project offers before its field narrows them. */
export const LINKABLE_LISTED = 30;

export interface RepoProjectsTab {
  readonly name: string;
  readonly found: FoundRepo;
  readonly query: ListSearch;
  readonly at: CursorAt;
  readonly page: ListPage;
  /** For a writer, what Link a project offers: those linked, and the owner's open ones; else undefined. */
  readonly linkable: Linkable | undefined;
  /** The viewer may make Projects for the repository's owner (it, or not outside it): New project. */
  readonly canCreate: boolean;
  /** What New project can start from, for who may make one. */
  readonly templates: readonly DirectoryProject[];
  /** A refused link or New project, said on the page. */
  readonly refused: Refused | undefined;
}

/** A post the tab refused: which, and why in words (with what was typed, for New project). */
export interface Refused {
  readonly op: "link" | "unlink" | "create";
  readonly text: string;
  readonly title: string;
  readonly template: number | undefined;
}

export interface Linkable {
  /** The field's search ("" for none). */
  readonly q: string;
  readonly projects: readonly LinkChoice[];
  /** There are others past these, matching `q`. */
  readonly more: boolean;
}

/** Which private Projects the viewer sees: their own, and the owner's when not outside it. */
export async function seenBy(
  s: Services,
  ownerId: number,
): Promise<{ viewerId: number | undefined; insideOf: number | undefined }> {
  const viewerId = s.viewerId ?? undefined;
  if (viewerId === undefined || viewerId === ownerId)
    return { viewerId, insideOf: undefined };
  const e = await s.env();
  const { standing } = await s.withSeal((on) => {
    s.budget.spend("tenant project standing");
    return TenantClient.standing(
      { TenantDomain: e.TenantDomain, token: on ?? undefined },
      { tenantId: ownerId },
    );
  });
  return { viewerId, insideOf: standing === "outside" ? undefined : ownerId };
}

/** The most Projects New issue adds an issue to: each is a call of its own. */
export const MAX_ADDED_TO = 5;

/**
 * The open Projects linked to a repository that the viewer can see, newest change first, for New
 * issue to offer (at most 2 subrequests: the viewer's standing with its owner, then one batch).
 * Whether they may add to one is the Project's to say, when the issue is added (addOpened).
 */
export async function linkedOpen(
  s: Services,
  repo: { readonly repoId: number; readonly ownerId: number },
  known?: { viewerId: number | undefined; insideOf: number | undefined },
): Promise<readonly DirectoryProject[]> {
  const [dir, seen] = await Promise.all([
    s.directory(),
    known ?? seenBy(s, repo.ownerId),
  ]);
  s.budget.spend("directory repo projects");
  const page = await listedProjects(dir, { repo: repo.repoId }, seen, {
    query: "",
    closed: false,
    first: MAX_PROJECTS_PAGE,
    after: undefined,
  });
  return page.projects;
}

/**
 * The open Projects an issue form adds its issues to (its `projects`, each `owner/number`), of those the
 * viewer can see (2 subrequests: the viewer's standing with the repository's owner, where the caller
 * hasn't asked, then the directory's names; none where it names none). As GitHub does, one the form
 * names that isn't there for them is left out.
 */
export async function namedOpen(
  s: Services,
  repo: { readonly ownerId: number },
  names: readonly string[],
  known?: { viewerId: number | undefined; insideOf: number | undefined },
): Promise<readonly DirectoryProject[]> {
  if (names.length === 0) return [];
  const [dir, seen] = await Promise.all([
    s.directory(),
    known ?? seenBy(s, repo.ownerId),
  ]);
  s.budget.spend("directory projects named");
  const projects = await projectsNamed(
    dir,
    names.map((n) => ({
      owner: n.slice(0, n.indexOf("/")),
      number: Number(n.slice(n.indexOf("/") + 1)),
    })),
  );
  return projects.filter((p) => !p.closed && visibleTo(seen, p));
}

/**
 * Add an issue just opened to the Projects chosen with it (1 subrequest each, MAX_ADDED_TO at
 * most). The issue is open whatever they answer: why each that refused did, in words.
 */
export async function addOpened(
  s: Services,
  projectIds: readonly number[],
  issue: {
    readonly repoId: number;
    readonly full: string;
    readonly number: number;
  },
): Promise<readonly string[]> {
  const at = issue.full.indexOf("/");
  const answers = await Promise.allSettled(
    projectIds.map((id) =>
      onProject(s, "project item add", (a) =>
        ProjectsClient.addItem(a, id, {
          repoId: issue.repoId,
          owner: issue.full.slice(0, at),
          repo: issue.full.slice(at + 1),
          number: issue.number,
        }),
      ),
    ),
  );
  return answers.flatMap((r) =>
    r.status === "rejected" ? [failure(r.reason)] : [],
  );
}

/** The most Projects an issue's sidebar lists: GitHub's issue page shows a handful. */
const IN_LISTED = 25;

/**
 * An issue's Projects for its sidebar (components/collab/SideProjects): those it's in that the viewer
 * can see, each with its Status there, and for who may add it, the repository's open linked ones it
 * isn't in. At most 4 subrequests: the Repo's memberships (1) beside the viewer's standing with the
 * owner (1, signed in and not the owner), then the directory's names (1) beside the linked ones (1).
 * Another owner's private Project shows to that owner alone, as the API's issueProjectItems does.
 */
/** What Save in the sidebar's Projects changed, said back on the page, or why a Project refused. */
export type ProjectsSaved =
  | { readonly done: string }
  | { readonly failed: string };

/**
 * The sidebar's Projects saved (components/collab/SideProjects): the boxes it showed (`listed`, the
 * Projects the issue was in when the page was drawn) against the ones left checked (`project`). A
 * Project newly checked gets the issue; one unchecked loses it. At most MAX_ADDED_TO changes, each
 * the Project's own write, which says why when it refuses; removing first reads where the issue is
 * (1), so the item removed is the one the Repo names, never one the form does. At most 1 + 5.
 */
export async function savedProjects(
  s: Services,
  form: FormData,
  issue: {
    readonly repoId: number;
    readonly full: string;
    readonly number: number;
  },
): Promise<ProjectsSaved> {
  const ids = (name: string): Set<number> =>
    new Set(
      form
        .getAll(name)
        .map(Number)
        .filter((id) => Number.isSafeInteger(id) && id > 0),
    );
  const listed = ids("listed");
  const checked = ids("project");
  const adding = [...checked].filter((id) => !listed.has(id));
  const removing = [...listed].filter((id) => !checked.has(id));
  if (adding.length + removing.length === 0)
    return { done: "Nothing changed." };
  if (adding.length + removing.length > MAX_ADDED_TO)
    return {
      failed: `You can change up to ${String(MAX_ADDED_TO)} projects at a time. Undo some, or save in two goes.`,
    };
  const items =
    removing.length > 0
      ? await onRepo(s, "repo issue projects", (a) =>
          ProjectItemsClient.list(a, issue.repoId, issue.number, {
            first: IN_LISTED,
            after: 0,
          }),
        )
      : { rows: [] };
  const itemOf = new Map(items.rows.map((x) => [x.projectId, x.itemId]));
  const removals = removing.flatMap((id) => {
    const itemId = itemOf.get(id);
    return itemId === undefined ? [] : [{ id, itemId }];
  });
  const [refusedAdd, removed] = await Promise.all([
    adding.length > 0 ? addOpened(s, adding, issue) : Promise.resolve([]),
    Promise.allSettled(
      removals.map((r) =>
        onProject(s, "project item delete", (a) =>
          ProjectsClient.deleteItem(a, r.id, r.itemId),
        ),
      ),
    ),
  ]);
  const refused = [
    ...refusedAdd,
    ...removed.flatMap((r) =>
      r.status === "rejected" ? [failure(r.reason)] : [],
    ),
  ];
  if (refused.length > 0) return { failed: `Not saved: ${refused.join(" ")}` };
  const count = (n: number): string =>
    n === 1 ? "1 project" : `${String(n)} projects`;
  const said = [
    ...(adding.length > 0 ? [`added to ${count(adding.length)}`] : []),
    ...(removing.length > 0 ? [`removed from ${count(removing.length)}`] : []),
  ].join(", ");
  return { done: said.charAt(0).toUpperCase() + said.slice(1) + "." };
}

export async function inOrLinked(
  s: Services,
  repo: { readonly repoId: number; readonly ownerId: number },
  number: number,
  canAdd: boolean,
): Promise<{
  readonly inIt: readonly {
    readonly row: DirectoryProject;
    readonly status: ProjectItemsClient.Listed["status"];
    /** Its item in that Project, for the sidebar's Fields. */
    readonly itemId: number;
  }[];
  readonly could: readonly DirectoryProject[];
}> {
  const [page, seen] = await Promise.all([
    onRepo(s, "repo issue projects", (a) =>
      ProjectItemsClient.list(a, repo.repoId, number, {
        first: IN_LISTED,
        after: 0,
      }),
    ),
    seenBy(s, repo.ownerId),
  ]);
  const dir = await s.directory();
  if (page.rows.length > 0) s.budget.spend("directory projects by id");
  const [rows, linked] = await Promise.all([
    projectsByIds(
      dir,
      page.rows.map((x) => x.projectId),
    ),
    canAdd ? linkedOpen(s, repo, seen) : [],
  ]);
  const sees = (p: DirectoryProject): boolean =>
    p.public ||
    (seen.viewerId !== undefined && p.ownerId === seen.viewerId) ||
    (seen.insideOf !== undefined && p.ownerId === seen.insideOf);
  const inIt = page.rows.flatMap((x) => {
    const row = rows.get(x.projectId);
    return row !== undefined && sees(row)
      ? [{ row, status: x.status, itemId: x.itemId }]
      : [];
  });
  const held = new Set(page.rows.map((x) => x.projectId));
  return { inIt, could: linked.filter((p) => !held.has(p.id)) };
}

/** Link a project's post: the Project linked to this repository, or unlinked (one write), then back here. */
async function linked(
  Astro: AstroGlobal,
  form: FormData,
  found: FoundRepo,
  name: string,
  link: boolean,
): Promise<Response | string> {
  const id = Number(form.get("project"));
  if (!Number.isSafeInteger(id) || id <= 0)
    return `Choose a project to ${link ? "link" : "unlink"}.`;
  try {
    await onProject(Astro.locals.services, "project link repo", (a) =>
      ProjectsClient.linkRepo(a, id, found.repoId, link),
    );
  } catch (e) {
    // A refusal (not the Project's admin, or no such Project) is said; a fault fails the page.
    if (e instanceof HttpError && e.status < 500) return failure(e);
    throw e;
  }
  const title = field(form, "title", 200);
  const did = link ? "Linked" : "Unlinked";
  const done = title !== "" ? `${did} ${title}.` : `${did}.`;
  return Astro.redirect(
    `${projectsPath(name)}?${new URLSearchParams({ done })}`,
    303,
  );
}

/**
 * New project's post: the Project made at the repository owner's Tenant, as createProjectV2 makes
 * it (1), then linked to this repository (1), then the Project's page. A refused make says the
 * viewer can't create here; a made Project that won't link goes back to the tab saying so.
 */
async function created(
  Astro: AstroGlobal,
  form: FormData,
  found: FoundRepo,
  name: string,
): Promise<Response | string> {
  const title = field(form, "title", TITLE_MAX);
  const s = Astro.locals.services;
  // The directory's own name for the owner, from `owner/name` (RepoDetail's `owner` is optional).
  const full = found.detail.name;
  const owner = full.slice(0, full.indexOf("/"));
  const made = await makeProject(
    s,
    { id: found.view.repo.ownerId, login: owner },
    title,
    templateOf(form),
    layoutOf(form),
  );
  if (typeof made === "string") return made;
  try {
    await onProject(s, "project link repo", (a) =>
      ProjectsClient.linkRepo(a, made.id, found.repoId, true),
    );
  } catch (err) {
    if (!(err instanceof HttpError)) throw err;
    const failed =
      err.status >= 500
        ? `Made the project ${title} (#${made.number}), but we can't tell yet whether it's linked to this repository. If ${title} isn't in this list, link it. There's no need to make it again.`
        : `Made ${title} (#${made.number}), but it isn't linked here: ${failure(err)}`;
    return Astro.redirect(
      `${projectsPath(name)}?${new URLSearchParams({ failed })}`,
      303,
    );
  }
  // "Import this repository's items": its Add from a repository, with this one chosen.
  return Astro.redirect(
    madeHref(made, form.get("import") === "here" ? name : undefined),
    303,
  );
}

/**
 * The tab's page, or the response it answers instead: the not-found page, a rename's redirect, or a
 * write's.
 */
export async function repoProjectsTab(
  Astro: AstroGlobal,
  name: string,
): Promise<RepoProjectsTab | Response> {
  const url = Astro.url;
  const post = Astro.request.method === "POST";
  const form = post ? await Astro.request.formData() : undefined;
  const op = form?.get("op");
  const found = await repoPage(Astro, name);
  if (found instanceof Response) return found;
  const s = Astro.locals.services;
  const canLink = viewerCan(found.detail, "contents:write");
  let refused: Refused | undefined;
  if (form !== undefined) {
    const create = op === "create";
    // Anyone signed in may ask to make one (the Tenant decides); linking is a writer's.
    if (create ? s.viewerId === null : !canLink) return Astro.rewrite("/404");
    const r = create
      ? await created(Astro, form, found, name)
      : await linked(Astro, form, found, name, op === "link");
    if (r instanceof Response) return r;
    refused = {
      op: create ? "create" : op === "unlink" ? "unlink" : "link",
      text: r,
      title: create ? field(form, "title", TITLE_MAX) : "",
      template: create ? templateOf(form) : undefined,
    };
  }
  const query = listSearch(url.searchParams.get("query"));
  const at = cursorAt(url);
  const linkQ = (url.searchParams.get("link_q") ?? "").trim().slice(0, 100);
  const ownerId = found.view.repo.ownerId;
  const data = await loadFound(
    Astro,
    "This repository's Projects",
    async () => {
      const dir = await s.directory();
      return seenBy(s, ownerId).then(async (seen) => {
        s.budget.spend("directory repo projects");
        if (canLink) s.budget.spend("directory link choices");
        const listed = listedProjects(dir, { repo: found.repoId }, seen, {
          query: query.words,
          closed: query.closed,
          visibility: query.visibility,
          template: query.template,
          sort: sortOf(query),
          first: PROJECTS_LISTED,
          after: cursorOf(at),
        });
        const choices = canLink
          ? linkChoices(dir, { id: found.repoId, ownerId }, seen, {
              query: linkQ,
              first: LINKABLE_LISTED,
            })
          : undefined;
        const canCreate =
          seen.viewerId !== undefined &&
          (seen.viewerId === ownerId || seen.insideOf === ownerId);
        // Only an organization has templates: one the viewer is inside, and isn't.
        const offered = canCreate && seen.insideOf !== undefined;
        if (offered) s.budget.spend("directory templates");
        const [p, owned, templates] = await Promise.all([
          listed,
          choices,
          offered ? ownerTemplates(dir, ownerId, seen) : [],
        ]);
        return { p, owned, templates, canCreate };
      });
    },
  );
  if (data instanceof Response) return data;
  const { owned, templates, canCreate } = data;
  return {
    name,
    found,
    query,
    at,
    page: data.p,
    linkable: owned === undefined ? undefined : { q: linkQ, ...owned },
    canCreate,
    templates,
    refused,
  };
}
