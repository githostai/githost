// `repos`: the caller's repositories through repo's merged
// reads (`GET /reads/repos`, purpose `reads`), one call. Its description and input schema are the
// gateway's (apps/gateway/src/mcp/tools.ts); `after` carries the reads' opaque cursor, which the
// previous answer's `next_after` hands back, and a limit over the reads' page of 100 reads 100.
import { getAccount } from "@githost/auth/account-client";
import { accountByLogin, isAgentId, repoByName } from "@githost/directory/read";
import { commitFiles } from "@githost/repo/commits-client";
import { repos as readRepos } from "@githost/repo/reads";
import * as GithubImportClient from "@githost/repo/github-import-client";
import * as RepoClient from "@githost/repo/repo-client";
import { createRepo } from "@githost/repo/repo-service-client";
import * as TenantClient from "@githost/repo/tenant";
import { HttpError } from "@githost/lib/http-error";
import { liftedBy } from "@githost/lib/lifted-by";
import { LARGEST_REPOSITORY } from "@githost/repo/too-large";
import { formatBytes } from "@githost/lib/plan-config";
import { namesOf } from "@githost/rest/names";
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
  type ToolArgs,
  type ToolContext,
  type ToolResult,
} from "./tool.ts";

/** The reads' page: at most this many repositories in one answer (reads.ts ReposQuery). */
const READS_PAGE = 100;

/** What reads a repository's people at its owner's Tenant is asked for. */
const ACCESS_PURPOSE = "access";
/** People one page of a role names. */
const ACCESS_PAGE = 100;
/** Names of one role the sentence says. */
const SAID = 5;

/** `none`: an agent held to nothing here by whoever it acts for. */
const ACCESS_ROLES = [
  "admin",
  "maintain",
  "write",
  "triage",
  "read",
  "none",
] as const;

/** How somebody came by a role, in words. */
function cameBy(s: TenantClient.Reach.Source, owner: string): string {
  switch (s.kind) {
    case "owner":
      return "owns it";
    case "org":
      return s.owns === true
        ? "an owner of " + owner
        : "every member of " + owner + " has it";
    case "team":
      return "through the team " + (s.team ?? "");
    case "all":
      return "a role on all of " + owner + "'s repositories";
    case "direct":
      return "given by name";
  }
}

/**
 * `repos` with `repo`: who can get into it and how (githost#1196), as its settings page has them and under the same
 * rule: the owner's Tenant says who may ask, and whom they're shown. Calls: the directory's read of the name, the
 * Tenant's, and the names (3).
 */
