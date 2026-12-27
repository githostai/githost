// An agent's sessions, read on its Account (auth's session and budget clients) with the viewer's
// seal: the agent pages (/agents/<name>, its sessions) and their live tail (/-/read/transcript).
// auth decides who may read: the agent's owner and those it grants; anyone else gets its 404.
import { failureLine } from "@githost/lib/failure-line";
import type * as Budget from "@githost/auth/budget";
import * as Ending from "@githost/auth/ending";
import * as BudgetClient from "@githost/auth/budget-client";
import * as Session from "@githost/auth/session";
import * as SessionClient from "@githost/auth/session-client";
import {
  agentsByLogins,
  isAgentId,
  namedByIdsWithRepos,
  type DirectoryAgent,
} from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import { wokeUnread } from "./woke-unread";
import type { ClonePushed } from "./not-pushed";
import type { GitEvent } from "../api";
import {
  SHOWN_KINDS,
  eventIds,
  eventRows,
  shownEvents,
  type EventsAsk,
} from "../events/read";
import * as IssuesClient from "@githost/repo/issues-client";
import * as ReadsClient from "@githost/repo/reads";
import * as Tenant from "@githost/repo/tenant";
import { onRepo, people, readableNames } from "../repo/collab";
import { readReviews, repoNames } from "../reviews/read";
import {
  keptListOf,
  remoteControlUrlOf,
  shownState,
  type AgentSession,
  type Budget as WebBudget,
  type Runner,
  type Usage,
} from "../sessions";
import type { Services } from "../services/request";
import type { StartCause } from "../started";
import type { WhereCodespace } from "../where";
import type { HeaderFacts } from "./agent-header";
import { aboutIds, aboutOf, readAbout } from "./agent-about";
import { openedIn, PULLS_READ, pullOf, type AgentPull } from "./agent-pulls";
import { restingSince } from "./agent-state";
import { isCurrent, restartFailedOf, sessionIds } from "./page-parts";
import { countedFrom, spentFrom } from "./team";
import { listPlaces } from "./runners";
import { alsoRepos, wokenFromOf, wokenOn } from "./woken-from";

const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

const accountAccess = async (s: Services, on: string | null) => ({
  AccountDomain: (await s.env()).AccountDomain,
  token: on ?? undefined,
});

/** Each agent a request has looked up, by its login: a press acts on one several times over (githost#1002). */
const named = new WeakMap<Services, Map<string, Promise<DirectoryAgent>>>();

async function lookUp(
  s: Services,
  login: string,
  which: "live" | "retired-too",
): Promise<DirectoryAgent> {
  s.budget.spend("directory agent by login");
  const found = (await agentsByLogins(await s.directory(), [login], which)).get(
    login.toLowerCase(),
  );
  if (found === undefined) throw notFound();
  return found;
}

/**
 * The agent `login` names (`owner/name`), from the directory, asked once a request; 404 when there's none. Pages that
 * only read ask for a retired one too: its record stays readable, and nothing on them acts on it.
 */
export async function agentNamed(
  s: Services,
  login: string,
  which: "live" | "retired-too" = "live",
): Promise<DirectoryAgent> {
  const asked = named.get(s) ?? new Map<string, Promise<DirectoryAgent>>();
  named.set(s, asked);
  const key = login.toLowerCase();
  const reading = asked.get(key) ?? lookUp(s, login, "retired-too");
  asked.set(key, reading);
  const found = await reading;
  if (which === "retired-too" || found.retiredAt === undefined) return found;
  // The copy read may still have the one retired under a name since given again: asked for one at work, it looks closer.
  // Not found, the retired one stays what this request knows, for the page drawn after the press.
  const atWork = await lookUp(s, login, "live");
  asked.set(key, Promise.resolve(atWork));
  return atWork;
}

/** One chunk of a transcript, as /-/read/transcript answers it. */
export interface TranscriptChunk {
  readonly from: number;
  readonly text: string;
  /** The `from` for the chunk after it; null: the end so far. */
  readonly next: number | null;
  /** The `before` for the one that ends where this one starts; null: nothing earlier is kept. */
  readonly before: number | null;
  /** The session closed it: nothing more will come. */
  readonly final: boolean;
  /** The byte this chunk reaches: where a live tail asks next once `next` is null. */
  readonly end: number;
  /** The rest isn't here: githost's plugin on the computer it ran on is too old to send it (#752). */
  readonly pluginOld: boolean;
}

