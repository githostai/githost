// Joining a computer with a code, from the computer's side
// (docs/contributing/runners.md, "Joining a computer"; crates/githostd/src/join.rs speaks it).
// The computer has no credential yet: it has the code a person got from their page, and a secret it
// made.
//
//   POST /api/runner/join {code, secret, name, system, capacity} → {join, account, account_type, words, expires_in (s)}
//   POST /api/runner/join/answer {join, secret, yes}             → 204: what the person there said
//   POST /api/runner/join/collect {join, secret}                 → {state: "waiting" | "refused"},
//                                                                  or {state: "joined", id, token}
//
// A code that doesn't work is one 404, whatever the reason, and so is a join or a secret. Every try is charged
// to its address first, working or not, so past the limit nothing is asked of auth. The code and the
// secret are only ever in a body.
//
// A join's id starts with its account's id, so the last two calls go straight there. The number grants nothing:
// an invented one names an account with no such join, which answers the same 404 and writes nothing.
//
// Subrequests: the limiter 1, auth 1.
import * as Join from "@githost/auth/join";
import * as JoinClient from "@githost/auth/join-client";
import { HttpError } from "@githost/lib/http-error";
import { requester } from "@githost/lib/requester";
import { chargeVerify } from "@githost/lib/shed";
import { serviceClaim } from "../claims/service-claims.ts";
import type { Bindings } from "../cloudflare.ts";
import { limitOn } from "@githost/lib/limits";

/** The most bytes a join call's body may be. */
const MAX_BODY = 4_096;

interface JoinCall {
  readonly env: Bindings;
  readonly request: Request;
}

const refuse = (status: number, message: string): HttpError =>
  new HttpError({ status, type: "runner", message });

/** A credential may be in it, so it's kept nowhere on the way. */
const answer = (body: unknown): Response =>
  new Response(JSON.stringify(body), {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });

async function readBody(
  request: Request,
): Promise<Readonly<Record<string, unknown>>> {
  if (Number(request.headers.get("content-length") ?? "0") > MAX_BODY)
    throw refuse(413, "too large");
  const text = await request.text();
  if (text.length > MAX_BODY) throw refuse(413, "too large");
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw refuse(400, "Expected JSON");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body))
    throw refuse(400, "Expected an object");
  return { ...body };
}

const textOf = (value: unknown): string =>
  typeof value === "string" ? value : "";

/** POST /api/runner/join. auth checks each field, and shortens and cleans what a page will show. */
async function offer(call: JoinCall): Promise<Response> {
  const body = await readBody(call.request);
  const { ip, place } = requester(call.request);
  const token = await serviceClaim(
    call.env.SERVICE_KEYS,
    {
      callee: "auth",
      purpose: "join",
      acting: { kind: "anonymous" },
      rid: crypto.randomUUID(),
    },
    Date.now(),
  );
  const offered = await JoinClient.serviceJoin(
    { AuthService: call.env.AuthService, token },
    {
      code: textOf(body["code"]),
      secret: textOf(body["secret"]),
      name: textOf(body["name"]),
      system: textOf(body["system"]),
      capacity: typeof body["capacity"] === "number" ? body["capacity"] : null,
      ip,
      place,
    },
  );
  return answer({
    join: offered.join,
    account: offered.account,
    account_type: offered.accountType,
    words: offered.words,
    expires_in: offered.expiresIn,
  });
}

/** The account a join's id names, and api's claim to it. */
async function accountOf(call: JoinCall, join: string) {
  const accountId = Join.accountOf(join);
  if (accountId === undefined) throw refuse(404, "Not Found");
  return {
    access: {
      AccountDomain: call.env.AccountDomain,
      token: await serviceClaim(
        call.env.SERVICE_KEYS,
        {
          callee: "auth",
          purpose: "join",
          acting: { kind: "for", id: accountId },
          rid: crypto.randomUUID(),
        },
        Date.now(),
      ),
    },
    ref: { accountId },
  };
}

/** POST /api/runner/join/answer. Anything but a yes is a no. */
async function said(call: JoinCall): Promise<Response> {
  const body = await readBody(call.request);
  const join = textOf(body["join"]);
  const { access, ref } = await accountOf(call, join);
  await JoinClient.said(access, ref, join, {
    secret: textOf(body["secret"]),
    yes: body["yes"] === true,
  });
  return new Response(null, { status: 204 });
}

/** POST /api/runner/join/collect. */
async function collect(call: JoinCall): Promise<Response> {
  const body = await readBody(call.request);
  const join = textOf(body["join"]);
  const { access, ref } = await accountOf(call, join);
  return answer(
    await JoinClient.collect(access, ref, join, textOf(body["secret"])),
  );
}

const CALLS = new Map([
  ["", offer],
  ["answer", said],
  ["collect", collect],
]);

/** `/api/runner/join/…`, its segments after `join`; undefined for what isn't one of the three. */
async function dispatch(
  call: JoinCall,
  parts: readonly string[],
): Promise<Response | undefined> {
  const run = CALLS.get(parts.join("/"));
  if (run === undefined || call.request.method !== "POST") return undefined;
  const ip = call.request.headers.get("cf-connecting-ip");
  if (!(await chargeVerify(limitOn(call.env.LimitDomain, "VerifyLimiter"), ip)))
    throw refuse(429, "too many tries from this address: wait a minute");
  return await run(call);
}

export { dispatch };
