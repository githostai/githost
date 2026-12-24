// A person's claude.ai login, at the door's second host (login.internal), for an agent's container under Remote
// Control (the wiki's Secrets-variables-and-the-instance). Remote Control won't go through the
// door, so the session's Claude Code holds a real OAuth pair; githostd takes it from
// here before any agent process starts, puts refreshed pairs back, renews the lease each minute and lets it go at
// the end. gateway.internal never answers these.
//
// The login is the user secret REMOTE_CONTROL_CREDENTIALS_JSON of the person the agent answers to (`.credentials.json`'s
// text), given only when that person turned the agent's Remote Control on. It's kept, with its lease, in that
// person's keys object, sealed to the keys ring (context `codespace-secret a<person> REMOTE_CONTROL_CREDENTIALS_JSON`).
//
//   GET    /claude-login        {claudeAiOauth, generation}, once per container start, and the lease; 404 for anything
//                               later, or when this agent may not hold it; 409 {until} while another start holds it;
//                               421 when only another start may have it, since somebody else has been in this machine
//   PUT    /claude-login        {claudeAiOauth, generation}: written back into the secret. 204 kept; 200 {kept: false}
//                               when not newer; 200 {claudeAiOauth, generation} reseeded (its person set it anew);
//                               409 lost; 404 may no longer hold it; 410 gone (the secret was deleted)
//   POST   /claude-login/lease  {generation}: 204, or as PUT
//   DELETE /claude-login/lease  204
//
// Only the engine sees the pair in the clear: it opens what githost gives (KEYS_PRIVATE_KEYS) and seals what goes
// back (KEYS_PUBLIC_KEYS). Each route is one call to githost (api: auth's standing, then the person's keys object),
// and a PUT two of its four: a renewal first, which says whose secret it is to seal to, whether it was set anew
// meanwhile, and what's kept now. Nothing here logs a body, and no answer but GET's and a reseed's carries the pair.
//
// THE ACCOUNT. A login is replaced only by the same Claude account's. Which account a pair signs in to is asked of
// Claude's API (accountOf), and kept beside the pair inside the box: {claudeAiOauth, account}. The person's own
// secret has none, so GET learns it once it has answered, and a PUT that finds none asks for the kept pair's too.
// With neither known, the first live pair is kept and its account is the one from then on. The call and its answer
// are Claude Code 2.1.348's own, seen with a made-up sign-in and a stand-in server. The real API hasn't been seen
// to answer it here.
import { failureLine } from "@githost/lib/failure-line";
import { HttpError } from "@githost/lib/http-error";
import { canSeal, openBox, sealBox } from "@githost/lib/sealed-box";
import * as AgentGithost from "./agent-githost.ts";

/** The door's second host: the login's routes, and nothing else. */
const LOGIN_HOST = "login.internal";

/** The person's secret holding the login: `.credentials.json`'s text. */
const LOGIN_NAME = "REMOTE_CONTROL_CREDENTIALS_JSON";

/** A PUT's body, at most: a pair is a few hundred bytes. */
const MAX_PAIR = 16_384;

/** The latest a refreshed pair may say it expires, from now: one that said years would keep out every later refresh. */
const MAX_AHEAD_MS = 24 * 3_600_000;

/** How long Claude's API is waited for when it's asked whose pair this is. */
const ACCOUNT_WITHIN_MS = 5_000;

/** The scope a sign-in needs to be asked whose it is. Claude Code asks for it as a person signs in. */
const PROFILE = "user:profile";

/** A token as a header can carry it. */
const TOKEN = /^[\x21-\x7e]+$/;

/** Whose pair it is, as Claude's API says: an account's id, or why there's none. */
type Account =
  | { readonly is: string }
  /** 401: it doesn't take the pair: expired, revoked, or never one. */
  | "refused"
  /** 403: the pair may not ask (one without PROFILE, for instance), or every call is turned away. */
  | "forbidden"
  /** 400: the token is no token, or the call isn't one it takes any more. The kept pair tells which. */
  | "bad"
  /** It didn't answer, or not now. */
  | "away"
  /** It answered something this doesn't read. */
  | "unread";