/** How many of the agent's latest shown acts a session page reads. */
const ACTS_SHOWN = 50;

/**
 * Where a chunk is read: on from a byte, no further than `to` where that's said; back from one, the chunk
 * that ends there; from a moment, or just before it; or the latest one.
 */
export type ChunkAt =
  | { readonly from: number; readonly to: number | null }
  | { readonly before: number }
  | { readonly at: number }
  | { readonly latest: true };

const bytesOf = (text: string): number => new TextEncoder().encode(text).length;

/** Transcript `session`'s page at `at`, on agent `id`'s Account. */
export async function transcriptPage(
  s: Services,
  id: number,
  session: string,
  at: ChunkAt,
): Promise<TranscriptChunk> {
  const page: Session.TranscriptPage = await s.withSeal(async (on) => {
    s.budget.spend("auth transcript page");
    return SessionClient.getTranscript(
      await accountAccess(s, on),
      { accountId: id },
      session,
      "from" in at
        ? {
            from: at.from,
            limit: at.to === null ? undefined : Math.max(1, at.to - at.from),
          }
        : at,
    );
  });
  // auth cuts a page at a character; a chunk ends at a line, so its next one starts a whole line
  // (the lines past the last newline come again with it). A page with no newline at all stays whole.
  const cut = page.next === null ? -1 : page.text.lastIndexOf("\n");
  if (page.next !== null && cut >= 0) {
    const dropped = page.text.slice(cut + 1);
    const next = page.next - bytesOf(dropped);
    return {
      from: page.from,
      text: page.text.slice(0, cut + 1),
      next,
      before: page.before,
      final: page.final,
      end: next,
      pluginOld: page.pluginOld,
    };
  }
  return {
    from: page.from,
    text: page.text,
    next: page.next,
    before: page.before,
    final: page.final,
    // Where auth says the next page starts, else what this one holds.
    end: page.next ?? page.from + bytesOf(page.text),
    pluginOld: page.pluginOld,
  };
}

/** The tail's read: agent `login`'s transcript `session` at `at`. */
export async function transcriptChunk(
  s: Services,
  login: string,
  session: string,
  at: ChunkAt,
): Promise<TranscriptChunk> {
  const agent = await agentNamed(s, login, "retired-too");
  return transcriptPage(s, agent.id, session, at);
}

/** A picture in agent `login`'s conversation `session`, by its bytes' SHA-256: auth's answer, its body unread. */
export async function transcriptPicture(
  s: Services,
  login: string,
  session: string,
  picture: string,
): Promise<Awaited<ReturnType<typeof SessionClient.getPicture>>> {
  const agent = await agentNamed(s, login, "retired-too");
  return s.withSeal(async (on) => {
    s.budget.spend("auth picture");
    return SessionClient.getPicture(
      { AccountDomain: (await s.env()).AccountDomain, token: on ?? undefined },
      { accountId: agent.id },
      session,
      picture,
    );
  });
}

/** What a subagent of session `session` did: its conversation's lines, and how it ended. */
export interface SubagentRead {
  readonly text: string;
  readonly state: Session.SubagentState;
}

/**
 * What the subagent that call `call` started did, in agent `login`'s session; `not-yet` while it's still working,
 * `not-chosen` where it stays on a person's computer, `yours` where the viewer is who can change that, and `none`
 * where it isn't kept.
 */
export async function subagentRead(
  s: Services,
  login: string,
  session: string,
  call: string,
): Promise<SubagentRead | "not-yet" | "not-chosen" | "yours" | "none"> {
  const agent = await agentNamed(s, login, "retired-too");
  try {
    const held = await s.withSeal(async (on) => {
      s.budget.spend("auth subagent");
      return SessionClient.getSubagent(
        {
          AccountDomain: (await s.env()).AccountDomain,
          token: on ?? undefined,
        },
        { accountId: agent.id },
        session,
        call,
      );
    });
    return {
      text: await held.text(),
      state:
        held.headers.get(Session.SUBAGENT_STATE) === "finished"
          ? "finished"
          : "cut-off",
    };
  } catch (e) {
    if (!(e instanceof HttpError)) throw e;
    if (e.type === Session.SUBAGENT_NOT_YET) return "not-yet";
    if (e.type === Session.SUBAGENT_NOT_CHOSEN) return "not-chosen";
    if (e.type === Session.SUBAGENT_YOURS) return "yours";
    // 410: the conversation was deleted, its subagents' with it. Any other 404 is of a conversation that isn't
    // the viewer's to read, or isn't there.
    if (e.type === Session.SUBAGENT_NOT_KEPT || e.status === 410) return "none";
    throw e;
  }
}

