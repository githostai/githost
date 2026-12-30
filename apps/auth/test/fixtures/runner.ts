// The runner aspect's contract fixtures: a person's or an organization's runners, a runner's
// credential to its seal, and the owner's pick for its agent's session. A fixture that reads or
// changes a runner finds `r1` registered at the account it calls (fixtures.test.ts SETUP); a raw
// `runner` credential is `r1`'s, registered at its `as`.

import type * as Inbound from "@githost/lib/inbound";
import type * as Join from "../../src/join/join.ts";
import type * as WaitingStart from "../../src/waiting-start/waiting-start.ts";
import type * as Place from "../../src/place/place.ts";
import type * as Runner from "../../src/runner/runner.ts";
import { ACCOUNTS, type Fixture } from "./fixture.ts";

const runnerView: Runner.View = {
  id: "r1",
  name: "laptop",
  callsItself: null,
  kind: "local",
  capacity: 4,
  createdAt: 0,
  createdBy: ACCOUNTS.person,
  lastUsedAt: null,
  online: false,
  revokedAt: null,
  revokedBy: null,
  endsAt: null,
  claudeSignedIn: null,
  cannotStart: null,
  version: null,
  conditions: [],
};

const made: Join.Made = {
  id: String(ACCOUNTS.person) + "-" + "0".repeat(32),
  code: "7QK2-M4XD-9TWH",
  expiresAt: 0,
};

const join = {
  name: "a person makes a code to add a computer",
  method: "POST",
  route: "/joins",
  path: "/joins",
  account: "person",
  caller: { kind: "seal", as: "person", token: "session" },
  body: null,
  status: 201,
  answer: made,
  match: [],
} satisfies Fixture<null, Join.Made>;

const joinOrg = {
  name: "an organization's owner makes a code to add the organization a computer",
  method: "POST",
  route: "/joins",
  path: "/joins",
  account: "org",
  caller: { kind: "seal", as: "person", token: "session" },
  body: null,
  status: 201,
  answer: { ...made, id: String(ACCOUNTS.org) + "-" + "0".repeat(32) },
  match: [],
} satisfies Fixture<null, Join.Made>;

const joinElsewhere = {
  name: "someone else can't make a code to add a computer of mine",
  method: "POST",
  route: "/joins",
  path: "/joins",
  account: "person",
  caller: { kind: "seal", as: "stranger", token: "session" },
  body: null,
  status: 403,
  answer: { type: "forbidden", message: "Not allowed" },
  match: ["type"],
} satisfies Fixture<null, Join.Made>;

const joinGone = {
  name: "a code that has run out, or was never made, is not found",
  method: "GET",
  route: "/joins/:id",
  path: "/joins/" + String(ACCOUNTS.person) + "-" + "0".repeat(32),
  account: "person",
  caller: { kind: "seal", as: "person", token: "session" },
  body: null,
  status: 404,
  answer: { type: "not-found", message: "Not Found" },
  match: ["type"],
} satisfies Fixture<null, Join.View>;

const joinNoCode = {
  name: "a computer's code that doesn't work is one 404",
  method: "POST",
  route: "/service/join",
  path: "/service/join",
  account: null,
  caller: { kind: "service", iss: "api", purpose: "join", for: null },
  body: {
    code: "7QK2M4XD9TWH",
    secret: "5e".repeat(32),
    name: "laptop",
    system: "macOS",
    capacity: null,
    ip: "192.0.2.1",
    place: "",
  },
  status: 404,
  answer: { type: "not-found", message: "Not Found" },
  match: ["type"],
} satisfies Fixture<Join.AnswerBody, Join.Answered>;

const list = {
  name: "a person lists their runners",
  method: "GET",
  route: "/runners",
  path: "/runners",
  account: "person",
  caller: { kind: "seal", as: "person", token: "session" },
  body: null,
  status: 200,
  answer: {
    runners: [runnerView],
    removed: [],
    codespaces: [],
    inCodespaces: { state: "none" },
  },
  match: ["runners", "removed", "codespaces", "inCodespaces"],
} satisfies Fixture<null, Runner.List>;

const get = {
  name: "a person reads one of their runners",
  method: "GET",
  route: "/runners/:id",
  path: "/runners/r1",
  account: "person",
  caller: { kind: "seal", as: "person", token: "session" },
  body: null,
  status: 200,
  answer: { ...runnerView, keepUpdated: null, keyFound: null },
  match: ["id", "name", "kind", "capacity", "createdBy", "revokedAt"],
} satisfies Fixture<null, Runner.Detail>;

