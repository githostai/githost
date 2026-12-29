// Bringing a project from GitHub as a new repository (/new/import, githost#1180): what was typed, what GitHub says of it,
// the repository made, and the copy begun. GitHub is asked first, so what it refuses leaves nothing behind.
//
// Bounds, in subrequests: GitHub's look 1, the create 2 at most (new-repo.ts), the copy's start 1.
import { HttpError } from "@githost/lib/http-error";
import { formatBytes } from "@githost/lib/plan-config";
import * as GithubImportClient from "@githost/repo/github-import-client";
import type * as GithubLook from "@githost/repo/github-look";
import { LARGEST_REPOSITORY } from "@githost/repo/too-large";
import { githubImportPath } from "../format";
import { beginCopy } from "../repo/github-import";
import type { Services } from "../services/request";
import {
  lookRefused,
  withheldWords,
  type NotBrought,
  type Typed,
} from "./bring-words";
import { heldName } from "./held-name";
import { createRepository } from "./new-repo";

const NAME = /^[A-Za-z0-9._-]+$/;

const lookAt = (
  s: Services,
  repository: string,
  token: string | undefined,
): Promise<GithubLook.Look> =>
  s.withSeal(async () => {
    s.budget.spend("repo github look");
    return GithubImportClient.look(
      {
        RepoService: (await s.env()).RepoService,
        token: await s.claim("repo", "create"),
      },
      { repository, token },
    );
  });

/**
 * The project `typed` names, brought here: where its page is, or why not. `told` is the project they've been told is
 * private there and public here.
 */
export async function bring(
  s: Services,
  me: string,
  owners: readonly string[],
  typed: Typed,
  secret: { readonly token: string; readonly told: string },
): Promise<{ readonly redirect: string } | NotBrought> {
  if (typed.project === "")
    return { at: "project", why: "Say which project, by its address." };
  if (!owners.includes(typed.owner))
    return {
      at: "name",
      why: "You can bring a project only for yourself or an organization you own.",
    };
  if (typed.name !== "" && !NAME.test(typed.name))
    return {
      at: "name",
      why: "A name is letters, digits, “.”, “-” and “_” only.",
    };
  const token = secret.token === "" ? undefined : secret.token;
  let look: GithubLook.Look;
  try {
    look = await lookAt(s, typed.project, token);
  } catch (e) {
    const why =
      e instanceof HttpError ? lookRefused(e, token !== undefined) : undefined;
    if (why === undefined) throw e;
    return why;
  }
  // Before anything is made: a copy begun with such a token would stop, and leave a repository with nothing in it.
  const { withheld = [] } = look;
  if (withheld.length > 0) return { at: "token", why: withheldWords(withheld) };
  if (look.bytes !== undefined && look.bytes > LARGEST_REPOSITORY)
    return {
      at: "project",
      why: `${look.repository} is about ${formatBytes(look.bytes)}, and githost opens at most ${formatBytes(LARGEST_REPOSITORY)} of history. Nothing was made here.`,
    };
  if (
    look.private &&
    typed.visibility === "public" &&
    secret.told !== look.repository
  )
    return {
      at: "told",
      why: `${look.repository} is private on GitHub. As a public repository here, anybody could read all of it. Choose Private, or leave it Public to go ahead. Either way, paste the token again, since githost doesn't keep one before a copy begins.`,
    };
  const name = typed.name === "" ? look.repository.split("/")[1]! : typed.name;
  let made: Awaited<ReturnType<typeof createRepository>>;
  try {
    made = await createRepository(s, me, {
      owner: typed.owner,
      name,
      visibility: typed.visibility,
      description: look.description.slice(0, 350),
      start: { kind: "empty" },
    });
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    const held = heldName(e, me, typed.owner, name);
    if (held !== undefined) return { at: "name", ...held };
    const why = e.errors?.[0]?.message ?? e.message;
    return {
      at: "name",
      why: `${typed.owner}/${name} can't be made here: ${why.replace(/\.$/, "")}.`,
    };
  }
  const failed = await beginCopy(s, made.repoId, {
    repository: look.repository,
    token,
  });
  // Made, and not begun: its own page has the same form, and says why. `done` beside `failed` says that part of it was
  // saved (lib/kept-words.ts): without it, whoever sent this is told nothing was, on a page that leads nowhere near it.
  return {
    redirect:
      failed === undefined
        ? githubImportPath(made.full)
        : `${githubImportPath(made.full)}?${new URLSearchParams({ failed, done: "made", from: look.repository })}`,
  };
}
