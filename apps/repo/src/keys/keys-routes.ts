// The keys Domain's routes, within its object `r<repoId>` or an account's `a<id>`, and Repo's at `/keys`, which decide
// who may and pass the call on (an account's Tenant does for its own: tenant/account-keys).
import {
  FRONTS,
  principal,
  service,
  type Route,
} from "@githost/lib/route-table";

const MANAGE = service(["repo"], "keys");
/** A front asking for its caller (mcp's ask_for_key): what may be done is the caller's, as on a principal's seal. */
const COLLAB = service(FRONTS, "collab");

const KEYS_ROUTES: readonly Route[] = [
  {
    aspect: "keys",
    method: "GET",
    path: "/names",
    accepts: [MANAGE],
    subrequests: 0,
    // Rows: The saved keys and the secrets kept here, at most 100 of each.
    rows: { read: 210, written: 0 },
    summary:
      "The names of the keys and secrets kept here, and each key's number: SavedNames.InKeys. For a repository's telling its owner's home (saved-names), and an account's Tenant for its own.",
  },
  {
    aspect: "keys",
    method: "POST",
    path: "/asks",
    accepts: [MANAGE],
    subrequests: 0,
    // Rows: At most MAX_ASKS asks and the agent's own, read: 123 read and 3 written with 19 open. A quarter more. (keys-domain.test.ts "rows at two sizes", githost#220)
    rows: { read: 155, written: 4 },
    summary:
      "The agent the claim is for asks for a key: Keys.AskBody and whose the repository is. 201 Keys.Asked; asked again, it replaces the last. 409 has-it, 422 asks-full.",
  },
  {
    aspect: "keys",
    method: "GET",
    path: "/asks",
    accepts: [MANAGE],
    subrequests: 0,
    // Rows: Every ask, at most MAX_ASKS: 20 read with 19. A quarter more. (keys-domain.test.ts "rows at two sizes", githost#220)
    rows: { read: 25, written: 0 },
    summary: "What agents have asked for, oldest first: Keys.AsksAnswer.",
  },
  {
    aspect: "keys",
    method: "PUT",
    path: "/asks/:id(\\d+)",
    accepts: [MANAGE],
    subrequests: 2,
    // Rows: The key saved or found among at most MAX_KEYS, and given: 344 read and 26 written with 98 keys. A quarter more. (keys-domain.test.ts "rows at two sizes", githost#220)
    rows: { read: 430, written: 33 },
    summary:
      "Answer an ask (Keys.AnswerBody): the key saved, with value, and the agent given it in one write, or the one saved already given. The payer's Tenant (1) and the agent's home (1). Keys.View.",
  },
  {
    aspect: "keys",
    method: "DELETE",
    path: "/asks/:id(\\d+)",
    accepts: [MANAGE],
    subrequests: 0,
    // Rows: One ask, moved to those that are over: 12 read and 3 written. A quarter more. (keys-domain.test.ts "rows at two sizes", githost#757)
    rows: { read: 15, written: 4 },
    summary:
      "Decline an ask: Keys.DeclineBody. 204; the alarm tells the agent and settles the lines of those told.",
  },
  {
    aspect: "keys",
    method: "DELETE",
    path: "/asks/:id(\\d+)/agent",
    accepts: [MANAGE],
    subrequests: 0,
    // Rows: As DELETE /asks/:id.
    rows: { read: 15, written: 4 },
    summary:
      "The agent the claim is for has ended (its home says so), and its ask with it, answered by nobody. 204, and again the same; 404 for another agent's. The alarm settles the lines of those told.",
  },
  {
    aspect: "keys",
    method: "GET",
    path: "/asks/:id(\\d+)",
    accepts: [MANAGE],
    subrequests: 0,
    rows: { read: 430, written: 0 },
    summary:
      "One ask, waiting or over (the last Keys.MAX_ASKS_OVER), and the key of its name now: Keys.AskAnswer.",
  },
  {
    aspect: "keys",
    method: "PUT",
    path: "/keys/:number(\\d+)/users/:agentId(\\d+)/there",
    accepts: [MANAGE],
    subrequests: 0,
    rows: { read: 12, written: 4 },
    summary:
      "What became of the key in the running machine of the agent the claim is for: {notSet}, null when it's set. 204.",
  },
  {
    aspect: "keys",
    method: "PUT",
    path: "/asks/:id(\\d+)/told",
    accepts: [MANAGE],
    subrequests: 0,
    // Rows: One ask: 3 read and 1 written. A quarter more. (keys-domain.test.ts "rows at two sizes", githost#220)
    rows: { read: 4, written: 2 },
    summary:
      "Who was told of an ask, and where its line stands: Keys.ToldBody (at most Keys.MAX_TOLD), so its answer settles their lines. 204.",
  },
  {
    aspect: "keys",
    method: "GET",
    path: "/keys/:number(\\d+)/uses",
    accepts: [MANAGE],
    subrequests: 0,
    // Rows: A page of its record of use: 3 read, at any size. A quarter more. (keys-domain.test.ts "rows at two sizes", githost#220) An account's says where each row's agent was working, a few rows more for each of a page's 100: 8 read for a page of one row, so the ceiling is worked out and not measured. (account-keys.test.ts "rows at two sizes", githost#757)
    rows: { read: 500, written: 0 },
    summary:
      "The record of use, latest first, a page of Keys.USED_PAGE (?after= from the last page): Keys.UsedAnswer.",
  },
  {
    aspect: "keys",
    method: "PUT",
    path: "/owner",
    accepts: [MANAGE],
    subrequests: 0,
    // Rows: Given to someone else, every giving, ask and key goes with its entry: 113,109 read and 113,007 written at MAX_KEYS keys of MAX_USERS agents; the record of use stays. A quarter more. (keys-domain.test.ts "rows at two sizes", githost#220)
    rows: { read: 141_400, written: 141_300 },
    summary:
      "At a transfer: Keys.Owner. Every use given before it ends; an older one than was heard is a no-op. 204.",
  },
  {
    aspect: "keys",
    method: "DELETE",
    path: "/",
    accepts: [MANAGE],
    subrequests: 0,
    // Rows: Every key and giving goes with its entry: 101,102 read and 90,619 written at MAX_KEYS keys of MAX_USERS agents; the record of use stays. A quarter more. (keys-domain.test.ts "rows at two sizes", githost#220) An account's has MAX_REPOS repositories a key besides, and what each agent's home is to hear: 187,195 read and 177,267 written at every cap. (account-keys.test.ts "rows at two sizes", githost#757)
    rows: { read: 235_000, written: 222_000 },
    summary:
      "At the repository's purge, or an account's (its Codespaces secrets with its keys; an organization's Actions secrets, in `o<id>`): everything here, for good. 204; 409 audit-not-sent until every copy of the log, and each agent's home, has heard.",
  },
  {
    aspect: "keys",
    method: "POST",
    path: "/org-removed",
    accepts: [service(["auth"], "org-removed")],
    subrequests: 1,
    // What `DELETE /` costs: it does the same.
    rows: { read: 235_000, written: 222_000 },
    summary:
      "From the Account of an organization, once nobody can restore it ({org, at} → {answer: gone | copying}), at its own keys (`a<id>`) and its Actions secrets (`o<id>`): everything here, for good, by nobody. Its Tenant has to say that the deletion at `at` stands and is over (1), or it's 409 and nothing changes. `copying` until every copy of the log, each agent's home and whoever an ask was for has heard. One with nothing in it is gone. 404 at any other account's, and a repository's.",
  },
  {
    aspect: "keys",
    method: "GET",
    path: "/keys",
    accepts: [MANAGE],
    subrequests: 0,
    // Rows: Every key (MAX_KEYS) with its count of agents and its first LISTED_USERS of them, by index: 1,101 read with 100 keys of 100 agents. A quarter more. (keys-domain.test.ts "rows at two sizes", githost#220) An account's with each key given to MAX_REPOS repositories: 10,906 read with 100 keys. (account-keys.test.ts "rows at two sizes", githost#757)
    rows: { read: 13_700, written: 0 },
    summary:
      "Every key here, with the first few who may use each: Keys.Answer. Never a key.",
  },
  {
    aspect: "keys",
    method: "POST",
    path: "/keys",
    accepts: [MANAGE],
    subrequests: 0,
    // Rows: The names of the keys there are (MAX_KEYS): 227 read and 15 written beside 99. A quarter more. (keys-domain.test.ts "rows at two sizes", githost#220) An account's is given as it's saved, about 12 rows written for each agent and repository: 71 written with 2 and 3. A hundred of each would be about 2,400, which no test does. (account-keys.test.ts "rows at two sizes", githost#757)
    rows: { read: 360, written: 3_000 },
    summary: "Save a key and where it may go: Keys.SaveBody, 201 Keys.View.",
  },
  {
    aspect: "keys",
    method: "GET",
    path: "/keys/:number(\\d+)",
    accepts: [MANAGE],
    subrequests: 0,
    // Rows: The key and every agent it's given to (MAX_USERS): 415 read with 100. A quarter more. (keys-domain.test.ts "rows at two sizes", githost#220)
    rows: { read: 520, written: 0 },
    summary: "One key: Keys.View.",
  },
  {
    aspect: "keys",
    method: "PUT",
    path: "/keys/:number(\\d+)",
    accepts: [MANAGE],
    subrequests: 1,
    // Rows: The key's view, as GET: 426 read and 3 written with 100 agents. A quarter more. (keys-domain.test.ts "rows at two sizes", githost#220)
    rows: { read: 535, written: 4 },
    summary:
      "Another value, another place, or what it's for: Keys.ChangeBody. 409 key-changed when it isn't at the version named; 422 key-needed when it would go further without the key. An agent's key, changed by other than its saver or a person who administers the repository: its saver's home says whether they're above it (1), 403 not-above; a person's key by an agent, 403 sign-in-needed.",
  },
  {
    aspect: "keys",
    method: "DELETE",
    path: "/keys/:number(\\d+)",
    accepts: [MANAGE],
    subrequests: 0,
    // Rows: The key, each giving and its record of use, each with its audit entry: 940 read and 831 written with 100 agents; more with more use (tests/system/rows.json). A quarter more. (keys-domain.test.ts "rows at two sizes", githost#220) An account's given to MAX_USERS agents and MAX_REPOS repositories: 1,921 read and 1,799 written. (account-keys.test.ts "rows at two sizes", githost#757)
    rows: { read: 2_400, written: 2_250 },
    summary: "Forget the key and everyone's use of it. 204.",
  },
  {
    aspect: "keys",
    method: "PUT",
    path: "/keys/:number(\\d+)/workflows",
    accepts: [MANAGE],
    subrequests: 0,
    // Rows: The key's view besides: 432 read and 11 written with 100 agents. A quarter more. (keys-domain.test.ts "rows at two sizes", githost#220)
    rows: { read: 540, written: 14 },
    summary:
      "Let the repository's workflows use the key: a trusted plan's CI job, from its next start. Keys.WorkflowsBody; Keys.View.",
  },
  {
    aspect: "keys",
    method: "DELETE",
    path: "/keys/:number(\\d+)/workflows",
    accepts: [MANAGE],
    subrequests: 0,
    // Rows: One giving and its entry: 17 read and 11 written. A quarter more. (keys-domain.test.ts "rows at two sizes", githost#220)
    rows: { read: 22, written: 14 },
    summary:
      "Take it away from workflows: a running job's next use fails, and no job starts with it. 204; 404 when it wasn't given.",
  },
  {
    aspect: "keys",
    method: "PUT",
    path: "/keys/:number(\\d+)/mirror",
    accepts: [MANAGE],
    subrequests: 0,
    // Rows: The key's view besides: 332 read and 11 written with 100 agents. A quarter more. (keys-domain.test.ts "rows at two sizes", githost#220)
    rows: { read: 415, written: 14 },
    summary:
      "Let the repository's mirror push with the key, through the engine's key door: Keys.MirrorBody (the write alone; who gives it is its actor). Keys.View.",
  },
  {
    aspect: "keys",
    method: "DELETE",
    path: "/keys/:number(\\d+)/mirror",
    accepts: [MANAGE],
    subrequests: 0,
    // Rows: One giving and its entry: 17 read and 11 written. A quarter more. (keys-domain.test.ts "rows at two sizes", githost#220)
    rows: { read: 22, written: 14 },
    summary:
      "Take it away from the mirror: its next use fails, and no push starts with it. 204; 404 when it wasn't given.",
  },
  {
    aspect: "keys",
    method: "GET",
    path: "/keys/named/:name",
    accepts: [MANAGE],
    subrequests: 0,
    // Rows: By its name's index: 2 read. A quarter more. (keys-domain.test.ts "rows at two sizes", githost#220)
    rows: { read: 3, written: 0 },
    summary:
      "The key named :name, as Keys.Named {number, version}, by its name's own index: for Repo's routes by name. 404 when there's none.",
  },
  {
    aspect: "keys",
    method: "GET",
    path: "/mirror/:name",
    accepts: [MANAGE],
    subrequests: 0,
    // Rows: The mirror's keys, at most MAX_KEYS: 102 read with 100. A quarter more. (keys-domain.test.ts "rows at two sizes", githost#220)
    rows: { read: 128, written: 0 },
    summary:
      "For Repo's mirror: this repository's key :name as a stand-in takes it, where it may go, and who gave it to the mirror: Keys.MirrorKeyAnswer, all null unless it's given to the mirror now. Never a key.",
  },
  {
    aspect: "keys",
    method: "PUT",
    path: "/keys/:number(\\d+)/users/:agentId(\\d+)",
    accepts: [MANAGE],
    subrequests: 3,
    // Rows: The key's view besides: 531 read and 12 written with 100 agents. A quarter more. (keys-domain.test.ts "rows at two sizes", githost#220)
    rows: { read: 665, written: 15 },
    summary:
      "Let an agent use the key: Keys.GiveBody. 422 agent-stopped, agent-ended or agent-no-access when the Tenant (1) says it couldn't; for an agent's key, 403 not-saver from any other giver, unless its saver has retired and the giver may change it (the saver's home, 1), and 422 not-below when an agent gives it to one whose chain, by the Tenant, doesn't include the giver. Its home notes the repository first (1).",
  },
  {
    aspect: "keys",
    method: "DELETE",
    path: "/keys/:number(\\d+)/users/:agentId(\\d+)",
    accepts: [MANAGE],
    subrequests: 0,
    // Rows: One giving and its entry: 19 read and 11 written. A quarter more. (keys-domain.test.ts "rows at two sizes", githost#220)
    rows: { read: 24, written: 14 },
    summary: "Take the use away: the next one fails. 204.",
  },
  {
    aspect: "keys",
    method: "POST",
    path: "/keys/take",
    accepts: [MANAGE],
    subrequests: 0,
    // Rows: everyone's of a key as many agents and repositories have as may: 1,901 read and 1,786 written; MAX_TAKEN of
    // one agent's take fewer. A quarter more. (account-keys.test.ts and keys-domain.test.ts "rows at two sizes")
    rows: { read: 2_376, written: 2_232 },
    summary:
      "Take several uses away at once: Keys.TakeBody, at most Keys.MAX_TAKEN, or everyone's of one key. One that's gone already is no refusal. 204.",
  },
  {
    aspect: "keys",
    method: "GET",
    path: "/by/:accountId(\\d+)",
    accepts: [MANAGE],
    subrequests: 0,
    rows: { read: 13_000, written: 0 },
    summary:
      "What one account saved here and the uses it gave that stand (?after=): Keys.ByAnswer, a page of Keys.BY_PAGE uses.",
  },
  {
    aspect: "keys",
    method: "GET",
    path: "/agents/:agentId(\\d+)",
    accepts: [MANAGE],
    subrequests: 0,
    // Rows: The agent's keys, at most MAX_KEYS, with who gave them: 304 read with 100. A quarter more. (keys-domain.test.ts "rows at two sizes", githost#220)
    rows: { read: 380, written: 0 },
    summary:
      "What one agent was given here and hasn't run out: Keys.Given[], at most one a key. Not whether it may use them now. For its home's list of all it has.",
  },
  {
    aspect: "keys",
    method: "GET",
    path: "/given-repos",
    accepts: [MANAGE],
    subrequests: 0,
    // Two rows each, at most Keys.MAX_GIVEN_REPOS and one more; those that have run out are read past.
    rows: { read: 1_000, written: 0 },
    summary:
      "An organization's keys given to repositories, which whoever writes there has while they work there: Keys.GivenRepos, at most 300 with `more` past them. For its Tenant, which keeps those one agent has.",
  },
  {
    aspect: "keys",
    method: "GET",
    path: "/held",
    // api asks for a start's list, on its own claim for the agent auth named (its start-keys.ts).
    accepts: [service(["engine", "api"], "key")],
    subrequests: 1,
    // Rows: The agent's keys, at most MAX_KEYS: 100 read with 100. A quarter more. (keys-domain.test.ts "rows at two sizes", githost#220) An organization's, with those given to the repository besides: 305 read with 100 keys. (account-keys.test.ts "rows at two sizes", githost#757)
    rows: { read: 385, written: 0 },
    summary:
      "The keys this agent may use now, for its container's stand-ins: Keys.HeldAnswer. Asks the Tenant (1); a key an agent saved only while this one is below it.",
  },
  {
    aspect: "keys",
    method: "PUT",
    path: "/nearer",
    accepts: [service(["api"], "key")],
    subrequests: 0,
    // At most MAX_HELD keys: one checked, and one kept or taken away, each.
    rows: { read: 96, written: 32 },
    summary:
      "The nearer keys the claim's agent started with in place of its keys of the same names here: Keys.NearerBody, so each key's page says so. 204.",
  },
  {
    aspect: "keys",
    method: "POST",
    path: "/use",
    // The engine names the agent from how it started the container, never from what the container says.
    // api's is for an agent's session in its person's own codespace, once auth has said whose it is.
    accepts: [
      service(["engine", "api"], "key"),
      service(["engine"], "job-key"),
      service(["engine"], "mirror-key"),
    ],
    subrequests: 1,
    // Rows: MAX_USES uses at once, each a row of its record: 259 read and 32 written with 32. A quarter more. (keys-domain.test.ts "rows at two sizes", githost#220) An organization's, asked of the agent and of the repository it works in: 356 read and 34 written with 32, the same at 3 agents and at 100. (account-keys.test.ts "rows at two sizes", githost#757)
    rows: { read: 445, written: 45 },
    summary:
      "May each of these requests of an agent's (at most 32) carry its key now: Keys.UseBody to Keys.UseAnswer, in order. Asks the Tenant once (1), whose chain for the agent must include the saver of a key an agent saved. On the engine's job-key claim, a CI job's: Keys.JobUseBody, judged by the job's row here, with no call. On its mirror-key claim, the repository's mirror's: Keys.MirrorUseBody, only this repository's keys given to the mirror, with no call.",
  },
  {
    aspect: "keys",
    method: "PUT",
    path: "/jobs/:jobId(\\d+)",
    accepts: [MANAGE],
    subrequests: 0,
    // Rows: The workflows' keys, at most MAX_HELD given: 240 read and 33 written with 99 given to workflows. A quarter more. (keys-domain.test.ts "rows at two sizes", githost#220)
    rows: { read: 300, written: 42 },
    summary:
      "As Repo's ci/pump starts a trusted plan's job: Keys.JobBody. Keys.JobAnswer: the keys given to workflows that its workflow names, less any a workflow secret of that name shadows (named in `shadowed`), at most 32. The job may use them until endsAt or DELETE. Repeating it is the same.",
  },
  {
    aspect: "keys",
    method: "DELETE",
    path: "/jobs/:jobId(\\d+)",
    accepts: [MANAGE],
    subrequests: 0,
    // Rows: The job's keys, at most MAX_HELD: 99 read and 33 written with 32. A quarter more. (keys-domain.test.ts "rows at two sizes", githost#220)
    rows: { read: 124, written: 42 },
    summary:
      "The job is over or stopped: its next use fails. 204, also when there was no such job.",
  },
  {
    aspect: "keys",
    method: "PUT",
    path: "/keys/:number(\\d+)/repositories/:repoId(\\d+)",
    accepts: [MANAGE],
    subrequests: 0,
    rows: { read: 3_300, written: 14 },
    summary:
      "An organization's key given to a repository of its own, from its Tenant: Keys.GiveRepoBody. Any agent that may write there has it while it works there. Keys.View. 422 repositories-full.",
  },
  {
    aspect: "keys",
    method: "DELETE",
    path: "/keys/:number(\\d+)/repositories/:repoId(\\d+)",
    accepts: [MANAGE],
    subrequests: 0,
    rows: { read: 24, written: 14 },
    summary:
      "Taken from the repository: the next request by an agent that has it only there is refused. 204.",
  },
  {
    aspect: "keys",
    method: "PUT",
    path: "/keys/:number(\\d+)/passed/:agentId(\\d+)",
    accepts: [MANAGE],
    subrequests: 3,
    // Rows: 18 written, and the uses its own came through read, at most MAX_USERS with a step each. (account-keys.test.ts "rows at two sizes", githost#757)
    rows: { read: 1_000, written: 23 },
    summary:
      "The agent the claim is for lets one below it use a key it was given and may pass on, for no longer than it may: Keys.PassBody, from its home. Whether its own use stands (1), whether the other may use it (1), and that one's home (1). 204. 403 not-yours-to-pass, 422 not-below, 422 came-from-it for an agent its own use came through.",
  },
  {
    aspect: "keys",
    method: "DELETE",
    path: "/keys/:number(\\d+)/passed/:agentId(\\d+)",
    accepts: [MANAGE],
    subrequests: 0,
    rows: { read: 720, written: 3_000 },
    summary:
      "What the agent the claim is for passed to that one, taken back, and what that one passed on in turn. 204.",
  },
];

