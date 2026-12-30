// The Inbox Domain's contract: one per principal,
// named `i<accountId>`, holding its notification threads, the slots that settle them, the wake,
// watches, involvement search, mutes and push devices. The shapes are
// keyed by account and repository ids. A front shows names by resolving the ids in one directory read.

import type * as Shapes from "@githost/github-shapes/notifications";
import type { Principal as ClaimsPrincipal } from "@githost/lib/claims";
import type { StandIn } from "@githost/directory/read";
import type * as Inbound from "@githost/lib/inbound";
import type { DomainStub } from "@githost/lib/domain-fetch";
import type { Role } from "../repo/actions.ts";

/** The address of an Inbox: its principal's account id (a person or an agent). */
interface InboxRef {
  readonly accountId: number;
}

interface InboxVal extends InboxRef {
  readonly createdAt: number;
  /** When its agent was retired: what's addressed to it goes to who stands in for it (heir-ops.ts). */
  readonly retiredAt: number | null;
}

function inboxObjectName(ref: InboxRef): string {
  return "i" + String(ref.accountId);
}

/**
 * A repository, as a thread names it. Its owner's login and type are the directory's: a front
 * resolves them with the names it shows (Repo, which records notifications, holds only ids).
 */
interface RepoRef {
  readonly repoId: number;
  readonly tenantId: number;
  readonly visibility: "public" | "private" | "internal";
}

/** Who caused something: an account (actor-ref.ts makes one). */
interface ActorRef {
  readonly accountId: number;
  readonly kind: "User" | "Bot";
  /** An agent's owner; null for a person, and for an agent whose owner its sender didn't know. */
  readonly ownerId: number | null;
  /**
   * Who answered for an agent that sent a message, as its credential said then (its creator first):
   * they may ask whether it was read. Absent for anyone else's line.
   */
  readonly above?: readonly number[];
  /**
   * The program a person's message was sent through: their token's name, "mona via agent-programs"
   * (githost#112), as it was then. Absent for anything a person did themselves, and for an agent's.
   */
  readonly via?: string;
  /**
   * The issue template that did it, by its name, on the issue this account filed from it: "assigned to
   * you by the Bug report template" (githost#711). Absent for anything an account did itself.
   */
  readonly template?: string;
}

type SubjectType =
  | "Issue"
  | "PullRequest"
  | "Commit"
  | "Release"
  | "CheckSuite"
  | "Discussion"
  | "AccountNotice"
  | "Session"
  | "Message"
  | "RepositoryInvitation"
  | "OrganizationInvitation"
  | "Hook"
  /** An agent's ask for a key, at its repository (`id` is the ask's): answered on its own page. */
  | "KeyAsk"
  /**
   * A computer of the person's asking whether its agents' transcripts come to githost (`id` is the
   * computer's): no repository, answered on the computer's own page (githost#481).
   */
  | "TranscriptAsk"
  /**
   * An agent's question to its person that nothing holds: may it take this step? One an agent (`id` is the agent's), no
   * repository, answered on the agent's page (githost#918). Its facets: `ask`, "1" while one is open; `wants`, what kind
   * of step ("run a command"); `step`, the command or the file; `why`, what the agent says it's for; `waits`, "1" once the agent has stopped with it open, and
   * "held" while Claude Code itself stands still for the answer (githost#841).
   */
  | "PermissionAsk";

interface Subject {
  readonly type: SubjectType;
  readonly number?: number | undefined;
  /**
   * A Message subject's id: its thread is keyed by it. An account notice's: one cause (an incident)
   * that many of its notices share, which fold into one thread (FoldedNotice).
   */
  readonly id?: string | undefined;
  readonly title: string;
  readonly url: string;
  /**
   * An account notice that folds (it has an `id`): its title once it counts more than one actor,
   * with `{n}` for how many ("{n} of your agents stopped at once"), and the page for them all.
   * `uncounted`: the same without the number, for a push, which is sent once and can't count on as
   * the line does.
   */
  readonly many?:
    | {
        readonly title: string;
        readonly url: string;
        readonly uncounted?: string | undefined;
      }
    | undefined;
  /**
   * A Message subject's: which of the agent's questions it answers (githost#955). `answers`: the one it was written
   * under, by its id. `covers`: all it had asked its writer by then. Neither: all by the time it was sent.
   */
  readonly answers?: string | undefined;
  readonly covers?: number | undefined;
  /** A Message subject's: githost's own word that the person closed the agent's question without answering (tenant/waiting). */
  readonly closed?: true | undefined;
  /** A folded notice's actors so far, as the thread keeps them (never on a delivery). */
  readonly folded?: readonly number[] | undefined;
}

/** A notification reason: github-shapes' one reasons table (REASONS) names each, with its properties. */
type Reason = Shapes.Reason;

/** What a watch's notification covers. */
interface WatchMatch {
  readonly watchId: string;
  readonly ref: string;
  readonly before: string;
  readonly after: string;
  readonly paths: readonly string[];
  readonly total: number;
}

type Facets = Readonly<Record<string, string>>;

/** A subject's state after an event, and before it where the emitter knows (slots). */
interface SlotState {
  readonly v: number;
  readonly now: Facets;
  readonly was: Facets;
}

/**
 * A watch's answer, which is gone with it: what happened in githost's words, and what its watcher
 * had asked, in theirs. Carried as JSON in the slot's one facet, `done`.
 */
interface DoneFacet {
  readonly what: string;
  /** What the line's actor did where it isn't `what` itself ("started" a build); else "". */
  readonly how: string;
  readonly askedAt: number;
  readonly why: string;
  /**
   * For a commit that went live: the site's address, as its deployment gave it; "" where it gave none. Absent for any
   * other answer (githost#1138).
   */
  readonly site?: string | undefined;
}

/**
 * Another issue or pull request named this one (issues-xref.ts): this repository's own (`here`) or
 * a public one's, by its number and title then, with the sentence that named it; or a private
 * repository's, whose words stay in it, so only that it was named.
 */
type Referenced =
  | {
      readonly from: "here" | "public";
      readonly number: number;
      readonly title: string;
      readonly words: string;
      /** The other repository's id, for a public one: its name is said with the number. */
      readonly repoId?: number | undefined;
    }
  | { readonly from: "private" }
  /** Or one that couldn't be checked as the thread was read; never stored. */
  | { readonly from: "unchecked" };

