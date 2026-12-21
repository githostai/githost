// Who's waiting for access to a repository, and which agents made it, by login, for its export
// (rest/export-ops.ts). One the directory has no live account for is in `unnamed`, by id, and left
// out: an invitation needs whoever it's to and whoever it's from.
//
// Subrequests: the names in one directory read (1; none for an empty page).
import { namedByIds, type Named, type Reads } from "@githost/directory/read";
import type * as Waiting from "@githost/repo/waiting";

/** An invitation nobody has answered, its people by login. */
interface Saved extends Pick<
  Waiting.Waiting,
  "role" | "refs" | "paths" | "createdAt" | "expiresAt"
> {
  /** Who it's to. */
  readonly login: string;
  /** Who it's from. */
  readonly by: string;
}

interface SavedPage {
  readonly invitations: readonly Saved[];
  /** Whom one is to, where they or whoever it's from have no name here any more: it isn't in the export. */
  readonly unnamed: readonly number[];
  readonly next: number | null;
}

/** The login of `id`, unless it has none or its account is retired. */
function liveLogin(named: Named, id: number): string | undefined {
  const who = named.accounts.get(id) ?? named.agents.get(id);
  return who === undefined || who.retiredAt !== undefined
    ? undefined
    : who.login;
}

/** A Tenant's page with everyone by login: the names in one read (1; none for an empty page). */
async function savedPage(
  directory: Reads,
  page: Waiting.WaitingPage,
): Promise<SavedPage> {
  const named = await namedByIds(
    directory,
    page.invitations.flatMap((i) => [i.inviteeId, i.invitedBy]),
  );
  const invitations: Saved[] = [];
  const unnamed: number[] = [];
  for (const i of page.invitations) {
    const login = liveLogin(named, i.inviteeId);
    const by = liveLogin(named, i.invitedBy);
    if (login === undefined || by === undefined) {
      unnamed.push(i.inviteeId);
      continue;
    }
    const { role, refs, paths, createdAt, expiresAt } = i;
    invitations.push({ login, role, refs, paths, by, createdAt, expiresAt });
  }
  return { invitations, unnamed, next: page.next };
}

/** A repository's makers by login: the names in one read (1; none for none). */
async function savedMakers(
  directory: Reads,
  { agentIds }: Waiting.Makers,
): Promise<{
  readonly agents: readonly string[];
  readonly unnamed: readonly number[];
}> {
  const named = await namedByIds(directory, agentIds);
  const agents: string[] = [];
  const unnamed: number[] = [];
  for (const id of agentIds) {
    const login = liveLogin(named, id);
    if (login === undefined) unnamed.push(id);
    else agents.push(login);
  }
  return { agents, unnamed };
}

export { savedMakers, savedPage };
