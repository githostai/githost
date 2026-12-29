// GitHub's lists of Projects, read: an organization's (`/orgs/<org>/projects`), a person's
// (`/users/<user>/projects`) and a repository's Projects tab (repo-projects.ts). One search box
// carries all of a list's state, as GitHub's does: `is:open` or `is:closed`, `is:public` or
// `is:private`, `is:template`, a `sort:` and title words. The rows, both counts and the next page's cursor come
// from the directory in one subrequest, however many Projects there are
// (@githost/directory/project-reads listedProjects).
//
// An owner's list, in subrequests past the shell's: the owner (an organization's profile, readOrg's
// 3, or a person's login, 1), which of an organization's Projects a list shows them (1), then the page (1) and, for someone who may make one of an
// organization's, the templates New project offers (1). New project's post makes the Project at the
// owner's Tenant, or copies the template chosen (1 either way), and redirects to it.

import type { AstroGlobal } from "astro";
import { accountByLogin } from "@githost/directory/read";
import {
  listSearchOf,
  listedProjects,
  ownerTemplates,
  RECENTLY_UPDATED,
  type DirectoryProject,
  type ListPage,
  type ListSort,
} from "@githost/directory/project-reads";
import { HttpError } from "@githost/lib/http-error";
import type { ProjectVal, ViewLayout, ViewPatch } from "@githost/repo/projects";
import * as ProjectsClient from "@githost/repo/projects-client";
import * as TenantClient from "@githost/repo/tenant";
import { readOrg, type OrgRead } from "../account/orgs";
import { failure } from "../collab-forms";
import { ownerProjectsPath } from "../format";
import { cursorAt, type CursorAt } from "../cursor-trail";
import { load, loadFound } from "../page";
import type { Services } from "../services/request";
import { onProject } from "./on-project";
import { seenBy } from "./seen";
import { leaveProject, readShared, sharedAt, type Shared } from "./shared";

/** A page of a list: GitHub's is 30. */
export const PROJECTS_LISTED = 30;
/** The longest search a list reads; longer is cut. */
const QUERY_MAX = 200;
/** The longest Project title (createProjectV2's). */
export const TITLE_MAX = 256;

/** The orders a list offers, as GitHub's Sort menu names them, with their `sort:` values. */
export const SORTS: readonly {
  readonly value: string;
  readonly label: string;
  readonly sort: ListSort;
}[] = [
  { value: "updated-desc", label: "Recently updated", sort: RECENTLY_UPDATED },
  {
    value: "updated-asc",
    label: "Least recently updated",
    sort: { by: "updated", dir: "asc" },
  },
  {
    value: "created-desc",
    label: "Newest",
    sort: { by: "created", dir: "desc" },
  },
  {
    value: "created-asc",
    label: "Oldest",
    sort: { by: "created", dir: "asc" },
  },
  { value: "title-asc", label: "Title", sort: { by: "title", dir: "asc" } },
];

/** What a list's search box says, GitHub's way. */
export interface ListSearch {
  /** The box's value as written (`is:open` when the address gives none). */
  readonly text: string;
  readonly closed: boolean;
  /** `is:public` or `is:private`; undefined for both. */
  readonly visibility: "public" | "private" | undefined;
  /** `is:template`: only an organization's templates. */
  readonly template: boolean;
  /** The `sort:` value, one of SORTS ("updated-desc" when none or one it doesn't know). */
  readonly sort: string;
  /** The title words: the text without its qualifiers. */
  readonly words: string;
}

const SORTED = /(^|\s)sort:([a-z]+-(?:asc|desc))(?=\s|$)/gi;

/** The search a list's `query` carries. A later qualifier of a kind wins over an earlier one. */
export function listSearch(raw: string | null): ListSearch {
  const text = (raw ?? "is:open").trim().slice(0, QUERY_MAX);
  let sort = "updated-desc";
  for (const m of text.matchAll(SORTED)) {
    const v = (m[2] ?? "").toLowerCase();
    if (SORTS.some((s) => s.value === v)) sort = v;
  }
  const is = listSearchOf(text.replace(SORTED, " "));
  return {
    text,
    closed: is.closed === true,
    visibility: is.visibility,
    template: is.template === true,
    sort,
    words: is.query,
  };
}

