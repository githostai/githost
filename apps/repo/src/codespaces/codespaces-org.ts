// Which of a repository's organization's secrets reach it (githost#421), as its Repo is asked: the Actions ones its
// jobs get, or the Codespaces ones its agents' machines and its people's codespaces do. For whoever may list the
// repository's own (secrets:write, which the caller asked first): GitHub's rule, and someone who can write here can
// already read these names from a job or a codespace of theirs. They're told names and dates alone.
//
// Calls: the directory (1), then the organization's keys object (1).
import { accountsByIds } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import { mintRepoSeal } from "../repo/mint.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Codespaces from "./codespaces.ts";
import * as CodespacesClient from "./codespaces-client.ts";

const NONE: Codespaces.Reaching = { totalCount: 0, secrets: [] };

async function orgSecretsReaching(
  { directory, env, entity }: Repo.Context,
  kind: "actions" | "codespaces",
  accountId: number,
  limit: number,
  offset: number,
): Promise<Codespaces.Reaching> {
  // A person's own Codespaces secrets are in an object of the same name (`a<id>`), and are nobody else's to know.
  const owner = (await accountsByIds(directory, [entity.ownerId])).get(
    entity.ownerId,
  );
  // Not known is never "none": whoever reads the list would take it that nothing of the organization's comes here.
  if (owner === undefined)
    throw new HttpError({
      status: 503,
      type: "unavailable",
      message: "Whose repository this is couldn't be read. Try again",
    });
  if (owner.type !== "Organization") return NONE;
  const access: CodespacesClient.Access = {
    KeysDomain: env.KeysDomain,
    token: await mintRepoSeal(env.SERVICE_KEYS, {
      sub: { kind: "service", purpose: "organization-secrets", for: accountId },
      rid: crypto.randomUUID(),
    }),
  };
  const scope: Codespaces.Scope =
    kind === "actions"
      ? { kind: "account", accountId: entity.ownerId, actions: true }
      : { kind: "account", accountId: entity.ownerId };
  return await CodespacesClient.reaching(access, scope, {
    repoId: entity.repoId,
    private: entity.visibility !== "public",
    limit,
    offset,
  });
}

export { orgSecretsReaching };
