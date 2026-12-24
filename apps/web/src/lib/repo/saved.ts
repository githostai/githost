import { savedOn } from "@githost/auth/codespace";

/** What somebody hadn't pushed, on the branch githost saved it to (`ended/<whose>/<time>`). */
export interface SavedWork {
  branch: string;
  /** Whose it is, as the branch says: an agent (`ada/scout`), or a person's codespace (`ada/fuzzy-harbor`), which look the same. */
  whose: string;
  /** When it was saved, where the branch's name says so. */
  at: number | undefined;
}

/**
 * The work saved in a repository that has no other branch, newest first: nobody has pushed there yet, so its front
 * page still says how to start, after this work (githost/githost#954). Empty where any other branch is there, or
 * where there may be one past those read.
 */
export function onlySaved(
  refs: readonly { readonly name: string }[],
  capped: { readonly branches?: boolean | undefined } | undefined,
): readonly SavedWork[] {
  const heads = refs.filter((r) => r.name.startsWith("refs/heads/"));
  if (
    capped?.branches === true ||
    !heads.every((r) => r.name.startsWith("refs/heads/ended/"))
  )
    return [];
  return latestFirst(heads);
}

/**
 * The saved work among `branches` that the default branch doesn't have, latest first. Work that was published, or that
 * its agent pushed itself later, has nothing ahead of it, though its branch is still there.
 */
export const unpublishedOf = (
  branches: readonly { readonly name: string; readonly ahead: number | null }[],
): readonly SavedWork[] =>
  latestFirst(
    branches.filter(
      (b) =>
        b.name.startsWith("refs/heads/ended/") &&
        b.ahead !== null &&
        b.ahead > 0,
    ),
  );

/** What `branch`, one githost saved (`ended/<whose>/<time>`), says of itself. */
export const savedWork = (branch: string): SavedWork => ({
  branch,
  whose: branch.split("/").slice(1, -1).join("/"),
  at: savedOn(`refs/heads/${branch}`),
});

const latestFirst = (
  refs: readonly { readonly name: string }[],
): readonly SavedWork[] =>
  refs
    .map((r) => savedWork(r.name.slice("refs/heads/".length)))
    .toSorted((a, b) => (b.at ?? 0) - (a.at ?? 0));
