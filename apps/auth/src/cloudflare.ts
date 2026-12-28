// The auth Worker's environment, named so it can't collide with another Worker's (backend-domain,
// "Worker entrypoint files"). Its bindings are config/workers.ts's auth entry (it defines
// AccountDomain and binds repo's Domains) and resources.ts (D1, R2, queues, limiters, secrets and
// vars): binding names PascalCase for DOs, services and queues, lowercase for D1 and R2,
// SCREAMING_SNAKE for secrets and vars.
import type { ClosingLimits } from "./limit/limits-closing.ts";
import type {
  D1Database,
  DurableObjectNamespace,
  Fetcher,
  Queue,
  R2Bucket,
  WorkerVersionMetadata,
} from "@cloudflare/workers-types";

interface AuthEnv {
  /** Which upload runs, and when it was made (config/worker-config.ts), and the commit a secret's change keeps. */
  readonly VERSION?: WorkerVersionMetadata | undefined;
  readonly GITHOST_COMMIT?: string | undefined;
  /** The release deployed; absent when it's any other commit (config/workers.ts RELEASE_VAR). */
  readonly GITHOST_RELEASE?: string | undefined;
  /** The Domain this Worker defines. */
  readonly AccountDomain: DurableObjectNamespace;
  /** Each address's, credential's or account's limits, on its own object (limit/limit-domain.ts): auth's own and the fronts'. */
  readonly LimitDomain: ClosingLimits;
  /** repo's service scope: a program's start makes its repository there (proposal-steps.ts). */
  readonly RepoService: Fetcher;
  /** repo's Domains (auth → repo): an account's Tenant and Inbox, the agents' RunnerQueue. */
  readonly RepoDomain: DurableObjectNamespace;
  readonly TenantDomain: DurableObjectNamespace;
  readonly InboxDomain: DurableObjectNamespace;
  /** A Project, told to go with a deleted organization (deletion-end.ts). */
  readonly ProjectDomain: DurableObjectNamespace;
  readonly RunnerQueueDomain: DurableObjectNamespace;
  /** repo's too: an account's secrets, asked only whether a model credential is kept for an agent. */
  readonly KeysDomain: DurableObjectNamespace;
  /** Wakes, as repo's Inbox sends them: asked again here once an agent has waited for its computer (session/move). */
  readonly WakeQueue: Queue;
  /** Starts, as repo sends them: one that waited for somewhere to run is sent again here (waiting-start). */
  readonly ModStartQueue: Queue;
  /** githost tokens a refused bio held, ended at their holders' Accounts, as repo sends those it finds. */
  readonly CredentialLeakedQueue: Queue;

  /** D1: sign-in's identities, settings and invites (auth's own), and the directory (accounts' writer). */
  readonly signin: D1Database;
  readonly directory: D1Database;
  /** R2: agents' session transcripts. */
  readonly transcripts: R2Bucket;

  /** The principal signing ring (auth only): `[{kid, privateJwk}]`, newest first. */
  readonly PRINCIPAL_KEYS: string;
  /** auth's service signing ring. */
  readonly SERVICE_KEYS: string;
  /** Seals auth's own short-lived state (sign-in flows, OAuth codes' forms). */
  readonly AUTH_SEAL_KEYS: string;
  /** auth's principal public keys, `{kid: jwk}`, and every issuer's service ones, `{role: {kid: jwk}}`. */
  readonly PRINCIPAL_PUBLIC_KEYS: string;
  readonly SERVICE_PUBLIC_KEYS: string;
  /**
   * "on", the default: this instance runs agents in its own containers, on their owner's
   * Codespaces secret. Anything else runs none, for an operator who'd rather not (Claude.containersOn).
   */
  readonly AGENT_CONTAINERS: string;
  /** Sign-in providers, each on when both of its pair are set (providers.ts). */
  readonly GITHUB_CLIENT_ID?: string | undefined;
  readonly GITHUB_CLIENT_SECRET?: string | undefined;
  readonly GOOGLE_CLIENT_ID?: string | undefined;
  readonly GOOGLE_CLIENT_SECRET?: string | undefined;
  readonly OIDC_CLIENT_ID?: string | undefined;
  readonly OIDC_CLIENT_SECRET?: string | undefined;
  /** The one-time code that claims the instance's first administrator. */
  readonly ADMIN_CLAIM?: string | undefined;
  readonly STRIPE_SECRET_KEY?: string | undefined;
  readonly STRIPE_WEBHOOK_SECRET?: string | undefined;
  /** Stripe's API origin; "" is https://api.stripe.com (a stand-in's in tests). */
  readonly STRIPE_API_BASE: string;
  /** A customer portal configuration (bpc_…); "" is the Stripe account's default. */
  readonly STRIPE_PORTAL_CONFIGURATION: string;
  /** The operator's plans, JSON (@githost/lib/plan-config); "" is off: nothing is limited. */
  readonly PLANS: string;
  /** The instance's public origin. */
  readonly PUBLIC_ORIGIN: string;
  /** mcp's origin: a connector token is for exactly `<MCP_ORIGIN>/mcp` (config/worker-config.ts). */
  readonly MCP_ORIGIN: string;
  /** GitHub Enterprise Server's (or the local mock's) origins; "" is github.com. */
  readonly AUTH_GITHUB_URL: string;
  readonly AUTH_GITHUB_API_URL: string;
  /** A generic OIDC provider's issuer and the name its button says; "" is unset. */
  readonly AUTH_OIDC_ISSUER: string;
  readonly AUTH_OIDC_NAME: string;
}

export type { AuthEnv as Env };