/** `claudeAiOauth` as Claude Code keeps it in `.credentials.json`: the fields the store reads, and the rest as they are. */
interface LoginPair {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresAt: number;
  readonly [field: string]: unknown;
}

/** What a door call knows: whose container, which start of it, and the instance's settings. */
interface LoginEgress {
  readonly of: AgentGithost.Of;
  readonly boot: string;
  readonly githost: AgentGithost.Githost;
  /** Whether `person`'s sign-in may be in its machine, which then opens for them alone (ContainerDomain's). */
  readonly holdsLoginOf: (person: number) => Promise<boolean>;
  /** Whose sign-in is in its machine, as noted when it went in; undefined when none is (ContainerDomain's). */
  readonly loginOf: () => Promise<number | undefined>;
  /** Work that goes on after the answer: learning whose pair it gave. */
  readonly afterwards: (work: Promise<unknown>) => void;
}

/** `claudeAiOauth`, read with care; undefined for anything else. */
function pairOf(v: unknown): LoginPair | undefined {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined;
  const accessToken: unknown = Reflect.get(v, "accessToken");
  const refreshToken: unknown = Reflect.get(v, "refreshToken");
  const expiresAt: unknown = Reflect.get(v, "expiresAt");
  if (
    typeof accessToken !== "string" ||
    !TOKEN.test(accessToken) ||
    typeof refreshToken !== "string" ||
    refreshToken === "" ||
    typeof expiresAt !== "number" ||
    !Number.isSafeInteger(expiresAt) ||
    expiresAt <= 0
  )
    return undefined;
  return {
    ...Object.fromEntries(Object.entries(v)),
    accessToken,
    refreshToken,
    expiresAt,
  };
}

/** A kept login: the pair, and the Claude account it's known to sign in to. */
interface KeptLogin {
  readonly pair: LoginPair;
  readonly account: string | undefined;
}

/** A secret's text: `.credentials.json` whole, or its `claudeAiOauth` alone, with the account kept beside it. */
function keptIn(text: string): KeptLogin | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  const inner: unknown = Reflect.get(Object(parsed), "claudeAiOauth");
  const pair = pairOf(inner === undefined ? parsed : inner);
  const account: unknown = Reflect.get(Object(parsed), "account");
  return pair === undefined
    ? undefined
    : {
        pair,
        account:
          typeof account === "string" && account !== "" ? account : undefined,
      };
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
    },
  });

const notHere = (): Response => json({ message: "Not Found" }, 404);

const away = (message: string): HttpError =>
  new HttpError({ status: 502, message });

/** githost's answer, as JSON; a failure is no answer, and throws. */
async function answerOf(response: Response): Promise<unknown> {
  if (!response.ok) {
    await response.body?.cancel();
    throw away("githost answered " + String(response.status));
  }
  return await response.json();
}

const part = (v: unknown, name: string): unknown =>
  Reflect.get(Object(v), name);

/** A container's body: JSON, at most MAX_PAIR. */
async function bodyOf(request: Request): Promise<unknown> {
  const text = await request.text();
  if (text.length > MAX_PAIR)
    throw new HttpError({ status: 413, message: "Too large" });
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError({ status: 400, message: "The body isn't JSON" });
  }
}

const generationOf = (body: unknown): number => {
  const g = part(body, "generation");
  if (typeof g !== "number" || !Number.isSafeInteger(g) || g < 1)
    throw new HttpError({
      status: 400,
      message: "generation: the one GET answered",
    });
  return g;
};

const personOf = (answer: unknown): number => {
  const id = part(answer, "personId");
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1)
    throw away("githost's answer names no person");
  return id;
};

/** The login in githost's answer, opened. */
async function keptOf(
  egress: LoginEgress,
  answer: unknown,
): Promise<KeptLogin> {
  const box = part(answer, "box");
  const open = egress.githost.keys.open;
  if (typeof box !== "string") throw away("githost's answer has no login");
  if (open === undefined || open === "")
    throw away("This githost can't open a codespace secret");
  const text = await openBox(
    open,
    AgentGithost.secretContext(personOf(answer), LOGIN_NAME),
    box,
  );
  const kept = text === undefined ? undefined : keptIn(text);
  if (kept === undefined) throw away("The kept login isn't a claude.ai login");
  return kept;
}

