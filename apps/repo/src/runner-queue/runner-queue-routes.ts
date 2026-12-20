// Every route the RunnerQueue Domain serves. Paths are
// within the object, `r<runnerId>`. "Principal" is the runner row's owner (a person, or a member
// acting for the org on the row), checked against the row. "Runner" is the runner seal auth's
// runner verify mints, meeting the notebook's five conditions. The fetch path makes no outside
// call: moves go to the outbox, and only the alarm's drain sends them.

//
// A principal is a person, never an agent (404), as at auth's runner routes: a runner runs its
// owner's agents' sessions, so no agent registers, sizes, revokes or enqueues on one. A route a
// principal calls counts one read: an org's owners at its Tenant, when the row is an org's.
import {
  principal,
  runner,
  service,
  type Route,
} from "@githost/lib/route-table";

const RUNNER_QUEUE_ROUTES: readonly Route[] = [
  {
    aspect: "runner-queue",
    method: "POST",
    path: "/",
    accepts: [service(["auth"], "runner-joined")],
    subrequests: 0,
    summary:
      "Construct, as the computer collects its credential: auth's, acting for the owner it names. 201, or 409 once constructed.",
  },
  {
    aspect: "runner-queue",
    method: "GET",
    path: "/",
    accepts: [principal, runner],
    subrequests: 1,
    summary: "The runner's view: the row, live sessions, folders, newest jobs.",
  },
  {
    aspect: "runner-queue",
    method: "POST",
    path: "/revoke",
    accepts: [principal, runner, service(["auth"], "runner-removed")],
    subrequests: 1,
    summary:
      "Revoke: the runner takes nothing more, its socket is closed, and every session it has ends. The owner's; the runner's own as it removes itself (githostd's `leave`, its seal naming this runner and its owner); or auth's `runner-removed` seal acting for the owner on the row, which auth's actor queue sends after the runner's row is revoked there, until it lands. Idempotent.",
  },
  {
    aspect: "runner-queue",
    method: "PUT",
    path: "/capacity",
    accepts: [principal],
    subrequests: 1,
    summary: "Set capacity (1 to MAX_CAPACITY).",
  },
  {
    aspect: "jobs",
    method: "POST",
    path: "/sessions/stop",
    accepts: [principal],
    subrequests: 1,
    summary:
      "The owner stops every session the runner runs, as removing its computer asks first (githost#245): a stop job for each live session not already stopping, its work pushed as an agent's own stop would, and each agent's Account told it's stopping, and who asked. Answers how many.",
    rows: { read: 60, written: 40 },
  },
  {
    aspect: "jobs",
    method: "POST",
    path: "/jobs",
    accepts: [
      principal,
      service(["repo"], "dispatch"),
      service(["auth"], "session"),
      service(["auth"], "wake"),
      service(["auth"], "machine"),
    ],
    subrequests: 1,
    summary:
      "Enqueue a job (dispatch, session start, wake, fresh, stop, retire): auth's session or wake seal (mayRun was checked there), repo's dispatch, or the row's person owner. Sends 'ready' on the channel. An `open` (a codespace's) first asks the Tenant whether a machine may start (1): 403 over-limit.",
    rows: { read: 30, written: 10 },
  },
  {
    aspect: "machine",
    method: "GET",
    path: "/machine/:op",
    accepts: [service(["auth"], "machine")],
    subrequests: 1,
    summary:
      "A person in a container runner's agent's machine (program#394), auth having decided they may: carried to its ContainerDomain (1). A shell is a WebSocket passed through as it comes.",
  },
  {
    aspect: "machine",
    method: "PUT",
    path: "/machine/file",
    accepts: [service(["auth"], "machine")],
    subrequests: 1,
    summary:
      "A file put into a container runner's agent's machine: its body streamed to its ContainerDomain (1).",
  },
  {
    aspect: "machine",
    method: "POST",
    path: "/machine/down",
    accepts: [service(["auth"], "machine")],
    subrequests: 1,
    summary:
      "A person's codespace stop for a container runner's asleep agent (program#394), auth having decided they may: its ContainerDomain asks githostd to save and exit (1).",
    // No SQL of its own: the runner is the object's entity, held in memory (a cold object reads its row).
    rows: { read: 2, written: 0 },
  },
  {
    aspect: "channel",
    method: "GET",
    path: "/channel",
    accepts: [runner],
    subrequests: 0,
    summary:
      "The runner's take channel: a Hibernatable WebSocket upgrade. Reconnecting sends what's ready.",
  },
  {
    aspect: "link",
    method: "GET",
    path: "/placement",
    accepts: [service(["auth"], "session")],
    subrequests: 0,
    rows: { read: 100, written: 12 },
    summary:
      "Whether a computer can take a start now: {online, room}, its socket open and heard, and how many more it runs at once. Writes nothing, unless it finds the socket silent: then it's closed, and its leaving written.",
  },
  {
    aspect: "link",
    method: "GET",
    path: "/socket",
    accepts: [runner],
    subrequests: 0,
    summary:
      "A self-hosted runner's own socket (docs/contributing/runners.md): a Hibernatable WebSocket its jobs are pushed down, held while it's connected; open is online, and its close or silence past the watch is how a silent death is seen. Connecting writes nothing but a lease per job handed. 409 for a container.",
  },
  {
    aspect: "jobs",
    method: "POST",
    path: "/jobs/take",
    accepts: [runner],
    subrequests: 0,
    summary:
      "Take the next job, leased, or null. No wait; lapsed leases are read here.",
    // Most, measured (2026-12-19): a wake handed to a container just up. Its lease (4), its session
    // running (2) and what its Account is told of that (the outbox, 2), the runner's ask, the boot
    // settled and its machine Starting (1 each). None grows: one job a take.
    rows: { read: 40, written: 12 },
  },
  {
    aspect: "jobs",
    method: "POST",
    path: "/jobs/:jobId/ack",
    accepts: [runner],
    subrequests: 0,
    summary:
      "Finish a job with its result. 404 unless the job is this runner's.",
    rows: { read: 10, written: 4 },
  },
  {
    aspect: "sessions",
    method: "PUT",
    path: "/sessions/:sessionId/state",
    accepts: [runner],
    subrequests: 0,
    summary: "A session went to sleep or is running again.",
    rows: { read: 20, written: 14 },
  },
  {
    aspect: "sessions",
    method: "GET",
    path: "/sessions/:sessionId/agent",
    accepts: [runner],
    subrequests: 0,
    summary: "The agent whose session it is (ended ones too, while kept).",
    rows: { read: 10, written: 4 },
  },
  {
    aspect: "sessions",
    method: "POST",
    path: "/report",
    accepts: [runner],
    subrequests: 2,
    summary:
      "The runner's reconcile: what it holds. 413 past the report caps. A container's renews its place among its owner's agents running at once when it nears its end (the Tenant's places, 1), and a container's free disk dropping past a mark tells its agent and whoever made it (githost-session-moved, 1).",
    rows: { read: 40, written: 21 },
  },
  {
    aspect: "limit",
    method: "POST",
    path: "/limit/lifted",
    accepts: [service(["repo"], "places")],
    subrequests: 0,
    summary:
      "The month's limit on its owner's cloud machines was raised, or the month turned: what waited on it is started. 204.",
    rows: { read: 10, written: 4 },
  },
  {
    aspect: "sessions",
    method: "POST",
    path: "/ran",
    accepts: [runner],
    subrequests: 1,
    summary:
      "A running container's minutes so far (`ran`: its start, and the stretch from to to), charged to its owner's (the Tenant's usage/ci/charge, 1), once by the stretch. The engine's alone.",
  },
  {
    aspect: "sessions",
    method: "POST",
    path: "/ended",
    accepts: [runner],
    subrequests: 2,
    summary:
      "The container is gone: its sessions are asleep, and with `cut` one that was running is woken. With `ran`, its minutes are charged to its owner's (the Tenant's usage/ci/charge, 1), once by its stretch, before anything else; then its place among its owner's agents running at once goes back (the Tenant's places, 1). The engine's alone: api passes on no container's or computer's own call to it.",
  },
];

export { RUNNER_QUEUE_ROUTES };
