// The viewer's own codespace, for its page (pages/codespaces/[name].astro). auth answers 404 to anyone but its
// person, admins and the organization's owners included, so the page is a 404 to them too.
//
// Bounds, in subrequests: ownCodespace 1; repoOf 2, and none for one with no repository; standInOf none;
// agentsThere 2 and one for each of up to MOST_HOMES accounts whose agents are there, and 1 when nobody is there.
import { nothingUnpushed } from "@githost/lib/machine-unpushed";
import type * as Codespace from "@githost/auth/codespace";
import * as CodespaceClient from "@githost/auth/codespace-client";
import * as SessionClient from "@githost/auth/session-client";
import { HttpError } from "@githost/lib/http-error";
import { namedByIds } from "@githost/directory/read";
import * as RunnerQueueClient from "@githost/repo/runner-queue";
import * as Tenant from "@githost/repo/tenant";
import { reposWith } from "@githost/rest/names";
import { onTenant } from "./account/on-tenant";
import { asLeft, askedIn } from "./account/asked-in";
import { onceAnswered } from "./account/asked-there";
import { spokeOfListed } from "./account/spoke";
import { isHeldStart } from "./account/spoke-words";
import { critter } from "./critters";
import type { AgentThere, StandIn } from "./machine-view";
import type { Services } from "./services/request";
import { questionTo, standsThere } from "./workspace/doing";

/** The viewer's codespace `name`, or undefined when it isn't theirs or isn't there. */
export async function ownCodespace(
  s: Services,
  name: string,
): Promise<Codespace.Val | undefined> {
  const person = s.viewerId;
  if (person === null) return undefined;
  try {
    return await s.withSeal(async (on) => {
      s.budget.spend("auth codespace");
      return await CodespaceClient.get(
        {
          AccountDomain: (await s.env()).AccountDomain,
          token: on ?? undefined,
        },
        { accountId: person },
        name,
      );
    });
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return undefined;
    throw e;
  }
}

/** Its repository, `owner/name`: undefined where it has none, or its person can't read it now. */
export async function repoOf(
  s: Services,
  c: Codespace.Val,
): Promise<string | undefined> {
  const on = c.on;
  if (on === null) return undefined;
  const repo = await s.withSeal(async (seal) => {
    s.budget.spend("directory repositories by id");
    s.budget.spend("repo reads readable");
    return (await reposWith(await s.rest(seal), [on.repoId])).get(on.repoId);
  });
  return repo === undefined ? undefined : `${repo.owner}/${repo.name}`;
}

/**
 * What `c` shows while it starts, and until its repository is cloned there: that repository at its branch, as far as
 * the viewer reads it now. Undefined for one that's up with its repository, made with no repository, or on one they can't read any more.
 */
export function standInOf(
  c: Codespace.Val,
  repo: string | undefined,
): StandIn | undefined {
  const on = c.on;
  if (on === null || repo === undefined) return undefined;
  // Up, and its machine hasn't said its repository is there.
  const cloning = c.setup === null || c.setup.state === "cloning";
  if (c.state === "Available" && !cloning) return undefined;
  const git = c.git;
  return {
    repo,
    ref: git?.ref ?? on.ref,
    unpushed: c.unpushed === null || !nothingUnpushed(c.unpushed),
  };
}

/** Most agents a codespace's page names. */
const MOST_AGENTS = 50;

/** Most accounts whose agents there are asked about: its person's, and a few organizations'. */
const MOST_HOMES = 4;

/**
 * By name, so that nobody moves along the top as another goes to sleep, and a press lands on whoever was read there.
 * One that's stopping comes last: started again meanwhile, its agent's place is the new one's.
 */
const inOrder = (a: AgentThere, b: AgentThere): number => {
  const [x, y] = [a, b].map(
    ({ state, login }) => `${state === "stopping" ? "1" : "0"} ${login}`,
  );
  return (x ?? "").localeCompare(y ?? "");
};