/**
 * How whoever wrote something stands to the agent told of it (githost#415): its own person, or somebody
 * who can't write in the repository. Nothing for everybody else, and for one githost couldn't check.
 */
type WriterStands = "your_person" | "cannot_write";

/** Which of a subject's texts was written: its kind on the wire (a delivery's `said`). */
type WroteWhat = "comment" | "review_comment" | "review";

/**
 * Something written on the subject, as a notification says it (githost#96): who wrote it, when,
 * its opening words (`words`, ≤ EXCERPT_CHARS) and whether it went on (`more`), and the paragraphs
 * that @mention someone (`passages`), for the front, which knows who reads, to quote the one naming
 * them. A copy of someone's words, kept only while unheard: slots-ops.ts drops it once heard, and a
 * deletion takes it back from whoever hasn't heard it yet.
 */
interface Wrote {
  readonly kind: "wrote";
  /** How its author stands, where an agent hears it and that changes how to weigh the words (slots-ops.ts standsOf). */
  readonly from?: WriterStands | undefined;
  /** Somebody other than `by` changed the words since: never `from: "your_person"` then. */
  readonly changed?: true | undefined;
  readonly what: WroteWhat;
  readonly id: number;
  readonly by: number;
  readonly at: number;
  readonly words: string;
  readonly more: boolean;
  readonly passages: readonly string[];
  /** How many paragraphs it has, where it's more than one: what a quote left out is said with it. */
  readonly paragraphs?: number | undefined;
  /**
   * All of it, to WHOLE_CHARS, where `words` isn't: for an agent it names or whose person wrote it, which acts on what
   * it reads and seldom opens the rest (githost#1160).
   */
  readonly whole?: WroteWhole | undefined;
}

/** A comment's whole text, and whether even that was cut. */
interface WroteWhole {
  readonly text: string;
  readonly more: boolean;
}

/** The issue whose closing left nothing open blocking the subject (githost#640). */
interface Unblocked {
  readonly number: number;
  /** How it stopped blocking: it closed, or its link was taken off. */
  readonly how: "closed" | "unlinked";
}

type Change =
  | ({ readonly kind: "referenced" } & Referenced)
  /** Nothing blocks it now: the last open issue blocking it closed, or was unlinked. */
  | ({ readonly kind: "unblocked" } & Unblocked)
  /** `by`: whose act it was; absent on a line from before it was kept. */
  | {
      readonly kind: "assigned";
      readonly on: boolean;
      readonly by?: number | undefined;
    }
  | { readonly kind: "review_requested"; readonly on: boolean }
  /** Workflow runs here wait for approval. */
  | { readonly kind: "approval_requested" }
  | { readonly kind: "comments"; readonly count: number }
  /** `by`: who named it last, by its own name. `asker`: who said there that they need its answer, the last to. */
  | {
      readonly kind: "mentioned";
      readonly by?: number | undefined;
      readonly asker?: number | undefined;
    }
  /**
   * A comment or review posted on the subject: who wrote it, and what (githost#96).
   */
  | Wrote
  | { readonly kind: "goal"; readonly to: string }
  | { readonly kind: "message"; readonly text: string }
  | {
      readonly kind: "edited";
      readonly field: "title" | "body" | "labels" | "milestone";
    }
  | {
      readonly kind: "state";
      readonly to: "open" | "closed" | "merged";
      /** Told as the subject's author: a merge of the agent's own pull request (githost#1074). */
      readonly own?: true | undefined;
    }
  | { readonly kind: "draft"; readonly on: boolean }
  /** A pull request merges into another branch now. */
  | { readonly kind: "base"; readonly to: string }
  | {
      readonly kind: "reviewed";
      readonly verdict: "approved" | "changes_requested" | "commented";
    }
  /** A change the agent handed over can't be merged any more: it conflicts with `base` (githost#1197). */
  | { readonly kind: "conflict"; readonly base: string }
  /** A merge the agent had arranged here was put down when `by` stopped it. */
  | {
      readonly kind: "merge_off";
      readonly what: "auto_merge" | "queue";
      readonly by: string;
    }
  | {
      readonly kind: "head";
      readonly from: string;
      readonly to: string;
      readonly commits?: number | undefined;
    }
  | {
      readonly kind: "range";
      readonly from: string;
      readonly to: string;
      readonly paths: readonly string[];
      readonly total: number;
      readonly globs?: readonly string[] | undefined;
    }
  | { readonly kind: "next"; readonly on: boolean }
  /** A mod's hook; `on`: what set it off ("when ines labeled #12"), null when not said. */
  | {
      readonly kind: "said";
      readonly hook: string;
      readonly on: string | null;
      readonly text: string;
    }
  | ({ readonly kind: "done" } & DoneFacet)
  | { readonly kind: "event"; readonly reason: string };

/** What changed since the principal last saw a subject, as its slot settled it. */
interface NetChange {
  /** Who made the changes (≤ 5). */
  readonly by: readonly number[];
  readonly items: readonly Change[];
  /** The changes as one plain line, for agents. */
  readonly text: string;
}

/** The item's snapshot for involvement search. */
interface Involved {
  readonly kind: "issue" | "pull" | "commit" | "session";
  readonly key: string;
  readonly title: string;
  readonly authorId: number | null;
  readonly updatedAt: number;
}

