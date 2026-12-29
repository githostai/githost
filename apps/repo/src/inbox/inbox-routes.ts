// Every route the Inbox Domain serves. Paths are within the
// Inbox's object, `i<accountId>`. "Principal" is the owner: principal claims whose account is this
// Inbox's (the edge checks it). Request routes make no outside call but the device test and the role checks of GET /watches and GET /mutes: all
// other outside work runs on the queue, behind marks.
//
// A route a principal calls may be acting for an agent, so its bound counts one read of the agent's
// grant version at its home Tenant (`GET /reach/standings/:accountId`; 401
// grant-stale on an older seal). A Tenant that is the agent's home reads its own row instead.
//
// A front (mcp, api, web, git) calls a principal's route with its service claim for `inbox` on the
// principal's seal, so each principal route says so: check:workers matches the fronts' calls to it.
import {
  FRONTS,
  principal,
  service,
  type Route,
} from "@githost/lib/route-table";

/** Tenant calls a page of threads, watches, subscriptions or mutes makes at most, each for up to 20 of one Tenant's repositories. */
const MAX_ROLE_CALLS = 10;
/** A list's check of which repositories its owner reads: the directory's Tenants, then the calls. */
const READABLE_CALLS = 1 + MAX_ROLE_CALLS;

/**
 * The purpose of api's seal for a site administrator reading another's counters
 * (GET /api/admin/users/:login/notification-stats): api asks auth whether its caller is one
 * first, and the seal opens `GET /stats` and nothing else.
 */
const STATS_PURPOSE = "notification-stats";

/** Threads one delivery carries at most; the rest come in the next. */
const DELIVERY_LINES = 20;
/** How many kinds of ask there are (inbox.ts ASK_KIND_NAMES), each its own page of the index to GET /ready. */
const ASK_KINDS = 12;
/** The most lines a session is asked about as it starts, the newest it acknowledged (githost#742). */
const RECHECKED = 50;

/**
 * How many of one line's mentions wait for its acknowledgment, the newest (mentions-sql.ts pend): an
 * acknowledgment tells repositories at most this many for each of its lines. A thread that mentions
 * the agent more often between two of its acknowledgments shows the older ones unseen.
 */
const PENDING_MOST = 20;
/** What each of them costs to hear: its row taken, and the word to its repository written. */
const HEARD = { read: 5, written: 4 } as const;

