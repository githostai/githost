// Calling api's service as a client would, for the tests: one request, handed to the service's
// handler with a world's bindings (test/fakes.ts).
import { contentDigest } from "@githost/lib/content-digest";
import { env } from "cloudflare:workers";
import { handleApiRequest } from "../src/service.ts";
import type { FakeWorld, Sent } from "./fakes.ts";

const ORIGIN = "http://localhost:7800";

/** The acceptance interface's Authorization, with the pool's ACCEPTANCE_TOKEN. */
const ADMIN_AUTH = "Bearer " + env.ACCEPTANCE_TOKEN;

interface CallOptions {
  /** The Authorization header; undefined sends none. */
  readonly auth?: string | undefined;
  /** A JSON body. */
  readonly body?: unknown;
  /** The body as sent, in place of `body`. */
  readonly raw?: string | undefined;
  /** More request headers. */
  readonly headers?: Readonly<Record<string, string>> | undefined;
}

interface CallAnswer {
  readonly status: number;
  readonly headers: Headers;
  readonly body: unknown;
}

const answered = new WeakMap<FakeWorld, number>();

/** For a request that isn't conditional: it has no late charge to make. */
const noLateCharge = (): void => {
  throw new Error("a late charge on a request that isn't conditional");
};

async function call(
  world: FakeWorld,
  method: string,
  path: string,
  o: CallOptions = {},
): Promise<CallAnswer> {
  const headers: Record<string, string> = {
    "cf-connecting-ip": "203.0.113.7",
    ...o.headers,
  };
  if (o.auth !== undefined) headers["authorization"] = o.auth;
  const text =
    o.raw ?? (o.body === undefined ? undefined : JSON.stringify(o.body));
  if (text !== undefined) headers["content-type"] = "application/json";
  const late: Promise<void>[] = [];
  const r = await handleApiRequest(
    new Request(ORIGIN + path, {
      method,
      headers,
      ...(text === undefined ? {} : { body: text }),
    }),
    world.bindings,
    (work) => {
      late.push(work);
    },
  );
  await Promise.all(late);
  answered.set(world, r.status);
  const answer = await r.text();
  return {
    status: r.status,
    headers: r.headers,
    // A JSON answer parsed; any other (a log's text) as it came.
    body:
      answer === ""
        ? null
        : /\bjson\b/.test(r.headers.get("content-type") ?? "")
          ? JSON.parse(answer)
          : answer,
  };
}

/**
 * What a world's Repo was asked by its routes: all but the one look at a repository that follows a
 * refusal (rest/unseen.ts), which asks whether the caller sees it and changes nothing.
 */
const askedOfRepo = (world: FakeWorld): readonly Sent[] =>
  world.sent.filter(
    (s) => s.to === "repo" && !(s.method === "GET" && s.path === "/"),
  );

/** What the world's last call was answered. */
const lastStatus = (world: FakeWorld): number => answered.get(world) ?? 0;

export type { CallAnswer };
/** The header that states `raw`'s sha256, as githost-runner sends it. */
async function stated(raw: string): Promise<Record<string, string>> {
  const sum = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(raw),
  );
  return {
    "Content-Digest": contentDigest(
      Array.from(new Uint8Array(sum), (b) =>
        b.toString(16).padStart(2, "0"),
      ).join(""),
    ),
  };
}

export {
  ADMIN_AUTH,
  ORIGIN,
  askedOfRepo,
  call,
  lastStatus,
  noLateCharge,
  stated,
};