const getMissing = {
  name: "a runner that isn't there is a 404",
  method: "GET",
  route: "/runners/:id",
  path: "/runners/r9",
  account: "person",
  caller: { kind: "seal", as: "person", token: "session" },
  body: null,
  status: 404,
  answer: { type: "not-found", message: "No such runner" },
  match: ["type"],
} satisfies Fixture<null, Runner.View>;

const allowAgent = {
  name: "a person lets their agent start agents on their computer",
  method: "PUT",
  route: "/runners/:id/allowed/:accountId",
  path: "/runners/r1/allowed/" + String(ACCOUNTS.agent),
  account: "person",
  caller: { kind: "seal", as: "person", token: "session" },
  body: null,
  status: 200,
  answer: {
    createdBy: ACCOUNTS.person,
    allowed: [
      { allowedId: ACCOUNTS.agent, addedBy: ACCOUNTS.person, addedAt: 0 },
    ],
    on: [],
  },
  match: ["createdBy"],
} satisfies Fixture<null, Runner.AllowedList>;

const allowedList = {
  name: "a person reads who may start agents on their computer",
  method: "GET",
  route: "/runners/:id/allowed",
  path: "/runners/r1/allowed",
  account: "person",
  caller: { kind: "seal", as: "person", token: "session" },
  body: null,
  status: 200,
  answer: { createdBy: ACCOUNTS.person, allowed: [], on: [] },
  match: ["createdBy", "allowed", "on"],
} satisfies Fixture<null, Runner.AllowedList>;

const takes = {
  name: "auth asks whether a person may start agents on a computer, for an agent they're taking over",
  method: "GET",
  route: "/runners/:id/takes/:accountId",
  path: "/runners/r1/takes/" + String(ACCOUNTS.stranger),
  account: "person",
  caller: { kind: "service", iss: "auth", purpose: "session", for: "agent" },
  body: null,
  status: 200,
  answer: { takes: false, name: "laptop" },
  match: ["takes", "name"],
} satisfies Fixture<null, Runner.Takes>;

const disallow = {
  name: "a person takes someone off their computer's list",
  method: "DELETE",
  route: "/runners/:id/allowed/:accountId",
  path: "/runners/r1/allowed/" + String(ACCOUNTS.agent),
  account: "person",
  caller: { kind: "seal", as: "person", token: "session" },
  body: null,
  status: 200,
  answer: { createdBy: ACCOUNTS.person, allowed: [], on: [] },
  match: ["createdBy", "allowed", "on"],
} satisfies Fixture<null, Runner.AllowedList>;

const rename = {
  name: "a person gives their computer a name",
  method: "PATCH",
  route: "/runners/:id",
  path: "/runners/r1",
  account: "person",
  caller: { kind: "seal", as: "person", token: "session" },
  body: { name: "Studio" },
  status: 200,
  answer: { ...runnerView, name: "Studio", callsItself: "laptop" },
  match: [],
} satisfies Fixture<{ readonly name: string }, Runner.View>;

const update = {
  name: "a person has their computer update its githost-runner",
  method: "POST",
  route: "/runners/:id/update",
  path: "/runners/r1/update",
  account: "person",
  caller: { kind: "seal", as: "person", token: "session" },
  body: null,
  status: 204,
  answer: null,
  match: [],
} satisfies Fixture<null, null>;

const keepUpdated = {
  name: "a person has their computer keep its githost-runner up to date",
  method: "PUT",
  route: "/runners/:id/keep-updated",
  path: "/runners/r1/keep-updated",
  account: "person",
  caller: { kind: "seal", as: "person", token: "session" },
  body: { on: true },
  status: 204,
  answer: null,
  match: [],
} satisfies Fixture<{ on: boolean }, null>;

const remove = {
  name: "a person removes their runner",
  method: "DELETE",
  route: "/runners/:id",
  path: "/runners/r1",
  account: "person",
  caller: { kind: "seal", as: "person", token: "session" },
  body: null,
  status: 204,
  answer: null,
  match: [],
} satisfies Fixture<null, null>;

const verifyRunner = {
  name: "a runner's credential verifies to runner claims",
  method: "POST",
  route: "/runner/verify",
  path: "/runner/verify",
  account: "person",
  caller: { kind: "raw", as: "person", token: "runner" },
  body: null,
  status: 200,
  answer: {
    seal: "",
    runner: "r1",
    ownerId: ACCOUNTS.person,
    createdBy: ACCOUNTS.person,
  },
  match: ["runner", "ownerId", "createdBy"],
} satisfies Fixture<null, Runner.Verified>;

