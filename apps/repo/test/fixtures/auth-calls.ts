// Every call auth makes to repo, sealed as auth seals it: the route, the purpose, and whose name the seal carries.
//
// Two suites hold to this list, one from each side, so that a call one Worker makes and the other refuses fails a
// test before it fails for people (githost/githost#1205). repo's (test/auth-calls.test.ts) sends each to the real object
// and it has to be let in. auth's stand-ins for repo's objects (apps/auth/test/workerd/judged.ts) take only calls that
// are here, so a new one fails auth's own test until it's added, with what the real object answers.
//
// A route's `accepts` names who may call it and for what, and not whose name the seal carries: `for` an account by its
// id, or `on` somebody's own seal. A handler that needs the one refuses the other, and only the real handler shows it.
import { isAgentId } from "@githost/directory/read";
import { ACCOUNTS as A, REPOS } from "./fixture.ts";

/** Whose name a seal carries: an account's, by its id; somebody's own seal, inside auth's; or theirs, bare. */
type Sealed =
  | { readonly for: number }
  | { readonly on: number }
  | { readonly bare: number };

/** How a seal names somebody, and which kind of account: a handler that answers for an agent may refuse its owner. */
const namedBy = (how: "for" | "on" | "bare", id: number): string =>
  how + (isAgentId(id) ? " an agent" : " an account");

/** The same of an entry here. */
const namedIn = (s: Sealed): string =>
  "for" in s
    ? namedBy("for", s.for)
    : "on" in s
      ? namedBy("on", s.on)
      : namedBy("bare", s.bare);

interface AuthCall {
  /** The object it calls, or "service" for RepoService. */
  readonly to: string;
  readonly name: string;
  /** The route, as its table writes it. */
  readonly route: string;
  /** Its path; `:last` is the job the newest call here made. */
  readonly path: string;
  /** The seal's purpose; null for somebody's own seal, bare, which has none. */
  readonly purpose: string | null;
  readonly sealed: Sealed;
  readonly body?: unknown;
  /** Who a machine call says it's by (x-githost-by). */
  readonly by?: number | undefined;
  /**
   * What the real object answers. Never 401 or 403: those are what this list is for. One that isn't a success has to be
   * an answer some wrong seal doesn't get, as a handler may turn one away with a 404 that says nothing.
   */
  readonly status: number;
}

const { person, stranger, org, agent, orgAgent } = A;
const { personRepo } = REPOS;
/** A time every call here is made at. */
const AT = 1_798_586_500_000;
const cause = {
  act: "f980f7dd-5362-44e1-bb29-24ac1578ca46",
  by: { kind: "user", id: person, owner: null, chain: [] },
  admin: false,
  through: { kind: "signed-in", id: null, session: null },
};
/** Accounts made for calls that change or end one for good. */
const MADE = { user: 191, org: 192, agent: 2 ** 40 + 191, repo: 591 } as const;
/** When `MADE.org` was deleted, and until when it could be restored: over, so what tells of its removal is taken. */
const OVER = { at: 1_000, until: 2_000 } as const;

const SCOUT = {
  login: "mona/scout",
  name: "mona/scout",
  email: "1099511627777+mona.scout@noreply.127.0.0.1",
  budget: false,
  model: "claude-opus-5-6",
  effort: "medium",
  fallback_model: "claude-opus-5-5",
};

const tenant = (id: number) => ({ to: "TenantDomain", name: "t" + String(id) });
const inbox = (id: number) => ({ to: "InboxDomain", name: "i" + String(id) });
const repo = (id: number) => ({ to: "RepoDomain", name: "r" + String(id) });
const queue = (id: string) => ({ to: "RunnerQueueDomain", name: "r" + id });
const keys = (id: number) => ({ to: "KeysDomain", name: "a" + String(id) });

/** Who asks for a change to an account's secrets. */
const ACTOR = {
  by: { kind: "user", id: person, owner: null, chain: [] },
  through: { kind: "signed-in", id: null, session: null },
  login: "mona",
};