/** Repo's own, for people: `can()` (at most 1), then the keys object (1). */
const REPO_KEYS_ROUTES: readonly Route[] = [
  {
    aspect: "keys",
    method: "POST",
    path: "/keys/asks",
    accepts: [principal, COLLAB],
    subrequests: 11,
    // Rows: Its own: 1 read, at any size; the keys object's are its route's. A quarter more. (keys-domain.test.ts "rows at two sizes", githost#220)
    rows: { read: 2, written: 0 },
    summary:
      "An agent with a role here asks for a key it lacks: {name, where, why}. 201 the ask, with `reached`: the logins of those told (key-asks.md). can() (1), the keys object (1), the directory (1), canNow for at most 3 people (3), a delivery to at most 3 (3), the agent's home (1), and who was told kept (1).",
  },
  {
    aspect: "keys",
    method: "GET",
    path: "/keys/asks",
    accepts: [principal],
    subrequests: 2,
    // Rows: Its own: 1 read, at any size; the keys object's are its route's. A quarter more. (keys-domain.test.ts "rows at two sizes", githost#220)
    rows: { read: 2, written: 0 },
    summary: "What agents have asked for (secrets:write): Keys.AsksAnswer.",
  },
  {
    aspect: "keys",
    method: "PUT",
    path: "/keys/asks/:id(\\d+)",
    accepts: [principal],
    subrequests: 2,
    // Rows: Its own: 1 read, and the names' telling marked before the keys object is asked and after (saved-names-mark.ts): 4 written, at any size.
    rows: { read: 8, written: 6 },
    summary:
      "Answer an ask (secrets:write, a person): {value?, where?, until?, mayPassOn?}. Keys.View. can() (1) and the keys object (1).",
  },
  {
    aspect: "keys",
    method: "DELETE",
    path: "/keys/asks/:id(\\d+)",
    accepts: [principal],
    subrequests: 2,
    // Rows: Its own: 1 read, at any size; the keys object's are its route's. A quarter more. (keys-domain.test.ts "rows at two sizes", githost#220)
    rows: { read: 2, written: 0 },
    summary:
      "Decline an ask (secrets:write): {because?}. 204. can() (1) and the keys object (1).",
  },
  {
    aspect: "keys",
    method: "GET",
    path: "/keys/asks/:id(\\d+)",
    accepts: [principal],
    subrequests: 2,
    // Rows: Its own, as every route's here; the keys object's are its route's.
    rows: { read: 2, written: 0 },
    summary:
      "One ask, waiting or over (secrets:write): Keys.AskAnswer. can() (1) and the keys object (1).",
  },
  {
    aspect: "keys",
    method: "GET",
    path: "/keys",
    accepts: [principal],
    subrequests: 2,
    // Rows: Its own: 1 read, at any size; the keys object's are its route's. A quarter more. (keys-domain.test.ts "rows at two sizes", githost#220)
    rows: { read: 2, written: 0 },
    summary: "The repository's keys (secrets:write): Keys.Answer.",
  },
  {
    aspect: "keys",
    method: "POST",
    path: "/keys",
    accepts: [principal],
    subrequests: 2,
    // Rows: Its own: 1 read, and the names' telling marked before the keys object is asked and after (saved-names-mark.ts): 4 written, at any size.
    rows: { read: 8, written: 6 },
    summary:
      "Save a key (secrets:write, a person, or an agent on its own token: keys-http.ts): {name, about?, value, where, sure?}. 201 Keys.View; nobody may use it yet.",
  },
  {
    aspect: "keys",
    method: "GET",
    path: "/keys/:number(\\d+)",
    accepts: [principal],
    subrequests: 2,
    // Rows: Its own: 1 read, at any size; the keys object's are its route's. A quarter more. (keys-domain.test.ts "rows at two sizes", githost#220)
    rows: { read: 2, written: 0 },
    summary: "One key (secrets:write): Keys.View.",
  },
  {
    aspect: "keys",
    method: "PUT",
    path: "/keys/:number(\\d+)",
    accepts: [principal],
    subrequests: 2,
    // Rows: Its own: 1 read, and the names' telling marked before the keys object is asked and after (saved-names-mark.ts): 4 written, at any size.
    rows: { read: 8, written: 6 },
    summary:
      "Change a key or where it may go (secrets:write, a person; for an agent's key, its saver, those above it, or a person who administers the repository): {version, about?, value?, where?, sure?}.",
  },
  {
    aspect: "keys",
    method: "DELETE",
    path: "/keys/:number(\\d+)",
    accepts: [principal],
    subrequests: 2,
    // Rows: Its own: 1 read, and the names' telling marked before the keys object is asked and after (saved-names-mark.ts): 4 written, at any size.
    rows: { read: 8, written: 6 },
    summary: "Remove a key (secrets:write). 204.",
  },
  {
    aspect: "keys",
    method: "PUT",
    path: "/keys/:number(\\d+)/workflows",
    accepts: [principal],
    subrequests: 2,
    // Rows: Its own: 1 read, at any size; the keys object's are its route's. A quarter more. (keys-domain.test.ts "rows at two sizes", githost#220)
    rows: { read: 2, written: 0 },
    summary:
      "Let the repository's workflows use a key (secrets:write, a person): {until?}. Keys.View.",
  },
  {
    aspect: "keys",
    method: "DELETE",
    path: "/keys/:number(\\d+)/workflows",
    accepts: [principal],
    subrequests: 2,
    // Rows: Its own: 1 read, at any size; the keys object's are its route's. A quarter more. (keys-domain.test.ts "rows at two sizes", githost#220)
    rows: { read: 2, written: 0 },
    summary:
      "Take a key away from the repository's workflows (secrets:write). 204.",
  },
  {
    aspect: "keys",
    method: "PUT",
    path: "/keys/:number(\\d+)/mirror",
    accepts: [principal],
    subrequests: 2,
    // Rows: Its own: 1 read, at any size; the keys object's are its route's. A quarter more. (keys-domain.test.ts "rows at two sizes", githost#220)
    rows: { read: 2, written: 0 },
    summary:
      "Let the repository's mirror push with a key (secrets:write, a person): {}. Keys.View.",
  },
  {
    aspect: "keys",
    method: "DELETE",
    path: "/keys/:number(\\d+)/mirror",
    accepts: [principal],
    subrequests: 2,
    // Rows: Its own: 1 read, at any size; the keys object's are its route's. A quarter more. (keys-domain.test.ts "rows at two sizes", githost#220)
    rows: { read: 2, written: 0 },
    summary:
      "Take a key away from the repository's mirror (secrets:write). 204; 404 when it wasn't given.",
  },
  {
    aspect: "keys",
    method: "PUT",
    path: "/keys/:number(\\d+)/users/:agentId(\\d+)",
    accepts: [principal],
    subrequests: 2,
    // Rows: Its own: 1 read, at any size; the keys object's are its route's. A quarter more. (keys-domain.test.ts "rows at two sizes", githost#220)
    rows: { read: 2, written: 0 },
    summary:
      "Let an agent use a key (secrets:write, a person; for an agent's key, the agent that saved it, to an agent below it, or once it has retired whoever may change it): {ownerId, until?}.",
  },
  {
    aspect: "keys",
    method: "DELETE",
    path: "/keys/:number(\\d+)/users/:agentId(\\d+)",
    accepts: [principal],
    subrequests: 2,
    // Rows: Its own: 1 read, at any size; the keys object's are its route's. A quarter more. (keys-domain.test.ts "rows at two sizes", githost#220)
    rows: { read: 2, written: 0 },
    summary: "Take an agent's use of a key away (secrets:write). 204.",
  },
  {
    aspect: "keys",
    method: "POST",
    path: "/keys/take",
    accepts: [principal],
    subrequests: 2,
    // Rows: Its own: 1 read, at any size; the keys object's are its route's. A quarter more. (keys-domain.test.ts "rows at two sizes", githost#220)
    rows: { read: 2, written: 0 },
    summary:
      "Take several uses away at once (secrets:write): {uses: [{number, user}]}, `user` an agent's id, workflows or mirror, or everyone, alone. One that's gone already is no refusal. 204.",
  },
  {
    aspect: "keys",
    method: "GET",
    path: "/keys/by/:accountId(\\d+)",
    accepts: [principal],
    subrequests: 2,
    // Rows: Its own: 1 read, at any size; the keys object's are its route's. A quarter more. (keys-domain.test.ts "rows at two sizes", githost#220)
    rows: { read: 2, written: 0 },
    summary:
      "What somebody saved here and the uses they gave that stand (secrets:write; ?after=): Keys.ByAnswer.",
  },
  {
    aspect: "keys",
    method: "GET",
    path: "/keys/:number(\\d+)/uses",
    accepts: [principal],
    subrequests: 2,
    // Rows: Its own: 1 read, at any size; the keys object's are its route's. A quarter more. (keys-domain.test.ts "rows at two sizes", githost#220)
    rows: { read: 2, written: 0 },
    summary:
      "Who used a key and when (secrets:write): Keys.UsedAnswer, latest first; ?after= for the next page.",
  },
  {
    aspect: "keys",
    method: "GET",
    path: "/keys/named/:name/uses",
    accepts: [principal],
    subrequests: 3,
    // Rows: Its own: 1 read, at any size; the keys object's are its route's. A quarter more. (keys-domain.test.ts "rows at two sizes", githost#220)
    rows: { read: 2, written: 0 },
    summary:
      "Who used a key and when, by its name (secrets:write): Keys.UsedAnswer.",
  },
  {
    aspect: "keys",
    method: "GET",
    path: "/keys/named/:name",
    accepts: [principal],
    subrequests: 3,
    // Rows: Its own: 1 read, at any size; the keys object's are its route's. A quarter more. (keys-domain.test.ts "rows at two sizes", githost#220)
    rows: { read: 2, written: 0 },
    summary: "One key by its name (secrets:write): Keys.View.",
  },
  {
    aspect: "keys",
    method: "PUT",
    path: "/keys/named/:name",
    accepts: [principal],
    subrequests: 3,
    // Rows: Its own: 1 read, and the names' telling marked before the keys object is asked and after (saved-names-mark.ts): 4 written, at any size.
    rows: { read: 8, written: 6 },
    summary:
      "Save a key by its name, or change the one of that name (secrets:write, a person, or an agent on its own token: keys-http.ts): {value, or encrypted_value and key_id sealed to the repository's public key; where (a new key's place, or another); about?; sure?}. 201 Keys.View when new, else 200. A value that doesn't open is 422, and never kept.",
  },
  {
    aspect: "keys",
    method: "DELETE",
    path: "/keys/named/:name",
    accepts: [principal],
    subrequests: 3,
    // Rows: Its own: 1 read, and the names' telling marked before the keys object is asked and after (saved-names-mark.ts): 4 written, at any size.
    rows: { read: 8, written: 6 },
    summary: "Remove a key by its name (secrets:write). 204.",
  },
  {
    aspect: "keys",
    method: "PUT",
    path: "/keys/named/:name/workflows",
    accepts: [principal],
    subrequests: 3,
    // Rows: Its own: 1 read, at any size; the keys object's are its route's. A quarter more. (keys-domain.test.ts "rows at two sizes", githost#220)
    rows: { read: 2, written: 0 },
    summary:
      "Let the repository's workflows use a key, by its name (secrets:write, a person): {until?}. Keys.View.",
  },
  {
    aspect: "keys",
    method: "DELETE",
    path: "/keys/named/:name/workflows",
    accepts: [principal],
    subrequests: 3,
    // Rows: Its own: 1 read, at any size; the keys object's are its route's. A quarter more. (keys-domain.test.ts "rows at two sizes", githost#220)
    rows: { read: 2, written: 0 },
    summary:
      "Take a key away from the repository's workflows, by its name (secrets:write). 204.",
  },
  {
    aspect: "keys",
    method: "PUT",
    path: "/keys/named/:name/mirror",
    accepts: [principal],
    subrequests: 3,
    // Rows: Its own: 1 read, at any size; the keys object's are its route's. A quarter more. (keys-domain.test.ts "rows at two sizes", githost#220)
    rows: { read: 2, written: 0 },
    summary:
      "Let the repository's mirror push with a key, by its name (secrets:write, a person): {}. Keys.View.",
  },
  {
    aspect: "keys",
    method: "DELETE",
    path: "/keys/named/:name/mirror",
    accepts: [principal],
    subrequests: 3,
    // Rows: Its own: 1 read, at any size; the keys object's are its route's. A quarter more. (keys-domain.test.ts "rows at two sizes", githost#220)
    rows: { read: 2, written: 0 },
    summary:
      "Take a key away from the repository's mirror, by its name (secrets:write). 204; 404 when it wasn't given.",
  },
  {
    aspect: "keys",
    method: "PUT",
    path: "/keys/named/:name/users/:agentId(\\d+)",
    accepts: [principal],
    subrequests: 3,
    // Rows: Its own: 1 read, at any size; the keys object's are its route's. A quarter more. (keys-domain.test.ts "rows at two sizes", githost#220)
    rows: { read: 2, written: 0 },
    summary:
      "Let an agent use a key, by its name (secrets:write, a person; for an agent's key, the agent that saved it, to an agent below it, or once it has retired whoever may change it): {ownerId, until?}. Keys.View.",
  },
  {
    aspect: "keys",
    method: "DELETE",
    path: "/keys/named/:name/users/:agentId(\\d+)",
    accepts: [principal],
    subrequests: 3,
    // Rows: Its own: 1 read, at any size; the keys object's are its route's. A quarter more. (keys-domain.test.ts "rows at two sizes", githost#220)
    rows: { read: 2, written: 0 },
    summary:
      "Take an agent's use of a key away, by its name (secrets:write). 204.",
  },
];

export { KEYS_ROUTES, REPO_KEYS_ROUTES };
