// The audit log's types: who changed who may do what, through what, and the whole of it before and
// after (githost's wiki, How-the-audit-log-works).
//
// Each object that holds access keeps a log of its own (audit-sql.ts), because an entry is written
// in the transaction of the change or the change doesn't happen, and no transaction spans two
// objects. An entry is JSON text and is never changed. It holds ids, and what the access is, with
// its limits as they were given (branches, folders, a key's hosts). A name goes in audit_names, and
// free text (what something is for) and secrets go nowhere.
import type { AuditedCause } from "./causes.ts";
import { keepIdOf, type Claims, type OpenedClaims } from "./claims.ts";
import { reasonOf } from "./reason.ts";

/** Who acted, as their seal has it. `account`: known by id alone (a service acting for someone). */
interface AuditBy {
  readonly kind: "user" | "agent" | "connector" | "account";
  readonly id: number;
  /** An agent's owner, and its chain as it was then, creator first. */
  readonly owner: number | null;
  readonly chain: readonly number[];
}

/** The credential: a token by its id, never its value, and an agent's session. */
interface AuditThrough {
  readonly kind:
    | "signed-in"
    | "token"
    | "session"
    | "browser"
    | "connector"
    | "keep";
  /** A token's id; a connected app's connection; a keep's codespace, so what was kept of it can be found. */
  readonly id: string | null;
  readonly session: string | null;
}

/**
 * Why an authority change happened when nobody made it directly: the audited rows of the causes table
 * (causes.ts), by the same names, and the audit log's own.
 */
type AuditWhy =
  | AuditedCause
  /** It stood when recording began. */
  | "already-there"
  /** A person merged the pull request an agent gave to show its goal is done (githost#1038). */
  | "merged"
  /** A person asked for changes on the pull request an agent gave to show it. */
  | "changes-asked"
  /** A repository put back as it was at an earlier moment. */
  | "restored"
  /** Nobody who could act owned the organization, so a site administrator named an owner. */
  | "no-owner"
  /** An organization's first owner, with the organization. */
  | "organization-made"
  /** A repository's makers, with the repository. */
  | "repository-made"
  /** What a repository's making gave the agents above its maker, taken back (reach 0019). */
  | "chain-roles-removed"
  /** Roles an agent held through its grant or its maker, written as its own rows (reach 0022). */
  | "access-set"
  /**
   * A repository withdrawn from an agent above (docs/contributing/access.md cascade), or lowered there; `act`
   * is the withdrawal's.
   */
  | "withdrawn-above"
  /** What an agent another agent made was given of its maker's roles, at its making (docs/contributing/access.md). */
  | "made-by-agent"
  /** The roles an organization's agent was made with. Older entries: those its grant named, as that changed. */
  | "granted"
  | "repository-purged"
  /** An organization or an account removed for good, with the keys and secrets it kept. */
  | "account-purged"
  | "repository-transferred"
  /** An organization's time to be restored was over, and what it held went for good (githost#862). */
  | "organization-over"
  /** A deleted repository's window ended (`act` is the deletion's), or a deleted Project's. */
  | "window-ended"
  /** A person's codespace, asleep for as long as they keep one; it's deleted. */
  | "codespace-kept"
  /** A wiki following the repository it belongs to, whose own log says who changed it. */
  | "with-repository"
  /** A private fork, deleted, brought back or purged with the repository it was forked from (githost#628). */
  | "with-parent"
  | "key-deleted"
  /** An agent whose maker was shut out, and is gone. */
  | "maker-shut-out"
  /**
   * A token whose maker left the organization that owns the agent it was made for, or the stop of an
   * agent they headed there.
   */
  | "maker-left"
  | "maker-demoted"
  /** A step of starting a program, which its person pressed for (githost/program#191); the act is the press's. */
  | "program-started"
  /** A computer added with a person's token, ended as the token did (githost#549). */
  | "token-ended"
  /** A token made with a token or through a connected app, ended after it from the queue; `act` is that one's revoke. */
  | "maker-token-revoked"
  /** A stand-in's token whose maker no longer acts as a site administrator: not one now, or revoked (githost#747). */
  | "maker-not-admin"
  /** A computer whose adder may no longer add one there: they left, aren't an owner, or ended (githost#549). */
  | "adder-gone"
  /** A computer of an organization that was deleted; the deletion is the organization's own entry (githost#862). */
  | "org-deleted"
  /** The stop its maker's leaving put on an agent, lifted as an agent above it was adopted. */
  | "adopted-above"
  /** An agent above it was stopped with everyone under it, or started again with them; `act` is that press's. */
  | "stopped-above"
  | "started-above"
  /** A deleted team's memberships and grants, gone after it from the queue; `act` is the deletion's. */
  | "team-deleted"
  /** An agent its person brought, gone after the organization said no to them from the queue; `act` is the no's. */
  | "writers-said-no"
  /** A role on a deleted repository of somebody who was blocked, gone after it from the queue; `act` is the block's. */
  | "blocked"
  /** An invitation of an account a site administrator removed, which nobody had ever used (githost#320). */
  | "account-removed"
  /** A retired agent, leaving an organization's members, or a Project's collaborators. */
  | "agent-retired"
  /** A Project's named role of somebody who left its organization. */
  | "member-left"
  /** A revoked or retired agent's role on the repositories it made, taken back. */
  | "agent-ended"
  | "revoked-above"
  /** An agent's reports passed up to its creator, because it was stopped; `act` is the stop's. */
  | "supervisor-stopped"
  /** An agent handed by its creator to another of that one's agents; `act` is the reassign's. */
  | "reassigned"
  /**
   * Money that moved from another budget, landed here on auth's word: `by` is who moved it, as its
   * Ledger row keeps them, with no credential, which the Ledger doesn't keep (githost#732).
   */
  | "budget-moved"
  /** An agent's start undone (its runner refused it): the stop it lifted stands again. */
  | "start-undone"
  /** The instance's first administrator, by the claim code its setup printed; nobody signed in gave it. */
  | "instance-claimed"
  /** An app gave its own connection back (RFC 7009). */
  | "app-gave-back"
  /** An app's one-use code or refresh token came a second time, so someone else may have it. */
  | "credential-reused"
  /** What somebody did with an administrator's sign-in link; `act` is the link's. */
  | "sign-in-link"
  /** A person's first way to sign in, as they joined. */
  | "joined"
  /** Made while githost was being upgraded, by the version before, which didn't say who. */
  | "during-upgrade"
  /** A credential was found somewhere public. */
  | "credential-leaked"
  /** A Project's creator, its admin as the Project was made (GitHub's rule, githost#133). */
  | "project-made"
  /** A Project made before its creator was its admin: the creator made its admin since (githost#133). */
  | "project-creator";

