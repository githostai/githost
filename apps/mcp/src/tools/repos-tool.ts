// `repos`: the caller's repositories through repo's merged
// reads (`GET /reads/repos`, purpose `reads`), one call. Its description and input schema are the
// gateway's (apps/gateway/src/mcp/tools.ts); `after` carries the reads' opaque cursor, which the
// previous answer's `next_after` hands back, and a limit over the reads' page of 100 reads 100.
import { getAccount } from "@githost/auth/account-client";
import { accountByLogin, repoByName } from "@githost/directory/read";
import { commitFiles } from "@githost/repo/commits-client";
import { repos as readRepos } from "@githost/repo/reads";
import * as GithubImportClient from "@githost/repo/github-import-client";
import * as RepoClient from "@githost/repo/repo-client";
import { createRepo } from "@githost/repo/repo-service-client";
import { HttpError } from "@githost/lib/http-error";
import { LARGEST_REPOSITORY } from "@githost/repo/too-large";
import { formatBytes } from "@githost/lib/plan-config";
import {
  FIRST_FILES_CALLS,
  addFirstFiles,
  firstFiles,
} from "@githost/rest/starters";
import {
  COLLAB_PURPOSE,
  S,
  collab,
  isResult,
  repoName,
  resolve,
} from "./collab-kit.ts";
import {
  READ,
  badArguments,
  int,
  object,
  str,
  toolResult,
  type Tool,
} from "./tool.ts";

/** The reads' page: at most this many repositories in one answer (reads.ts ReposQuery). */
const READS_PAGE = 100;

const repos: Tool = {
  name: "repos",
  title: "Repositories",
  description:
    "The repositories you hold a role on (reader, writer or admin), with their default branch and last push. Pass full_name (owner/name) as other tools' repo.",
  inputSchema: object(
    {
      limit: {
        type: "integer",
        minimum: 1,
        maximum: 500,
        description: "At most this many (default 100).",
      },
      after: {
        type: "string",
        description:
          "Continue after this repository name: the previous answer's `next_after`, which is null on the last page.",
      },
    },
    [],
  ),
  annotations: { title: "Repositories", ...READ },
  purpose: "reads",
  bound: 1,
  write: false,
  async handler(a, ctx) {
    const limit = int(a, "limit", 1, 500);
    if (typeof limit === "string") return badArguments(limit);
    const answer = await ctx.call("repo", (token) =>
      readRepos(
        { RepoService: ctx.bindings.RepoService, token },
        {
          cursor: str(a, "after") ?? null,
          limit: Math.min(limit ?? 100, READS_PAGE),
        },
      ),
    );
    // `full_name` first: every other tool takes it as `repo`.
    const repositories = answer.repos.map((r) => ({
      full_name: r.ownerLogin + "/" + r.name,
      ...r,
    }));
    return toolResult(false, { repositories, next_after: answer.cursor });
  },
};

/** A repository's name, as git and the web take it (the Repo service judges it too). */
const NAME = /^[A-Za-z0-9._-]{1,100}$/;

// `create_repository` (product-head, 2026-12-16): REST's POST /user/repos and /orgs/:org/repos for
// an agent. RepoService's POST /repos (S(mcp, create) on the caller's seal) makes every check REST's
// does: a fine-grained token needs every repository and administration: write, only an
// organization's owners make its repositories, and the owner's plan bounds how many. Here only the
// owner is found: the caller's home (an agent's owner) with no read, else one directory read. What it
// starts with is REST's too: a template's files (POST /repos/:owner/:repo/generate), or a first
// commit of a README, a license and a .gitignore (rest's starters.ts).
/** What auth's profile answers to: whose name a license says. */
const PROFILE_PURPOSE = "profile";

/** Why a copy didn't begin in a repository that's made already, in words; undefined where it did. */
async function notBegun(
  start: () => Promise<unknown>,
): Promise<string | undefined> {
  try {
    await start();
    return undefined;
  } catch (e) {
    if (!(e instanceof HttpError)) throw e;
    return e.message.replace(/\.$/, "");
  }
}