/** The same search written out with some of its state changed: `is:` first, then `sort:`, then words. */
export function searchText(
  q: ListSearch,
  change: { readonly closed?: boolean; readonly sort?: string } = {},
): string {
  const closed = change.closed ?? q.closed;
  const sort = change.sort ?? q.sort;
  return [
    closed ? "is:closed" : "is:open",
    q.visibility === undefined ? "" : `is:${q.visibility}`,
    q.template ? "is:template" : "",
    sort === "updated-desc" ? "" : `sort:${sort}`,
    q.words,
  ]
    .filter((p) => p !== "")
    .join(" ");
}

/** A list's address for a search (none for the default, `is:open`). */
export function listHref(path: string, text: string): string {
  const t = text.trim();
  return t === "" || t === "is:open"
    ? path
    : `${path}?${new URLSearchParams({ query: t })}`;
}

/** The order a search's `sort:` names. */
export const sortOf = (q: ListSearch): ListSort =>
  SORTS.find((s) => s.value === q.sort)?.sort ?? RECENTLY_UPDATED;

/** The words of an order, for a list's caption: "recently updated first". */
export function sortWords(q: ListSearch): string {
  switch (q.sort) {
    case "updated-asc":
      return "least recently updated first";
    case "created-desc":
      return "newest first";
    case "created-asc":
      return "oldest first";
    case "title-asc":
      return "by title";
    default:
      return "recently updated first";
  }
}

/** A Project's page: GitHub's, under its owner's kind. It opens the Project's first view. */
export const projectHref = (
  p: Pick<DirectoryProject, "ownerType" | "ownerLogin" | "number">,
): string =>
  `${ownerProjectsPath(p.ownerType === "Organization" ? "orgs" : "users", p.ownerLogin)}/${p.number}`;

export type OwnerKind = "orgs" | "users";

/** A page's cursor as the address carries it: the last row's id. */
const CURSOR = /^\d{1,13}$/;
export const cursorOf = (at: CursorAt): number | undefined =>
  at.cursor !== undefined && CURSOR.test(at.cursor)
    ? Number(at.cursor)
    : undefined;

/** A form's text field, trimmed and cut to `max`; "" when absent. */
export const field = (form: FormData, key: string, max: number): string => {
  const v = form.get(key);
  return typeof v === "string" ? v.trim().slice(0, max) : "";
};

/** The template a New project form chose, by its Project's id; undefined to start from nothing. */
export const templateOf = (form: FormData): number | undefined => {
  const v = field(form, "template", 16);
  return CURSOR.test(v) && Number(v) > 0 ? Number(v) : undefined;
};

/** A view patch that changes nothing, for one that changes one thing. */
const NO_VIEW_CHANGE: ViewPatch = {
  name: null,
  layout: null,
  filter: null,
  visibleFields: null,
  sortBy: null,
  groupBy: null,
  verticalGroupBy: null,
  sliceBy: null,
  fieldSums: null,
  roadmap: null,
  columns: null,
  after: null,
};

/** The layout a New project form chose for its first view: GitHub's table, board or roadmap. */
export const layoutOf = (form: FormData): ViewLayout => {
  const v = field(form, "layout", 8);
  return v === "board" || v === "roadmap" ? v : "table";
};

const REPO_NAME =
  /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/** The repository a New project form names to import from, as owner/name; undefined for none. */
export const importOf = (form: FormData): string | undefined => {
  const v = field(form, "import", 201);
  return REPO_NAME.test(v) ? v : undefined;
};

/**
 * Where a Project just made opens: its first view, or, where the form named a repository to import
 * from, that view's Add from a repository with it chosen, to add its items there (GitHub's "Import
 * items from repository").
 */
export const madeHref = (
  made: Pick<DirectoryProject, "ownerType" | "ownerLogin" | "number">,
  from: string | undefined,
): string =>
  from === undefined
    ? projectHref(made)
    : `${projectHref(made)}/views/1/add?${new URLSearchParams({ repo: from })}`;