/**
 * What an act followed from, when nobody did it directly: the act, where it's known, and a short
 * fixed word.
 */
interface AuditFrom {
  readonly act: string | null;
  readonly why: AuditWhy;
}

/** One press, whatever it changed: what every entry it makes begins with. */
interface AuditAct {
  readonly v: 1;
  /** Its id, which travels with the work it causes in other objects. */
  readonly act: string;
  readonly at: number;
  /** Null: nobody (a date passed, a repository's purge). */
  readonly by: AuditBy | null;
  /** They acted as a site administrator. */
  readonly admin: boolean;
  readonly through: AuditThrough | null;
  readonly from: AuditFrom | null;
}

/** An act as it goes with the work it causes in another object, whose entries carry it. */
type AuditCause = Pick<AuditAct, "act" | "by" | "admin" | "through"> & {
  /** Why, in a site administrator's words, for an act they make as one: kept beside its entries, never in them. */
  readonly reason?: string | undefined;
};

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const BY_KINDS: readonly AuditBy["kind"][] = [
  "user",
  "agent",
  "connector",
  "account",
];
const THROUGH_KINDS: readonly AuditThrough["kind"][] = [
  "signed-in",
  "token",
  "session",
  "browser",
  "connector",
  "keep",
];
const isId = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v);
const textOrNull = (v: unknown): string | null =>
  typeof v === "string" ? v : null;

/** Who acted, as another object sent it: only the fields an AuditBy has, so nothing else reaches an entry. */
function parseBy(v: unknown): AuditBy | null {
  if (!isRecord(v) || !isId(v["id"])) return null;
  const kind = BY_KINDS.find((k) => k === v["kind"]);
  const chain = v["chain"];
  if (kind === undefined || !Array.isArray(chain) || !chain.every(isId))
    return null;
  const owner = v["owner"];
  return { kind, id: v["id"], owner: isId(owner) ? owner : null, chain };
}

