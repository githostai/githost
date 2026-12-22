// The repo Worker's unit suite, in the Workers runtime (@cloudflare/vitest-plugin): each Domain
// runs as itself, with test keys for claims and no network.
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { restageWasm } from "../../scripts/wasm.ts";
import { CLAUDE_API, claudeAnswer } from "./test/claude.ts";
import { TEST_KEYS } from "./test/keys.ts";
import { testsTurn } from "../../scripts/turns.ts";

// commit.wasm (crates/commit, staged by pnpm build): restaged from the bin cache when a cleanup
// removed it (scripts/wasm.ts), and read once so a missing build fails with the fix.
const commitWasm = new URL("./build/commit.wasm", import.meta.url);
if (!existsSync(commitWasm)) restageWasm((s) => console.error(`[vitest] ${s}`));
await readFile(commitWasm).catch(() => {
  throw new Error("apps/repo/build/commit.wasm is missing: run pnpm build");
});

await testsTurn();

const METERED = process.env["GITHOST_ROW_METER"] === "1";

export default defineConfig({
  // The Workers pool resolves `../../build/commit.wasm` from the wrong directory; pin it.
  resolve: {
    alias: [
      {
        find: /^(\.\.\/)+build\/commit\.wasm$/,
        replacement: fileURLToPath(
          new URL("./build/commit.wasm", import.meta.url),
        ),
      },
    ],
  },
  test: {
    testTimeout: 60_000,
    setupFiles: [
      "./test/facts-setup.ts",
      "../../packages/lib/test/workerd/queue-forget.ts",
      // GITHOST_ROW_METER=1: each use's rows, printed for tests/system/rows-from-units.ts.
      ...(METERED ? ["../../packages/lib/test/workerd/rows-collect.ts"] : []),
    ],
  },
  plugins: [
    cloudflareTest({
      main: "./src/index.ts",
      miniflare: {
        compatibilityDate: "2026-12-01",
        compatibilityFlags: ["nodejs_compat"],
        modulesRules: [
          { type: "Text", include: ["**/*.sql"], fallthrough: true },
          { type: "CompiledWasm", include: ["**/*.wasm"], fallthrough: true },
        ],
        durableObjects: {
          RepoDomain: { className: "RepoDomain", useSQLite: true },
          TenantDomain: { className: "TenantDomain", useSQLite: true },
          RunnerQueueDomain: {
            className: "RunnerQueueDomain",
            useSQLite: true,
          },
          InboxDomain: { className: "InboxDomain", useSQLite: true },
          NetworkDomain: { className: "NetworkDomain", useSQLite: true },
          KeysDomain: { className: "KeysDomain", useSQLite: true },
          ProjectDomain: { className: "ProjectDomain", useSQLite: true },
        },
        // The directory, which RepoService resolves names in (test/directory.ts applies its schema).
        // and the fact store the Tenant writes search facts to (test/facts-setup.ts applies its schema).
        d1Databases: ["directory", "facts"],
        // The engine's bucket, where release assets' bytes go (test/releases.test.ts).
        r2Buckets: ["packs"],
        // The read caches the Repo DO keeps (code-cache.ts): KV here is strongly consistent, so the
        // tests check what's written and what's asked, never staleness.
        kvNamespaces: ["reads"],
        // Auth's member-left and usage-notice queues (reach-actor.ts, usage-actor.ts): nothing
        // consumes them here; a send must land.
        queueProducers: {
          MemberLeftQueue: "githost-member-left",
          UsageNoticeQueue: "githost-usage-notice",
          // githost tokens a refused push held (git-receive.ts sendLeaked), consumed in auth.
          CredentialLeakedQueue: "githost-credential-leaked",
          // What the Tenant tells agents' Accounts of a saved Claude secret, consumed in auth.
          SessionMovedQueue: "githost-session-moved",
          // Webhook deliveries (webhooks-port.ts): webhooks.test.ts counts sends through a fake port.
          HookDeliveriesQueue: "githost-hook-deliveries",
          // Hooks that may call out (pushhooks-runs.ts): the tests take each run from a fake port.
          ModRunsQueue: "githost-mod-runs",
        },
        outboundService: (req: Request) => {
          const claude = claudeAnswer(req);
          if (claude !== undefined) return claude;
          throw new Error(`tests reach no network: ${req.method} ${req.url}`);
        },
        bindings: {
          ...(METERED ? { GITHOST_ROW_METER: "1" } : {}),
          SERVICE_KEYS: TEST_KEYS.repoPrivate,
          // A fixed test ring: a repository list seals a cursor that stops on a hidden row under it.
          DATA_KEYS: JSON.stringify([
            { kid: "c1", key: "V8H5ydw59QkGhf3MR94k+OY1CcwWFNxCQO0D/R/9nNw=" },
          ]),
          PRINCIPAL_PUBLIC_KEYS: TEST_KEYS.principalPublic,
          SERVICE_PUBLIC_KEYS: TEST_KEYS.servicePublic,
          KEYS_PUBLIC_KEYS: TEST_KEYS.boxPublic,
          PUBLIC_ORIGIN: "http://127.0.0.1:8787",
          // The default is past what any test uses: one that means to reach a limit gives the account "free".
          PLANS: JSON.stringify({
            default: "open",
            plans: {
              open: { label: "Open", limits: { repositories: 100_000 } },
              free: {
                label: "Free",
                limits: { ciMinutes: 2000, storage: 1e9, repositories: 100 },
              },
            },
          }),
          // The fixtures' push service (test/fixtures/inbox.ts); the Inbox's push port is a fake.
          CLAUDE_API,
          PUSH_ORIGINS: "https://push.example.test",
          VAPID_KEYS: "",
          VAPID_SUBJECT: "",
          // The restore's commit measured at githost/githost's size (export.test.ts, "a commit in
          // steps"): 1 for the whole of it, else a twentieth.
          RESTORE_SCALE: process.env["RESTORE_SCALE"] ?? "",
        },
      },
    }),
  ],
});
