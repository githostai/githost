// The Projects tab's Folders part: the repository's project folders (a folder with a STATUS.md or a
// plan), each leading to its page, and New project folder, which writes a folder's first STATUS.md
// in one commit by the viewer. The list is the record's first page of them (repo-projects.ts reads it,
// 1); a new one is one write (1), then a redirect.

import type { AstroGlobal } from "astro";
import { HttpError } from "@githost/lib/http-error";
import type * as Record_ from "@githost/repo/record";
import * as RecordClient from "@githost/repo/record-client";
import { ApiError } from "../api";
import { failure } from "../collab-forms";
import { pullPath } from "../format";
import { projectsPath, shortRef } from "../record";
import { onRepo } from "../repo/collab";
import type { FoundRepo } from "../repo/page";
import { field } from "./project-lists";

/** The longest name a folder is started with. */
export const FOLDER_NAME_MAX = 100;

/** What was typed for a new folder that wasn't made, and why. */
export interface RefusedFolder {
  readonly name: string;
  readonly parent: string;
  readonly text: string;
  /** The status file of the project already there, when that's why. */
  readonly taken: string | undefined;
}

/** The folders as the tab lists them, by path, the repository's own root left out. */
export interface Folders {
  readonly listed: readonly Record_.ProjectPage[];
  /** There are others past these. */
  readonly more: boolean;
}

export const foldersOf = (l: Record_.ProjectList): Folders => ({
  listed: l.projects.filter((p) => p.path !== ""),
  more: l.next !== null || l.truncated,
});

/**
 * New project folder's post: the folder's STATUS.md, committed as the viewer (1), then back to the
 * tab. Where the default branch takes changes only by pull request, the one opened for it instead.
 */
export async function startedFolder(
  Astro: AstroGlobal,
  form: FormData,
  found: FoundRepo,
  name: string,
): Promise<Response | RefusedFolder> {
  const typed = {
    name: field(form, "name", FOLDER_NAME_MAX),
    parent: field(form, "parent", 1000),
  };
  if (typed.name === "")
    return { ...typed, text: "Give the folder a name.", taken: undefined };
  try {
    const made = await onRepo(
      Astro.locals.services,
      "repo new project folder",
      (a) => RecordClient.createProject(a, found.repoId, typed),
    );
    if (made.pull !== null) {
      const base = found.detail.defaultBranch;
      const proposed = `${base !== null ? shortRef(base) : "The default branch"} takes changes by pull request, so ${typed.name} starts here. Merge it to add the folder.`;
      return Astro.redirect(
        `${pullPath(name, made.pull)}?${new URLSearchParams({ proposed })}`,
        303,
      );
    }
    const done = `Started ${typed.name}, with ${made.path}. It's listed here once githost has read the commit.`;
    return Astro.redirect(
      `${projectsPath(name)}?${new URLSearchParams({ done })}#folders`,
      303,
    );
  } catch (e) {
    const conflict =
      (e instanceof ApiError || e instanceof HttpError) && e.status === 409
        ? /already holds a status file \(([^()]+)\)$/.exec(e.message)?.[1]
        : undefined;
    return { ...typed, text: failure(e), taken: conflict };
  }
}