/** The login githost gave, opened: for githostd's `.credentials.json`, so never its account. */
async function opened(
  egress: LoginEgress,
  answer: unknown,
): Promise<{ claudeAiOauth: LoginPair; generation: number }> {
  const generation = part(answer, "generation");
  if (typeof generation !== "number")
    throw away("githost's answer has no login");
  const { pair } = await keptOf(egress, answer);
  return { claudeAiOauth: pair, generation };
}

/** Which Claude account `pair` signs in to. Asked as Claude Code asks it. Never throws. One call. */
async function accountOf(
  githost: AgentGithost.Githost,
  pair: LoginPair,
): Promise<Account> {
  if (!AgentGithost.maySend(githost, pair.accessToken)) return "unread";
  try {
    const response = await githost.send(
      new Request(githost.claudeApi + "/api/oauth/profile", {
        headers: {
          authorization: "Bearer " + pair.accessToken,
          "content-type": "application/json",
        },
        redirect: "manual",
        signal: AbortSignal.timeout(ACCOUNT_WITHIN_MS),
      }),
    );
    if (response.status !== 200) {
      await response.body?.cancel();
      switch (response.status) {
        case 400:
          return "bad";
        case 401:
          return "refused";
        case 403:
          return "forbidden";
        case 429:
          return "away";
        default:
          return response.status >= 500 ? "away" : "unread";
      }
    }
    const text = await response.text();
    let said: unknown;
    try {
      said = JSON.parse(text);
    } catch {
      return "unread";
    }
    const id = part(part(said, "account"), "uuid");
    return typeof id === "string" && id !== "" ? { is: id } : "unread";
  } catch {
    return "away";
  }
}

/**
 * Logged when Claude's API doesn't say whose a sign-in is, for a reason that isn't the pair's own: it answers a way
 * this doesn't read, and accounts aren't compared until it's read again; or the sign-in may not ask.
 */
function unsaid(of: AgentGithost.Of, said: Account): void {
  if (typeof said === "object" || said === "refused" || said === "away") return;
  console.error(
    JSON.stringify({
      event: "claude-login-account",
      message:
        said === "forbidden"
          ? "Claude's API won't say which account a sign-in is: 403, as for one without " +
            PROFILE
          : "Claude's API didn't say which account a sign-in is, in the way Claude Code 2.1.348 reads it",
      said,
      agentId: of.agentId,
    }),
  );
}

/** Logged when Claude's API turns away the kept pair's call too: accounts aren't compared until it answers again. */
function turnedAway(of: AgentGithost.Of): void {
  console.error(
    JSON.stringify({
      event: "claude-login-turned-away",
      message:
        "Claude's API turns away the calls that ask which account a sign-in is, the kept one's too",
      agentId: of.agentId,
    }),
  );
}

/** Whether a pair says it may ask whose it is. */
function mayAsk(pair: LoginPair): boolean {
  const scopes = pair["scopes"];
  return Array.isArray(scopes) && scopes.includes(PROFILE);
}

/**
 * What to do with a refreshed pair, given what's kept: keep it, and the account to keep beside it; or don't. Throws
 * while Claude's API is away, for githostd to try again. At most two calls.
 */
