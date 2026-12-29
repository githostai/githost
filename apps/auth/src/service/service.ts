// auth's service scope: the routes its Worker serves itself, with no Domain entered (backend-service).
// Two kinds:
// - **Public:** the credential endpoints a browser, a provider, an OAuth client or Stripe reaches,
//   on the apex by Cloudflare route (routes.ts PUBLIC_PATTERNS and PUBLIC_ROUTES). auth renders no
//   HTML: each answers a redirect or JSON, and sets or clears the session cookie itself.
// - **Typed:** JSON routes under /service, which no public pattern takes, called by the fronts
//   through auth's client with service claims naming the issuer, the purpose and the principal.
//
// This file holds the typed routes' wire types and the error codes the public ones redirect with.
import type { StuckRow } from "@githost/directory/stuck";
import type { StuckTold } from "@githost/lib/stuck-words";
import type * as PlanConfig from "@githost/lib/plan-config";

/** The sign-in providers auth may be configured with. */
type ServiceProvider = "github" | "google" | "oidc";

/** Who may join: anyone, people at the listed email domains, or only the invited. */
type ServiceJoinMode = "open" | "domains" | "invite";

/**
 * The codes auth's sign-in endpoints put in `/signin?error=<code>`. web says each as a sentence a
 * person can act on, and its test fails on a code it has no sentence for.
 */
const SIGNIN_ERRORS = [
  /** The flow state expired, or the sign-in didn't start in this browser. */
  "state",
  /** The person canceled at the provider. */
  "denied",
  /** The provider couldn't be reached, or answered unexpectedly. */
  "provider",
  /** The provider refused the code (used already, perhaps). */
  "code",
  /** The provider's ID token didn't verify. */
  "token",
  /** The ID token's nonce wasn't this sign-in's. */
  "nonce",
  /** The sign-in took too long. */
  "expired",
  /** That provider isn't configured on this instance. */
  "disabled",
  /** The sign-in didn't start on this site. */
  "cross_site",
  /** The account can't sign in (revoked or retired). */
  "account",
  /** The identity is already linked to this account. */
  "linked",
  /** The session changed while linking. */
  "session",
  /** The identity is linked to another account. */
  "linked_other",
  /** The account has as many identities as it may. */
  "linked_full",
  /** The account is a stand-in, which nobody signs in as. */
  "stand_in",
  /** Shed: too many attempts from this address. */
  "busy",
  /** The sign-in started at another address for this instance than its public one. */
  "host",
  /** The sign-in link expired, was used already, or was replaced or revoked. */
  "link",
  /** Whether the sign-in link still works couldn't be asked just now: nothing was used up. */
  "later",
  /** The way to sign in was added from something that leaked, so it's paused until its person keeps it. */
  "paused",
  /** An agent's browser sign-in code was wrong, used, or expired (browser-signin.ts). */
  "agent_code",
] as const;
type ServiceSignInError = (typeof SIGNIN_ERRORS)[number];

/** The codes POST /signin/join puts in `/join?error=<code>`. */
const JOIN_ERRORS = [
  /** The login is taken. */
  "taken",
  /** The login isn't a valid one, or is reserved. */
  "invalid",
  /** The pending sign-in expired: start again. */
  "state",
  /** Shed. */
  "busy",
] as const;
type ServiceJoinError = (typeof JOIN_ERRORS)[number];

/** Why auth refused someone new, in `/join/refused?reason=<reason>`. */
const JOIN_REFUSALS = [
  /** The instance admits only the invited, and they weren't. */
  "invite",
  /** None of their verified addresses is at a domain the instance admits. */
  "domain",
  /** The instance asks for a verified address, and the provider gave none. */
  "email_unverified",
  /** Another person signs in with that address: sign in as them, and link this one. */
  "email_in_use",
] as const;
type ServiceJoinRefusal = (typeof JOIN_REFUSALS)[number];

/** POST /service/acceptance/agents: the acceptance interface's new agent (api's POST /acceptance/agents). */
interface ServiceAcceptanceAgentBody {
  readonly name: string;
}

/** The agent made, and its token, shown once. */
interface ServiceAcceptanceAgent {
  readonly name: string;
  readonly accountId: number;
  readonly token: string;
}

/** The codes POST /signin/claim puts in `/join/claim?error=<code>`. */
const CLAIM_ERRORS = [
  /** The claim code is wrong. */
  "code",
  /** Someone has claimed the instance already. */
  "claimed",
  /** Not signed in. */
  "session",
  /** Shed. */
  "busy",
] as const;
type ServiceClaimError = (typeof CLAIM_ERRORS)[number];

/** A plan as anyone may see it: never its Stripe ids. No subrequest: plans are configuration. */
type ServicePublicPlan = PlanConfig.PublicPlan;

/** A githost-runner version that a computer older than it is missing something of, and what, as plain text. */
interface ServiceRunnerMark {
  readonly version: string;
  readonly why: string;
}

