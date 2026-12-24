// The push hooks aspect's routes, within the repository's object `r<repoId>` (docs/using/mods.md):
// what the mods registered, the day's registrations, and the runs githost witnessed. can() once
// (one subrequest), then local SQL.
import {
  anonymous,
  FRONTS,
  job,
  mod,
  principal,
  type Consumer,
  type Route,
  service,
} from "@githost/lib/route-table";

/** The service claim repo's githost-mod-runs consumer begins and ends a run under. */
const MOD_RUNS = { iss: ["repo"], purpose: "mod-runs" } as const;

/** As Actions secrets: someone signed in, or a front for them. */
const SECRETS = [principal, service(FRONTS, "collab")];

const PUSH_HOOKS_ROUTES: readonly Route[] = [
  {
    aspect: "pushhooks",
    method: "GET",
    path: "/push-hooks/secrets",
    accepts: SECRETS,
    subrequests: 1,
    rows: { read: 30, written: 0 },
    summary:
      "The Actions secrets this repository's mods may send, each with the origins it may go to and when that was set, never a value (secrets:write): {secrets: [{name, mods, origins, updatedAt}], eachMod: true}, at most 20.",
  },
  {
    aspect: "pushhooks",
    method: "PUT",
    path: "/push-hooks/secrets/:name",
    accepts: SECRETS,
    subrequests: 1,
    // The Actions secret, the grants counted (≤ 20), and the row with its audit entry.
    rows: { read: 40, written: 6 },
    summary:
      "Let {mods: [...]} send Actions secret :name, only to {origins: [...]}: 1 to 5 public https origins (mods-secrets:admin). 201 new, 204 changed; 404 when there's no such Actions secret; 422 for a name that's no mod's file, an origin a hook couldn't call, or past 20.",
  },
  {
    aspect: "pushhooks",
    method: "DELETE",
    path: "/push-hooks/secrets/:name",
    accepts: SECRETS,
    subrequests: 1,
    rows: { read: 10, written: 6 },
    summary:
      "The mods may no longer send :name (secrets:write). 204; 404 when they couldn't. The Actions secret stays.",
  },
  {
    aspect: "pushhooks",
    method: "GET",
    path: "/push-hooks",
    // Anyone who can read the repository, signed out too on a public one, as its workflow runs are.
    accepts: [anonymous, principal, job, service(FRONTS, "collab")],
    // can() 1; where a hook starts a named agent, the directory 1 and each owner's home ≤ 3 (PushHooksStartable).
    subrequests: 5,
    // A page of 101 runs, 100 that stopped, 64 schedules, and the mods with who landed each.
    rows: { read: 300, written: 0 },
    summary:
      "?per_page=&before=&code=1 (contents:read): the mods (with `code`, each one's code), each with who put its file in place, the day's registrations, and the newest runs (≤ per_page, 1..100, default 30) older than run `before` (a safe integer, else 422), and one more when there are more; a run about a draft release only for those who can write.",
  },
  {
    aspect: "pushhooks",
    method: "GET",
    path: "/push-hooks/mods/:file/refused",
    accepts: [anonymous, principal, service(FRONTS, "collab")],
    subrequests: 1,
    // Its latest 20 for each hook that refuses, and at most 1,001 counted by their index.
    rows: { read: 1400, written: 0 },
    summary:
      "What the mod in :file has refused (contents:read): its latest 20 refusals, what each said and who pushed only for those who can write, and how many since the oldest run still kept, at most 1,000 counted. 404 when there's no such mod.",
  },
  {
    aspect: "pushhooks",
    method: "POST",
    path: "/push-hooks/try",
    accepts: [principal, service(FRONTS, "collab")],
    // Counted in pushhooks-try.ts's header.
    subrequests: 31,
    // Up to 1,000 events looked back over for one of its name; the event's body; who asks, the file's
    // digest, and a hook's row while it calls out. What the hooks ask for is written and undone.
    rows: { read: 3000, written: 700 },
    summary:
      "Try a mod with nothing done (contents:write, each permission the file asks for, and reading what the event is about): {file, code or ref, hook?, on: {event, number?, ref?, by?, payload?} | {id} | {schedule: true} | {past: {days, before?}}}. The past: a few events that some hook hears, newest first, and `next` to go on from. Each hook of the file: whether it would run, what it said, its comments, notices and start as they'd come out, and the calls it made, up to its first that isn't a read. 422 for a file that couldn't be registered or an event that can't be found or made up; 429 past 100 different files a day, or ten going that call out.",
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
    path: "/push-hooks/calls/begin",
    accepts: [service(MOD_RUNS.iss, MOD_RUNS.purpose)],
    // Whether whoever landed the file is suspended 1; the event's body 3, a push's changed paths 1, and
    // the other work's pushers' logins 1.
    subrequests: 6,
    // As pushhooks/event's reads, for one hook; the run's rows.
    rows: { read: 700, written: 12 },
    summary:
      "Begin one run of a hook that may call out: a githost-mod-runs message. {state: run} with what the hooks Worker is sent and its attempt; {state: done} when there's nothing to run, its run saying why; {state: later} while a try before may still be going, or ten of the repository's are.",
  },
  {
    aspect: "pushhooks",
    method: "POST",
    path: "/push-hooks/calls/end",
    accepts: [service(MOD_RUNS.iss, MOD_RUNS.purpose)],
    subrequests: 0,
    // Its run and its schedule's row (at most 64 read), and what it asked for queued.
    rows: { read: 160, written: 40 },
    summary:
      "End a run: how its attempt went, with what it asked for queued, once; or that githost gave up on it. An attempt another took the place of, or a run that ended, changes nothing. 204.",
  },
  {
    aspect: "pushhooks",
    method: "POST",
    path: "/push-hooks/start-answer",
    accepts: [service(["auth", "repo"], "pushhooks/start")],
    subrequests: 0,
    rows: { read: 15, written: 8 },
    summary:
      "auth's answer to a hook's `$.start` ({key, session, why}: a session started, why not, or both when it had that session already, and then it's told the hook's words), recorded on the hook's run once per key; a repeat or an unknown key changes nothing. From repo's githost-dead when auth never answered. 204; 400 for a body that isn't one.",
  },
];

/**
 * Per run: begin, the hooks Worker, end, and end once more when it fails; on the last try, when
 * both ends failed, the end that says githost gave up.
 */
const MOD_RUNS_SUBREQUESTS = 5;
const PUSH_HOOKS_CONSUMERS: readonly Consumer[] = [
  {
    queue: "githost-mod-runs",
    maxBatchSize: 1,
    subrequestsPerMessage: MOD_RUNS_SUBREQUESTS,
    summary:
      "One hook that may call out: RepoDomain's begin, the hooks Worker, and RepoDomain's end (asked twice when it fails, and once more to give up on the last try).",
  },
];

export {
  MOD_RUNS,
  MOD_RUNS_SUBREQUESTS,
  PUSH_HOOKS_CONSUMERS,
  PUSH_HOOKS_ROUTES,
};