function parseThrough(v: unknown): AuditThrough | null {
  if (!isRecord(v)) return null;
  const kind = THROUGH_KINDS.find((k) => k === v["kind"]);
  return kind === undefined
    ? null
    : { kind, id: textOrNull(v["id"]), session: textOrNull(v["session"]) };
}

/**
 * An actor as another object sent it (Keys' writes carry the caller's): who, through what, their login.
 * `by` null when it names nobody this version can read.
 */
function parseActor(v: unknown): AuditActor | null {
  if (!isRecord(v)) return null;
  const login = v["login"];
  return {
    by: parseBy(v["by"]),
    through: parseThrough(v["through"]),
    login: typeof login === "string" ? login : null,
  };
}

/** A cause as another object sent it; null for one this version can't read, which names nobody. */
function parseCause(v: unknown): AuditCause | null {
  if (!isRecord(v) || typeof v["act"] !== "string") return null;
  return {
    act: v["act"],
    by: parseBy(v["by"]),
    admin: v["admin"] === true,
    through: parseThrough(v["through"]),
    ...(typeof v["reason"] === "string"
      ? { reason: reasonOf(v["reason"]) }
      : {}),
  };
}

type AuditWhat =
  /** The repository itself: made (whose, and who could see it then), deleted, restored, purged. */
  | "repository"
  /**
   * A repository or an account a site administrator put back as it was at an earlier moment, `on` it: `{wasAt}`, that
   * moment (epoch ms), or null where they gave a bookmark. In its owner's Tenant alone, written before it happens:
   * what goes back takes its own log with it.
   */
  | "restore"
  /** An account itself: made, revoked, retired or restored, at its own object; or removed, never used, in the log of the site administrator who removed it. */
  | "account"
  | "role"
  | "shut-out"
  /**
   * The agents below one whose role was taken or lowered, as one page of its cascade took theirs (githost#686):
   * `who` the agent above, `on` the repository, or the owner's account for all of its repositories; `before`
   * `{accounts}`, every agent the page reached; `after` null, or `{role, accounts}` where they were lowered to it.
   * One entry a page, in place of one for each row it took and each agent it kept out.
   */
  | "role-below"
  | "member"
  | "base-role"
  | "team"
  | "team-member"
  | "invitation"
  | "grant"
  /** Whether an agent may make and start agents (githost#530). */
  | "may-start"
  | "token"
  /** The key itself: saved, pasted again (its version), where it may go, deleted. */
  | "key"
  /** Who may use a key. */
  | "key-use"
  /**
   * A secret that machines or workflows get (`for`: `codespaces` or `actions`), `on` the repository or the account
   * it's kept at: its name, its version (or `updatedAt`), and which repositories and agents get it, by rule. Its
   * name is in the entry, not in audit_names, since it has no other id: whoever names one after something
   * private puts that here. Never its value.
   */
  | "secret"
  /**
   * A variable of an environment's, `on` its repository: its `name`, its `environment` and its `updatedAt`. It isn't
   * secret, but its value is never here: what a deployment is given decides where it goes, so who changed it is.
   */
  | "variable"
  /** A repository, or a person's agent, a secret is selected for (`name`, `for`), given or taken away. */
  | "secret-use"
  /**
   * The repository's mods, `on` it: the mod that landed (`name`, its file; `file`, its blob), what they may do (and whether it
   * `declared` that, or gets the default), the agents they start, and the commit and pull request it came by. By whoever landed it, since they answer for what its hooks do.
   */
  | "mods"
  /** Somebody who may start agents on a computer, `on` it (`name`, what it was called then). */
  | "computer-use"
  /** A computer offered to a repository's workflows, `who` the workflows, `on` the computer. */
  | "computer-workflows"
  /** Whether the owner's other repositories may call this one's workflows (githost#578), `on` it: `{allowed}`. */
  | "workflow-calls"
  /** A workflow turned off or on by somebody, `on` its repository: its file's `path`, and the `state` it's in. */
  | "workflow"
  /** Who may use codespaces on an organization's private repositories: its setting (everyone), or one person chosen. */
  | "codespaces"
  /** Whether people who write to an organization's private repositories may bring their own agents there (githost#648): its setting (everyone). */
  | "writers-bring"
  /** A person or agent blocked by an account or organization (githost#363), `who` them, `on` whoever blocked: `{blocked: true}`. */
  | "block"
  /**
   * A person's codespace on an organization's repository, stopped by one of its owners. In the organization's log, `on` the
   * repository: `{op: "stop", codespace}`, the number they know it by. In the person's, `on` the computer: `{op: "stop", org}`.
   */
  | "codespace"
  /**
   * A computer itself, `on` it by its runner id, with the `name` it had then: added (`after`: `{name, kind, createdBy, madeWith}`, the id of the person's own
   * full-access token it was added with, null when they were signed in), and removed (`before`, with
   * `removedAs`: `owner`, `self`, or what ended it: `token` or `adder`). Never a token's value (githost#549).
   * Its new name on githost is a `computer-name`.
   * One used with Claude Code (`kind: "used"`, `on` it by its machine id) is only ever taken off its person's list.
   */
  | "computer"
  /** What a computer's owner calls it on githost, `on` it: `{name}` before and after (githost#928). */
  | "computer-name"
  /** Whoever added a computer had it update its githost-runner, `on` it, with its `name` (githost#1177). */
  | "computer-update"
  /** Whether a computer keeps its githost-runner up to date by itself, `on` it, with its `name`: after, on; before, off (githost#1182). */
  | "computer-keep-updated"
  /** githost offered a computer that keeps itself up to date a version, `on` it, with its `name` and the `version`; `who`, whoever turned that on (githost#1182). */
  | "computer-offered-update"
  | "rule"
  /** A rule skipped: a push or merge the branch's rule would refuse, let through because whoever made it may bypass the rule. */
  | "bypass"
  | "webhook"
  | "visibility"
  | "owner"
  /** An agent itself, `on` it: made (whose, its grant), retired, revoked, restored, renewed. */
  | "agent"
  /** An agent's stop: its mark as it stood (who, as what, when), null when none stands. Never the why. */
  | "stop"
  /** An agent's budget: what it may spend (`allotted`, micro-dollars), as it stood. */
  | "funds"
  /** An agent's creator, who answers for it: reassigned, or passed up when its creator stopped. */
  | "creator"
  /** That an agent's goal was set (its version); the words are kept apart, where they can be taken out. */
  | "goal"
  /** The model and effort chosen for an agent's next session, as they stood; null where nobody chose. */
  | "model"
  /**
   * Someone in an agent's machine (program#394), `on` the agent, by them: `{op}` is `open` (arriving at its
   * files), `shell` (a shell opened), `closed` (a shell ended), `take` (a file or folder taken out), `put`
   * (a file put in) or `change` (one saved, moved or deleted, or a folder made). Never a
   * path, which could hold a secret: what was done, and when, so the agent's next reader knows someone was
   * in there and can tell their acts, done with the agent's own token, from the agent's.
   */
  | "machine"
  /**
   * A push protection bypass taken (GitHub's push-protection-bypasses), `on` the repository, by the pusher whose
   * push was refused: its placeholder, reason, the commit the token was found in, and until when. Never the token.
   */
  | "push-protection-bypass"
  /**
   * An issue brought in from elsewhere, or one more commit of its history, `on` the
   * repository: the issue's number, the commit taken, the identity mapping relied on (its commit, and
   * the account that committed it), and how many parts were credited each way. A write of history, not
   * of access, written so whoever reads an imported issue can tell who brought it in and on whose word
   * its authors are named.
   */
  | "import"
  /**
   * A GitHub repository's issues being copied here, `on` the repository, by whoever began it or had it go on:
   * the repository on GitHub (`from`). A write of history, not of access: the issues name people on GitHub,
   * whom githost doesn't know, and this says which account here answers for bringing their words in.
   */
  | "github-import"
  /**
   * A workflow run deleted, `on` the repository: its id, workflow, number, commit and conclusion. A
   * write of history, not of access, written since the run and its logs are gone with it.
   */
  | "run"
  /**
   * An issue deleted, restored or purged (githost#551), `on` the repository: its number, and whether
   * it's deleted and until when it can be restored, before and after. Never its title or text. A
   * write of history, not of access: an agent may delete an issue, and this says who did.
   */
  | "issue"
  /**
   * A Project deleted, restored or deleted for good (githost#885), `on` it: `{deleted}` before and after, null after for
   * good. Never its title. A write of history, not of access: an agent may delete a Project, and this says who did.
   */
  | "project"
  /**
   * A sign-in, `on` the account: the web session it opened, and the token that opened it if one did.
   * And a web sign-in link a person's full personal token made for them, `on` their account (`link:
   * "made"`, when it expires), and its use (`link: "used"`, the web session it opened). Names the
   * token by its id, never the link or its code.
   */
  | "sign-in"
  /**
   * A way a person signs in, `on` their account: its provider and issuer, and the identity there by a
   * digest (`identity`), since what a provider sends for it can be an email address. The email is that id's
   * name, in audit_names. An administrator's sign-in link is a `sign-in`: made, then revoked or used.
   */
  | "sign-in-method"
  /** Whether a person administers the instance, `on` their account: `{siteAdmin: true}`, or null. */
  | "site-admin"
  /**
   * An app a person connected, `on` their account: the connection's id (`app`), its metadata document's
   * URL (`client`), its scope, what it may reach (`resource`) and when it ends at the latest. Never the name
   * it gave itself. One that runs out writes nothing, as a token's end does.
   */
  | "app";

