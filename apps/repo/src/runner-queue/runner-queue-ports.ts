// The RunnerQueue's ports as the Worker wires them: the session-moved queue, the engine's container
// for a `container` runner, and the Tenant read an owner check may need (an org's owners). Each is one subrequest; a route makes at most one
// (runner-queue-routes.ts).
import { failureLine } from "@githost/lib/failure-line";
import type { Env } from "../cloudflare.ts";
import { HttpError } from "@githost/lib/http-error";
import { causeOfWire, type Cause } from "@githost/lib/causes";
import * as CiComputersClient from "../ci/ci-computers-client.ts";
import * as KeysClient from "../keys/keys-client.ts";
import { mintRepoSeal } from "../repo/mint.ts";
import * as TenantClient from "../tenant/tenant-client.ts";
import type * as Ctx from "./runner-queue-context.ts";
import * as Parse from "./runner-queue-parse.ts";

async function tenantAccess(
  env: Env,
  tenantId: number,
  purpose: string,
  forId: number | null,
): Promise<{
  readonly TenantDomain: Env["TenantDomain"];
  readonly token: string;
}> {
  const token = await mintRepoSeal(env.SERVICE_KEYS, {
    sub:
      forId === null
        ? { kind: "service", purpose, anonymous: true }
        : { kind: "service", purpose, for: forId },
    rid: crypto.randomUUID(),
  });
  return { TenantDomain: env.TenantDomain, token };
}

/** The engine's answers that mean it never will: the ask is wrong, or no containers run here. */
const FINAL: ReadonlySet<number> = new Set([400, 404, 405, 422, 501]);

/** What an engine's refusal says, or its status when it says nothing. */
/** The engine's refusal: its words, and its cause where it named one (lib's causes table). */
async function refusalOf(res: Response): Promise<{
  readonly error: string;
  readonly cause: Cause | null;
  readonly type: string | null;
}> {
  const text = (await res.text()).slice(0, 2_000);
  try {
    const body: unknown = JSON.parse(text);
    const message: unknown = Reflect.get(Object(body), "message");
    const type: unknown = Reflect.get(Object(body), "type");
    if (typeof message === "string" && message !== "")
      return {
        type: typeof type === "string" ? type : null,
        error: message.slice(0, 300),
        cause: causeOfWire(Reflect.get(Object(body), "cause")),
      };
  } catch {
    // Not JSON: its status says it.
  }
  return {
    type: null,
    error: "the container service answered " + String(res.status),
    cause: null,
  };
}

/** Ask the engine about one runner's container, under repo's seal for its agent, or its person. */
async function ask(
  env: Env,
  path: "boot" | "forget" | "idle" | "left",
  runner: Ctx.Boot,
  more: {
    readonly name?: string | undefined;
    readonly drop?: boolean;
  } = {},
): Promise<Response> {
  const seal = await mintRepoSeal(env.SERVICE_KEYS, {
    sub: {
      kind: "service",
      purpose: "container." + path,
      for: "agentId" in runner ? runner.agentId : runner.ownerId,
    },
    aud: ["engine"],
    rid: crypto.randomUUID(),
  });
  const res = await env.ContainerDomain.getByName(runner.runnerId).fetch(
    "https://container/" + path,
    {
      method: "POST",
      headers: {
        authorization: "Bearer " + seal,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        kind: "agentId" in runner ? "agent" : "codespace",
        ...runner,
        ...more,
      }),
    },
  );
  return new Response(res.body, res);
}

/** The engine's answer once it took it; undefined, and logged, when it didn't. */
async function taken(
  env: Env,
  path: "forget" | "idle",
  runner: Ctx.Boot,
): Promise<string | undefined> {
  try {
    const res = await ask(env, path, runner);
    const text = await res.text();
    if (res.ok) return text;
    console.error("runner-queue " + path, runner.runnerId, res.status, text);
  } catch (error) {
    console.error(
      failureLine("runner-queue " + path + " " + runner.runnerId, error),
    );
  }
  return undefined;
}

async function forget(
  env: Env,
  runner: Ctx.Boot,
): Promise<Ctx.Forgotten | undefined> {
  const answer = await taken(env, "forget", runner);
  if (answer === undefined) return undefined;
  try {
    const ran: unknown = Reflect.get(Object(JSON.parse(answer)), "ran");
    return { ran: ran === undefined ? undefined : Parse.parseRan(ran) };
  } catch (error) {
    // It's taken all the same: nothing is charged for a run it doesn't say.
    console.error(
      failureLine(`runner-queue forget: its answer ${runner.runnerId}`, error),
    );
    return { ran: undefined };
  }
}

async function boot(env: Env, runner: Ctx.Boot): Promise<Ctx.Booted> {
  try {
    const res = await ask(env, "boot", runner);
    if (res.ok) {
      const said: unknown = await res.json();
      const failed: unknown = Reflect.get(Object(said), "failed");
      return {
        kind: "up",
        error: typeof failed === "string" ? failed.slice(0, 300) : null,
        ...(Reflect.get(Object(said), "stays") === true ? { stays: true } : {}),
      };
    }
    const { error, cause, type } = await refusalOf(res);
    return {
      kind: FINAL.has(res.status) ? "refused" : "retry",
      error,
      // The engine's own word for it (its ContainerDomain's boot).
      ...("agentId" in runner && type === "retired"
        ? { forgotten: true as const }
        : {}),
      ...(cause === null ? {} : { cause }),
    };
  } catch (error) {
    console.error(failureLine("runner-queue boot " + runner.runnerId, error));
    return { kind: "retry", error: "the container service didn't answer" };
  }
}