const verifyOrgRunner = {
  name: "an organization's runner verifies as the organization's",
  method: "POST",
  route: "/runner/verify",
  path: "/runner/verify",
  account: "org",
  caller: { kind: "raw", as: "org", token: "runner" },
  body: null,
  status: 200,
  answer: {
    seal: "",
    runner: "r1",
    ownerId: ACCOUNTS.org,
    createdBy: ACCOUNTS.person,
  },
  match: ["runner", "ownerId", "createdBy"],
} satisfies Fixture<null, Runner.Verified>;

const verifyRemoved = {
  name: "a removed runner's credential mints nothing",
  method: "POST",
  route: "/runner/verify",
  path: "/runner/verify",
  account: "person",
  caller: { kind: "raw", as: "person", token: "runner-removed" },
  body: null,
  status: 401,
  answer: { type: "bad_credentials", message: "Bad credentials" },
  match: ["type", "message"],
} satisfies Fixture<null, Runner.Verified>;

const verifyPersonal = {
  name: "a personal token isn't a runner credential",
  method: "POST",
  route: "/runner/verify",
  path: "/runner/verify",
  account: "person",
  caller: { kind: "raw", as: "person", token: "personal" },
  body: null,
  status: 401,
  answer: { type: "bad_credentials", message: "Bad credentials" },
  match: ["type", "message"],
} satisfies Fixture<null, Runner.Verified>;

const leave = {
  name: "a runner removes itself with its own credential",
  method: "POST",
  route: "/runner/leave",
  path: "/runner/leave",
  account: "person",
  caller: { kind: "raw", as: "person", token: "runner" },
  body: null,
  status: 204,
  answer: null,
  match: [],
} satisfies Fixture<null, null>;

const nextVersion = {
  name: "a computer that isn't kept up to date asks for a version, and there's none for it",
  method: "POST",
  route: "/runner/next-version",
  path: "/runner/next-version",
  account: "person",
  caller: { kind: "raw", as: "person", token: "runner" },
  body: { version: "0.9.13", target: "aarch64-apple-darwin.tar.gz" },
  status: 204,
  answer: null,
  match: [],
} satisfies Fixture<Runner.Asks, null>;

const leaveRemoved = {
  name: "a removed runner's credential removes nothing",
  method: "POST",
  route: "/runner/leave",
  path: "/runner/leave",
  account: "person",
  caller: { kind: "raw", as: "person", token: "runner-removed" },
  body: null,
  status: 401,
  answer: { type: "bad_credentials", message: "Bad credentials" },
  match: ["type", "message"],
} satisfies Fixture<null, null>;

const verifyNoContainer = {
  name: "the engine's claim for an agent with no container mints nothing",
  method: "POST",
  route: "/runner/container",
  path: "/runner/container",
  account: "person",
  caller: {
    kind: "service",
    iss: "engine",
    purpose: "container",
    for: "agent",
  },
  body: null,
  status: 401,
  answer: { type: "bad_credentials", message: "Bad credentials" },
  match: ["type", "message"],
} satisfies Fixture<null, Runner.Verified>;

const pick = {
  name: "the owner picks a runner for its agent's session",
  method: "POST",
  route: "/runners/pick",
  path: "/runners/pick",
  account: "person",
  caller: { kind: "service", iss: "auth", purpose: "session", for: "agent" },
  body: { agentId: ACCOUNTS.agent, by: ACCOUNTS.person, runner: null },
  status: 200,
  answer: { picked: false, why: "none" },
  match: ["picked", "why"],
} satisfies Fixture<Runner.PickBody, Runner.Pick>;

const picked = {
  name: "the owner's one runner is picked, though it hasn't been seen",
  method: "POST",
  route: "/runners/pick",
  path: "/runners/pick",
  account: "person",
  caller: { kind: "service", iss: "auth", purpose: "session", for: "agent" },
  body: { agentId: ACCOUNTS.agent, by: ACCOUNTS.person, runner: null },
  status: 200,
  answer: {
    picked: true,
    id: "r1",
    name: "laptop",
    kind: "local",
    others: [],
    capacity: 4,
    live: 0,
    seenAt: null,
    online: false,
    cannotStart: null,
    container: null,
  },
  match: [
    "picked",
    "id",
    "name",
    "capacity",
    "live",
    "seenAt",
    "online",
    "container",
  ],
} satisfies Fixture<Runner.PickBody, Runner.Pick>;

const pickNotOwned = {
  name: "a pick for an agent the owner doesn't own is a 404",
  method: "POST",
  route: "/runners/pick",
  path: "/runners/pick",
  account: "person",
  caller: { kind: "service", iss: "auth", purpose: "session", for: "stranger" },
  body: { agentId: ACCOUNTS.stranger, by: ACCOUNTS.person, runner: null },
  status: 404,
  answer: { type: "not-found", message: "Not an agent of this owner" },
  match: ["type"],
} satisfies Fixture<Runner.PickBody, Runner.Pick>;

