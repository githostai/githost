// Whom an agent is waiting for, by its own word (`send`'s and `comment`'s asks), as `agent` and `agents`
// answer it: who, since when, and a link to the question.
import type { Named } from "@githost/directory/read";
import type { ToolContext } from "./tool.ts";
import { iso, loginOf } from "./collab-kit.ts";

/** Whom it asks, since when, and where: as its rest keeps it, or its home's listing. */
interface Ask {
  readonly account: number;
  readonly at: number;
  readonly on: string | null;
  /** The repository it asked in, and `issue/12` or `pull/7` there; null for a message. */
  readonly repoId: number | null;
  readonly thing: string | null;
}

interface WaitingFor {
  readonly who: string | null;
  readonly since: string | null;
  readonly on: string | null;
  /**
   * The issue or pull request it asked on; else the agent's page, where its messages are and what holds its
   * start. Null where it asked in a repository the caller can't read.
   */
  readonly url: string | null;
}

/** The page of the issue or pull request asked on, or null for anything else. */
function askedPage(
  links: string,
  repo: string,
  thing: string | null,
): string | null {
  const m = /^(issue|pull)\/(\d+)$/.exec(thing ?? "");
  if (m === null) return null;
  return (
    links +
    "/" +
    repo +
    (m[1] === "pull" ? "/pull/" : "/issues/") +
    (m[2] ?? "")
  );
}

/** `repos`: those the caller reads now, by id (`owner/name`). */
function waitingForOf(
  ctx: ToolContext,
  agent: string,
  ask: Ask | null,
  named: Named,
  repos: ReadonlyMap<number, string>,
): WaitingFor | null {
  if (ask === null) return null;
  const repo = ask.repoId === null ? undefined : repos.get(ask.repoId);
  return {
    who: loginOf(named, ask.account),
    since: iso(ask.at),
    on: ask.on,
    url:
      ask.repoId === null
        ? ctx.links + "/agents/" + agent
        : repo === undefined
          ? null
          : askedPage(ctx.links, repo, ask.thing),
  };
}

export type { Ask, WaitingFor };
export { waitingForOf };
