// The release aspect's typed service routes, under /service/version: which version this githost runs, any
// newer one, and whether it asks for them. A site administrator's alone, on web's or api's claim for them.
import { codeVersionOf } from "@githost/lib/code-version";
import * as AccountOps from "../account/account-ops.ts";
import {
  requireSiteAdmin,
  type SignInAccess,
} from "../signin/signin-service.ts";
import type * as Service from "../service/service.ts";
import * as StuckOps from "../stuck/stuck-ops.ts";
import * as ReleaseOps from "./release-ops.ts";

/** GET /service/version: administrators (1), then the settings (1) and whether anything is stuck (1). */
async function getVersion(access: SignInAccess): Promise<Response> {
  await requireSiteAdmin(access);
  const { VERSION, GITHOST_COMMIT, GITHOST_RELEASE } = access.env;
  const uploaded =
    VERSION === undefined ? Number.NaN : Date.parse(VERSION.timestamp);
  const [standing, stuck] = await Promise.all([
    ReleaseOps.readStanding(access.signin, {
      commit: codeVersionOf(VERSION, GITHOST_COMMIT).tag,
      release: GITHOST_RELEASE,
      deployedAt: Number.isFinite(uploaded) ? uploaded : null,
    }),
    StuckOps.worst(access.directory, Date.now()),
  ]);
  return AccountOps.json({
    ...standing,
    stuck,
  } satisfies Service.InstanceVersion);
}

/** PUT /service/version: administrators (1), then the settings read and written (2). */
async function putVersion(
  access: SignInAccess,
  request: Request,
): Promise<Response> {
  await requireSiteAdmin(access);
  const body = ReleaseOps.parseReading(await AccountOps.readJson(request));
  await ReleaseOps.setReading(access.signin, body.reading, Date.now());
  return AccountOps.json(body);
}

export { getVersion, putVersion };
