// What repo's objects ask each other through their ports, held to the routes they ask (githost/githost#1205).
//
// Most tests of an object give its ports answers of their own, so a port whose call the other object refuses passes
// them all and fails only on githost.ai, some of them silently: several take a 403 for "it's gone". Here every method
// of every port is called as the Worker wires it, and each call it makes to an object is held to that object's own
// guard and route table, and each to the engine to the engine's. The methods are found, not listed, so a new one is held to this without anybody adding it.
import { env } from "cloudflare:workers";
import { getAuthClaims, importIssuerKeys } from "@githost/lib/claims";
import { reads } from "@githost/directory/d1";
import {
  CONTAINER_ROUTES,
  JOB_ROUTES,
  SERVICE_ROUTES as ENGINE_SERVICE_ROUTES,
} from "@githost/engine/routes";
import type { Route } from "@githost/lib/route-table";
import { beforeAll, describe, expect, it } from "vitest";
import type { Env } from "../src/cloudflare.ts";
import { lostWakesPort } from "../src/dead/dead-queue.ts";
import { tellPort, type Start } from "../src/dead/lost-starts.ts";
import { portsFromEnv as inboxPorts } from "../src/inbox/inbox-ports.ts";
import { portsFromEnv as repoPorts } from "../src/repo/ports.ts";
import { matchRoute, requireAccepted } from "../src/route-guard.ts";
import { OBJECT_ROUTES } from "../src/routes.ts";
import { portsFromEnv as runnerQueuePorts } from "../src/runner-queue/runner-queue-ports.ts";
import { wikiPort } from "../src/wiki/wiki-port.ts";
import { addAccount, applyDirectory } from "./directory.ts";

/** An id, wherever one is asked for. */
const ID = 7;
/** What fits any argument: it reads as ID where a number or a word is wanted, and its fields are the same again. */
const anything: unknown = new Proxy(() => anything, {
  get: (_, key) => {
    if (key === Symbol.toPrimitive || key === "toJSON") return () => ID;
    if (key === Symbol.iterator) return () => [][Symbol.iterator]();
    if (typeof key === "symbol" || key === "then") return undefined;
    return /(?:Id|^id|^user|^number)$/.test(key) ? ID : anything;
  },
  has: () => true,
});
/** A method's arguments, tried in turn until it asks something: some take an object where others take an id. */
const ARGUMENTS: readonly (readonly unknown[])[] = [
  Array.from({ length: 8 }, () => anything),
  Array.from({ length: 8 }, () => ID),
  [anything, ...Array.from({ length: 7 }, () => ID)],
];

/** One call to an object: what its guard says, and the account its seal acts for, if it acts for one. */
interface Asked {
  readonly call: string;
  readonly refusal: string | undefined;
  readonly acts?: number | undefined;
}

/** The engine's objects and its service: their guards are their routes' own rows (its routes.ts, takenAt). */
const OF_ENGINE: Readonly<Record<string, readonly Route[]>> = {
  JobDomain: JOB_ROUTES,
  ContainerDomain: CONTAINER_ROUTES,
  EngineService: ENGINE_SERVICE_ROUTES,
};

async function asked(to: string, request: Request): Promise<Asked> {
  const { pathname } = new URL(request.url);
  const call = `${to} ${request.method} ${pathname}`;
  const engine = OF_ENGINE[to];
  try {
    const { route } = matchRoute(
      engine ?? OBJECT_ROUTES[to] ?? [],
      request.method,
      pathname,
    );
    const keys = await importIssuerKeys(
      env.PRINCIPAL_PUBLIC_KEYS,
      env.SERVICE_PUBLIC_KEYS,
    );
    // The engine's packs and logs take a pack grant in the body, each checked for what it names (its grants.ts), and
    // a refusal of one is never quiet (its granted.ts). Here, only that the route is there.
    if (route.accepts.some(({ kind }) => kind === "packs"))
      return { call, refusal: undefined };
    const opened = await getAuthClaims(request, {
      keys,
      self: engine === undefined ? "repo" : "engine",
    });
    requireAccepted(route, opened);
    const acting =
      opened?.claims.kind === "service" ? opened.claims.acting : undefined;
    const acts = acting?.kind === "for" ? acting.id : undefined;
    // ContainerDomain asks further whose container it is, whatever the call.
    return {
      call,
      acts,
      refusal:
        to === "ContainerDomain" && acts === undefined
          ? "its seal acts for nobody"
          : undefined,
    };
  } catch (error) {
    return { call, refusal: String(error) };
  }
}

/** The Worker's bindings, where each of repo's own objects and the engine's is stood in for by its guard, and answers `{}`. */
function guarded(calls: Promise<Asked>[]): Env {
  return new Proxy(env, {
    get: (at, key) => {
      if (
        typeof key !== "string" ||
        !(key in OBJECT_ROUTES || key in OF_ENGINE)
      ) {
        const bound: unknown = Reflect.get(at, key);
        return bound;
      }
      const stub = {
        fetch: (input: RequestInfo, init?: RequestInit) => {
          calls.push(asked(key, new Request(input, init)));
          return Promise.resolve(Response.json({}));
        },
      };
      return key === "EngineService" ? stub : { getByName: () => stub };
    },
  });
}

