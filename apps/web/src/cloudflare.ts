// The web Worker's bindings (config/workers.ts: web → auth, repo; apps/web/resources.ts), named as
// config/worker-config.ts names them: a named interface, imported where it's used (the backend
// skill's Environment section). Every read and write goes through
// auth's and repo's typed clients, carrying the viewer's seal or web's own service claim.

import type { Fetcher } from "@cloudflare/workers-types";
import type { VersionMetadata } from "@githost/lib/code-version";
import type { LimitNamespace } from "@githost/lib/limits";
import type { D1Like } from "@githost/directory/read";
import type { DomainStub } from "@githost/lib/domain-fetch";
import type { DomainStreamStub } from "@githost/lib/domain-fetch-stream";
import type { AssetStore } from "./lib/image-proxy/serve";

/** A Durable Object namespace as auth's and repo's clients call it. */
export interface DomainNamespace {
  getByName(name: string): DomainStub;
}

/**
 * A service binding as the static assets use it: a standard Request in, a standard Response out
 * (lib.dom's types, which web's server half shares with the islands).
 */
/**
 * auth's Accounts as the binding is: the typed clients' string bodies, and a machine call's (program#394),
 * whose body is streamed and whose answer may be a WebSocket. A picture's answer is a stream (githost#764).
 */
export interface AccountNamespace {
  getByName(name: string): DomainStub &
    DomainStreamStub & {
      fetch(input: string, init?: RequestInit): Promise<Response>;
    };
}

export interface Service {
  fetch(request: Request): Promise<Response>;
}

export interface Env {
  /** auth's service scope: the sign-in info, and the service routes web calls. */
  readonly AuthService: DomainStub;
  /** auth's Accounts: a session cookie's verify, on the Account it names. */
  readonly AccountDomain: AccountNamespace;
  /** repo's service scope: code reads (`/code/:action`) and the merged reads. */
  readonly RepoService: Fetcher;
  readonly RepoDomain: DomainNamespace;
  readonly TenantDomain: DomainNamespace;
  readonly InboxDomain: DomainNamespace;
  readonly RunnerQueueDomain: DomainNamespace;
  /** repo's keys objects: an account's secrets, on auth's claim for that account (lib/secrets/secrets.ts). */
  readonly KeysDomain: DomainNamespace;
  /** repo's Projects (GitHub's Projects v2), one object per Project (`p<id>`). */
  readonly ProjectDomain: DomainNamespace;
  /** The directory D1 (repo's): names to ids, read only (`@githost/directory/read`). */
  readonly directory: D1Like;
  /** The facts D1 (repo's): repositories' public facts, read only. */
  readonly facts: D1Like;
  /** git's service: the entry hands it git's smart HTTP paths, unchanged (src/entry/worker.ts). */
  readonly GitService: Service;
  /** auth's strangers' addresses: what each has spent of its limits this minute (@githost/lib/limits). */
  readonly LimitDomain: LimitNamespace;
  /** The static assets; the runtime serves them before the Worker runs, and no code calls it. */
  readonly ASSETS: Service;
  /** KV `assets`: images and similar assets (the image proxy's cache). */
  readonly assets: AssetStore;
  /** web's own Ed25519 ring, `[{kid, privateJwk}]`: it signs web's service claims. */
  readonly SERVICE_KEYS: string;
  /** The image proxy's HMAC ring, JSON `[{kid, key}]` (lib/image-proxy/sign.ts). Empty: no image is proxied. */
  readonly IMAGE_PROXY_KEYS: string;
  readonly PRINCIPAL_PUBLIC_KEYS: string;
  readonly SERVICE_PUBLIC_KEYS: string;
  /** The origin every absolute URL web writes starts with (`https://host`). */
  readonly PUBLIC_ORIGIN: string;
  /** The domain apps in agents' machines are served under (lib's app-address.ts); empty: none are. */
  readonly APPS_DOMAIN: string;
  /** This version's metadata: an open page learns from it that githost was updated (lib/newer.ts). */
  readonly VERSION?: VersionMetadata | undefined;
  /** The commit a deploy uploaded from, which a secret's change keeps when the version loses its tag (lib's code-version.ts). */
  readonly GITHOST_COMMIT?: string | undefined;
  /** Web Push's VAPID public key, for the browser's subscription; "" when push is off. */
  readonly VAPID_PUBLIC_KEY: string;
  /**
   * "on" where the Keys pages are served. Off in production until an agent has used a saved key on a
   * real service: a key saved before that would sit there doing nothing.
   */
}

// `cloudflare:workers` types its `env` as `Cloudflare.Env`, an interface the workers-types
// module declares empty for each Worker to extend with its own bindings.
declare module "@cloudflare/workers-types" {
  namespace Cloudflare {
    interface Env extends WebEnv {}
  }
}

type WebEnv = Env;
