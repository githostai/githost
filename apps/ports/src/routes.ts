// The ports Worker's route table (lib's route-table.ts): every path at an app's address is the app's, but one.
// Plain data: config reads it (resources.ts).
import {
  anonymous,
  maxSubrequests,
  raw,
  type Route,
} from "@githost/lib/route-table";

/**
 * Most times one live connection, or one answer that goes on, asks for its grant again (socket.ts, watch.ts):
 * every minute, for the 12 hours its pass can last. A constant, however much passes on it.
 */
const MAX_CHECKS = 720;
/**
 * How often one asks again: a grant's life (lib's port-grant.ts), so someone who may no longer open the machine
 * stops seeing it within the minute, whether by page, stream or socket (program#474, 1350).
 */
const CHECK_MS = 60_000;

const app = (method: Route["method"]): Route => ({
  aspect: "app",
  method,
  path: "/*",
  accepts: [raw],
  subrequests: 3 + MAX_CHECKS,
  summary:
    "A page's request, carried to what listens on that port in the machine: its grant at the machine's Account, at most once a minute (1) and charged to the address first (1, VerifyLimiter), the machine's object (1), and the grant again every minute while the answer or live connection goes on (at most MAX_CHECKS).",
});

const ROUTES: readonly Route[] = [
  {
    aspect: "open",
    method: "GET",
    path: "/.githost/open",
    accepts: [anonymous, raw],
    subrequests: 3,
    summary:
      "A browser back from githost, charged to its address (1, VerifyLimiter): its one-use code for a pass at the person's Account (1), and the first grant (1).",
  },
  app("GET"),
  app("POST"),
  app("PUT"),
  app("PATCH"),
  app("DELETE"),
];

const portsMaxSubrequests = (): number => maxSubrequests(ROUTES, []);

export { CHECK_MS, MAX_CHECKS, portsMaxSubrequests, ROUTES };