/** Every method under `port`, by its name. */
function methodsOf(
  port: object,
  under = "",
): [string, (args: readonly unknown[]) => unknown][] {
  return Object.entries(port).flatMap(
    ([name, value]: [string, unknown]): ReturnType<typeof methodsOf> => {
      if (typeof value === "function")
        return [
          [under + name, (args): unknown => Reflect.apply(value, port, args)],
        ];
      return typeof value === "object" && value !== null
        ? methodsOf(value, under + name + ".")
        : [];
    },
  );
}

/** What each method of the ports asks of repo's objects, whatever it makes of the answer. */
async function callsOf(
  wire: (at: Env) => object,
): Promise<readonly (readonly [string, readonly Asked[]])[]> {
  const calls: Promise<Asked>[] = [];
  const by: [string, readonly Asked[]][] = [];
  for (const [name, method] of methodsOf(wire(guarded(calls)))) {
    for (const args of ARGUMENTS) {
      try {
        await method(args);
      } catch {
        // Its arguments and the answer are made up. What it asked is what counts.
      }
      if (calls.length > 0) break;
    }
    by.push([name, await Promise.all(calls.splice(0))]);
  }
  return by;
}

/** The ports that ask something other than repo's objects or the engine's: the directory, a queue, or a repository's Container on a pack grant. A machine call takes a request, and has its own test below. */
const ELSEWHERE =
  /^RepoDomain (?:beacon|directory|engine|webhooks)\.|^RepoDomain (?:crossRefs\.repoIds)$|^InboxDomain (?:now|push\.send|wake\.send|starts\.send|held\.answersFor|heir\.(?:of|sender)|tenant\.ofRepos)$|^RunnerQueueDomain (?:machine|send[A-Z]\w*)$/;

/** An agent, and a start of it by each road, lost: from a mod's hook, and by somebody's hand. */
const AGENT = 2 ** 40 + ID;
const WHO = { id: ID, kind: "user", login: "ada" } as const;
const LOST: readonly Start[] = [
  {
    kind: "mod-start",
    key: "r7.5",
    agentId: AGENT,
    repo: { repoId: ID, tenantId: ID, name: "ada/site" },
    run: 5,
    hook: "triage",
    lander: WHO,
    goal: null,
    message: "Look at it.",
    cause: {
      event: "issues.labeled",
      subject: { type: "issue", id: "7" },
      by: { accountId: ID, login: "ada" },
      brought: false,
    },
    at: 0,
  },
  {
    kind: "asked-start",
    key: "asked",
    agentId: AGENT,
    by: WHO,
    on: null,
    at: 0,
  },
];

beforeAll(async () => {
  await applyDirectory(env.directory);
  await addAccount(env.directory, { id: ID, login: "ada" });
  await env.directory
    .prepare(
      "INSERT INTO agents (id, owner_id, name, name_lc, maker_id) VALUES (?, ?, 'scout', 'scout', NULL)",
    )
    .bind(AGENT, ID)
    .run();
});

describe("what repo's objects ask through their ports", () => {
  for (const [who, wire] of [
    ["RepoDomain", (at: Env) => repoPorts(at, reads(at.directory))],
    ["InboxDomain", inboxPorts],
    ["RunnerQueueDomain", runnerQueuePorts],
    ["a wiki", wikiPort],
    [
      "a wake that was lost",
      (at: Env) => ({ tell: () => lostWakesPort(at)([ID]) }),
    ],
    ...LOST.map(
      (start) =>
        [
          `a lost ${start.kind}`,
          (at: Env) => ({ tell: () => tellPort(at)([start]) }),
        ] as const,
    ),
  ] as const)
    it(`is taken by the route it goes to, from ${who}`, async () => {
      const by = await callsOf(wire);
      expect(by).not.toEqual([]);
      expect(
        by.flatMap(([name, made]) =>
          made.flatMap(({ call, refusal }) =>
            refusal === undefined ? [] : [`${name}: ${call}: ${refusal}`],
          ),
        ),
      ).toEqual([]);
      // One that asks nothing here is one this test doesn't hold: name it above only if it asks elsewhere.
      expect(
        by
          .filter(([, made]) => made.length === 0)
          .map(([name]) => who + " " + name)
          .filter((name) => !ELSEWHERE.test(name)),
      ).toEqual([]);
    });

  it("acts for whose container it is: its agent, or a codespace's person", async () => {
    const calls: Promise<Asked>[] = [];
    const ports = runnerQueuePorts(guarded(calls));
    const agents = { runnerId: "runner-a", ownerId: 101, agentId: AGENT };
    const persons = {
      runnerId: "runner-c",
      ownerId: 101,
      codespace: "c-1",
      idleMinutes: 30,
    };
    for (const runner of [agents, persons]) {
      await ports.boot(runner);
      await ports.forget(runner);
      await ports.idle(runner);
      await ports.left(runner, "a.tar");
      await ports.dropLeft(runner, "a.tar");
    }
    await ports.machine(
      { runnerId: "runner-a", user: 102 },
      "files",
      new Request("https://queue/machine/files"),
    );
    const made = await Promise.all(calls);
    expect(made.map(({ refusal }) => refusal)).toEqual(
      made.map(() => undefined),
    );
    expect(made.map(({ acts }) => acts)).toEqual([
      ...Array.from({ length: 5 }, () => AGENT),
      ...Array.from({ length: 5 }, () => 101),
      102,
    ]);
  });
});
