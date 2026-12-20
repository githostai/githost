// The accounts @names name, for a push hook's comments and issues.
import type * as Repo from "../repo/repo.ts";
import * as DirectoryPort from "../repo/directory-port.ts";

/** A name's account: a bare name is the owner's agent of that name first, then the login. */
type AccountOf = (name: string) => Repo.AccountId | null;

/**
 * Names → accounts: one directory batch for the names (with the repository's owner, read in the same
 * batch), then, when any name is bare, one more for the owner's agents of those names. At most
 * MAX_OWNER_NAMES names a batch; past them a name is unknown (null), never guessed. 0 to 2 subrequests.
 */
async function accounts(
  context: Repo.Context,
  names: readonly string[],
): Promise<AccountOf> {
  const named = [...new Set(names.map((n) => n.toLowerCase()))].slice(
    0,
    DirectoryPort.MAX_OWNER_NAMES,
  );
  if (named.length === 0) return () => null;
  const { directory } = context.ports;
  const { ownerId } = context.entity;
  const { owner, ids } = await directory.codeOwners(ownerId, named);
  const ownerLogin = owner?.login.toLowerCase();
  const bare = named.filter((n) => !n.includes("/"));
  const agents =
    bare.length === 0 || ownerLogin === undefined
      ? new Map<string, number>()
      : (
          await directory.codeOwners(
            ownerId,
            bare.map((n) => ownerLogin + "/" + n),
          )
        ).ids;
  return (name) => {
    const n = name.toLowerCase();
    return (
      (n.includes("/") || ownerLogin === undefined
        ? undefined
        : agents.get(ownerLogin + "/" + n)) ??
      ids.get(n) ??
      null
    );
  };
}

export type { AccountOf };
export { accounts };
