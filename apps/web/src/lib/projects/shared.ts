// "Shared with you", under a person's own Projects: who gave them a role by name on a Project, and the last few of each
// one's that did (githost#1175). The directory lists them by owner, however many there are, in one read; whether a role
// still counts is its owner's Tenant's to say, asked for the owners on the page and no more (SHARED_OWNERS), at once
// and each for OWNER_MS at most. One that doesn't answer in time is named, and nothing of theirs shown.
import {
  SHARED_OWNERS,
  sharedProjects,
  type DirectoryProject,
  type SharedCursor,
  type SharedFrom,
} from "@githost/directory/project-reads";
import { HttpError } from "@githost/lib/http-error";
import * as ProjectsClient from "@githost/repo/projects-client";
import * as TenantClient from "@githost/repo/tenant";
import { ownerProjectsPath } from "../format";
import { LATE, orLate } from "../repo/front";
import type { Services } from "../services/request";
import { onProject } from "./on-project";

/** How long the page waits for an owner's Tenant to say whether the roles still count. */
const OWNER_MS = 2_000;

/** An owner who shared Projects with the viewer. */
export interface SharedOwner {
  readonly login: string;
  readonly type: DirectoryProject["ownerType"];
  /** All of that owner's Projects the viewer may see. */
  readonly href: string;
  readonly projects: readonly SharedProject[];
}

/** One of their Projects, and the viewer's own agents that it gives a role too. */
export interface SharedProject {
  readonly project: DirectoryProject;
  readonly agents: readonly string[];
}

export interface Shared {
  readonly owners: readonly SharedOwner[];
  /** Whose couldn't be checked just now. */
  readonly unchecked: readonly string[];
  /** The `shared` of the page after this one; undefined on the last. */
  readonly next: string | undefined;
  /** This isn't the first page of them. */
  readonly paged: boolean;
}

const AT = /^(\d{1,16})-(\d{1,16})$/;

/** The page's place in the owners, as its address carries it (`?shared=`). */
export function sharedAt(url: URL): SharedCursor | undefined {
  const m = AT.exec(url.searchParams.get("shared") ?? "");
  return m === null ? undefined : { at: Number(m[1]), ownerId: Number(m[2]) };
}

/** What of an owner's still counts, as their Tenant says: LATE where it didn't say. */
async function counted(
  s: Services,
  owner: SharedFrom,
): Promise<readonly SharedProject[] | typeof LATE> {
  const e = await s.env();
  const word = await orLate(
    s.withSeal((on) => {
      s.budget.spend("tenant project standing");
      return TenantClient.standing(
        { TenantDomain: e.TenantDomain, token: on ?? undefined },
        { tenantId: owner.ownerId },
      );
    }),
    OWNER_MS,
  ).catch((): typeof LATE => LATE);
  if (word === LATE) return LATE;
  // None for one of its owners, whose list has all of them: nobody shared those.
  const { named } = word;
  return named === null
    ? []
    : owner.projects.filter((p) => p.givenAt > named.since);
}

/** 1 subrequest, and 1 for each owner on the page: SHARED_OWNERS + 1 at most. */
export async function readShared(
  s: Services,
  viewerId: number,
  after: SharedCursor | undefined,
): Promise<Shared> {
  s.budget.spend("directory shared projects");
  const { owners, next } = await sharedProjects(
    await s.directory(),
    viewerId,
    after,
  );
  const asked = await Promise.all(
    owners
      .slice(0, SHARED_OWNERS)
      .map(async (owner) => ({ owner, projects: await counted(s, owner) })),
  );
  return {
    owners: asked.flatMap(({ owner, projects }) =>
      projects === LATE || projects.length === 0
        ? []
        : [
            {
              login: owner.login,
              type: owner.type,
              href: ownerProjectsPath(
                owner.type === "Organization" ? "orgs" : "users",
                owner.login,
              ),
              projects,
            },
          ],
    ),
    unchecked: asked.flatMap(({ owner, projects }) =>
      projects === LATE ? [owner.login] : [],
    ),
    next:
      next === undefined
        ? undefined
        : `${String(next.at)}-${String(next.ownerId)}`,
    paged: after !== undefined,
  };
}

/** The first agent by name, and how many more, however many there are. */
export const agentNames = ([first = "", ...rest]: readonly string[]): string =>
  rest.length === 0
    ? first
    : rest.length === 1
      ? `${first} and ${rest[0] ?? ""}`
      : `${first} and ${String(rest.length)} more`;

/** What Leave's form says of the row it was pressed in, to be said back: the row goes with the role. */
export interface Leaving {
  readonly projectId: number;
  /** Whose it is, by login, and its number: never its title, which is whatever that owner wrote. */
  readonly owner: string;
  readonly number: string;
  /** The viewer's agents that it names (agentNames), "" for none, and whether there's more than one. */
  readonly agents: string;
  readonly several: boolean;
  /** Take those off too. */
  readonly withAgents: boolean;
}

/** What the page says once they've left, with the agents that stay: nothing here shows those again. */
function leftWords(l: Leaving): string {
  const left = `You left ${l.owner}'s project #${l.number}`;
  if (l.agents === "") return `${left}.`;
  if (l.withAgents) return `${left}, and took ${l.agents} off it.`;
  return (
    `${left}. ` +
    (l.several
      ? `Your agents ${l.agents} still have a role there`
      : `Your agent ${l.agents} still has a role there`) +
    `, which ${l.owner} can take away.`
  );
}

/**
 * Leave a Project: the role it gives the viewer by name given up, and their agents' with it if they said so (1). What it says once done: the same where they have
 * none any more, which is what they wanted.
 */
export async function leaveProject(
  s: Services,
  leaving: Leaving,
): Promise<{ readonly done: string } | { readonly failed: string }> {
  try {
    await onProject(s, "project leave", (a) =>
      ProjectsClient.leave(a, leaving.projectId, leaving.withAgents),
    );
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    if (e.status !== 404) return { failed: e.message };
    // They have no role any more, which is what they wanted; but only somebody leaving takes their agents off.
    if (leaving.withAgents && leaving.agents !== "")
      return {
        failed:
          `You'd already left ${leaving.owner}'s project #${leaving.number}, so ${leaving.agents} ` +
          (leaving.several
            ? `weren't taken off. ${leaving.owner} can take away their roles.`
            : `wasn't taken off. ${leaving.owner} can take away its role.`),
      };
  }
  return { done: leftWords(leaving) };
}
