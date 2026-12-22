// The full-access token a way to sign in is added with, or an administrator's sign-in link made with, read at
// its account as either is made (signin-d1.ts made_with): this database can't follow a token's row later.
import type * as Audit from "@githost/lib/audit";
import type { Env } from "../cloudflare.ts";
import * as CredentialClient from "../credential/credential-client.ts";
import { signService } from "../sign.ts";
import type * as SignInD1 from "./signin-d1.ts";

/** The token, or the connected app's connection, someone acted through; null where they signed in themselves. */
const tokenOf = ({ through }: Audit.Actor): string | null =>
  through?.kind === "token" || through?.kind === "connector"
    ? through.id
    : null;

/** The line of `accountId`'s token or connection `tokenId` (1 subrequest): 401 once it has ended. */
async function tokenLine(
  access: { readonly env: Env; readonly rid: string },
  accountId: number,
  tokenId: string,
): Promise<SignInD1.TokenLine> {
  const token = await signService({
    keys: access.env.SERVICE_KEYS,
    purpose: "sign-in",
    aud: ["auth"],
    acting: { for: accountId },
    rid: access.rid,
  });
  const { tokens } = await CredentialClient.readTokenLine(
    { AccountDomain: access.env.AccountDomain, token },
    { accountId },
    tokenId,
  );
  return { account: accountId, tokens };
}

export { tokenLine, tokenOf };
