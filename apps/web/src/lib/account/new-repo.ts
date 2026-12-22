// Creating a repository (/new) on RepoService's create, with web's "create" claim on the viewer's
// seal: the owner by login, the name, its visibility and description. RepoService decides who may
// create where, an org's Tenant deciding for the org; its refusals (422 a name taken or invalid, 409 a deleted repository holding the
// name, 403 another's account or over the plan's limit) come back as the HttpErrors they are.
//
// It may start with a template's files, or with a first commit of a README, a license and a
// .gitignore (rest's starters.ts, which has the lists the form offers).
//
// Bounds, in subrequests: owners 2 (myOrgs: the viewer's home Tenant, the directory's names);
// templatesOf 1; createRepository 1, or 2 for an organization (the directory's account by login
// first), with a template 1 more (its name in the directory), or with first files up to 3 (the
// owner's name for a license that says it, the commit, and once more if it fails).

import * as AccountClient from "@githost/auth/account-client";
import { accountByLogin, repoByName } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as CommitsClient from "@githost/repo/commits-client";
import * as RepoService from "@githost/repo/repo-service-client";
import {
  addFirstFiles,
  firstFiles,
  type Starters,
} from "@githost/rest/starters";
import { onRepo } from "../repo/collab";
import type { Services } from "../services/request";
import { myOrgs } from "./orgs";

/**
 * Whom the viewer may create a repository for, by login: themselves, then the organizations they
 * own (the org's Tenant also lets its members create).
 */
export async function owners(s: Services, me: string): Promise<string[]> {
  const orgs = await myOrgs(s);
  return [me, ...orgs.filter((o) => o.role === "owner").map((o) => o.org)];
}

/** Whom `owner` names: the viewer, or an organization; 404 for neither. */
async function ownerId(
  s: Services,
  me: string,
  owner: string,
): Promise<number> {
  if (s.viewerId !== null && owner.toLowerCase() === me.toLowerCase())
    return s.viewerId;
  s.budget.spend("directory account by login");
  const a = await accountByLogin(await s.directory(), owner);
  if (a?.type !== "Organization")
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "No such owner",
    });
  return a.id;
}

/** What a new repository starts with. */
export type Start =
  | { readonly kind: "empty" }
  /** A template's files: `template` is its owner/name; every branch, or its default one alone. */
  | {
      readonly kind: "template";
      readonly template: string;
      readonly everyBranch: boolean;
    }
  | ({ readonly kind: "files" } & Starters);

/** The template a start names, as repo's create takes it; 422 for a name nobody has. */
async function templateOf(
  s: Services,
  start: Start,
): Promise<RepoService.CreateBody["template"]> {
  if (start.kind !== "template") return undefined;
  const [owner = "", name = "", ...more] = start.template.trim().split("/");
  s.budget.spend("directory repo by name");
  const t =
    more.length > 0
      ? undefined
      : await repoByName(await s.directory(), owner, name);
  if (t === undefined)
    throw new HttpError({
      status: 422,
      type: "validation",
      message: `there's no template ${start.template}`,
    });
  return {
    id: t.id,
    name: t.owner + "/" + t.name,
    everyBranch: start.everyBranch,
  };
}

/** The name an account's license says: its own, else its login. */
async function holderOf(s: Services, accountId: number): Promise<string> {
  const e = await s.env();
  const a = await s.withSeal((on) => {
    s.budget.spend("auth account");
    return AccountClient.getAccount(
      { AccountDomain: e.AccountDomain, token: on ?? undefined },
      { accountId },
    );
  });
  return a.name === "" ? a.login : a.name;
}

/**
 * Creates `owner/name`; answers its full name, and why its first files aren't in it when they
 * couldn't be added: it's made by then, so that isn't a refusal, and a push starts it.
 */
export async function createRepository(
  s: Services,
  me: string,
  b: {
    readonly owner: string;
    readonly name: string;
    readonly visibility: "private" | "public";
    readonly description: string;
    readonly start: Start;
  },
): Promise<{ readonly full: string; readonly empty: string | undefined }> {
  const id = await ownerId(s, me, b.owner);
  const template = await templateOf(s, b.start);
  const files =
    b.start.kind === "files"
      ? await firstFiles(b.start, b, () => holderOf(s, id))
      : [];
  const created = await s.withSeal(async () => {
    s.budget.spend("repo create");
    return RepoService.createRepo(
      {
        RepoService: (await s.env()).RepoService,
        token: await s.claim("repo", "create"),
      },
      {
        owner: { id },
        name: b.name,
        visibility: b.visibility,
        description: b.description !== "" ? b.description : null,
        template,
      },
    );
  });
  let empty: string | undefined;
  try {
    await addFirstFiles(files, (first) =>
      onRepo(s, "repo first files", (a) =>
        CommitsClient.commitFiles(a, created.repoId, first),
      ),
    );
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    empty = error.message;
  }
  return { full: `${b.owner}/${created.name}`, empty };
}
