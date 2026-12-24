import { savedOn } from "@githost/auth/codespace";

/** What somebody hadn't pushed, on the branch githost saved it to (`ended/<whose>/<time>`). */
export interface SavedWork {
  branch: string;
  /** Whose it is: a person's login, or an agent's (`ada/scout`). */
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
  return heads
    .map((r) => {
      const branch = r.name.slice("refs/heads/".length);
      return {
        branch,
        whose: branch.split("/").slice(1, -1).join("/"),
        at: savedOn(r.name),
      };
    })
    .toSorted((a, b) => (b.at ?? 0) - (a.at ?? 0));
}
