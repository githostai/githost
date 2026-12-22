// What a fine-grained token that manages an organization's agents may give one of them. An agent works by
// its roles (githost#734), and a token by its permissions, so this says which role a token's permissions
// amount to. auth asks as an agent is made and repo as one is given a role, so both say the same.

/** GitHub's repository roles, least first. */
const ROLES = ["read", "triage", "write", "maintain", "admin"] as const;
type Role = (typeof ROLES)[number];
const isRole = (v: unknown): v is Role => ROLES.some((r) => r === v);

type Scopes = Readonly<Record<string, "read" | "write">>;

/** What an agent is given as it's made: a role on each repository named, or on every one of its owner's. */
interface Given {
  readonly role: Role;
  readonly repos: readonly number[] | "all";
}

/**
 * The permissions a role gives that a token has to hold to give it: what the role lets an agent do that's
 * hard to take back. `workflows` is write's because a workflow runs with the repository's secrets, so a
 * token without it can't make an agent that would have them. Write also lets an agent change `.githost/config`,
 * which a token needs `administration` for: that isn't asked, on purpose, since few tokens have it and they'd
 * make no working agent. Nor is a role's bookkeeping (checks, deployments).
 */
const NEEDED: readonly (readonly [Role, readonly string[]])[] = [
  ["write", ["contents", "issues", "pull_requests", "workflows"]],
  ["triage", ["issues", "pull_requests"]],
];

/** The most a token may give: never maintain or admin, which a person gives signed in. */
const tokenRole = (scopes: Scopes): Role =>
  NEEDED.find(([, needed]) =>
    needed.every((p) => scopes[p] === "write"),
  )?.[0] ?? "read";

/** What `given` is past what `token` may give, in words; empty when it's within. */
function beyondToken(
  token: { readonly scopes: Scopes; readonly repos: readonly number[] | "all" },
  given: Given,
): string[] {
  const most = tokenRole(token.scopes);
  const beyond: string[] = [];
  if (ROLES.indexOf(given.role) > ROLES.indexOf(most))
    beyond.push(
      "role: " + given.role + " (this token gives at most " + most + ")",
    );
  if (token.repos !== "all") {
    const { repos } = token;
    if (given.repos === "all") beyond.push("repositories: all");
    else
      for (const id of given.repos)
        if (!repos.includes(id)) beyond.push("repositories: " + String(id));
  }
  return beyond;
}

export type { Given, Role };
export { ROLES, beyondToken, isRole, tokenRole };
