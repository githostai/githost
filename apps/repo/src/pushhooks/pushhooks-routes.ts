// The push hooks aspect's routes, within the repository's object `r<repoId>` (docs/using/mods.md):
// what register.ts registered, the day's registrations, and the runs githost witnessed. can() once
// (one subrequest), then local SQL.
import {
  anonymous,
  FRONTS,
  job,
  mod,
  principal,
  type Route,
  service,
} from "@githost/lib/route-table";

const PUSH_HOOKS_ROUTES: readonly Route[] = [
  {
    aspect: "pushhooks",
    method: "GET",
    path: "/push-hooks",
    // Anyone who can read the repository, signed out too on a public one, as its workflow runs are.
    accepts: [anonymous, principal, job, service(FRONTS, "collab")],
    // can() 1; where a hook starts a named agent, the directory 1 and each owner's home ≤ 3 (PushHooksStartable).
    subrequests: 5,
    // A page of 101 runs, 64 schedules, and the registration with who landed it.
    rows: { read: 200, written: 0 },
    summary:
      "?per_page=&before= (contents:read): the registration with who put its register.ts in place, the day's registrations, and the newest runs (≤ per_page, 1..100, default 30) older than run `before` (a safe integer, else 422), and one more when there are more; a run about a draft release only for those who can write.",
  },
  {
    aspect: "pushhooks",
    method: "POST",
    path: "/push-hooks/calls/rate",
    accepts: [mod],
    subrequests: 0,
    // Its run, its hook's hour, and at most 4 other hooks' ended hours dropped.
    rows: { read: 20, written: 6 },
    summary:
      "Count one API request of the mod's run whose claims these are, before it goes on: {meter, late?}. Its hook's RateState, a CI job's limits; a refused request isn't counted. One that isn't a read marks the run, which is then never tried again. 401 once the run ended or another try took its place.",
  },
  {
    aspect: "pushhooks",
    method: "POST",
    path: "/push-hooks/start-answer",
    accepts: [service(["auth"], "pushhooks/start")],
    subrequests: 0,
    rows: { read: 10, written: 4 },
    summary:
      "auth's answer to a hook's `$.start` ({key, session, why}: a session started, or why not), recorded on the hook's run once per key; a repeat or an unknown key changes nothing. 204; 400 for a body that isn't one.",
  },
];

export { PUSH_HOOKS_ROUTES };