/** An account's Codespaces secrets, and an organization's variables for Actions, as its settings read and change them. */
const KEYS_CALLS: readonly AuthCall[] = [
  ...(
    [
      ["codespaces", keys(org), org],
      ["codespaces-user", keys(person), person],
    ] as const
  ).flatMap(([purpose, at, id]) =>
    (
      [
        [
          "GET /codespaces/public-key",
          "/codespaces/public-key",
          undefined,
          200,
        ],
        ["GET /codespaces/secrets", "/codespaces/secrets", undefined, 200],
        [
          "GET /codespaces/secrets/:name",
          "/codespaces/secrets/NPM",
          undefined,
          404,
        ],
        [
          "PUT /codespaces/secrets/:name",
          "/codespaces/secrets/NPM",
          { actor: ACTOR },
          404,
        ],
        [
          "DELETE /codespaces/secrets/:name",
          "/codespaces/secrets/NPM",
          { actor: ACTOR },
          404,
        ],
        [
          "GET /codespaces/secrets/:name/repositories",
          "/codespaces/secrets/NPM/repositories",
          undefined,
          404,
        ],
        [
          "PUT /codespaces/secrets/:name/repositories",
          "/codespaces/secrets/NPM/repositories",
          { repoIds: [501], actor: ACTOR },
          404,
        ],
        [
          "PUT /codespaces/secrets/:name/repositories/:repoId(\\d+)",
          "/codespaces/secrets/NPM/repositories/501",
          { actor: ACTOR },
          404,
        ],
        [
          "DELETE /codespaces/secrets/:name/repositories/:repoId(\\d+)",
          "/codespaces/secrets/NPM/repositories/501",
          { actor: ACTOR },
          404,
        ],
        [
          "GET /codespaces/agents/:agentId(\\d+)",
          "/codespaces/agents/" + String(agent),
          undefined,
          200,
        ],
        ...(purpose === "codespaces"
          ? []
          : ([
              [
                "GET /codespaces/secrets/:name/agents",
                "/codespaces/secrets/NPM/agents",
                undefined,
                404,
              ],
              [
                "PUT /codespaces/secrets/:name/agents",
                "/codespaces/secrets/NPM/agents",
                { agentIds: [agent], actor: ACTOR },
                404,
              ],
              [
                "PUT /codespaces/secrets/:name/agents/:agentId(\\d+)",
                "/codespaces/secrets/NPM/agents/" + String(agent),
                { actor: ACTOR },
                404,
              ],
              [
                "DELETE /codespaces/secrets/:name/agents/:agentId(\\d+)",
                "/codespaces/secrets/NPM/agents/" + String(agent),
                { actor: ACTOR },
                404,
              ],
            ] as const)),
      ] as const
    ).map(([route, path, body, status]): AuthCall => ({
      ...at,
      route,
      path,
      purpose,
      sealed: { for: id },
      body,
      status,
    })),
  ),
  ...(
    [
      ["GET /org-variables/variables", "", undefined, 200],
      ["POST /org-variables/variables", "", {}, 422],
      ["GET /org-variables/variables/:name", "/REGION", undefined, 404],
      ["PATCH /org-variables/variables/:name", "/REGION", {}, 404],
      ["DELETE /org-variables/variables/:name", "/REGION", undefined, 404],
      [
        "GET /org-variables/variables/:name/repositories",
        "/REGION/repositories",
        undefined,
        404,
      ],
      [
        "PUT /org-variables/variables/:name/repositories",
        "/REGION/repositories",
        { repoIds: [501], actor: ACTOR },
        404,
      ],
      [
        "PUT /org-variables/variables/:name/repositories/:repoId(\\d+)",
        "/REGION/repositories/501",
        {},
        404,
      ],
      [
        "DELETE /org-variables/variables/:name/repositories/:repoId(\\d+)",
        "/REGION/repositories/501",
        undefined,
        404,
      ],
    ] as const
  ).map(([route, path, body, status]): AuthCall => ({
    to: "KeysDomain",
    name: "o" + String(org),
    route,
    path: "/org-variables/variables" + path,
    purpose: "codespaces",
    sealed: { for: org },
    body,
    status,
  })),
];

