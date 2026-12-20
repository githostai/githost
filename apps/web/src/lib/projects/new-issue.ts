// GitHub's "Create new issue" from a Project's view (`…/views/<v>/new`): a repository, a title and a
// body, posted to the view as Add item's form with `in=owner/name` (lib/projects/moves.ts AddForm), so
// the issue opens there and joins the Project with the column's or group's values it was opened from.
// The address carries the title typed into Add item (`title`) and those values (`v`, `field`).
//
// The repositories it offers are the viewer's recent ones, those the Project is linked to first. A
// link can name a repository the viewer can't read, so links only order what the viewer's own list
// holds, and never add a name to it.
//
// Bounds, in subrequests: the Project's number (1), the viewer's recent repositories (1) and the
// Project's links (1): 3.

import * as ReadsClient from "@githost/repo/reads";
import {
  linkedRepos,
  type DirectoryProject,
} from "@githost/directory/project-reads";
import type { Services } from "../services/request";
import { keySetOf, keySetText } from "./moves";
import { located, type ProjectRoute } from "./project-page";

/** How many of the viewer's recent repositories it offers. */
const OFFERED = 20;

export interface NewIssuePage {
  readonly project: DirectoryProject;
  /** The view's path, where the form posts and the page goes back to. */
  readonly viewPath: string;
  /** The title typed into Add item; "" for none. */
  readonly title: string;
  /** The column's or group's values, as Add item's form carries them (`v`). */
  readonly presets: readonly string[];
  /** The board's column field the answer names its place by. */
  readonly field: number | undefined;
  /** Repositories to choose from, as owner/name: the Project's linked ones first. */
  readonly repos: readonly string[];
  /** How many of `repos` are linked to the Project. */
  readonly linked: number;
}

/** The page, or undefined when the route names no Project the viewer may see. */
export async function newIssuePage(
  s: Services,
  route: ProjectRoute,
  viewNumber: string,
  url: URL,
): Promise<NewIssuePage | undefined> {
  if (!/^[1-9]\d{0,9}$/.test(viewNumber)) return undefined;
  const project = await located(s, route);
  if (project === undefined) return undefined;
  const p = url.searchParams;
  const title = (p.get("title") ?? "").trim().slice(0, 256);
  const presets = p
    .getAll("v")
    .map(keySetOf)
    .flatMap((k) => (k === undefined ? [] : [keySetText(k)]))
    .slice(0, 8);
  const fieldRaw = p.get("field") ?? "";
  const field = /^[1-9]\d{0,9}$/.test(fieldRaw) ? Number(fieldRaw) : undefined;
  const viewPath = `/${route.kind}/${encodeURIComponent(project.ownerLogin)}/projects/${String(project.number)}/views/${viewNumber}`;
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
  const repos = [
    ...named.filter((r) => r.linked),
    ...named.filter((r) => !r.linked),
  ].map((r) => r.name);
  return {
    project,
    viewPath,
    title,
    presets,
    field,
    repos,
    linked: named.filter((r) => r.linked).length,
  };
}
