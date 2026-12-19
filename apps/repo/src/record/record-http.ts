// The record aspect's HTTP surface: can() once at the edge, then RecordOps' reads.
import { HttpError } from "@githost/lib/http-error";
import * as ViewQuery from "@githost/lib/view-query";
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import {
  json,
  openedOf,
  readBody,
  writerOrJob,
} from "../issues/issues-http.ts";
import * as MergeOps from "../merge/merge-ops.ts";
import * as PullsOps from "../pulls/pulls-ops.ts";
import * as Parse from "../issues/issues-parse.ts";
import type * as Issues from "../issues/issues.ts";
import * as IssuesOps from "../issues/issues-ops.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as IssuesHttp from "../issues/issues-http.ts";
import { actingOf } from "../repo/acting.ts";
import { rank } from "../repo/actions.ts";
import { can, canNow, type Answer as CanAnswer } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import * as Record_ from "./record.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import type * as RecordBoard from "./record-board.ts";
import * as RecordCounts from "./record-counts.ts";
import * as RecordDevcontainer from "./record-devcontainer.ts";
import * as RecordGuide from "./record-guide.ts";
import * as RecordNumbers from "./record-numbers.ts";
import * as RecordOps from "./record-ops.ts";
import * as RecordPeople from "./record-people.ts";
import * as RecordViews from "./record-views.ts";
import * as ViewsFile from "./record-views-file.ts";
import * as RecordWrites from "./record-writes.ts";
import * as RecordProjects from "./record-projects.ts";
import * as RecordSchema from "./record-schema.ts";
import { RECORD_ROUTES } from "./record-routes.ts";

/** An issue file's path as a body gives it, without a leading slash; null for none. */
function issuePath(v: string | null | undefined): string | null {
  const p = (v ?? "").replace(/^\/+/, "");
  return p === "" ? null : p;
}

/** A project's path as the index keys it: no leading or trailing slash; "" the root. */
function projectParam(url: URL): string {
  return (url.searchParams.get("project") ?? "").replace(/^\/+|\/+$/g, "");
}

const OID = /^[0-9a-f]{40}$/;

function invalid(message: string): never {
  throw new HttpError({ status: 422, type: "validation", message });
}

const VIEW_STRS = ["layout", "query", "group", "sort", "zoom"] as const;

function oid(v: unknown, field: string): string {
  const s = Parse.str(v, field);
  if (!OID.test(s))
    throw new HttpError({
      status: 400,
      type: "validation",
      message: `${field}: a blob id`,
    });
  return s;
}

/** A list of names (≤100 of ≤100 characters), or null (removes the key), or absent. */
/** One new issue file's fields, in `project`. */
function newIssue(
  project: string,
  b: Readonly<Record<string, unknown>>,
): Record_.NewIssue {
  return {
    project,
    // As main's new conversation: a title of at most 256 characters.
    title: Parse.within(Parse.str(b["title"], "title"), "title", 256),
    body: Parse.within(
      Parse.optStr(b["body"], "body") ?? "",
      "body",
      Parse.MAX_TEXT,
    ),
    state: Parse.nullableStr(b["state"], "state") ?? null,
    parent: issuePath(Parse.nullableStr(b["parent"], "parent")),
    assignees: names(b["assignees"], "assignees") ?? [],
    labels: names(b["labels"], "labels") ?? [],
  };
}

function names(v: unknown, field: string): string[] | null | undefined {
  return v === null ? null : Parse.names(Parse.optStrs(v, field), field);
}

function parseIssueEdit(body: unknown): Record_.IssueEdit {
  const b = Parse.record(body);
  return {
    path: Parse.str(b["path"], "path"),
    base: oid(b["base"], "base"),
    state: Parse.nullableStr(b["state"], "state"),
    assignees: names(b["assignees"], "assignees"),
    labels: names(b["labels"], "labels"),
    body: Parse.within(Parse.optStr(b["body"], "body"), "body", Parse.MAX_TEXT),
  };
}

function invalidProject(message: string): HttpError {
  return new HttpError({ status: 422, type: "validation", message });
}