/** The agent's Account, on the viewer's seal. */
export const onAccount = <T>(
  s: Services,
  why: string,
  f: (a: Awaited<ReturnType<typeof accountAccess>>) => Promise<T>,
): Promise<T> =>
  s.withSeal(async (on) => {
    s.budget.spend(why);
    return f(await accountAccess(s, on));
  });

/** `p`, or undefined for auth's 404 (a session the agent doesn't have). */
export const unlessGone = <T>(p: Promise<T>): Promise<T | undefined> =>
  p.catch((e: unknown) => {
    if (e instanceof HttpError && e.status === 404) return undefined;
    throw e;
  });

/** A session's usage as the pages show it. */
function usageOf(u: Session.Detail["usage"]): Usage | null {
  if (u === null) return null;
  return {
    activity: u.activity,
    activitySince: u.activitySince,
    reportedAt: u.activityAt,
    waits: u.waits,
    started: u.started,
    wakeAt: u.wakeAt,
    models: u.models.map((m) => ({
      model: m.model,
      uncached: m.uncached,
      cached: m.cached,
      output: m.output,
    })),
  };
}

/** What started a session, in the pages' terms (lib/started.ts): a mod's hook is "a rule in" its repository. */
export function startCauseOf(c: Session.Cause | null): StartCause | null {
  if (c === null) return null;
  if (c.kind === "assignment")
    return {
      kind: "assignment",
      repo: c.repo.name,
      number: c.issue,
      pull: c.pull === true,
    };
  return { kind: "rule", repo: c.repo.name, hook: c.hook };
}

/** Who last woke a session, by login, and when; nobody when it woke itself. */
function wokenOf(
  d: Session.Detail,
  agent: string,
  who: (id: number) => string,
): { wokenBy: string | null; wokenAt: number | null } {
  const by = d.wokenBy === null ? null : who(d.wokenBy);
  return by === null || by === agent || by === "" || d.wokenAt === null
    ? { wokenBy: null, wokenAt: null }
    : { wokenBy: by, wokenAt: d.wokenAt };
}

/** Why Claude refused the last turn of a session that's still up, and when; null for one it answered. */
function refusedOf(d: Session.Detail): AgentSession["refused"] {
  // An answer from before auth kept it has none.
  const failed = d.failedTurn ?? null;
  if (failed === null) return null;
  const why = Ending.endingOf({
    state: d.state,
    endedWhy: null,
    wakeRefused: null,
    waitsUntil: null,
    wakeAgainAt: null,
    exhausted: false,
    by: null,
    place: d.place,
    cause: null,
    failedTurn: failed,
  });
  return why === null ? null : { ...why, at: failed.at };
}

