// The codespaces-claude aspect's HTTP, inside an account's keys object (KeysDomain.codespaces): each body read with
// care, and one operation a route (codespaces-claude-ops.ts). Who may was decided before: api's claim, at an
// account's level only (CodespacesHttp.requireScope).
import type { OpenedClaims as ClaimsOpened } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import type { Matched } from "../route-guard.ts";
import { readObject } from "../tenant/tenant-parse.ts";
import type * as CodespacesClaude from "./codespaces-claude.ts";
import * as CodespacesClaudeOps from "./codespaces-claude-ops.ts";

const json = (body: unknown): Response =>
  new Response(JSON.stringify(body), {
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });

const contract = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

/** A sealed box, at most, in characters: a login is a few hundred bytes, and its box a little more. */
const MAX_BOX = 65_536;

const isId = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0;

const idOf = (v: unknown, what: string): number =>
  isId(v) ? v : contract(what + ": an id");

const timeOf = (v: unknown, what: string): number =>
  isId(v) ? v : contract(what + ": a time in ms");

const bootOf = (v: unknown): string =>
  typeof v === "string" && /^[0-9a-f-]{36}$/.test(v)
    ? v
    : contract("boot: the container start's id");

const boxOf = (v: unknown, what: string): string =>
  typeof v === "string" && v !== "" && v.length <= MAX_BOX
    ? v
    : contract(what + ": a sealed box");

function atOf(v: unknown): CodespacesClaude.RuntimeAt {
  if (v === "anywhere" || v === "unsaid") return v;
  const repo: unknown = Reflect.get(Object(v), "repo");
  if (repo === null) return { repo };
  const id: unknown = Reflect.get(Object(repo), "id");
  const isPrivate: unknown = Reflect.get(Object(repo), "private");
  return isId(id) && typeof isPrivate === "boolean"
    ? { repo: { id, private: isPrivate } }
    : contract("at: anywhere, unsaid or {repo: {id, private} | null}");
}

const runtimeAskOf = (
  b: Record<string, unknown>,
): CodespacesClaude.RuntimeAsk => ({
  agentId: idOf(b["agentId"], "agentId"),
  // An auth or api deployed before this Worker doesn't say. Required, once both do.
  at: b["at"] === undefined ? "anywhere" : atOf(b["at"]),
});

function holdOf(b: Record<string, unknown>): CodespacesClaude.LoginHold {
  const put = b["put"];
  return {
    agentId: idOf(b["agentId"], "agentId"),
    boot: bootOf(b["boot"]),
    generation: idOf(b["generation"], "generation"),
    put:
      put === null || put === undefined
        ? null
        : {
            box: boxOf(Reflect.get(Object(put), "box"), "put.box"),
            expiresAt: timeOf(
              Reflect.get(Object(put), "expiresAt"),
              "put.expiresAt",
            ),
          },
    read: b["read"] === true,
    noting: b["noting"] === true,
  };
}

async function answer(
  context: CodespacesClaudeOps.Context,
  request: Request,
  { route }: Matched,
  opened: ClaimsOpened | undefined,
): Promise<Response> {
  // Nothing but api's own claim for these answers them, and that claim answers nothing else (KeysDomain).
  if (
    opened?.claims.kind !== "service" ||
    opened.claims.purpose !== "codespaces-claude"
  )
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "This claim isn't for these secrets",
    });
  // auth asks whether there's a credential and who holds the login; everything that answers a box is api's alone.
  const auths =
    route.path === "/codespaces/claude/kept" ||
    route.path === "/codespaces/claude/login/holder";
  if (opened.iss !== (auths ? "auth" : "api"))
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "This claim isn't for these secrets",
    });
  const now = Date.now();
  const b = await readObject(request);
  switch (route.path) {
    case "/codespaces/claude/kept":
      return json(CodespacesClaudeOps.kept(context, runtimeAskOf(b)));
    case "/codespaces/claude/runtime":
      return json(CodespacesClaudeOps.runtime(context, runtimeAskOf(b)));
    case "/codespaces/claude/login/holder":
      return json(CodespacesClaudeOps.holder(context, now));
    case "/codespaces/claude/login/ask":
      return json(
        CodespacesClaudeOps.ask(
          context,
          { agentId: idOf(b["agentId"], "agentId"), boot: bootOf(b["boot"]) },
          now,
        ),
      );
    case "/codespaces/claude/login/hold":
      return json(CodespacesClaudeOps.hold(context, holdOf(b), now));
    case "/codespaces/claude/login/release":
      CodespacesClaudeOps.release(
        context,
        { agentId: idOf(b["agentId"], "agentId"), boot: bootOf(b["boot"]) },
        now,
      );
      return new Response(null, { status: 204 });
    case "/codespaces/claude/login/refuse":
      CodespacesClaudeOps.refuse(
        context,
        { agentId: idOf(b["agentId"], "agentId") },
        now,
      );
      return new Response(null, { status: 204 });
    default:
      throw new HttpError({
        status: 404,
        type: "not-found",
        message: "Not Found",
      });
  }
}

export { answer };
