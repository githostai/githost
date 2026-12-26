// The keys Domain's types: the keys people save for a repository (later, for an account), where each may
// go, and which agents may use it (the wiki's Secrets-variables-and-the-instance). An agent gets
// the use of a key and never the key. One object for each repository that has keys, `r<repoId>`, apart
// from the repository's own, so a program's requests never wait behind a push.
import type {
  SqlStorage,
  DurableObjectStorage,
} from "@cloudflare/workers-types";
import type * as KeyPlace from "@githost/lib/key-place";
import type * as KnownKeys from "@githost/lib/known-keys";
import type * as Audit from "@githost/lib/audit";
import type * as Inbound from "@githost/lib/inbound";
import type { OpenedClaims } from "@githost/lib/claims";
import type { Env } from "../cloudflare.ts";
import type * as Inbox from "../inbox/inbox.ts";
import type * as Reach from "../tenant/reach/reach.ts";
import type { Shared } from "./shared.ts";

/**
 * Most keys one repository keeps, as GitHub's secrets. With MAX_USERS it bounds the largest single
 * requests githost has: a transfer (PUT /owner) and a purge (DELETE /) take every key and giving in one
 * transaction, about 100,000 rows each at these caps (keys-routes.ts). Raise either and those reach the
 * request's CPU limit first: move them to pages from the object's queue before you do.
 */
const MAX_KEYS = 100;
/** Most agents one key is given to. Bounds a transfer and a purge with MAX_KEYS (above). */
const MAX_USERS = 100;
/** A key's value, at most, in characters: it travels in one header. */
const MAX_VALUE = 8 * 1024;
/** Most keys one agent is told of as it starts. */
const MAX_HELD = 32;
/** What a key is for, in a person's sentence: at most, in characters. */
const MAX_ABOUT = 200;
/** How many of a key's agents the list names; the key's own page has them all. */
const LISTED_USERS = 3;
/** Where requests on a person's Claude credential already go, by a way of their own: it's a Codespaces secret. */
const CLAUDE_HOST = "api.anthropic.com";

/**
 * A key's object: the repository that has it, or the person or organization that does (`a<id>`, beside its
 * Codespaces secrets). `actions`: an organization's Actions secrets (`o<id>`), which keeps no keys and is named
 * here only to be emptied.
 */
type KeysRef =
  | { readonly repoId: number }
  | { readonly accountId: number; readonly actions?: true };

/** Its object's name, which is also the first part of its keys' ids (lib's key-place.ts). */
const keysName = (ref: KeysRef): string =>
  "repoId" in ref
    ? "r" + String(ref.repoId)
    : (ref.actions === true ? "o" : "a") + String(ref.accountId);

/** Most repositories an organization's key is given to. */
const MAX_REPOS = 100;
/** Most of an organization's keys given to repositories that one `GET /given-repos` answers. */
const MAX_GIVEN_REPOS = 300;
/** Most homes the agents named in one save may have: a call to each. */
const MAX_SAVE_HOMES = 5;
/** Most repositories a start asks an organization about, to name the keys a goal there would bring. */
const MAX_AMONG = 8;
/** Most repositories said of where one agent used a key. */
const USED_IN = 3;

interface KeyRef {
  readonly number: number;
}

interface KeyDef extends KeyRef {
  readonly name: string;
  /** What it's for, as a person wrote it; "" when nobody did. */
  readonly about: string;
  /** Sealed to the engine: nothing in this Worker opens it. */
  readonly box: string;
  readonly place: KeyPlace.Place;
  readonly shape: KnownKeys.Shape;
  /** Whose value it is: the person or agent that saved it, or last gave its value again. */
  readonly savedBy: number;
  readonly savedAt: number;
  /**
   * An agent saved it: its home, its owner's Tenant, which keeps who is above it. Such a key is given only by
   * its saver, only to agents below it, never to workflows or the mirror; each use asks again that the user is
   * still below it. Null: a person saved it, and only people give it or give its value again.
   */
  readonly saverHome: number | null;
}