/** `POST /deliver`: a notification arriving, from the notify-deliver consumer (repo) or an account notice (auth). */
interface Delivery {
  /** The event's id: a thread ignores an event it already has (queues are at-least-once). */
  readonly event: string;
  /** Null for an account notice. */
  readonly repo: RepoRef | null;
  readonly subject: Subject;
  /** Null when the delivery only carries `involved`. */
  readonly reason: Reason | null;
  readonly involved: Involved | null;
  readonly actor: ActorRef | null;
  /** Meant for this retired agent, and delivered to its nearest active ancestor. */
  readonly retiredMentionId: number | null;
  /** When it was written, where that agent hadn't heard it as it was retired; absent: just now. */
  readonly retiredMentionAt?: number | undefined;
  readonly watch: WatchMatch | null;
  readonly state: SlotState | null;
  /** The actor's own change: a look at the subject, never a notification. */
  readonly look: boolean;
  /**
   * The words of something already told were edited or deleted: each facet in `state.now` replaces the
   * one held under its name ("" takes it back), wherever this Inbox keeps it. It tells nobody
   * anything: a facet that isn't held is left alone, and nothing rings.
   */
  readonly rewrite?: boolean | undefined;
  /**
   * Each facet in `state.now` is so, and it's no news: held as seen already, on a slot this Inbox has.
   * It tells nobody anything, and only what's ready follows it (slots/asks.ts: whose move a review is).
   * An account notice arrives read: listed for whoever looks back, and ringing nobody.
   */
  readonly quiet?: boolean | undefined;
  /**
   * What a folded account notice (one with a subject `id`) said is over: its line takes this title and
   * page and is read, so it's no longer something gone wrong, and says what became of it where it's
   * listed. It changes only a line that's there, and tells nobody anything: a computer back online
   * settles the line its going offline made, and makes none where its going stopped nobody (githost#229).
   * With an `actor`, it's over for that one: a line that counts others too counts one fewer.
   */
  readonly settled?: boolean | undefined;
  /**
   * A folded account notice that goes to its reader's phone too, for work that stands still until they do
   * something: the heading there ("tide-reader is waiting for you"), above the notice's own title. Both show on
   * a locked screen. Without it, the notice waits on the page (githost#841).
   */
  readonly push?: string | undefined;
  /**
   * An account notice that says what its reader, or an agent of theirs, may do now somewhere they already are, or what a
   * site administrator did with something of theirs: they hear it whoever did it, somebody they've blocked too (blocked-ops.ts).
   */
  readonly yours?: boolean | undefined;
  /**
   * What became of the subject, an issue: it's deleted, back, or deleted for good, as of `at`. Everything
   * here of it is set aside, put back, or let go (gone-ops.ts). It names no title, and tells nobody
   * anything.
   */
  readonly stands?: Stands | undefined;
  /** The recipient reads the repository as a site administrator. */
  readonly admin: boolean;
  /** How the comment that mentions the recipient asked to be heard; absent or null: no choice. */
  readonly reach?: ReachChoice | null | undefined;
  /**
   * A message's: whose the recipient is, as the directory says (its root). Before its agent has
   * ever called, and so before this Inbox knows its chain, its own person still asks (addressedBy).
   */
  readonly home?: number | undefined;
  readonly at: number;
}

/** Whether an issue is there: deleted, with some days to bring it back; deleted for good; or back. */
type Stands = "deleted" | "purged" | "restored";

/**
 * How a mentioned agent hears a comment, as the Repo judged it (issues-reach.ts): `now` interrupts
 * or wakes it; `send` waits for its next pause and never wakes it. `list` is no comment's choice: it's
 * how someone watching a repository hears what nothing addresses to them, in their notifications only,
 * never handed to a session or pushed to a phone.
 */
type ReachChoice = "now" | "send" | "list";

/**
 * Who's asking: the line's actor as the agent whose Inbox this is sees them. The
 * agent's own person; an agent above it in its chain; someone who, like the agent, can write the
 * repository; or anyone else who reads it.
 */
type Relation = "person" | "tree" | "teammate" | "reader";

/**
 * An agent's upward chain, as its own credential last said it: its owner, and who made it, up to the
 * person it starts from, nearest first. `version` is the grant's it came with; an older one changes
 * nothing.
 */
interface Chain {
  readonly owner: number;
  readonly chain: readonly number[];
  readonly version: number;
}

/** Why a repository isn't named: its reader can't read it now, or that couldn't be checked. */
type Hidden = "unreadable" | "unchecked";

interface Thread {
  readonly threadId: number;
  readonly repo: RepoRef | null;
  /**
   * A thread in a repository whose Tenant couldn't be asked just now: it shows its type and times
   * alone (`repo`, its title, words and actor are left out) until a later read can ask. One its reader
   * can't read now isn't shown at all. Absent on every other thread.
   */
  readonly hidden?: "unchecked" | undefined;
  readonly subject: Subject;
  readonly reason: string;
  readonly unread: boolean;
  readonly updatedAt: number;
  readonly lastReadAt: number | null;
  readonly actor: ActorRef | null;
  /**
   * The actor's relation to the agent, as the settle turn that rang the line read it. Null on a
   * person's Inbox, and where the line has no actor.
   */
  readonly relation: Relation | null;
  /** The actor's role on the repository at that turn; null with no repository, or none there. */
  readonly role: Role | null;
  readonly retiredMentionId: number | null;
  /** When it was written, where that agent hadn't heard it as it was retired; absent: just now. */
  readonly retiredMentionAt?: number | undefined;
  readonly watch: WatchMatch | null;
  /** How its unread change asked to be heard: `now` if any part did, `send` if every part did. */
  readonly reach: "now" | "send" | null;
  /** Null once read. */
  readonly change: NetChange | null;
  /** A message's whole text. */
  readonly text: string | null;
  /**
   * In a delivery only: it was handed to a session of the agent's that had ended, which took it in, and
   * is offered again (githost#279). `endedAt`: when that session ended. Whoever takes it may check
   * whether anything was done about it.
   */
  readonly handedToEnded?: { readonly endedAt: number } | undefined;
  /**
   * In a delivery only: this session was given it at `at` and took it in, and its conversation has gone
   * back to before then (githost#742). Some of it may be done already.
   */
  readonly givenBefore?: { readonly at: number } | undefined;
  /**
   * A review was asked of them, and it isn't their move: the pull request waits on its author, or they
   * gave it, or it was withdrawn or closed. Absent on every other thread.
   */
  readonly waits?: true | undefined;
  /** What it still asks of them, read or not (slots/asks.ts); absent where it asks nothing. */
  readonly asks?: AskKind | undefined;
  /** When that was last asked, as `GET /ready` orders it; there whenever `asks` is. */
  readonly askedAt?: number | undefined;
  /** Its actor is whoever waits on their answer there; absent where nobody does, or somebody else. */
  readonly answerAwaited?: true | undefined;
}

interface ThreadsQuery {
  readonly all: boolean;
  readonly participating: boolean;
  readonly since: number | null;
  readonly before: number | null;
  readonly repoId: number | null;
  /**
   * Only a repository's threads (GitHub's list), or only the account's own, which have none
   * (account notices and messages: GET /api/v3/user/notices); both when not given.
   */
  readonly place?: ThreadPlace | undefined;
  /** Only threads there for this reason. */
  readonly reason?: Reason | undefined;
  /**
   * Only what's ready for the reader (READY_FOR_YOU) and the account's own notices, messages aside:
   * a page that puts these first reads them whole, however many newer threads there are.
   */
  readonly ready?: boolean | undefined;
  readonly cursor: string | null;
  /** 1–100. */
  readonly limit: number;
  /** Threads to pass over first; 0 when absent. */
  readonly skip?: number | undefined;
}

