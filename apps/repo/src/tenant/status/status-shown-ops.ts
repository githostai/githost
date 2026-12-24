// What an organization's agents are doing now, for anyone at all: the newest thing each said in the last
// day that a stranger could read on its repository's own page. It never shows one that page wouldn't.
//
// One is on it only while:
//
// - every repository its words name is this organization's, was public when it was said (kept then, in
//   `shown_repos`), and is public and shows everyone its statuses now;
// - its agent has a role in its issue's repository, no more than anyone it answers to.
//
// One that names another owner's repository is left out, since only that owner's Tenant knows how it
// stands. So is one that names nothing. Where an agent's newest can't be shown, its last that can is, and
// nothing says so: not a count, not an empty place.
//
// Bounds: SHOWN_LOOKED rows of their own index, so what else is said here costs nothing and pushes nothing off
// it, then one batch of repositories, and the roles of each agent on it.
import { failureLine } from "@githost/lib/failure-line";
import type { Reads } from "@githost/directory/d1";
import * as SaidNamed from "../../said/said-named.ts";
import * as DirectoryOps from "../directory/directory-ops.ts";
import * as DirectorySql from "../directory/directory-sql.ts";
import type * as Tenant from "../tenant.ts";
import type * as Status from "./status.ts";
import * as StatusSql from "./status-sql.ts";

/** How far back "now" goes. */
const DAY_MS = 86_400_000;
/** The newest statuses one read looks at. */
const SHOWN_LOOKED = 300;
/** The most agents on the list. */
const SHOWN_AGENTS = 100;

/**
 * The repositories to keep with a status said now (`shown_repos`); null where it could never be on the
 * list. At most 1 call, and none unless its issue's repository is public. It decides what a list shows, so
 * a failure leaves the status off it and never stops the status being said.
 */
async function reposOf(
  context: Tenant.Context & { readonly directory: Reads },
  { text, issue }: Pick<Status.Def, "text" | "issue">,
): Promise<readonly number[] | null> {
  if (context.entity.kind !== "Organization" || issue === null) return null;
  if (DirectorySql.selectShown(context.sql, [issue.repoId]).length === 0)
    return null;
  try {
    const [named = "hidden"] = await SaidNamed.repos(
      context.directory,
      [{ text, issueRepo: null }],
      context.env.PUBLIC_ORIGIN,
    );
    if (named === "hidden") return null;
    const repos = [...new Set([issue.repoId, ...named])];
    return DirectorySql.selectShown(context.sql, repos).length === repos.length
      ? repos
      : null;
  } catch (error) {
    console.error(failureLine("status: what it names", error));
    return null;
  }
}

/** `GET /statuses/shown`: newest first. The same for whoever asks. */
function shown(context: Tenant.Context, now: number): Status.Shown {
  const { sql } = context;
  const rows = StatusSql.selectShown(sql, now - DAY_MS, SHOWN_LOOKED);
  const open = new Map(
    DirectorySql.selectShown(sql, [...new Set(rows.flatMap((r) => r.repos))])
      .filter((r) => r.shown)
      .map((r) => [r.id, r.name]),
  );
  const statuses = new Map<number, Status.ShownVal>();
  const roles = new Map<string, boolean>();
  for (const { id, at, agentId, text, issue, repos } of rows) {
    if (statuses.size === SHOWN_AGENTS) break;
    const repo = open.get(issue.repoId);
    if (
      statuses.has(agentId) ||
      repo === undefined ||
      !repos.every((r) => open.has(r))
    )
      continue;
    const key = String(issue.repoId) + " " + String(agentId);
    const role =
      roles.get(key) ?? DirectoryOps.hasRole(context, issue.repoId, agentId);
    roles.set(key, role);
    if (role)
      statuses.set(agentId, {
        id,
        at,
        agentId,
        text,
        issue: { repoId: issue.repoId, repo, number: issue.number },
      });
  }
  return { statuses: [...statuses.values()] };
}

export { DAY_MS, SHOWN_AGENTS, SHOWN_LOOKED, reposOf, shown };
