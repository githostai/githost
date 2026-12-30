// The engine Worker's route table (lib's route-table.ts): what one invocation of each of its
// entries makes at most. EngineService (index.ts, service.ts) serves repo's streams and storage;
// EngineDomain (engine-domain.ts) fronts each repository's Container; EngineEgress (egress.ts) is
// the Container's way out, at most three calls per request. config's `limits.subrequests` for the
// engine is the most of these (resources.ts). Plain data: config reads it, and the code takes its caps from
// here, so a bound can't drift from what the code does.
//
// Each call to the Container may start it first and ask /health until it answers: HEALTH_TRIES
// times at most, waiting longer after each (HEALTH_WAITS_MS), so a slow start costs time, never more
// subrequests than these.
import {
  maxSubrequests,
  packs,
  service,
  type Method,
  type ObjectRows,
  type Route,
} from "@githost/lib/route-table";
import type { Accept as ClaimsAccept } from "@githost/lib/claims";
import { INSTANCE_STATUS_PURPOSE } from "@githost/lib/instance-status";
import { BUSY_WAITS_MS } from "./restart.ts";
import { LISTED_AT_ONCE } from "./saved-disk.ts";
import { UPLOAD_SWEEP } from "./uploads.ts";

/** Most packs a clone streams beside a cover (its packs since): RepoDomain's stream plans. */
const MAX_CONCAT = 8;

/**
 * Most R2 gets one POST /packs/concat makes, its route's declared subrequests (below): a key's
 * one, a parted pack's one a part. A clone streams a base and a rest, each a cover that may be
 * parted (at most COVER_PARTS_MAX parts: RepoDomain sizes a cover's parts so), and
 * the packs since: 2 × 20 + MAX_CONCAT. A clone streamed from the stored packs alone, with no cover,
 * makes one get a pack: as many as this (repo's MAX_CLONE_PACKS). RepoDomain plans no stream past
 * it; that clone's pack is built by the engine, or a cover.
 */
const MAX_CONCAT_GETS = 2 * 20 + MAX_CONCAT;

/**
 * What a Container's start waits after each /health that didn't answer: a fifth of the time waited so far, and
 * at least 100 ms, about 32 s in all in 28 fetches. The next ask then comes soon after the Container is ready,
 * whenever that is. Doubling waits asked at 1.5, 3.1 and 6.3 s, so a Container ready in 1.6 s, as most are,
 * was left waiting until 3.1 with a reader behind it (githost#796).
 */
const HEALTH_WAITS_MS: readonly number[] = [
  100, 100, 100, 100, 100, 100, 100, 150, 150, 200, 250, 300, 350, 400, 500,
  600, 700, 850, 1050, 1250, 1500, 1800, 2150, 2600, 3100, 3700, 4450, 5350,
];

/** How many times a Container's start asks /health before giving up. */
const HEALTH_TRIES = HEALTH_WAITS_MS.length;

/**
 * One call to the Container (engine-domain.ts send): the call, after a start's three control calls
 * (interceptOutboundHttp, start, setInactivityTimeout; counted, though Cloudflare may not) and its
 * health checks. Or, where a Container that was already running answers none of those, its end in place of
 * the call and the start: whether it's busy, asked again until it's drained, and the end (container-start.ts
 * `end`). Locally the native stand-in takes 1.
 */
const SEND = HEALTH_TRIES + Math.max(1 + 3, BUSY_WAITS_MS.length + 1);

/** A forwarded call (engine-domain.ts forward): the packs to forget, when any, then the call. */
const FORWARD = 2 * SEND;

/**
 * Most reusable workflows in other repositories the runs of one event may call together: what one POST
 * /plan/called reads, two requests each.
 */
const MAX_CALLED = 20;