/** Where a thread is: in a repository, or the account's own (no repository). */
type ThreadPlace = "repository" | "account";

interface ThreadsAnswer extends Withheld {
  readonly threads: readonly Thread[];
  readonly next: string | null;
}

interface CountAnswer extends Withheld {
  /** The unread open threads, at most 100: past 99 a reader shows "99+". */
  readonly unread: number;
}

/** What `POST /subjects/read` leaves, and for one subject the line it read. */
interface SubjectsReadAnswer extends CountAnswer {
  /**
   * The one subject's thread, now read, so its reader can mark it unread again; null for none, one
   * marked done, one still unread (`asOf`), or several subjects named.
   */
  readonly thread: number | null;
}

/** Mark read: everything up to `lastReadAt`, optionally in one repository. */
interface ReadBody {
  readonly lastReadAt: number;
  readonly repoId: number | null;
}

/** What `POST /threads/read` did: when, which names it to undo it. */
interface ReadAnswer {
  readonly at: number;
}

/** Undo the last `POST /threads/read`, the one that answered `at`. */
interface UnreadBody {
  readonly at: number;
}

interface SubjectsReadBody {
  readonly subjects: readonly {
    readonly repoId: number;
    readonly type: SubjectType;
    readonly number: number;
  }[];
  /**
   * When what they looked at was read from the repository: a subject something has happened on since stays
   * unread, whole. Absent: as of now.
   */
  readonly asOf?: number | undefined;
  /** They're looking at them until then (15 minutes on at most): a push about one waits. */
  readonly viewingUntil?: number | undefined;
}

/**
 * One delivery on the agents' channel: what was ready, oldest first, handed over together and acked
 * together by its one id.
 */
interface Taken {
  /**
   * 16 hex digits, a hash of the threads and where each stood: the same content offered again
   * carries the same id, so a session that has it already knows it.
   */
  readonly deliveryId: string;
  readonly threads: readonly Thread[];
  /**
   * Ready threads past this delivery's, counted up to one more delivery's worth: they come in the
   * next one, and at the most, the next one is full.
   */
  readonly more: number;
  /** Unacked past it, they're takeable again. */
  readonly leaseUntil: number;
}

/**
 * What a fine-grained token sees (inbox-scope.ts). Null in its place: nothing narrows the caller.
 */
interface Scope {
  /** The token's repositories; null: every one. */
  readonly repos: readonly number[] | null;
  /** The permissions it leaves out, of those a line may ask for. */
  readonly lacks: readonly string[];
}

/**
 * What an answer left out of what the caller may have waiting: permissions by GitHub's names, and
 * "account" for lines with no repository. Absent when nothing is.
 */
interface Withheld {
  readonly withheld?: readonly string[];
}

/** The most lines `/deliveries/acknowledged` names: 50 slots, each with the 4 acknowledgments before its last. */
const LINES_MAX = 250;

/** `GET /deliveries/acknowledged`: each line as a delivery's id begins it, and when it was acknowledged. */
interface AcknowledgedAnswer {
  readonly lines: readonly { readonly line: string; readonly at: number }[];
}

/** `POST /deliveries/again`: how many lines are offered again. */
interface AgainAnswer {
  readonly again: number;
}

/** `POST /deliveries/take`: what was ready, handed to the taker; null when nothing is. */
interface TakeAnswer extends Withheld {
  readonly delivery: Taken | null;
  /**
   * The taker's window isn't the agent's live one any more (githost#315): the agent went on in
   * another, and nothing was handed over. Absent otherwise.
   */
  readonly moved?: true | undefined;
  /**
   * Somebody answered a question the taker's Claude Code asked (githost#841): the taker asks auth for the
   * answer. Only said to a take that carries questions (Waiter). Absent otherwise.
   */
  readonly answered?: true | undefined;
}

/** Which of an agent's programs takes or waits, as it says. */
interface Waiter {
  /** The live generation of the window it's from (githost#315). Absent for a runner's session. */
  readonly live?: number | undefined;
  /**
   * It sends githost the questions its Claude Code asks (githost#841), so word of an answer ends its wait.
   * githost's plugin says so on each. A wait that doesn't, such as a script's, is told nothing of them.
   */
  readonly questions?: boolean | undefined;
}

/**
 * `POST /person-said` (auth): what a person said to this agent on its page, by a press rather than by writing it, such
 * as a yes to what it asked for (githost#918). It's delivered as a message from them.
 */
interface PersonSaid {
  /** The message's id: said again, it lands once. */
  readonly id: string;
  readonly by: {
    readonly id: number;
    readonly login: string;
    readonly via?: string | undefined;
  };
  readonly text: string;
}

/**
 * `POST /let-in/messages` (auth): these messages from outside wake the agent as the rest does, by who wrote each and
 * when, as the cover named them (githost#902). What else is held stays held.
 */
interface LetInMessages {
  readonly messages: readonly Inbound.WakeAsked[];
}

/** `POST /question-answered` (auth): somebody answered a question the agent's session asked (githost#841). */
interface QuestionAnsweredBody {
  /** The session that asked, as its credential names it. */
  readonly sessionId: string;
  /** The window that asked. Absent for a runner's session. */
  readonly live?: number | undefined;
  /** Until when the answer may be taken: a wait that opens before then hears of it. Null: nobody has answered,
   * and only whether the plugin is there is asked. */
  readonly until: number | null;
}

/**
 * Whether the plugin that asked hears that there's an answer: `now`, on the wait it has open; `next`, as
 * its next wait opens, which may be any moment; `nobody`, when it has gone; or `unknown`, where the Inbox restarted and
 * hasn't heard from it since: it may be either.
 */
interface QuestionAnsweredAnswer {
  readonly hears: "now" | "next" | "nobody" | "unknown";
}

type ChannelFrame =
  | { readonly kind: "ready"; readonly delivery: Taken }
  /** Somebody answered a question of this window's: nothing of the question or the answer. */
  | { readonly kind: "answered" }
  | ({ readonly kind: "hello"; readonly pending: number } & Withheld);