/** A session as the pages show it, its people by login (`who`). */
export function sessionFrom(
  d: Session.Detail,
  agent: string,
  who: (id: number) => string,
): AgentSession {
  return {
    id: d.id,
    agent,
    runner: d.runner,
    harness: d.harness,
    place: d.place,
    state: d.state,
    since: d.since,
    startedAt: d.startedAt,
    startedBy: who(d.startedBy),
    cause: startCauseOf(d.cause),
    goal: d.goal,
    message: d.message,
    goalSetAt: d.goalSetAt,
    goalSetBy: who(d.goalSetBy),
    renews: d.renews,
    nativeId: d.nativeId,
    workdir: d.workdir,
    endedAt: d.endedAt,
    endedWhy: d.endedWhy,
    stopCause: d.stopCause,
    deletedWith: d.deletedWith,
    endedBy: d.endedBy === null ? null : who(d.endedBy),
    unheardSince: d.unheardAt,
    queued: d.queued === true,
    asleepWhy:
      d.state !== "asleep"
        ? null
        : Ending.endingOf({
            state: d.state,
            endedWhy: null,
            wakeRefused: d.wakeRefused,
            waitsUntil: d.waitsUntil,
            wakeAgainAt: d.wakeAgainAt,
            exhausted: false,
            by: null,
            place: d.place,
            cause: d.stopCause,
          }),
    refused: refusedOf(d),
    restartFailed: restartFailedOf(d),
    wokeUnread: wokeUnread(d, Date.now()),
    // Woken by itself (githost woke it, or its own watch was answered) says nothing to a reader.
    ...wokenOf(d, agent, who),
    wokenFrom: null,
    overflowed: d.overflowed ?? null,
    role:
      // Its program is left out for a token that doesn't read it, which no page is read with.
      d.guide === null || d.guide.program === null || d.guide.commit === null
        ? null
        : {
            role: d.guide.role,
            program: d.guide.program,
            commit: d.guide.commit,
            files: [...(d.guide.files ?? [])],
          },
    usage: usageOf(d.usage),
    resumes: d.resumes,
    model: d.model,
    effort: d.effort,
    modelFrom: d.modelFrom,
    effortFrom: d.effortFrom,
    ran: d.ran,
    remoteControl: d.remoteControl,
    remoteControlUrl: remoteControlUrlOf(d.remoteControlUrl),
    remoteControlLink: d.remoteControlLink,
    asking: d.asking,
    setup: d.setup,
    resumed: d.resumed,
    freshWhy: d.freshWhy,
    kept: keptListOf(d.kept),
  };
}

/**
 * An agent's budget as the pages show it: auth keeps micro-dollars, the pages dollars. Whether it's running
 * low comes with the whole of auth's answer (`view`), where the page read that.
 */
export function budgetFrom(
  b: Budget.State,
  view?: Pick<
    Budget.View,
    "lowAt" | "pace" | "spentBelow" | "below" | "gathering" | "gatheredWithout"
  >,
): WebBudget {
  const usd = (n: number) => n / 1_000_000;
  return {
    budget: b.budget === null ? null : usd(b.budget),
    spent: usd(b.spent),
    allotted: usd(b.allotted),
    headroom: b.budget === null ? null : usd(b.budget - b.spent - b.allotted),
    exhausted: b.exhaustedAt !== null,
    exhaustedAt: b.exhaustedAt,
    unpriced: [...b.unpriced],
    low:
      view === undefined || view.lowAt === null
        ? null
        : { perHour: usd(view.pace.perHour) },
    spentBelow: usd(view?.spentBelow ?? 0),
    below:
      view?.below === undefined
        ? null
        : {
            spent: usd(view.below.microUsd),
            since: countedFrom(view.below.since, spentFrom()),
          },
    gathering:
      view?.gathering === undefined
        ? undefined
        : {
            more: usd(view.gathering.more),
            by: view.gathering.by,
            agents: view.gathering.agents,
            waiting: view.gathering.waiting,
            kept: view.gathering.kept,
            silent: view.gathering.silent.flatMap(({ login }) =>
              login === null ? [] : [login],
            ),
          },
    gatheredWithout:
      view?.gatheredWithout === undefined
        ? undefined
        : {
            usd: usd(view.gatheredWithout.microUsd),
            agents: view.gatheredWithout.agents,
            login: view.gatheredWithout.login,
          },
  };
}

