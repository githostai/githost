// What the form for bringing a project from GitHub (/new/import, githost#1180) was sent, and why GitHub showed nothing.
import type { HttpError } from "@githost/lib/http-error";
import type * as GithubLook from "@githost/repo/github-look";
import { formText } from "../form.ts";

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
  /** githost's own share of what GitHub answers is used up, and a token brings its own. */
  readonly tokenHelps?: true;
}

export const typedIn = (form: FormData): Typed => ({
  project: formText(form, "project").trim(),
  owner: formText(form, "owner"),
  name: formText(form, "name").trim(),
  visibility: formText(form, "visibility") === "public" ? "public" : "private",
});

/** Each part of a project, and what GitHub's form for a token calls the permission to read it. */
const PARTS: Readonly<Record<GithubLook.Part, readonly [string, string]>> = {
  contents: ["code", "Contents"],
  issues: ["issues", "Issues"],
  pulls: ["pull requests", "Pull requests"],
};

/** What GitHub refuses a token that it does show the project to, and what to change on it. */
export function withheldWords(withheld: readonly GithubLook.Part[]): string {
  const all = (n: 0 | 1): string =>
    new Intl.ListFormat("en-US").format(withheld.map((part) => PARTS[part][n]));
  return `GitHub shows that token the project, and refuses it the ${all(0)}. Give the token ${all(1)}, to read, on GitHub, or make another with the link above, which has them all. Then paste it again. Nothing was made here.`;
}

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
            why: "GitHub shows nobody a project at that address. Check how it's spelled. If it's private, open “Is it private on GitHub?” below.",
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
          ? "That token may not read this project. Make one that can, with the link above."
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
            why: `githost has asked GitHub for as much as it may just now. Try again in ${soon}, or go on now with a GitHub token of your own, below.`,
            tokenHelps: true,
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