interface AsleepBody {
  readonly sessionId: string;
  readonly at: number;
  /**
   * The runner it ran on, whose queue says whether it runs again (githost#229). Absent where auth didn't
   * say, and then its takes aren't refused for it.
   */
  readonly runner?: string | undefined;
  /** The agent was stopped and is started again: what came meanwhile is judged as new. */
  readonly again?: true | undefined;
  /** The session ended: nothing it says from now on takes or acknowledges a message here (githost#279). */
  readonly ended?: true | undefined;
  /** The agent has a goal it hasn't said is done, so a merge of its pull request wakes it (githost#1039). */
  readonly goalOpen?: true | undefined;
}

/** `POST /left` (auth): another session went on from this one at `at` (githost#742). */
interface LeftBody {
  readonly sessionId: string;
  readonly at: number;
  /**
   * `since`: the other one knows nothing of what this one acknowledged from then on, so it's given again.
   * `to`: the other one has this one's conversation, and answers for its acknowledgments. It may be the one this one
   * was to go on from, which goes on itself when this one didn't start (githost#1018).
   */
  readonly next: { readonly since: number } | { readonly to: string };
}

/** The machine an agent is held on, and its person by account id. */
interface WaitsOn {
  readonly machine: string;
  readonly personId: number;
}

/** `POST /waits` (auth): why a message to the agent would wait now, as of `at` (githost#200). */
interface WaitsBody {
  /** A key of the causes table or what holds it on a person (@githost/lib/causes), or null while what's sent is taken up. */
  readonly waits: string | null;
  /** Held on a person, on their codespace or computer: what that shows as, and who they are. */
  readonly on?: WaitsOn | undefined;
  readonly at: number;
}

/** Which watch: a repository's watches are named by their watcher, so the id is the repository's. */
interface WatchCopyRef {
  readonly repoId: number;
  readonly watchId: string;
}

/** What a watch that answers once waits on (`run/41`), why, and when it ends unanswered. */
interface WatchOnceCopy {
  readonly thing: string;
  readonly why: string;
  readonly expiresAt: number;
}

/**
 * The principal's copy of a watch, as the repository's stream puts it (`inbox/watch-put`, the
 * Repo's watches-ops.ts): ref null is the default branch; paths are the globs.
 */
interface WatchCopy extends WatchCopyRef {
  readonly ref: string | null;
  readonly paths: readonly string[];
  /** Set on a watch that answers once: what it waits on, in place of paths. */
  readonly once?: WatchOnceCopy | undefined;
}

interface Watch extends WatchCopy {
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly lastRangAt: number | null;
}

interface InvolvedQuery {
  readonly q: string;
  readonly cursor: string | null;
  readonly limit: number;
}

interface InvolvedAnswer {
  readonly items: readonly (Involved & { readonly repoId: number })[];
  readonly next: string | null;
}

type MuteKind = "repo" | "thread" | "subject";

interface Mute {
  readonly kind: MuteKind;
  readonly label: string;
  /** The repository's id, the thread's id, or the subject's key. */
  readonly key: string;
  /**
   * What it holds back: the repository's id, or for a thread or subject the subject's key
   * (`<repoId>|<Type>|<id>`, as `Issue|12`), so a list can name it without another read.
   */
  readonly target: string;
  /** The repository it's in (a repository mute's own id); null for an account notice's subject, and in a list when its owner doesn't read it now. */
  readonly repoId: number | null;
  readonly until: number | null;
  readonly createdAt: number;
}

/** Quiet hours: no push between start and end (minutes after midnight) in the zone (IANA). */
interface Quiet {
  readonly start: number;
  readonly end: number;
  readonly zone: string;
}

/** A browser's PushSubscription. The endpoint is a credential: it's never answered back. */
interface Subscription {
  readonly endpoint: string;
  readonly keys: { readonly p256dh: string; readonly auth: string };
}

/** At most this many push devices per account. */
const MAX_DEVICES = 10;

/** 422 `full`: the sentence the PUT answers past MAX_DEVICES. */
const DEVICES_FULL_MESSAGE =
  "at most " +
  String(MAX_DEVICES) +
  " devices: remove one in Settings › Notifications first";

/**
 * 422 `push-service`: the sentence for a subscription whose endpoint isn't at a known push service.
 * The allowlist is the Inbox's own check, since the Inbox is what posts to the endpoint (an SSRF
 * guard): fcm.googleapis.com, *.push.services.mozilla.com, *.push.apple.com, *.notify.windows.com,
 * and the origins PUSH_ORIGINS names. Callers check only the subscription's shape.
 */
const PUSH_SERVICE_MESSAGE =
  "subscription must be a browser's PushSubscription (endpoint at a known push service, keys.p256dh, keys.auth)";

/**
 * `PUT /devices/:deviceId`. The caller picks the id (web: a hash of the endpoint, so one endpoint
 * is one device). A renewed subscription (the service worker's pushsubscriptionchange) names the
 * deviceId it replaces in `renews`, and keeps that device's name and quiet hours unless these give
 * new ones. 422 `full` past MAX_DEVICES, 422 `push-service` for an endpoint not allowed.
 */
interface DevicePut {
  readonly subscription: Subscription;
  /** Required unless `renews` is set. */
  readonly name: string | null;
  readonly quiet: Quiet | null;
  readonly renews: string | null;
}

/** `POST /devices/:deviceId/test`: what the push service answered the test push. */
interface DeviceTestAnswer {
  readonly result: "sent" | "gone" | "retry" | "refused";
}

/** `PATCH /devices/:deviceId`: rename, or set or clear quiet hours. */
interface DevicePatch {
  readonly name?: string | undefined;
  readonly quiet?: Quiet | null | undefined;
}

interface Device {
  readonly deviceId: string;
  readonly name: string;
  /** How it's reached: "webpush" today. */
  readonly channel: "webpush";
  /** The push service's host, for the reader ("Apple", "Google"); never the endpoint. */
  readonly pushService: string;
  readonly quiet: Quiet | null;
  readonly createdAt: number;
  /** When a push last reached it, or a test did. */
  readonly lastUsedAt: number | null;
}

/**
 * `POST /marks/:thing`: a read marker for something that isn't a thread (a project's
 * record). Moves it to `at` unless it's already later (two tabs can't move it back);
 * `at: 0` only reads.
 */
interface MarkBody {
  readonly at: number;
}

interface MarkAnswer {
  /** Where the mark stood before this call; null if never set. */
  readonly previous: number | null;
}

/** `POST /visit`: where "since" counts from, the start of the visit before this one; null on a first. */
interface VisitAnswer {
  readonly since: number | null;
}