/** What the session page reads. */
export interface SessionPage {
  readonly agent: DirectoryAgent;
  readonly session: AgentSession;
  /** The session that renewed it: its id, start, and who started it, by login. */
  readonly renewedBy: {
    id: string;
    startedAt: number;
    startedBy: string;
  } | null;
  /** The sessions it renewed and resumed, where the agent still has them. */
  readonly older: AgentSession | undefined;
  readonly resumedFrom: AgentSession | undefined;
  /** The agent's budget, while this is its live session; null otherwise or with none. */
  readonly budget: WebBudget | null;
  /** Null where the viewer may see the session and not what's said in it. */
  readonly transcript: TranscriptChunk | null;
  /** With no transcript: the agent answers to the viewer, and only since the conversation began. */
  readonly answersSince: boolean;
  /** With no transcript: who deleted it for good, and when. */
  readonly transcriptDeleted: {
    readonly by: string;
    readonly at: number | null;
  } | null;
  readonly runners: readonly Runner[];
  /** The viewer's own codespace it ran in, by its name in its address and as they call it; undefined for any other place. */
  readonly codespace: Pick<WhereCodespace, "name" | "displayName"> | undefined;
  /**
   * What it had changed and not pushed when its runner last looked; null where the viewer doesn't read it,
   * its runner never looked, or the read failed.
   */
  readonly notPushed: {
    readonly at: number;
    readonly clones: readonly ClonePushed[];
  } | null;
  readonly events: readonly GitEvent[];
  /** The pull requests it opened, of the agent's newest updated (agent-pulls.ts PULLS_READ), where the viewer reads them. */
  readonly pulls: readonly AgentPull[];
  /** The agent itself, for the header its page has (agent-header.ts). */
  readonly about: HeaderFacts;
}

/**
 * Agent `login`'s session `id` with what its page shows, its transcript at `at`. 404
 * (HttpError) for an agent or session the viewer can't see.
 *
 * Bounds, in subrequests: directory 1, the session 1, the two it follows 2 at most, the agent itself 1
 * (auth's page read), what it may use 2 and its own row 1, the transcript 1, names 1, runners 1, the agent's activity 4,
 * what woke it 2 (its first cause's issue, and which of the others' repositories the viewer reads), what
 * it hasn't pushed 1, its pull requests 1: 19 at most.
 */