interface KeyVal extends KeyDef {
  readonly version: number;
  readonly changedBy: number;
  readonly changedAt: number;
  /**
   * A key restored from a backup: the key id its box was sealed under, in the repository the backup was
   * taken of (migrations/keys). Undefined for a key saved here.
   */
  readonly sealedAs: string | undefined;
}

interface UserRef extends KeyRef {
  readonly agentId: number;
  /**
   * 0: given by whoever may give the key (a person, or for a key an agent saved, that agent; `givenBy` says
   * who). Else the agent that passed its own use on, to an agent below it (keys-ops.ts pass).
   */
  readonly fromId: number;
}

interface UserVal extends UserRef {
  /** The agent's owner, whose Tenant holds its standing. */
  readonly ownerId: number;
  readonly givenBy: number;
  readonly givenAt: number;
  /** When the use ends; null: when it's taken away. */
  readonly until: number | null;
  readonly mayPassOn: boolean;
  /** As its view's. */
  readonly there: KeyThere | null;
}

/** An agent that may use a key, as its page shows it. */
interface UserView {
  readonly agentId: number;
  readonly ownerId: number;
  readonly fromId: number | null;
  readonly givenBy: number;
  readonly givenAt: number;
  readonly until: number | null;
  readonly mayPassOn: boolean;
  /** When it last sent a request with the key; null: never, or not in the record any more. */
  readonly lastUsedAt: number | null;
  /**
   * Where it was working as it used an account's key lately, each repository once, the latest first: at most
   * USED_IN of them. `at` is to the hour, but for the last use of all.
   */
  readonly usedIn: readonly UsedIn[];
  /** The nearer key of this name its last start chose instead, by id; null: none that it said. */
  readonly nearer: string | null;
  /** What became of it in the machine the agent was running in as it was given; null: nothing heard. */
  readonly there: KeyThere | null;
}

/** Whether a key given to an agent at work is set in its machine, as the machine said at `at`. */
interface KeyThere {
  readonly at: number;
  /** Null: it's set. */
  readonly notSet: Inbound.KeyNotSet | null;
}

/** A repository an agent was working in as it used a key, and when. */
interface UsedIn {
  readonly repoId: number;
  readonly at: number;
}

/** A repository an organization's key was given to: every agent that may write there has it, while it works there. */
interface RepoView {
  readonly repoId: number;
  readonly givenBy: number;
  readonly givenAt: number;
  readonly until: number | null;
}

/** Which agent last sent a request with a key, and the repository it was working in then (null: none). */
interface LastUse {
  readonly at: number;
  readonly agentId: number;
  readonly repoId: number | null;
}

/** A key given to a repository: whoever may write there has it while they work there. */
interface GivenRepo {
  readonly repoId: number;
  readonly number: number;
  readonly name: string;
  /** When it stops being theirs; null: until it's taken away. */
  readonly until: number | null;
}

/** `GET /given-repos`: an organization's keys given to repositories, without those that have run out. */
interface GivenRepos {
  /** By key, then repository: at most MAX_GIVEN_REPOS. */
  readonly given: readonly GivenRepo[];
  /** Whether there are others past those. */
  readonly more: boolean;
}

/** A key one agent was given, for a list of all it has: where it goes, and who gave it when. */
interface KeyGiven {
  /** The key's id. */
  readonly key: string;
  readonly number: number;
  readonly name: string;
  readonly hosts: readonly string[];
  readonly givenBy: number;
  readonly givenAt: number;
  readonly until: number | null;
  /** When the agent last sent a request with it; null: never, or not in the record any more. */
  readonly lastUsedAt: number | null;
}

