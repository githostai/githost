// A repository's issue templates as its New issue page and chooser read them (repo's GET
// /issues/templates, 1 subrequest), and the links between the two.
import type * as Issues from "@githost/repo/issues";
import * as IssuesClient from "@githost/repo/issues-client";
import type { Services } from "../services/request";
import { repoIssuesPath } from "../format";
import { onRepo } from "./collab";

/** The templates, or null where they couldn't be read: the page is then the plain form, which still works. */
export async function readTemplates(
  s: Services,
  repoId: number,
  /** A template by its file's name, to be told what it would set here (3 more inside repo). */
  sets?: string,
): Promise<Issues.Templates | null> {
  try {
    return await onRepo(s, "issue templates", (a) =>
      IssuesClient.templates(a, repoId, sets),
    );
  } catch {
    return null;
  }
}

/** The chooser has something to offer: a template, or a link in place of an issue. */
export const chooses = (t: Issues.Templates | null): t is Issues.Templates =>
  t !== null && (t.templates.length > 0 || t.links.length > 0);

/** The chooser's page. */
export const choosePath = (repo: string): string =>
  `${repoIssuesPath(repo)}/new/choose`;

/** The New issue form started from a template (by its file's name), or blank. */
export const fromTemplatePath = (repo: string, file: string | null): string =>
  `${repoIssuesPath(repo)}/new?${new URLSearchParams(file === null ? { blank: "1" } : { template: file }).toString()}`;