export async function sessionPage(
  s: Services,
  login: string,
  id: string,
  at: ChunkAt,
): Promise<SessionPage> {
  const agent = await agentNamed(s, login, "retired-too");
  const ref = { accountId: agent.id };
  const d = await onAccount(s, "auth session by id", (a) =>
    SessionClient.getSessionById(a, ref, id),
  );
  const byId = (other: string | null) =>
    other === null
      ? Promise.resolve(undefined)
      : unlessGone(
          onAccount(s, "auth session by id", (a) =>
            SessionClient.getSessionById(a, ref, other),
          ),
        );
  const [
    older,
    resumed,
    self,
    read,
    places,
    feed,
    on,
    readable,
    changes,
    opened,
  ] = await Promise.all([
    byId(d.renews),
    d.resumes === d.renews ? Promise.resolve(undefined) : byId(d.resumes),
    readAbout(s, agent),
    transcriptPage(s, agent.id, id, at).catch(
      (e: unknown): TranscriptChunk | null | "deleted" => {
        if (e instanceof HttpError && e.status === 404) return null;
        // Deleted for good by a person (requirements §7): said as that, not as unreadable.
        if (e instanceof HttpError && e.status === 410) return "deleted";
        throw e;
      },
    ),
    listPlaces(s, { id: agent.ownerId, login: agent.owner }).catch(
      (e: unknown): Awaited<ReturnType<typeof listPlaces>> => {
        // Another owner's runners aren't the viewer's to list: the page names the runner by id.
        if (e instanceof HttpError && e.status < 500)
          return { runners: [], codespaces: [], inCodespaces: null };
        throw e;
      },
    ),
    // Its acts, wherever it acted, in repositories the viewer reads.
    agentActivity(s, agent, null, ACTS_SHOWN),
    wokenOn(d.wokenFrom, agent.id, (from) =>
      onRepo(s, "repo issue", (a) =>
        IssuesClient.get(a, from.repoId, from.number),
      ),
    ),
    // Like the first cause's read, worth less than the page: a failure names none of them.
    readableNames(s, alsoRepos(d.wokenAlso, agent.id)).catch(
      (): ReadonlyMap<number, string> => new Map(),
    ),
    // Worth less than the page: refused to whoever may not read its transcript, and said nothing of.
    // Not yet begun, it has changed nothing (and its page may ask how many run at once instead).
    d.state === "starting" || d.queued === true
      ? null
      : onAccount(s, "auth session changes", (a) =>
          SessionClient.getChanges(a, ref, id),
        ).catch((e: unknown) => {
          if (!(e instanceof HttpError && e.status < 500))
            console.error(failureLine("session: changes", e));
          return null;
        }),
    // The agent's pull requests, of which the page lists those from this session. Worth less than the page.
    d.state === "starting" || d.queued === true
      ? []
      : readReviews(s, {
          filter: "all",
          state: "all",
          kind: "pull",
          repoId: null,
          q: null,
          narrow: { authorId: agent.id },
          cursor: null,
          limit: PULLS_READ,
        }).then(
          ({ reviews }) => reviews.filter((e) => openedIn(e.createdAt, d)),
          (e: unknown) => {
            if (!(e instanceof HttpError && e.status < 500))
              console.error(failureLine("session: pull requests", e));
            return [];
          },
        ),
  ]);
  const deleted = read === "deleted";
  const transcript = deleted ? null : read;
  const viewer = s.viewerId;
  const answersSince =
    transcript === null &&
    !deleted &&
    viewer !== null &&
    "value" in self.page.tree &&
    self.page.tree.value.chain.includes(viewer);
  const followed = d.resumes === d.renews ? older : resumed;
  const ids = [
    ...aboutIds(self),
    ...[d, older, followed].flatMap((x) =>
      x === undefined ? [] : sessionIds(x),
    ),
    ...(d.renewedBy === null ? [] : [d.renewedBy.startedBy]),
    // Only for who could read it: to anyone else its transcript is as if there were none.
    ...(deleted && d.transcriptDeleted !== null
      ? [d.transcriptDeleted.by]
      : []),
    ...opened.flatMap((e) => e.pull?.waitingOn.accounts ?? []),
  ];
  s.budget.spend("directory names by id");
  const woke = d.wokenFrom;
  const named = await namedByIdsWithRepos(await s.directory(), ids, [
    ...(woke === null || on === null || woke.what === "message"
      ? []
      : [woke.repoId]),
    ...new Set(opened.map((e) => e.repoId)),
  ]);
  const who = (n: number): string =>
    (isAgentId(n)
      ? named.agents.get(n)?.login
      : named.accounts.get(n)?.login) ?? "someone";
  const about = aboutOf(
    self,
    who,
    (n) => named.accounts.get(n)?.revoked === true,
  );
  return {
    agent,
    about,
    session: {
      ...sessionFrom(d, agent.login, who),
      wokenFrom: wokenFromOf({
        from: woke,
        on,
        repo:
          woke === null || woke.what === "message"
            ? undefined
            : named.repos.get(woke.repoId),
        also: d.wokenAlso,
        readable,
        viewer,
        agent,
      }),
    },
    renewedBy:
      d.renewedBy === null
        ? null
        : {
            id: d.renewedBy.id,
            startedAt: d.renewedBy.startedAt,
            startedBy: who(d.renewedBy.startedBy),
          },
    older:
      older === undefined ? undefined : sessionFrom(older, agent.login, who),
    resumedFrom:
      followed === undefined
        ? undefined
        : sessionFrom(followed, agent.login, who),
    // The agent's, so it tells how its current session stands, and no other.
    budget: isCurrent(d) ? (about.sessions?.budget ?? null) : null,
    transcript,
    answersSince,
    transcriptDeleted: !deleted
      ? null
      : d.transcriptDeleted === null
        ? // Deleted since the session was read.
          { by: "someone", at: null }
        : { by: who(d.transcriptDeleted.by), at: d.transcriptDeleted.at },
    runners: places.runners,
    codespace: places.codespaces.find((c) => c.id === d.runner),
    notPushed:
      changes === null || changes.at === null
        ? null
        : { at: changes.at, clones: changes.clones },
    events: feed.events,
    pulls: opened.flatMap((e) => {
      const repo = named.repos.get(e.repoId);
      const pull =
        repo === undefined
          ? null
          : pullOf(e, `${repo.owner}/${repo.name}`, who, viewer);
      return pull === null ? [] : [pull];
    }),
  };
}

/**
 * Delete agent `login`'s session `id`'s transcript for good, as the viewer: auth decides who may
 * (a person who answers for it), and 404s anyone else. 2 subrequests: the directory, then auth.
 */
export async function deleteTranscript(
  s: Services,
  login: string,
  id: string,
): Promise<void> {
  const agent = await agentNamed(s, login, "retired-too");
  await onAccount(s, "auth delete transcript", (a) =>
    SessionClient.deleteTranscript(a, { accountId: agent.id }, id),
  );
}