/** Whose access it is. `everyone` in the organization `id`. */
interface AuditWho {
  /**
   * `workflows`: a repository's CI workflows, by the repository's keys scope (`r12`), given a key. `mirror`:
   * its mirror (githost's own push of it to GitHub), by the same scope, given a key. `repository`: one a
   * secret is selected for.
   */
  readonly kind:
    | "account"
    | "team"
    | "everyone"
    | "workflows"
    | "mirror"
    | "repository";
  readonly id: number | string;
}

/** What the access is to. `account`: an account's own reach, as a token of its carries it. */
interface AuditOn {
  readonly kind:
    | "repository"
    | "organization"
    | "team"
    | "key"
    | "computer"
    | "account"
    | "agent"
    /** A Project, by its id: who holds a role on it (its collaborators). */
    | "project";
  readonly id: number | string;
}

/** The whole of what stood, not the part that moved. Never a secret, a name or free text. */
type AuditState = Readonly<Record<string, unknown>>;

interface AuditDef {
  readonly what: AuditWhat;
  readonly who: AuditWho | null;
  readonly on: AuditOn;
  /** Null: it was given. */
  readonly before: AuditState | null;
  /** Null: it was taken away. */
  readonly after: AuditState | null;
}

/** An entry as stored. */
type AuditEntry = AuditAct & AuditDef;

