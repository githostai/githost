// The one claim this Worker signs, with its own SERVICE_KEYS: for auth, for no one, since the code or pass
// in the call is all the authority there is. Kept in the isolate until shortly before it ends.
import { CLAIMS_MS } from "@githost/lib/claims";
import { importSigningKey, signClaims } from "@githost/lib/claims-sign";

let kept:
  | { readonly keys: string; readonly token: string; exp: number }
  | undefined;
const SPARE_MS = 10_000;

async function portClaim(keys: string, rid: string): Promise<string> {
  const now = Date.now();
  if (kept !== undefined && kept.keys === keys && kept.exp - SPARE_MS > now)
    return kept.token;
  const key = await importSigningKey(keys, { iss: "ports", ring: "service" });
  const exp = now + CLAIMS_MS;
  const token = await signClaims(
    key,
    {
      sub: { kind: "service", purpose: "port", anonymous: true },
      aud: ["auth"],
      exp,
      rid,
    },
    now,
  );
  kept = { keys, token, exp };
  return token;
}

export { portClaim };
