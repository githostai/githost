// GitHub's "Create new issue" from a Project's view (`…/views/<v>/new`), its first step: the repository.
// Add item's "Create new issue…" brings the typed title and the column's or group's values here
// (`title`, `v`, `field`). With a repository chosen (`in=owner/name`), it hands them all on to that
// repository's own New issue, which opens the issue with this Project ticked and then adds it in that
// place (lib/projects/view-back.ts). There's one New issue form, so the two never drift.
//
// It asks only when it must: a Project linked to one repository the viewer has, or a viewer with only
// one repository, goes straight on to it.
//
// The repositories it offers are the viewer's recent ones, those the Project is linked to first. A
// link can name a repository the viewer can't read, so links only order what the viewer's own list
// holds, and never add a name to it.
//
// Bounds, in subrequests: the Project, by its number and as the viewer sees it (2), before anything else
// is read; then the viewer's recent repositories (1) and the Project's links (1): 4. Handing on reads
// nothing more.

import type { ProjectVal } from "@githost/repo/projects";
import * as ReadsClient from "@githost/repo/reads";
import { linkedRepos } from "@githost/directory/project-reads";
import { newIssuePath } from "../format";
import type { Services } from "../services/request";
import { keySetOf } from "./moves";
import { readable, type ProjectRoute } from "./project-page";
import { backPairs } from "./view-back";

/** How many of the viewer's recent repositories it offers. */
const OFFERED = 20;

const REPO_NAME =
  /^([A-Za-z0-9][A-Za-z0-9._-]{0,99})\/([A-Za-z0-9][A-Za-z0-9._-]{0,99})$/;

export interface NewIssuePage {
  readonly project: ProjectVal;
  /** The view's path, where the page goes back to. */
  readonly viewPath: string;
  /** What goes on to New issue, as the form's hidden pairs: the title, the place's values. */
  readonly carried: readonly [string, string][];
  /** The repository asked for, as typed, when it isn't a name; "" for none. */
  readonly typed: string;
  /** Repositories to choose from, as owner/name: the Project's linked ones first. */
  readonly repos: readonly string[];
  /** How many of `repos` are linked to the Project. */
  readonly linked: number;
}

/**
 * The page; a redirect to the repository's New issue once one is named; or undefined when the route
 * names no Project the viewer may see.
 */
export async function newIssuePage(
  s: Services,
  route: ProjectRoute,
  viewNumber: string,
  url: URL,
): Promise<NewIssuePage | { readonly redirect: string } | undefined> {
  if (!/^[1-9]\d{0,9}$/.test(viewNumber)) return undefined;
  const seen = await readable(s, route);
  if (seen === undefined) return undefined;
  const { project } = seen;
  const p = url.searchParams;
  const title = (p.get("title") ?? "").trim().slice(0, 256);
  const values = p
    .getAll("v")
    .flatMap((x) => keySetOf(x) ?? [])
    .slice(0, 8);
  const fieldRaw = p.get("field") ?? "";
  const field = /^[1-9]\d{0,9}$/.test(fieldRaw) ? Number(fieldRaw) : undefined;
  const viewPath = `/${route.kind}/${encodeURIComponent(project.ownerLogin)}/projects/${String(project.number)}/views/${viewNumber}`;
  const carried: [string, string][] = [
    ...(title === "" ? [] : [["title", title] as [string, string]]),
    ...backPairs({ path: viewPath, values, field }),
  ];
  const typed = (p.get("in") ?? "").trim();
  if (REPO_NAME.test(typed))
    return {
      redirect: `${newIssuePath(typed)}?${new URLSearchParams(carried).toString()}`,
    };
  const [recent, links] = await Promise.all([
    s.withSeal(async (on) => {
      const { reads } = await s.rest(on);
      s.budget.spend("repo reads repos");
      return ReadsClient.repos(reads, {
        sort: "updated",
        cursor: null,
        limit: OFFERED,
      });
    }),
    (async () => {
      s.budget.spend("directory project links");
      return new Set(await linkedRepos(await s.directory(), project.id));
    })(),
  ]);
  const named = recent.repos.map((r) => ({
    name: `${r.ownerLogin}/${r.name}`,
    linked: links.has(r.repoId),
  }));
  // Nothing to ask when the answer is known: the Project's one linked repository, or the viewer's
  // only one. "Change repository" on New issue asks anyway (`choose=1`).
  const only =
    links.size === 1
      ? named.find((r) => r.linked)
      : links.size === 0 &&
          named.length === 1 &&
          recent.cursor === null &&
          recent.omitted === undefined
        ? named[0]
        : undefined;
  if (only !== undefined && typed === "" && p.get("choose") !== "1")
    return {
      redirect: `${newIssuePath(only.name)}?${new URLSearchParams(carried).toString()}`,
    };
  return {
    project,
    viewPath,
    carried: carried.filter(([k]) => k !== "back"),
    typed,
    repos: [
      ...named.filter((r) => r.linked),
      ...named.filter((r) => !r.linked),
    ].map((r) => r.name),
    linked: named.filter((r) => r.linked).length,
  };
}
