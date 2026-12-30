// What stands in front of auth's and repo's stand-ins names the calls the real ones would refuse (mock/judged.ts).
import { deepStrictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import { ACCOUNT_ROUTES } from "@githost/auth/routes";
import { serviceClaim } from "../src/lib/services/claims.ts";
import { makeKeys } from "../../../config/keys.ts";
import { judge, refused } from "./mock/judged.ts";
import { OBJECT_ROUTES } from "../../repo/src/routes.ts";

const tables = {
  AccountDomain: ACCOUNT_ROUTES,
  TenantDomain: OBJECT_ROUTES.TenantDomain ?? [],
};
const VIEWER = "v2.seal.ada";

/** What's said of one call that hadn't been said before it. */
function said(
  to: keyof typeof tables,
  method: string,
  path: string,
  token: string | null,
): readonly string[] {
  const before = new Set(refused());
  judge(
    tables,
    to,
    new Request("https://stand-in" + path, {
      method,
      headers: token === null ? {} : { authorization: "Bearer " + token },
    }),
  );
  return refused().filter((line) => !before.has(line));
}
const claim = (purpose: string, seal: string | null): Promise<string> =>
  serviceClaim(makeKeys().service.web ?? "", {
    aud: "repo",
    purpose,
    seal,
    rid: "test",
  });

void describe("a call the real service would refuse", () => {
  void it("is named, for its purpose, its caller or its path, and one it takes isn't", async () => {
    const shown = "/statuses/shown";
    deepStrictEqual(
      said("TenantDomain", "GET", shown, await claim("shown", null)),
      [],
    );
    deepStrictEqual(
      said("TenantDomain", "GET", shown, await claim("show", null)),
      [`TenantDomain GET ${shown}: doesn't take web's "show"`],
    );
    deepStrictEqual(said("TenantDomain", "GET", shown, VIEWER), [
      `TenantDomain GET ${shown}: doesn't take a viewer's own seal`,
    ]);
    deepStrictEqual(said("TenantDomain", "GET", "/views/repos", VIEWER), []);
    deepStrictEqual(said("TenantDomain", "GET", "/views/repos", null), [
      "TenantDomain GET /views/repos: doesn't take a caller with no seal",
    ]);
    deepStrictEqual(said("TenantDomain", "GET", "/views/repo", VIEWER), [
      "TenantDomain GET /views/repo: no such route",
    ]);
  });
});