const SERVICE_ROUTES: readonly Route[] = [
  {
    aspect: "instance",
    method: "GET",
    path: "/instance",
    accepts: [service(["api"], INSTANCE_STATUS_PURPOSE)],
    subrequests: 0,
    summary:
      "The instance's line for a site administrator (api checked with auth; program#393): this engine's version and when it was uploaded. {version, deployed_at} (lib's instance-status.ts InstanceStatus), in epoch ms.",
  },
  {
    aspect: "plan",
    method: "POST",
    path: "/plan/start",
    accepts: [service(["repo"], "ci.plan")],
    subrequests: 0,
    summary:
      "Which of a commit's workflows an event starts, each with its jobs: {files, event, commit?, only?, changedRead?, changed?} (plan.ts). Pure: no secret's value comes in. {ok} or {error}, which is final.",
  },
  {
    aspect: "plan",
    method: "POST",
    path: "/plan/step",
    accepts: [service(["repo"], "ci.plan")],
    subrequests: 0,
    summary:
      "What a run does next, from its workflow file and its jobs as they stand: {path, source, github, inputs, vars, cancelled, jobs} (plan.ts). {ok} or {error}, which is final.",
  },
  {
    aspect: "plan",
    method: "POST",
    path: "/plan/called",
    accepts: [service(["repo"], "ci.plan")],
    subrequests: MAX_CALLED * 2,
    summary:
      "The reusable workflows a run calls in repositories on github.com: {uses}, at most MAX_CALLED (called-files.ts). {files}: each at the commit its ref names now, or why it can't be had. For each, github.com's refs and then the file, with no sign-in. 502 when github.com doesn't answer, to try again.",
  },
  {
    aspect: "packs",
    method: "POST",
    path: "/packs/concat",
    accepts: [packs],
    subrequests: MAX_CONCAT_GETS + 1,
    summary:
      "The grant's packs back to back: one ranged R2 get a key, one a part of a parted pack, at most MAX_CONCAT_GETS. With a tail, one EngineDomain call (POST /tail) before the first byte, its entries streamed before the packs'.",
  },
  {
    aspect: "packs",
    method: "POST",
    path: "/packs/delete",
    accepts: [packs],
    subrequests: 2,
    summary:
      "At most MAX_DELETE keys, each pack's index with it: one batched R2 delete, or two past R2's 1,000 keys a call.",
  },
  {
    aspect: "packs",
    method: "POST",
    path: "/packs/list",
    accepts: [packs],
    subrequests: 1,
    summary: "One R2 list page; the caller pages, one invocation each.",
  },
  {
    aspect: "packs",
    method: "POST",
    path: "/packs/put",
    accepts: [packs],
    subrequests: 2,
    summary:
      "One R2 put of a framed pack of at most MAX_PUT bytes, and one of its index when it comes with one.",
  },
  {
    aspect: "logs",
    method: "POST",
    path: "/logs/put",
    accepts: [packs],
    subrequests: 1,
    summary:
      "One R2 put of a framed CI job log of at most MAX_LOG bytes (a live part, `…/parts/<seq>`, at most MAX_LOG_PART), at the one key its log grant names.",
  },
  {
    aspect: "logs",
    method: "POST",
    path: "/logs/range",
    accepts: [packs],
    subrequests: 1,
    summary:
      "One ranged R2 get of at most MAX_LOG_RANGE bytes of the log its log grant names.",
  },
  {
    aspect: "logs",
    method: "POST",
    path: "/logs/get",
    accepts: [packs],
    subrequests: 1,
    summary:
      "One R2 get of the whole log its log grant names (at most MAX_LOG bytes), streamed with its length.",
  },
  {
    aspect: "logs",
    method: "POST",
    path: "/logs/parts",
    accepts: [packs],
    subrequests: 6,
    summary:
      'A running job\'s live log parts, one R2 get each: 1 to LIVE_PAGE (6) part keys (`ci/<repo>/logs/<job>/parts/<seq>`), exactly those its log grant names. {texts}, "" for a part not stored.',
  },
  {
    aspect: "logs",
    method: "POST",
    path: "/logs/delete",
    accepts: [packs],
    subrequests: 1,
    summary:
      "One batched R2 delete of at most MAX_LOG_DELETE (1000) CI logs, live log parts and logs ZIPs, exactly the keys its log grant names (repo's ci/prune).",
  },
];