async function judged(
  egress: LoginEgress,
  kept: KeptLogin,
  pair: LoginPair,
): Promise<{ readonly account: string | undefined } | undefined> {
  const { githost, of } = egress;
  const asks = async (p: LoginPair): Promise<Exclude<Account, "away">> => {
    const said = await accountOf(githost, p);
    if (said === "away")
      throw away("Claude's API didn't say whose login it is");
    return said;
  };
  const said = await asks(pair);
  unsaid(of, said);
  if (said === "refused") return undefined;
  if (said === "forbidden") {
    // One that never could ask. Not once the account is known: that sign-in could.
    if (kept.account === undefined && !mayAsk(kept.pair))
      return { account: undefined };
    // Claude's API may be turning every call away, whoever's pair it carries. The kept pair tells which.
    const before = await asks(kept.pair);
    if (before !== "forbidden" && before !== "unread") return undefined;
    turnedAway(of);
    return { account: kept.account };
  }
  if (said === "unread") return { account: kept.account };
  if (said === "bad") {
    // A call that still works for the kept pair, if only to refuse it, says it's the new token that's bad.
    const before = await asks(kept.pair);
    return before === "bad" || before === "unread"
      ? { account: kept.account }
      : undefined;
  }
  let { account } = kept;
  if (account === undefined) {
    const before = await asks(kept.pair);
    if (typeof before === "object") account = before.is;
  }
  return account === undefined || account === said.is
    ? { account: said.is }
    : undefined;
}

/** Put a pair back into the person's secret, with its account when that's known. githost's answer. One call. */
async function putBack(
  egress: LoginEgress,
  personId: number,
  generation: number,
  { pair, account }: KeptLogin,
  noting = false,
): Promise<unknown> {
  const expiresAt = Math.min(pair.expiresAt, Date.now() + MAX_AHEAD_MS);
  return await asked(egress, "PUT", "/api/runner/claude-login", {
    generation,
    box: await sealBox(
      egress.githost.keys.seal,
      AgentGithost.secretContext(personId, LOGIN_NAME),
      JSON.stringify({
        claudeAiOauth: { ...pair, expiresAt },
        ...(account === undefined ? {} : { account }),
      }),
    ),
    expiresAt,
    ...(noting ? { noting } : {}),
  });
}

/**
 * After a login is given: which account it is, kept beside it, when that isn't known yet. Two calls. A refresh kept
 * meanwhile expires later, so this never goes over it, and a login set anew meanwhile is left for githostd's next
 * call to be given (`noting`). What it can't learn, a PUT asks again.
 */
async function learn(
  egress: LoginEgress,
  answer: unknown,
  generation: number,
): Promise<void> {
  const { pair, account } = await keptOf(egress, answer);
  if (account !== undefined || !canSeal(egress.githost.keys.seal)) return;
  const said = await accountOf(egress.githost, pair);
  unsaid(egress.of, said);
  if (typeof said !== "object") return;
  await putBack(
    egress,
    personOf(answer),
    generation,
    { pair, account: said.is },
    true,
  );
}

/** Whose sign-in is in its machine. Undefined where that can't be asked: githost goes by the agent's person then. */
async function lenderOf(egress: LoginEgress): Promise<number | undefined> {
  try {
    return await egress.loginOf();
  } catch (error) {
    console.error(
      failureLine(
        `agent-login: whose it holds ${String(egress.of.agentId)}`,
        error,
      ),
    );
    return undefined;
  }
}

/**
 * The lease given back, for this container start, at the person whose sign-in it is. The agent may answer to another
 * by now, whose keys never lent it one. githost's answer.
 */
async function letGo(
  egress: LoginEgress,
  personId: number | undefined,
): Promise<Response> {
  const response = await AgentGithost.callAs(
    egress.githost,
    egress.of,
    "DELETE",
    "/api/runner/claude-login/lease",
    { boot: egress.boot, ...(personId === undefined ? {} : { personId }) },
  );
  await response.body?.cancel();
  return response;
}

/** A lease call's answer, for the container (runner-box's #116 reads exactly these). */
async function heldAnswer(
  egress: LoginEgress,
  answer: unknown,
  put: boolean,
): Promise<Response> {
  const kind = part(answer, "kind");
  // Noted at each renewal too, for a machine given it before that was noted.
  if (
    (kind === "held" || kind === "reseeded") &&
    !(await egress.holdsLoginOf(personOf(answer)))
  ) {
    await letGo(egress, personOf(answer));
    return json({ lost: true }, 409);
  }
  switch (kind) {
    case "held":
      // Kept, or renewed: 204. A PUT that wasn't newer: 200 {kept: false}.
      return put && part(answer, "kept") !== true
        ? json({ kept: false })
        : new Response(null, { status: 204 });
    case "reseeded":
      return json(await opened(egress, answer));
    case "lost":
      return json({ lost: true }, 409);
    case "gone":
      return json({ gone: true }, 410);
    default:
      // It may hold it no longer. The refusal is what takes the file away, so it goes back whatever comes of this.
      await letGo(egress, await lenderOf(egress)).catch((error: unknown) => {
        console.error(
          failureLine(
            `agent-login: letting go ${String(egress.of.agentId)}`,
            error,
          ),
        );
      });
      return notHere();
  }
}

