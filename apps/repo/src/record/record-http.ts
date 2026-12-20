// The record aspect's HTTP surface: can() once at the edge, then RecordOps' reads.
import { HttpError } from "@githost/lib/http-error";
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import {
  json,
  openedOf,
  readBody,
  writerOrJob,
} from "../issues/issues-http.ts";
import * as Parse from "../issues/issues-parse.ts";
import * as MergeOps from "../merge/merge-ops.ts";
import * as PullsOps from "../pulls/pulls-ops.ts";
import { can, canNow, type Answer as CanAnswer } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import * as RecordDevcontainer from "./record-devcontainer.ts";
import * as RecordGuide from "./record-guide.ts";
import * as RecordOps from "./record-ops.ts";
import * as RecordProjects from "./record-projects.ts";
import { RECORD_ROUTES } from "./record-routes.ts";
import type * as Record_ from "./record.ts";

/** A project's path as the index keys it: no leading or trailing slash; "" the root. */
function projectParam(url: URL): string {
  return (url.searchParams.get("project") ?? "").replace(/^\/+|\/+$/g, "");
}

function invalidProject(message: string): HttpError {
  return new HttpError({ status: 422, type: "validation", message });
}

function parseNewProject(body: unknown): Record_.NewProject {
  const b = Parse.record(body);
  const name = b["name"];
  const raw = b["parent"] ?? "";
  if (typeof name !== "string" || name.trim() === "" || name.length > 200)
    throw invalidProject(
      "name must be a project's name, at most 200 characters",
    );
  if (typeof raw !== "string" || raw.length > 1024)
    throw invalidProject("parent must be a folder's path");
  const parent = raw.replace(/^\/+|\/+$/g, "");
  if (
    parent !== "" &&
    parent.split("/").some((x) => x === "" || x.startsWith("."))
  )
    throw invalidProject(
      "parent must be a folder's path from the root, such as projects, without . or .. segments or dot-folders",
    );
  return { name: name.trim(), parent };
}

/**
 * A project where `base` takes only pull requests: its status file on a branch of its own, and the
 * pull request proposing it, opened as the caller. That branch's push rules hold as any push's.
 */
async function proposeProject(
  access: Repo.ContextAccess,
  base: string,
  req: Record_.NewProject,
): Promise<Record_.ProjectMade> {
  const branch = RecordProjects.proposalBranch(access, req.name);
  const answer = await can(access, "contents:write", {
    ref: "refs/heads/" + branch,
  });
  const acting = await writerOrJob(access, "pulls:write");
  const made = await RecordProjects.createProject(access, answer, req, branch);
  const here = access.context.entity.repoId;
  const now = Date.now();
  const pull = access.context.storage.transactionSync(() => {
    const p = PullsOps.openPull(
      access,
      acting,
      {
        create: {
          title: "Project: " + req.name,
          body:
            "Starts " +
            req.name +
            ": `" +
            made.path +
            "`, which says it's just started. " +
            base +
            " takes changes by pull request, so it's proposed here; merging it starts the project.",
          head: { ref: branch, repoId: here },
          base: { ref: base, repoId: here },
        },
        mentions: [],
      },
      now,
    );
    MergeOps.opened(access, p.number, p.base.ref, now);
    return p;
  });
  return { ...made, pull: pull.number };
}

/**
 * Who reads a guide (GET /record/guide, auth's only): the caller (can()), or, for auth's claim acting for an account by id (a session's guide
 * read from its queue, session/prepare, where the starter's seal is gone), that account as it stands
 * now (canNow): its owner comes from auth's query (`owner`), auth's word as the claim is, so an
 * agent is judged at its owner's grant. A claim acting for an id says nothing of its owner, so
 * can() alone would refuse every agent.
 */
async function guideReaderOf(
  access: Repo.ContextAccess,
  url: URL,
): Promise<CanAnswer> {
  const c = access.claims;
  if (c?.kind !== "service" || c.acting.kind !== "for")
    return can(access, "contents:read");
  const id = (name: string): number | null => {
    const v = Number(url.searchParams.get(name) ?? "");
    return Number.isSafeInteger(v) && v > 0 ? v : null;
  };
  return canNow(
    access,
    { accountId: c.acting.id, ownerId: id("owner") },
    "contents:read",
  );
}

/** The agent a start is for, by auth's word as the claim is: its id and its owner's (422 without both). */
function agentParam(url: URL): Repo.Actor {
  const id = (name: string): number => {
    const v = Number(url.searchParams.get(name) ?? "");
    if (!Number.isSafeInteger(v) || v <= 0)
      throw new HttpError({
        status: 422,
        type: "validation",
        message: name + ": an account's id",
      });
    return v;
  };
  return { accountId: id("agent"), ownerId: id("agentOwner") };
}

async function routeRecord(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const { request, url } = routing;
  const { route } = matchRoute(RECORD_ROUTES, request.method, url.pathname);
  requireAccepted(route, openedOf(access));
  if (route.method === "POST" && route.path === "/record/projects") {
    // Making a project is a push: can()'s contents:write on the default branch, before the body.
    const base = access.context.entity.defaultBranch;
    const answer = await can(access, "contents:write", {
      ref: "refs/heads/" + base,
    }).catch((e: unknown) => {
      // A branch that takes only pull requests: the project is proposed on one instead.
      if (e instanceof HttpError && e.code === "branch_protected") return null;
      throw e;
    });
    const req = parseNewProject(await readBody(request));
    if (answer !== null)
      return json(await RecordProjects.createProject(access, answer, req), 201);
    return json(await proposeProject(access, base, req), 201);
  }
  // auth's, for a session it's starting: one setting, no file's text, so there's no reader to check.
  if (route.path === "/record/transcripts")
    return json(RecordOps.transcripts(access));
  const reader =
    route.path === "/record/guide" || route.path === "/record/devcontainer"
      ? await guideReaderOf(access, url)
      : await can(access, "contents:read");
  switch (route.method + " " + route.path) {
    case "GET /record":
      return json(RecordOps.summary(access, projectParam(url)));
    case "GET /record/guide/check":
      RecordGuide.checkGuide(access, url.searchParams.get("role") ?? "");
      return new Response(null, { status: 204 });
    case "GET /record/guide":
      return json(
        await RecordGuide.guide(
          access,
          reader,
          url.searchParams.get("role") ?? "",
        ),
      );
    case "GET /record/roles":
      return json(await RecordGuide.roles(access, reader));
    case "GET /record/devcontainer":
      return json(
        await RecordDevcontainer.devcontainerFor(
          access,
          reader.subject.accountId,
          agentParam(url),
          url.searchParams.get("path"),
        ),
      );
    case "GET /record/projects": {
      const q = url.searchParams;
      return json(
        RecordOps.projects(
          access,
          (q.get("under") ?? "").replace(/^\/+|\/+$/g, ""),
          q.get("after"),
        ),
      );
    }
  }
  throw new HttpError({
    status: 404,
    type: "not-found",
    message: "no such route",
  });
}

export { guideReaderOf, routeRecord };