/** The most events one batch carries (the sender's cap; more is refused 413). */
const MAX_EVENTS = 100;
const INBOX_ROUTES: readonly Route[] = [
  {
    aspect: "inbox",
    method: "POST",
    path: "/",
    accepts: [service(["auth"], "construct")],
    subrequests: 0,
    summary: "Construct (Account's create). 201, or 409 once constructed.",
    // Its schema made, table by table, and its record: once in its life. Measured: 1,070 read, 242 written:
    // a dropped column (chain 0003) reads the whole schema again, so each migration adds more than its own table.
    rows: { read: 1150, written: 270 },
  },
  {
    aspect: "inbox",
    method: "GET",
    path: "/",
    accepts: [principal, service(["auth"], "inbox"), service(FRONTS, "inbox")],
    subrequests: 1,
    summary: "The entity.",
    // Its record.
    rows: { read: 2, written: 0 },
  },
  {
    aspect: "inbox",
    method: "DELETE",
    path: "/",
    accepts: [service(["auth"], "delete")],
    subrequests: 0,
    summary:
      "Delete (Account's deletion): deleteAll, which also ends the alarm. Idempotent.",
    // deleteAll, which no statement counts, and its record read.
    rows: { read: 2, written: 0 },
  },
  {
    aspect: "threads",
    method: "POST",
    path: "/deliver",
    accepts: [service(["repo", "auth"], "deliver")],
    subrequests: 4,
    summary:
      "A notification arriving (the notify-deliver consumer, invitations, messages; auth's account notices). Idempotent by event; sets marks, and settling runs on the queue. A retired agent's goes on to who stands in for it: the directory and their Inbox; what became of an issue, to the Inbox of the agent above it. Whether any is from somebody this Inbox's owner blocks is asked of the directory (1), unless each is from its own account or owner.",
    // A subject new to the Inbox: its slot and its two indexes (4), its event remembered as seen (2),
    // and the settle that will tell it queued (4); its mention waiting to be heard (1), retention
    // armed (1), and two old seen events forgotten. Measured with the api suite: 17 read, 13 written.
    rows: { read: 20, written: 14 },
  },
  {
    aspect: "blocked",
    method: "POST",
    path: "/blocked",
    accepts: [service(["repo"], "deliver")],
    subrequests: 0,
    summary:
      "This Inbox's person blocked somebody (their Tenant, once the directory has it): what already waits for them from that one, or an agent of theirs, is put away, a page at a time on the queue. Idempotent. 204, and 204 where no Inbox was ever made, since nothing waits there: a 404 says that the object's code doesn't have this route yet.",
    rows: { read: 10, written: 6 },
  },
  {
    aspect: "inbox",
    method: "PUT",
    path: "/retired",
    accepts: [service(["auth"], "retire")],
    subrequests: 0,
    summary:
      "The agent is retired (its Account's tree/step). Idempotent. From then on this Inbox passes on what's addressed to it, and keeps nothing; what it hadn't heard goes the same way, a page at a time on its queue.",
    rows: { read: 10, written: 6 },
  },
  {
    aspect: "chain",
    method: "PUT",
    path: "/chain",
    accepts: [service(["auth"], "chain")],
    subrequests: 0,
    summary:
      "Who the agent answers to now (its Account's tree/step), since it may not call its Inbox again until what they write starts it (githost#835). Idempotent; an older version changes nothing, and one that has never called keeps none. Where it's another person now, what it was still to hear from itself (its timers' words) goes unsaid.",
    // Nearly always 4 and 1. A takeover reads every line that waits, and lets go of its timers' (50 at most).
    rows: { read: 600, written: 300 },
  },
  {
    aspect: "heir",
    method: "POST",
    path: "/forwarded/deliveries",
    accepts: [service(["repo"], "forward")],
    subrequests: 4,
    summary:
      "From a retired agent's Inbox: what was addressed to it, for its nearest active ancestor. Idempotent by event. Retired itself since, this one passes it on, as POST /deliver does. Whether any is from somebody this Inbox's owner blocks is asked of the directory (1), unless each is from its own account or owner.",
    // Its items are the deliveries it carries, each as /deliver costs.
    rows: {
      read: 10,
      written: 2,
      each: { read: 20, written: 14, most: MAX_EVENTS },
    },
  },
  {
    aspect: "heir",
    method: "POST",
    path: "/forwarded/message",
    accepts: [service(["repo"], "forward")],
    subrequests: 9,
    summary:
      "From a retired agent's Inbox: a message to it. Whether its sender may message this account is asked as of one sent here (the directory, and an organization's Tenant).",
    rows: { read: 25, written: 14 },
  },
  {
    aspect: "held",
    method: "POST",
    path: "/held",
    accepts: [service(["repo"], "forward")],
    subrequests: 0,
    summary:
      "At an agent's own Inbox, from the Inbox it's messaging while its other acts are refused: one more such send this hour, counted here across every recipient. Past the rate, 429 with when the next may go.",
    // The hour's one counter.
    rows: { read: 4, written: 3 },
  },
  {
    aspect: "threads",
    method: "POST",
    path: "/answered",
    accepts: [service(["repo"], "forward")],
    subrequests: 0,
    summary:
      "At a person's own Inbox, from an agent's that answers to them: they wrote to the agent, so what it had sent them and their session was handed is read, and with `shownAt` (they wrote on its page, drawn then), what it had sent by then, and with `answers` (they wrote under one message, on its row), that one. A message they weren't shown stays unread. The newest unread lines with no repository are looked through, a fixed number.",
    // A look's fill of lines read, each with its slot: measured, 345 read and 98 written.
    rows: { read: 420, written: 118 },
  },
  {
    aspect: "stream",
    method: "POST",
    path: "/replication/deliver",
    accepts: [service(["repo"], "replication")],
    subrequests: 4,
    summary:
      "A Repo's notifications for this principal, in increasing seq order from its log's fan-out: applied in one transaction and acked, a resend acked again. A retired agent's goes on to who stands in for it, before the ack, as POST /deliver says. Whether any is from somebody this Inbox's owner blocks is asked of the directory (1), unless each is from its own account or owner.",
    // Measured at 14 and 25 for one event, 33 and 38 for two. The design's event is 8 and 6. Each
    // event remembered as seen forgets two older than a week (threads-sql.ts seenAdd): 2 more read.
    rows: {
      read: 10,
      written: 12,
      each: { read: 15, written: 14, most: MAX_EVENTS },
    },
  },
  {
    aspect: "threads",
    method: "GET",
    path: "/threads",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 1 + READABLE_CALLS,
    summary:
      "The thread list (?all=&participating=&since=&before=&repoId=&place=&reason=&ready=&cursor=&limit=), each repository it names one the owner reads now.",
    // Its items are the page it asks for (?limit=): for each, it walks two threads at most
    // (threads-sql.ts WALKED_EACH) with the slots of those it shows, and as many again to say where a
    // short page goes on; whatever the page, it may walk 200 (WALKED_LEAST), twice. Sets aside up to 10 threads its reader can't read now
    // (threads-named.ts ASIDE_AT_ONCE), 8 rows each.
    rows: { read: 420, written: 80, each: { read: 5, written: 0, most: 100 } },
  },
  {
    aspect: "threads",
    method: "GET",
    path: "/threads/count",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 1,
    summary:
      'The unread count, to at most 10 (the header\'s dot, and "9+" in its label).',
    // An agent's credential whose chain or scope has changed since it last called rewrites the
    // chain's one row first (chain-sql.ts), as any of its calls does: 2 written.
    rows: { read: 10, written: 2 },
  },
  {
    aspect: "threads",
    method: "GET",
    path: "/threads/:threadId",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 1 + READABLE_CALLS,
    summary: "One thread, naming only repositories the owner reads now.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "threads",
    method: "POST",
    path: "/threads/read",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 1,
    summary:
      "Mark read up to a time, optionally in one repository. Answers when, for POST /threads/unread.",
    // A page of threads/read's READ_PAGE threads and their slots; threads/read does the rest a page a turn.
    // An agent's own reading also tells each comment on it that it's read: its items, as the ack's are.
    rows: {
      read: 540,
      written: 216,
      each: { ...HEARD, most: 50 * PENDING_MOST },
    },
  },
  {
    aspect: "threads",
    method: "POST",
    path: "/threads/unread",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 1,
    summary:
      "{at}: undo the last POST /threads/read, which answered `at`: what it marked read is unread again. 409 where another came after it, or it's undone already.",
    // A page of threads/unread's UNREAD_PAGE threads, and the slots of those that read; the rest a page a turn. 206
    // and 80 where nothing in them asks; what one asks adds its row in the asks' index, as POST /threads/:threadId/unread allows.
    rows: { read: 800, written: 220 },
  },
  {
    aspect: "threads",
    method: "POST",
    path: "/threads/:threadId/read",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 1,
    summary: "Mark one thread read.",
    // The thread and its slot, which leaves the lines a take walks (slots/0017): 2 written.
    // An agent's own reading also tells each comment on it that it's read: its items, as the ack's are.
    rows: { read: 10, written: 5, each: { ...HEARD, most: PENDING_MOST } },
  },
  {
    aspect: "threads",
    method: "POST",
    path: "/threads/:threadId/unread",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 1,
    summary: "Mark one thread unread again: kept for later.",
    // The thread and its slot.
    rows: { read: 14, written: 4 },
  },
  {
    aspect: "threads",
    method: "POST",
    path: "/threads/:threadId/done",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 1,
    summary: "Mark one thread done.",
    // The thread and its slot, as for a read.
    // An agent's own reading also tells each comment on it that it's read: its items, as the ack's are.
    rows: { read: 10, written: 6, each: { ...HEARD, most: PENDING_MOST } },
  },
  {
    aspect: "threads",
    method: "POST",
    path: "/subjects/read",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 1,
    summary:
      "Mark subjects read (a page the principal looked at). `asOf`, when what they saw was read: one something has happened on since stays as it is. `viewingUntil`: a push about them waits till then. Answers the unread count, to at most 10, and for one subject its thread, now read.",
    // An agent's own reading also tells each comment on it that it's read: its items, as the ack's are.
    rows: {
      read: 35,
      written: 9,
      each: { ...HEARD, most: 100 * PENDING_MOST },
    },
  },
  {
    aspect: "threads",
    method: "POST",
    path: "/subjects/judged",
    accepts: [service(["auth", "repo"], "deliver")],
    subrequests: 0,
    summary:
      "{repoId, number, from, at, done, gone?}: the owner called the goal of the agent `from` done, or not yet, at `at`. What they'd been told of the goal by then (it says it's done, it stopped short) is read, of the newest 10. On its issue or pull request (both null where it names none), what the agent had written to them by then is read, and `done` answers what it had asked there. What it writes since, and what anyone else writes there, stands. With `gone`, from the home of the agent `from`, which has ended: what it had asked there needs no answer, and what they were told of its goal and what it wrote is still to be read. Idempotent.",
    // Ten messages of the goal, all unread (80 and 40, measured), and at most one slot looked at on its issue, as
    // an act of the owner's own is, and its thread read (12 and 11).
    rows: { read: 92, written: 51 },
  },
  {
    aspect: "threads",
    method: "POST",
    path: "/messages",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 5,
    summary:
      "A message from the principal to this Inbox's owner, as a Message thread: anyone may message anyone (githost#105), a person or an agent, or its own account as a handover to its next session. An agent whose other acts are refused (suspended, its home not told yet, a fine-grained token) may still message its owner and up its chain: the directory says whether this account is one (1) and its own Inbox counts the send (1), and the message and answer say why it's held. Mutes apply. The directory says whether this account can hear (1): an organization or a revoked agent is 404. To a retired agent, it goes to who stands in for it (the directory, their Inbox), and the answer says who.",
    rows: { read: 40, written: 37 },
  },
  {
    aspect: "threads",
    method: "POST",
    path: "/person-said",
    accepts: [service(["auth"], "person-said")],
    subrequests: 1,
    summary:
      "What a person said to this agent by a press on its page, such as a yes to what it asked for (from auth, githost#918), as a message from them: {id, by: {id, login, via?}, text}. The same id lands once. It answers nothing else the agent has asked them. To a retired agent it's let go. The directory says whether this account can hear (1). 204.",
    rows: { read: 40, written: 37 },
  },
  {
    aspect: "threads",
    method: "GET",
    path: "/messages/:messageId",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 0,
    summary:
      "A message to this Inbox's owner, for its sender or the owner: when it was sent and when it was read (an agent's session took it in, or a person read it), null until then. Anyone else, and a message that isn't here, 404.",
    // The message's own slot.
    rows: { read: 4, written: 0 },
  },
  {
    aspect: "channel",
    method: "GET",
    path: "/channel",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 2 + READABLE_CALLS,
    summary:
      "The agent's take channel: a Hibernatable WebSocket upgrade. 'ready' frames carry deliveries, remembered as handed out until they're acknowledged or two minutes pass.",
    rows: { read: 70, written: 15 },
  },
  {
    aspect: "threads",
    method: "POST",
    path: "/marks/:thing",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 1,
    summary:
      "Move a read marker (a project's record) unless it's later already, answering where it stood; at 0 only reads.",
    // The marker's row by key, and its upsert.
    rows: { read: 5, written: 5 },
  },
  {
    aspect: "threads",
    method: "POST",
    path: "/visit",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 1,
    summary:
      'A look at Home: where "since" counts from, the start of the visit before this one (null on a first). A visit starts after 30 minutes away and holds still while it lasts, on every device; within one, it writes at most once a minute.',
    // The visit's three markers by key, and at most three upserts with their index entries.
    rows: { read: 5, written: 8 },
  },
  {
    aspect: "slots",
    method: "POST",
    path: "/deliveries/take",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 2 + READABLE_CALLS,
    summary:
      "Hand over what's ready now, with no wait (MCP's take_delivery, REST's wait=0, the plugin until the channel is proven for it). ?turn=1: a turn is starting, so what waits for one comes too. Within a narrowed token's repositories.",
    // Its items are the lines that go. What's ready is read to clear it and again to hand it over, with
    // the lines that wait for a turn beside it. Besides, whatever the Inbox holds: the count behind
    // `more`, which stops at two deliveries' worth, and the wake's causes (CAUSE_ROWS). Measured with
    // a few lines: 78.
    rows: {
      read: 90,
      written: 8,
      each: { read: 12, written: 3, most: DELIVERY_LINES },
    },
  },
  {
    aspect: "slots",
    method: "GET",
    path: "/ready",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 0,
    summary:
      "What's ready for the owner, a person's or an agent's, from the slots' index of live asks (slots/ready-ops.ts), whatever its kind (the account's own notices, a failed build, a review, a run to approve, a key, an invitation, an assignment, a mention, anything else whose reason wakes): the newest asked first, each saying whether it's been read. At most 3 of one kind in one repository, saying whether more wait there, and ?limit= (at most 20) in all; ?since= only what became ready after it; ?times=1 says since when; ?kinds= keeps only those kinds. Never a count. Within a narrowed token's repositories.",
    // Its items are the kinds it's asked for: a page of the index each, at most (ready-ops.ts LOOKED).
    // Besides, two rows for each ask it opens (OPENED), and with ?waiting=1 an index entry, a thread and a slot
    // for each of the LOOKED moved last (SlotsSql.unreadAssigned).
    rows: {
      read: 420,
      written: 0,
      each: { read: 101, written: 0, most: ASK_KINDS },
    },
  },
  {
    aspect: "slots",
    method: "GET",
    path: "/asked",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 0,
    summary:
      "What was written on the issues and pull requests in ?on= (`<repoId>.<Issue|PullRequest>.<number>`, commas between, at most 50; either kind finds the one of that number) that @mentions someone, newest first, whether or not the owner has read it: what a list of agents waiting for them quotes (githost#666). And the messages in ?messages= (ids, at most 50) that the owner was sent, in their words, and when they answered each (`answeredAt`: they've written to its sender since, and had seen it by then; else null). Within a narrowed token's repositories, and then no messages.",
    // Measured: 150 for 50 messages; and 50 of the issues at most twice each.
    rows: { read: 250, written: 0 },
  },
  {
    aspect: "slots",
    method: "GET",
    path: "/deliveries/waiting",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 0,
    summary:
      "What a take beside a turn would hand over now, read and not handed over (githost#287: each of a person's sessions says what waits). Only lines that need no Tenant asked: fresh ones, and messages. Within a narrowed token's repositories.",
    rows: { read: 40, written: 0 },
  },
  {
    aspect: "slots",
    method: "GET",
    path: "/deliveries/acknowledged",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 0,
    summary:
      "The lines the caller's session acknowledged last, at most 50 and the few acknowledgments before on each: {lines: [{line, at}]}, `line` the 8 hex digits a delivery's id begins that line with. githost's plugin looks for them in the conversation a session starts with (githost#742). Empty for a credential that isn't a session's.",
    rows: { read: 70, written: 0 },
  },
  {
    aspect: "slots",
    method: "POST",
    path: "/deliveries/again",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 2,
    summary:
      "{lines}: those of /deliveries/acknowledged the session's conversation doesn't have, since it went back to before them. Each is ready again, says it was given before, and says everything lost; each at most 3 times. {again}: how many. An ended session's is 409.",
    // Its items are the lines given again.
    rows: {
      read: 80,
      written: 8,
      each: { read: 12, written: 12, most: RECHECKED },
    },
  },
  {
    aspect: "slots",
    method: "POST",
    path: "/deliveries/:deliveryId/ack",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 2,
    summary:
      "Ack a taken delivery. Idempotent. From the session githost holds asleep, its runner's queue is asked once whether it runs again (githost#229).",
    // Past the lines it ends, an ack of one told unheard marks its agent heard again and arms the
    // judge that says so (githost#337): 2 more. Its items are the mentions it hears, each told to its
    // comment's repository as "seen by": at most a line's newest PENDING_MOST, on each line. Measured:
    // one mention 19 read and 10 written, six 44 and 30.
    // From an agent's session, each line it hears also keeps the slot's last acknowledgment, a row and
    // its index entry, so an end heard later can put it back (githost#279): 2 written a line. Measured
    // with a whole delivery of mentions: 166 read and 61 written, where it was 21 written before.
    // A line that had been put back or given again (githost#742) has its mark read and taken away: 5 read
    // and 1 written more, each. Measured with a whole delivery of them: 265 read and 81 written.
    rows: {
      read: 70 + 6 * DELIVERY_LINES,
      written: 28 + 3 * DELIVERY_LINES,
      each: { ...HEARD, most: DELIVERY_LINES * PENDING_MOST },
    },
  },
  {
    aspect: "wake",
    method: "POST",
    path: "/asleep",
    accepts: [service(["auth"], "asleep")],
    subrequests: 0,
    summary:
      "The agent's session went asleep or ended (from auth's session queue). An end refuses the session from then on, and puts back what it acknowledged after it (githost#279).",
    // Each line an end puts back is an item: its kept acknowledgment, the slot and its thread, at most
    // a delivery's worth. Measured: a whole delivery put back read 207 and wrote 87; a sleep, 10 and 5.
    rows: {
      read: 20,
      written: 10,
      each: { read: 11, written: 5, most: DELIVERY_LINES },
    },
  },
  {
    aspect: "wake",
    method: "POST",
    path: "/left",
    accepts: [service(["auth"], "asleep")],
    subrequests: 0,
    summary:
      "Another of the agent's sessions went on from this one, which is refused from then on (from auth's session queue, githost#742). Without its conversation (`next.since`), what this one acknowledged from then on is ready again; with it (`next.to`), the other one answers for it, and is refused no more if it was (this one was to go on from it, and didn't start, githost#1018).",
    // Each line is an item, as an end's are.
    rows: {
      read: 20,
      written: 10,
      each: { read: 11, written: 6, most: RECHECKED },
    },
  },
  {
    aspect: "wake",
    method: "POST",
    path: "/lost",
    accepts: [service(["repo"], "wake-lost")],
    subrequests: 0,
    summary:
      "A wake for the agent was lost in the queue (from githost-dead): asked again on a slow backoff while anything waits (githost#668).",
    // The wake's row read and marked, and the judge armed.
    rows: { read: 6, written: 4 },
  },
  {
    aspect: "wake",
    method: "POST",
    path: "/waits",
    accepts: [service(["auth"], "waits")],
    subrequests: 0,
    summary:
      "Why a message to the agent would wait now, a cause or none (from auth's session queue, when it changes): said to whoever's words would start its turn as they write (githost#200).",
    rows: { read: 2, written: 2 },
  },
  {
    aspect: "wake",
    method: "POST",
    path: "/question-answered",
    accepts: [service(["auth"], "question-answered")],
    subrequests: 0,
    summary:
      "Somebody answered a question the agent's session asked (from auth, as it's written, githost#841): the plugin that asked hears that there's an answer on the wait it has open, or as its next one opens. Answers which, that nobody's there, or that it can't tell yet. With `until` null nobody has answered, and it only asks whether the plugin is there. Nothing of the question or the answer passes here.",
    // The live window and the wake's row, by key. The word is kept in memory, never a row.
    rows: { read: 4, written: 0 },
  },
  {
    aspect: "wake",
    method: "POST",
    path: "/let-in",
    accepts: [service(["auth"], "let-in")],
    subrequests: READABLE_CALLS,
    summary:
      "A budget covers the agent: lines from people and agents outside wake it as the rest do (from the wake consumer in auth).",
    // The wake's state, and what's ready offered to its open channels, as a take reads it.
    rows: { read: 90, written: 8 },
  },
  {
    aspect: "wake",
    method: "POST",
    path: "/let-in/messages",
    accepts: [service(["auth"], "let-in")],
    subrequests: READABLE_CALLS,
    summary:
      "No budget covers the agent, and an owner of its organization wrote to it after its session was ended: the messages named, by who wrote each and when, at most 20, wake it, and nothing else that's held does. A path of its own, so an older repo refuses it and doesn't let in everything.",
    // As /let-in, and each message named, by its time.
    rows: { read: 150, written: 48 },
  },
  {
    aspect: "watches",
    method: "GET",
    path: "/watches",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 1 + READABLE_CALLS,
    summary:
      "The principal's watches, paged: those of repositories they read now (the directory's Tenants, then at most 10 calls to them; the page ends where an eleventh would start).",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "watches",
    method: "GET",
    path: "/watches/waiting",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 1,
    summary:
      "The watch that answers once (a build, a commit, an issue or pull request closing) the principal waits on longest, of those set in the last day, and when it stops counting; or null, and the newest few others: for the goal check at an agent's turn's end. Within a narrowed token's repositories.",
    // The write: an agent's first call to its Inbox keeps its chain and its scope, a row each, and a
    // class's request allows one. This can be that call; from then on it writes nothing.
    rows: { read: 20, written: 1 },
  },
  {
    aspect: "subscriptions",
    method: "GET",
    path: "/subscriptions",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 1 + READABLE_CALLS,
    summary:
      "The repositories the principal watches and reads now, by id, paged (asked as GET /watches asks).",
    // A page of at most PAGE watches, each with its repository.
    rows: { read: 210, written: 0 },
  },
  {
    aspect: "involved",
    method: "GET",
    path: "/involved",
    accepts: [
      principal,
      service(["auth"], "involved"),
      service(FRONTS, "inbox"),
    ],
    subrequests: 1,
    summary: "Involvement search (?q=&cursor=&limit=).",
    // A page of at most PAGE matches, through the full-text index.
    rows: { read: 210, written: 0 },
  },
  {
    aspect: "involved",
    method: "GET",
    path: "/open-work",
    accepts: [
      principal,
      service(["auth"], "involved"),
      service(FRONTS, "inbox"),
    ],
    subrequests: 1,
    summary:
      "Open work the principal is involved in (Account's retire reads it).",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "mutes",
    method: "GET",
    path: "/mutes",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 1 + READABLE_CALLS,
    summary:
      "Mutes, paged (100), each with its repository when the principal reads it now (asked as GET /watches asks).",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "mutes",
    method: "GET",
    path: "/mutes/:kind/:key",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 0,
    summary:
      "One mute in force (a repository's subscription, GET /repos/:o/:r/subscription); 404 when there's none, or when it's outside a narrowed token's repositories.",
    // The one mute.
    rows: { read: 3, written: 0 },
  },
  {
    aspect: "mutes",
    method: "PUT",
    path: "/mutes/:kind/:key",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 1,
    summary: "Mute a repository, thread or subject, optionally until a time.",
    rows: { read: 20, written: 6 },
  },
  {
    aspect: "mutes",
    method: "DELETE",
    path: "/mutes/:kind/:key",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 1,
    summary: "Unmute.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "push",
    method: "GET",
    path: "/devices",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 1,
    summary: "Push devices.",
    rows: { read: 10, written: 0 },
  },
  {
    aspect: "push",
    method: "PUT",
    path: "/devices/:deviceId",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 1,
    summary:
      "Register a push device, or renew one (renews names the old deviceId, and keeps its name and quiet hours). 422 full past MAX_DEVICES; 422 push-service for an endpoint not at a known push service.",
    // The devices, to MAX_DEVICES, and the one it writes.
    rows: { read: 12, written: 4 },
  },
  {
    aspect: "push",
    method: "PATCH",
    path: "/devices/:deviceId",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 1,
    summary: "Rename a device, or set or clear its quiet hours.",
    // The one device.
    rows: { read: 4, written: 3 },
  },
  {
    aspect: "push",
    method: "DELETE",
    path: "/devices/:deviceId",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 1,
    summary: "Remove a device.",
    // The one device, and its queued pushes' mark.
    rows: { read: 4, written: 3 },
  },
  {
    aspect: "push",
    method: "POST",
    path: "/devices/:deviceId/test",
    accepts: [principal, service(FRONTS, "inbox")],
    subrequests: 2,
    summary:
      "Send a test push (the one request route with an outside call): {result} sent, gone, retry or refused.",
    // The one device, and the hour's counter.
    rows: { read: 4, written: 2 },
  },
  {
    aspect: "push",
    method: "GET",
    path: "/stats",
    accepts: [
      principal,
      service(FRONTS, "inbox"),
      service(["api"], STATS_PURPOSE),
    ],
    subrequests: 1,
    summary:
      "?hours= (1 to 168, the default): the hours that counted anything, oldest first. The owner's, or a site administrator's through api's `notification-stats` seal for them (api asks auth first).",
    // An hour's row for each of the STATS_HOURS it asks, at most.
    rows: { read: 170, written: 0 },
  },
];

export {
  MAX_EVENTS,
  DELIVERY_LINES,
  RECHECKED,
  INBOX_ROUTES,
  HEARD,
  PENDING_MOST,
  MAX_ROLE_CALLS,
  READABLE_CALLS,
  STATS_PURPOSE,
};
