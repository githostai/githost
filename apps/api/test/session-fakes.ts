// auth's session routes at an agent's Account, as the fakes answer them (src/rest/sessions-ops.ts):
// one live session, SESSION, asleep, started by mona (101).
import type * as Session from "@githost/auth/session";
import type { Answer, Sent } from "./fakes.ts";

const SESSION = "0123456789abcdef0123";

const VIEW: Session.View = {
  id: SESSION,
  runner: "0123456789abcdef",
  runnerOwnerId: 101,
  harness: "claude-code",
  place: null,
  retiredWork: null,
  deletedWith: null,
  state: "asleep",
  since: 2000,
  startedAt: 1000,
  startedBy: 101,
  goal: { repo: "acceptance/pin", number: 3 },
  message: "go",
  renews: null,
  resumes: null,
  resumed: null,
  freshWhy: null,
  nativeId: "n-1",
  workdir: "/w",
  endedAt: null,
  endedWhy: null,
  stopCause: null,
  unheardAt: null,
  wakeRefused: null,
  waitsUntil: null,
  wakeAgainAt: null,
  remoteControl: true,
  remoteControlUrl: "https://claude.ai/code/made-up",
  remoteControlLink: null,
  asking: null,
  setup: null,
  failedTurn: null,
  model: null,
  effort: null,
  modelFrom: null,
  effortFrom: null,
  ran: null,
  goalSetAt: 1000,
  goalSetBy: 101,
  goalVersion: 0,
  endedBy: null,
  cause: null,
  wokenBy: null,
  wokenAt: null,
  wokenFrom: null,
  wokenAlso: null,
  overflowed: null,
  kept: null,
  guide: null,
};

const DETAIL: Session.Detail = {
  ...VIEW,
  usage: {
    activity: "idle",
    activitySince: 3000,
    activityAt: 3000,
    waits: null,
    started: null,
    wakeAt: null,
    models: [
      {
        model: "m",
        uncached: 6,
        cached: 5,
        output: 3,
      },
    ],
  },
  renewedBy: null,
};

/** A computer's name auth doesn't know: a start on it is refused. */
const NO_SUCH_RUNNER = "nobody's laptop";

/** Where a start went, in a codespace that's waking for it. */
const ASLEEP: Session.On = {
  kind: "codespace",
  name: "harbor",
  codespace: { name: "harbor-0123456789abcdef", asleep: true, signedIn: true },
  others: [{ name: "study", kind: "computer" }],
};

/** auth's session routes, each answered as for SESSION. */
function sessionAccount(s: Sent): Answer | undefined {
  const path = s.path.split("?")[0];
  if (path === "/session" && s.method === "GET")
    return { status: 200, body: VIEW };
  if (path === "/session/list")
    return {
      status: 200,
      body: {
        sessions: [DETAIL],
        next: 1000,
        chosen: { model: null, effort: null },
        unstarted: { at: 5000, said: null, waits: "budget" },
        yourLogin: false,
        begun: true,
        afresh: false,
        timer: null,
        tasks: null,
        waitsToStart: null,
        ownersTold: false,
        window: null,
        waitsOn: null,
        held: null,
        lost: null,
        offline: null,
      } satisfies Session.List,
    };
  // A start recorded, its guide and job still to do (202); asked again with message "again", the
  // session it started (200).
  if (path === "/session" && s.method === "POST") {
    if (Reflect.get(Object(s.body), "runner") === NO_SUCH_RUNNER)
      return {
        status: 422,
        body: {
          type: "no-runner",
          message: "There's no runner of this agent's owner by that id or name",
        },
      };
    const again =
      typeof s.body === "object" &&
      s.body !== null &&
      "message" in s.body &&
      s.body.message === "same";
    return {
      status: again ? 200 : 202,
      body: {
        ...VIEW,
        id: "f".repeat(20),
        state: "starting",
        pending: again ? [] : ["runner"],
        again,
        // Naming no runner, it's placed in a codespace of theirs that's asleep.
        ...(again || Reflect.get(Object(s.body), "runner") !== null
          ? {}
          : { place: "codespace", waits: "offline", on: ASLEEP }),
      } satisfies Session.Started,
    };
  }
  if (path === "/session/goal")
    return {
      status: 200,
      body: { ...VIEW, goalVersion: 1 } satisfies Session.View,
    };
  if (path === "/session/model")
    return { status: 200, body: { model: null, effort: "high" } };
  if (path === "/session/role")
    return {
      status: 202,
      body: {
        ...VIEW,
        pending: ["guide"],
        again: false,
      } satisfies Session.Started,
    };
  if (path === "/session" && s.method === "DELETE")
    return { status: 204, body: null };
  if (path === "/session/wake") return { status: 204, body: null };
  if (path === "/transcripts/" + SESSION + "/whole")
    return {
      status: 200,
      body: null,
      text: '{"type":"user"}\n{"type":"assistant"}\n',
      headers: {
        "x-githost-transcript-from": "0",
        "x-githost-transcript-to": "37",
        "x-githost-transcript-now": "37",
        "x-githost-transcript-complete": "true",
      },
    };
  if (path?.startsWith("/transcripts/" + SESSION + "/pictures/") === true)
    return {
      status: 200,
      body: null,
      text: "a picture",
      headers: { "content-type": "image/png" },
    };
  if (path?.startsWith("/transcripts/" + SESSION + "/subagents/") === true)
    return {
      status: 200,
      body: null,
      text: '{"type":"assistant"}\n',
      headers: {
        "content-type": "application/x-ndjson",
        "x-githost-subagent-state": "finished",
      },
    };
  if (path === "/transcripts/" + SESSION + "/changes")
    return {
      status: 200,
      body: { at: null, clones: [] } satisfies Session.Changes,
    };
  if (path === "/transcripts/" + SESSION)
    return {
      status: 200,
      body: {
        from: 0,
        text: '{"type":"user"}\n',
        // The latest page ends at the end so far.
        next: s.path.includes("latest=1") ? null : 16,
        before: null,
        final: false,
        pluginOld: false,
      } satisfies Session.TranscriptPage,
    };
  if (path === "/browser/code")
    return {
      status: 201,
      body: {
        code: "ghb_" + "c".repeat(43) + ".1.1099511628801",
        expiresAt: Date.UTC(2026, 11, 16, 22, 1),
      },
    };
  // One session by id: SESSION's detail, and auth's 404 for any other.
  if (path === "/session/" + SESSION && s.method === "GET")
    return { status: 200, body: DETAIL };
  if (
    path !== undefined &&
    /^\/session\/[0-9a-f]{20}$/.test(path) &&
    s.method === "GET"
  )
    return {
      status: 404,
      body: { type: "no-session", message: "No such session" },
    };
  if (path === "/session/usage")
    return {
      status: 200,
      body: {
        budget: {
          budget: 5_000_000,
          spent: 1_000_000,
          allotted: 0,
          unpriced: [],
          exhaustedAt: null,
        },
        lowered: null,
        ended: false,
      } satisfies Session.UsageRecorded,
    };
  return undefined;
}

export { DETAIL, NO_SUCH_RUNNER, SESSION, VIEW, sessionAccount };
