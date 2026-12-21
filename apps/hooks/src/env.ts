// The hooks Worker's bindings (config/worker-config.ts). None reaches the hook code it loads, which is
// given an empty env: the door (door.ts) calls api for it, under its run's seal.
import type { Fetcher, WorkerLoader } from "@cloudflare/workers-types";

export interface HooksEnv {
  readonly HookLoader: WorkerLoader;
  /** api, for a hook's calls to githost. Absent for a moment on a fresh instance (config/workers.ts Edge.against). */
  readonly ApiService?: Fetcher | undefined;
  /** The instance's public origin: a hook's calls are to its API's addresses. */
  readonly PUBLIC_ORIGIN: string;
}
