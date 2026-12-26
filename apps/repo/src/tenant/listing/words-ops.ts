// Whether someone who doesn't answer for an agent may read its newest status in a list of agents
// (githost#670): where the issue it's about would show it to them, judged for the whole page at once.
//
// - One with a scope: whoever that says. `public` is everyone's, and this owner's is for whoever is
//   inside. Another organization's can't be judged here.
// - Any other: it's about an issue in a repository of this owner where the reader has a role, as the
//   issue asks (said/said-ops.ts askingOf), and they read every other repository its words name. The
//   credential they came with covers each of those, and issues and pull requests. With only one of the
//   two, it's the repository's to say: only it knows which kind each number is (said/said-kinds.ts).
//
// The issue also shows some statuses to people with no role there, once an administrator turns that on.
// That's the repository's to say, so a list never does.
//
// What the words name is read from the words (said/said-named.ts), since the copies kept beside a status
// needn't hold every name. One that leads nowhere withholds it. The directory is asked once for a page,
// and not at all where the reader answers for every agent on it.
import { isAgentId } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as EventPermissions from "../../events/event-permissions.ts";
import * as SaidNamed from "../../said/said-named.ts";
import * as DirectoryOps from "../directory/directory-ops.ts";
import * as StatusSql from "../status/status-sql.ts";
import * as TenantAuth from "../tenant-auth.ts";
import type * as Tenant from "../tenant.ts";
import type * as Listing from "./listing.ts";

/**
 * What a reader gets of a status that isn't theirs to answer for. `elsewhere`: withheld, and nothing here
 * says no, but it's a repository's to say, which only the agent's own page asks: it names another owner's, or
 * the credential reads issues alone or pull requests alone.
 */
type Words = "shown" | "elsewhere" | "withheld";

function isInside(access: Tenant.ContextAccess): boolean {
  try {
    TenantAuth.requireInside(access);
    return true;
  } catch (error) {
    if (error instanceof HttpError && error.status < 500) return false;
    throw error;
  }
}

/** What the caller gets of each of `rows`' statuses, by the agent's id. One call at most. */
async function wordsOf(
  access: Tenant.ContextAccess,
  rows: readonly Listing.Row[],
): Promise<ReadonlyMap<number, Words>> {
  const judged = new Map<number, Words>();
  const said = rows.flatMap(({ accountId, status }) =>
    status === null ? [] : [{ accountId, status }],
  );
  if (said.length === 0) return judged;
  const { context } = access;
  const { tenantId } = context.entity;
  const now = Date.now();
  const scopes = StatusSql.selectScopes(
    context.sql,
    said.map(({ status }) => status.id),
    now,
  );
  let inside: boolean | undefined;
  const insider = (): boolean => {
    inside ??= isInside(access);
    return inside;
  };
  const about: {
    readonly accountId: number;
    readonly text: string;
    readonly issue: NonNullable<Listing.Status["issue"]>;
  }[] = [];
  for (const { accountId, status } of said) {
    const scope = scopes.get(status.id);
    if (scope === undefined) judged.set(accountId, "withheld");
    else if (scope !== null)
      judged.set(
        accountId,
        scope.kind === "public"
          ? "shown"
          : scope.orgId !== tenantId
            ? "elsewhere"
            : insider()
              ? "shown"
              : "withheld",
      );
    else if (status.issue === null) judged.set(accountId, "withheld");
    else about.push({ accountId, text: status.text, issue: status.issue });
  }
  const reader = TenantAuth.readerOf(access);
  const missing = EventPermissions.missing(reader);
  const lacks = [missing.has("issues"), missing.has("pull_requests")];
  if (
    about.length === 0 ||
    reader.kind !== "account" ||
    !lacks.includes(false)
  ) {
    for (const { accountId } of about) judged.set(accountId, "withheld");
    return judged;
  }
  const named = await SaidNamed.repos(
    context.directory,
    about.map(({ text, issue }) => ({ text, issueRepo: issue.repo })),
    context.env.PUBLIC_ORIGIN,
  );
  const stands = DirectoryOps.standing(context, reader, [
    ...new Set(
      about.flatMap(({ issue }, i) => {
        const others = named[i] ?? "hidden";
        return others === "hidden" ? [] : [issue.repoId, ...others];
      }),
    ),
  ]);
  const { id, owner } = TenantAuth.principalOf(access);
  // This owner's own agents count as having a role in each repository they read (repo/can.ts insideOf).
  const ours = owner === tenantId && isAgentId(id);
  for (const [i, { accountId, issue }] of about.entries()) {
    const others = named[i] ?? "hidden";
    if (others === "hidden") {
      judged.set(accountId, "withheld");
      continue;
    }
    const home = stands.get(issue.repoId);
    const all = [issue.repoId, ...others].map((id) => stands.get(id));
    const refused =
      all.some((s) => s !== undefined && !s.reads) ||
      (home !== undefined && !home.role && !ours);
    judged.set(
      accountId,
      refused
        ? "withheld"
        : all.includes(undefined) || lacks.includes(true)
          ? "elsewhere"
          : "shown",
    );
  }
  return judged;
}

export type { Words };
export { wordsOf };
