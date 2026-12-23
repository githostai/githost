// The viewer's own codespaces (githost/program#474), as the pages around one read them: the list, one, and
// what an hour of each size takes from the month's machine time. On auth's codespace client with the
// viewer's seal; auth answers them to their person alone, so these are always the viewer's.
//
// Bounds, in subrequests: ownCodespaces 3 (the Account's page, then its repositories' names and which of
// them the viewer still reads, together); ownCodespace 3, the same for one; codespacesOn 1;
// mayHaveCodespacesIn 3; mayUseOn 2; makeOwn, changeOwn and signOutStops 1; actOnOwn and putBack 2 (20 at a time, a page at most).
import * as CodespaceClient from "@githost/auth/codespace-client";
import * as Codespace from "@githost/auth/codespace";
import { accountsByIds } from "@githost/directory/read";
import type { AgentSize } from "@githost/lib/agent-size";
import type { AgentFolders } from "@githost/lib/agent-folders";
import type { MachineState } from "@githost/lib/machine-state";
import type { MachineUnsaved } from "@githost/lib/machine-unsaved";
import type { MachineUnpushed } from "@githost/lib/machine-unpushed";
import { reposWith } from "@githost/rest/names";
import {
  codespaceStanding,
  type CodespaceStanding,
  whyAsSentence,
} from "../codespace-words";
import { type HeldAgents, NOBODY_HELD } from "../held-agents";
import type { Services } from "../services/request";
import type { PutBack, WouldStop } from "../sign-out-words";
import { viewerRef } from "./read";

/** Codespaces a page lists. */
export const CODESPACES_PAGE = 30;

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
  /** Why it couldn't start, in the machine's words, as a sentence (whyAsSentence). */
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
  /** How many agents are there now, asleep or at work. */
  readonly agents: number;
  /** Those held since its person stopped it, waiting until they let them go on. */
  readonly held: HeldAgents;
  /** What no remote has of the work in it, as it last went to sleep; null: awake since, or nobody could look. */
  readonly unpushed: MachineUnpushed | null;
  /** The folders agents have in it, those that ended included, as last reported; null: nobody has, or it was read in a list. */
  readonly folders: AgentFolders | null;
  /**
   * Its machine has never said anything (no setup, no look at its work, no word on Claude's sign-in):
   * it never ran, so nothing is on its disk. Every report githostd makes says at least the sign-in.
   */
  readonly neverRan: boolean;
  /**
   * Since when its person's access to its repository has been over: then it doesn't open for them and its
   * agents stop; access given back within 7 days finds it as it was, and after that it's deleted once its
   * unpushed work is saved (#474). Null while it lasts.
   */
  readonly accessEnded: number | null;
  /** Stopped until its person starts it, since when and by which token's revoke; null: it isn't. */
  readonly locked: Codespace.Lock | null;
  /** Once access ended, the branch its unpushed work was saved to on its repository, for its owners; null: not saved. */
  readonly savedAs: string | null;
  /** Saving that work failed, and githost keeps trying: the codespace is held meanwhile. */
  readonly saveFailed: boolean;
  /** Clones whose unpushed work githost can't save (a repository they can't push to, a remote elsewhere), by name. */
  readonly unkept: readonly string[];
  /** Files too large to save with the rest: they're on its disk alone. */
  readonly left: Codespace.Left | null;
  /** Its disk can't be saved now, so it stays up; null: it can, or it's down. */
  readonly unsaved: MachineUnsaved | null;
}

/** How long one stays after its person's access to its repository ended, waiting for that to come back. */
export const ACCESS_GRACE_MS = 7 * 24 * 3_600_000;

/** "a", "a and b", "a, b and c". */
export const listed = (names: readonly string[]): string =>
  names.length <= 1
    ? names.join("")
    : `${names.slice(0, -1).join(", ")} and ${names.at(-1) ?? ""}`;

/**
 * Once access ended, what of its person's work is on this disk alone, in words: what githost couldn't save to its
 * repository, and clones it can't push for them. Null while access lasts, or once everything was saved: deleting
 * then loses nothing of theirs that's nowhere else, and the page needn't say more than it always does.
 */
