// The hooks Worker's resources (config/resources.ts): the instance's origin, and no secret and no
// storage, so a repository's hook code, loaded beside it, has nothing to reach but the door (src/door.ts). HookLoader is bound by
// config/worker-config.ts, by the instance's `hooks`.
import {
  LOCAL_ORIGIN,
  NONE,
  type ResourcesOf,
} from "../../config/resources.ts";
import { DOOR_CALLS } from "./src/contract.ts";

export const resources: ResourcesOf = () => ({
  ...NONE,
  // One call into the loaded isolate per request (src/index.ts), and at most DOOR_CALLS to api for it.
  subrequests: 1 + DOOR_CALLS,
  vars: { PUBLIC_ORIGIN: LOCAL_ORIGIN },
});