const DOMAIN_ROUTES: readonly Route[] = [
  ...(["receive-pack", "upload-pack", "tail", "import", "adopt"] as const).map(
    (action): Route => ({
      aspect: "engine",
      method: "POST",
      path: "/" + action,
      accepts: [packs],
      subrequests: FORWARD,
      // send() writes the repository's size when the call grows it (a push), and the running
      // Container's kid when it started before EngineDomain kept one: two kv rows at most.
      rows: { read: 20, written: 2 },
      summary: "Forwarded to the repository's Container (FORWARD).",
    }),
  ),
  {
    aspect: "engine",
    method: "POST",
    path: "/flight/follow",
    accepts: [packs],
    subrequests: FORWARD,
    summary:
      "A flight's events from a part on, under a follow grant (or the fetch's own): forwarded to the repository's Container (FORWARD). Only part numbers pass, never a pack's bytes.",
    // Forwarded through send(), as the actions above: its size and kid writes.
    rows: { read: 20, written: 2 },
  },
  {
    aspect: "code",
    method: "POST",
    path: "/code/:action",
    accepts: [packs],
    subrequests: FORWARD,
    summary:
      "A code read, forwarded to the Container (FORWARD); archive's is below.",
    // Forwarded through send(), as the actions above: a read says what the repository holds too, and
    // its size is written only when that's more than is known here, so most reads write nothing.
    rows: { read: 20, written: 2 },
  },
  {
    aspect: "code",
    method: "POST",
    path: "/code/archive",
    accepts: [packs],
    subrequests: 2 * (FORWARD + 1) + 1,
    summary:
      "Built, then once more forced if its tmp object is gone: each pass a FORWARD and an R2 head; then the get it streams.",
    // A code read's: its second pass says the same size, so it writes nothing more.
    rows: { read: 20, written: 2 },
  },
  {
    aspect: "code",
    method: "POST",
    path: "/search/query",
    accepts: [packs],
    subrequests: FORWARD,
    summary:
      "A code search over this repository's own index, under a search grant: the one Container call (FORWARD). The segments its manifest names, at most twice SEARCH_MAX_SEGMENTS, the Container reads through its egress, which are its subrequests, not this Worker's.",
    // Nothing is written (the rows suite: read 1, written 0). The egress's mint is crypto alone.
    rows: { read: 20, written: 0 },
  },
  {
    aspect: "logs",
    method: "POST",
    path: "/logs/zip",
    accepts: [packs],
    subrequests: FORWARD,
    summary:
      "A run attempt's logs as one ZIP, built by the Container (FORWARD): it reads each job's log and uploads the ZIP's parts through EngineEgress, one invocation per request, so the job count never reaches this one.",
    // The grant checked and the Container asked: the jobs' logs are read in the Container, never
    // here. 1 R past the floor measured.
    rows: { read: 20, written: 2 },
  },
  {
    aspect: "jobs",
    method: "POST",
    path: "/jobs",
    accepts: [packs],
    subrequests: FORWARD + 1,
    summary:
      "202, then in waitUntil: the job forwarded (FORWARD) and its report sent to githost-pack-jobs (1).",
    rows: { read: 20, written: 6 },
  },
  {
    aspect: "jobs",
    method: "POST",
    path: "/jobs/look",
    accepts: [packs],
    subrequests: 1,
    summary:
      "How far a job under way is, and with `stop`, have it end: {job_id, stop?} → {running, progress} (JobLook). The Container asked (1), and never started for it.",
    rows: { read: 20, written: 2 },
  },
];

