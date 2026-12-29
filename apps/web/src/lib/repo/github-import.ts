// The copy of a GitHub repository's issues made here (Repo's github-import aspect, githost#605), as its page,
// the repository's front page and a copied conversation say it. How it stands comes with the repository
// itself (Repo.View `copied`), so showing it costs no read of its own, but for the pull requests still open on
// GitHub (1). Beginning and stopping it are 1 each.
import { HttpError } from "@githost/lib/http-error";
import type * as GithubImport from "@githost/repo/github-import";
import * as GithubImportClient from "@githost/repo/github-import-client";
import type { Services } from "../services/request";
import type { FoundRepo } from "./page";

type Access = Parameters<typeof GithubImportClient.view>[0];

async function onRepo<T>(
  s: Services,
  what: string,
  f: (access: Access) => Promise<T>,
): Promise<T> {
  const e = await s.env();
  return s.withSeal((on) => {
    s.budget.spend(what);
    return f({ RepoDomain: e.RepoDomain, token: on ?? undefined });
  });
}

/** Begin it, or have one that stopped go on (1). → why not, in words for the form; undefined once it runs. */
export const startImport = (
  s: Services,
  r: FoundRepo,
  body: GithubImport.Start,
): Promise<string | undefined> => beginCopy(s, r.repoId, body);

/** The same, in a repository just made (lib/account/bring.ts). */
export async function beginCopy(
  s: Services,
  repoId: number,
  body: GithubImport.Start,
): Promise<string | undefined> {
  try {
    await onRepo(s, "repo start github import", (a) =>
      GithubImportClient.start(a, repoId, body),
    );
    return undefined;
  } catch (e) {
    if (!(e instanceof HttpError)) throw e;
    if (e.status >= 500 && e.type?.startsWith("github-") !== true) throw e;
    // "repository: owner/name on github.com" is the API's way to say it.
    return /^repository: /.test(e.message)
      ? "Give the repository as owner/name, as it is on github.com."
      : /^token: /.test(e.message)
        ? "That isn't a GitHub token."
        : e.message;
  }
}

/** Those still open on GitHub that a copy didn't bring (1): none for whoever may not read pull requests here. */
export async function stillOpenThere(
  s: Services,
  r: FoundRepo,
): Promise<readonly GithubImport.Elsewhere[]> {
  try {
    const seen = await onRepo(s, "repo github import", (a) =>
      GithubImportClient.view(a, r.repoId),
    );
    return seen?.elsewhere ?? [];
  } catch (e) {
    if (e instanceof HttpError && e.status === 403) return [];
    throw e;
  }
}

/** Stop it (1). What came stays. */
export const stopImport = (s: Services, r: FoundRepo): Promise<unknown> =>
  onRepo(s, "repo stop github import", (a) =>
    GithubImportClient.stop(a, r.repoId),
  );