/**
 * The agents with a session in the viewer's codespace `c`: its queue's list, which hears of a
 * start or a sleep as it happens, and of a session that stops by itself with the machine's next report. With how each
 * is, as the Agents list says it, from its home's rows: one call for each home, that of
 * `placeOf` (the `owner/name` of the agent whose place it is) first and the fullest next. Where one asked them
 * something, up to two more: what it asked, and what they've answered since (askedIn).
 */
export async function agentsThere(
  s: Services,
  c: Pick<Codespace.Val, "id" | "state" | "standingBy" | "signedIn">,
  placeOf: string | null,
  /** The viewer's login. */
  person: string,
): Promise<readonly AgentThere[]> {
  const there = await sessionsThere(s, c);
  const homes = new Map<number, number[]>();
  const isIts = (x: (typeof there)[number]): boolean =>
    x.there.login.toLowerCase() === placeOf?.toLowerCase();
  const its = there.find(isIts)?.ownerId;
  for (const x of there)
    homes.set(x.ownerId, [...(homes.get(x.ownerId) ?? []), x.agentId]);
  const weight = ([home, ids]: readonly [number, number[]]): number =>
    home === its ? MOST_AGENTS + 1 : ids.length;
  const asked = [...homes]
    .sort((a, b) => weight(b) - weight(a))
    .slice(0, MOST_HOMES);
  const pages = await Promise.all(
    asked.map(([tenantId, ids]) =>
      onTenant(s, "tenant agent rows", (access) =>
        Tenant.listingRows(access, { tenantId }, ids, true),
      ).catch((e: unknown) => {
        // Who's there is still true without what each is about, which is asked again with the rest.
        if (e instanceof HttpError) return null;
        throw e;
      }),
    ),
  );
  const rows = new Map(
    pages.flatMap((p) => (p?.agents ?? []).map((r) => [r.accountId, r])),
  );
  const viewer = { id: s.viewerId ?? 0, login: person };
  // Whom it answers to and who set its goal matter only where that's the person: nobody else is named here.
  const loginOf = (id: number): string => (id === viewer.id ? person : "");
  const spoke = new Map(
    there.flatMap((x) => {
      const row = rows.get(x.agentId);
      const home = {
        login: x.there.login.split("/")[0] ?? "",
        type: "User" as const,
      };
      return row === undefined
        ? []
        : [[x.agentId, spokeOfListed(home, row, loginOf)] as const];
    }),
  );
  // A question they've answered isn't theirs any more, though its row says so until the agent reads the answer.
  const answered = await askedIn(s, [...spoke.values()], person);
  const now = Date.now();
  return there.map((x) => {
    const row = rows.get(x.agentId);
    const said = spoke.get(x.agentId);
    if (row === undefined || said === undefined) return x.there;
    const left = asLeft(said, answered, s.viewerId);
    return {
      ...x.there,
      stands: standsThere(
        Tenant.Standing.ofRow(
          left.asks === null && row.asks !== null
            ? // They've answered, and its row says it waits for them until it reads that.
              onceAnswered(row)
            : left.asks !== null && isHeldStart(left.asks)
              ? // What a held start waits for is known here, and said, more closely (`needs`).
                { ...row, asks: null }
              : row,
          now,
        ),
        viewer.id,
        now,
      ),
      question: questionTo(left, answered, viewer.id),
    };
  });
}

/** Whether `agent`'s last start failed, so that a folder it has may be one it never worked in. False where that can't be read. Bounds: 1. */
export async function couldntStart(
  s: Services,
  agent: { readonly id: number; readonly ownerId: number },
): Promise<boolean> {
  const page = await onTenant(s, "tenant agent row", (access) =>
    Tenant.listingRows(access, { tenantId: agent.ownerId }, [agent.id], true),
  ).catch((e: unknown) => {
    if (e instanceof HttpError) return null;
    throw e;
  });
  const row = page?.agents[0];
  return (
    row !== undefined &&
    Tenant.Standing.ofRow(row, Date.now()).cause === "start-failed"
  );
}

