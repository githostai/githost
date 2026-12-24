// The offered mods' files (./mods-offered.ts), in their order; and adding one, or taking any mod out: one commit
// to the default branch, or where a rule protects it, to a new branch for a pull request (githost#881).
import type { Covers } from "@githost/repo/patterns";
import { failureLine } from "@githost/lib/failure-line";
import type { PastTrial } from "@githost/repo/pushhooks";
import * as PushHooksClient from "@githost/repo/pushhooks-client";
import {
  codeFor,
  madeUpFile,
  MODS_FOLDER,
  PAST_ASKS,
  PAST_DAYS,
  readOffered,
  saysOfMadeUp,
  unpicked,
  wouldHave,
  wouldHavePast,
  type MadeUp,
  type MadeUpTried,
  type Offered,
  type Tried,
  type TryPlan,
} from "./mods-offered";
import { failure } from "../collab-forms";
import { formText } from "../form";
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
  rules: readonly Covers[],
  branch: string,
  login: string,
): Target {
  return commitOffer(rules, branch).direct
    ? { kind: "direct", branch }
    : { kind: "branch", branch: patchBranch(login), from: branch };
}

/** One trial of the mod in `file`: with `code`, that text; without, the file as the repository runs it. 1 subrequest. */
const ask = (
  s: Services,
  repoId: number,
  mod: { readonly file: string; readonly code?: string },
  on: object,
) =>
  onRepo(s, "repo try mod", (a) =>
    PushHooksClient.tryMod(a, repoId, { ...mod, on }),
  );

/** What `mod` would do for `login` if its schedule came now. 1 subrequest. */
async function tryNow(
  s: Services,
  repoId: number,
  mod: { readonly file: string; readonly code?: string },
  login: string,
): Promise<Tried> {
  const now = await ask(s, repoId, mod, { schedule: true });
  if ("events" in now) throw new Error("a schedule's trial answered the past");
  return wouldHave(now, login);
}

/** What `mod` would have done for `login` in the past month. PAST_ASKS subrequests at most. */
async function tryPast(
  s: Services,
  repoId: number,
  mod: { readonly file: string; readonly code?: string },
  login: string,
): Promise<Tried> {
  const pages: PastTrial[] = [];
  let before: number | null | undefined;
  while (pages.length < PAST_ASKS && before !== null) {
    const page = await ask(s, repoId, mod, {
      past: { days: PAST_DAYS, ...(before === undefined ? {} : { before }) },
    });
    if (!("events" in page))
      throw new Error("the past's trial answered one event");
    pages.push(page);
    before = page.next;
  }
  return wouldHavePast(pages, login);
}

/** What offered mod `mod` would do in the repository, tried by `login`. 1 subrequest on a schedule, else PAST_ASKS at most. */
export async function tryOffered(
  s: Services,
  repoId: number,
  mod: Offered,
  login: string,
): Promise<Tried> {
  const file = {
    file: mod.file,
    code: codeFor(mod, login, unpicked(login)),
  };
  return await (mod.scheduled ? tryNow : tryPast)(s, repoId, file, login);
}

/** What the repository's own mod in `file` would do, as `plan` has it tried. PAST_ASKS + 1 subrequests at most. */
export async function tryHere(
  s: Services,
  repoId: number,
  file: string,
  plan: TryPlan,
  login: string,
): Promise<{ readonly past: Tried | null; readonly now: Tried | null }> {
  const [past, now] = await Promise.all([
    plan.past ? tryPast(s, repoId, { file }, login) : null,
    plan.schedule ? tryNow(s, repoId, { file }, login) : null,
  ]);
  return { past, now };
}

/** The file made up in `form` (ModMadeUp). */
export const madeUpIn = (form: FormData): MadeUp => {
  const path = formText(form, "path");
  return form.has("text")
    ? { path, text: formText(form, "text") }
    : { path, megabytes: formText(form, "megabytes") };
};

/** What the mod in `mod.file` says of a push that adds `made`: with `code`, that text; without, the file as the repository runs it. 1 subrequest. */
export async function tryMadeUp(
  s: Services,
  repoId: number,
  mod: { readonly file: string; readonly code?: string },
  made: MadeUp,
): Promise<MadeUpTried> {
  const file = madeUpFile(made);
  if ("kind" in file) return file;
  try {
    const got = await ask(s, repoId, mod, { files: [file] });
    if ("events" in got)
      throw new Error("a made-up file's trial answered the past");
    return saysOfMadeUp(got.hooks);
  } catch (e) {
    try {
      return { kind: "failed", words: [failure(e)] };
    } catch (fault) {
      console.error(failureLine(`tryMadeUp: ${mod.file}`, fault));
      return { kind: "failed", words: ["Try again in a moment."] };
    }
  }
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
