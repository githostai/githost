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

/**
 * What counting a machine's taken places reads, after any request that wrote something (said/said-actor.ts): its
 * live sessions (MAX_LIVE_SESSIONS), and up to its capacity of their jobs.
 */
const PLACES_READ = 270;

const RUNNER_QUEUE_ROUTES: readonly Route[] = [
  {
    aspect: "runner-queue",
    method: "POST",
    path: "/",
    accepts: [service(["auth"], "runner-joined")],
    subrequests: 0,
    summary:
      "Construct, as the computer collects its credential: auth's, acting for the owner it names. 201, or 409 once constructed.",
    rows: { read: 10, written: 4 },
  },
  {
    aspect: "runner-queue",
    method: "GET",
    path: "/",
    accepts: [principal, runner],
    subrequests: 1,
    summary: "The runner's view: the row, live sessions, folders, newest jobs.",
    // Measured beside little and at the caps (runner-queue-domain.test.ts, "a computer's routes"): its live sessions
    // (MAX_LIVE_SESSIONS), folders (REPORT_MAX_FOLDERS), and a count of its open jobs (MAX_OPEN_JOBS).
    rows: { read: 1800, written: 4 },
  },
  {
    aspect: "runner-queue",
    method: "PUT",
    path: "/name",
    accepts: [service(["auth"], "runner-renamed")],
    subrequests: 0,
    summary:
      "{name}: what its owner calls it now, from auth's actor queue after the computer's row was renamed there, for the owner on this row. The repositories whose workflows it runs are told, each by a queued workflows/name. Idempotent.",
    // The repositories it's offered to (MAX_WORKFLOW_REPOS, 50), a message queued for each.
    rows: { read: 340, written: 110 },
  },
  {
    aspect: "runner-queue",
    method: "POST",
    path: "/update",
    accepts: [service(["auth"], "runner-update")],
    subrequests: 0,
    summary:
      "Ask a connected computer to update its githost-runner, for the owner on this row, once auth has seen that whoever added it asks. It's told only that: which version is its own to decide. 409 where it can't by itself, isn't connected, is at it already, or failed a few minutes ago.",
    rows: { read: 10, written: 4 },
  },
  {
    aspect: "runner-queue",
    method: "POST",
    path: "/revoke",
    accepts: [principal, runner, service(["auth"], "runner-removed")],
    subrequests: 1,
    summary:
      "Revoke: the runner takes nothing more, its socket is closed, and every session it has ends. The owner's; the runner's own as it removes itself (githostd's `leave`, its seal naming this runner and its owner); or auth's `runner-removed` seal acting for the owner on the row, which auth's actor queue sends after the runner's row is revoked there, until it lands, with why when what's gone is a codespace (`deleted`): its disk is listed for removal with that, and nobody else's word counts for it. Idempotent.",
    // Measured beside little and at the caps (runner-queue-domain.test.ts, "a computer's routes"): every open job
    // (MAX_OPEN_JOBS) and live session (MAX_LIVE_SESSIONS) ended, once for the computer, and each start
    // told it waits for room no longer held (githost#763).
    rows: { read: 15000, written: 3700 },
  },
  {
    aspect: "runner-queue",
    method: "POST",
    path: "/org-removed",
    accepts: [service(["auth"], "org-removed")],
    // The Tenant; and for an agent's container, the engine, its last minutes and its place.
    subrequests: 4,
    summary:
      "From the Account of the organization whose computer it is, once nobody can restore that organization ({org, at} → {answer: gone | going | not-its}): emptied. Its Tenant has to say that the deletion at `at` stands and is over (1), or it's 409 and nothing changes; 409 too for a computer that isn't removed. An agent's container ends first, and its disk with everything on it (3). `going` until the engine has taken that and every move is sent. not-its: another account's. 404 once it's gone.",
    rows: { read: 20 + PLACES_READ, written: 10 },
  },
  {
    aspect: "codespace",
    method: "PUT",
    path: "/codespace",
    accepts: [service(["auth"], "codespace")],
    subrequests: 2,
    summary:
      "A person's own codespace as their Account has it (githost/program#474), auth acting for them: made here the first time, its size taken at its next start. A new idle time is told to its machine at once if that's up (1; 503 if it isn't taken, and nothing is kept). With `start` they want it up: may their account start a machine now (the Tenant's usage/minutes/admit, 1; 403 over-limit), then its container is asked for though no job waits. What their Stop held there stays held, unless `letGo` says it goes on. 409 `revoked` once deleted. Their record's choice of whether it stands by is taken when it's the newer, and a `press` always, as the next (codespace/standing-by.ts); answers it as it then stands.",
    // Measured with a start (runner-queue-domain.test.ts, "costs what its route says"): 24 R, 6 W, for its row,
    // its settings, choice and count of crashes, the jobs held there, and the boot's mark and message, and a fifth more. A start that
    // lets held jobs go writes each and its index, one at most for an agent asleep there. The tables come with the object.
    // Unlocked and started at once, 28 R and 13 W, however many ends waited (one message sees to them all), what its
    // starts waited for being over too.
    // And its live sessions, once: how many of its places are taken is counted after any write (said/said-actor.ts).
    rows: { read: 34 + PLACES_READ, written: 15 },
  },
  {
    aspect: "codespace",
    method: "PUT",
    path: "/codespace/keep",
    accepts: [service(["auth"], "codespace")],
    subrequests: 0,
    summary:
      "What a person's own codespace is to keep once their access to its repository ended (program#474, 1307), auth acting for them: the job its githostd takes next, before any other, replacing one not taken yet; its container is asked for, as for an end, needing no minutes and no place. 404 for another person's, or one that isn't a codespace; 409 `revoked` once deleted.",
    // Read from the code: the row, its codespace row, and the boot's mark and message.
    rows: { read: 10 + PLACES_READ, written: 6 },
  },
  {
    aspect: "jobs",
    method: "POST",
    path: "/sessions/stop-agents",
    accepts: [principal],
    subrequests: 1,
    summary:
      "The owner stops the sessions of the agents named, and no other, as taking whoever started them off the computer's list offers (githost#1037): each as POST /sessions/stop stops it. Answers how many.",
    // At the caps, all of them named: what POST /sessions/stop does.
    rows: { read: 6500, written: 2700 },
  },
  {
    aspect: "jobs",
    method: "POST",
    path: "/sessions/stop",
    accepts: [principal],
    subrequests: 1,
    summary:
      "The owner stops every session the runner runs, as removing its computer asks first (githost#245): a stop job for each live session not already stopping, its work pushed as an agent's own stop would, and each agent's Account told it's stopping, and who asked. Answers how many.",
    // At the caps: a stop for each live session (MAX_LIVE_SESSIONS), each telling its agent's Account.
    // And after it, whether a start waits for room (held-ops.ts waitsForRoom): 130 R at the caps, a few beside little.
    rows: { read: 6500, written: 2700 },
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
      "Enqueue a job (session start, wake, fresh, stop, retire): auth's session or wake seal (mayRun was checked there), or the row's person owner. Sends 'ready' on the channel. An `open` (a codespace's) first asks the Tenant whether a machine may start (1): 403 over-limit. A `workflow` job (githost#463) is repo's `dispatch` seal's alone, and that seal asks for nothing else: taken and pushed at once (201), or 409 runner-offline, 403 workflows-not-offered or 403 workflows-refused, queuing nothing; the same job asked again while held is taken again, pushing nothing.",
    // At the caps (MAX_OPEN_JOBS open), with its socket open: the job, and what's ready handed to it
    // (PUSH_BURST jobs, each a few rows of the jobs' indexes and its live sessions counted once).
    // And after it, whether a start waits for room (held-ops.ts waitsForRoom): 130 R at the caps, a few beside little.
    rows: { read: 1050, written: 80 },
  },
  {
    aspect: "workflows",
    method: "GET",
    path: "/workflows",
    accepts: [principal],
    subrequests: 1,
    summary:
      "What the computer does with workflow jobs (githost#463): its system and processor, why githostd takes none (null: it takes them), and the repositories its person offered it to (at most 50).",
    rows: { read: 60, written: 0 },
  },
  {
    aspect: "workflows",
    method: "PUT",
    path: "/workflows/repos/:repoId",
    accepts: [principal],
    subrequests: 1,
    summary:
      "Offer the computer for a repository's workflow jobs, {fullName}: its owner as a person on a full credential (403 otherwise). Written after the repository's own list. 409 workflows-full past 50. For an organization's computer that's any of its owners: that only whoever added it may offer it is the page's check (web's workflowsPost), since the queue doesn't know who did, so another caller has to check it too.",
    rows: { read: 10 + PLACES_READ, written: 2 },
  },
  {
    aspect: "workflows",
    method: "DELETE",
    path: "/workflows/repos/:repoId",
    accepts: [principal],
    subrequests: 1,
    summary:
      "Take a repository off the computer's workflows: its owner as a person on a full credential. Written before the repository's own list. Its jobs running there stop: githostd is asked for a report, whose answer names them. 204, idempotent.",
    rows: { read: 10 + PLACES_READ, written: 2 },
  },
  {
    aspect: "machine",
    method: "GET",
    path: "/machine/:op",
    accepts: [service(["auth"], "machine")],
    subrequests: 1,
    summary:
      "A person in a container runner's agent's machine (program#394), auth having decided they may: carried to its ContainerDomain (1). A shell is a WebSocket passed through as it comes. On a person's own computer, for that person alone: asked down its runner's socket and answered on the WebSocket it dials back (GET /door/:id), no subrequest; 409 `offline` when it doesn't within 10 s.",
    // No SQL of its own: the runner is the object's entity, held in memory.
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "machine",
    method: "PUT",
    path: "/machine/:op",
    accepts: [service(["auth"], "machine")],
    subrequests: 1,
    summary:
      "A file put into a container runner's agent's machine, or unsaved words kept there: its body streamed to its ContainerDomain (1), or on a person's own computer down the WebSocket its runner dials back.",
    // No SQL of its own: the runner is the object's entity, held in memory.
    rows: { read: 10, written: 0 },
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
    aspect: "left",
    method: "GET",
    path: "/left/:name",
    accepts: [service(["auth"], "left")],
    subrequests: 1,
    summary:
      "A download of what a retired agent's own machine couldn't save (githost#780), or of what only a codespace had that nobody used for a month (githost#925), auth having decided who may have it: its bytes from its ContainerDomain (1), or 404.",
    // No SQL of its own: the runner is the object's entity, held in memory.
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "left",
    method: "DELETE",
    path: "/left/:name",
    accepts: [service(["auth"], "left")],
    subrequests: 1,
    summary:
      "Delete one such download (1, its ContainerDomain): 204, there or not.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "left",
    method: "DELETE",
    path: "/left",
    accepts: [service(["auth"], "left")],
    subrequests: 1,
    summary:
      "Nothing is left of a retired agent's work for anyone to have: its saved folder goes too, by boot/forget: 202. Of a codespace's, the downloads it made and nothing else (1, its ContainerDomain): 204. 404 for a computer's.",
    rows: { read: 10, written: 4 },
  },
  {
    aspect: "channel",
    method: "GET",
    path: "/channel",
    accepts: [runner],
    subrequests: 0,
    summary:
      "The runner's take channel: a Hibernatable WebSocket upgrade. Reconnecting sends what's ready.",
    // A count of the jobs queued (MAX_OPEN_JOBS). A person's computer connecting is back in touch, so
    // what holds its starts changes (held/): held_state written and the sweep queued, a few rows.
    rows: { read: 1010, written: 4 },
  },
  {
    aspect: "link",
    method: "GET",
    path: "/placement",
    accepts: [service(["auth"], "session")],
    subrequests: 0,
    // Its sessions running counted (MAX_LIVE_SESSIONS), and the starts waiting up to its capacity.
    rows: { read: 320, written: 12 },
    summary:
      "Whether a computer can take a start now: {online, room, gone}, its socket open and heard, how many more it runs at once, and while it isn't online, its name and when it left. Writes nothing, unless it finds the socket silent: then it's closed, and its leaving written.",
  },
  {
    aspect: "link",
    method: "GET",
    path: "/door/:id",
    accepts: [runner],
    subrequests: 0,
    summary:
      "A person's own computer dialing back for one call into its machine door (link/computer-door.ts): paired with the call waiting for it in this object's memory, by a 256-bit id taken once. 404 for any other id, and for a removed runner or a container's.",
    // Nothing stored: the runner is the object's entity, and the waiting call is in memory.
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "link",
    method: "GET",
    path: "/socket",
    accepts: [runner],
    subrequests: 0,
    summary:
      "A self-hosted runner's own socket (docs/contributing/runners.md): a Hibernatable WebSocket its jobs are pushed down, held while it's connected; open is online, and its close or silence past the watch is how a silent death is seen. Connecting writes nothing but a lease per job handed. 409 for a container.",
    // Measured beside little and at the caps (runner-queue-domain.test.ts, "a computer's routes"): what it held handed
    // again (MAX_CAPACITY) and a burst more (PUSH_BURST), each a few rows of its indexes.
    // And after it, whether a start waits for room (held-ops.ts waitsForRoom): 130 R at the caps, a few beside little.
    rows: { read: 1200, written: 240 },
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
    // At the caps the next job is a few rows of the jobs' indexes, and its sessions running are
    // counted (MAX_LIVE_SESSIONS).
    // And after it, whether a start waits for room (held-ops.ts waitsForRoom): 130 R at the caps, a few beside little.
    rows: { read: 500, written: 12 },
  },
  {
    aspect: "jobs",
    method: "POST",
    path: "/jobs/:jobId/stands",
    accepts: [service(["auth"], "session")],
    subrequests: 0,
    summary:
      "Whether a start that waited for its computer is still wanted now that it's back (githost#1156), from the agent's Account: {stands: true}, and it's handed over; or {stands: false, why}, and it ends without running (`called-off`). Nothing for one that isn't waiting so any more. 404 unless the job is that agent's. 204.",
    // One that ends settles two sessions, and prunes, as an answer does; then what's ready is handed over (PUSH_BURST).
    rows: { read: 1100, written: 80 },
  },
  {
    aspect: "jobs",
    method: "POST",
    path: "/jobs/:jobId/ack",
    accepts: [runner],
    subrequests: 0,
    summary:
      "Finish a job with its result. 404 unless the job is this runner's.",
    // With its socket open, what's ready next is handed to it (PUSH_BURST, as POST /jobs).
    // And after it, whether a start waits for room (held-ops.ts waitsForRoom): 130 R at the caps, a few beside little.
    rows: { read: 1100, written: 80 },
  },
  {
    aspect: "sessions",
    method: "PUT",
    path: "/sessions/:sessionId/state",
    accepts: [runner],
    subrequests: 0,
    summary: "A session went to sleep or is running again.",
    // A place freed is offered to its socket (PUSH_BURST, as an ack).
    rows: { read: 950, written: 80 },
  },
  {
    aspect: "sessions",
    method: "GET",
    path: "/sessions/:sessionId/state",
    accepts: [service(["repo"], "session-state")],
    subrequests: 0,
    summary:
      "A session's state here (running, asleep, stopping, ended), for its agent's Inbox: one it holds asleep is served again once it's running (githost#229). 404 for one this queue doesn't have.",
    // The session's row.
    rows: { read: 2, written: 0 },
  },
  {
    aspect: "sessions",
    method: "GET",
    path: "/sessions/:sessionId/agent",
    accepts: [runner],
    subrequests: 0,
    summary: "The agent whose session it is (ended ones too, while kept).",
    rows: { read: 10 + PLACES_READ, written: 4 },
  },
  {
    aspect: "sessions",
    method: "POST",
    path: "/report",
    accepts: [runner],
    subrequests: 2,
    summary:
      "The runner's reconcile: what it holds. 413 past the report caps. A container's renews its place among its owner's agents running at once when it nears its end (the Tenant's places, 1), and a container's disk running low, staying low or having room again is told to its agent's Account (githost-session-moved, 1).",
    // At the caps: its folders replaced whole (REPORT_MAX_FOLDERS), its live sessions reconciled
    // (MAX_LIVE_SESSIONS), and what's ready offered to its socket (PUSH_BURST).
    rows: { read: 2800, written: 560 },
  },
  {
    aspect: "limit",
    method: "POST",
    path: "/limit/lifted",
    accepts: [service(["repo"], "places")],
    subrequests: 0,
    summary:
      "The month's limit on its owner's cloud machines was raised, or the month turned: what waited on it is started. 204.",
    rows: { read: 10 + PLACES_READ, written: 4 },
  },
  {
    aspect: "sessions",
    method: "POST",
    path: "/ran",
    accepts: [runner],
    subrequests: 1,
    summary:
      "A running container's minutes so far (`ran`: its start, and the stretch from to to), charged to its owner's (the Tenant's usage/ci/charge, 1), once by the stretch. The engine's alone.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "codespace",
    method: "POST",
    path: "/unsaved",
    accepts: [runner],
    subrequests: 1,
    summary:
      "A codespace's disk can't be saved, or is again (`unsaved`, as of `at`): its person's Account hears it (one send). 204; 400 for any other machine. The engine's alone.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "sessions",
    method: "POST",
    path: "/ended",
    accepts: [runner],
    subrequests: 2,
    summary:
      "The container is gone: its sessions are asleep, and with `cut` one that was running is woken. With `ran`, its minutes are charged to its owner's (the Tenant's usage/ci/charge, 1), once by its stretch, before anything else; then its place among its owner's agents running at once goes back (the Tenant's places, 1). The engine's alone: api passes on no container's or computer's own call to it.",
    // A container's: its one agent's sessions put to sleep, and nothing offered (it has no socket).
    rows: { read: 60, written: 30 },
  },
];

export { RUNNER_QUEUE_ROUTES };