/** What a live session page polls besides its transcript: its state and the agent's latest acts. */
export interface SessionTick {
  /** As the page's header says it (shownState): out of budget, unreachable, and the rest. */
  readonly state: string;
  /** It's up and between turns (agent-state.ts restingSince). */
  readonly resting: boolean;
  readonly events: readonly GitEvent[];
}

/**
 * Agent `login`'s session `id`'s state now, and the agent's latest acts, as many as its page
 * shows.
 *
 * Bounds, in subrequests: directory 1, the session 1, its budget 1, the agent's activity 4: 7.
 */
export async function sessionTick(
  s: Services,
  login: string,
  id: string,
): Promise<SessionTick> {
  const agent = await agentNamed(s, login, "retired-too");
  const ref = { accountId: agent.id };
  const [d, budget, feed] = await Promise.all([
    onAccount(s, "auth session by id", (a) =>
      SessionClient.getSessionById(a, ref, id),
    ),
    onAccount(s, "auth budget", (a) =>
      BudgetClient.getBudget(a, ref, { before: null, limit: 1 }),
    ),
    agentActivity(s, agent, null, ACTS_SHOWN),
  ]);
  // Names aren't shown here: the state reads none.
  const session = sessionFrom(d, agent.login, () => "");
  return {
    // The agent's budget is its live session's: a renewed one that's still stopping isn't it.
    state: shownState(
      session,
      d.state !== "ended" && d.renewedBy === null
        ? budgetFrom(budget.state)
        : null,
    ),
    resting: restingSince(session) !== null,
    events: feed.events,
  };
}

/** A page of an agent's activity, as its pages show it. */
export interface AgentActivity {
  /** Oldest first, only in repositories the viewer still reads. */
  readonly events: readonly GitEvent[];
  /** The next, older page's cursor; null at the end of what's kept. A thinned page keeps it. */
  readonly cursor: string | null;
  /** What's kept starts here: "activity from the last 90 days". */
  readonly retainedSince: number;
}

/**
 * Agent `agent`'s activity across the Tenants it acts in, from its home (Tenant.agentActivity),
 * a page of `limit` after `cursor`; each page's repositories re-checked against what the viewer
 * reads now, as the reads would (POST /reads/readable).
 *
 * Bounds, in subrequests: the home 1, names 1, repositories 1, readable 1.
 */
export async function agentActivity(
  s: Services,
  agent: DirectoryAgent,
  cursor: string | null,
  limit: number,
): Promise<AgentActivity> {
  // Its home shows it to whoever auth shows its sessions.
  const answer = await s.withSeal(async (on) => {
    s.budget.spend("tenant agent activity");
    return Tenant.agentActivity(
      { TenantDomain: (await s.env()).TenantDomain, token: on ?? undefined },
      { tenantId: agent.ownerId },
      { accountId: agent.id, kinds: [...SHOWN_KINDS], cursor, limit },
    );
  });
  const asked: EventsAsk = { cursor, after: null, wait: 0, limit };
  const kept = shownEvents(
    { events: answer.events, cursor: answer.cursor, tail: null },
    asked,
  );
  const [who, repo] = await Promise.all([
    people(s, eventIds(kept)),
    repoNames(
      s,
      kept.map((e) => e.repoId),
    ),
  ]);
  const rows = eventRows(kept, who, repo);
  const names = [...new Set(rows.map((r) => r.repo))].flatMap((n) => {
    const slash = n.indexOf("/");
    return slash < 0
      ? []
      : [{ owner: n.slice(0, slash), name: n.slice(slash + 1) }];
  });
  const readable =
    names.length === 0
      ? new Set<string>()
      : await s.withSeal(async (on) => {
          s.budget.spend("repo reads readable");
          const { reads } = await s.rest(on);
          const found = await ReadsClient.readable(reads, { names });
          return new Set(found.found.map((f) => f.asked.toLowerCase()));
        });
  return {
    events: rows.filter((r) => readable.has(r.repo.toLowerCase())),
    cursor: answer.cursor,
    retainedSince: answer.retainedSince,
  };
}
