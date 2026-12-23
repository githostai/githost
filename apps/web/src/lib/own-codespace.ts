// The viewer's own codespace, for its page (pages/codespaces/[name].astro). auth answers 404 to anyone but its
// person, admins and the organization's owners included, so the page is a 404 to them too.
//
// Bounds, in subrequests: ownCodespace 1; repoOf 2, and none for one with no repository; standInOf none;
// agentsThere 2, 3 in an agent's place, and 1 when nobody is there.
import { nothingUnpushed } from "@githost/lib/machine-unpushed";
import type * as Codespace from "@githost/auth/codespace";
import * as CodespaceClient from "@githost/auth/codespace-client";
import * as SessionClient from "@githost/auth/session-client";
import { HttpError } from "@githost/lib/http-error";
import { namedByIds } from "@githost/directory/read";
import * as RunnerQueueClient from "@githost/repo/runner-queue";
import * as Tenant from "@githost/repo/tenant";
import { reposWith } from "@githost/rest/names";
import { conditionOf, troubleWords } from "./account/condition";
import { onTenant } from "./account/on-tenant";
import { critter } from "./critters";
import type { AgentThere, StandIn } from "./machine-view";
import type { Services } from "./services/request";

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

/** One that's stopping comes last: started again meanwhile, its agent's place is the new one's. */
const ORDER: readonly AgentThere["state"][] = [
  "awake",
  "starting",
  "asleep",
  "stopping",
];

/** Most agents a codespace's page names. */
const MOST_AGENTS = 50;

/**
 * The agents with a session in the viewer's codespace `c`, awake ones first: its queue's list, which hears of a
 * start or a sleep as it happens, and of a session that stops by itself with the machine's next report. In the place
 * of one of them, `placeOf` (its `owner/name`), that one's trouble too: one call more, however many are there.
 */
export async function agentsThere(
  s: Services,
  c: Pick<Codespace.Val, "id" | "state" | "standingBy" | "signedIn">,
  placeOf: string | null,
): Promise<readonly AgentThere[]> {
  const there = await sessionsThere(s, c);
  const its = there.find(
    (x) => x.there.login.toLowerCase() === placeOf?.toLowerCase(),
  );
  const trouble = its === undefined ? null : await troubleOf(s, its);
  return there.map((x) => (x === its ? { ...x.there, trouble } : x.there));
}

/** What keeps an agent from working or hearing, in the words its own page and the lists use. Its home's row: 1 call. */
async function troubleOf(
  s: Services,
  a: { readonly agentId: number; readonly ownerId: number },
): Promise<string | null> {
  const page = await onTenant(s, "tenant agent row", (access) =>
    Tenant.listingRows(access, { tenantId: a.ownerId }, [a.agentId], false),
  );
  const row = page?.agents[0];
  return row === undefined ? null : troubleWords(conditionOf(row, null));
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
            needs: x.state === "starting" ? needsOf(c) : null,
            trouble: null,
            mark: critter(login, false, 20, `cr-${x.id}`),
          },
        },
      ];
    })
    .sort(
      (a, b) => ORDER.indexOf(a.there.state) - ORDER.indexOf(b.there.state),
    );
}