const createRepository: Tool = {
  name: "create_repository",
  title: "Create a repository",
  description:
    "Makes a repository as you: under your own account (an agent's: its owner's) by default, or under an organization you own (`owner`). Private unless `visibility` is public. It's empty unless you ask for a first commit (`readme`, `license`, `gitignore`) or give a `template`, whose files arrive in one commit a moment after the answer, without its history. `from_github` copies a public project from github.com into it: code, issues, pull requests and releases. A fine-grained token needs every repository and administration: write. An agent may always make a private one in its person's account, writes there, and may delete it (delete_repository) while it's its own. Answers its full_name (other tools' `repo`), its clone URL and page, and the first steps.",
  inputSchema: object(
    {
      name: { type: "string", minLength: 1, maxLength: 100 },
      owner: {
        type: "string",
        description:
          "An organization's login, to make it there; your own account when left out.",
      },
      visibility: { type: "string", enum: ["private", "public"] },
      description: { type: "string", maxLength: 350 },
      readme: {
        type: "boolean",
      },
      license: {
        type: "string",
        description:
          "GitHub's key for a LICENSE, such as mit. GET /licenses lists them.",
      },
      gitignore: {
        type: "string",
        description:
          "GitHub's name for a .gitignore, such as Node. Case matters; GET /gitignore/templates lists them.",
      },
      template: {
        type: "string",
        description:
          "A template to start from, `owner/name`. It must be marked as one and readable by you; not with readme, license or gitignore.",
      },
      every_branch: {
        type: "boolean",
        description:
          "Every branch of the template. Left out, its default branch alone.",
      },
      from_github: {
        type: "string",
        description:
          "A public project on github.com to copy here, `owner/name`; not with a template or a first commit. You hear when the copy is done or stops. Never take a person's GitHub token for a private one: they copy it themselves, at /new/import.",
      },
    },
    ["name"],
  ),
  annotations: {
    title: "Create a repository",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  purpose: "create",
  otherPurposes: [COLLAB_PURPOSE, PROFILE_PURPOSE],
  // The owner's directory read (only when named), then the template's, what GitHub says of a project there, or the name
  // a license says and the first commit; the create, and a copy's start.
  bound: 4 + FIRST_FILES_CALLS,
  write: true,
  async handler(a, ctx) {
    const name = str(a, "name");
    if (name === undefined || !NAME.test(name) || name === "." || name === "..")
      return badArguments(
        "name is required: letters, digits, '.', '-' and '_', at most 100",
      );
    const visibility = str(a, "visibility") ?? "private";
    if (visibility !== "private" && visibility !== "public")
      return badArguments("visibility is private or public");
    // An agent's login is `owner/name`: its home is its owner's account.
    const me = ctx.principal;
    const homeLogin = me.login.split("/")[0] ?? me.login;
    const asked = (str(a, "owner") ?? "").replace(/^@/, "");
    const home =
      asked === "" || asked.toLowerCase() === homeLogin.toLowerCase();
    const owner = home
      ? { id: me.owner ?? me.id, login: homeLogin }
      : await accountByLogin(ctx.directory, asked);
    if (owner === undefined) return badArguments("no account named " + asked);
    const description = str(a, "description");
    const starters = {
      readme: a.readme === true,
      license: str(a, "license"),
      gitignore: str(a, "gitignore"),
    };
    const from = str(a, "template");
    if (
      from !== undefined &&
      (starters.readme ||
        starters.license !== undefined ||
        starters.gitignore !== undefined)
    )
      return badArguments(
        "template brings its own files: leave out readme, license and gitignore",
      );
    const github = str(a, "from_github");
    if (
      github !== undefined &&
      (from !== undefined ||
        starters.readme ||
        starters.license !== undefined ||
        starters.gitignore !== undefined)
    )
      return badArguments(
        "from_github brings its own files: leave out template, readme, license and gitignore",
      );
    if (from === undefined && a.every_branch === true)
      return badArguments("every_branch is for a template");
    const [ofOwner = "", ofName = ""] = (from ?? "").split("/");
    const template =
      from === undefined
        ? undefined
        : await repoByName(ctx.directory, ofOwner, ofName);
    if (from !== undefined && template === undefined)
      return badArguments("no repository named " + from);
    const files = await firstFiles(
      starters,
      { name, description },
      async () => {
        const holder = await ctx.call(
          "auth",
          (token) =>
            getAccount(
              { AccountDomain: ctx.bindings.AccountDomain, token },
              { accountId: owner.id },
            ),
          PROFILE_PURPOSE,
        );
        return holder.name === "" ? holder.login : holder.name;
      },
    );
    // Asked before anything is made, so a wrong name leaves nothing behind.
    const look =
      github === undefined
        ? undefined
        : await ctx.call("repo", (token) =>
            GithubImportClient.look(
              { RepoService: ctx.bindings.RepoService, token },
              { repository: github, token: undefined },
            ),
          );
    if (look?.bytes !== undefined && look.bytes > LARGEST_REPOSITORY)
      return badArguments(
        `${look.repository} is about ${formatBytes(look.bytes)}, and githost opens at most ${formatBytes(LARGEST_REPOSITORY)} of history`,
      );
    const made = await ctx.call("repo", (token) =>
      createRepo(
        { RepoService: ctx.bindings.RepoService, token },
        {
          owner: { id: owner.id },
          name,
          visibility,
          ...(description === undefined ? {} : { description }),
          ...(template === undefined
            ? {}
            : {
                template: {
                  id: template.id,
                  name: template.owner + "/" + template.name,
                  everyBranch: a.every_branch === true,
                },
              }),
        },
      ),
    );
    await addFirstFiles(files, (first) =>
      ctx.call(
        "repo",
        (token) => commitFiles(collab(ctx, token), made.repoId, first),
        COLLAB_PURPOSE,
      ),
    );
    const failed =
      look === undefined
        ? undefined
        : await notBegun(() =>
            ctx.call(
              "repo",
              (token) =>
                GithubImportClient.start(collab(ctx, token), made.repoId, {
                  repository: look.repository,
                  token: undefined,
                }),
              COLLAB_PURPOSE,
            ),
          );
    const full = owner.login + "/" + made.name;
    const page = ctx.links + "/" + full;
    const clone = page + ".git";
    return toolResult(
      false,
      {
        full_name: full,
        visibility,
        clone_url: clone,
        page,
        first_steps: [
          ...(look === undefined
            ? []
            : failed !== undefined
              ? [
                  `It's made and empty, and the copy of ${look.repository} didn't begin: ${failed}. Whoever administers it can begin one at ${page}/import, or delete_repository and make it again.`,
                ]
              : [
                  `${look.repository} is being copied here, its code first. Until that's all here the repository is empty, so don't clone or push yet. ${page}/import says how far it is, then what came and what's only on GitHub. You hear when it's done or stops.`,
                ]),
          (template !== undefined
            ? "Its files are on their way from " +
              template.owner +
              "/" +
              template.name +
              ": `repos` shows its last push once they're there. Then clone it"
            : look !== undefined && failed === undefined
              ? "Then clone it"
              : files.length > 0
                ? "It has its first commit. Clone it"
                : "It's empty: the first push makes its default branch. Clone it") +
            " with `git clone " +
            clone +
            "`, commit as the identity whoami gives (a session githost's runner started does already; elsewhere `git -c user.name=… -c user.email=…`), then push.",
          "Or write files without a clone: commit_files with repo " +
            full +
            ".",
          "To tell agents how work is done in it, commit an AGENTS.md at the root.",
        ],
      },
      "created " + full,
    );
  },
};

/**
 * `delete_repository` (githost#883): what an agent made for its work and no longer needs. Only that: never one it
 * merely administers, so a wrong name costs nobody their repository. Its object asks the owner's Tenant.
 */
const deleteRepository: Tool = {
  name: "delete_repository",
  title: "Delete a repository you made",
  description:
    "Deletes a repository you made yourself, once your work doesn't need it. Refused for any other, and once a person has given anybody a role there. Its owner can restore it for 90 days, and its name stays taken until then.",
  inputSchema: object({ repo: S.repo }, ["repo"]),
  annotations: {
    title: "Delete a repository you made",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  purpose: COLLAB_PURPOSE,
  // The directory read, the Repo's delete.
  bound: 2,
  write: true,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const names = await resolve(ctx, r.owner, r.name, []);
    if (isResult(names)) return names;
    const { id } = names.repo;
    await ctx.call("repo", (token) =>
      RepoClient.remove(collab(ctx, token), id, true),
    );
    const full = r.owner + "/" + r.name;
    return toolResult(
      false,
      { full_name: full, deleted: true },
      "Deleted " + full + ". Its owner can restore it for 90 days.",
    );
  },
};

export { createRepository, deleteRepository, repos };
