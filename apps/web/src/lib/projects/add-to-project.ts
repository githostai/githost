// GitHub's "Projects" for issues and pull requests ticked in a repository's lists (`…/projects/add`):
// which Project to add them to, then one batch. The lists tick them (components/collab/PickBar.astro)
// and send their numbers here with the list's own address to come back to.
//
// It offers what Link a project does, open ones only: the Projects linked to the repository first,
// then its owner's other open ones, each recently updated first, those the viewer may see, titles
// holding what was typed. Whether the viewer may add to one is the Project's to say when they do.
//
// Bounds, in subrequests, past the repository's 2: the viewer's standing with the owner (1, signed in
// and not the owner) and the choices (1). A post reads them again, to name the Project it went to
// (2), then adds every number in one batch (1), and goes back to the list.

import type { AstroGlobal } from "astro";
import { linkChoices, type LinkChoice } from "@githost/directory/project-reads";
import * as ProjectsClient from "@githost/repo/projects-client";
import { failure } from "../collab-forms";
import { repoPath } from "../format";
import { loadFound } from "../page";
import { repoPage, type FoundRepo } from "../repo/page";
import { onProject } from "./on-project";
import { backOf, numbersOf } from "./picked";
import { seenBy } from "./repo-projects";

/** The most Projects it lists before the search narrows them. */
const OFFERED = 30;

export interface AddToProjectPage {
  readonly name: string;
  readonly found: FoundRepo;
  /** The list it came from, and goes back to: this repository's issues or pull requests. */
  readonly back: string;
  /** Pull requests' list, or issues'. */
  readonly pulls: boolean;
  readonly numbers: readonly number[];
  readonly query: string;
  /** Open ones, linked first. */
  readonly projects: readonly LinkChoice[];
  readonly more: boolean;
  /** Why the post didn't add them, said on the page. */
  readonly refused: string | undefined;
}

const items = (n: number, pulls: boolean) =>
  `${n} ${pulls ? (n === 1 ? "pull request" : "pull requests") : n === 1 ? "issue" : "issues"}`;

/** The page, or what it answers instead: not found, or a post's way back to the list. */
export async function addToProject(
  Astro: AstroGlobal,
  name: string,
): Promise<AddToProjectPage | Response> {
  const s = Astro.locals.services;
  const found = await repoPage(Astro, name);
  if (found instanceof Response) return found;
  // Who isn't signed in has nothing to add.
  if (s.viewerId === null) return Astro.rewrite("/404");
  const form =
    Astro.request.method === "POST"
      ? await Astro.request.formData()
      : undefined;
  const get = (k: string) => {
    const v = form !== undefined ? form.get(k) : Astro.url.searchParams.get(k);
    return typeof v === "string" ? v : "";
  };
  const all = (
    form !== undefined ? form.getAll("n") : Astro.url.searchParams.getAll("n")
  ).filter((v): v is string => typeof v === "string");
  const back = backOf(repoPath(name), get("back"));
  const pulls = back
    .toLowerCase()
    .startsWith(`${repoPath(name)}/pulls`.toLowerCase());
  const numbers = numbersOf(all);
  const query = get("q").trim().slice(0, 100);
  const ownerId = found.view.repo.ownerId;
  const data = await loadFound(Astro, "The projects to add to", async () => {
    const seen = await seenBy(s, ownerId);
    s.budget.spend("directory link choices");
    return linkChoices(
      await s.directory(),
      { id: found.repoId, ownerId },
      seen,
      {
        query,
        first: OFFERED,
      },
    );
  });
  if (data instanceof Response) return data;
  const projects = data.projects.filter((p) => !p.closed);
  let refused: string | undefined;
  if (form !== undefined) {
    const id = Number(get("project"));
    const chosen = projects.find((p) => p.id === id);
    if (numbers.length === 0)
      refused = `Tick the ${pulls ? "pull requests" : "issues"} to add first, on the list.`;
    else if (!Number.isSafeInteger(id) || id <= 0)
      refused = "Choose a project.";
    else {
      const full = found.detail.full_name ?? name;
      const at = full.indexOf("/");
      try {
        const done = await onProject(s, "project items add", (a) =>
          ProjectsClient.addItems(a, id, {
            repoId: found.repoId,
            owner: full.slice(0, at),
            repo: full.slice(at + 1),
            numbers,
            values: [],
          }),
        );
        const to = chosen === undefined ? "the project" : `“${chosen.title}”`;
        const parts = [
          done.added.length > 0
            ? `Added ${items(done.added.length, pulls)} to ${to}.`
            : "",
          done.already.length > 0
            ? `${items(done.already.length, pulls)} ${done.already.length === 1 ? "was" : "were"} in it already.`
            : "",
          done.unreadable.length > 0
            ? `${items(done.unreadable.length, pulls)} couldn't be found.`
            : "",
        ].filter((x) => x !== "");
        const said =
          done.added.length > 0
            ? parts.join(" ")
            : `Nothing was added to ${to}: ${parts.join(" ")}`;
        const sep = back.includes("?") ? "&" : "?";
        return Astro.redirect(
          `${back}${sep}${new URLSearchParams({ [done.added.length > 0 ? "done" : "failed"]: said }).toString()}`,
          303,
        );
      } catch (e) {
        refused = `Nothing was added: ${failure(e)}`;
      }
    }
  }
  return {
    name,
    found,
    back,
    pulls,
    numbers,
    query,
    projects,
    more: data.more,
    refused,
  };
}