/** A key as people see it: never the key, nor its box. */
interface KeyView {
  /** `r12.7`. */
  readonly id: string;
  readonly number: number;
  readonly name: string;
  readonly about: string;
  readonly where: KeyPlace.Place;
  /** Up with every change: a change names the one it was made from. */
  readonly version: number;
  readonly savedBy: number;
  /** Whether `savedBy` is a person or an agent (Def's saverHome): an agent's key is given only below it. */
  readonly savedByKind: SaverKind;
  readonly savedAt: number;
  /** Who last changed where it may go, or the key itself, and when. */
  readonly changedBy: number;
  readonly changedAt: number;
  /** When anyone last sent a request with it; null: never, or not in the record any more. */
  readonly lastUsedAt: number | null;
  readonly users: readonly UserView[];
  /** The repositories it was given to: an organization's key only. */
  readonly repositories: readonly RepoView[];
  /** The last request an agent sent with it; null: none, or not in the record any more. */
  readonly lastUse: LastUse | null;
  /** Given to the repository's workflows; null: no CI job may use it. */
  readonly workflows: WorkflowsView | null;
  /** Given to the repository's mirror; null: the mirror may not push with it. */
  readonly mirror: MirrorView | null;
  /** The last use of it that ended, whoever has it now; null: none has. */
  readonly taken: TakenView | null;
  /**
   * Came back with the repository from a backup and not saved again since (program#364): it opens only on
   * the githost it was saved on, so a person told so can save it again if its uses are refused.
   */
  readonly restored: boolean;
}

/**
 * A use that ended: an agent's, the workflows' or the mirror's, `by` whom (null: nobody, as when the repository changed hands,
 * `why`) and `at` when. From the audit log, which keeps it.
 */
interface TakenView {
  readonly who:
    | { readonly kind: "agent"; readonly id: number }
    | { readonly kind: "repository"; readonly id: number }
    | { readonly kind: "workflows" }
    | { readonly kind: "mirror" };
  readonly by: number | null;
  readonly at: number;
  readonly why: "repository-transferred" | null;
  /** Everyone whose use ended in that same act, `who` among them, each once; absent while an agent has the key. */
  readonly all?:
    | {
        readonly agents: readonly number[];
        readonly repositories: readonly number[];
      }
    | undefined;
}

/**
 * A key given to the repository's workflows: a trusted plan's CI job may use it, whatever branch its workflow
 * is on. A person gives it on purpose, as they give an agent its use.
 */
interface WorkflowsView {
  readonly givenBy: number;
  readonly givenAt: number;
  readonly until: number | null;
  /** When a job last sent a request with it; null: never, or not in the record any more. */
  readonly lastUsedAt: number | null;
}

/**
 * A key given to the repository's mirror: githost's own push of it to GitHub (mirror/) may use it, through the
 * engine's key door. A person gives it on purpose, as they give an agent its use; until it's taken away.
 */
interface MirrorView {
  readonly givenBy: number;
  readonly givenAt: number;
  /** When the mirror last sent a request with it; null: never, or not in the record any more. */
  readonly lastUsedAt: number | null;
}

/** Who saved a key, as people see it. */
type SaverKind = "person" | "agent";

/** A key in the list. */
interface KeyRow {
  readonly id: string;
  readonly number: number;
  readonly name: string;
  readonly about: string;
  readonly where: KeyPlace.Place;
  readonly savedBy: number;
  readonly savedByKind: SaverKind;
  /** As a key's view has it: a change by name names it. */
  readonly version: number;
  readonly lastUsedAt: number | null;
  /** The first LISTED_USERS it was given to, those that still have it before any whose time ran out. */
  readonly users: readonly UserView[];
  /** How many it was given to in all, and how many of those ran out of time (`until`). */
  readonly userCount: number;
  readonly endedCount: number;
  /** As a key's view has them: every one, at most MAX_REPOS. */
  readonly repositories: readonly RepoView[];
  readonly lastUse: LastUse | null;
  readonly workflows: WorkflowsView | null;
  readonly mirror: MirrorView | null;
}

/** GET /keys: every key here, by name. */
interface KeysAnswer {
  /** False on an instance that was given nothing to seal a key with: it can keep none. */
  readonly canSave: boolean;
  readonly keys: readonly KeyRow[];
}

/** Whose the repository is, as Repo holds it: with every write from there, and by itself at a transfer. */
interface KeysOwner {
  /** Its payer, whose Tenant says what an agent may do there. */
  readonly tenantId: number;
  /** How many times it has changed hands (Repo.Val's). */
  readonly generation: number;
}

/**
 * Every write from Repo says who makes it, as their seal had it, for the entry written with it
 * (migrations/keys): the claim it comes on names them by id alone.
 */
