// The ports Worker's route table (lib's route-table.ts): every path at an app's address is the app's, but one.
// Plain data: config reads it (resources.ts).
import {
  anonymous,
  maxSubrequests,
  raw,
  type Route,
} from "@githost/lib/route-table";

/**
 * Most times one live connection asks for its grant again (socket.ts): every five minutes it's used, for the
 * 12 hours its pass can last. A constant, however much passes on it.
 */
const MAX_CHECKS = 144;

const app = (method: Route["method"]): Route => ({
  aspect: "app",
  method,
  path: "/*",
  accepts: [raw],
  subrequests: 2,
  summary:
    "A page's request, carried to what listens on that port in the machine: its grant at the agent's Account, at most once a minute (1), and the machine's object (1).",
});

const ROUTES: readonly Route[] = [
  {
    aspect: "open",
    method: "GET",
    path: "/.githost/open",
    accepts: [anonymous, raw],
    subrequests: 2,
    summary:
      "A browser back from githost: its one-use code for a pass at the person's Account (1), and the first grant (1).",
  },
  { ...app("GET"), subrequests: 2 + MAX_CHECKS },
  app("POST"),
  app("PUT"),
  app("PATCH"),
  app("DELETE"),
];

const portsMaxSubrequests = (): number => maxSubrequests(ROUTES, []);

export { MAX_CHECKS, portsMaxSubrequests, ROUTES };