async function whoCanGetIn(a: ToolArgs, ctx: ToolContext): Promise<ToolResult> {
  const r = repoName(a);
  if (typeof r === "string") return badArguments(r);
  const asked = str(a, "role");
  const role = ACCESS_ROLES.find((x) => x === asked);
  if (asked !== undefined && role === undefined)
    return badArguments("role is one of " + ACCESS_ROLES.join(", "));
  const after = str(a, "after") ?? null;
  if (after !== null && role === undefined)
    return badArguments("after goes with the role it continues");
  const limit = int(a, "limit", 1, 500);
  if (typeof limit === "string") return badArguments(limit);
  const found = await resolve(ctx, r.owner, r.name, []);
  if (isResult(found)) return found;
  const { id, ownerId } = found.repo;
  if (isAgentId(ownerId))
    return badArguments("an agent's own repository has only that agent");
  const people = await ctx.call(
    "repo",
    (token) =>
      TenantClient.peopleByRole(
        { TenantDomain: ctx.bindings.TenantDomain, token },
        { tenantId: ownerId },
        {
          repoId: id,
          role: role === "none" ? null : role,
          after,
          limit: Math.min(limit ?? ACCESS_PAGE, ACCESS_PAGE),
        },
      ),
    ACCESS_PURPOSE,
  );
  const names = await namesOf(
    { directory: ctx.directory },
    [],
    people.groups.flatMap((g) =>
      g.people.flatMap((p) => [
        p.accountId,
        ...(p.limitedBy === null ? [] : [p.limitedBy.accountId]),
      ]),
    ),
  );
  const full = r.owner + "/" + r.name;
  const groups = people.groups.map((g) => ({
    role: g.role ?? "none",
    total: g.total,
    next: g.next,
    rows: g.people.flatMap((p) => {
      const who = names.accounts.get(p.accountId);
      const saving = p.saving === true;
      // Deleted since, or retired: it reaches nothing again. One still saving its work can push until that's done.
      if (who === undefined || (names.retired.has(p.accountId) && !saving))
        return [];
      const { limitedBy } = p;
      const limited = liftedBy(p.sources) === undefined;
      return [
        {
          login: who.login,
          access: g.role ?? "none",
          how: p.sources.map((s) => ({
            by: cameBy(s, r.owner),
            access: s.role,
          })),
          ...(p.refs === null || !limited ? {} : { only_refs: p.refs }),
          ...(p.paths === null || !limited ? {} : { only_paths: p.paths }),
          ...(limitedBy === null
            ? {}
            : {
                limited_by: {
                  login:
                    names.accounts.get(limitedBy.accountId)?.login ?? "ghost",
                  access: limitedBy.role ?? "none",
                },
              }),
          ...(saving
            ? { until: "retired, and keeps this role until its work is saved" }
            : {}),
          // Its role is there, and it can't use it now.
          ...(saving || who.waits === undefined ? {} : { off: who.waits.why }),
        },
      ];
    }),
  }));
  const says = groups.flatMap((g) => {
    const on = g.rows.filter((x) => x.off === undefined);
    const off = g.rows.length - on.length;
    // The page's rows are fewer than the group where it goes on, and where one of them is gone.
    const more =
      g.next === null || g.total === null
        ? 0
        : g.total -
          people.groups.flatMap((x) =>
            (x.role ?? "none") === g.role ? x.people : [],
          ).length;
    const rest = on.length - Math.min(on.length, SAID);
    const said = [
      ...on.slice(0, SAID).map((x) => x.login),
      ...(rest > 0 ? [String(rest) + (rest === 1 ? " other" : " others")] : []),
      ...(off > 0 ? [String(off) + " that can't use it now"] : []),
      ...(more > 0 ? [String(more) + " not on this page"] : []),
    ];
    return said.length === 0
      ? []
      : [
          (g.role === "none" ? "held to nothing" : g.role) +
            ": " +
            said.join(", "),
        ];
  });
  return toolResult(
    false,
    {
      full_name: full,
      access: groups.flatMap((g) => g.rows),
      // A role's `next`: ask again with that `role`, and it as `after`.
      next: Object.fromEntries(
        groups.flatMap((g) => (g.next === null ? [] : [[g.role, g.next]])),
      ),
      ...(people.trimmed
        ? {
            withheld:
              "You're shown who was given a role by name, not who has one through " +
              r.owner +
              " or its teams. One of those can also lift the limits shown here.",
          }
        : {}),
    },
    "Who can get into " +
      full +
      (says.length === 0
        ? ": nobody listed"
        : ", by role: " + says.join("; ")) +
      ".",
  );
}

const repos: Tool = {
  name: "repos",
  title: "Repositories",
  description:
    "The repositories you hold a role on, or with `repo`, who can get into that one and how. The list has each one's default branch and last push; pass full_name (owner/name) as other tools' repo. With `repo`, each person and agent with their `access`, highest first: 20 a role, and `next` has the `after` to give with `role` for more of one. `off`: it can't use its role now. Teams are under `how`; invitations nobody has accepted aren't there.",
  inputSchema: object(
    {
      repo: {
        type: "string",
        description: 'Who can get into this one, "owner/name".',
      },
      role: {
        type: "string",
        enum: [...ACCESS_ROLES],
        description: "With `repo`: only who has this.",
      },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: 500,
        description: "At most this many (default 100).",
      },
      after: {
        type: "string",
        description:
          "Continue after this repository name: the previous answer's `next_after`, which is null on the last page. With `repo`, a role's `next`.",
      },
    },
    [],
  ),
  annotations: { title: "Repositories", ...READ },
  purpose: "reads",
  otherPurposes: [ACCESS_PURPOSE, COLLAB_PURPOSE],
  // The merged read alone; with `repo`, whoCanGetIn's three.
  bound: 3,
  write: false,
  async handler(a, ctx) {
    if (a.repo !== undefined) return await whoCanGetIn(a, ctx);
    if (a.role !== undefined) return badArguments("role goes with repo");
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
    "Makes a repository as you: under your own account (an agent's: its owner's) by default, or under an organization you own (`owner`). Private unless `visibility` is public. It's empty unless you ask for a first commit (`readme`, `license`, `gitignore`) or give a `template`, whose files arrive in one commit a moment after the answer, without its history. A fine-grained token needs every repository and administration: write. An agent may always make a private one in its person's account, writes there, and may delete it (delete_repository) while it's its own. Answers its full_name (other tools' `repo`), its clone URL and page, and the first steps.",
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
          "`owner/name` of a public project on github.com to copy, issues and releases too; you hear when it ends. For a private one, its person goes to /new/import: never take their token.",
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