/**
 * Let the agent whose session `session` is held in the viewer's codespace `c` go on, or end that session, with
 * what waited dropped and its machine left as it is. Its person's own act, and that agent's alone. Bounds: 3.
 */
export async function settleHeld(
  s: Services,
  c: Pick<Codespace.Val, "id" | "state" | "standingBy" | "signedIn">,
  session: string,
  what: "go-on" | "end",
): Promise<void> {
  const agent = (await sessionsThere(s, c)).find(
    (a) => a.there.session === session,
  );
  if (agent === undefined)
    throw new HttpError({
      status: 404,
      type: "no-session",
      message: "That agent isn't in this codespace anymore",
    });
  await s.withSeal(async (on) => {
    s.budget.spend(
      what === "go-on" ? "auth wake session" : "auth stop session",
    );
    const env = await s.env();
    const access = { AccountDomain: env.AccountDomain, token: on ?? undefined };
    const ref = { accountId: agent.agentId };
    if (what === "go-on") await SessionClient.wakeSession(access, ref);
    else await SessionClient.stopSession(access, ref);
  });
}

/** What a start waits for there, once the codespace is up: before that it only waits for that. */
const needsOf = (
  c: Pick<Codespace.Val, "state" | "standingBy" | "signedIn">,
): AgentThere["needs"] =>
  c.state !== "Available"
    ? null
    : !c.standingBy
      ? "runner"
      : c.signedIn === false
        ? "sign-in"
        : null;

/** What a start there waits for: its person first, since room does nothing for it until they've acted. */
const waitsFor = (
  person: AgentThere["needs"],
  full: boolean,
  capacity: number,
): Pick<AgentThere, "needs" | "atATime"> =>
  person === null && full
    ? { needs: "room", atATime: capacity }
    : { needs: person, atATime: null };

/** Its sessions as its page lists them, each with its agent's id, which stays on the server. */
async function sessionsThere(
  s: Services,
  c: Pick<Codespace.Val, "id" | "state" | "standingBy" | "signedIn">,
): Promise<
  readonly {
    readonly agentId: number;
    readonly ownerId: number;
    readonly there: AgentThere;
  }[]
> {
  const e = await s.env();
  let view: Awaited<ReturnType<typeof RunnerQueueClient.view>>;
  try {
    view = await s.withSeal((on) => {
      s.budget.spend("runner queue view");
      return RunnerQueueClient.view(
        { RunnerQueueDomain: e.RunnerQueueDomain, token: on ?? undefined },
        { runnerId: c.id },
      );
    });
  } catch (err) {
    // One just made may not have its queue yet.
    if (err instanceof HttpError && err.status === 404) return [];
    throw err;
  }
  const sessions = view.sessions.slice(0, MOST_AGENTS);
  // Its runner starts as many as it takes, and the rest wait there with nothing said of why.
  const { capacity } = view.runner;
  const full =
    view.sessions.filter((x) => x.state === "running" || x.state === "stopping")
      .length >= capacity;
  if (view.runner.ownerId !== s.viewerId || sessions.length === 0) return [];
  s.budget.spend("directory names by id");
  const named = await namedByIds(await s.directory(), [
    ...new Set(sessions.map((x) => x.agentId)),
  ]);
  return sessions
    .flatMap((x) => {
      const agent = named.agents.get(x.agentId);
      if (agent === undefined || x.state === "ended") return [];
      const { login, ownerId } = agent;
      return [
        {
          agentId: x.agentId,
          ownerId,
          there: {
            session: x.id,
            login,
            name: login.split("/").at(-1) ?? login,
            state: x.state === "running" ? ("awake" as const) : x.state,
            held: x.held,
            ...(x.state === "starting"
              ? waitsFor(needsOf(c), c.state === "Available" && full, capacity)
              : { needs: null, atATime: null }),
            stands: null,
            question: null,
            mark: critter(login, false, 20, `cr-${x.id}`),
          },
        },
      ];
    })
    .sort((a, b) => inOrder(a.there, b.there));
}
