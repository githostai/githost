// githost's Workers, as data: the one hand-written list (ARCHITECTURE.md, "The nine
// Workers"). Each Worker's cloudflare.config.ts
// builds its bindings from its entry here and its own resources.ts; `pnpm check:workers` builds
// every config and checks what they produced against this list; `pnpm selfhost` provisions and
// deploys from it, leaves first. Another Worker is one entry.
//
// Node loads this module directly (configs, selfhost, the check, serve), so it holds data and types
// only, and imports only data (auth's route patterns).
import { PUBLIC_PATTERNS } from "../apps/auth/src/routes.ts";

/** A Worker, by the part it plays. Its deployed name is `githost-<role>`, or an instance's. */
export type Role =
  | "web"
  | "api"
  | "mcp"
  | "git"
  | "auth"
  | "repo"
  | "hooks"
  | "engine"
  | "ports";

/** The modes a build takes: `cf build --mode local` (serve, tests) or `--mode production`. */
export type Mode = "local" | "production";

/** One call edge: this Worker binds `to`'s service, and the Durable Object classes it calls directly. */
export interface Edge {
  readonly to: Role;
  /**
   * The classes `to` defines that this Worker calls directly, each bound under its class name
   * (backend: `RepoDomain`). Empty for a service-only edge.
   */
  readonly classes: readonly string[];
  /** Bound in this mode only; absent, in both. */
  readonly mode?: Mode | undefined;
  /**
   * An edge against the graph's order: `to` deploys after this Worker, so on a fresh instance it doesn't
   * exist yet when this one deploys, and Cloudflare refuses a binding to a Worker that doesn't exist
   * ([10143]). So on a fresh instance this Worker goes up once without the edge, `to` after it, and
   * this one again with the edge after `to` (scripts/selfhost/order.ts). Removing the instance puts this
   * Worker up without the edge first, since Cloudflare refuses to delete either of two Workers bound to
   * each other ([10142]). Only engine → api and hooks → api are (config/check.ts holds it to those).
   */
  readonly against?: true | undefined;
}

export interface WorkerSpec {
  readonly role: Role;
  /** The package, from the repository root. */
  readonly dir: string;
  /** The Durable Object classes this Worker defines: each has exactly one definer. */
  readonly defines: readonly string[];
  /**
   * Classes it defined once and the next deploy deletes, with every object of theirs and what those
   * store. Nothing may bind one any more (docs/selfhost/upgrading.md). Once that deploy is out, its name goes.
   */
  readonly deletes?: readonly string[] | undefined;
  readonly binds: readonly Edge[];
  /**
   * Path patterns this Worker takes on the instance's own host by Cloudflare route, ahead of web's
   * custom domain (auth's credential paths, as VizMode routes them). Each
   * becomes the route `<host><pattern>`; a trailing `*` takes the rest, query string included.
   * A pattern's first segment is a reserved login, or a route could swallow a user's pages
   * (auth's routes test holds it to RESERVED).
   */
  readonly apex?: readonly string[] | undefined;
  /**
   * Path patterns this Worker takes on the one local host only (serve:system, where every Worker
   * shares 127.0.0.1:$PORT), as `apex` patterns are written: in production it has its own
   * hostname. With `apex`, they make serve's routes (localRoutes); the rest is web's.
   */
  readonly local?: readonly string[] | undefined;
  /**
   * It serves the instance's apps domain (config/resources.ts APPS_DOMAIN), every name under it, and
   * nothing on the instance's own host.
   */
  readonly apps?: boolean | undefined;
  /** It holds the instance's host and also answers `www.<host>`, redirecting in its own code. */
  readonly www?: boolean | undefined;
  /**
   * Its named WorkerEntrypoints with Workers Caching enabled:
   * the default entrypoint stays uncached. Each is exported by name from the Worker's entry.
   */
  readonly cached?: readonly string[] | undefined;
  /**
   * It binds its version's metadata as VERSION (id and tag, the commit a deploy uploaded from), and
   * answers it: the deploy's last check asks which code its busiest objects run (serving.ts).
   */
  readonly version?: boolean | undefined;
}