const AUTH_CALLS: readonly AuthCall[] = [
  // An account's home.
  {
    ...tenant(MADE.user),
    route: "POST /",
    path: "/",
    purpose: "construct",
    sealed: { for: MADE.user },
    body: { tenantId: MADE.user, kind: "User", firstOwner: null },
    status: 201,
  },
  {
    ...tenant(person),
    route: "POST /replication/deliver",
    path: "/replication/deliver",
    purpose: "replication",
    sealed: { for: stranger },
    body: { stream: { kind: "account", id: stranger }, events: [] },
    status: 200,
  },
  {
    ...tenant(person),
    route: "POST /replication/deliver",
    path: "/replication/deliver",
    purpose: "replication",
    sealed: { for: agent },
    body: { stream: { kind: "account", id: agent }, events: [] },
    status: 200,
  },
  {
    ...tenant(person),
    route: "POST /audit/copies",
    path: "/audit/copies",
    purpose: "audit",
    sealed: { for: person },
    body: { origin: "a" + String(person), copies: [] },
    status: 204,
  },
  {
    ...tenant(person),
    route: "POST /audit/copies",
    path: "/audit/copies",
    purpose: "audit",
    sealed: { for: agent },
    body: { origin: "a" + String(agent), copies: [] },
    status: 204,
  },
  {
    ...tenant(person),
    route: "GET /directory/repos",
    path: "/directory/repos?sort=created&direction=asc&limit=7",
    purpose: "list",
    sealed: { for: person },
    status: 200,
  },
  {
    ...tenant(person),
    route: "GET /directory/repos",
    path: `/directory/repos?ownerId=${String(agent)}&sort=created&direction=asc&limit=7`,
    purpose: "list",
    sealed: { for: agent },
    status: 200,
  },
  {
    ...tenant(org),
    route: "GET /reach/members",
    path: "/reach/members?after=0&limit=8&role=owner",
    purpose: "members",
    sealed: { for: org },
    status: 200,
  },
  {
    ...tenant(org),
    route: "POST /reach/members/which",
    path: "/reach/members/which",
    purpose: "members",
    sealed: { for: person },
    body: { ids: [person] },
    status: 200,
  },
  {
    ...tenant(org),
    route: "POST /reach/members/which",
    path: "/reach/members/which",
    purpose: "members",
    sealed: { for: agent },
    body: { ids: [person] },
    status: 200,
  },
  {
    ...tenant(org),
    route: "POST /reach/teams/which",
    path: "/reach/teams/which",
    purpose: "teams",
    sealed: { for: org },
    body: { slugs: ["a"] },
    status: 200,
  },
  {
    ...tenant(person),
    route: "GET /reach/standings/:accountId",
    path: "/reach/standings/" + String(agent),
    purpose: "replication",
    sealed: { for: agent },
    status: 200,
  },
  {
    ...tenant(person),
    route: "GET /reach/agent-keys/:accountId",
    path: "/reach/agent-keys/" + String(agent),
    purpose: "reach",
    sealed: { for: agent },
    status: 200,
  },
  {
    ...tenant(person),
    route: "POST /reach/agents/:accountId/within",
    path: `/reach/agents/${String(agent)}/within`,
    purpose: "reach",
    sealed: { for: agent },
    body: { scopes: { contents: "write" }, repos: [personRepo] },
    status: 200,
  },
  {
    ...tenant(person),
    route: "POST /reach/named",
    path: "/reach/named",
    purpose: "named",
    sealed: { on: person },
    body: { repos: [personRepo], role: "write", agentId: null, making: false },
    status: 200,
  },
  {
    ...tenant(person),
    route: "PUT /reach/access/:repoId/:accountId",
    path: `/reach/access/${String(personRepo)}/${String(agent)}`,
    purpose: "program",
    sealed: { for: person },
    body: { cause },
    status: 200,
  },
  {
    ...tenant(person),
    route: "DELETE /reach/invitations/:inviteId",
    path: "/reach/invitations/999",
    purpose: "remove",
    sealed: { for: person },
    status: 204,
  },
  {
    ...tenant(person),
    route: "GET /views/held",
    path: "/views/held",
    purpose: "remove",
    sealed: { for: person },
    status: 200,
  },
  {
    ...tenant(person),
    route: "GET /views/writes",
    path: "/views/writes?among=",
    purpose: "session",
    sealed: { for: agent },
    status: 200,
  },
  {
    ...tenant(person),
    route: "GET /views/writes",
    path: "/views/writes?among=",
    purpose: "repo-stands",
    sealed: { for: agent },
    status: 200,
  },
  {
    ...tenant(person),
    route: "GET /views/writes",
    path: "/views/writes?among=",
    purpose: "codespaces-claude",
    sealed: { for: agent },
    status: 200,
  },
  {
    ...tenant(person),
    route: "GET /usage",
    path: "/usage",
    purpose: "usage",
    sealed: { for: person },
    status: 200,
  },
  {
    ...tenant(person),
    route: "GET /usage/machines",
    path: "/usage/machines",
    purpose: "usage",
    sealed: { for: person },
    status: 200,
  },
  {
    ...tenant(person),
    route: "GET /usage/agents/:agentId/time",
    path: `/usage/agents/${String(agent)}/time?over=budget`,
    purpose: "usage",
    sealed: { for: person },
    status: 200,
  },
  {
    ...tenant(person),
    route: "GET /codespaces/use",
    path: "/codespaces/use?repoId=" + String(personRepo),
    purpose: "codespace-use",
    sealed: { for: person },
    status: 200,
  },
  {
    ...tenant(person),
    route: "PUT /codespaces/list/:accountId/:codespaceId",
    path: `/codespaces/list/${String(person)}/488ae1f3-4578-46ec-a4af-373f452e16d3`,
    purpose: "codespace-told",
    sealed: { for: person },
    body: {
      seq: 4,
      repoId: personRepo,
      size: "standard-1",
      state: "Shutdown",
      stateAt: AT,
      madeAt: AT,
      usedAt: AT,
      git: null,
      secrets: [],
      accessEndedAt: null,
    },
    status: 204,
  },
  {
    ...tenant(person),
    route: "DELETE /codespaces/list/:accountId/:codespaceId",
    path: `/codespaces/list/${String(person)}/488ae1f3-4578-46ec-a4af-373f452e16d3`,
    purpose: "codespace-told",
    sealed: { for: person },
    status: 204,
  },
  {
    ...tenant(person),
    route: "PUT /agents/goals",
    path: "/agents/goals",
    purpose: "replication",
    sealed: { for: agent },
    body: { accountId: agent, after: 0, until: AT, goals: [] },
    status: 204,
  },
  {
    ...tenant(person),
    route: "GET /agents/listing/rows",
    path: "/agents/listing/rows?ids=" + String(agent),
    purpose: "listing",
    sealed: { for: person },
    status: 200,
  },
  {
    ...tenant(person),
    route: "GET /statuses/since",
    path: "/statuses/since",
    purpose: "status",
    sealed: { for: agent },
    status: 200,
  },
  {
    ...tenant(person),
    route: "POST /timeline/answers",
    path: "/timeline/answers",
    purpose: "answer-kept",
    sealed: { for: agent },
    body: {
      id: "question-97f5fed35c0b4036836c",
      by: person,
      text: 'Chose: "Postgres"',
      via: null,
      at: AT,
      heardAt: AT,
      session: "3f742ee398871e774b8e",
      delivery: "c7fc710e",
    },
    status: 204,
  },
  {
    ...tenant(person),
    route: "GET /removal",
    path: "/removal",
    purpose: "org-removed",
    sealed: { for: org },
    status: 200,
  },
  {
    ...tenant(MADE.user),
    route: "DELETE /",
    path: "/",
    purpose: "delete",
    sealed: { for: MADE.user },
    status: 204,
  },
  // An Inbox.
  {
    ...inbox(MADE.agent),
    route: "POST /",
    path: "/",
    purpose: "construct",
    sealed: { for: MADE.agent },
    body: { accountId: MADE.agent },
    status: 201,
  },
  {
    ...inbox(agent),
    route: "PUT /chain",
    path: "/chain",
    purpose: "chain",
    sealed: { for: agent },
    body: { owner: person, chain: [person], version: 0 },
    status: 204,
  },
  {
    ...inbox(agent),
    route: "POST /deliver",
    path: "/deliver",
    purpose: "deliver",
    sealed: { for: agent },
    body: {
      event: "retired:1:1",
      repo: null,
      subject: {
        type: "AccountNotice",
        title: "mona/one was retired",
        url: "/agents/mona/one",
      },
      reason: "state_change",
      involved: null,
      actor: null,
      retiredMentionId: null,
      watch: null,
      state: null,
      look: false,
      admin: false,
      at: AT,
    },
    status: 204,
  },
  {
    ...inbox(agent),
    route: "POST /subjects/judged",
    path: "/subjects/judged",
    purpose: "deliver",
    sealed: { for: agent },
    body: { repoId: null, number: null, from: orgAgent, at: AT, done: false },
    status: 204,
  },
  {
    ...inbox(agent),
    route: "POST /let-in",
    path: "/let-in",
    purpose: "let-in",
    sealed: { for: agent },
    status: 204,
  },
  {
    ...inbox(agent),
    route: "POST /let-in/messages",
    path: "/let-in/messages",
    purpose: "let-in",
    sealed: { for: agent },
    body: { messages: [{ by: person, at: AT }] },
    status: 204,
  },
  {
    ...inbox(agent),
    route: "POST /asleep",
    path: "/asleep",
    purpose: "asleep",
    sealed: { for: agent },
    body: {
      sessionId: "c4441213ec50f72d4360",
      at: AT,
      runner: "385777d1e0334650",
      goalOpen: true,
    },
    status: 204,
  },
  {
    ...inbox(agent),
    route: "POST /left",
    path: "/left",
    purpose: "asleep",
    sealed: { for: agent },
    body: {
      sessionId: "0fc36833f8b689d344c6",
      at: AT,
      next: { to: "08b4b0ca217b939e4f3e" },
    },
    status: 204,
  },
  {
    ...inbox(agent),
    route: "POST /waits",
    path: "/waits",
    purpose: "waits",
    sealed: { for: agent },
    body: {
      waits: "codespace-sign-in",
      on: { machine: "kitchen garden", personId: person },
      at: AT,
    },
    status: 204,
  },
  {
    ...inbox(agent),
    route: "POST /person-said",
    path: "/person-said",
    purpose: "person-said",
    sealed: { for: agent },
    body: {
      id: "14a3c790f9eef8c46657a",
      by: { id: person, login: "mona" },
      text: "Allowed, once.",
    },
    status: 204,
  },
  {
    ...inbox(agent),
    route: "POST /question-answered",
    path: "/question-answered",
    purpose: "question-answered",
    sealed: { for: agent },
    body: { sessionId: "63bc35ee2060367ff4e4", live: AT, until: AT },
    status: 200,
  },
  {
    ...inbox(agent),
    route: "GET /open-work",
    path: "/open-work?limit=7",
    purpose: "involved",
    sealed: { for: agent },
    status: 200,
  },
  {
    ...inbox(MADE.agent),
    route: "PUT /retired",
    path: "/retired",
    purpose: "retire",
    sealed: { for: MADE.agent },
    body: { at: AT },
    status: 204,
  },
  {
    ...inbox(MADE.agent),
    route: "DELETE /",
    path: "/",
    purpose: "delete",
    sealed: { for: MADE.agent },
    status: 204,
  },
  // The same for a person.
  {
    ...inbox(MADE.user),
    route: "POST /",
    path: "/",
    purpose: "construct",
    sealed: { for: MADE.user },
    body: { accountId: MADE.user },
    status: 201,
  },
  {
    ...inbox(MADE.user),
    route: "POST /deliver",
    path: "/deliver",
    purpose: "deliver",
    sealed: { for: MADE.user },
    body: {
      event: "retired:1:1",
      repo: null,
      subject: {
        type: "AccountNotice",
        title: "mona/one was retired",
        url: "/agents/mona/one",
      },
      reason: "state_change",
      involved: null,
      actor: null,
      retiredMentionId: null,
      watch: null,
      state: null,
      look: false,
      admin: false,
      at: AT,
    },
    status: 204,
  },
  {
    ...inbox(MADE.user),
    route: "POST /subjects/judged",
    path: "/subjects/judged",
    purpose: "deliver",
    sealed: { for: MADE.user },
    body: { repoId: null, number: null, from: agent, at: AT, done: false },
    status: 204,
  },
  {
    ...inbox(MADE.user),
    route: "DELETE /",
    path: "/",
    purpose: "delete",
    sealed: { for: MADE.user },
    status: 204,
  },
  // A repository.
  {
    ...repo(personRepo),
    route: "GET /",
    path: "/",
    purpose: null,
    sealed: { bare: person },
    status: 200,
  },
  {
    ...repo(personRepo),
    route: "GET /refs/branches",
    path: "/refs/branches?name=main",
    purpose: null,
    sealed: { bare: person },
    status: 404,
  },
  {
    ...repo(personRepo),
    route: "GET /starts/setup",
    path: "/starts/setup?commit=",
    purpose: null,
    sealed: { bare: person },
    status: 422,
  },
  {
    ...repo(personRepo),
    route: "GET /starts/guide/check",
    path: "/starts/guide/check?role=lead",
    purpose: "session",
    sealed: { on: person },
    status: 422,
  },
  {
    ...repo(personRepo),
    route: "GET /starts/guide",
    path: `/starts/guide?role=lead&owner=${String(person)}&chain=${String(person)}`,
    purpose: "session",
    sealed: { for: agent },
    status: 422,
  },
  {
    ...repo(personRepo),
    route: "GET /starts/guide",
    path: "/starts/guide?role=lead",
    purpose: "session",
    sealed: { for: person },
    status: 422,
  },
  {
    ...repo(personRepo),
    route: "GET /starts/transcripts",
    path: `/starts/transcripts?owner=${String(person)}&chain=${String(person)}`,
    purpose: "session",
    sealed: { for: agent },
    status: 200,
  },
  {
    ...repo(personRepo),
    route: "GET /starts/unasked",
    path: `/starts/unasked?owner=${String(person)}&chain=${String(person)}`,
    purpose: "session",
    sealed: { for: agent },
    status: 200,
  },
  {
    ...repo(personRepo),
    route: "GET /starts/wiki",
    path: `/starts/wiki?owner=${String(person)}&chain=${String(person)}`,
    purpose: "session",
    sealed: { for: agent },
    status: 422,
  },
  {
    ...repo(personRepo),
    route: "POST /issues",
    path: "/issues",
    purpose: "program",
    sealed: { for: person },
    body: {
      title: "Old street names",
      body: "Old street names",
      mentions: [],
      mentionedTeams: [],
      since: AT,
    },
    status: 201,
  },
  {
    ...repo(personRepo),
    route: "POST /issues/:number(\\d+)/assignees",
    path: "/issues/1/assignees",
    purpose: "program",
    sealed: { for: person },
    body: { assignees: [agent] },
    status: 200,
  },
  {
    ...repo(personRepo),
    route: "POST /issues/:number(\\d+)/picked-up",
    path: "/issues/1/picked-up",
    purpose: "session",
    sealed: { for: agent },
    body: { ownerId: person },
    status: 204,
  },
  {
    ...repo(personRepo),
    route: "GET /issues/:number(\\d+)/still-assigned",
    path: "/issues/1/still-assigned",
    purpose: "session",
    sealed: { for: agent },
    status: 200,
  },
  {
    ...repo(personRepo),
    route: "POST /goals",
    path: "/goals",
    purpose: "goal/issue",
    sealed: { for: agent },
    body: {
      ownerId: person,
      chain: [person],
      goal: { number: 1, setBy: person, setByPerson: null },
      at: AT,
    },
    status: 200,
  },
  {
    ...repo(personRepo),
    route: "POST /spend/goal",
    path: "/spend/goal",
    purpose: "usage/goal",
    sealed: { for: agent },
    body: {
      ownerId: person,
      chain: [person],
      budgetId: agent,
      issue: { number: 1 },
      microUsd: 1_600,
      at: AT,
    },
    status: 200,
  },
  {
    ...repo(personRepo),
    route: "POST /spend/spent",
    path: "/spend/spent",
    purpose: "usage/goal",
    sealed: { for: agent },
    body: {
      ownerId: person,
      chain: [person],
      budgetId: agent,
      issue: { number: 1 },
      funded: AT,
    },
    status: 204,
  },
  {
    ...repo(personRepo),
    route: "POST /spend/rule",
    path: "/spend/rule",
    purpose: "usage/cause",
    sealed: { for: agent },
    body: {
      ownerId: person,
      budgetId: agent,
      kind: "mod",
      rule: "staleStatus",
      microUsd: 100,
      at: AT,
    },
    status: 204,
  },
  {
    ...repo(personRepo),
    route: "POST /codespaces/may-write",
    path: "/codespaces/may-write",
    purpose: "codespaces-claude",
    sealed: { for: agent },
    body: { ownerId: person, chain: [person] },
    status: 200,
  },
  {
    ...repo(personRepo),
    route: "POST /push-hooks/start-answer",
    path: "/push-hooks/start-answer",
    purpose: "pushhooks/start",
    sealed: { for: agent },
    body: {
      key: "r501.6",
      session: null,
      why: "mona/scout has no budget of its own",
    },
    status: 204,
  },
  {
    ...repo(personRepo),
    route: "POST /commits",
    path: "/commits",
    purpose: "program",
    sealed: { for: person },
    body: {
      message: "Start a program",
      edits: [{ path: "AGENTS.md", content: "# street-names\n" }],
    },
    status: 503,
  },
  {
    ...repo(personRepo),
    route: "POST /starts/pull",
    path: "/starts/pull",
    purpose: "program",
    sealed: { for: person },
    body: {
      branch: "githost/start-0123456789abcdef0123456789abcdef",
      message: "Start a program",
      title: "Start a program",
      body: "These files",
      edits: [{ path: "AGENTS.md", content: "# street-names\n" }],
    },
    status: 404,
  },
  {
    ...repo(personRepo),
    route: "GET /starts/pull/:number(\\d+)",
    path: "/starts/pull/1?role=program-lead",
    purpose: "program",
    sealed: { for: person },
    status: 404,
  },
  {
    ...repo(personRepo),
    route: "POST /hand-back",
    path: "/hand-back",
    purpose: "retire",
    sealed: { for: agent },
    body: {
      agentId: agent,
      ownerId: person,
      to: { accountId: person, ownerId: null, chain: [] },
      above: person,
      by: { accountId: person, ownerId: null },
    },
    status: 200,
  },
  {
    ...repo(MADE.repo),
    route: "POST /transfer",
    path: "/transfer",
    purpose: "retire",
    sealed: { for: person },
    body: { from: MADE.agent, to: person, toTenant: person, reason: "retire" },
    status: 200,
  },
  {
    to: "service",
    name: "",
    route: "POST /repos",
    path: "/repos",
    purpose: "program",
    sealed: { for: person },
    body: {
      owner: { id: person },
      name: "old-street-names",
      visibility: "private",
      description: "Old street names",
      cause,
    },
    status: 201,
  },
  // A computer, or an agent's machine.
  {
    ...queue("rn9"),
    route: "POST /",
    path: "/",
    purpose: "runner-joined",
    sealed: { for: person },
    body: {
      runnerId: "rn9",
      ownerId: person,
      ownerType: "User",
      name: "laptop",
      kind: "local",
      capacity: 4,
    },
    status: 201,
  },
  {
    ...queue("rn9"),
    route: "PUT /name",
    path: "/name",
    purpose: "runner-renamed",
    sealed: { for: person },
    body: { name: "Studio" },
    status: 204,
  },
  {
    ...queue("rn9"),
    route: "POST /update",
    path: "/update",
    purpose: "runner-update",
    sealed: { for: person },
    status: 409,
  },
  {
    ...queue("rn9"),
    route: "GET /placement",
    path: "/placement",
    purpose: "session",
    sealed: { for: agent },
    status: 200,
  },
  ...(
    [
      ["session", { kind: "start", session: "s-started", by: "mona" }],
      ["wake", { kind: "wake", session: "s-started" }],
      ["machine", { kind: "open", session: "s-started", by: "mona" }],
    ] as const
  ).map(([purpose, spec]): AuthCall => ({
    ...queue("rn9"),
    route: "POST /jobs",
    path: "/jobs",
    purpose,
    sealed: { for: agent },
    body: { spec: { agent: SCOUT, ...spec }, agentId: agent, ownerId: person },
    status: 201,
  })),
  {
    ...queue("rn9"),
    route: "POST /jobs/:jobId/stands",
    path: "/jobs/:last/stands",
    purpose: "session",
    sealed: { for: agent },
    body: { stands: false, why: "its issue was given to somebody else" },
    status: 204,
  },
  {
    ...queue("rn9"),
    route: "GET /machine/:op",
    path: "/machine/ls?path=",
    purpose: "machine",
    sealed: { for: agent },
    by: person,
    status: 409,
  },
  {
    ...queue("rn9"),
    route: "PUT /machine/:op",
    path: "/machine/file?path=a",
    purpose: "machine",
    sealed: { for: agent },
    by: person,
    body: "text",
    status: 409,
  },
  {
    ...queue("rn9"),
    route: "POST /org-removed",
    path: "/org-removed",
    purpose: "org-removed",
    sealed: { for: org },
    body: { id: 10, org, at: 1_000 },
    status: 200,
  },
  {
    ...queue("rn9"),
    route: "POST /revoke",
    path: "/revoke",
    purpose: "runner-removed",
    sealed: { for: person },
    body: { deleted: "unused" },
    status: 204,
  },
  {
    ...queue("r-harbor"),
    route: "PUT /codespace",
    path: "/codespace",
    purpose: "codespace",
    sealed: { for: person },
    body: {
      runnerId: "r-harbor",
      ownerId: person,
      name: "harbor-aaaaaaaaaaaaaaaa",
      displayName: "harbor",
      capacity: 4,
      size: "standard-1",
      idleMinutes: 30,
      start: false,
      locked: false,
      standing: { on: false, choice: 0 },
    },
    status: 200,
  },
  {
    ...queue("r-harbor"),
    route: "PUT /codespace/keep",
    path: "/codespace/keep",
    purpose: "codespace",
    sealed: { for: person },
    body: {
      id: "488ae1f3-4578-46ec-a4af-373f452e16d3",
      ref: "refs/heads/ended/mona/harbor-aaaaaaaaaaaaaaaa/20261229T232600Z",
      token: "ghm_made-up",
      author: { name: "mona", email: "101+mona@noreply.127.0.0.1" },
    },
    status: 204,
  },
  {
    ...queue("c0ffee"),
    route: "POST /jobs",
    path: "/jobs",
    purpose: "session",
    sealed: { for: agent },
    body: {
      spec: { agent: SCOUT, kind: "start", session: "s-first", by: "mona" },
      agentId: agent,
      ownerId: person,
      container: { runnerId: "c0ffee", ownerType: "User", name: "scout" },
    },
    status: 201,
  },
  // What only its own agent, or its codespace's person, may have of a machine: 404 for anybody else. Past that it's the
  // engine's to answer, and there's none here (500).
  ...(
    [
      ["c0ffee", agent],
      ["r-harbor", person],
    ] as const
  ).flatMap(([id, whose]): readonly AuthCall[] => {
    const its = { ...queue(id), sealed: { for: whose }, by: person };
    const machine = { ...its, purpose: "machine", status: 500 };
    const left = { ...its, purpose: "left", status: 500 };
    return [
      { ...machine, route: "GET /machine/:op", path: "/machine/ls?path=" },
      {
        ...machine,
        route: "PUT /machine/:op",
        path: "/machine/file?path=a",
        body: "text",
      },
      { ...machine, route: "POST /machine/down", path: "/machine/down" },
      { ...left, route: "GET /left/:name", path: "/left/left-1.zip" },
      { ...left, route: "DELETE /left/:name", path: "/left/left-1.zip" },
      {
        ...left,
        route: "DELETE /left",
        path: "/left",
        status: whose === agent ? 202 : 500,
      },
    ];
  }),
  // An account's keys.
  {
    ...keys(person),
    route: "POST /codespaces/agents/:agentId(\\d+)/select",
    path: `/codespaces/agents/${String(agent)}/select`,
    purpose: "codespaces-user",
    sealed: { for: person },
    body: {
      actor: {
        by: { kind: "user", id: person, owner: null, chain: [] },
        through: { kind: "signed-in", id: null, session: null },
        login: "mona",
      },
      home: null,
      names: [],
      makerId: null,
    },
    status: 204,
  },
  {
    ...keys(person),
    route: "POST /codespaces/claude/kept",
    path: "/codespaces/claude/kept",
    purpose: "codespaces-claude",
    sealed: { for: person },
    body: { agentId: agent, at: { repo: { id: personRepo, private: false } } },
    status: 200,
  },
  {
    ...keys(person),
    route: "POST /codespaces/claude/login/holder",
    path: "/codespaces/claude/login/holder",
    purpose: "codespaces-claude",
    sealed: { for: person },
    body: {},
    status: 200,
  },
  {
    ...keys(MADE.org),
    route: "POST /org-removed",
    path: "/org-removed",
    purpose: "org-removed",
    sealed: { for: MADE.org },
    body: { org: MADE.org, at: OVER.at },
    status: 200,
  },
  {
    ...repo(personRepo),
    route: "POST /org-removed",
    path: "/org-removed",
    purpose: "org-removed",
    sealed: { for: org },
    body: { id: personRepo, org, at: 1_000 },
    status: 200,
  },
  {
    to: "ProjectDomain",
    name: "p1",
    route: "POST /org-removed",
    path: "/org-removed",
    purpose: "org-removed",
    sealed: { for: MADE.org },
    body: { id: 1, org: MADE.org, at: OVER.at },
    status: 200,
  },
  ...KEYS_CALLS,
  // Last, as the others ask it whether the organization is over.
  {
    ...tenant(MADE.org),
    route: "POST /org-removed",
    path: "/org-removed",
    purpose: "org-removed",
    sealed: { for: MADE.org },
    body: { org: MADE.org, at: OVER.at },
    status: 200,
  },
];

export type { AuthCall };
export { AUTH_CALLS, MADE, OVER, namedBy, namedIn };
