// The ports Worker's resources (config/resources.ts): one secret, its own SERVICE_KEYS, and where apps
// are served. It keeps nothing: passes are at their person's Account, and who may look is the agent's.
import {
  APPS_DOMAIN,
  appsDomain,
  LOCAL_ORIGIN,
  NONE,
  type ResourcesOf,
} from "../../config/resources.ts";
import { portsMaxSubrequests } from "./src/routes.ts";

export const resources: ResourcesOf = (mode) => ({
  ...NONE,
  secrets: ["SERVICE_KEYS"],
  required: ["SERVICE_KEYS"],
  // Its route table's largest bound: a live connection's (src/routes.ts).
  subrequests: portsMaxSubrequests(),
  vars: { PUBLIC_ORIGIN: LOCAL_ORIGIN, [APPS_DOMAIN]: appsDomain(mode) },
});
