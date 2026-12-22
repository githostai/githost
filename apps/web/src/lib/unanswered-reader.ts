// What a page that got no answer may say of what it's about (githost#787). A private repository, Project
// or agent reads as missing to whoever may not see it, so "it isn't answering" would tell a stranger it's
// there. So others than the silent one are asked: the directory, whose it is and whether it's public, and
// its owner's Tenant, whether this reader reads it. Where they say not, it's "Not found", as on any other
// day. When the Tenant is silent too, somebody signed in is told that the page isn't answering, and no
// name: "Not found" would tell somebody who works there that it's gone. Signed out, it stays "Not found".
import {
  accountByLogin,
  namedRepo,
  publicRepo,
  reads,
  repoByName,
} from "@githost/directory/read";
import { projectByNumber } from "@githost/directory/project-reads";
import * as TenantClient from "@githost/repo/tenant";
import { TOP_LEVEL } from "./nav";
import type { Services } from "./services/request";
import { KNOWN_WITHIN_MS } from "./unanswered";

/** `name`: what isn't answering; null on the reader's own pages, those about no one thing, and where nobody could say. */
export type Silence =
  | { readonly known: false }
  | { readonly known: true; readonly name: string | null };

const HIDDEN: Silence = { known: false };
const UNNAMED: Silence = { known: true, name: null };
const TOP = new Set<string>(TOP_LEVEL);

/** Whether the reader is one of `ownerId`'s own, and which of `repos` they read: its Tenant's word. */
async function standing(
  s: Services,
  ownerId: number,
  repos: readonly number[],
): Promise<{
  readonly owns: boolean;
  readonly inside: boolean;
  readonly reads: boolean;
}> {
  const { TenantDomain } = await s.env();
  const r = await TenantClient.standingWith(
    { TenantDomain, token: s.seal ?? undefined },
    { tenantId: ownerId },
    repos,
  );
  const owns = r.standing === "owner" || r.standing === "owner-reader";
  return {
    owns,
    inside: owns || r.standing === "member",
    reads: repos.length > 0 && repos.every((id) => r.readable.includes(id)),
  };
}

async function repository(
  s: Services,
  owner: string,
  repo: string,
): Promise<Silence> {
  const found = await repoByName(await s.directory(), owner, repo);
  if (found === undefined) return HIDDEN;
  const { facts } = await s.env();
  // A wiki is known to whoever may know of its repository.
  const shownAs = /\.wiki$/i.test(repo)
    ? ((await namedRepo(await s.directory(), owner, repo))?.shownAs ?? found.id)
    : found.id;
  const may =
    found.ownerId === s.viewerId ||
    (await publicRepo(reads(facts), shownAs).catch(() => false)) ||
    (await standing(s, found.ownerId, [shownAs])).reads;
  return may ? { known: true, name: `${found.owner}/${found.name}` } : HIDDEN;
}

async function project(
  s: Services,
  owner: string,
  number: number,
): Promise<Silence> {
  const found = await projectByNumber(await s.directory(), owner, number);
  if (found === undefined) return HIDDEN;
  if (found.public || found.ownerId === s.viewerId)
    return { known: true, name: found.title };
  // A member may not be able to open it (its base role can be none): told which one, not what it's called.
  const { owns, inside } = await standing(s, found.ownerId, []);
  if (!inside) return HIDDEN;
  return {
    known: true,
    name: owns
      ? found.title
      : `${found.ownerLogin}'s Project #${String(number)}`,
  };
}

/** A person or an organization, whose being there is no secret, or an agent of theirs, which is. */
async function account(
  s: Services,
  login: string,
  agent: string | undefined,
): Promise<Silence> {
  const found = await accountByLogin(await s.directory(), login);
  if (found === undefined) return HIDDEN;
  if (agent === undefined) return { known: true, name: found.login };
  const may =
    found.id === s.viewerId || (await standing(s, found.id, [])).inside;
  return may ? { known: true, name: `${found.login}/${agent}` } : HIDDEN;
}

function asked(path: string, s: Services): Promise<Silence> {
  const [first = "", second, third, fourth] = path
    .split("/")
    .slice(1)
    .map((x) => decodeURIComponent(x));
  if ((first === "orgs" || first === "users") && second !== undefined)
    return third === "projects" && /^\d+$/.test(fourth ?? "")
      ? project(s, second, Number(fourth))
      : account(s, second, undefined);
  if (first === "agents" && second !== undefined && second !== "stopped")
    return account(s, second, third === "" ? undefined : third);
  // Home, their settings, their lists: the reader's own, or nobody's.
  if (first === "" || TOP.has(first)) return Promise.resolve(UNNAMED);
  return second === undefined || second === ""
    ? account(s, first, undefined)
    : repository(s, first, second);
}

/**
 * What the page at `path` may say to its reader, who asked for it and got no answer. At most three
 * subrequests more, apart from the page's own, on a page that made only some of those.
 */
export async function silenceAt(path: string, s: Services): Promise<Silence> {
  // The repository itself let them in, and it was a later read that went unanswered.
  if (s.readRepo !== null) return { known: true, name: s.readRepo };
  // Nobody said either way.
  const unsaid = s.viewerId === null ? HIDDEN : UNNAMED;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<Silence>((r) => {
    timer = setTimeout(() => r(unsaid), KNOWN_WITHIN_MS);
  });
  try {
    return await Promise.race([asked(path, s), late]);
  } catch {
    return unsaid;
  } finally {
    clearTimeout(timer);
  }
}