/**
 * JobDomain (one per CI job, named by its repository and its id; job-domain.ts): repo's job, whose
 * start goes on after the answer, its cancel, and its end.
 */
const JOB_ROUTES: readonly Route[] = [
  {
    aspect: "job",
    method: "POST",
    path: "/job",
    accepts: [service(["repo"], "runner.job")],
    subrequests: 2 * SEND + 1,
    summary:
      "A job from repo, 202: after the answer, its own Container started, once more on another machine where the first never answers, and the job handed to its runner (2 SEND). 409 once it's over, 422 when its runner refused it for good. Should the Container end while its runner has the job, the job's end is reported to githost, with why (1).",
    // Its own two keys (its name and its state) and its alarm, whatever the job: no SQL.
    rows: { read: 20, written: 5 },
  },
  {
    aspect: "job",
    method: "POST",
    path: "/cancel",
    accepts: [service(["repo"], "runner.job")],
    subrequests: 2,
    summary:
      "The job cancelled: its runner told, if it has it (1). Nothing is started for it. An object started again by this call watches its Container again, and should it end, reports the job's end (1).",
    // Its state read, and its name kept: its own keys only. 1 R past the floor measured.
    rows: { read: 20, written: 2 },
  },
  {
    aspect: "job",
    method: "POST",
    path: "/stop",
    accepts: [service(["repo"], "runner.job")],
    subrequests: 1,
    summary:
      "The job is over: its Container destroyed (1), and never started again.",
    // Its state set to over, and its alarm: its own keys only. 1 R / 2 W past the floor measured.
    rows: { read: 20, written: 5 },
  },
];

/** ContainerDomain (container-domain.ts): an agent's Container, or a person's own codespace. */
const CONTAINER_ROUTES: readonly Route[] = [
  {
    aspect: "container",
    method: "POST",
    path: "/boot",
    accepts: [service(["repo"], "container.boot")],
    subrequests: 6,
    summary:
      "Have an agent's Container up: the last one's end told to githost if it wasn't (1), whether the agent may call Claude (1), and the start's control calls (4). One that's up but was never heard from in ten minutes is ended in place of a start: whether it was (1), a codespace's disk saved and its door asked (2), its end (1), and that told (1). Its alarm makes 2 at most: whether there's still work, or an end told, and the Container's signal or end; and what's stuck sent to githost-stuck (1), when something is. A person's own codespace (`kind: codespace`, sealed for them) starts with no key or secret and asks nothing about Claude.",
  },
  {
    aspect: "container",
    method: "POST",
    path: "/idle",
    accepts: [service(["repo"], "container.idle")],
    subrequests: 0,
    summary:
      "A person's codespace stays up unused for `idleMinutes` from now on: its next check goes by it. It starts nothing.",
  },
  {
    aspect: "container",
    method: "POST",
    path: "/left",
    accepts: [service(["repo"], "container.left")],
    subrequests: 1,
    summary:
      "A download of what a retired agent's machine couldn't save, by name: its bytes from its saved folder (one R2 get), or with `drop` deleted (one R2 delete). auth decided who may have it. It starts nothing.",
  },
  {
    aspect: "container",
    method: "POST",
    path: "/forget",
    accepts: [service(["repo"], "container.forget")],
    subrequests: 0,
    summary:
      "A retired agent's Container, or a deleted codespace's, ended for good and its saved folder deleted, by the alarm: each makes 2 at most, one R2 list and one delete of up to 1,000 objects, or the Container's end.",
  },
  {
    aspect: "container",
    method: "GET",
    path: "/machine/:op",
    accepts: [service(["repo"], "container.machine")],
    subrequests: 1,
    summary:
      "A person in an agent's machine (machine-door.ts), repo having decided they may: one call to githostd's door in the Container. A shell is one WebSocket relayed for as long as it's open, whatever is typed. A person's own codespace answers only a call sealed for them that names them as who asked.",
  },
  {
    aspect: "container",
    method: "PUT",
    path: "/machine/:op",
    accepts: [service(["repo"], "container.machine")],
    subrequests: 1,
    summary:
      "A file put into an agent's machine, or unsaved words kept there: its body streamed to githostd's door in one call.",
  },
  {
    aspect: "container",
    method: "POST",
    path: "/machine/down",
    accepts: [service(["repo"], "container.machine")],
    subrequests: 1,
    summary:
      "A person's codespace stop (program#394), for an asleep agent's machine woken for a visit: githost's view of its runner (GET /api/runner, 1), then githostd asked to save and exit as an idle container is (a signal). 409 agent-working when a job is open or a session isn't asleep; a session started after is cut and woken. A person's own codespace is asked at once, whatever runs there. {stopping}: false when it isn't up.",
  },
  ...(["GET", "POST", "PUT", "PATCH", "DELETE"] as const).map(
    (method): Route => ({
      aspect: "container",
      method,
      path: "/port/*",
      // The agent's Account signed the grant for this machine, port and person; the object opens it itself.
      accepts: [{ kind: "raw" }],
      subrequests: 1,
      summary:
        "A browser's request to an app on a port of an agent's machine, from the ports Worker with the Account's grant: one call to githostd's door in the Container. A live connection is one WebSocket, relayed for as long as it's open.",
    }),
  ),
];

