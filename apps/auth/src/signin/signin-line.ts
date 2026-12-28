// The full-access token a way to sign in is added with, or an administrator's sign-in link made with, read at
// its account as either is made (signin-d1.ts made_with): this database can't follow a token's row later.
import type * as Audit from "@githost/lib/audit";
import type { Claims } from "@githost/lib/claims";
import type * as Client from "../client.ts";
import type { Env } from "../cloudflare.ts";
import * as CredentialClient from "../credential/credential-client.ts";
import type * as Lineage from "../lineage/lineage.ts";
import * as LineageOps from "../lineage/lineage-ops.ts";
import { signService } from "../sign.ts";
import * as SignInD1 from "./signin-d1.ts";

/** The token, or the connected app's connection, someone acted through; null where they signed in themselves. */
const tokenOf = ({ through }: Audit.Actor): string | null =>
  through?.kind === "token" || through?.kind === "connector"
    ? through.id
    : null;

/** The browser a front's claim acts from, by its session's id; null where its seal doesn't say. */
const browserOf = (claims: Claims): string | null => {
  const by =
    claims.kind === "service" && claims.acting.kind === "on"
      ? claims.acting.claims
      : claims;
  return by.kind === "user" ? LineageOps.webSessionOf(by.credential) : null;
};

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

/** The line of what `accountId` makes on a seal for `on` (1 subrequest): 401 once either has ended. */
async function sealLine(
  access: { readonly env: Env; readonly rid: string },
  accountId: number,
  on: Lineage.Source,
): Promise<SignInD1.TokenLine> {
  const { tokens, from } = await CredentialClient.readLine(
    await accountAccess(access, accountId),
    { accountId },
    on,
  );
  return { account: accountId, tokens, from };
}

/** sealLine for a sign-in link `accountId` is making for `person`, whom their account keeps with it (1 subrequest). */
async function linkLine(
  access: { readonly env: Env; readonly rid: string },
  accountId: number,
  { madeWithId, webSession }: Lineage.Source,
  person: number,
): Promise<SignInD1.TokenLine> {
  const { tokens, from } = await CredentialClient.readLinkLine(
    await accountAccess(access, accountId),
    { accountId },
    { tokenId: madeWithId, webSession, accountId: person },
  );
  return { account: accountId, tokens, from };
}

/** The line of what's made in the browser whose cookie is `cookie` (1 subrequest): 401 once it's signed out. */
async function browserLine(
  access: { readonly env: Env },
  accountId: number,
  cookie: string,
): Promise<SignInD1.TokenLine> {
  const { tokens, from } = await CredentialClient.readSessionLine(
    { AccountDomain: access.env.AccountDomain, token: cookie },
    { accountId },
  );
  return { account: accountId, tokens, from };
}

/** What of `line` leaked, as its account says (1 subrequest). */
async function leakedOf(
  access: { readonly env: Env; readonly rid: string },
  { account, tokens, from }: SignInD1.TokenLine,
): Promise<ReadonlySet<string>> {
  const { ids } = await CredentialClient.askLeaked(
    await accountAccess(access, account),
    { accountId: account },
    { ids: [...tokens, ...from] },
  );
  return new Set(ids);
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
  const { stands } = await CredentialClient.linkStands(
    await accountAccess(access, link.created_by),
    { accountId: link.created_by },
    {
      madeAt: link.created_at,
      tokens: line?.tokens ?? [],
      from: line?.from ?? [],
    },
  );
  return stands;
}

export {
  browserLine,
  browserOf,
  leakedOf,
  linkLine,
  linkStands,
  sealLine,
  tokenOf,
};
