// The hooks Worker's typed client (contract.ts), for repo: one POST per call, JSON in
// and out. A transport failure, or an answer that isn't one, is a call that didn't run ("threw"),
// so the push decides by each hook's failure mode as it does for a runtime's throw.
import type { Fetcher } from "@cloudflare/workers-types";
import {
  ROUTES,
  type CallRequest,
  type HooksAnswer,
  type EventRequest,
  type PreReceiveRequest,
  type RegisterRequest,
} from "./contract.ts";

/** What the client reads of an answer: a Workers Response is one. */
export interface HooksResponse {
  readonly ok: boolean;
  readonly status: number;
  json(): Promise<unknown>;
}

/** The hooks Worker as its caller holds it: repo's `HooksService` binding (a Fetcher), or a test's stand-in. */
export interface HooksService {
  fetch(
    url: string,
    init: {
      method: "POST";
      headers: Record<string, string>;
      body: string;
    },
  ): Promise<HooksResponse>;
}

/** repo's binding as the client takes it (and the compiler's proof that a Fetcher is one). */
export function hooksService(binding: Fetcher): HooksService {
  return binding;
}

function isAnswer(v: unknown): v is HooksAnswer {
  if (typeof v !== "object" || v === null || !("ran" in v) || !("ms" in v))
    return false;
  if (typeof v.ms !== "number") return false;
  if (v.ran === true) return "result" in v;
  return (
    v.ran === false &&
    "why" in v &&
    (v.why === "timeout" || v.why === "threw") &&
    "message" in v &&
    typeof v.message === "string"
  );
}

/** One call's answer, unchecked. Throws when the Worker can't be reached or refuses it. */
async function ask(
  hooks: HooksService,
  path: string,
  body: RegisterRequest | PreReceiveRequest | EventRequest | CallRequest,
): Promise<unknown> {
  const res = await hooks.fetch(`https://hooks.local${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const got: unknown = await res.json();
  if (res.ok) return got;
  throw new Error(`the hooks Worker answered ${res.status}`);
}

/** One mod's call, its answer checked. Throws as `ask` does, or when the answer isn't one. */
async function send(
  hooks: HooksService,
  path: string,
  body: EventRequest | CallRequest,
): Promise<HooksAnswer> {
  const got = await ask(hooks, path, body);
  if (isAnswer(got)) return got;
  throw new Error("the hooks Worker answered something else");
}

/** A call that couldn't be made. */
const failed = (e: unknown, since: number): HooksAnswer => ({
  ran: false,
  why: "threw",
  message: `couldn't run: ${e instanceof Error ? e.message : String(e)}`,
  ms: Date.now() - since,
});

/** One call for several mods: an answer for each, in their order. */
async function each(
  hooks: HooksService,
  path: string,
  body: RegisterRequest | PreReceiveRequest,
): Promise<HooksAnswer[]> {
  const t = Date.now();
  try {
    const got = await ask(hooks, path, body);
    if (
      Array.isArray(got) &&
      got.length === body.mods.length &&
      got.every(isAnswer)
    )
      return got;
    throw new Error("the hooks Worker answered something else");
  } catch (e) {
    return body.mods.map(() => failed(e, t));
  }
}

/** Load a commit's new mods and ask each which hooks it registers. */
export function register(
  hooks: HooksService,
  req: RegisterRequest,
): Promise<HooksAnswer[]> {
  return each(hooks, ROUTES.register, req);
}

/** Judge a push's ref changes, before refs move. */
export function judge(
  hooks: HooksService,
  req: PreReceiveRequest,
): Promise<HooksAnswer[]> {
  return each(hooks, ROUTES.preReceive, req);
}

/** React to something that happened in the repository. */
export async function react(
  hooks: HooksService,
  req: EventRequest,
): Promise<HooksAnswer> {
  const t = Date.now();
  try {
    return await send(hooks, ROUTES.event, req);
  } catch (e) {
    return failed(e, t);
  }
}

/**
 * Run one hook that may call out. Throws when githost couldn't run it, rather than answering that it
 * didn't run: only the repository knows whether it may be tried again.
 */
export function call(
  hooks: HooksService,
  req: CallRequest,
): Promise<HooksAnswer> {
  return send(hooks, ROUTES.call, req);
}