/** ContainerEgress (agent-egress.ts): an agent's Container's calls to gateway.internal; a codespace's are /api/runner's and /disk's. */
const CONTAINER_EGRESS_PATHS: readonly (readonly [
  Method,
  string,
  number,
  string,
])[] = [
  ["GET", "/api/runner", 1, "The runner's view, as this Container's runner."],
  ["POST", "/api/runner/*", 1, "githostd's jobs, reports and session tokens."],
  [
    "PUT",
    "/api/runner/*",
    1,
    "githostd's transcript appends, their pictures, and what its agents changed.",
  ],
  [
    "POST",
    "/claude/*",
    4,
    "May the agent spend (1), then Claude's API (1); then what the call used, handed to the container's object (1), once more if that fails (1).",
  ],
  ["GET", "/claude/*", 2, "May the agent spend (1), then Claude's models (1)."],
  ["GET", "/disk/:name", 1, "One R2 call, in this container's own folder."],
  ["PUT", "/disk/:name", 1, "One R2 call, in this container's own folder."],
  ["DELETE", "/disk/:name", 1, "One R2 call, in this container's own folder."],
  // login.internal, the owner's sign-in under Remote Control (agent-login.ts).
  [
    "GET",
    "/claude-login",
    3,
    "The owner's sign-in, once per container start, and its lease (1); after the answer, whose it is, from Claude's API (1), kept (1).",
  ],
  [
    "PUT",
    "/claude-login",
    4,
    "A refreshed sign-in from the lease's holder: the lease renewed (1), whose it and the kept one are, from Claude's API (2), kept (1).",
  ],
  ["POST", "/claude-login/lease", 1, "The holder, still there (1)."],
  ["DELETE", "/claude-login/lease", 1, "The holder lets the lease go (1)."],
];
const CONTAINER_EGRESS_ROUTES: readonly Route[] = CONTAINER_EGRESS_PATHS.map(
  ([method, path, subrequests, summary]): Route => ({
    aspect: "container-egress",
    method,
    path,
    // Only the Container it's bound to reaches it, and whose that is comes from its props.
    accepts: [],
    subrequests,
    summary,
  }),
);

/**
 * EngineEgress, the Container's calls out, each its own invocation. Its paths,
 * `/internal/<space>/<key>[/uploads…]`: a key has slashes of its own (`r1/<id>.pack`), and a request
 * makes a fixed few calls whatever its path, so one route per method holds them all. A multipart
 * upload's start and completion (POST) and its abort (DELETE) also tell the repository's
 * EngineDomain, which owns the upload until it ends (uploads.ts). A completion never makes both the
 * head and the delete: what the head finds is taken only with the ETag it should have.
 */