/** One hour's counters (push-sql.ts Counter says each); `hour` is the hour's start. */
interface StatsHour {
  readonly hour: number;
  readonly delivered: number;
  readonly pushed: number;
  readonly pushes: number;
  readonly taken: number;
  readonly takes: number;
  readonly nil: number;
  readonly fold: number;
}

/** The wake queue's messages (auth consumes them; apps/auth's isWakeQueueMessage until lib holds it). */
type WakeMessage =
  | {
      readonly kind: "wake";
      readonly agentId: number;
      /** ≤ 100 ids. */
      readonly authors: readonly number[];
      /** What its first author did that waits, the others named and how many (lib's Inbound.WakeMessage, as `asked` is). */
      readonly from?: Inbound.WakeFrom | undefined;
      readonly also?: readonly Inbound.WakeFrom[] | undefined;
      readonly count?: number | undefined;
      /** The newest its owner, or someone in its chain, addressed to it. */
      readonly asked?: Inbound.WakeAsked | undefined;
      /** What each of them wrote last, in each conversation. */
      readonly wrote?: readonly Inbound.WakeWrote[] | undefined;
      readonly reasons: readonly string[];
      /** When the newest of it happened. */
      readonly newest?: number | undefined;
      /** When it's said again if nothing listens by then; absent: this is the last. */
      readonly again?: number | undefined;
      readonly at: number;
    }
  | {
      /**
       * Nothing has listened for a while; or it was woken as often as it's tried, and nothing has listened
       * since. `took`: it listens again after a wake or a gone.
       */
      readonly kind: "gone" | "gave-up";
      readonly agentId: number;
      readonly at: number;
    }
  | {
      readonly kind: "took";
      readonly agentId: number;
      readonly at: number;
      /** It's the agent's live window, named by its generation: its session's own. */
      readonly window?: true | undefined;
    }
  /** Lines only others asked for wait: let in if a budget covers the agent, or else what an owner of its organization wrote. */
  | {
      readonly kind: "cover";
      readonly agentId: number;
      /** Each writer's newest message among them, newest first (lib's Inbound.CoverMessage). */
      readonly wrote?: readonly Inbound.WakeWrote[] | undefined;
      readonly at: number;
    };

/** What a client needs to call an Inbox (backend-client): the namespace, and the caller's seal for this call. */
interface InboxDomainAccess {
  /** The namespace binding, as far as the client uses it (env.InboxDomain satisfies it). */
  readonly InboxDomain: { getByName(name: string): DomainStub };
  readonly token: string | undefined;
}

/** A page by opaque cursor. */
interface PageQuery {
  readonly cursor: string | null;
  /** 1–100. */
  readonly limit: number;
  /** Items to pass over first; 0 when absent. */
  readonly skip?: number | undefined;
}

/** A repository the principal watches, and since when: its copy of the Repo's row. */
interface RepoSubscription {
  readonly repoId: number;
  readonly at: number;
}

interface SubscriptionsAnswer {
  readonly subscriptions: readonly RepoSubscription[];
  readonly next: string | null;
}

/** A watch that answers once, as something its principal waits on. */
interface WatchWaits {
  readonly repoId: number;
  /** What it's on: `run/41`, `commit/<sha>`, `issue/12` or `pull/7`. */
  readonly thing: string;
  /** When it stops counting as waiting, in ms. */
  readonly until: number;
}

/** `GET /watches/waiting`: the watch that answers once the principal waits on longest; null for none. */
interface WatchesWaiting {
  readonly waiting: WatchWaits | null;
  /** The newest others (inbox-domain.ts MAX_WAITS in all), for whoever knows that the first doesn't count (githost#1161). */
  readonly others: readonly WatchWaits[];
}

interface WatchesAnswer {
  readonly watches: readonly Watch[];
  readonly next: string | null;
}

interface MutesAnswer {
  readonly mutes: readonly Mute[];
  readonly next: string | null;
}

interface MutePut {
  /** What's muted, in words: an issue's title, a repository's full name. */
  readonly label: string;
  readonly until: number | null;
}

interface DevicesAnswer {
  readonly devices: readonly Device[];
}

interface StatsAnswer {
  readonly hours: readonly StatsHour[];
}

/**
 * `POST /messages`: a message from the sender (the principal) to this Inbox's owner, delivered as a
 * Message thread. Mutes apply.
 */
interface MessageBody {
  readonly text: string;
  /** The repository it's about, if any. */
  readonly repoId: number | null;
  /** The sender can't go on without an answer, by its own word (githost/githost#653), or takes back the question it asked (false). Absent: it didn't say. */
  readonly asks?: boolean | undefined;
  /**
   * When the page it was written on was drawn, for a person who wrote it where the recipient's own messages
   * to them are shown (its page): those from before then have been seen (githost#730). Absent elsewhere.
   */
  readonly shownAt?: number | undefined;
  /**
   * The id of the recipient's message to them that this one was written under, for a person who wrote it
   * where only that one is shown (its row in the Agents list): that one has been seen, and no other
   * (githost#730). Absent elsewhere.
   */
  readonly answers?: string | undefined;
  /** The sender's own id for this send (githost/githost#858): sent again with it, the message arrives once. */
  readonly sentId?: string | undefined;
}

interface MessageAnswer {
  readonly messageId: string;
  /** An earlier send with the same `sentId` had already arrived, and stands; `same`: with these words. */
  readonly sentBefore?: { readonly same: boolean };
  /** It may not be read right away: to an agent, from outside its tree. Absent otherwise. */
  readonly uncertain?: true;
  /**
   * Why it won't be taken up now, a key of the causes table (githost#200): said only to a sender whose
   * words would start the agent's turn, never with `uncertain`. Absent while it will be.
   */
  readonly waits?: string;
  /** The sender's own codespace or computer it's held on, as it shows; to anyone else, `waits` alone. */
  readonly waitsOn?: string;
  /** Who has it, where the recipient is a retired agent; absent when the recipient does. */
  readonly to?: StandIn;
  /** Sent while the sender's other acts are refused (held-ops.ts): what it can't do, and why. */
  readonly held?: Held;
}

/** The state an agent was in when a message went through for it anyway (githost#77). */
interface Held {
  readonly state: "suspended" | "grant-not-home" | "narrowed";
  /** Said of the agent, for whoever it wrote to: "it was stopped by mona". */
  readonly why: string;
}