/** PUT /owner, from Repo at each transfer, with the act that did it. */
interface MovedBody extends KeysOwner {
  /** Its payer before the move: the same when it stayed with one, as a retired agent's hand-back does. */
  readonly from: number;
  readonly cause: Audit.Cause | null;
}

/** DELETE /, from Repo's purge, with the act that did it. */
interface PurgeBody {
  /** The repository's payer, for an object that never heard it; an account's own id for its own. */
  readonly tenantId: number;
  readonly cause: Audit.Cause | null;
}

/** `gone`: nothing of it is left here. `copying`: its keys are, and who has to hear of that hasn't yet. */
interface OrgRemovedAnswer {
  readonly answer: "gone" | "copying";
}

interface KeysWrite extends KeysOwner {
  readonly actor: Audit.Actor;
}

/** A key as its name finds it: what a call by number needs, and the version a change by name is made at. */
interface Named {
  readonly number: number;
  readonly version: number;
}

/** POST /keys, from Repo. */
interface SaveBody extends KeysWrite {
  readonly name: string;
  readonly about: string;
  readonly value: string;
  readonly where: KeyPlace.Place;
  /** Given to the repository's workflows in the same write: never an agent's key. */
  readonly workflows: boolean;
  /**
   * An agent saving: it has seen that the value looks like another service's key than `where` reaches, and
   * means it (looks-elsewhere). A person's own save isn't asked.
   */
  readonly sure: boolean;
  /**
   * Who has it from the start: agents (at most MAX_USERS, of at most MAX_SAVE_HOMES homes) and, for an
   * organization's, repositories, given in the same write. All of them or nothing is saved. An account's key only.
   */
  readonly agents: readonly SaveAgent[];
  readonly repoIds: readonly number[];
  /** When the repositories' use ends by itself; null: when it's taken away. Each agent carries its own. */
  readonly reposUntil: number | null;
}

/** An agent a save gives the key to. */
interface SaveAgent {
  readonly agentId: number;
  readonly ownerId: number;
  readonly until: number | null;
  /** As a give's. */
  readonly mayPassOn: boolean;
}

/** PUT /keys/:number/repositories/:repoId, from an organization's Tenant, whose repository it is. */
interface GiveRepoBody extends KeysWrite {
  readonly until: number | null;
}

/**
 * PUT /keys/:number/passed/:agentId, from the passing agent's home, for the agent the claim is for: its own use, let
 * to an agent below it. `until` null: for as long as its own.
 */
interface PassBody {
  readonly ownerId: number;
  readonly passerOwnerId: number;
  readonly until: number | null;
  readonly actor: Audit.Actor;
}

/** PUT /keys/:number, from Repo: what's to be different; null for what isn't. */
interface ChangeBody extends KeysWrite {
  /**
   * The key's version that whoever asks was looking at. Required: a change made from an older one could
   * put back what someone narrowed meanwhile, with neither of them knowing.
   */
  readonly version: number;
  readonly about: string | null;
  readonly value: string | null;
  readonly where: KeyPlace.Place | null;
  /** As a save's, for an agent giving the value again. */
  readonly sure: boolean;
  /**
   * The caller holds the admin role here, as Repo's can() said: a person who does may change a key an agent
   * saved, as those above the agent may. An agent never counts as one for this.
   */
  readonly admin: boolean;
}

/** PUT /keys/:number/workflows, from Repo. */
interface WorkflowsBody extends KeysWrite {
  readonly until: number | null;
}

/** PUT /keys/:number/mirror, from Repo: who gives it is the write's actor, and when is now. */
type MirrorBody = KeysWrite;

/** PUT /keys/:number/users/:agentId, from Repo. */
interface GiveBody extends KeysWrite {
  readonly ownerId: number;
  readonly until: number | null;
  /** Whether the agent may let those below it use the key too, for as long as it may itself. */
  readonly mayPassOn: boolean;
  /** As a change's: a person who administers the repository gives a key whose agent has retired. */
  readonly admin: boolean;
}

/** Who a use is: an agent, by its id, or the repository's workflows or its mirror. */
type UseBy = number | "workflows" | "mirror";
/** One use of a key. */
interface UseRef extends KeyRef {
  readonly user: UseBy;
}