const link = {
  name: "the session-moved consumer says a computer connected",
  method: "POST",
  route: "/runner/link",
  path: "/runner/link",
  account: "person",
  caller: {
    kind: "service",
    iss: "auth",
    purpose: "runner-queue/moved",
    for: "person",
  },
  body: {
    kind: "runner/link",
    ownerId: ACCOUNTS.person,
    runner: "r1",
    online: true,
    at: 1,
  },
  status: 204,
  answer: null,
  match: [],
} satisfies Fixture<Inbound.RunnerLinkMessage, null>;

const said = {
  name: "the session-moved consumer says nobody is signed in on a computer",
  method: "POST",
  route: "/runner/said",
  path: "/runner/said",
  account: "person",
  caller: {
    kind: "service",
    iss: "auth",
    purpose: "runner-queue/moved",
    for: "person",
  },
  body: {
    kind: "runner/said",
    ownerId: ACCOUNTS.person,
    runner: "r1",
    claudeSignedIn: false,
    cannotStart: null,
    conditions: ["Couldn't find a Claude Code sign-in on this computer"],
    capacity: 4,
    taken: 0,
    version: "0.9.12",
    at: 1,
  },
  status: 204,
  answer: null,
  match: [],
} satisfies Fixture<Inbound.RunnerSaidMessage, null>;

const placeSet = {
  name: "a person chooses the computer their agent runs on",
  method: "PUT",
  route: "/places/:agentId",
  path: "/places/" + String(ACCOUNTS.agent),
  account: "person",
  caller: { kind: "seal", as: "person", token: "session" },
  body: { place: "computer", runner: "r1" },
  status: 200,
  answer: {
    chosen: { place: "computer", runner: "r1" },
    holds: { place: "computer", runner: "r1" },
    next: { place: "computer", runner: "r1" },
    codespaces: { state: "none", back: false, left: null },
  },
  match: ["chosen", "holds", "next", "codespaces"],
} satisfies Fixture<Place.Choice, Place.View>;

const placeNotOwned = {
  name: "where somebody else's agent runs isn't there to read",
  method: "GET",
  route: "/places/:agentId",
  path: "/places/" + String(ACCOUNTS.stranger),
  account: "person",
  caller: { kind: "seal", as: "person", token: "session" },
  body: null,
  status: 404,
  answer: { type: "not-found", message: "Not an agent of this owner" },
  match: ["type"],
} satisfies Fixture<null, Place.View>;

/** What githost starts by itself once there's a way to run it (githost#870): nothing, here. */
const waitingStarts = {
  name: "a person reads which of their agents wait for somewhere to run",
  method: "GET",
  route: "/waiting-starts",
  path: "/waiting-starts",
  account: "person",
  caller: { kind: "seal", as: "person", token: "session" },
  body: null,
  status: 200,
  answer: { total: 0, starts: [] },
  match: ["total", "starts"],
} satisfies Fixture<null, WaitingStart.List>;

const waitingStartsTold = {
  name: "an agent with nothing waiting asks whether its owners have heard that it waits",
  method: "GET",
  route: "/waiting-starts/told",
  path: "/waiting-starts/told",
  account: "person",
  caller: { kind: "service", iss: "auth", purpose: "session", for: "agent" },
  body: null,
  status: 200,
  answer: { told: false },
  match: ["told"],
} satisfies Fixture<null, WaitingStart.Told>;

const waitingStartOver = {
  name: "an agent tells its owner that what waited to start it is over",
  method: "DELETE",
  route: "/waiting-starts/:agentId",
  path: "/waiting-starts/" + String(ACCOUNTS.agent) + "?until=5&key=m1",
  account: "person",
  caller: { kind: "service", iss: "auth", purpose: "session", for: "agent" },
  body: null,
  status: 204,
  answer: null,
  match: [],
} satisfies Fixture<null, null>;

const RUNNER_FIXTURES = {
  waitingStarts,
  waitingStartOver,
  waitingStartsTold,
  join,
  joinOrg,
  joinElsewhere,
  joinGone,
  joinNoCode,
  list,
  get,
  getMissing,
  allowAgent,
  allowedList,
  takes,
  disallow,
  rename,
  update,
  keepUpdated,
  nextVersion,
  remove,
  link,
  said,
  verifyRunner,
  verifyOrgRunner,
  verifyRemoved,
  verifyPersonal,
  leave,
  leaveRemoved,
  verifyNoContainer,
  pick,
  picked,
  pickNotOwned,
  placeSet,
  placeNotOwned,
};

export { RUNNER_FIXTURES };