/**
 * `GET /messages/:messageId`, asked by its sender, this Inbox's owner, or whoever answers for either:
 * when it was sent, and when it was read, which for an agent is when its session took it in
 * (ack_delivery). Null until then. Absent where a person read it and the message isn't from one of
 * their own agents: when a person reads is theirs.
 */
interface MessageState {
  readonly messageId: string;
  readonly sentAt: number;
  readonly readAt?: number | null;
}

/**
 * Who sends a message, as their credential says, and the program a person sent it through (lib's
 * viaOf), if any.
 */
type Sender = Pick<
  ClaimsPrincipal,
  "kind" | "id" | "login" | "owner" | "chain" | "session"
> & { readonly via?: string | undefined };

/** `POST /forwarded/deliveries`: what was addressed to a retired agent, for who stands in for it. */
interface ForwardedDeliveries {
  readonly deliveries: readonly Delivery[];
}

/** `POST /forwarded/message`: a message sent to `meantFor`, a retired agent. */
interface ForwardedMessage {
  readonly sender: Sender;
  readonly message: MessageBody;
  readonly meantFor: number;
  /** Its id, when it was already delivered to `meantFor`: heard once, however often it's sent. */
  readonly id: string | null;
  /** When it was written, when it's passed on later than that. */
  readonly written?: number | undefined;
}

/** `POST /answered`: this Inbox's owner wrote to `from`, an agent that answers to them, at `at`. */
interface AnsweredBody {
  readonly from: number;
  readonly at: number;
  /** They wrote on a page that showed what `from` had sent them by then (MessageBody). */
  readonly shownAt?: number | undefined;
  /** They wrote under this one message of `from`'s, by its id (MessageBody). */
  readonly answers?: string | undefined;
}

/**
 * `POST /subjects/judged`: this Inbox's owner called `from`'s goal done, or not yet, at `at`. What githost had
 * told them of the goal by then is read (goalMessageId). So is what `from` had written to them on the goal's
 * issue or pull request, where it has one, and done answers what it had asked there. What it writes after that
 * stands, and so does what anyone else writes there.
 *
 * Or `from` is `gone`, retired say: what it had asked there needs no answer (githost#886), and what it had written,
 * and what they'd been told of its goal, is still to be read. `closed`: they closed its question themselves, so what it
 * had written there is read; what they'd been told of its goal still isn't.
 */
interface JudgedBody {
  /** The goal's issue or pull request; both null where it names none. */
  readonly repoId: number | null;
  readonly number: number | null;
  readonly from: number;
  readonly at: number;
  readonly done: boolean;
  readonly gone?: true | undefined;
  /** With `gone`. */
  readonly closed?: true | undefined;
}

/** `PUT /retired`. */
interface RetiredBody {
  readonly at: number;
}

/**
 * What's ready for the Inbox's owner on a subject (slots/asks.ts): something gone wrong (an account's
 * own notice: an agent stopped, a budget spent; a failed build), or something asked of them by name (a
 * review, a run to approve, a key, an invitation, an assignment, a mention, anything else whose reason
 * wakes), or their own pull request with changes requested or approved. Incidents, one cause stopping many agents, are Home's read 1, not the Inbox's.
 */
type AskKind =
  | "failed"
  | "build"
  | "review"
  | "changes"
  | "approved"
  | "approval"
  | "key"
  | "transcripts"
  | "permission"
  | "invitation"
  | "assigned"
  | "mention"
  | "ask";

/** Every AskKind, for a front to check a `kinds` it was given before any call. */
const ASK_KIND_NAMES: readonly AskKind[] = [
  "failed",
  "build",
  "review",
  "changes",
  "approved",
  "approval",
  "key",
  "transcripts",
  "permission",
  "invitation",
  "assigned",
  "mention",
  "ask",
];

const isAskKind = (v: unknown): v is AskKind =>
  ASK_KIND_NAMES.some((k) => k === v);

/** One subject ready for the owner. */
interface ReadyAsk {
  readonly kind: AskKind;
  /** The slot's (and its thread's) key. */
  readonly key: string;
  /** Its thread, to mark read from where the ask is shown (githost#1173). Absent where it has none yet, and on what isn't a slot's ask. */
  readonly thread?: number | undefined;
  readonly repo: RepoRef | null;
  readonly subject: Subject;
  readonly reason: string;
  /** Since when it has been ready, with `times` only: a page shows no age. */
  readonly at?: number | undefined;
  /** Whose act asked it: who asked for the review, invited them, asked for changes. Null where it isn't known. */
  readonly by: number | null;
  /**
   * What was written there that @mentions someone, unheard by the owner or a question they haven't answered,
   * newest first: who wrote it and the paragraphs that do. The front, which knows the owner's login, quotes the one naming them.
   */
  readonly mentions: readonly ReadyMention[];
  /** Read already, and still waiting on them. */
  readonly read: boolean;
  /**
   * Somebody waits on their answer there: a person who mentioned them, or an agent that said it can't go on
   * without it. Read or not, until they write there (asks.ts awaited).
   */
  readonly asks: boolean;
  /** Others whose questions wait there too, and since when, the newest first (githost#1162): `by` asked last. Their words, where they're kept, are in `mentions`. Absent for none. */
  readonly others?:
    | readonly {
        readonly by: number;
        readonly at: number;
        /** Which comment, review comment or review it's in, where the slot says. */
        readonly wrote?: ReadyMention["wrote"] | undefined;
      }[]
    | undefined;
  /** A review they gave, asked for again because the pull request's author replied to it (slots-ops.ts answered). */
  readonly replied?: true | undefined;
  /** What an agent asks to be allowed, for a `permission`; null for any other kind. */
  readonly step: ReadyStep | null;
}

/** A step an agent asks its person to allow. */
interface ReadyStep {
  /** After "asks to": "run a command". */
  readonly wants: string;
  /** The command, or the file; "" where it isn't known. Shown on a signed-in page, and never on a phone's lock screen. */
  readonly what: string;
  /** What the agent says a command is for: its own claim. "" where it says nothing. */
  readonly why: string;
  /** The agent has stopped, and waits for the answer; false while it goes on with other work. */
  readonly waits: boolean;
  /** Nothing else happens there until it's answered: Claude Code stands still for it, partway through a turn. */
  readonly held: boolean;
}