const EGRESS_METHODS: readonly (readonly [Method, number, string])[] = [
  ["GET", 1, "One R2 get, under the call's egress token."],
  [
    "POST",
    3,
    "Under the call's egress token, a body stored, checked against its hashes: the put, and its delete if R2 holds something else. Or a multipart upload's start (the start, its owner EngineDomain told, its abort if that fails), or its completion (the completion; a head if it was refused, or a delete if R2 made something else; its owner told).",
  ],
  [
    "DELETE",
    2,
    "One R2 delete, under the call's egress token; or a multipart upload's abort and its owner, EngineDomain, told.",
  ],
];
const EGRESS_ROUTES: readonly Route[] = EGRESS_METHODS.map(
  ([method, subrequests, summary]): Route => ({
    aspect: "egress",
    method,
    path: "/internal/*",
    // The Container's egress token, minted by EngineDomain for the call it serves (egress-auth.ts):
    // no platform caller reaches it.
    accepts: [],
    subrequests,
    summary,
  }),
);

/** JobEgress (runner-egress.ts): a job's Container's calls to githost: each is sent to the public origin (1), and JobDomain is told of those about the job itself that were accepted, or its report while githost was away (1). */
const RUNNER_EGRESS_PATHS: readonly (readonly [Method, string])[] = [
  ["POST", "/api/runner/ci/jobs/:repoId/:jobId"],
  ["GET", "/api/runner/ci/jobs/:repoId/:jobId/*"],
  ["POST", "/api/runner/ci/jobs/:repoId/:jobId/*"],
  ["PUT", "/api/runner/ci/jobs/:repoId/:jobId/*"],
  ["POST", "/:owner/:repo/git-upload-pack"],
];
const RUNNER_EGRESS_ROUTES: readonly Route[] = RUNNER_EGRESS_PATHS.map(
  ([method, path]): Route => ({
    aspect: "runner-egress",
    method,
    path,
    // Decided where it's sent: only the job's own address passes here, under a bearer JobEgress makes,
    // and a checkout, under the token the job was given.
    accepts: [],
    subrequests: 2,
    summary:
      "Passed on to the public origin: the job's own reports, and its checkout. JobDomain is told, so a working job isn't taken for idle.",
  }),
);

/** EngineReader (engine-reader.ts): a reader's two routes. */
const READER_ROUTES: readonly Route[] = [
  {
    aspect: "reader",
    method: "POST",
    path: "/upload-pack",
    accepts: [packs],
    subrequests: FORWARD,
    summary:
      "Admitted by its estimated memory, then forwarded to the reader's Container (FORWARD); a 503 reader-busy before the client's request is read when there's no room.",
    rows: { read: 20, written: 0 },
  },
  {
    aspect: "reader",
    method: "POST",
    path: "/flight/follow",
    accepts: [packs],
    subrequests: FORWARD,
    summary:
      "A flight's events from a part on, under a follow grant (or the fetch's own): forwarded to the reader's Container (FORWARD). Only part numbers pass, never a pack's bytes.",
  },
];

const ENGINE_ROUTES: readonly Route[] = [
  ...SERVICE_ROUTES,
  ...DOMAIN_ROUTES,
  ...JOB_ROUTES,
  ...CONTAINER_ROUTES,
  ...CONTAINER_EGRESS_ROUTES,
  ...EGRESS_ROUTES,
  ...RUNNER_EGRESS_ROUTES,
];

/**
 * The most reports of what an agent used that one drain sends (spend-outbox.ts): each is a call. What's left has the
 * next alarm, at once.
 */
const REPORTS_AT_ONCE = 20;

/** The most jobs one alarm of EngineDomain asks its Container about, the earliest due first. */
const POLLS_PER_TURN = 4;

