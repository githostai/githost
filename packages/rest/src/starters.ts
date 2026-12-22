// What a new repository can start with, besides a template: a README, a license and a .gitignore, as
// GitHub's `auto_init`, `license_template` and `gitignore_template`. The licenses are
// choosealicense.com's and the .gitignores github/gitignore's, the two lists GitHub offers, kept
// whole in starters/ by scripts/starters.ts, which names the commit each came from.
//
// Everything here is read before a repository is made, so an unknown name leaves nothing behind.
import { HttpError } from "@githost/lib/http-error";
import type { CommitFiles } from "@githost/repo/commits-client";
import { invalid } from "./body.ts";
import gitignoreList from "./starters/gitignores.json" with { type: "json" };
import licenseList from "./starters/licenses.json" with { type: "json" };

export type License = (typeof licenseList.licenses)[number];

/** Every license, by key, as GitHub lists them. */
export const LICENSES: readonly License[] = licenseList.licenses;

/** Names to texts: a Map, so no name reaches what every object has. */
const GITIGNORES: ReadonlyMap<string, string> = new Map(
  Object.entries(gitignoreList.templates),
);

/** Every .gitignore's name, by name. */
export const GITIGNORE_NAMES: readonly string[] = [...GITIGNORES.keys()];

/** The license `key` names, in any case, as GitHub takes it; undefined for none. */
export const licenseOf = (key: string): License | undefined =>
  LICENSES.find((l) => l.key === key.toLowerCase());

/** The .gitignore `name` names, exactly, as GitHub takes it; undefined for none. */
export const gitignoreOf = (name: string): string | undefined =>
  GITIGNORES.get(name);

/** What a create asks its first commit to hold. */
export interface Starters {
  readonly readme: boolean;
  /** A license's key. */
  readonly license?: string | undefined;
  /** A .gitignore's name. */
  readonly gitignore?: string | undefined;
}

/** A file of the first commit. */
export interface FirstFile {
  readonly path: string;
  readonly content: string;
}

/**
 * The first commit's files; none when nothing was asked for. 422 for a license or .gitignore there
 * isn't. `holder` answers whose name a license's copyright line says, asked only when it has one.
 */
export async function firstFiles(
  ask: Starters,
  repo: { readonly name: string; readonly description: string | undefined },
  holder: () => Promise<string>,
): Promise<readonly FirstFile[]> {
  const files: FirstFile[] = [];
  if (ask.gitignore !== undefined) {
    const content = gitignoreOf(ask.gitignore);
    if (content === undefined)
      throw invalid(
        `gitignore_template: there's no ${ask.gitignore}; GET /gitignore/templates lists them, and case matters`,
      );
    files.push({ path: ".gitignore", content });
  }
  if (ask.license !== undefined) {
    const license = licenseOf(ask.license);
    if (license === undefined)
      throw invalid(
        `license_template: there's no ${ask.license}; GET /licenses lists them`,
      );
    files.push({
      path: "LICENSE",
      content: license.body.includes("[fullname]")
        ? license.body
            .replaceAll("[year]", String(new Date().getUTCFullYear()))
            // A function, so a name with `$&` in it is only a name.
            .replaceAll("[fullname]", await namedBy(holder))
        : license.body,
    });
  }
  // GitHub's README: the name as its title, and the description under it when there is one.
  if (ask.readme)
    files.push({
      path: "README.md",
      content:
        "# " +
        repo.name +
        "\n" +
        (repo.description === undefined || repo.description === ""
          ? ""
          : "\n" + repo.description + "\n"),
    });
  return files;
}

const namedBy = async (
  holder: () => Promise<string>,
): Promise<() => string> => {
  const name = await holder();
  return () => name;
};

/** Subrequests addFirstFiles makes at most: the commit, and once more if it fails. */
export const FIRST_FILES_CALLS = 2;

/**
 * `files` as the new repository's first commit, which `commit` makes as the caller, as anything they
 * commit through the API: one call each time. The repository is already made, so a commit that fails is tried once more,
 * and a second failure says what stands: a repository with nothing in it, which a push can start.
 */
export async function addFirstFiles(
  files: readonly FirstFile[],
  commit: (first: CommitFiles) => Promise<unknown>,
): Promise<void> {
  if (files.length === 0) return;
  const first: CommitFiles = {
    message: "Initial commit",
    edits: files.map((f) => ({ ...f, base: null })),
  };
  try {
    await commit(first);
  } catch (refused) {
    // A refusal would be the same again.
    if (refused instanceof HttpError && refused.status < 500)
      throw left(refused);
    try {
      await commit(first);
    } catch (error) {
      // The first landed after all, its answer lost: its files are there, so this one conflicts.
      if (error instanceof HttpError && error.status === 409) return;
      throw left(error);
    }
  }
}

/** Why the files aren't there, and that the repository is: the refusal itself, said after what stands. */
const left = (error: unknown): HttpError => {
  const why =
    error instanceof HttpError
      ? error
      : new HttpError({
          status: 503,
          type: "unavailable",
          message: "githost couldn't be reached",
        });
  return new HttpError({
    status: why.status,
    type: why.type,
    code: why.code,
    planLimit: why.planLimit,
    retryAfter: why.retryAfter,
    accepted: why.accepted,
    message:
      "The repository was made, but its first files couldn't be added, so it's empty and a push starts it: " +
      why.message,
  });
};