/** POST /record/projects's body: `name` (≤200, trimmed) and `parent` (a folder's path, or the root). */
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
  if (route.method !== "GET")
    return routeWrite(access, routing, route.method + " " + route.path);
  // auth's, for a session it's starting: one setting, no file's text, so there's no reader to check.
  if (route.path === "/record/transcripts")
    return json(RecordOps.transcripts(access));
  const reader =
    route.path === "/record/guide" || route.path === "/record/devcontainer"
      ? await guideReaderOf(access, url)
      : await can(access, "contents:read");
  switch (route.method + " " + route.path) {
    case "GET /record":
      return json(
        RecordOps.summary(access, projectParam(url), {
          owner: reader.role === "admin",
          accountId: reader.subject.accountId,
          login: reader.subject.login,
        }),
      );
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
    case "GET /record/file": {
      const path = url.searchParams.get("path");
      if (path === null || path === "")
        throw new HttpError({
          status: 400,
          type: "validation",
          message: "path: the file's path",
        });
      return json(
        RecordOps.conversation(access, path, reader.role, reader.inside),
      );
    }
  }
  throw new HttpError({
    status: 404,
    type: "not-found",
    message: "no such route",
  });
}

/** The writes: can()'s contents:write, then one commit on the branch it's to, judged there (record-writes.ts). */
async function routeWrite(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
  key: string,
): Promise<Response> {
  const { request, url } = routing;
  // An issue's comments and state: by one who may push, or by githost for someone with a role here.
  switch (key) {
    case "POST /record/comments": {
      const b = Parse.record(await readBody(request));
      const issue = Parse.str(b["issue"], "issue");
      return json(
        await RecordWrites.comment(
          access,
          await RecordNumbers.speakerOf(access, issue),
          {
            issue,
            body: Parse.within(
              Parse.str(b["body"], "body"),
              "body",
              Parse.MAX_TEXT,
            ),
            mentions: Parse.mentionIds(b["mentions"], "mentions") ?? [],
          },
          Date.now(),
        ),
        201,
      );
    }
    case "PATCH /record/file": {
      const edit = parseIssueEdit(await readBody(request));
      return json(
        await RecordWrites.editIssue(
          access,
          await RecordNumbers.editorOf(access, edit),
          edit,
          Date.now(),
        ),
      );
    }
    case "DELETE /record/file": {
      const path = url.searchParams.get("path") ?? "";
      return json(
        await RecordWrites.deleteComment(
          access,
          await RecordNumbers.writerOf(access, path, "own"),
          path,
          oid(url.searchParams.get("base"), "base"),
          Date.now(),
        ),
      );
    }
  }
  const answer = await can(access, "contents:write");
  const now = Date.now();
  switch (key) {
    case "POST /record/issues": {
      const b = Parse.record(await readBody(request));
      const project = (Parse.optStr(b["project"], "project") ?? "").replace(
        /^\/+|\/+$/g,
        "",
      );
      // `issues`: several in one commit (the gateway's POST /conversations with issues[]), each
      // in `project`; else the body is the one issue.
      if (b["issues"] !== undefined) {
        const list = b["issues"];
        if (
          !Array.isArray(list) ||
          list.length === 0 ||
          list.length > Record_.ISSUES_BATCH
        )
          throw new HttpError({
            status: 422,
            type: "validation",
            message: `issues must be a list of 1 to ${String(Record_.ISSUES_BATCH)} issues`,
          });
        return json(
          await RecordWrites.openIssues(
            access,
            answer,
            list.map((v: unknown) => newIssue(project, Parse.record(v))),
            now,
          ),
          201,
        );
      }
      return json(
        await RecordWrites.openIssue(access, answer, newIssue(project, b), now),
        201,
      );
    }
    case "POST /record/promote": {
      const b = Parse.record(await readBody(request));
      const item = Parse.str(b["item"], "item").trim();
      if (item === "" || item.length > 1024)
        throw new HttpError({
          status: 422,
          type: "validation",
          message: "item is 1 to 1,024 characters",
        });
      const title = (Parse.optStr(b["title"], "title") ?? item).trim();
      if (title === "" || title.length > 256)
        throw new HttpError({
          status: 422,
          type: "validation",
          message: "title is 1 to 256 characters",
        });
      return json(
        await RecordWrites.promote(
          access,
          answer,
          {
            path: Parse.str(b["path"], "path"),
            base: Parse.str(b["base"], "base"),
            item,
            title,
            body: Parse.within(
              Parse.optStr(b["body"], "body") ?? "",
              "body",
              Parse.MAX_TEXT,
            ),
          },
          now,
        ),
        201,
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