interface ReadyMention {
  readonly by: number;
  readonly passages: readonly string[];
  /** Which comment, review comment or review it is: a link opens there. */
  readonly wrote: { readonly what: WroteWhat; readonly id: number };
  /** The first of its author's here, all of it to WHOLE_CHARS, and its paragraphs' count (githost#1160): it may be what they wait on. Absent for the rest, and where only its beginning was kept. */
  readonly whole?:
    | { readonly text: string; readonly paragraphs: number }
    | undefined;
}

/** `GET /ready`'s groups: one kind in one repository, the newest asked first, at most 3 each. */
interface ReadyGroup {
  readonly kind: AskKind;
  readonly repoId: number | null;
  readonly asks: readonly ReadyAsk[];
  /** More of this kind wait in this repository than the group holds. */
  readonly more: boolean;
}

/**
 * `GET /ready`: what's ready for the owner, the newest asked first, whatever its kind; a
 * group comes where its newest does. At most `limit` (20) asks in all. `more`: others wait that weren't
 * read. Never a count.
 */
interface ReadyAnswer {
  readonly groups: readonly ReadyGroup[];
  readonly more: boolean;
  /**
   * With `waiting`: the repository of each unread mention it left out, since whoever wrote it doesn't say that they
   * wait, and of each issue or pull request assigned to the owner where somebody wrote something unread. A list of what waits says how many there are, and doesn't guess which of them ask something (githost#388).
   */
  readonly mentioned?: readonly number[] | undefined;
  /** With `waiting`: the newest of those, so the list can say who wrote and how their words begin (githost#157). */
  readonly news?: readonly MentionNews[] | undefined;
}

/** An unread mention nobody says they wait on, or something unread on what's assigned to the owner, and the repository it's in. */
interface MentionNews {
  readonly repoId: number;
  readonly ask: ReadyAsk;
  /** On what's assigned to them: the newest unread there, its opening words, whomever it names. */
  readonly said?:
    | {
        readonly by: number;
        readonly words: string;
        readonly wrote: ReadyMention["wrote"];
      }
    | undefined;
}

/** An issue or pull request someone asked the owner on, as `GET /asked` takes it. */
interface AskedOn {
  readonly repoId: number;
  readonly type: "Issue" | "PullRequest";
  readonly number: number;
}

/** What was written on one of them that @mentions someone, a question not yet answered first, then newest first, whether or not the owner has read it. */
interface AskedThere extends AskedOn {
  readonly mentions: readonly ReadyMention[];
  /**
   * When the owner last answered everybody there, or put it all away. Whoever asked before then waits no more, and whoever
   * asked since does. Null for never, or not known.
   */
  readonly over: { readonly at: number; readonly answered: boolean } | null;
  /** The same of one asker's question alone, by account id: anybody else who asked there still waits. */
  readonly overFor?:
    | { readonly by: number; readonly at: number; readonly answered: boolean }
    | undefined;
}

/** A message to the owner, by its id, in the words it was sent in, cut to MAX_ASKED_TEXT. */
interface AskedMessage {
  readonly id: string;
  readonly text: string;
  /** When they answered it: they've written to its sender since, and had seen it by then. Whether the sender has read that isn't known here. */
  readonly answeredAt: number | null;
}

/** `GET /asked`: those of the asked that hold any such words, or where a question is over, and the messages asked for. */
interface AskedAnswer {
  readonly asked: readonly AskedThere[];
  readonly messages: readonly AskedMessage[];
}

/** The most `GET /asked` takes of each. */
const MAX_ASKED = 50;
/** The most of a message it gives, in characters. */
const MAX_ASKED_TEXT = 1_200;

export type {
  AskedOn,
  AskedThere,
  AskedMessage,
  AskedAnswer,
  AskKind,
  ReadyAsk,
  ReadyMention,
  ReadyStep,
  ReadyGroup,
  ReadyAnswer,
  MentionNews,
  Wrote,
  WroteWhat,
  Referenced,
  Unblocked,
  Quiet,
  Subscription,
  MarkBody,
  MarkAnswer,
  VisitAnswer,
  MessageBody,
  Held,
  MessageAnswer,
  MessageState,
  Sender,
  ForwardedDeliveries,
  AnsweredBody,
  JudgedBody,
  ForwardedMessage,
  RetiredBody,
  InboxDomainAccess as DomainAccess,
  PageQuery,
  RepoSubscription,
  SubscriptionsAnswer,
  WatchesAnswer,
  WatchesWaiting,
  WatchWaits,
  MutesAnswer,
  MutePut,
  DevicesAnswer,
  DevicePatch,
  StatsAnswer,
  ThreadPlace,
  InboxRef as Ref,
  InboxVal as Val,
  RepoRef,
  ActorRef,
  Chain,
  Relation,
  SubjectType,
  WriterStands,
  Subject,
  ReachChoice,
  Stands,
  Reason,
  WatchMatch,
  SlotState,
  Change,
  NetChange,
  Involved,
  Delivery,
  Hidden,
  Thread,
  ThreadsQuery,
  ThreadsAnswer,
  CountAnswer,
  SubjectsReadAnswer,
  ReadAnswer,
  ReadBody,
  SubjectsReadBody,
  UnreadBody,
  Taken,
  ChannelFrame,
  Scope,
  Withheld,
  AcknowledgedAnswer,
  AgainAnswer,
  TakeAnswer,
  Waiter,
  LetInMessages,
  PersonSaid,
  QuestionAnsweredBody,
  QuestionAnsweredAnswer,
  AsleepBody,
  LeftBody,
  WaitsBody,
  WaitsOn,
  WatchCopy,
  WatchOnceCopy,
  DoneFacet,
  WatchCopyRef,
  Watch,
  InvolvedQuery,
  InvolvedAnswer,
  MuteKind,
  Mute,
  DevicePut,
  DeviceTestAnswer,
  Device,
  StatsHour,
  WakeMessage,
};
/**
 * What the `answer` facet of a delivery says where whoever wrote it takes their question back (slots/asks.ts ANSWER):
 * it ends the one the slot holds where they asked it, and nobody else's.
 */
const TAKEN_BACK = "-";

export {
  TAKEN_BACK,
  MAX_ASKED,
  MAX_ASKED_TEXT,
  ASK_KIND_NAMES,
  DEVICES_FULL_MESSAGE,
  isAskKind,
  LINES_MAX,
  MAX_DEVICES,
  PUSH_SERVICE_MESSAGE,
  inboxObjectName as objectName,
};
