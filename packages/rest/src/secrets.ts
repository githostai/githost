// What REST and the Settings pages both hold a secret's save to, before its store takes it: which repositories
// and agents it may be selected for, and where a held-back one goes.
import {
  isAgentId,
  namedByIdsWithRepos,
  type Reads,
} from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import type * as KeyPlace from "@githost/lib/key-place";
import { heldBackHeaders } from "@githost/lib/secret-names";
import { MAX_READABLE, type ReadableAnswer } from "@githost/repo/reads";

/** Of these repositories (at most MAX_READABLE ids), those whoever asks reads. 1 call. */
type ReadableIds = (ids: readonly number[]) => Promise<ReadableAnswer>;

/** Whose secret is selected: at an organization, only its own repositories may be. */
interface SecretOwner {
  readonly type: "User" | "Organization";
  readonly accountId: number;
}

const refuse = (field: string, id: number, what: string): never => {
  throw new HttpError({
    status: 422,
    type: "validation",
    message:
      field +
      ": " +
      String(id) +
      " isn't " +
      what +
      " this can be selected for",
  });
};

/**
 * Every id a repository the secret may be selected for (an organization's, its own; a person's, one they read)
 * and every agent id an agent's: 422 otherwise, in one answer for every refused id, so it never tells one that
 * exists from one that doesn't. A person selects at most MAX_READABLE at once, so it's one read however many.
 * One directory batch and one read, side by side; none for none.
 */
async function checkSelections(
  directory: Reads,
  readable: ReadableIds,
  owner: SecretOwner,
  repoIds: readonly number[],
  agentIds: readonly number[],
): Promise<void> {
  const repos = [...new Set(repoIds)];
  const own = owner.type === "Organization" ? repos : [];
  const read = owner.type === "Organization" ? [] : repos;
  if (read.length > MAX_READABLE)
    throw new HttpError({
      status: 422,
      type: "validation",
      message: `selected_repository_ids: at most ${String(MAX_READABLE)} at once`,
    });
  const [named, answer] = await Promise.all([
    own.length + agentIds.length === 0
      ? undefined
      : namedByIdsWithRepos(directory, agentIds, own),
    read.length === 0 ? undefined : readable(read),
  ]);
  // An owner that didn't answer says nothing of its repositories, so nothing is saved on a guess.
  if (answer !== undefined && answer.unread.ids.length > 0)
    throw new HttpError({
      status: 503,
      type: "unavailable",
      message: "Some of these repositories couldn't be checked. Try again.",
      retryAfter: 1,
    });
  const reads = new Set(answer?.found.map((f) => f.repo.repoId));
  for (const id of repos)
    if (
      owner.type === "Organization"
        ? named?.repos.get(id)?.ownerId !== owner.accountId
        : !reads.has(id)
    )
      refuse("selected_repository_ids", id, "a repository");
  for (const id of agentIds)
    if (!isAgentId(id) || named?.agents.has(id) !== true)
      refuse("selected_agent_ids", id, "an agent");
}

/** A held-back place as its store takes it, the headers and calls left out filled in: the store checks the whole. */
const heldBackPlace = (
  name: string,
  p: {
    readonly hosts: unknown;
    readonly headers?: unknown;
    readonly calls?: unknown;
  },
): KeyPlace.Place =>
  ({
    hosts: p.hosts,
    headers: p.headers ?? heldBackHeaders(name),
    calls: p.calls ?? null,
  }) as KeyPlace.Place;

export type { ReadableIds, SecretOwner };
export { checkSelections, heldBackPlace };
