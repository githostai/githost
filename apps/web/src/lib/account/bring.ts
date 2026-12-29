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
import { formText } from "../form";
import { beginCopy } from "../repo/github-import";
import type { Services } from "../services/request";
import { createRepository } from "./new-repo";

/** The form as it was sent. The token is never written back to a page. */
export interface Typed {
  readonly project: string;
  readonly owner: string;
  /** "" for the name it has on GitHub. */
  readonly name: string;
  readonly visibility: "private" | "public";
}

/** What a refusal is beside. `told`: nothing's wrong, but private code is about to be everybody's. */
export type BesideOf = "project" | "token" | "name" | "told";

export interface NotBrought {
  readonly at: BesideOf;
  readonly why: string;
}

const NAME = /^[A-Za-z0-9._-]+$/;

export const typedIn = (form: FormData): Typed => ({
  project: formText(form, "project").trim(),
  owner: formText(form, "owner"),
  name: formText(form, "name").trim(),
  visibility: formText(form, "visibility") === "public" ? "public" : "private",
});

/** Why GitHub showed nothing, for whoever is at the form. */
export function lookRefused(
  e: Pick<HttpError, "type" | "message" | "retryAfter">,
  hasToken: boolean,
): NotBrought | undefined {
  const minutes = Math.max(1, Math.ceil((e.retryAfter ?? 60) / 60));
  const soon = minutes === 1 ? "a minute" : `about ${String(minutes)} minutes`;
  switch (e.type) {
    case "github-not-found":
      return hasToken
        ? {
            at: "token",
            why: "With that token, GitHub shows no such project. Check its address, and that the token is for this project.",
          }
        : {
            at: "project",
            why: "GitHub shows nobody a project at that address. Check how it's spelled. If it's private, open “It's private on GitHub” below.",
          };
    case "github-token":
      return {
        at: "token",
        why: "GitHub doesn't accept that token. It may have ended, or been cut short as it was pasted.",
      };
    case "github-forbidden":
      return {
        at: "token",
        why: hasToken
          ? "That token may not read this project. Make one that can, with the link below."
          : "GitHub won't show this project to githost by itself. It takes a token of yours.",
      };
    case "github-unreadable":
      return {
        at: "project",
        why: "GitHub's answer couldn't be read. If the project was renamed there, give its new name.",
      };
    case "github-limit":
      return hasToken
        ? {
            at: "token",
            why: `This token has used up what GitHub answers in an hour. Try again in ${soon}.`,
          }
        : {
            at: "project",
            why: `githost has asked GitHub for as much as it may just now. Try again in ${soon}.`,
          };
    case "github-down":
      return {
        at: "project",
        why: "GitHub isn't answering just now. Try again in a minute.",
      };
    default:
      if (/^repository: /.test(e.message))
        return {
          at: "project",
          why: "Give the project's address on github.com, or its owner and name, such as octocat/hello-world.",
        };
      if (/^token: /.test(e.message))
        return { at: "token", why: "That isn't a GitHub token." };
      return undefined;
  }
}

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
      why: `${look.repository} is private on GitHub. As a public repository here, anybody could read all of it. Choose Private, or press the button again to go ahead.`,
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
  // Made, and not begun: its own page has the same form, and says why.
  return {
    redirect:
      failed === undefined
        ? githubImportPath(made.full)
        : `${githubImportPath(made.full)}?${new URLSearchParams({ failed, from: look.repository })}`,
  };
}