/** One call to githost's login routes, for this container start. */
async function asked(
  egress: LoginEgress,
  method: "POST" | "PUT",
  path: string,
  body: Readonly<Record<string, unknown>>,
): Promise<unknown> {
  return await answerOf(
    await AgentGithost.callAs(egress.githost, egress.of, method, path, {
      ...body,
      boot: egress.boot,
    }),
  );
}

/** A call to login.internal from an agent's container. */
async function login(
  request: Request,
  url: URL,
  egress: LoginEgress,
): Promise<Response> {
  const { githost, of } = egress;
  switch (request.method + " " + url.pathname) {
    case "GET /claude-login": {
      const answer = await asked(
        egress,
        "POST",
        "/api/runner/claude-login",
        {},
      );
      const kind = part(answer, "kind");
      if (kind === "held") return json({ until: part(answer, "until") }, 409);
      if (kind !== "given") return notHere();
      const given = await opened(egress, answer);
      // Noted before it goes in. Not in a machine somebody else has been in, or that holds somebody else's: githostd
      // ends this one, and asks again in the next. Nor where that couldn't be noted: a start asks only once.
      const noted = await egress
        .holdsLoginOf(personOf(answer))
        .catch((error: unknown) => {
          console.error(
            failureLine(
              `agent-login: noting whose ${String(of.agentId)}`,
              error,
            ),
          );
          return false;
        });
      if (!noted) {
        await letGo(egress, personOf(answer));
        return json({ message: "It's given in the next start" }, 421);
      }
      // After the answer, so a start never waits for Claude's API, nor fails with it.
      egress.afterwards(
        learn(egress, answer, given.generation).catch((error: unknown) => {
          console.error(
            failureLine(`agent-login: learn ${String(of.agentId)}`, error),
          );
        }),
      );
      return json(given);
    }
    case "PUT /claude-login": {
      const body = await bodyOf(request);
      const generation = generationOf(body);
      const pair = pairOf(part(body, "claudeAiOauth"));
      if (pair === undefined)
        throw new HttpError({
          status: 400,
          message: "claudeAiOauth: {accessToken, refreshToken, expiresAt}",
        });
      if (!canSeal(githost.keys.seal))
        throw away("This githost can't keep a refreshed login");
      // A renewal first: whose secret it is, what it holds, and whether it was set anew meanwhile (then the new one,
      // not this).
      const renewed = await asked(
        egress,
        "POST",
        "/api/runner/claude-login/lease",
        { generation, read: true },
      );
      if (part(renewed, "kind") !== "held")
        return await heldAnswer(egress, renewed, true);
      const kept = await keptOf(egress, renewed);
      const keep = await judged(egress, kept, pair);
      if (keep === undefined) return json({ kept: false });
      return await heldAnswer(
        egress,
        await putBack(egress, personOf(renewed), generation, {
          pair,
          account: keep.account,
        }),
        true,
      );
    }
    case "POST /claude-login/lease":
      return await heldAnswer(
        egress,
        await asked(egress, "POST", "/api/runner/claude-login/lease", {
          generation: generationOf(await bodyOf(request)),
        }),
        false,
      );
    case "DELETE /claude-login/lease": {
      const response = await letGo(egress, await lenderOf(egress));
      if (!response.ok)
        throw away("githost answered " + String(response.status));
      return new Response(null, { status: 204 });
    }
    default:
      return notHere();
  }
}

export type { LoginEgress as Egress };
export { login, LOGIN_HOST, LOGIN_NAME };
