// The contract fixtures of stopping an agent with everyone under it (githost#428): a front's calls to
// the top, and auth's own between the top and the agents under it.

import type * as Stop from "../../src/stop/stop.ts";
import type * as Walk from "../../src/stop/stop-walk.ts";
import { ACCOUNTS, type Fixture } from "./fixture.ts";

const mona: Stop.Standing = {
  id: ACCOUNTS.person,
  login: "mona",
  rank: "person",
};

/** Mona's own account, as the top of every agent she has. */
const root: Walk.Root = {
  id: ACCOUNTS.person,
  login: "mona",
  ownerId: ACCOUNTS.person,
};

const scout: Walk.Stands = {
  login: "mona/scout",
  state: "stopped",
  ending: null,
  working: false,
  outside: false,
  own: null,
  refused: null,
};

const stopAll = {
  name: "an agent's person owner stops it with everyone under it",
  method: "PUT",
  route: "/stop/tree",
  path: "/stop/tree",
  account: "agent",
  caller: { kind: "seal", as: "person", token: "session" },
  body: { why: "They're pushing to the wrong branch" },
  status: 202,
  answer: {
    going: "stop",
    at: 0,
    by: "mona",
    why: "They're pushing to the wrong branch",
    started: null,
    done: true,
    counts: {
      agents: 1,
      waiting: 0,
      stopping: 0,
      stopped: 1,
      started: 0,
      working: 0,
      outside: 0,
      own: 0,
      refused: 0,
      spared: 0,
    },
    agents: [],
    next: null,
  },
  match: ["going", "by", "why", "started", "next"],
} satisfies Fixture<{ readonly why: string | null }, Walk.View>;

const stopAllStranger = {
  name: "someone with nothing to do with an agent can't stop those under it, or learn it's there",
  method: "PUT",
  route: "/stop/tree",
  path: "/stop/tree",
  account: "agent",
  caller: { kind: "seal", as: "stranger", token: "session" },
  body: { why: null },
  status: 404,
  answer: { message: "Not Found" },
  match: ["message"],
} satisfies Fixture<{ readonly why: string | null }, Walk.View>;

const startAllNotStopped = {
  name: "an agent nobody stopped with everyone under it has none to start again",
  method: "DELETE",
  route: "/stop/tree",
  path: "/stop/tree",
  account: "agent",
  caller: { kind: "seal", as: "person", token: "session" },
  body: null,
  status: 404,
  answer: {
    type: "not-stopped",
    message: "Nobody has stopped this one with everyone under it",
  },
  match: ["type", "message"],
} satisfies Fixture<null, Walk.View>;

const viewNone = {
  name: "an agent nobody stopped with everyone under it has no such stop to read",
  method: "GET",
  route: "/stop/tree",
  path: "/stop/tree?which=all&after=0",
  account: "agent",
  caller: { kind: "seal", as: "person", token: "session" },
  body: null,
  status: 404,
  answer: { message: "Not Found" },
  match: ["message"],
} satisfies Fixture<null, Walk.View>;

const reach = {
  name: "the one an agent works for puts it under their stop, and it names the agents it made",
  method: "POST",
  route: "/stop/tree",
  path: "/stop/tree",
  account: "agent",
  caller: { kind: "service", iss: "auth", purpose: "stop-tree", for: "person" },
  body: {
    root,
    mark: { at: 1, by: mona, why: "" },
    asked: mona,
    after: 0,
    cause: null,
  },
  status: 200,
  answer: { stands: scout, made: [], next: null },
  match: ["stands", "made", "next"],
} satisfies Fixture<Walk.ReachBody, Walk.Reached>;

const lift = {
  name: "an agent that isn't under their stop is asked to start again, and says it has",
  method: "POST",
  route: "/stop/tree/lift",
  path: "/stop/tree/lift",
  account: "agent",
  caller: { kind: "service", iss: "auth", purpose: "stop-tree", for: "person" },
  body: { root, asked: mona, cause: null },
  status: 200,
  answer: { ...scout, state: "started" },
  match: ["login", "state", "ending", "own", "refused"],
} satisfies Fixture<Walk.LiftBody, Walk.Stands>;

const told = {
  name: "an agent tells the one whose stop it's under how it stands",
  method: "POST",
  route: "/stop/told",
  path: "/stop/told",
  account: "person",
  caller: { kind: "service", iss: "auth", purpose: "stop-tree", for: "agent" },
  body: { kind: "stands", stands: scout },
  status: 204,
  answer: null,
  match: [],
} satisfies Fixture<Walk.ToldBody, null>;

const STOP_FIXTURES = {
  stopAll,
  stopAllStranger,
  startAllNotStopped,
  viewNone,
  reach,
  lift,
  told,
};

export { STOP_FIXTURES };
