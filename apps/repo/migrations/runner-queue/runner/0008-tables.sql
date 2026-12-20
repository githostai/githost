-- The one runner this queue is, as its owner registered it, keyed by account ids.
CREATE TABLE runner (
  k INTEGER PRIMARY KEY CHECK (k = 1),
  runner_id TEXT NOT NULL,
  owner_id INTEGER NOT NULL,
  owner_type TEXT NOT NULL CHECK (owner_type IN ('User', 'Organization')),
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  capacity INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER,
  seen_at INTEGER,
  disk_free INTEGER,
  -- A `container` runner is one agent's, and runs no other's jobs. Null for a registered
  -- computer, which runs any of its owner's agents.
  agent_id INTEGER,
  -- Whether the runner can keep a budget (it has githost's plugin), as its last report said; null until
  -- it has reported.
  budgets INTEGER CHECK (budgets IN (0, 1)),
  -- A `container` runner's size, as the last start that chose one asked (lib's agent-size.ts), sent with
  -- each boot. Null: nobody chose, and the engine starts its default.
  size TEXT,
  -- A `container` runner's image, as the last start that chose one asked (lib's agent-image.ts), sent with
  -- each boot. Null: nobody chose, and the engine starts its default.
  image TEXT,
  -- When the runner last asked for work (POST /jobs/take), ms. Its main loop asks every 25 s or so and
  -- never waits on a save, a clone or a job, so a container whose githostd stops asking while work is
  -- open is gone (the engine's container-life.ts). Null: never asked.
  asked_at INTEGER,
  -- The start (ms) of the last container whose end was heard (POST /ended), so an end told again, as the
  -- engine does when it hears no answer, frees nothing twice.
  ended_start INTEGER,
  -- The lowest mark its container's free disk has been told past (disk-ops.ts): 0 none, 1 under 15%, 2
  -- under 5%. Each is told once on the way down, and forgotten only once there's clearly room again, so a
  -- disk hovering at a mark isn't told every minute.
  disk_told INTEGER NOT NULL DEFAULT 0,
  -- When a self-hosted runner's socket last closed with none left (ms), and how: 'shutdown' (githostd said so
  -- as it closed) or 'failed' (the socket dropped, or went silent past the watch). Written once per going
  -- offline, never while connected: whether it's online is whether its socket is open (the Durable Object's
  -- own WebSockets), so connecting writes nothing. Null: never left.
  left_at INTEGER,
  left_how TEXT,
  -- What stands on a self-hosted runner, as githostd last said it (a JSON array of sentences, such as a
  -- permission mode it replaced or a folder Claude Code doesn't trust). Written only when what it says
  -- changes; null until a report has said. An empty array: nothing stands.
  conditions TEXT,
  -- Its container's machine as its agent's Account was last told (machine-ops.ts): a codespace's
  -- state, and the idle timeout githostd said it runs with, in minutes (0: never; null: not said).
  -- Written on a transition only (the wiki's What-githost-may-cost, rule 3).
  machine_state TEXT
    CHECK (machine_state IN ('Starting', 'Available', 'ShuttingDown', 'Shutdown', 'Failed')),
  machine_idle_minutes INTEGER,
  -- RunnerQueue aspect "runner-told" v1, an aspect of its own as runner-left is: whether its owner's
  -- Account was last told this computer is online (1) or offline (0); null: never told. Kept so that a
  -- computer that drops and comes back within the grace, however often, tells it nothing.
  link_told INTEGER CHECK (link_told IN (0, 1))
);
