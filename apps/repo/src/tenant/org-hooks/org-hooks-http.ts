// The org-hooks aspect's handlers: a repository's own hook routes (webhooks-http.ts routeKept), kept by the
// organization and held to its owners, and the two its delivery consumer calls.
import { requireService } from "@githost/lib/claims";
import * as Parse from "../../issues/issues-parse.ts";
import * as WebhooksHttp from "../../webhooks/webhooks-http.ts";
import { HOOK_DELIVERIES } from "../../webhooks/webhooks-routes.ts";
import type * as Tenant from "../tenant.ts";
import * as OrgHooksOps from "./org-hooks-ops.ts";

/** `key` as tenant-routes.ts writes it. Undefined: none of these. */
async function routeOrgHooks(
  access: Tenant.ContextAccess,
  key: string,
  params: Readonly<Record<string, string>>,
  request: Request,
  url: URL,
): Promise<Response | undefined> {
  const { storage, entity } = access.context;
  const message = (id: number) => (m: unknown) =>
    WebhooksHttp.parseOrgMessage(m, entity.tenantId, id);
  switch (key) {
    case "POST /webhooks/:webhook_id(\\d+)/prepare": {
      requireService(access.opened, HOOK_DELIVERIES);
      const id = WebhooksHttp.idParam(params, "webhook_id");
      const b = Parse.record(await request.json());
      const body = b["body"];
      if (body !== null && typeof body !== "string")
        return Parse.contract("body must be a string or null");
      const prepared = await OrgHooksOps.prepare(
        access,
        message(id)(b["message"]),
        body,
        Date.now(),
      );
      return prepared === null
        ? new Response(null, { status: 204 })
        : new Response(JSON.stringify(prepared), {
            headers: { "Content-Type": "application/json" },
          });
    }
    case "POST /webhooks/:webhook_id(\\d+)/deliveries": {
      requireService(access.opened, HOOK_DELIVERIES);
      const id = WebhooksHttp.idParam(params, "webhook_id");
      return WebhooksHttp.recorded(
        storage,
        WebhooksHttp.parseResult(await request.json(), message(id)),
      );
    }
    default:
      return WebhooksHttp.routeKept(
        (level) => OrgHooksOps.keep(access, level),
        key,
        params,
        request,
        url,
      );
  }
}

export { routeOrgHooks };