/**
 * What a name in audit_names names. `sign-in`: an identity's email, by the identity's digest. `reason`: not a
 * name but why a site administrator stepped in, in their words, by the act's id (githost#766).
 */
type AuditNamed =
  | "account"
  | "repository"
  | "team"
  | "token"
  | "key"
  | "sign-in"
  | "reason";

/** A copy on its way to a Tenant: the entry's text as it was written, and its seq here. */
interface AuditCopy {
  readonly seq: number;
  readonly home: number;
  readonly entry: string;
  /** What the accounts in it were called then, as far as this object knows. */
  readonly names: readonly AuditNamedAccount[];
  /** An Account's: the email of the identity in it, by its digest. Absent when it names none. */
  readonly signIn?: AuditNamedSignIn | undefined;
  /** A keys object's: what the key it's on is called, by the id it has everywhere (`r12.3`). Absent when it's on none. */
  readonly key?: AuditNamedKey | undefined;
  /** Why a site administrator made the change, where they said. */
  readonly reason?: string | undefined;
}

/** What an object sends a Tenant (`POST /audit/copies`): `origin`, its own name, as `r7`. */
interface AuditCopiesBody {
  readonly origin: string;
  readonly copies: readonly Omit<AuditCopy, "home">[];
}

/** An identity's email, by the identity's digest. */
interface AuditNamedSignIn {
  readonly id: string;
  readonly name: string;
}

/** A saved key's name, by its id. */
interface AuditNamedKey {
  readonly id: string;
  readonly name: string;
}

interface AuditNamedAccount {
  readonly id: number;
  readonly name: string;
}

/**
 * An entry as a reader is given it: where it was written (`origin`, as `r7`; null for this object's
 * own), the entry, and what the accounts and the repository it names were called then, as far as
 * this object knows.
 */