/** The binding a Worker with `version` reads its version's metadata from. */
export const VERSION_BINDING = "VERSION";

/**
 * The commit a deploy uploaded from, as a plain var on every Worker it deploys. It says the same as
 * VERSION's tag, and outlives it: a version made by setting a secret (`wrangler secret put`, the
 * dashboard) carries the previous version's bindings, plain vars included, but no tag. So a reader of
 * the deployed commit (the backup, /api/instance) takes the tag, then this. The deploy sets it from the
 * environment of `cf build` and `cf deploy` (scripts/selfhost/cf.ts deployArgs), never from what's live.
 */
export const COMMIT_VAR = "GITHOST_COMMIT";

/**
 * The release a deploy is of, as a plain var on auth, set the same way: only where what's deployed is that
 * release's own commit. Absent, the instance runs something else, and its page says which commit.
 */
export const RELEASE_VAR = "GITHOST_RELEASE";

/** repo's Domains, as the Workers that call them directly bind them. */
const REPO_DOMAINS = [
  "RepoDomain",
  "TenantDomain",
  "InboxDomain",
  "RunnerQueueDomain",
  "ProjectDomain",
] as const;

const edge = (
  to: Role,
  classes: readonly string[] = [],
  mode?: Mode,
): Edge => ({ to, classes, mode });

/** The edges a deploy orders by: every one but an edge against the graph's order. */
export function orderedEdges(spec: WorkerSpec, mode: Mode): readonly Edge[] {
  return edgesIn(spec, mode).filter((e) => e.against !== true);
}

/**
 * The DAG: web → git; {web, api, mcp, git} → {auth, repo};
 * ports → {auth, engine} (apps in agents' machines);
 * api → engine (the scheduled backup, for a site administrator);
 * auth → repo; repo → {hooks, engine}; and engine → api and hooks → api, the two edges against the
 * order (Edge.against). web receives the
 * instance's host and hands git's infix paths to git unchanged; no Worker binds anything only
 * locally.
 */
