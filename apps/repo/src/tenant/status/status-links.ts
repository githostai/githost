// A status's paths to one repository's issue files, as references to the issues they became
// (issues/issue-links.ts). The repository that has a copy and the home that has the original read it
// the same way, so both come to the same words.
import * as IssueLinks from "../../issues/issue-links.ts";
import type * as Status from "./status.ts";

/** A repository, by its name now, and the number its issue file at a path became. */
interface StatusLinksAt {
  readonly repoId: number;
  readonly repo: string;
  readonly numberOf: (path: string) => number | undefined;
}

/** What a repository sends a home: which statuses, and the number of each path their words name. */
interface StatusLinking {
  readonly repoId: number;
  readonly repo: string;
  readonly ids: readonly number[];
  readonly numbers: Readonly<Record<string, number>>;
}

/** A status as it stands after: its words, and the issue they name first. */
interface StatusLinked extends Status.Def {
  readonly id: number;
}

/**
 * `def` with `at`'s paths as references, each naming the repository, since a status is read outside
 * it. A path that names no repository is in the one the status names first.
 */
function linkStatus(def: Status.Def, at: StatusLinksAt): Status.Def {
  const { text, issue } = def;
  const here = issue?.repoId === at.repoId;
  const linked = IssueLinks.linkIssues(
    text,
    { repo: here ? at.repo : "", path: "", named: true },
    (repo, path) =>
      repo.toLowerCase() === at.repo.toLowerCase()
        ? at.numberOf(path)
        : undefined,
  );
  if (issue === null || !here || !("path" in issue))
    return { text: linked, issue };
  const number = at.numberOf(issue.path);
  return {
    text: linked,
    issue:
      number === undefined
        ? issue
        : { repoId: issue.repoId, repo: issue.repo, number },
  };
}

export type { StatusLinking as Linking, StatusLinked as Linked };
export { linkStatus as link };
