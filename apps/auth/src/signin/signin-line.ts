// The full-access token a way to sign in is added with, or an administrator's sign-in link made with, read at
// its account as either is made (signin-d1.ts made_with): this database can't follow a token's row later.
import type * as Audit from "@githost/lib/audit";
import { HttpError } from "@githost/lib/http-error";
import type * as Client from "../client.ts";
import type { Env } from "../cloudflare.ts";
import * as CredentialClient from "../credential/credential-client.ts";
import { signService } from "../sign.ts";
import * as SignInD1 from "./signin-d1.ts";

/** The token, or the connected app's connection, someone acted through; null where they signed in themselves. */
const tokenOf = ({ through }: Audit.Actor): string | null =>
  through?.kind === "token" || through?.kind === "connector"
    ? through.id
    : null;

/** How auth's own sign-in asks `accountId`'s Account about what it made. */
const accountAccess = async (
  access: { readonly env: Env; readonly rid: string },
  accountId: number,
): Promise<Client.AccountAccess> => ({
  AccountDomain: access.env.AccountDomain,
  token: await signService({
    keys: access.env.SERVICE_KEYS,
    purpose: "sign-in",
    aud: ["auth"],
    acting: { for: accountId },
    rid: access.rid,
  }),
});

/** The line of `accountId`'s token or connection `tokenId` (1 subrequest): 401 once it has ended. */
async function tokenLine(
  access: { readonly env: Env; readonly rid: string },
  accountId: number,
  tokenId: string,
): Promise<SignInD1.TokenLine> {
  const { tokens } = await CredentialClient.readTokenLine(
    await accountAccess(access, accountId),
    { accountId },
    tokenId,
  );
  return { account: accountId, tokens };
}

/**
 * Whether an administrator's sign-in link still works, as their Account says (1 subrequest): a revoke of the
 * token it was made with ends it, as does their signing out everywhere (credential-ops.ts linkStands).
 */
async function linkStands(
  access: { readonly env: Env; readonly rid: string },
  link: Pick<SignInD1.LinkRow, "created_by" | "created_at" | "made_with">,
): Promise<boolean> {
  const line = SignInD1.lineOf(link.made_with);
  try {
    const { stands } = await CredentialClient.linkStands(
      await accountAccess(access, link.created_by),
      { accountId: link.created_by },
      { madeAt: link.created_at, tokens: line?.tokens ?? [] },
    );
    return stands;
  } catch (error) {
    // Their account is gone for good.
    if (error instanceof HttpError && error.status === 404) return false;
    throw error;
  }
}

export { linkStands, tokenLine, tokenOf };