/** The newest githost-runner this githost has heard of (githost#1177). */
interface ServiceRunnerRelease {
  readonly version: string;
  /** The last version that changed what an agent does; null where its release doesn't say. */
  readonly mends: ServiceRunnerMark | null;
  /** The last version nobody should stay behind; null when there has been none. */
  readonly needed: ServiceRunnerMark | null;
}

/** GET /signin/info: what the sign-in page shows, to anyone. */
interface ServiceSignInInfo {
  readonly name: string;
  readonly join: ServiceJoinMode;
  readonly providers: readonly {
    readonly id: ServiceProvider;
    readonly name: string;
  }[];
  /** Whether the first-administrator claim is still open. */
  readonly claimOpen: boolean;
  /** The instance's plans as a signed-out visitor sees them; null when it has none. */
  readonly plans: readonly ServicePublicPlan[] | null;
  /** Whether billing (Stripe) is configured. */
  readonly billing: boolean;
  /** Whether this githost runs agents on machines of its own, whose time each account's month counts. */
  readonly machines: boolean;
  /** The newest githost-runner; null before one has been heard of, or where this githost doesn't look. */
  readonly runner: ServiceRunnerRelease | null;
}

/** GET /signin/settings and PUT's body: the join policy (administrators only). */
interface ServiceSignInPolicy {
  readonly join: ServiceJoinMode;
  /** Allowed email domains (mode "domains"), lowercased, without "@". */
  readonly domains: readonly string[];
  /** Mode "open": only people whose provider verified an email address. */
  readonly verifiedEmail: boolean;
}

/** PUT /signin/settings' body: the join policy; an omitted verifiedEmail keeps the current one. */
interface ServiceSignInPolicyChange {
  readonly join: ServiceJoinMode;
  readonly domains: readonly string[];
  readonly verifiedEmail?: boolean;
}

/** GET /signin/settings: the policy, the instance's name, its invites and who claimed it. */
interface ServiceSignInSettings extends ServiceSignInPolicy {
  readonly name: string;
  readonly claimed: { readonly accountId: number; readonly at: number } | null;
  readonly invites: readonly ServiceInvite[];
  readonly providers: readonly {
    readonly id: ServiceProvider;
    readonly name: string;
  }[];
}

/** An invitation to join, by email. */
interface ServiceInvite {
  /** Lowercased. */
  readonly email: string;
  readonly invitedBy: number;
  readonly createdAt: number;
  readonly usedBy: number | null;
  readonly usedAt: number | null;
}

/** POST /signin/invites. */
interface ServiceInviteBody {
  readonly email: string;
}

/** POST /signin/links: a one-time sign-in link for an existing person, lasting `hours` (1 to 168; a day by default). */
interface ServiceSignInLinkBody {
  readonly login: string;
  readonly hours: number;
}

/** The link, shown once: only its code's hash is kept. */
interface ServiceSignInLink {
  readonly login: string;
  readonly url: string;
  /** ISO 8601. */
  readonly expiresAt: string;
}

/** PUT /signin/instance. */
interface ServiceInstanceName {
  readonly name: string;
}

/** A release this githost doesn't have. */
interface ServiceNewerRelease {
  readonly version: string;
  /** The day it was published, "2027-01-31". */
  readonly date: string;
  /** What it changes for whoever runs a githost, in a sentence. Plain text. */
  readonly changes: string;
  /** What to do before updating to it, in a sentence, as plain text; null when nothing. */
  readonly before: string | null;
  /** The first release with the security fault it fixes ("" where that isn't known); null when it fixes none. */
  readonly securitySince: string | null;
  /** That fault is in the version this githost runs. */
  readonly urgent: boolean;
}

/** GET /version: which version this githost runs, and what it has heard of newer ones. */
interface ServiceInstanceVersion {
  /** The commit it was deployed from; null where the upload doesn't say. */
  readonly commit: string | null;
  readonly deployedAt: number | null;
  /** The newest release this build includes; null before the first. */
  readonly release: string | null;
  /** Whether it is that release, and not a later commit. */
  readonly exact: boolean;
  /** Whether it reads the list of releases from GitHub about once a day. */
  readonly reading: boolean;
  /** When it last read it; null: never. */
  readonly heardAt: number | null;
  /** Newest first. */
  readonly newer: readonly ServiceNewerRelease[];
  /** The worst that a step that's stuck in it may mean to people; null while none is. */
  readonly stuck: StuckTold | null;
}

/** A step that's stuck, as administrators see it: whose it is, unless that would say somebody has a codespace. */
interface ServiceStuckStep extends Omit<StuckRow, "number"> {
  readonly number: number | null;
}

/** GET /stuck: the steps that must not be lost and have failed for half an hour or more (githost#854). */
interface ServiceStuck {
  /** The longest first, at most STUCK_MAX. */
  readonly steps: readonly ServiceStuckStep[];
}

/** PUT /version. */
interface ServiceInstanceVersionChange {
  readonly reading: boolean;
}

/**
 * How a way to sign in stands: `paused`, what it was added from leaked, so it lets nobody in until its person keeps
 * it; `leaked`, the same, but it still works, as they have no other that isn't in question.
 */
