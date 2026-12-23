// The offered mods' files (./mods-offered.ts), in their order; and adding one, or taking any mod out: one commit
// to the default branch, or where a rule protects it, to a new branch for a pull request (githost#881).
import { MODS_FOLDER, readOffered, type Offered } from "./mods-offered";
import type { Services } from "../services/request";
import * as CommitsClient from "@githost/repo/commits-client";
import { onRepo } from "./collab";
import { commitOffer, patchBranch, saveFile, type Target } from "./file-writes";

const files = import.meta.glob<string>("../../content/mods/*.md", {
  eager: true,
  query: "?raw",
  import: "default",
});

export const OFFERED: readonly Offered[] = Object.entries(files)
  .map(([path, raw]) =>
    readOffered(path.slice(path.lastIndexOf("/") + 1, -".md".length), raw),
  )
  .sort((a, b) => a.order - b.order);

/** Where `login`'s change to the mods goes, on default branch `branch`. */
export function whereTo(
  protectedPatterns: readonly string[],
  branch: string,
  login: string,
): Target {
  return commitOffer(protectedPatterns, branch).direct
    ? { kind: "direct", branch }
    : { kind: "branch", branch: patchBranch(login), from: branch };
}

/** Commit offered mod `mod` with `code`. False: there's a file by its name already. 1 subrequest. */
export async function addMod(
  s: Services,
  repoId: number,
  target: Target,
  mod: Offered,
  code: string,
): Promise<boolean> {
  const done = await saveFile(
    s,
    repoId,
    target,
    `Add a mod: ${mod.title.charAt(0).toLowerCase()}${mod.title.slice(1)}\n\n${mod.does}\n`,
    {
      path: `${MODS_FOLDER}/${mod.file}`,
      was: undefined,
      base: null,
      content: new TextEncoder().encode(code),
    },
  );
  return done.saved;
}

/** Commit the end of the mod at `path`, as the page showed it (`bundle`, its blob). 1 subrequest. */
export async function takeOut(
  s: Services,
  repoId: number,
  target: Target,
  mod: {
    readonly path: string;
    readonly file: string;
    readonly bundle: string;
  },
): Promise<void> {
  await onRepo(s, "repo take out mod", (a) =>
    CommitsClient.commitFiles(a, repoId, {
      branch: target.branch,
      ...(target.kind === "branch" ? { from: target.from } : {}),
      message: `Take out the mod ${mod.file}\n`,
      edits: [{ path: mod.path, content: null, base: mod.bundle }],
    }),
  );
}