interface AuditListed {
  readonly seq: number;
  readonly origin: string | null;
  readonly entry: AuditEntry;
  readonly names: readonly AuditNamedAccount[];
  /** The accounts it names that were deleted, by id: their names went with them, so `names` hasn't them. */
  readonly deleted: readonly number[];
  /** The teams it names (as `who` or `on`), by slug: as they were then where that's known, else as now. */
  readonly teams: readonly AuditNamedAccount[];
  /** The Project it's `on`, by its title as now: the Tenant reads it from the directory (none when it's gone). */
  readonly projects: readonly AuditNamedAccount[];
  /**
   * The repository it's on, the one a secret is selected for (`who`), or the one whose key it's on, by name; null
   * when it names none, or its name isn't known.
   */
  readonly repository: string | null;
  /** What the key it's on is called; null when it's on none, or its name isn't known here. */
  readonly key: string | null;
  /** The email of the way to sign in it's about; null when it's about none, or that's not known. */
  readonly signIn: string | null;
  /** Why a site administrator made the change, in their words; null when they gave no reason, or none made it. */
  readonly reason: string | null;
}

/** A page of entries, newest first: `next` is the seq to read on before, null at the start. */
interface AuditPage {
  readonly entries: readonly AuditListed[];
  readonly next: number | null;
}

/** What the claims say about who acts, and their login now (for audit_names). */
interface AuditActor {
  readonly by: AuditBy | null;
  readonly through: AuditThrough | null;
  readonly login: string | null;
  /** How the caller was let in, where the object that acts keeps it. It stays there: no other object is told it. */
  readonly admitted?: Admitted | undefined;
}

/** How a request's caller was let in: noted by the check that did it, and read as the act is written. */
interface Admitted {
  /** Nothing but administering the site let them in (githost#766). */
  onlyAsAdmin: boolean;
  /** Why they did it, in their words, as the front passed it on. */
  reason: string | undefined;
}

const NOBODY: AuditActor = { by: null, through: null, login: null };

/** Who `opened` says is acting: actorOfClaims for its claims. */
const actorOf = (opened: OpenedClaims | undefined): AuditActor =>
  actorOfClaims(opened?.claims);

/** Who `outer` says is acting: a principal's seal, one nested in a service's claim, or a bare id. */
function actorOfClaims(outer: Claims | undefined): AuditActor {
  if (outer?.kind === "service" && outer.acting.kind === "for")
    return {
      ...NOBODY,
      by: { kind: "account", id: outer.acting.id, owner: null, chain: [] },
    };
  const c =
    outer?.kind === "service" && outer.acting.kind === "on"
      ? outer.acting.claims
      : outer;
  if (c === undefined || (c.kind !== "user" && c.kind !== "agent"))
    return NOBODY;
  return {
    by: { kind: c.kind, id: c.id, owner: c.owner, chain: c.chain },
    through: {
      kind: c.credential.kind,
      id:
        c.credential.kind === "token"
          ? c.credential.id
          : c.credential.kind === "keep"
            ? keepIdOf(c.credential)
            : c.credential.kind === "connector"
              ? (c.credential.connection ?? null)
              : null,
      session: c.session,
    },
    login: c.login,
  };
}

/** A new act by whoever `outer` says is acting, for work that begins in another object. */
function causeOf(outer: Claims | undefined, admin = false): AuditCause {
  const { by, through } = actorOfClaims(outer);
  return { act: crypto.randomUUID(), by, admin, through };
}

export type {
  AuditBy as By,
  AuditThrough as Through,
  AuditFrom as From,
  AuditWhy as Why,
  AuditAct as Act,
  AuditCause as Cause,
  AuditWhat as What,
  AuditWho as Who,
  AuditOn as On,
  AuditState as State,
  AuditDef as Def,
  AuditEntry as Entry,
  AuditNamed as Named,
  AuditActor as Actor,
  Admitted,
  AuditCopy as Copy,
  AuditCopiesBody as CopiesBody,
  AuditNamedAccount as NamedAccount,
  AuditNamedSignIn as NamedSignIn,
  AuditNamedKey as NamedKey,
  AuditListed as Listed,
  AuditPage as Page,
};

export { NOBODY, actorOf, actorOfClaims, causeOf, parseActor, parseCause };
