// auth's workerd suite (test/workerd/), in vitest's Workers pool: the Account Domain runs as itself,
// with fresh claims keys made here in Node (config/keys.ts, as serve makes them) and no network.
// Its entry (test/workerd/worker.ts) is auth's own beside fakes of the repo Domains auth calls,
// which answer as their contracts do and keep what they were sent. Everything else in auth runs
// under node --test.
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { kCurrentWorker } from "miniflare";
import { defineConfig } from "vitest/config";
import { makeKeys } from "../../config/keys.ts";
import { COMPATIBILITY_DATE } from "../../config/worker-config.ts";
import { fakeClient } from "./test/fake-client.ts";
import { fakeGitHub } from "./test/fake-github.ts";
import { fakeStripe } from "./test/fake-stripe.ts";
import { testsTurn } from "../../scripts/turns.ts";

const keys = makeKeys();

/** The rings tests sign with, by issuer: principal seals as auth, service claims as each front. */
const rings = {
  principal: keys.principal,
  auth: keys.service.auth ?? "",
  api: keys.service.api ?? "",
  web: keys.service.web ?? "",
  mcp: keys.service.mcp ?? "",
  git: keys.service.git ?? "",
  repo: keys.service.repo ?? "",
  engine: keys.service.engine ?? "",
  ports: keys.service.ports ?? "",
};

/** The directory's schema, applied to the test D1 by the world (replay.ts). */
const directoryMigrations = await readD1Migrations(
  "../../packages/directory/migrations/directory",
);

/** auth's own D1 `signin` schema, applied the same way. */
const signinMigrations = await readD1Migrations("migrations/d1-signin");

await testsTurn();

const METERED = process.env["GITHOST_ROW_METER"] === "1";

export default defineConfig({
  test: {
    include: ["test/workerd/**/*.test.ts"],
    setupFiles: [
      "../../packages/lib/test/workerd/queue-forget.ts",
      "./test/workerd/judged-setup.ts",
      // GITHOST_ROW_METER=1: each use's rows, printed for tests/system/rows-from-units.ts.
      ...(METERED ? ["../../packages/lib/test/workerd/rows-collect.ts"] : []),
    ],
    // As api's, repo's, git's and mcp's: under land.ts's pnpm -r load a Durable Object test that
    // takes 300 ms idle took 7 s, and vitest's 5 s default failed whichever ran slowest.
    testTimeout: 60_000,
    // A hook that makes a world of accounts takes as long as a test does, on a busy machine.
    hookTimeout: 60_000,
    provide: {
      rings,
      directoryMigrations,
      signinMigrations,
    },
  },
  plugins: [
    cloudflareTest({
      main: "./test/workerd/worker.ts",
      miniflare: {
        compatibilityDate: COMPATIBILITY_DATE,
        compatibilityFlags: ["nodejs_compat"],
        modulesRules: [
          { type: "Text", include: ["**/*.sql", "**/*.md"], fallthrough: true },
        ],
        durableObjects: {
          AccountDomain: { className: "AccountDomain", useSQLite: true },
          LimitDomain: { className: "LimitDomain", useSQLite: true },
          // The same objects, bound untyped, for the test that puts one to sleep (evictDurableObject).
          LimitDomainAsIs: { className: "LimitDomain", useSQLite: true },
          TenantDomain: { className: "FakeTenantDomain", useSQLite: true },
          InboxDomain: { className: "FakeInboxDomain", useSQLite: true },
          RepoDomain: { className: "FakeRepoDomain", useSQLite: true },
          ProjectDomain: { className: "FakeProjectDomain", useSQLite: true },
          RunnerQueueDomain: {
            className: "FakeRunnerQueueDomain",
            useSQLite: true,
          },
          KeysDomain: { className: "FakeKeysDomain", useSQLite: true },
        },
        serviceBindings: {
          RepoService: { name: kCurrentWorker, entrypoint: "FakeRepoService" },
        },
        d1Databases: ["signin", "directory"],
        r2Buckets: ["transcripts"],
        queueProducers: {
          WakeQueue: "githost-wake",
          ModStartQueue: "githost-mod-start",
          CredentialLeakedQueue: "githost-credential-leaked",
        },
        // Sign-in's GitHub and OAuth's client document are fakes (test/fake-github.ts,
        // test/fake-client.ts); nothing else is reachable.
        outboundService: async (req: Request) => {
          const answer =
            fakeClient(req) ??
            (await fakeStripe(req)) ??
            (await fakeGitHub(req));
          if (answer === undefined)
            throw new Error(`tests reach no network: ${req.method} ${req.url}`);
          return answer;
        },
        bindings: {
          ...(METERED ? { GITHOST_ROW_METER: "1" } : {}),
          PRINCIPAL_KEYS: keys.principal,
          SERVICE_KEYS: rings.auth,
          AUTH_SEAL_KEYS: keys.shared["AUTH_SEAL_KEYS"] ?? "",
          PRINCIPAL_PUBLIC_KEYS: keys.principalPublic,
          SERVICE_PUBLIC_KEYS: keys.servicePublic,
          AGENT_CONTAINERS: "on",
          PUBLIC_ORIGIN: "http://127.0.0.1:8787",
          MCP_ORIGIN: "http://127.0.0.1:8787",
          // GitHub is the one provider on, as the service fixtures list it.
          GITHUB_CLIENT_ID: "fixture-github-client",
          GITHUB_CLIENT_SECRET: "fixture-github-secret",
          // The setup's first-administrator code (at least 32 characters).
          ADMIN_CLAIM: "fixture-claim-code-0123456789-abcdef",
          AUTH_GITHUB_URL: "",
          AUTH_GITHUB_API_URL: "",
          AUTH_OIDC_ISSUER: "",
          AUTH_OIDC_NAME: "",
          // One listed plan, as the sign-in fixture shows it, and the operator's own for an
          // administrator to set (@githost/lib/plan-config).
          // Stripe, answered by test/fake-stripe.ts.
          STRIPE_SECRET_KEY: "sk_test_fixture",
          STRIPE_WEBHOOK_SECRET: "whsec_fixture",
          STRIPE_API_BASE: "https://stripe.test",
          STRIPE_PORTAL_CONFIGURATION: "",
          PLANS: JSON.stringify({
            default: "free",
            plans: {
              free: {
                label: "Free",
                limits: { ciMinutes: 2000, storage: 1e9, agents: 10 },
              },
              team: { label: "Team", listed: false, stripePrice: "price_team" },
            },
          }),
        },
      },
    }),
  ],
});
