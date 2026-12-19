// main's POST /api/principals, as scripts/backup.ts still asks for its people and agents: the same as
// PUT /api/admin/accounts/:name (admin/admin-restored-accounts.ts), with the name, kind and owner in the
// body. It goes once scripts/backup.ts and tests/backup ask the new route.
//
//   POST /api/principals {name | login, kind?, admin?, owner?, fullName?, bio?, token?, restore?, placeholder?}
import {
  MAX_LOGIN,
  fail,
  optText,
  restoreAccount,
  text,
} from "../admin/admin-restored-accounts.ts";
import type { RestCall } from "./rest-ops.ts";

/** The organization main made instance agents under when no owner was named. */
const ACCEPTANCE_ORG = "acceptance";

/**
 * @route POST /api/principals
 */
async function postPrincipal(call: RestCall): Promise<Response> {
  return restoreAccount(call, (v) => {
    const name = text(v["name"] ?? v["login"], "name", MAX_LOGIN);
    const kind =
      v["kind"] === "user"
        ? "user"
        : v["kind"] === "agent" || v["kind"] === undefined
          ? "agent"
          : fail(400, "kind must be agent or user");
    const owner =
      kind === "user"
        ? ""
        : (optText(v["owner"], "owner", MAX_LOGIN) ?? ACCEPTANCE_ORG);
    return { name, kind, owner };
  });
}

export { postPrincipal };
