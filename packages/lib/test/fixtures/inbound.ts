// The inbound queues' contract fixtures: messages repo's producers send, and which auth's consumers
// accept. repo's producer tests check what they send against the same validators. Copied from
// apps/auth/test/fixtures/inbound.ts, with its accounts' ids inline.

import * as Inbound from "../../src/inbound.ts";

/** The accounts the messages name: auth's fixture accounts' ids. */
const ACCOUNTS = {
  /** A person. */
  person: 101,
  /** Another person: a teammate, in a wake's writers. */
  stranger: 102,
  /** An agent `person` owns. */
  agent: 2 ** 40 + 1,
} as const;

/** A message and whether the consumer accepts it. */
interface InboundFixture {
  readonly name: string;
  readonly queue:
    | typeof Inbound.WAKE_QUEUE
    | typeof Inbound.SESSION_MOVED_QUEUE;
  readonly message: unknown;
  readonly accepted: boolean;
}

const wake: Inbound.WakeMessage = {
  kind: "wake",
  agentId: ACCOUNTS.agent,
  authors: [ACCOUNTS.person],
  reasons: ["message"],
  at: 1_000,
};

const wokeFrom: Inbound.WakeFrom = {
  by: ACCOUNTS.person,
  repoId: 7,
  number: 12,
  what: "comment",
  id: 34,
};

const took: Inbound.TookMessage = {
  kind: "took",
  agentId: ACCOUNTS.agent,
  at: 2_000,
};

const moved: Inbound.SessionMovedMessage = {
  kind: "session/moved",
  agentId: ACCOUNTS.agent,
  session: "s1",
  runner: "0123456789abcdef",
  seq: 3,
  state: "asleep",
  why: null,
  nativeId: null,
  workdir: null,
  kept: null,
  until: null,
  remoteControlUrl: null,
  remoteControlLink: null,
  asking: null,
  ran: null,
};

const INBOUND_FIXTURES: readonly InboundFixture[] = [
  { name: "a wake", queue: Inbound.WAKE_QUEUE, message: wake, accepted: true },
  {
    name: "a wake that says which comment it came from",
    queue: Inbound.WAKE_QUEUE,
    message: { ...wake, from: wokeFrom },
    accepted: true,
  },
  {
    name: "a wake from something it can't name",
    queue: Inbound.WAKE_QUEUE,
    message: { ...wake, from: { ...wokeFrom, what: "issue" } },
    accepted: false,
  },
  {
    name: "a wake from an assignment, naming a review request and a message beside it, of three",
    queue: Inbound.WAKE_QUEUE,
    message: {
      ...wake,
      from: { by: ACCOUNTS.person, repoId: 7, number: 12, what: "assignment" },
      also: [
        { by: ACCOUNTS.person, repoId: 7, number: 13, what: "review_request" },
        { by: ACCOUNTS.person, what: "message", id: "0123456789abcdef" },
      ],
      count: 3,
    },
    accepted: true,
  },
  {
    name: "a wake from a message without its id",
    queue: Inbound.WAKE_QUEUE,
    message: {
      ...wake,
      from: { by: ACCOUNTS.person, what: "message", id: "" },
    },
    accepted: false,
  },
  {
    name: "a wake naming more beside its first than it may",
    queue: Inbound.WAKE_QUEUE,
    message: {
      ...wake,
      from: wokeFrom,
      also: Array.from({ length: Inbound.WAKE_ALSO + 1 }, () => wokeFrom),
    },
    accepted: false,
  },
  {
    name: "a wake that says who addressed something to it, and when",
    queue: Inbound.WAKE_QUEUE,
    message: { ...wake, asked: { by: ACCOUNTS.person, at: 900 } },
    accepted: true,
  },
  {
    name: "a wake asked for by a CI job, which can't",
    queue: Inbound.WAKE_QUEUE,
    message: { ...wake, asked: { by: -1, at: 900 } },
    accepted: false,
  },
  { name: "a took", queue: Inbound.WAKE_QUEUE, message: took, accepted: true },
  {
    name: "a wake with fields besides its own is read",
    queue: Inbound.WAKE_QUEUE,
    message: { ...wake, writers: [ACCOUNTS.stranger] },
    accepted: true,
  },
  {
    name: "a wake naming an author by login is refused: ids only",
    queue: Inbound.WAKE_QUEUE,
    message: { ...wake, authors: ["mona"] },
    accepted: false,
  },
  {
    name: "a wake over the author cap is refused",
    queue: Inbound.WAKE_QUEUE,
    message: {
      ...wake,
      authors: Array.from(
        { length: Inbound.WAKE_AUTHORS + 1 },
        (_, i) => i + 1,
      ),
    },
    accepted: false,
  },
  {
    name: "a session's move",
    queue: Inbound.SESSION_MOVED_QUEUE,
    message: moved,
    accepted: true,
  },
  {
    name: "an ended session's kept work",
    queue: Inbound.SESSION_MOVED_QUEUE,
    message: {
      ...moved,
      seq: 4,
      state: "ended",
      why: "done",
      kept: [
        {
          repo: "mona/site",
          ref: "refs/heads/work",
          sha: "a".repeat(40),
          result: null,
          notes: [],
        },
        {
          repo: "mona/docs",
          ref: null,
          sha: null,
          result: "nothing",
          notes: ["no changes"],
        },
      ],
    },
    accepted: true,
  },
  {
    name: "a stopping move that says who asked its runner to stop (githost#245)",
    queue: Inbound.SESSION_MOVED_QUEUE,
    message: { ...moved, state: "stopping", by: ACCOUNTS.person },
    accepted: true,
  },
  {
    name: "a move whose asker isn't an account id",
    queue: Inbound.SESSION_MOVED_QUEUE,
    message: { ...moved, state: "stopping", by: "mona" },
    accepted: false,
  },
  {
    name: "a move without its seq is refused: order can't be kept without it",
    queue: Inbound.SESSION_MOVED_QUEUE,
    message: { ...moved, seq: 0 },
    accepted: false,
  },
];

export type { InboundFixture };
export { INBOUND_FIXTURES };
