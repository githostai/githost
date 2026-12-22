// The most organizations a person may have made that still exist, asked of their Account by whoever
// adds one: the service that makes it, and a deleted one's restore.
import type { Env } from "../cloudflare.ts";
import { signService } from "../sign.ts";
import * as CapsClient from "./caps-client.ts";

/**
 * The most organizations `creator` may have made and not deleted: the cap on their Account (an
 * administrator's raise, or the default), read with auth's own claim (1).
 */
export async function organizationsCap(
  env: Env,
  rid: string,
  creator: number,
): Promise<number> {
  const token = await signService({
    keys: env.SERVICE_KEYS,
    purpose: "caps",
    aud: ["auth"],
    acting: { for: creator },
    rid,
  });
  const view = await CapsClient.getCaps(
    { AccountDomain: env.AccountDomain, token },
    { accountId: creator },
  );
  return view.caps.organizations.cap;
}
