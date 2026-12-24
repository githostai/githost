// The ports Worker: an app running in a machine (an agent's, or a person's own codespace), at an address of
// its own, for a person who may open that machine (program#474; docs/contributing/ports.md). It serves the apps domain and nothing of
// githost's, holds no storage, and its one secret signs its calls to auth.
import { failureLine } from "@githost/lib/failure-line";
import type {
  ExportedHandler,
  WebSocket as WorkersWebSocket,
} from "@cloudflare/workers-types";
import * as PortClient from "@githost/auth/port-client";
import { appsApart } from "@githost/lib/app-address";
import { HttpError } from "@githost/lib/http-error";
import { chargeVerify } from "@githost/lib/shed";
import type { PortsEnv } from "./env.ts";
import { Grants, serve, type PortsDeps } from "./serve.ts";
import { portClaim } from "./sign.ts";
import { relay } from "./socket.ts";
import { watched } from "./watch.ts";
import { limitOn } from "@githost/lib/limits";

const grants = new Grants();

const isSocket = (v: unknown): v is WorkersWebSocket =>
  typeof v === "object" &&
  v !== null &&
  typeof Reflect.get(v, "accept") === "function";

const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

function depsOf(env: PortsEnv, req: Request, rid: string): PortsDeps {
  const auth = async () => ({
    AccountDomain: env.AccountDomain,
    token: await portClaim(env.SERVICE_KEYS, rid),
  });
  return {
    apps: appsApart(env.APPS_DOMAIN, env.PUBLIC_ORIGIN),
    githost: env.PUBLIC_ORIGIN,
    admit: async () =>
      await chargeVerify(
        limitOn(env.LimitDomain, "VerifyLimiter"),
        req.headers.get("cf-connecting-ip"),
      ),
    takePass: async (at, code, state) => {
      const accountId = PortClient.holderOf("code", code);
      if (accountId === undefined) throw notFound();
      return await PortClient.takePass(
        await auth(),
        { accountId },
        { ...at, code, state },
      );
    },
    // An agent's machine at the agent's Account; a person's own codespace at the pass's holder's, the one
    // Account it could be theirs at, so anyone else's pass finds no codespace there.
    grant: async (at, pass) => {
      const by = PortClient.holderOf("pass", pass);
      if (by === undefined) throw notFound();
      return "agentId" in at
        ? await PortClient.grant(
            await auth(),
            { accountId: at.agentId },
            { pass, port: at.port },
          )
        : await PortClient.grant(
            await auth(),
            { accountId: by },
            { pass, port: at.port, codespace: at.codespace },
          );
    },
    machine: async (runnerId, request) =>
      await env.ContainerDomain.getByName(runnerId).fetch(request),
    watch: (body, standing) =>
      watched(body, new IdentityTransformStream(), standing),
    relay: (res, headers, standing) => {
      const app: unknown = Reflect.get(res, "webSocket");
      return isSocket(app)
        ? relay(app, headers, standing)
        : new Response("no socket\n", { status: 502 });
    },
  };
}

export default {
  async fetch(req, env) {
    const rid = req.headers.get("cf-ray") ?? crypto.randomUUID();
    try {
      return await serve(req, depsOf(env, req, rid), grants, Date.now());
    } catch (e) {
      // The address alone: what an app's paths and queries say is its person's.
      console.error(
        failureLine(`ports: 500 for ${new URL(req.url).host} ${rid}`, e),
      );
      return new Response("Something went wrong\n", {
        status: 500,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
  },
} satisfies ExportedHandler<PortsEnv>;