/** A use to take away: one, or everyone's of the key, its repositories, workflows and mirror among them. */
interface TakeRef extends KeyRef {
  readonly user: UseBy | "everyone";
}

/** A use somebody gave: of which key, by its name now, to whom, and until when. */
interface GivenUse extends UseRef {
  readonly name: string;
  readonly givenAt: number;
  readonly until: number | null;
}

/** A key somebody saved, or last gave its value. */
interface SavedKey {
  readonly number: number;
  readonly name: string;
}

/** GET /by/:accountId: what this account saved here and the uses it gave that stand. */
interface ByAnswer {
  /** On the first page alone: every one. */
  readonly saved: readonly SavedKey[];
  readonly uses: readonly GivenUse[];
  /** The `after` of the next page of uses; null: that's all. */
  readonly next: string | null;
}

/** Uses on a page of ByAnswer. */
const BY_PAGE = 50;

/** Most uses one POST /keys/take takes away: every key a repository can have, from one agent. */
const MAX_TAKEN = MAX_KEYS;

/** POST /keys/take, from Repo. */
interface TakeBody extends KeysWrite {
  /** At most MAX_TAKEN, or one key's `everyone` alone. */
  readonly uses: readonly TakeRef[];
}

/** A request that would carry a key: each header it was found in. */
interface Use extends KeyPlace.Request {
  /** The key's id. */
  readonly key: string;
}

/**
 * A person told of an ask (Repo's askFor), by id and their login as it was then. `chain`: they answer for the agent,
 * so the agent may hear it was them; false for a saver who doesn't, whom the agent never learns of (an
 * agent's ask mustn't probe which keys a repository has, or who saved them).
 */
interface Told {
  readonly id: number;
  readonly login: string;
  readonly chain: boolean;
}

/**
 * An agent's ask for a key it lacks: the name, where it would go, and why, in its words. `told`: the people its
 * Notifications line went to, the latest first, at most MAX_LINES.
 */
interface Ask {
  readonly id: number;
  readonly agentId: number;
  readonly ownerId: number;
  readonly name: string;
  readonly place: KeyPlace.Place;
  readonly why: string;
  readonly askedAt: number;
  readonly told: readonly Told[];
  /** The repository it was working in as it asked, for a reader who may open it; null: none, or not known. */
  readonly workRepoId: number | null;
}

/** Where an ask's line stands in the Inboxes of those told: a repository's ask in it, an account's in none. */
interface AskLine {
  readonly repo: Inbox.RepoRef | null;
  /** Its subject's id and page. */
  readonly id: string;
  readonly url: string;
}

/** How an ask ended. */
interface AskOver {
  readonly at: number;
  /**
   * Null: nobody's answer, since the repository changed hands or went (KeysSql.closeAsks). Never on a page.
   * The asking agent itself: it ended before anybody answered (KeysOps.askerGone).
   */
  readonly by: number | null;
  readonly given: boolean;
  /** A no's reason, in the words of whoever said it. */
  readonly because: string | null;
}

/**
 * GET /asks/:id: an ask, waiting or over, and the key of its name there is now, whose `users` say whether the agent has
 * it and what became of it in its machine.
 */
interface AskAnswer {
  readonly ask: AskView;
  readonly over: AskOver | null;
  readonly key: KeyView | null;
}

/**
 * POST /asks's answer: the ask; whether the agent had it open already (then nobody is told again); and who saved a
 * key of that name here, when a person did, the first to ask (an agent's key is given only by that agent).
 */
interface Asked {
  readonly ask: Ask;
  readonly again: boolean;
  readonly saver: number | null;
  /** Where its line stands, once anyone was looked for to tell (PUT /asks/:id/told); null before. */
  readonly line: AskLine | null;
}

/** What an agent hears of its ask: `reached` is the logins of those told who answer for the agent. */
interface AskMade extends Omit<Ask, "told"> {
  readonly reached: readonly string[];
  /** The page a person answers it on. */
  readonly page: string;
}

/** PUT /asks/:id/told: who an ask was told, and where its line stands with them. */
interface ToldBody {
  readonly told: readonly Told[];
  readonly line: AskLine;
}