export const WORKERS: readonly WorkerSpec[] = [
  {
    role: "web",
    dir: "apps/web",
    defines: [],
    // The apex's custom domain is web's (page views are most of its traffic), so www's is too.
    www: true,
    // Strangers' pages of public repositories (apps/web/src/lib/stranger-pages.ts).
    cached: ["Pages"],
    binds: [
      // LimitDomain: each address's, credential's or account's limits (@githost/lib/limits).
      edge("auth", ["AccountDomain", "LimitDomain"]),
      // KeysDomain: a person's and an organization's secrets, on their Settings pages.
      edge("repo", [...REPO_DOMAINS, "KeysDomain"]),
      edge("git"),
    ],
  },
  {
    role: "api",
    dir: "apps/api",
    defines: [],
    // api.<host> in production, and /api on the instance's own host: gh calls <host>/api/v3 and
    // <host>/api/graphql for any host but github.com, the CI runner reports to the address it
    // clones from, and the docs give /api paths alone. api reads no cookie (rest.test.ts).
    // /tunnels/*: gh's Dev Tunnels management calls for a codespace, at the serviceUri its
    // connection gives, the origin's root (rest/tunnels-ops.ts).
    apex: ["/api", "/api/*", "/tunnels/*"],
    // The acceptance interface is the local serve's alone.
    local: ["/acceptance/agents", "/acceptance/repos", "/acceptance/repos/*"],
    // KeysDomain: the engine's questions about saved keys come in here (/api/runner/keys, …/keys/use).
    // engine: a site administrator's look at the scheduled backup, and its start (GET and POST
    // /api/admin/backup → EngineService /backup).
    binds: [
      edge("auth", ["AccountDomain", "LimitDomain"]),
      edge("repo", [...REPO_DOMAINS, "KeysDomain"]),
      edge("engine"),
    ],
    // /api/instance answers `version`: the commit the instance was deployed from.
    version: true,
  },
  {
    role: "mcp",
    dir: "apps/mcp",
    defines: ["SessionDomain"],
    // <host>/mcp, on the instance's own host, which the docs give and people type, with the protected
    // resource's metadata beside it; and mcp.<host>, its own route, where enrolled agents connect.
    // Both answer, with no redirect between them: a client drops Authorization crossing hosts.
    apex: ["/mcp", "/.well-known/oauth-protected-resource/mcp"],
    binds: [
      edge("auth", ["AccountDomain", "LimitDomain"]),
      edge("repo", REPO_DOMAINS),
    ],
    // whoami says which commit the instance runs, and since when: agents guess it otherwise.
    version: true,
  },
  {
    role: "git",
    dir: "apps/git",
    defines: [],
    // Basic credentials become a seal at auth (`/credentials/verify`); RepoService resolves
    // owner/repo and does the fetch and the push, so git holds no Durable Object binding.
    binds: [edge("auth", ["LimitDomain"]), edge("repo")],
  },
  {
    role: "auth",
    dir: "apps/auth",
    // LimitDomain: each address's, credential's or account's limits (src/limit/limit-domain.ts).
    defines: ["AccountDomain", "LimitDomain"],
    // Its credential endpoints (sign-in, the OAuth server, Stripe's webhook): auth's own list.
    apex: PUBLIC_PATTERNS,
    // KeysDomain: whether an agent's owner keeps a model credential for it, as its session starts.
    binds: [edge("repo", [...REPO_DOMAINS, "KeysDomain"])],
    // A site administrator's page says which version the instance runs (apps/auth/src/release).
    version: true,
  },
  {
    role: "repo",
    dir: "apps/repo",
    // NetworkDomain, a fork network's ledger, is repo's alone: no other Worker binds it.
    defines: [...REPO_DOMAINS, "NetworkDomain", "KeysDomain"],
    // The visibility beacon (src/repo/beacon.ts).
    cached: ["Beacon"],
    // A Tenant keeps which version refused an event (tenant/ingest/refused-replay-ops.ts).
    version: true,
    binds: [
      edge("hooks"),
      edge("engine", [
        "EngineDomain",
        "EngineReader",
        "JobDomain",
        "ContainerDomain",
      ]),
    ],
  },
  {
    // A repository's push hooks, in the Worker Loader's sandbox: it holds no key and no data for hook
    // code to run beside. repo calls it for every ref update.
    role: "hooks",
    dir: "apps/hooks",
    defines: [],
    // api: what a hook that may call githost calls, through its run's door (src/door.ts), never through
    // the instance's public origin. api reaches repo, and repo this, so it's against the graph's order.
    binds: [{ to: "api", classes: [], against: true }],
  },
  {
    role: "engine",
    dir: "apps/engine",
    // EngineReader: the pool of read-only engines that build fetches (engine-reader.ts).
    defines: [
      "EngineDomain",
      "EngineReader",
      "JobDomain",
      "ContainerDomain",
      "BackupDomain",
      "RestoreDomain",
    ],
    // A scheduled backup names the commit it was taken on (backup-domain.ts).
    version: true,
    // api: the Containers that act for the instance (a scheduled backup, a restore) call it through
    // the engine (src/api-egress.ts), never through the instance's public origin. Every path back to
    // engine (api's, repo's) makes it a cycle, so it's against the graph's order.
    binds: [{ to: "api", classes: [], against: true }],
  },
  {
    // Apps running in agents' machines, on a domain of their own (program#474): their pages are other people's
    // code, so this Worker serves nothing of githost's, and holds no data.
    role: "ports",
    dir: "apps/ports",
    defines: [],
    apps: true,
    binds: [
      edge("auth", ["AccountDomain", "LimitDomain"]),
      edge("engine", ["ContainerDomain"]),
    ],
  },
];

