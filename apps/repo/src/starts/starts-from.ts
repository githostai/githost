// Whose files a repository's setup came from: the one rule for what runs with nobody asked, an agent's start
// (starts-devcontainer.ts) and a person's own codespace (tenant/org-codespaces) alike (githost/githost#569).
//
// A setup's commands run before anybody has read them, with its person's access or their agent's. So it runs
// unasked only where that person accepted everyone the files came from: they're the account itself, or they
// joined that organization, by an invitation of their own to accept. (A site administrator can add somebody
// with none, and runs the whole instance.) A role on one repository isn't enough, and neither is an agent's
// membership, since an agent joins with nobody accepting. It's asked as it stands at each start, so whoever
// leaves an organization is asked again from then on.
//
// A person's own repository that an agent of theirs made isn't enough either, until a person gives somebody a role
// there (githost#883): any agent may make one, so its files would run as the person, or as an agent that reaches
// more than their writer. Its maker, and the agents below it, run them anyway.
//
// What it accepts: whoever can write the default branch of an organization's repository can change what runs
// for its members, as on Codespaces. An administrator transfers a repository only to themselves or to an
// organization they own, so nobody can hand a stranger's to a person.
import { primary, repoTenantQuery } from "@githost/directory/read";
import type { Reads } from "@githost/directory/d1";
import type { Stranger } from "@githost/lib/devcontainer";

/** A repository's account, and the repositories it was forked from (ForksOps.above); none for no fork. */
interface StartsFrom {
  readonly tenantId: number;
  readonly above: readonly number[];
  /** Whether it's still the own of an agent that isn't who starts, nor above them: a call at most, asked once. */
  readonly anotherAgents: () => Promise<boolean>;
}

/** Where the answers come from. */
interface FromAsk {
  readonly directory: Reads;
  /** Whether this account is in that organization now. It throws when nobody answers: never a yes. */
  readonly hasMember: (tenantId: number, accountId: number) => Promise<boolean>;
}

/**
 * Whose files they are, where that's somebody `personId` hasn't accepted: the repository's own account
 * (`other`), an agent of theirs whose own it still is (`agent`), or that of the one it was forked from, or of the first of them all (`fork`). Null: nobody's. A
 * fork between those two is answered for by whoever owns the parent, who chose to take its files.
 *
 * At most 5 calls: the directory's primary for a fork's (1), and each account that isn't theirs (≤3); and
 * `anotherAgents` (≤1). None for a person's own repository that they made and that's no fork.
 */
async function stranger(
  from: StartsFrom,
  personId: number,
  ask: FromAsk,
): Promise<Stranger | null> {
  const theirs = async (tenantId: number): Promise<boolean> =>
    tenantId === personId || (await ask.hasMember(tenantId, personId));
  if (!(await theirs(from.tenantId))) return "other";
  if (await from.anotherAgents()) return "agent";
  if (from.above.length === 0) return null;
  // On the primary: a replica that hasn't heard of one yet would call it gone.
  const rows = await primary(
    ask.directory,
    from.above.map((id) => repoTenantQuery(id)),
  );
  const others = new Set<number>();
  for (const [row] of rows) {
    // Gone for good: nobody can say any more whose its files were.
    if (row === undefined) return "fork";
    if (row.tenant !== from.tenantId) others.add(row.tenant);
  }
  const answers = await Promise.all([...others].map(theirs));
  return answers.includes(false) ? "fork" : null;
}

export type { FromAsk as Ask, StartsFrom as From };
export { stranger };