/** A person's call into a machine, carried to its container under repo's seal (machine-door.ts). */
async function machine(
  env: Env,
  runner: { readonly runnerId: string; readonly user: number },
  op: string,
  request: Request,
): Promise<Response> {
  const seal = await mintRepoSeal(env.SERVICE_KEYS, {
    sub: { kind: "service", purpose: "container.machine", for: runner.user },
    aud: ["engine"],
    rid: crypto.randomUUID(),
  });
  const url = new URL(request.url);
  const headers = new Headers({ authorization: "Bearer " + seal });
  for (const name of [
    "upgrade",
    "content-type",
    "content-length",
    "content-digest",
    "if-none-match",
    "if-match",
    "x-githost-find",
    // Who auth let in, for the container's own check (a machine holding a person's secrets).
    "x-githost-by",
    // The time zone its person's terminals keep time by, in a codespace of theirs.
    "x-githost-zone",
  ]) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  return await env.ContainerDomain.getByName(runner.runnerId).fetch(
    "https://container/machine/" + encodeURIComponent(op) + url.search,
    {
      method: request.method,
      headers,
      ...(request.method === "PUT" ? { body: request.body } : {}),
    },
  );
}

function portsFromEnv(env: Env): Ctx.Ports {
  return {
    boot: (runner) => boot(env, runner),
    machine: (runner, op, request) => machine(env, runner, op, request),
    forget: (runner) => forget(env, runner),
    idle: async (runner) => (await taken(env, "idle", runner)) !== undefined,
    left: (runner, name) => ask(env, "left", runner, { name }),
    dropLeft: (runner, name) => ask(env, "left", runner, { name, drop: true }),
    async sendMoves(messages) {
      await env.SessionMovedQueue.sendBatch(messages.map((body) => ({ body })));
    },
    async sendDisk(message) {
      await env.SessionMovedQueue.send(message);
    },
    async sendMachine(message) {
      await env.SessionMovedQueue.send(message);
    },
    async sendLink(message) {
      await env.SessionMovedQueue.send(message);
    },
    async sendSaid(message) {
      await env.SessionMovedQueue.send(message);
    },
    async sendBacks(messages) {
      await env.SessionMovedQueue.sendBatch(messages.map((body) => ({ body })));
    },
    async sendHelds(messages) {
      await env.SessionMovedQueue.sendBatch(messages.map((body) => ({ body })));
    },
    async sendStands(messages) {
      await env.SessionMovedQueue.sendBatch(messages.map((body) => ({ body })));
    },
    async sendAnswer(message) {
      await env.SessionMovedQueue.send(message);
    },
    async keyThere({ scope, number }, agentId, notSet) {
      const id = Number(scope.slice(1));
      await KeysClient.there(
        {
          KeysDomain: env.KeysDomain,
          token: await mintRepoSeal(env.SERVICE_KEYS, {
            sub: { kind: "service", purpose: "keys", for: agentId },
            rid: crypto.randomUUID(),
          }),
        },
        scope.startsWith("r") ? { repoId: id } : { accountId: id },
        { number },
        agentId,
        notSet,
      );
    },
    async tellName(repoId, { runnerId, ownerId, name }) {
      await CiComputersClient.rename(
        {
          RepoDomain: env.RepoDomain,
          token: await mintRepoSeal(env.SERVICE_KEYS, {
            sub: { kind: "service", purpose: "computer-name", for: ownerId },
            rid: crypto.randomUUID(),
          }),
        },
        { repoId },
        runnerId,
        name,
      );
    },
    async orgOwners(orgId, ids) {
      return (
        await TenantClient.membersWhich(
          await tenantAccess(env, orgId, "members", null),
          { tenantId: orgId },
          { ids },
        )
      ).owners;
    },
    async admitMinutes(tenantId, runnerId) {
      try {
        await TenantClient.admitMinutes(
          await tenantAccess(env, tenantId, "admit", null),
          { tenantId },
          runnerId,
        );
        return null;
      } catch (error) {
        if (error instanceof HttpError && error.type === "over-limit")
          return error;
        // No answer: what's used is still charged, so the container isn't held up for it.
        console.error(
          failureLine(`runner-queue admit minutes ${String(tenantId)}`, error),
        );
        return null;
      }
    },
    async askPlace(tenantId, holder, ask) {
      try {
        return await TenantClient.askPlaces(
          await tenantAccess(env, tenantId, "places", null),
          { tenantId },
          {
            kind: "session",
            holder,
            holds: ask.holds ? [holder] : [],
            wants: ask.wants ? [holder] : [],
            machine: ask.machine,
          },
        );
      } catch (error) {
        console.error(
          failureLine(
            `runner-queue place ${String(tenantId)} ${holder}`,
            error,
          ),
        );
        return undefined;
      }
    },
    async chargeMinutes(tenantId, body) {
      await TenantClient.chargeCi(
        await tenantAccess(env, tenantId, "usage", null),
        { tenantId },
        body,
      );
    },
  };
}

export { portsFromEnv };