type ServiceIdentityStanding = "good" | "paused" | "leaked";

/** A person's linked external identity. */
interface ServiceIdentity {
  readonly provider: ServiceProvider;
  /** The OIDC issuer, or GitHub's web origin: a subject is unique only per issuer. */
  readonly issuer: string;
  readonly subject: string;
  readonly email: string | null;
  readonly createdAt: number;
  readonly lastUsedAt: number | null;
  readonly standing: ServiceIdentityStanding;
  /** Who made what it was linked from: the person themselves, or an administrator, with a sign-in link. */
  readonly linkedBy: "person" | "administrator";
}

/** GET /signin/identities: the signed-in person's linked identities. */
interface ServiceIdentityList {
  readonly identities: readonly ServiceIdentity[];
}

/**
 * POST /accounts: a new person or organization (an owned agent is made at its owner, POST /agents).
 * auth claims the login and id in the directory, then constructs the Account, which constructs its
 * Tenant. For an organization, `for` (the creator, from the claims) becomes its first owner.
 */
interface ServiceAccountCreateBody {
  readonly login: string;
  readonly type: "User" | "Organization";
  readonly name: string;
  /** The profile's bio (an organization's description) from the start; "" when absent. */
  readonly bio?: string | undefined;
  /**
   * An organization made with no owner (a site administrator's only, who
   * adds its owners after it); otherwise the creator is its first owner.
   */
  readonly ownerless?: boolean | undefined;
  /** A person nobody signs in as, whom the site's administrators act as (githost#747): a site administrator's only. */
  readonly standIn?: boolean | undefined;
}

/** POST /accounts' answer. */
interface ServiceAccountCreated {
  readonly accountId: number;
  readonly login: string;
}

/** GET /oauth/request: what the consent page shows for an authorization request web holds. */
interface ServiceOAuthRequest {
  readonly clientId: string;
  /** The client's name, as its metadata document gives it, shortened for display. */
  readonly clientName: string;
  readonly redirectUri: string;
  readonly scopes: readonly string[];
  /** The resource the token will be for (the MCP endpoint). */
  readonly resource: string;
}

/** POST /oauth/consent: the signed-in person approves or denies a request. */
interface ServiceOAuthConsent {
  /** The request, as /oauth/authorize handed it to the consent page. */
  readonly request: string;
  readonly approve: boolean;
}

/** POST /oauth/consent's answer: where to send the browser (the client's redirect, with a code or an error). */
interface ServiceOAuthRedirect {
  readonly location: string;
}

/** A client the person has authorized (GET /connections). */
interface ServiceConnection {
  readonly id: string;
  readonly clientId: string;
  readonly clientName: string;
  /** Where the client's browser returns: "returning to <host>". */
  readonly redirectUri: string;
  readonly scopes: readonly string[];
  readonly createdAt: number;
  readonly lastUsedAt: number | null;
  /** When it ends unless used again first: the idle limit, or the grant's own end if sooner. */
  readonly endsAt: number;
}

/** GET /connections. */
interface ServiceConnectionList {
  readonly connections: readonly ServiceConnection[];
}

export type {
  ServiceProvider as Provider,
  ServiceJoinMode as JoinMode,
  ServiceAcceptanceAgent as AcceptanceAgent,
  ServiceAcceptanceAgentBody as AcceptanceAgentBody,
  ServiceSignInInfo as SignInInfo,
  ServicePublicPlan as PublicPlan,
  ServiceSignInError as SignInError,
  ServiceJoinError as JoinError,
  ServiceClaimError as ClaimError,
  ServiceJoinRefusal as JoinRefusal,
  ServiceSignInPolicy as SignInPolicy,
  ServiceSignInPolicyChange as SignInPolicyChange,
  ServiceSignInSettings as SignInSettings,
  ServiceInvite as Invite,
  ServiceInviteBody as InviteBody,
  ServiceSignInLinkBody as SignInLinkBody,
  ServiceSignInLink as SignInLink,
  ServiceInstanceName as InstanceName,
  ServiceRunnerMark as RunnerMark,
  ServiceRunnerRelease as RunnerRelease,
  ServiceInstanceVersion as InstanceVersion,
  ServiceInstanceVersionChange as InstanceVersionChange,
  ServiceStuck as Stuck,
  ServiceNewerRelease as NewerRelease,
  ServiceIdentity as Identity,
  ServiceIdentityStanding as IdentityStanding,
  ServiceIdentityList as IdentityList,
  ServiceAccountCreateBody as AccountCreateBody,
  ServiceAccountCreated as AccountCreated,
  ServiceOAuthRequest as OAuthRequest,
  ServiceOAuthConsent as OAuthConsent,
  ServiceOAuthRedirect as OAuthRedirect,
  ServiceConnection as Connection,
  ServiceConnectionList as ConnectionList,
};
export { CLAIM_ERRORS, JOIN_ERRORS, JOIN_REFUSALS, SIGNIN_ERRORS };
