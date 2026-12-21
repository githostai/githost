// The ports Worker's bindings (config/workers.ts: ports → auth, engine; apps/ports/resources.ts).
import type { DurableObjectNamespace } from "@cloudflare/workers-types";
import type { Limiter } from "@githost/lib/shed";

export interface PortsEnv {
  /** A person's Account, for codes and passes; an agent's, for grants. */
  readonly AccountDomain: DurableObjectNamespace;
  /** The machines, by their runner's id. */
  readonly ContainerDomain: DurableObjectNamespace;
  /** Passes and codes checked per IP address: one no isolate here holds yet (config/resources.ts verifyLimiter). */
  readonly VerifyLimiter: Limiter;
  /** Its own Ed25519 ring: it signs its calls to auth. */
  readonly SERVICE_KEYS: string;
  /** githost's own address, where people sign in. */
  readonly PUBLIC_ORIGIN: string;
  /** The domain apps are served under (lib's app-address.ts); empty: this githost serves none. */
  readonly APPS_DOMAIN: string;
}
