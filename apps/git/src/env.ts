// The git Worker's bindings (config/workers.ts: git → auth, repo; apps/git/resources.ts), named as
// config/worker-config.ts names them. git holds one secret, its own SERVICE_KEYS.
import type { Fetcher } from "@cloudflare/workers-types";
import type { DomainStreamStub } from "@githost/lib/domain-fetch-stream";
import type { LimitNamespace } from "@githost/lib/limits";

export interface GitEnv {
  /** auth's service scope: `/service/credentials/verify` only. */
  readonly AuthService: DomainStreamStub;
  /** repo's service scope: `/git/refs`, `/git/fetch`, `/git/receive`. */
  readonly RepoService: Fetcher;
  /** Each address's, credential's or account's limits, counted on its own object (auth's LimitDomain; @githost/lib/limits). */
  readonly LimitDomain: LimitNamespace;
  /** git's own Ed25519 ring, `[{kid, privateJwk}]`: it signs git's service claims. */
  readonly SERVICE_KEYS: string;
  readonly PRINCIPAL_PUBLIC_KEYS: string;
  readonly SERVICE_PUBLIC_KEYS: string;
}