/** POST /asks, from Repo for the agent its claim is for. */
interface AskBody {
  readonly ownerId: number;
  readonly name: string;
  readonly where: KeyPlace.Place;
  readonly why: string;
  readonly workRepoId: number | null;
}

/** DELETE /asks/:id, from Repo or an account's Tenant for a person: the agent isn't given it, and hears why when they say. */
interface DeclineBody {
  readonly because: string | null;
}

/**
 * PUT /asks/:id, from Repo for a person: give the agent the key it asked for. With `value`, a key of that name
 * is saved first at `where`, required, in the same write; without, the one saved already is given.
 */
interface AnswerBody extends KeysWrite {
  readonly value: string | null;
  readonly where: KeyPlace.Place | null;
  readonly until: number | null;
  /** As a give's. */
  readonly mayPassOn: boolean;
  /** The person has seen that the value looks like another service's key than `where` reaches, and means it. */
  readonly sure: boolean;
  /** As a give's: the key saved under the ask's name may be one whose agent has retired. */
  readonly admin: boolean;
}

/**
 * An ask as a person reads it. `usual`: the service githost knows by the asked name, and the hosts its keys go
 * to; null for a name it doesn't know. `usualHosts`: every asked host is one of those, compared whole (never a
 * prefix or suffix, so api.stripe.com.example.net isn't Stripe's). Where it's false, an answer should start
 * from the usual hosts and say the agent asked for others; where there's no `usual`, show each asked host plainly.
 */
interface AskView extends Ask {
  readonly usual: {
    readonly service: string;
    readonly hosts: readonly string[];
  } | null;
  readonly usualHosts: boolean;
}

/** GET /asks. */
interface AsksAnswer {
  readonly asks: readonly AskView[];
}

/** Most open asks a repository keeps: one more is refused until one is answered or declined. */
const MAX_ASKS = 20;
/** Most one agent may have open in a repository, so one can't crowd out the rest. */
const MAX_AGENT_ASKS = 3;
/** Most a no says of why, in characters. */
const MAX_BECAUSE = 200;
/** Most asks that are over an object keeps, the latest. */
const MAX_ASKS_OVER = 50;
/** Most people the agent answers to that an ask's line goes to: a fixed number of calls, whatever the chain (key-asks.md). */
const MAX_NEAR = 2;
/** Most people told of an ask: those, and whoever saved a key of the name. */
const MAX_TOLD = MAX_NEAR + 1;
/** Most people an ask's end is told to: those told, and those told when it was asked before. */
const MAX_LINES = 2 * MAX_TOLD;

/** Who asked to use a key: an agent, a CI job by its id, or the repository's mirror by the repository's. */
interface UsedBy {
  readonly kind: "agent" | "job" | "mirror";
  readonly id: number;
}

/** One use to write in the record: `why` null for one sent, else what the refusal said. */
interface UseRecord {
  readonly number: number;
  readonly by: UsedBy;
  readonly host: string;
  readonly call: string;
  readonly why: string | null;
}

/**
 * The record of use, a row an hour for each who, host and call: how many were sent and refused, and when
 * the last was. `call`: the place's name for it, or the method alone; never the path, which can carry a
 * credential of its own.
 */
interface Used {
  readonly by: UsedBy;
  readonly hour: number;
  readonly host: string;
  readonly call: string;
  readonly sent: number;
  readonly refused: number;
  readonly lastAt: number;
  readonly lastSentAt: number | null;
  readonly why: string | null;
  /** The repositories the agent was working in as it used it that hour: one, but where it worked in two. */
  readonly in: readonly number[];
}

/** GET /keys/:number/uses: latest first. `after`: ask again with ?after= for the next page; null at the end. */
interface UsedAnswer {
  readonly uses: readonly Used[];
  readonly after: string | null;
}

/** A CI job's run, as Repo adds it to the record: its id and its number in the repository. */
interface UsedRun {
  readonly id: number;
  readonly number: number;
}

/** The record as Repo answers it: each job's row with its run (null: an agent's, or a run that's gone). */
interface RunsUsedAnswer {
  readonly uses: readonly (Used & { readonly run: UsedRun | null })[];
  readonly after: string | null;
}