/**
 * The Workers a deploy makes: every one but `ports`, which has nothing to serve until an instance has a domain
 * for people's apps. Left out, it needs no key, no route and no place in a deploy.
 */
export const DEPLOYED: readonly WorkerSpec[] = WORKERS.filter(
  (w) => w.apps !== true,
);

/** The spec for `role`. */
export function workerSpec(role: Role): WorkerSpec {
  const w = WORKERS.find((s) => s.role === role);
  if (w === undefined)
    throw new Error(`no Worker ${role} in config/workers.ts`);
  return w;
}

/** A Worker's service binding name: `RepoService` for repo. */
export function serviceBinding(role: Role): string {
  return `${role.charAt(0).toUpperCase()}${role.slice(1)}Service`;
}

/** The edges a build in `mode` has. */
export function edgesIn(spec: WorkerSpec, mode: Mode): readonly Edge[] {
  return spec.binds.filter((e) => e.mode === undefined || e.mode === mode);
}

/**
 * Who may send to each queue, and who consumes it: the queue binding is the authority (messages
 * between Workers go unsigned), so the check holds every Worker's
 * built queue bindings to this. A queue's consumer declares it in its resources.ts.
 */
export const QUEUES: Readonly<
  Record<
    string,
    {
      readonly consumer: Role;
      readonly producers: readonly Role[];
    }
  >
> = {
  "githost-hook-deliveries": { consumer: "repo", producers: ["repo"] },
  "githost-mod-runs": { consumer: "repo", producers: ["repo"] },
  "githost-pack-jobs": { consumer: "repo", producers: ["engine"] },
  // A dead-letter queue: Cloudflare sends to it, no Worker does.
  "githost-dead": { consumer: "repo", producers: [] },
  // What repo tells Account (repo never calls auth).
  "githost-wake": { consumer: "auth", producers: ["repo"] },
  "githost-session-moved": { consumer: "auth", producers: ["repo"] },
  "githost-member-left": { consumer: "auth", producers: ["repo"] },
  "githost-usage-notice": { consumer: "auth", producers: ["repo"] },
  "githost-mod-start": { consumer: "auth", producers: ["repo"] },
  "githost-credential-leaked": { consumer: "auth", producers: ["repo"] },
};

/**
 * Workers whose package doesn't build through config/worker-config.ts yet, each with what moves it
 * there: the check reads them from the data alone, and the system serve leaves them out. The list
 * may only shrink.
 */
export const PENDING: ReadonlyMap<Role, string> = new Map<Role, string>([]);

/** Pages that stay web's whatever else routes on the host (VizMode keeps them off auth too). */
export const WEB_ONLY: readonly string[] = ["/privacy", "/terms"];

/** Whether a route pattern's path part matches `path`: exactly, or as a prefix before its `*`. */
export function patternMatches(pattern: string, path: string): boolean {
  return pattern.endsWith("*")
    ? path.startsWith(pattern.slice(0, -1))
    : path === pattern;
}

/**
 * Each Worker's routes on the one local host (serve:system), as Miniflare matches them on its
 * entry: its apex and local patterns, on any host. web, first, takes what no route does.
 */
export function localRoutes(spec: WorkerSpec): string[] {
  return [
    ...[...(spec.apex ?? []), ...(spec.local ?? [])].map((p) => `*${p}`),
    // Names under localhost, which Miniflare takes ahead of any host's paths.
    ...(spec.apps === true ? ["*.localhost/*"] : []),
  ];
}

/** The Worker that takes `path` by an apex route, if any. */
export function apexOwner(path: string): Role | undefined {
  for (const w of WORKERS)
    for (const p of w.apex ?? []) if (patternMatches(p, path)) return w.role;
  return undefined;
}
