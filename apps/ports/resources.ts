// The ports Worker's resources (config/resources.ts): one secret, its own SERVICE_KEYS, where apps are
// served, and VerifyLimiter, which a pass or a code auth is asked about is charged to first. It keeps
// nothing: passes are at their person's Account, and who may look is the agent's.
import {
  APPS_DOMAIN,
  appsDomain,
  LOCAL_ORIGIN,
  NONE,
  type ResourcesOf,
  verifyLimiter,
} from "../../config/resources.ts";
import { portsMaxSubrequests } from "./src/routes.ts";

export const resources: ResourcesOf = (mode) => ({
  ...NONE,
  secrets: ["SERVICE_KEYS"],
  required: ["SERVICE_KEYS"],
  ratelimits: [verifyLimiter(mode)],
  // Its route table's largest bound: a live connection's (src/routes.ts).
  subrequests: portsMaxSubrequests(),
  vars: { PUBLIC_ORIGIN: LOCAL_ORIGIN, [APPS_DOMAIN]: appsDomain(mode) },
});