/** Rows in one page of the record. */
const USED_PAGE = 100;
/** How long the record keeps a row: 90 days. */
const KEEP_USED_MS = 90 * 24 * 3_600_000;

/** Most uses one question asks about: the requests of a container's that wait on it together. */
const MAX_USES = 32;

/** POST /use, from the engine: the agent is the claim's, and every key this repository's. */
interface UseBody {
  /** 1 to MAX_USES. */
  readonly uses: readonly Use[];
  /**
   * An account's keys only. The repository the agent works in, as githost settled it when it started and the engine
   * kept it: never the agent's word. Null: none.
   */
  readonly repoId: number | null;
  /** The agent's owner, as its own account says: whom to ask of an agent that has the key by a repository alone. */
  readonly homeId: number | null;
}

/** GET /held's query, from api. An account's keys only: a repository's object needs none of it. */
interface HeldQuery {
  /** The repository the agent works in; null: none. */
  readonly repoId: number | null;
  readonly homeId: number | null;
  /** With no one repository to work in: some it may write in, at most MAX_AMONG, whose keys it's told of by name. */
  readonly among: readonly number[];
}

/** A key the agent would have with a goal in `repoId`, and hasn't. */
interface HeldLeft {
  readonly name: string;
  readonly repoId: number;
}

/** POST /use for a CI job, on the engine's `job-key` claim: whose uses these are, by the job's id. */
interface JobUseBody extends UseBody {
  readonly job: number;
}

/**
 * POST /use for the repository's mirror, on the engine's `mirror-key` claim (anonymous): `mirror` is the id of the
 * repository whose mirror asks. Only this object's own keys given to the mirror are answered, and only when
 * `mirror` is this object's repository.
 */
interface MirrorUseBody extends UseBody {
  readonly mirror: number;
}

/**
 * GET /mirror/:name, from Repo's mirror: the key `name` as a stand-in takes it, where it may go, and who gave it to the
 * mirror; all null unless a key of that name is here and given to the mirror now.
 */
interface MirrorKeyAnswer {
  readonly key: KeyHeld | null;
  readonly place: KeyPlace.Place | null;
  readonly givenBy: number | null;
}

/**
 * PUT /jobs/:jobId, from Repo's ci/pump as it starts a trusted plan's job: the names of the secrets the
 * job's workflow uses (null: all of them), the names among those that are the workflow's own secrets, and
 * when the job must be over (its time limit).
 */
interface JobBody {
  readonly names: readonly string[] | null;
  readonly secrets: readonly string[];
  readonly endsAt: number;
}

/**
 * What a job may use, for its container's stand-ins: at most MAX_HELD keys. `shadowed`: names that are a
 * saved key here and a workflow secret too, where the workflow secret is what the job gets, so its log can
 * say so.
 */
interface JobAnswer {
  readonly keys: readonly KeyHeld[];
  readonly shadowed: readonly string[];
}

/**
 * May this agent's request carry this key now, and the key, sealed to the engine. Each is judged by
 * itself, whatever came of those asked with it. A refusal's `message` is for whoever reads the program's output.
 */
type UseVerdict =
  | {
      readonly may: true;
      readonly box: string;
      /** What the box is bound to, so the engine can open it (key-place.ts boxContext). */
      readonly where: Pick<KeyPlace.Place, "hosts" | "headers">;
      /**
       * The key id the box was sealed under, when that isn't the key's own: a key restored from a backup
       * (KeyVal's sealedAs). Absent for a key saved here.
       */
      readonly sealedAs?: string;
    }
  | { readonly may: false; readonly message: string };

/** POST /use's answer: one for each use, in the order they were asked. */
interface UseAnswer {
  readonly answers: readonly UseVerdict[];
}

/** A key an agent may use, for the engine to put a stand-in in its container as it starts. */
interface KeyHeld {
  /** Its id. */
  readonly key: string;
  /** The variable its programs look for. */
  readonly name: string;
  readonly shape: KnownKeys.Shape;
  readonly hosts: readonly string[];
  /**
   * For one the agent was given itself, not its repository: the key its last start chose in place of this one
   * (NearerBody). Absent for the others.
   */
  readonly nearer?: string | null | undefined;
}

