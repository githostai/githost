// The viewer's own codespaces (githost/program#474), as the pages around one read them: the list, one, and
// what an hour of each size takes from the month's machine time. On auth's codespace client with the
// viewer's seal; auth answers them to their person alone, so these are always the viewer's.
//
// Bounds, in subrequests: ownCodespaces 3 (the Account's page, then its repositories' names and which of
// them the viewer still reads, together); ownCodespace 3, the same for one; codespacesOn 1.
import * as CodespaceClient from "@githost/auth/codespace-client";
import type * as Codespace from "@githost/auth/codespace";
import type { AgentSize } from "@githost/lib/agent-size";
import type { MachineState } from "@githost/lib/machine-state";
import { reposWith } from "@githost/rest/codespaces";
import { codespaceStanding, type CodespaceStanding } from "../codespace-words";
import type { Services } from "../services/request";
import { viewerRef } from "./read";

/** Codespaces a page lists. */
export const CODESPACES_PAGE = 30;

/** Work git said was on its disk alone, when it was last looked at; null: nobody has looked. */
export interface Unpushed {
  readonly commits: number;
  readonly uncommitted: boolean;
  readonly branch: string | null;
  readonly at: number;
}

/** A codespace as its person's pages show it. */
export interface OwnCodespace {
  /** Its address, and what a form names it by. */
  readonly name: string;
  readonly displayName: string;
  /** Its repository's `owner/name`; "lost" when the viewer can't open it any more; null: made with none. */
  readonly repo: { readonly name: string } | "lost" | null;
  readonly ref: string | null;
  readonly size: AgentSize;
  readonly state: MachineState;
  readonly standing: CodespaceStanding;
  /** Why it couldn't start, in the machine's words. */
  readonly why: string | null;
  readonly signedIn: boolean | null;
  readonly everSignedIn: boolean;
  readonly createdAt: number;
  readonly lastUsedAt: number;
  readonly idleMinutes: number;
  readonly retentionMinutes: number;
  /** When it's deleted for age; null while it's up. */
  readonly expiresAt: number | null;
  readonly standingBy: boolean;
  /** How many agents have a place there now. */
  readonly agents: number;
  readonly unpushed: Unpushed | null;
}

/** A page of them, last used first, with counts of all of them. */
export interface OwnCodespaces {
  readonly rows: readonly OwnCodespace[];
  readonly next: string | null;
  readonly all: Codespace.Count;
  readonly waiting: Codespace.Count;
}

const access = async (s: Services, on: string | null) => ({
  AccountDomain: (await s.env()).AccountDomain,
  token: on ?? undefined,
});

/** The codespaces with their repositories named, as far as the viewer reads them now (2 calls, none for none). */
async function shown(
  s: Services,
  on: string | null,
  of: readonly Codespace.Val[],
): Promise<OwnCodespace[]> {
  const ids = of.map((c) => c.on?.repoId ?? null);
  if (ids.some((id) => id !== null)) {
    s.budget.spend("directory repositories by id");
    s.budget.spend("repo reads readable");
  }
  const repos = await reposWith(await s.rest(on), ids);
  return of.map((c) => {
    const repo = c.on === null ? undefined : repos.get(c.on.repoId);
    return {
      name: c.name,
      displayName: c.displayName,
      repo:
        c.on === null
          ? null
          : repo === undefined
            ? "lost"
            : { name: `${repo.owner}/${repo.name}` },
      ref: c.on?.ref ?? null,
      size: c.size,
      state: c.state,
      standing: codespaceStanding({
        state: c.state,
        signedIn: c.signedIn,
        standingBy: c.standingBy,
        agents: c.agents,
      }),
      why: c.stateWhy,
      signedIn: c.signedIn,
      everSignedIn: c.everSignedIn,
      createdAt: c.createdAt,
      lastUsedAt: c.lastUsedAt,
      idleMinutes: c.idleMinutes,
      retentionMinutes: c.retentionMinutes,
      expiresAt: c.expiresAt,
      standingBy: c.standingBy,
      agents: c.agents,
      unpushed:
        c.git === null
          ? null
          : {
              commits: c.git.ahead,
              uncommitted: c.git.uncommitted,
              branch: c.git.ref,
              at: c.git.at,
            },
    };
  });
}

/** A page of the viewer's codespaces. */
export async function ownCodespaces(
  s: Services,
  q: { readonly after: Codespace.After | null },
): Promise<OwnCodespaces> {
  return s.withSeal(async (on) => {
    s.budget.spend("auth codespaces");
    const page = await CodespaceClient.list(await access(s, on), viewerRef(s), {
      repoId: null,
      waiting: false,
      after: q.after,
      limit: CODESPACES_PAGE,
    });
    return {
      rows: await shown(s, on, page.codespaces),
      next: page.next,
      all: page.all,
      waiting: page.waiting,
    };
  });
}

/** Codespaces a repository's Code menu names. */
const HERE = 3;

/** One as the Code menu names it. */
export interface CodespaceHere {
  readonly name: string;
  readonly displayName: string;
  readonly standing: CodespaceStanding;
}

/** The viewer's codespaces on a repository they read, last used first, and whether there are more (1 call). */
export async function codespacesOn(
  s: Services,
  repoId: number,
): Promise<{
  readonly rows: readonly CodespaceHere[];
  readonly more: boolean;
}> {
  return s.withSeal(async (on) => {
    s.budget.spend("auth codespaces");
    const page = await CodespaceClient.list(await access(s, on), viewerRef(s), {
      repoId,
      waiting: false,
      after: null,
      limit: HERE,
    });
    return {
      rows: page.codespaces.map((c) => ({
        name: c.name,
        displayName: c.displayName,
        standing: codespaceStanding(c),
      })),
      more: page.next !== null,
    };
  });
}

/** One of the viewer's codespaces; 404 (HttpError) for any other name. */
export async function ownCodespace(
  s: Services,
  name: string,
): Promise<OwnCodespace> {
  return s.withSeal(async (on) => {
    s.budget.spend("auth codespace");
    const c = await CodespaceClient.get(
      await access(s, on),
      viewerRef(s),
      name,
    );
    const [one] = await shown(s, on, [c]);
    if (one === undefined) throw new Error("a codespace read and not shown");
    return one;
  });
}