/**
 * Make a Project at an owner's Tenant, as createProjectV2 makes it, or as a copy of a template with
 * its drafts, as GitHub's New project from a template is (1 either way): the Project, or the reason
 * it wasn't made, in words. An empty one's first view takes `layout` (1 more, where it isn't a
 * table); a template's views come with it.
 */
/** A new Project's first view's name, for the layout it starts in. */
const LAYOUT_NAMES: Readonly<Record<ViewLayout, string>> = {
  table: "Table",
  board: "Board",
  roadmap: "Roadmap",
};

export async function makeProject(
  s: Services,
  owner: { readonly id: number; readonly login: string },
  title: string,
  template: number | undefined,
  layout: ViewLayout,
): Promise<ProjectVal | string> {
  if (title === "") return "Give the project a name.";
  const e = await s.env();
  try {
    if (template !== undefined)
      return await onProject(s, "project copy", (a) =>
        ProjectsClient.copy(a, template, {
          ownerId: owner.id,
          ownerLogin: owner.login,
          title,
          includeDrafts: true,
        }),
      );
    const made = await s.withSeal((on) => {
      s.budget.spend("tenant create project");
      return TenantClient.createProject(
        { TenantDomain: e.TenantDomain, token: on ?? undefined },
        { tenantId: owner.id },
        { title, ownerLogin: owner.login },
      );
    });
    // The first view is named for its layout, as GitHub's is: "Table", "Board" or "Roadmap".
    try {
      await onProject(s, "project first view", (a) =>
        ProjectsClient.patchView(a, made.id, 1, {
          ...NO_VIEW_CHANGE,
          name: LAYOUT_NAMES[layout],
          layout: layout === "table" ? null : layout,
        }),
      );
    } catch (err) {
      // The Project is made either way: this leaves "View 1" as a table, which its view menu changes.
      if (!(err instanceof HttpError)) throw err;
    }
    return made;
  } catch (err) {
    // The Tenant answers 404 to anyone outside the owner, 403 where making is refused.
    if (err instanceof HttpError && (err.status === 403 || err.status === 404))
      return template === undefined
        ? `You can't create projects for ${owner.login}.`
        : `That template can't be used for ${owner.login}'s projects now. Choose another, or start empty.`;
    if (err instanceof HttpError && err.status < 500) return failure(err);
    throw err;
  }
}

/** The owner a list belongs to, as its page shows it. */
export interface ListOwner {
  readonly kind: OwnerKind;
  readonly id: number;
  readonly login: string;
  readonly type: "User" | "Organization" | "Bot";
  /** An organization as its profile reads it; undefined for a person. */
  readonly org: OrgRead | undefined;
}

export interface OwnerList {
  readonly owner: ListOwner;
  /** The list's own address. */
  readonly path: string;
  readonly search: ListSearch;
  readonly at: CursorAt;
  readonly page: ListPage;
  /** The viewer may make Projects for the owner: New project. */
  readonly canCreate: boolean;
  /** What New project can start from, for who may make one. */
  readonly templates: readonly DirectoryProject[];
  /** New project refused, with what was filled in. */
  readonly refused: RefusedNew | undefined;
  /** The Projects of others that name the viewer, on their own page: undefined on anybody else's, or with none. */
  readonly shared: Shared | undefined;
}

/** A New project refused: why, the title that was typed and the template chosen. */
export interface RefusedNew {
  readonly text: string;
  readonly title: string;
  readonly template: number | undefined;
}

/** Undefined where nobody shared any, so the page has no empty section. */
const some = (shared: Shared | undefined): Shared | undefined =>
  shared === undefined ||
  (shared.owners.length === 0 &&
    shared.unchecked.length === 0 &&
    shared.next === undefined &&
    !shared.paged)
    ? undefined
    : shared;

/** The list's own query keys, and what a form that came back here did (page.ts `flash`); an address
 *  with others isn't the list's. */
const OWN = new Set(["query", "cursor", "trail", "shared", "done", "failed"]);

/**
 * An owner's list of Projects (GitHub's `/orgs/<org>/projects` and `/users/<user>/projects`), or
 * the response it answers instead: the not-found page, the other kind's address for an owner of
 * that kind, or a made Project's page.
 */
