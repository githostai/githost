// The web Worker's resources (config/resources.ts).
import {
  APPS_DOMAIN,
  appsDomain,
  NONE,
  VERIFY_VARS,
  type ResourcesOf,
  LOCAL_ORIGIN,
} from "../../config/resources.ts";
import { webMaxSubrequests } from "./src/routes.ts";

export const resources: ResourcesOf = (mode) => ({
  ...NONE,
  kv: [
    {
      binding: "assets",
      name: "githost-assets",
      id: mode === "production" ? undefined : "local-assets",
    },
  ],
  uses: [
    { owner: "repo", kind: "d1", binding: "directory" },
    { owner: "repo", kind: "d1", binding: "facts" },
  ],
  // A stranger's address is counted on its own object, auth's AddressDomain, not on a rate-limiting
  // binding (@githost/auth/address).
  secrets: ["SERVICE_KEYS", "IMAGE_PROXY_KEYS"],
  required: ["SERVICE_KEYS", "IMAGE_PROXY_KEYS"],
  // Its route table's largest bound (src/routes.ts): a page's Budget.
  subrequests: webMaxSubrequests(),
  vars: {
    ...VERIFY_VARS,
    PUBLIC_ORIGIN: LOCAL_ORIGIN,
    [APPS_DOMAIN]: appsDomain(mode),
    VAPID_PUBLIC_KEY: "",
  },
});