/**
 * The most calls one alarm of each class makes: an invocation of its own, held to the same limit as a request.
 * Counted as if every control call to a Container were one, which Cloudflare may not do.
 */
const ALARM_BUDGETS = {
  /**
   * The abandoned uploads it aborts, then a poll of each job due: the call (SEND) and its end's three (a mirror's
   * door closed, a report too large for the queue stored, the report sent). Once in a turn, a Container
   * replaced on the way: whether it's busy, asked again until it's drained, and its end.
   */
  EngineDomain:
    UPLOAD_SWEEP + POLLS_PER_TURN * (SEND + 3) + 1 + BUSY_WAITS_MS.length + 1,
  /** The Container's end, or, for the native runner, the one call that ends its job, or a lost job's end said again. */
  JobDomain: 1,
  /**
   * A codespace's check at its longest (container-life.ts): what githost says of it and what its machine says it used,
   * its minutes, its limit told, its agents brought to rest, its disk saved, its use read again, its end, and
   * its end told, which asks githost once more first (10). Then a page of an agent's reports, and one of
   * forgotten disks. A forgotten folder's page takes fewer: its list, its delete, the reports and their end.
   */
  ContainerDomain: 10 + REPORTS_AT_ONCE + LISTED_AT_ONCE,
} as const satisfies Readonly<Record<string, number>>;

/** The engine's `limits.subrequests`: its worst route or alarm. */
function engineMaxSubrequests(): number {
  // A reader's route is another object's path of the same shape as EngineDomain's: counted here, kept
  // out of ENGINE_ROUTES, whose shapes are one object's.
  return Math.max(
    maxSubrequests([...ENGINE_ROUTES, ...READER_ROUTES], []),
    ...Object.values(ALARM_BUDGETS),
  );
}

/**
 * Each Domain class's own rows (route-table's ObjectRows): what every request pays before its route's
 * own `rows`, and an alarm's rows outside its messages. EngineDomain keeps almost nothing in rows (its
 * uploads), so its requests pay none. tests/system/rows.test.ts holds each use to them.
 */
const OBJECT_ROWS: Readonly<Record<string, ObjectRows>> = {
  EngineDomain: {
    request: { read: 0, written: 0 },
    alarm: { read: 20, written: 4 },
  },
};

/**
 * Whom the routes at `paths` take, for requireService: their handler's guard is the row itself, so a caller whose seal
 * fits the row is let in (repo's port-calls.test.ts holds its calls to these rows). Thrown as the module loads where
 * a path has no row, or the rows at them don't all take one same service claim.
 */
function takenAt(
  routes: readonly Route[],
  ...paths: readonly string[]
): ClaimsAccept {
  const rows = paths.map((path) => {
    const at = routes.filter((route) => route.path === path);
    if (at.length === 0) throw new Error("No route is at " + path);
    return at;
  });
  const [first, ...rest] = rows.flat().flatMap((route) => route.accepts);
  if (
    first?.kind !== "service" ||
    rest.some(
      (a) =>
        a.kind !== "service" ||
        a.purpose !== first.purpose ||
        a.iss.join() !== first.iss.join(),
    )
  )
    throw new Error("More than one caller is taken at " + paths.join(", "));
  return { iss: first.iss, purpose: first.purpose };
}

export {
  ALARM_BUDGETS,
  CONTAINER_ROUTES,
  MAX_CALLED,
  DOMAIN_ROUTES,
  EGRESS_ROUTES,
  ENGINE_ROUTES,
  HEALTH_TRIES,
  READER_ROUTES,
  REPORTS_AT_ONCE,
  HEALTH_WAITS_MS,
  JOB_ROUTES,
  MAX_CONCAT,
  MAX_CONCAT_GETS,
  OBJECT_ROWS,
  POLLS_PER_TURN,
  SERVICE_ROUTES,
  engineMaxSubrequests,
  takenAt,
};