export async function ownerList(
  Astro: AstroGlobal,
  kind: OwnerKind,
  login: string,
): Promise<OwnerList | Response> {
  const s = Astro.locals.services;
  const url = Astro.url;
  const post = Astro.request.method === "POST";
  if (post ? s.viewerId === null : false) return Astro.rewrite("/404");
  if (!post && [...url.searchParams.keys()].some((k) => !OWN.has(k)))
    return Astro.redirect(url.pathname, 301);
  const found = await load(Astro, async (): Promise<ListOwner | undefined> => {
    if (kind === "orgs") {
      const org = await readOrg(s, login);
      if (org === null) return undefined;
      return { kind, id: org.id, login: org.login, type: "Organization", org };
    }
    s.budget.spend("directory account by login");
    const a = await accountByLogin(await s.directory(), login);
    if (a === undefined) return undefined;
    return { kind, id: a.id, login: a.login, type: a.type, org: undefined };
  });
  if (found instanceof Response) return found;
  if (found === undefined) {
    // GitHub's other address for an owner of the other kind: /users/<org>/projects goes to the org's.
    if (kind === "users") return Astro.rewrite("/404");
    s.budget.spend("directory account by login");
    const a = await accountByLogin(await s.directory(), login);
    return a === undefined || a.type === "Organization"
      ? Astro.rewrite("/404")
      : Astro.redirect(
          `${ownerProjectsPath("users", a.login)}${url.search}`,
          301,
        );
  }
  const owner = found;
  if (kind === "users" && owner.type === "Organization")
    return Astro.redirect(
      `${ownerProjectsPath("orgs", owner.login)}${url.search}`,
      301,
    );
  const path = ownerProjectsPath(kind, owner.login);
  // Whoever is in an organization sees its private Projects that are open to them; a person, their own; and
  // anyone, those they were added to.
  const viewerId = s.viewerId ?? undefined;
  const seen = await loadFound(Astro, "These Projects", () =>
    seenBy(s, owner.id),
  );
  if (seen instanceof Response) return seen;
  const canCreate =
    viewerId !== undefined &&
    owner.type !== "Bot" &&
    (viewerId === owner.id || seen.insideOf?.ownerId === owner.id);
  const own =
    viewerId !== undefined && viewerId === owner.id && owner.type === "User";
  let refused: OwnerList["refused"];
  if (post) {
    const form = await Astro.request.formData();
    const leaving = field(form, "project", 16);
    if (form.get("op") === "leave" && own && CURSOR.test(leaving)) {
      const left = await leaveProject(s, {
        projectId: Number(leaving),
        owner: field(form, "owner", 100),
        number: field(form, "number", 16),
        agents: field(form, "named", 300),
        several: form.get("several") === "1",
        withAgents: form.get("agents") === "1",
      });
      return Astro.redirect(`${path}?${new URLSearchParams(left)}`, 303);
    }
    if (form.get("op") !== "create" || !canCreate) return Astro.rewrite("/404");
    const title = field(form, "title", TITLE_MAX);
    const template = templateOf(form);
    const made = await makeProject(s, owner, title, template, layoutOf(form));
    if (typeof made !== "string")
      return Astro.redirect(madeHref(made, importOf(form)), 303);
    refused = { text: made, title, template };
  }
  const search = listSearch(url.searchParams.get("query"));
  const at = cursorAt(url);
  const read = await loadFound(Astro, "These Projects", async () => {
    const dir = await s.directory();
    s.budget.spend("directory owner projects");
    const listed = listedProjects(dir, { owner: owner.id }, seen, {
      query: search.words,
      closed: search.closed,
      visibility: search.visibility,
      template: search.template,
      sort: sortOf(search),
      first: PROJECTS_LISTED,
      after: cursorOf(at),
    });
    // Only an organization has templates.
    const offered = canCreate && owner.org !== undefined;
    if (offered) s.budget.spend("directory templates");
    const templates = offered ? ownerTemplates(dir, owner.id, seen) : [];
    const shared = own ? readShared(s, viewerId, sharedAt(url)) : undefined;
    return {
      page: await listed,
      templates: await templates,
      shared: some(await shared),
    };
  });
  if (read instanceof Response) return read;
  return { owner, path, search, at, ...read, canCreate, refused };
}
