// The instance, for a site administrator:
//
//   GET /api/admin/instance → 200 {version, deployed_at}
//
// Its line on Home (program#393): which commit is deployed, and when.
//
// The caller (a site administrator on their own full credential: 401, 403), auth's word that they are
// one, then the engine's EngineService /instance on S(api, instance-status) acting for them, a purpose
// api mints only here. The engine answers it, since every deploy replaces its version.
//
// Subrequests: the caller's (CALLER_CALLS), auth's site-admin (1), the engine (1).
import { fetchDomain, formatAuthorization } from "@githost/lib/domain-fetch";
import { fromHttpErrorResponse } from "@githost/lib/http-error";
import {
  INSTANCE_STATUS_PURPOSE,
  type InstanceStatus,
} from "@githost/lib/instance-status";
import { serviceClaim } from "../claims/service-claims.ts";
import { siteAdmin, type AdminCall } from "./admin-ops.ts";

/**
 * @route GET /api/admin/instance
 */
async function getInstance(call: AdminCall): Promise<Response> {
  const { caller, req } = await siteAdmin(call);
  const token = await serviceClaim(
    call.env.SERVICE_KEYS,
    {
      callee: "engine",
      purpose: INSTANCE_STATUS_PURPOSE,
      acting: { kind: "for", id: caller.principal.id },
      rid: req.rid,
    },
    req.now,
  );
  const res = await fetchDomain(
    call.env.EngineService,
    "https://engine.local/instance",
    { headers: formatAuthorization(token) },
  );
  if (!res.ok) throw await fromHttpErrorResponse(res);
  return Response.json(await res.json<InstanceStatus>(), {
    headers: { "cache-control": "no-store" },
  });
}

export { getInstance };
