// The time zone the reader's browser is in, which their account keeps for what works for them where no browser is
// (githost#864): `POST /-/zone` with `{"zone": "Asia/Kathmandu"}`, 204. A page they open sends it by itself when the
// one it came with is another (lib/local-times.ts keepZone). Signed out, 401 (the middleware); 422 for no zone.
//
// Bounds, in subrequests: 1 (their Account).
import type { APIRoute } from "astro";
import { saveZone } from "../../lib/account/read";

export const POST: APIRoute = async ({ request, locals }) => {
  const body: unknown = await request.json().catch(() => undefined);
  const zone =
    typeof body === "object" && body !== null && "zone" in body
      ? body.zone
      : undefined;
  if (typeof zone !== "string")
    return Response.json(
      { message: "zone is a time zone's IANA name" },
      { status: 400 },
    );
  await saveZone(locals.services, zone);
  return new Response(null, {
    status: 204,
    headers: { "cache-control": "no-store" },
  });
};