/** PUT /nearer, for the agent the claim is for: of each key of its here, the nearer it uses instead, by id; null: this. */
interface NearerBody {
  readonly keys: readonly {
    readonly number: number;
    readonly nearer: string | null;
  }[];
}

/**
 * GET /held: the keys the claim's agent may use now. None for an agent that may use none, whatever the
 * reason. `more`: it has been given others, past MAX_HELD, that it isn't told of.
 */
interface KeysHeldAnswer {
  readonly keys: readonly KeyHeld[];
  readonly more: boolean;
  readonly left: readonly HeldLeft[];
}

/**
 * What a Tenant says of an agent and the keys here. `own`: one given to it by name is its to use (a repository's,
 * where it has a role; an account's, while it answers to that person or is that organization's). `there`: one given
 * to the repository it works in is: that's still the organization's, and the agent may write there.
 */
type KeyStands =
  | {
      readonly may: true;
      readonly endedAt: number | null;
      readonly chain: readonly number[];
      readonly own: boolean;
      readonly there: boolean;
    }
  | { readonly may: false; readonly why: Reach.KeyRefusal };

interface KeysContext {
  readonly env: Env;
  readonly storage: DurableObjectStorage;
  readonly sql: SqlStorage;
  readonly ref: KeysRef;
  /** The questions to a Tenant about an agent that are being asked now, one for all who wait. */
  readonly standings: Shared<KeyStands>;
}

interface KeysContextAccess {
  readonly context: KeysContext;
  readonly opened: OpenedClaims | undefined;
}

export type {
  GiveRepoBody,
  HeldLeft,
  HeldQuery,
  KeyStands as Stands,
  NearerBody,
  LastUse,
  PassBody,
  RepoView,
  SaveAgent,
  TakenView,
  RunsUsedAnswer,
  UsedRun,
  WorkflowsBody,
  WorkflowsView,
  MirrorBody,
  MirrorKeyAnswer,
  Named,
  MirrorUseBody,
  MirrorView,
  AnswerBody,
  Ask,
  AskAnswer,
  AskLine,
  AskMade,
  AskOver,
  KeyThere as There,
  AskBody,
  Asked,
  AsksAnswer,
  AskView,
  Told,
  ToldBody,
  ChangeBody,
  DeclineBody,
  GiveBody,
  TakeBody,
  TakeRef,
  UseBy,
  ByAnswer,
  GivenUse,
  SavedKey,
  UseRef,
  SaverKind,
  KeyDef as Def,
  KeyGiven as Given,
  GivenRepo,
  GivenRepos,
  KeyHeld as Held,
  KeysHeldAnswer as HeldAnswer,
  KeyRef as Ref,
  KeyRow as Row,
  KeyVal as Val,
  KeyView as View,
  KeysAnswer as Answer,
  KeysContext as Context,
  KeysContextAccess as ContextAccess,
  KeysOwner as Owner,
  MovedBody,
  OrgRemovedAnswer,
  PurgeBody,
  KeysWrite as Write,
  KeysRef as Home,
  SaveBody,
  Use,
  UseAnswer,
  UseBody,
  JobAnswer,
  JobBody,
  JobUseBody,
  UseVerdict,
  Used,
  UsedAnswer,
  UsedBy,
  UsedIn,
  UseRecord,
  UserRef,
  UserVal,
  UserView,
};
export {
  CLAUDE_HOST,
  MAX_AGENT_ASKS,
  MAX_ASKS,
  MAX_ASKS_OVER,
  MAX_BECAUSE,
  MAX_NEAR,
  MAX_LINES,
  MAX_TOLD,
  KEEP_USED_MS,
  USED_IN,
  USED_PAGE,
  LISTED_USERS,
  MAX_ABOUT,
  MAX_HELD,
  MAX_AMONG,
  MAX_KEYS,
  MAX_REPOS,
  MAX_GIVEN_REPOS,
  MAX_SAVE_HOMES,
  MAX_USERS,
  MAX_USES,
  MAX_TAKEN,
  BY_PAGE,
  MAX_VALUE,
  keysName,
};
