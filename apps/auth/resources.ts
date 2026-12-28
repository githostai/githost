// The auth Worker's resources (config/resources.ts). It consumes what repo tells Account by
// queue: wakes, and the RunnerQueue's session moves.
import {
  DEAD,
  NONE,
  VERIFY_VARS,
  consumer,
  type ResourcesOf,
  LOCAL_ORIGIN,
  type SecretChoice,
} from "../../config/resources.ts";
import { PROVIDERS, PROVIDER_SECRETS } from "./src/signin/providers.ts";
import { KEPT_RETRIES } from "./src/queue-retry.ts";
import { CONSUMERS, RELEASES_COST, maxSubrequests } from "./src/routes.ts";

/**
 * Sign-in's providers, each on when its client id and secret, both secrets, are set (lead,
 * 2026-12-14): the pairs auth reads them from (providers.ts). A deploy needs at least one, and
 * never half of one.
 */
const SIGN_IN: SecretChoice = {
  purpose: "sign-in",
  sets: PROVIDERS.map((name) => ({
    name,
    secrets: [PROVIDER_SECRETS[name].id, PROVIDER_SECRETS[name].secret],
  })),
};

/** A consumer as auth's route table bounds it: its batch, and each message's subrequests. */
const table = (
  queue: string,
): {
  readonly maxBatchSize: number;
  readonly subrequestsPerMessage: number;
} => {
  const c = CONSUMERS.find((q) => q.queue === queue);
  if (c === undefined) throw new Error("auth consumes no queue " + queue);
  return c;
};
const batch = (queue: string): number => table(queue).maxBatchSize;
const perMessage = (queue: string): number =>
  table(queue).subrequestsPerMessage;

export const resources: ResourcesOf = (mode) => ({
  ...NONE,
  crons: [
    {
      schedule: "* * * * *",
      // A minute each in turn, releases or the sign-in changes (src/index.ts): the larger of the two.
      subrequests:
        3 +
        Math.max(RELEASES_COST, 12 /* signin-changes.ts CHANGES_BATCH */ + 2),
      summary:
        "The sweep of abandoned joins (src/signin/signin-sweep.ts): frees logins claimed by joins that never finished, a day on, a batch a minute; and a page each of expired device grants and codes for a computer (src/device/device-d1.ts, src/join/join-d1.ts, 1). Then, a minute each in turn: a newer githost, about once a day the list of releases from GitHub, and a page of site administrators told of a security fix (src/release/release-ops.ts); or the sign-in changes waiting for their Accounts' audit logs (src/signin/signin-changes.ts), at most 12 a run: the page read (1), each Account once (≤ 12), and what went taken out (1).",
    },
  ],
  d1: [
    {
      binding: "signin",
      name: "githost-signin",
      id: mode === "production" ? undefined : "local-signin",
      migrationsDir: "migrations/d1-signin",
    },
  ],
  r2: [{ binding: "transcripts", name: "githost-transcripts" }],
  uses: [{ owner: "repo", kind: "d1", binding: "directory" }],
  queues: {
    // A wake asked again once an agent has waited long enough for its computer (session/move).
    producers: [
      { binding: "WakeQueue", queue: "githost-wake" },
      // A start that waited for somewhere to run, sent again once there is (waiting-start).
      { binding: "ModStartQueue", queue: "githost-mod-start" },
      // githost tokens in a bio refused here, each ended at its holder's Account (lib's keys-written.ts).
      { binding: "CredentialLeakedQueue", queue: "githost-credential-leaked" },
    ],
    consumers: [
      // A failed wake is retried after 2, 10, then 30 s (src/session/session-queue.ts), then
      // dead-lettered to githost-dead, which logs it; notify's producer re-wakes while nothing takes.
      consumer(
        mode,
        "githost-wake",
        batch("githost-wake"),
        batch("githost-wake"),
        3,
        DEAD,
        perMessage("githost-wake"),
      ),
      consumer(
        mode,
        "githost-session-moved",
        batch("githost-session-moved"),
        batch("githost-session-moved"),
        10,
        DEAD,
        perMessage("githost-session-moved"),
      ),
      // A member's leaving: tried for three days (src/queue-retry.ts); a lost one would leave their tokens live.
      consumer(
        mode,
        "githost-member-left",
        batch("githost-member-left"),
        batch("githost-member-left"),
        KEPT_RETRIES,
        DEAD,
        perMessage("githost-member-left"),
      ),
      // A start somebody asked for: tried for over two hours (src/queue-retry.ts startDelay), since its answer is
      // kept by key; past that githost-dead tells whoever asked, or the hook's run.
      consumer(
        mode,
        "githost-mod-start",
        batch("githost-mod-start"),
        batch("githost-mod-start"),
        10,
        DEAD,
        perMessage("githost-mod-start"),
      ),
      // githost tokens a refused push held: tried for three days too, then dead-lettered, where
      // githost-dead logs it for an operator; a lost one is a live token someone handled.
      consumer(
        mode,
        "githost-credential-leaked",
        batch("githost-credential-leaked"),
        batch("githost-credential-leaked"),
        KEPT_RETRIES,
        DEAD,
        perMessage("githost-credential-leaked"),
      ),
      // A payer's plan limit crossed: retried as the others are; a lost one is a warning never given.
      consumer(
        mode,
        "githost-usage-notice",
        batch("githost-usage-notice"),
        batch("githost-usage-notice"),
        10,
        DEAD,
        perMessage("githost-usage-notice"),
      ),
    ],
  },
  // Its apex paths are public (config/workers.ts), so it sheds for itself, as every public Worker
  // does: each presented credential, and every unverified one by IP.
  // An OAuth client is all secret, its id included, kept per environment (lead, 2026-12-14).
  secrets: [
    "PRINCIPAL_KEYS",
    "SERVICE_KEYS",
    "AUTH_SEAL_KEYS",
    ...SIGN_IN.sets.flatMap((set) => set.secrets),
    "ADMIN_CLAIM",
    "STRIPE_SECRET_KEY",
    "STRIPE_WEBHOOK_SECRET",
  ],
  required: ["PRINCIPAL_KEYS", "SERVICE_KEYS", "AUTH_SEAL_KEYS"],
  choices: [SIGN_IN],
  // Its route and consumer table's largest bound (src/routes.ts).
  subrequests: maxSubrequests(),
  // A generic OIDC provider's issuer and the name its button says, and GitHub Enterprise Server's
  // (or the local mock's) origins: settings, not credentials. "" is unset.
  vars: {
    ...VERIFY_VARS,
    PUBLIC_ORIGIN: LOCAL_ORIGIN,
    // "on" runs agents in githost's containers (claude.ts): on unless the operator turns it off.
    AGENT_CONTAINERS: "on",
    // mcp's origin: connector tokens are for exactly `<MCP_ORIGIN>/mcp`, the resource mcp serves.
    // In an instance it is mcp's host, set for auth and mcp alike (config/worker-config.ts).
    MCP_ORIGIN: LOCAL_ORIGIN,
    AUTH_GITHUB_URL: "",
    AUTH_GITHUB_API_URL: "",
    AUTH_OIDC_ISSUER: "",
    AUTH_OIDC_NAME: "",
    // The operator's plans (@githost/lib/plan-config): off unless set.
    PLANS: "",
    // Stripe's API origin ("" is api.stripe.com) and a portal configuration ("" the default).
    STRIPE_API_BASE: "",
    STRIPE_PORTAL_CONFIGURATION: "",
  },
});
