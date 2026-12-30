// Every call the engine makes through api on a container's claim: the route, and whose container.
//
// Those routes take a runner's credential, so their rows say `raw`, which any credential fits: a row can't say that a
// claim for a person's codespace is taken where one for an agent's container is. So two suites hold to this list, one
// from each side, and a call one Worker makes and the other refuses fails a test before it fails for people
// (githost/githost#1205). api's (test/engine-calls.test.ts) makes each on the engine's claim, which has to reach auth at
// a route that takes it. The engine's stand-ins for githost (apps/engine/test/judged.ts) take only calls that are here,
// so a new one fails the engine's own test until it's added.

/** An agent's container's, for the agent; or a person's codespace's, for the person. */
type Purpose = "container" | "codespace-machine";

interface EngineCall {
  /** The route, as api's table writes it. */
  readonly route: string;
  readonly from: readonly Purpose[];
  /** What it sends, where it sends anything: enough for api to ask auth. */
  readonly body?: unknown;
  /** What a codespace sends instead: which of its agents' sessions it's about. */
  readonly inCodespace?: unknown;
}

const AGENTS = ["container"] as const;
const CODESPACES = ["codespace-machine"] as const;
const EITHER = [...AGENTS, ...CODESPACES] as const;

const KEY = { key: "r501.1", repoId: 501, instead: null };
const BOOT = { boot: "11111111-1111-4111-8111-111111111111" };

const ENGINE_CALLS: readonly EngineCall[] = [
  // What githostd asks, passed on (the engine's agent-egress.ts).
  { route: "GET /api/runner", from: EITHER },
  { route: "POST /api/runner/jobs/take", from: EITHER, body: { wait: 0 } },
  { route: "POST /api/runner/jobs/:id/ack", from: EITHER, body: {} },
  { route: "POST /api/runner/report", from: EITHER, body: {} },
  {
    route: "POST /api/runner/sessions/:id/state",
    from: EITHER,
    body: { state: "running" },
  },
  { route: "POST /api/runner/sessions/:id/token", from: EITHER, body: {} },
  { route: "PUT /api/runner/sessions/:id/transcript", from: EITHER, body: {} },
  { route: "PUT /api/runner/sessions/:id/changes", from: EITHER, body: {} },
  { route: "PUT /api/runner/sessions/:id/apps", from: EITHER, body: {} },
  {
    route: "PUT /api/runner/sessions/:id/transcript/pictures/:sha256",
    from: EITHER,
    body: {},
  },
  {
    route: "PUT /api/runner/sessions/:id/transcript/subagents/:call",
    from: EITHER,
    body: {},
  },
  { route: "GET /api/runner/codespace", from: CODESPACES },
  { route: "POST /api/runner/devcontainer", from: CODESPACES, body: {} },
  { route: "POST /api/runner/credential", from: CODESPACES, body: {} },
  { route: "POST /api/runner/keep/:id", from: CODESPACES, body: {} },
  // The engine's own, as the container starts, runs and ends.
  { route: "POST /api/runner/ended", from: EITHER, body: {} },
  { route: "POST /api/runner/ran", from: EITHER, body: {} },
  { route: "POST /api/runner/limited", from: EITHER, body: {} },
  { route: "POST /api/runner/unsaved", from: EITHER, body: { unsaved: null } },
  { route: "POST /api/runner/claude", from: AGENTS },
  { route: "POST /api/runner/claude/used", from: AGENTS, body: { agent: 77 } },
  { route: "POST /api/runner/claude-login", from: AGENTS, body: BOOT },
  { route: "PUT /api/runner/claude-login", from: AGENTS, body: BOOT },
  { route: "POST /api/runner/claude-login/lease", from: AGENTS, body: BOOT },
  { route: "DELETE /api/runner/claude-login/lease", from: AGENTS, body: BOOT },
  { route: "POST /api/runner/secrets", from: EITHER, body: {} },
  {
    route: "POST /api/runner/secrets/key",
    from: EITHER,
    body: KEY,
    inCodespace: { ...KEY, session: "s1" },
  },
  {
    route: "POST /api/runner/secrets/use",
    from: EITHER,
    body: { secret: "a9:NPM_TOKEN" },
  },
  {
    route: "POST /api/runner/session-keys/use",
    from: CODESPACES,
    body: { session: "s1", repoId: 501, use: { key: "r501.1" } },
  },
];

/** A path of `route`'s, and its method. */
function askedAt(route: string): {
  readonly method: string;
  readonly path: string;
} {
  const [method = "", pattern = ""] = route.split(" ");
  const path = pattern
    .replace(":sha256", "0".repeat(64))
    .replace(":call", "c1")
    .replace(":id", "s1");
  return { method, path };
}

export type { EngineCall, Purpose };
export { ENGINE_CALLS, askedAt };
