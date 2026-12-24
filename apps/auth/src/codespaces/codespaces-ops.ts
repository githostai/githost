// The codespaces aspect, at an account (the wiki's Secrets-variables-and-the-instance): auth decides
// who may read or change an account's Codespaces secrets, and signs the one claim the account's keys object
// (repo's `a<id>`) takes for them, for this account only. The secrets themselves are kept there, sealed to the
// engine; nothing here sees a value.
//
// Who may: the person itself, or an organization's owner, on a full credential (RunnerOps.requireRole
// "owner"): never an agent or a fine-grained token, since a user secret reaches every machine
// of the agents that person answers for, and an org's every agent of the org. Two names take more:
// - CLAUDE_CODE_OAUTH_TOKEN, a subscription's setup-token, and REMOTE_CONTROL_CREDENTIALS_JSON, a
//   subscriber's claude.ai sign-in, only from a site administrator: Anthropic's terms let only the
//   instance's own administrators keep a subscriber's credentials.
// - REMOTE_CONTROL_CREDENTIALS_JSON only at a person's own account: it's one person's sign-in.
import { HttpError } from "@githost/lib/http-error";
import * as SecretNames from "@githost/lib/secret-names";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as AuditActs from "../audit/audit-acts.ts";
import * as RunnerOps from "../runner/runner-ops.ts";
import { signService } from "../sign.ts";
import type { ClaimAnswer, ClaimBody } from "./codespaces.ts";

/** The names only a site administrator sets (lib's subscription rule). */
const SUBSCRIPTION_NAMES: readonly string[] = [
  ...SecretNames.SUBSCRIPTION_NAMES,
];
/** The login a person's Remote Control sessions hold: a person's own only. */
const LOGIN_NAME = SecretNames.LOGIN_NAME;

function parseClaim(body: unknown): ClaimBody {
  const get = (k: string): unknown =>
    typeof body === "object" && body !== null
      ? Reflect.get(body, k)
      : undefined;
  const name = get("name");
  const write = get("write");
  const what = get("for");
  if (what !== "codespaces" && what !== "actions" && what !== "variables")
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "for is codespaces, actions or variables",
    });
  if (typeof write !== "boolean")
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "write is true or false",
    });
  if (name !== undefined && typeof name !== "string")
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "name is a string",
    });
  return {
    for: what,
    write,
    ...(name === undefined ? {} : { name: name.toUpperCase() }),
  };
}

const refused = (message: string): HttpError =>
  new HttpError({ status: 403, type: "forbidden", message });

/** What each kind is called in a refusal, and who gets it, so an agent isn't asked to set it. */
const KINDS: Readonly<
  Record<ClaimBody["for"], { readonly named: string; readonly read: string }>
> = {
  codespaces: {
    named: "Codespaces secrets",
    read: "an agent's machine gets them",
  },
  actions: {
    named: "Organization Actions secrets",
    read: "the organization's workflows read them",
  },
  variables: {
    named: "Organization variables",
    read: "the organization's workflows read them",
  },
};

/**
 * Who manages an account's Codespaces secrets, or an organization's Actions secrets or variables, said in their
 * words (RunnerOps.requireRole's refusals speak of runners): a person, on a full credential, for their own account
 * or an organization they own. An agent's machine gets them; an agent never sets them (keys-run). At an
 * organization a refusal says who can, so whoever is refused knows whom to ask (githost#638).
 */
async function requireManager(
  access: Account.ContextAccess,
  what: ClaimBody["for"],
): Promise<void> {
  const principal = AccountOps.principalOf(access);
  const { type } = access.context.entity;
  const { named, read } = KINDS[what];
  if (type === "Bot")
    throw refused(
      what === "codespaces"
        ? "An agent's account keeps no Codespaces secrets: its person's reach its machine"
        : `An agent's account keeps no ${named.toLowerCase()}`,
    );
  if (principal === undefined) throw refused(named + " are managed signed in");
  const whoCan =
    type === "Organization"
      ? `. An owner of ${access.context.entity.login} can change them`
      : "";
  if (principal.kind !== "user")
    throw refused(
      `${named} are managed by a person, not an agent: ${read}${whoCan}`,
    );
  if (type === "User" && !AccountOps.isSelf(access))
    throw refused(
      "A person's " + named.toLowerCase() + " are theirs alone to manage",
    );
  AccountOps.requireFullCredential(access);
  try {
    await RunnerOps.requireRole(access, "owner");
  } catch (error) {
    if (error instanceof HttpError && error.status === 403 && whoCan !== "")
      throw refused(
        `${named} are managed by the organization's owners${whoCan}`,
      );
    throw error;
  }
}

/** POST /codespaces/claim: may the caller do this to this account's secrets; if so, the claim to do it with. */
async function claim(
  access: Account.ContextAccess,
  body: ClaimBody,
): Promise<ClaimAnswer> {
  const { context } = access;
  await requireManager(access, body.for);
  if (body.write && body.name !== undefined) {
    // lib's one rule, at this account's own level: the login only at a person's, the subscription's two
    // names only from a site administrator.
    const needs = SecretNames.nameAt(
      body.name,
      "codespaces",
      context.entity.type === "User" ? "user" : "organization",
    );
    // A name the rest of the rule refuses is the keys object's to refuse as a value is set; here only the
    // account-level part of it.
    if ("refused" in needs) {
      if (body.name === LOGIN_NAME)
        throw new HttpError({
          status: 422,
          type: "validation",
          message: needs.refused,
        });
    } else if (needs.siteAdmin && !(await AccountOps.isSiteAdmin(access)))
      throw new HttpError({
        status: 403,
        type: "subscription-token",
        message: SecretNames.siteAdminOnly(body.name),
      });
  }
  return {
    token: await keysToken(access),
    actor: AuditActs.sentActorOf(access),
  };
}

/** auth's claim for this account's keys object, for whoever was found to have the standing. */
function keysToken(access: Account.ContextAccess): Promise<string> {
  const { context } = access;
  RunnerOps.requireLiveOwner(context);
  return signService({
    keys: context.env.SERVICE_KEYS,
    // A person's own account says so: the keys object holds every secret there "selected", as GitHub does.
    purpose: context.entity.type === "User" ? "codespaces-user" : "codespaces",
    aud: ["repo"],
    acting: { for: context.entity.accountId },
    rid: access.rid,
  });
}

/**
 * The claim to give this person's secrets to an agent as it's made (githost#159). A person needs what managing
 * their secrets needs (`asPerson`). An agent was found to make agents for them, and the keys object holds it to
 * the secrets it uses itself. Giving none takes no more than making the agent did. 422 at an organization, whose agents have none to choose.
 */
async function givingToken(
  access: Account.ContextAccess,
  asPerson: boolean,
): Promise<string> {
  if (access.context.entity.type !== "User")
    throw new HttpError({
      status: 422,
      type: "validation",
      message:
        "secrets: an organization's agent uses the secrets of the organization and of the repositories it works in, so there are none to choose",
    });
  if (!asPerson) return await keysToken(access);
  return (await claim(access, { for: "codespaces", write: true })).token;
}

export { LOGIN_NAME, SUBSCRIPTION_NAMES, claim, givingToken, parseClaim };
