// Whose claims a route takes (route-guard.ts): those an entry of its row names, and no others, a route
// open to signed-out callers included.
import { describe, expect, it } from "vitest";
import type { OpenedClaims } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import {
  anonymous,
  principal,
  service,
  type Route,
} from "@githost/lib/route-table";
import { requireAccepted } from "../src/route-guard.ts";

const open: Pick<Route, "accepts"> = {
  accepts: [anonymous, principal, service(["api"], "collab")],
};

const claimed = (iss: "api" | "auth", purpose: string): OpenedClaims => ({
  iss,
  claims: { kind: "service", purpose, acting: { kind: "for", id: 7 } },
});

/** The status the route answers these claims with; undefined when it takes them. */
function refusal(
  route: Pick<Route, "accepts">,
  opened: OpenedClaims | undefined,
): number | undefined {
  try {
    requireAccepted(route, opened);
    return undefined;
  } catch (error) {
    if (error instanceof HttpError) return error.status;
    throw error;
  }
}

describe("a route open to signed-out callers", () => {
  it("takes a request with no claims, and the claims its row names", () => {
    expect(refusal(open, undefined)).toBeUndefined();
    expect(refusal(open, claimed("api", "collab"))).toBeUndefined();
  });

  it("refuses claims its row doesn't name, by issuer or by purpose", () => {
    expect(refusal(open, claimed("auth", "collab"))).toBe(401);
    expect(refusal(open, claimed("api", "list"))).toBe(401);
  });
});