export function onlyHere(c: OwnCodespace): string | null {
  if (c.accessEnded === null) return null;
  const parts = [
    c.savedAs === null && c.saveFailed
      ? "the work githost couldn't save to its repository"
      : "",
    c.unkept.length > 0 ? `what's in ${listed(c.unkept)}` : "",
    c.left === null
      ? ""
      : `${c.left.files === 1 ? "a file" : "files"} too large to save (${Codespace.leftNames(c.left)})`,
  ].filter((p) => p !== "");
  return parts.length === 0 ? null : parts.join(", and ");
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
    // A repository they can't read any more is an end the codespace itself may not have heard of yet.
    const accessEnded =
      c.accessEndedAt ??
      (c.on !== null && repo === undefined ? Date.now() : null);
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
        working: c.working,
        held: c.held,
        accessEndedAt: accessEnded,
        locked: c.locked,
      }),
      why: c.stateWhy === null ? null : whyAsSentence(c.stateWhy),
      signedIn: c.signedIn,
      everSignedIn: c.everSignedIn,
      createdAt: c.createdAt,
      lastUsedAt: c.lastUsedAt,
      idleMinutes: c.idleMinutes,
      retentionMinutes: c.retentionMinutes,
      expiresAt: c.expiresAt,
      standingBy: c.standingBy,
      agents: c.agents,
      held: c.held ?? NOBODY_HELD,
      savedAs:
        c.savedAs === null ? null : c.savedAs.replace(/^refs\/heads\//, ""),
      saveFailed: c.save !== null && c.save.failed !== null,
      left: c.save?.left ?? null,
      unkept: c.save?.unkept ?? [],
      neverRan:
        c.setup === null &&
        c.git === null &&
        c.unpushed === null &&
        c.signedIn === null &&
        !c.everSignedIn,
      unpushed: c.unpushed,
      folders: c.folders ?? null,
      unsaved: c.unsaved,
      accessEnded,
      locked: accessEnded === null ? c.locked : null,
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

/**
 * Whether the viewer has a codespace on a repository of this organization's, for what leaving it says goes
 * with them. True where that isn't known: past one page of theirs, or when the read fails.
 */
export const mayHaveCodespacesIn = (
  s: Services,
  org: string,
): Promise<boolean> =>
  ownCodespaces(s, { after: null }).then(
    ({ rows, next }) =>
      next !== null ||
      rows.some(
        ({ repo }) =>
          repo !== null &&
          repo !== "lost" &&
          repo.name.toLowerCase().startsWith(`${org.toLowerCase()}/`),
      ),
    () => true,
  );

/** What signing out everywhere would stop, for the question before it (1 call). */
export async function signOutStops(s: Services): Promise<WouldStop> {
  return s.withSeal(async (on) => {
    s.budget.spend("auth codespaces");
    const page = await CodespaceClient.list(await access(s, on), viewerRef(s), {
      repoId: null,
      waiting: false,
      after: null,
      limit: CODESPACES_PAGE,
    });
    return {
      codespaces: page.all.count,
      more: page.all.more,
      agents:
        page.next === null
          ? page.codespaces.reduce((n, c) => n + c.agents, 0)
          : null,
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

/** Whether the viewer may make a codespace on a repository now; a no in words, saying who decided. */
export type MayUse =
  | Extract<Codespace.Use, { may: true }>
  | {
      readonly may: false;
      readonly said: string;
      /** The organization whose owners decided it, when the viewer is one and so can change it. */
      readonly mine: string | null;
      /** The organization whose owners decided it, when the viewer isn't one: whom to ask. */
      readonly ask: string | null;
    };

/** Asked before they press, so nobody fills a form in for a no (1 call at auth, and 1 for the name in a no). */
export async function mayUseOn(
  s: Services,
  repo: { readonly repoId: number; readonly name: string },
): Promise<MayUse> {
  const { repoId } = repo;
  const use = await s.withSeal(async (on) => {
    s.budget.spend("auth codespaces use");
    return CodespaceClient.mayUse(await access(s, on), viewerRef(s), repoId);
  });
  if (use.may) return use;
  if (!("by" in use))
    return {
      may: false,
      said:
        use.why === "original"
          ? "This is a private fork of a repository you can't open anymore, so you can't use a codespace on it."
          : "You can't open this repository.",
      mine: null,
      ask: null,
    };
  s.budget.spend("directory accounts by id");
  const org = (await accountsByIds(await s.directory(), [use.by])).get(use.by);
  const who = org?.login ?? "Its organization";
  // A private fork answers to its original's organization: said, or the no reads as about another repository.
  const fork =
    org !== undefined &&
    repo.name.split("/")[0]?.toLowerCase() !== org.login.toLowerCase();
  const rule =
    use.why === "off"
      ? `${who} has turned off codespaces on ${fork ? "those" : "its private repositories"}.`
      : `${who} chooses who may use codespaces on ${fork ? "those" : "its private repositories"}, and you aren't on the list.`;
  const said = fork
    ? `${repo.name} is a fork of ${who}'s private repository, and ${rule}`
    : rule;
  return {
    may: false,
    said,
    mine: use.owner ? (org?.login ?? null) : null,
    ask: use.owner ? null : (org?.login ?? null),
  };
}

/** Makes them, in order; the same `key` again answers the ones it made (1 call). */
export function makeOwn(
  s: Services,
  body: Codespace.Make,
): Promise<readonly Codespace.Val[]> {
  return s.withSeal(async (on) => {
    s.budget.spend("auth codespaces make");
    return CodespaceClient.make(await access(s, on), viewerRef(s), body);
  });
}

/** What a press on some of them asks. */
export type CodespaceAct =
  | "start"
  | "stop"
  | "delete"
  | "stand-by"
  | "stop-agents";

const chunks = (names: readonly string[]): readonly (readonly string[])[] => {
  const all = [...new Set(names)].slice(0, CODESPACES_PAGE);
  return all.length <= Codespace.MAX_AT_ONCE
    ? [all]
    : [all.slice(0, Codespace.MAX_AT_ONCE), all.slice(Codespace.MAX_AT_ONCE)];
};

/**
 * Does `act` to each named, a page of them at most, and answers how many were there (1 call; 2 past 20).
 * `letGo`: with `start` or `stand-by`, the agents their Stop holds there go on too. Otherwise those wait (program#474, 1570),
 * so only a button that names them passes it.
 */
export function actOnOwn(
  s: Services,
  act: CodespaceAct,
  names: readonly string[],
  letGo = false,
): Promise<number> {
  return s.withSeal(async (on) => {
    const at = await access(s, on);
    let done = 0;
    for (const some of chunks(names)) {
      s.budget.spend("auth codespaces act");
      const each =
        act === "stand-by" || act === "stop-agents"
          ? await CodespaceClient.stand(
              at,
              viewerRef(s),
              some,
              act === "stand-by",
              letGo,
            )
          : act === "start" && letGo
            ? await CodespaceClient.letGo(at, viewerRef(s), some)
            : await CodespaceClient.act(at, viewerRef(s), act, some);
      done += each.filter((a) => a.done).length;
    }
    return done;
  });
}

/**
 * Puts each named that signing out everywhere stopped back as it was, a page of them at most: up only if it was, with
 * their agents let in only if they were. One still stopping isn't put back yet (1 call; 2 past 20).
 */
export function putBack(
  s: Services,
  names: readonly string[],
): Promise<PutBack> {
  return s.withSeal(async (on) => {
    const at = await access(s, on);
    let done = 0;
    let stopping = 0;
    let asleep = 0;
    for (const some of chunks(names)) {
      s.budget.spend("auth codespaces act");
      for (const a of await CodespaceClient.startLocked(at, viewerRef(s), some))
        if (a.done) {
          done++;
          if (a.asleep === true) asleep++;
        } else if (a.why === "locked") stopping++;
    }
    return { done, stopping, asleep };
  });
}

/** Changes one's settings; 409 `deletes-now` when it has been asleep longer than they'd keep it (1 call). */
export function changeOwn(
  s: Services,
  name: string,
  body: Codespace.Change,
): Promise<Codespace.Val> {
  return s.withSeal(async (on) => {
    s.budget.spend("auth codespace change");
    return CodespaceClient.change(
      await access(s, on),
      viewerRef(s),
      name,
      body,
    );
  });
}
