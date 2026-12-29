// The issues aspect's endpoint handlers, on ISSUES_ROUTES: the row a request matches is the one that
// states who may call it and what it costs, so the router matches the table itself (route-guard.ts)
// and dispatches on the row. Each handler calls can() once with the action GitHub's token
// permissions need, builds Acting from its answer, and runs one op (one transaction). Reads that
// only read call storage directly.
//
// A pull request's issue part is served here too, so a route on a number that turns out to be a pull
// asks can() for the pulls action instead (reading the row first costs no subrequest).
import { countItems } from "@githost/lib/row-meter-part";
import type { OpenedClaims } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import { skipParam } from "@githost/lib/page-skip";
import { listVersions } from "@githost/lib/versions";
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import * as PullsOps from "../pulls/pulls-ops.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import { actingOf, actingWithJob, readerOf } from "../repo/acting.ts";
import type { Action } from "../repo/actions.ts";
import {
  allows,
  allowsList,
  can,
  type Answer as CanAnswer,
  canEither,
  canNow,
  withheldBy,
} from "../repo/can.ts";
import { canOrProgram, programPerson } from "../repo/program.ts";
import * as LeakedWords from "../repo/leaked-words.ts";
import { MAX_PAGE } from "../repo/repo.ts";
import type * as Repo from "../repo/repo.ts";
import * as CommentOrder from "./comment-order.ts";
import * as IssuesClosing from "./issues-closing.ts";
import * as IssuesFinished from "./issues-finished.ts";
import * as IssuesAsked from "./issues-asked.ts";
import * as IssuesSimilar from "./issues-similar.ts";
import * as IssuesFromTemplate from "./issues-from-template.ts";
import * as IssuesTemplates from "./issues-templates.ts";
import * as PushHooksCalls from "../pushhooks/pushhooks-calls-ops.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import * as Issues from "./issues.ts";
import * as MergeQueueOps from "../merge-queue/merge-queue-ops.ts";
import * as Path from "../merge-queue/merge-queue-path.ts";
import * as NotifyTeams from "../notify/notify-teams.ts";
import * as SendsOps from "../sends/sends-ops.ts";
import * as IssuesOps from "./issues-ops.ts";
import * as Parse from "./issues-parse.ts";
import { ISSUES_ROUTES } from "./issues-routes.ts";
import * as IssuesSessions from "./issues-sessions.ts";
import * as ForksOps from "../forks/forks-ops.ts";
import * as IssuesSql from "./issues-sql.ts";
import * as IssuesSubs from "./issues-subs.ts";
import * as IssuesTypes from "./issues-types.ts";
import * as IssuesDelete from "./issues-delete.ts";
import * as IssuesDeps from "./issues-deps.ts";
import * as IssuesDepsAway from "./issues-deps-away.ts";
import * as IssuesXref from "./issues-xref.ts";

/** How many items a page answers when the caller doesn't say. */
const DEFAULT_LIMIT = 30;
/** A picker's q, cut to its first 100 characters. */
const MAX_PICKER_Q = 100;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function noContent(): Response {
  return new Response(null, { status: 204 });
}

/** The request's JSON body, or a contract error (400). An empty body reads as null. */
async function readBody(request: Request): Promise<unknown> {
  const text = await request.text();
  if (text.trim() === "") return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch {
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "Body is not JSON",
    });
  }
}

function openedOf(access: Repo.ContextAccess): OpenedClaims | undefined {
  const { claims, iss } = access;
  return claims === undefined || iss === undefined
    ? undefined
    : { claims, iss };
}

/** The writer can() lets through for `action`: Acting, for the op's own per-field rules. */
async function writer(
  access: Repo.ContextAccess,
  action: Action,
): Promise<Issues.Acting> {
  return actingOf(access, await can(access, action));
}

/** writer, for a write a CI job's token may make too (actingWithJob). */
async function writerOrJob(
  access: Repo.ContextAccess,
  action: Action,
): Promise<Issues.Acting> {
  return actingWithJob(access, await can(access, action));
}

/** Issues.Labeled for `issue`, once its labels were written: `pulls:label` takes `issues` alone, which reads no pull request. */
function labelsAfter(
  { withheld }: CanAnswer,
  issue: Issues.Val,
  named: readonly string[],
): Issues.Labeled {
  const { labels } = issue;
  if (!issue.isPull || !withheld.includes("pulls")) return { labels, issue };
  const names = new Set(named.map((n) => n.toLowerCase()));
  return {
    labels: labels.filter((l) => names.has(l.name.toLowerCase())),
    issue: null,
  };
}

/**
 * Main's check of whom a write names: each must be someone the Tenant says it may name here (POST
 * /reach/roles, 1; none when nobody is named). `assignable`, for assignees: never an organization;
 * one who writes, or a member who reads. `reviewers`: a person or an agent given any role here, read included,
 * as GitHub asks readers for reviews; a public repository's openness gives nobody a role, so a
 * stranger isn't asked. 422 naming those who aren't.
 */
async function mustReach(
  access: Repo.ContextAccess,
  field: string,
  ids: readonly Repo.AccountId[] | undefined,
  only: "assignable" | "reviewers",
): Promise<void> {
  if (ids === undefined || ids.length === 0) return;
  const { entity, ports } = access.context;
  const asked = [...new Set(ids)];
  const answer = await ports.tenant.roles(entity.tenantId, {
    repos: [entity.repoId],
    accounts: asked,
    ...(only === "reviewers"
      ? { people: true, granted: true }
      : { [only]: true }),
  });
  const ok = new Set(answer.roles.map((r) => r.accountId));
  const refused = asked.filter((id) => !ok.has(id));
  if (refused.length > 0)
    throw new HttpError({
      status: 422,
      type: "validation",
      message:
        field +
        ": " +
        refused.map((id) => "account " + String(id)).join(", ") +
        {
          assignable: " cannot be assigned in this repository",
          reviewers: " isn't a person or agent with access to this repository",
        }[only],
    });
}

/** Assignees: mustReach's `assignable`. */
const mustAssign = (
  access: Repo.ContextAccess,
  field: string,
  ids: readonly Repo.AccountId[] | undefined,
): Promise<void> => mustReach(access, field, ids, "assignable");

/** The issues action, or the pulls one when `number` is a pull request's issue part. */
function actionFor(
  access: Repo.ContextAccess,
  number: number,
  issues: Action,
  pulls: Action,
): Action {
  return IssuesSql.selectRow(access.context.sql, number)?.isPull === 1
    ? pulls
    : issues;
}

/**
 * actionFor what the comment `commentId` is on. One that isn't here is judged as an issue's, before the
 * route says it's not found.
 */
function commentActionFor(
  access: Repo.ContextAccess,
  commentId: number,
  issues: Action,
  pulls: Action,
): Action {
  const on = IssuesSql.selectCommentRow(access.context.sql, commentId);
  return on === undefined
    ? issues
    : actionFor(access, on.number, issues, pulls);
}

/**
 * actionFor the issue, pull request or comment whose history `thingId` names (`issue/12/body`,
 * `comment/40`). A label's or milestone's is the issues action.
 */
function thingActionFor(
  access: Repo.ContextAccess,
  thingId: string,
  issues: Action,
  pulls: Action,
): Action {
  const [kind, idText] = thingId.split("/");
  const id = Number(idText);
  if (!Number.isSafeInteger(id)) return issues;
  if (kind === "issue") return actionFor(access, id, issues, pulls);
  if (kind === "comment") return commentActionFor(access, id, issues, pulls);
  return issues;
}

/**
 * GET /issues/texts: the text of each of `numbers` that's here, judged as reading that one is: issues
 * by issues:read, pull requests by pulls:read, each asked only when there's one. What the caller may
 * not read is left out; a caller who may read none of them is refused.
 */
async function textsOf(
  access: Repo.ContextAccess,
  numbers: readonly number[],
): Promise<Issues.Texts> {
  const rows = IssuesSql.selectTexts(access.context.sql, numbers);
  const issues = rows.filter((r) => r.isPull === 0);
  const pulls = rows.filter((r) => r.isPull !== 0);
  const asked = [
    ...(issues.length > 0 || pulls.length === 0
      ? [{ action: "issues:read" as const, of: issues }]
      : []),
    ...(pulls.length > 0 ? [{ action: "pulls:read" as const, of: pulls }] : []),
  ];
  const texts: { number: number; body: string }[] = [];
  let refused: HttpError | undefined;
  for (const { action, of } of asked)
    try {
      await allows(access, action);
      texts.push(...of.map((r) => ({ number: r.number, body: r.body })));
    } catch (e) {
      if (!(e instanceof HttpError) || e.status !== 403) throw e;
      refused = e;
    }
  if (texts.length === 0 && refused !== undefined) throw refused;
  return { texts };
}

/**
 * GET /issues/reactors: who reacted to each issue and comment asked for that's here, judged as reading
 * it is: an issue's by issues:read, a pull request's by pulls:read, each asked only when there's one.
 * What the caller may not read is left out; a caller who may read none of them is refused.
 */
async function reactorsOf(
  access: Repo.ContextAccess,
  ask: Issues.ReactorsAsk,
): Promise<Issues.Reactors> {
  const { sql } = access.context;
  const asked = [
    {
      subject: "issue" as const,
      rows: IssuesSql.selectReactable(sql, "issue", ask.issues),
    },
    {
      subject: "issue-comment" as const,
      rows: IssuesSql.selectReactable(sql, "issue-comment", ask.comments),
    },
  ];
  const all = asked.flatMap((x) => x.rows);
  const onPulls = all.some((x) => x.isPull !== 0);
  const actions = [
    ...(!onPulls || all.some((x) => x.isPull === 0)
      ? ["issues:read" as const]
      : []),
    ...(onPulls ? ["pulls:read" as const] : []),
  ];
  const items: Issues.ReactorsVal[] = [];
  const mine: Issues.Reacted[] = [];
  let left = Issues.MAX_REACTORS_NAMED;
  let refused: HttpError | undefined;
  let read = false;
  for (const action of actions)
    try {
      const acting = readerOf(access, await can(access, action));
      read = true;
      for (const { subject, rows } of asked) {
        const ids = rows
          .filter((x) => (x.isPull !== 0) === (action === "pulls:read"))
          .map((x) => x.id);
        const found = IssuesSql.selectReactors(
          sql,
          subject,
          ids,
          ask.most,
          left,
        );
        items.push(...found);
        left -= found.reduce((n, i) => n + i.people.length, 0);
        if (acting !== null)
          mine.push(
            ...IssuesSql.selectReacted(
              sql,
              subject,
              ids,
              acting.actor.accountId,
            ),
          );
      }
    } catch (e) {
      if (!(e instanceof HttpError) || e.status !== 403) throw e;
      refused = e;
    }
  if (!read && refused !== undefined) throw refused;
  return { items, mine };
}

function reactionAnswer(
  acting: Issues.Acting,
  subject: Issues.ReactionSubject,
  subjectId: number,
  content: Issues.Reaction,
  now: number,
  added: boolean,
): Response {
  const reaction: Issues.ReactionVal = {
    subject,
    subjectId,
    account: acting.actor.accountId,
    content,
    at: now,
  };
  return json(reaction, added ? 201 : 200);
}

/** GET …/versions: a thing's history, to whoever may read it. */
function versionsOf(
  access: Repo.ContextAccess,
  table: string,
  url: URL,
): Response {
  const thing = url.searchParams.get("thing");
  if (thing === null) return Parse.contract("thing is required");
  return json({
    items: listVersions(access.context.sql, table, thing, {
      before: Parse.queryInt(url, "before"),
      limit: Parse.queryLimit(url, DEFAULT_LIMIT),
    }),
  });
}

/** `comments` as a read shows them: whom each mentions, and the session it was written in where the reader may open it. */
const commentsShown = (
  access: Repo.ContextAccess,
  comments: readonly Issues.CommentVal[],
): Promise<readonly Issues.CommentVal[]> =>
  IssuesSessions.comments(
    access,
    IssuesSql.withMentioned(access.context.sql, comments),
  );

/** GET …/page's parameters, checked here (400) and read again by the window. */
function pageParams(url: URL): Issues.PageParams {
  return {
    timelineAfter:
      Parse.timelineCursor(url, "timeline_after") === undefined
        ? undefined
        : (url.searchParams.get("timeline_after") ?? undefined),
    timelineFrom: Parse.queryInt(url, "timeline_from"),
    since: Parse.queryInt(url, "since"),
  };
}

/** GET …/comments' `last`: the last N, oldest first, with no page after them. */
function lastOf(url: URL): number | undefined {
  const last = Parse.queryInt(url, "last");
  if (last !== undefined && (last < 1 || last > MAX_PAGE))
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "last must be between 1 and " + String(MAX_PAGE),
    });
  return last;
}

/** The account a subscription is the caller's own: a person's or an agent's, never a job's. */
async function subscriber(
  access: Repo.ContextAccess,
  action: Action,
): Promise<number> {
  const answer = await can(access, action);
  const id = answer.subject.accountId;
  if (id === null)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "only an account subscribes",
    });
  return id;
}

/** Every route of ISSUES_ROUTES: the row, the caller, one op. */
async function routeIssues(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const { request, url } = routing;
  const { route, params } = matchRoute(
    ISSUES_ROUTES,
    request.method,
    url.pathname,
  );
  requireAccepted(route, openedOf(access));
  const { sql, entity } = access.context;
  const repoId = entity.repoId;
  const now = Date.now();
  const number = (): number => Parse.numberParam(params, "number");
  const commentId = (): number => Parse.numberParam(params, "commentId");
  const issueAction = (issues: Action, pulls: Action): Action =>
    actionFor(access, number(), issues, pulls);
  const commentAction = (issues: Action, pulls: Action): Action =>
    commentActionFor(access, commentId(), issues, pulls);

  const key = route.method + " " + route.path;
  switch (key) {
    case "GET /issues": {
      const withheld = await allowsList(access, "issues:read");
      await IssuesTypes.freshTypes(access, now);
      const asked = Parse.parseIssueQuery(url);
      const query = withheld.includes("pulls")
        ? { ...asked, pulls: false }
        : asked;
      return json({
        ...IssuesSql.list(
          sql,
          repoId,
          query,
          now,
          Parse.queryLimit(url, DEFAULT_LIMIT),
          skipParam(url),
        ),
        // Only for whoever asked for pull requests too: the list is of issues otherwise.
        ...withheldBy(asked.pulls === true ? withheld : []),
      });
    }
    case "GET /issues/asked": {
      await can(access, "issues:read");
      const text = url.searchParams.get("text") ?? "";
      if (text.length > Issues.MAX_ASKED_TEXT)
        throw new HttpError({
          status: 400,
          type: "contract",
          message:
            "text must have at most " +
            String(Issues.MAX_ASKED_TEXT) +
            " characters",
        });
      return json(
        IssuesAsked.askedFor(
          access,
          undefined,
          text,
          url.searchParams.get("as") ?? "",
        ),
      );
    }
    case "GET /issues/similar": {
      const { withheld } = await canEither(access, false);
      const title = url.searchParams.get("title") ?? "";
      if (title.trim() === "" || title.length > Issues.MAX_TITLE)
        throw new HttpError({
          status: 400,
          type: "contract",
          message:
            "title must have 1 to " + String(Issues.MAX_TITLE) + " characters",
        });
      const except = Parse.queryInt(url, "except");
      const newest = IssuesSql.selectOpenTitles(
        sql,
        Issues.SIMILAR_READ,
        withheld,
      ).filter((i) => i.number !== except);
      return json({
        items: IssuesSimilar.closest(title, newest, Issues.SIMILAR_MAX),
        ...withheldBy(withheld),
      } satisfies Issues.Similar);
    }
    case "GET /issues/templates": {
      const subject = await allows(access, "contents:read");
      const read = await IssuesTemplates.templates(access, subject.accountId);
      const asked = url.searchParams.get("sets");
      const one = read.templates.find((t) => t.file === asked);
      return json(
        one === undefined
          ? read
          : {
              ...read,
              sets: await IssuesFromTemplate.setsOf(access, one, now),
            },
      );
    }
    case "GET /issues/finished": {
      await allows(access, "issues:read");
      await allows(access, "pulls:read");
      const limit = Parse.queryLimit(url, Issues.MAX_FINISHED);
      return json(
        IssuesFinished.finished(sql, {
          by: Parse.queryInt(url, "by"),
          limit: Math.min(limit, Issues.MAX_FINISHED),
        }),
      );
    }
    case "POST /issues": {
      const body = await readBody(request);
      const open = Parse.parseIssueOpen(body);
      const sending = await SendsOps.sending(access, body, [
        open.create.title,
        open.create.body ?? "",
      ]);
      const answer = await canOrProgram(access, "issues:write");
      const acting = actingWithJob(access, answer);
      await LeakedWords.refuseInWords(
        access,
        acting,
        "this issue",
        [
          { where: "its title", now: open.create.title },
          { where: "its description", now: open.create.body },
          ...IssuesOps.newLabelNames(access, open.create.labels),
        ],
        now,
      );
      await mustAssign(access, "assignees", open.create.assignees);
      await IssuesTypes.typesFor(access, open.create.type, now);
      const teamMentions = await NotifyTeams.expand(
        access.context,
        open.teams,
        acting.actor.accountId,
      );
      const { template } = open.create;
      const from =
        template === undefined || IssuesOps.atLeast(acting, "triage")
          ? null
          : await IssuesFromTemplate.fromTemplate(
              access,
              template,
              acting.actor.accountId,
              now,
            );
      // A program's start whose answer was lost asks again: the one it opened, not a second. Nothing is
      // awaited from here to the write.
      if (programPerson(openedOf(access)) !== undefined) {
        const held = IssuesSql.selectOpenedSince(sql, {
          author: acting.actor.accountId,
          title: open.create.title,
          body: open.create.body ?? "",
          since: Parse.parseSince(body),
        });
        if (held !== undefined)
          return json(IssuesOps.mustIssue(access, held), 201);
      }
      const words =
        open.create.body === undefined && !PushHooksCalls.isMod(access)
          ? undefined
          : PushHooksCalls.signed(access, open.create.body ?? "");
      return json(
        SendsOps.once(
          access.context,
          sending,
          {
            authorId: acting.actor.accountId,
            kind: "issue",
            on: undefined,
            make: () =>
              IssuesOps.openIssue(
                access,
                acting,
                {
                  ...open,
                  create: {
                    ...open.create,
                    body: words,
                  },
                  teamMentions,
                  from,
                },
                now,
              ),
            madeOf: (issue) => ({ number: issue.number, made: issue.number }),
            read: (sent) => IssuesSql.select(sql, repoId, sent.number),
          },
          now,
        ),
        201,
      );
    }
    case "GET /issues/:number(\\d+)": {
      await can(access, issueAction("issues:read", "pulls:read"));
      await IssuesTypes.freshTypes(access, now);
      return json(
        await IssuesSessions.issue(
          access,
          IssuesOps.mustIssue(access, number()),
        ),
      );
    }
    case "GET /issues/:number(\\d+)/page": {
      const answer = await can(
        access,
        issueAction("issues:read", "pulls:read"),
      );
      await IssuesTypes.pickerTypes(access, now);
      return json(
        await IssuesSessions.page(
          access,
          IssuesSql.withMentionedPage(
            sql,
            IssuesOps.withholdPage(
              access,
              answer.withheld,
              PullsOps.readIssuePage(
                access,
                readerOf(access, answer),
                number(),
                pageParams(url),
              ),
            ),
          ),
        ),
      );
    }
    case "GET /issues/:number(\\d+)/handed/:id(\\d+)": {
      await can(access, issueAction("issues:read", "pulls:read"));
      return json({
        heard:
          IssuesSql.selectHandedHeard(
            sql,
            url.searchParams.get("review") === "1" ? "review" : "assigned",
            number(),
            Parse.numberParam(params, "id"),
          ) ?? null,
      });
    }
    case "GET /issues/:number(\\d+)/lists": {
      await can(access, issueAction("issues:read", "pulls:read"));
      return json(
        IssuesOps.readLists(
          access,
          number(),
          (url.searchParams.get("q") ?? "").slice(0, MAX_PICKER_Q),
          Parse.queryLimit(url, DEFAULT_LIMIT),
        ),
      );
    }
    case "PATCH /issues/:number(\\d+)": {
      const { patch, mentions, teams } = Parse.parseIssuePatch(
        await readBody(request),
      );
      PushHooksCalls.mustOnly(access, patch, [
        "state",
        "stateReason",
        "labels",
        "assignees",
        "milestone",
      ]);
      const acting = await writerOrJob(
        access,
        issueAction("issues:write", "pulls:write"),
      );
      const written = IssuesSql.selectRow(sql, number());
      await LeakedWords.refuseInWords(
        access,
        acting,
        "this edit",
        [
          { where: "its title", now: patch.title, was: written?.title },
          { where: "its description", now: patch.body, was: written?.body },
          ...IssuesOps.newLabelNames(access, patch.labels),
        ],
        now,
      );
      // Whoever was there when the edit began isn't being assigned by it.
      await mustAssign(
        access,
        "assignees",
        patch.assignees?.filter(
          (a) => patch.assigneesWas?.includes(a) !== true,
        ),
      );
      await IssuesTypes.typesFor(access, patch.type, now);
      const teamMentions = await NotifyTeams.expand(
        access.context,
        NotifyTeams.newlyMentioned(
          patch.body === undefined ? [] : teams,
          IssuesSql.selectRow(sql, number())?.body ?? "",
        ),
        acting.actor.accountId,
      );
      const moved =
        patch.state === "open"
          ? await ForksOps.reopening(access.context, number())
          : undefined;
      const edited = access.context.storage.transactionSync(() => {
        const e = IssuesOps.editIssue(
          access,
          acting,
          { number: number(), patch, mentions, teamMentions },
          now,
        );
        // A pull closed through its issue part turns its auto-merge off; reopened, it's listed
        // under its base and computed again. In the edit's transaction.
        const base = e.isPull
          ? PullsSql.selectRow(access.context.sql, e.number)?.baseRef
          : undefined;
        if (base !== undefined)
          MergeQueueOps.pullEdited(
            access,
            Path.domainPath,
            e.number,
            { state: patch.state },
            base,
            now,
          );
        ForksOps.reopened(access.context, e.number, moved);
        return e;
      });
      return json(edited);
    }
    case "POST /issues/:number(\\d+)/promote": {
      const { promotion, mentions, teams } = Parse.parsePromotion(
        await readBody(request),
      );
      const acting = await writer(access, "issues:write");
      // The item's own words are in this issue already.
      const was = promotion.item;
      await LeakedWords.refuseInWords(
        access,
        acting,
        "this issue",
        [
          { where: "its title", now: promotion.title, was },
          { where: "its description", now: promotion.body, was },
        ],
        now,
      );
      const teamMentions = await NotifyTeams.expand(
        access.context,
        teams,
        acting.actor.accountId,
      );
      return json(
        IssuesSubs.promoteItem(
          access,
          acting,
          { number: number(), promotion, mentions, teamMentions },
          now,
        ),
        201,
      );
    }
    case "POST /issues/:number(\\d+)/cross-references": {
      const source = Parse.parseCrossReference(await readBody(request));
      if (
        !IssuesXref.received(access.context, number(), source, now, {
          actor: source.by ?? null,
          act: null,
        })
      )
        throw new HttpError({
          status: 404,
          type: "not-found",
          message: "issue " + String(number()) + " not found",
        });
      return noContent();
    }
    case "GET /issues/:number(\\d+)/subscription": {
      const who = await subscriber(
        access,
        issueAction("issues:read", "pulls:read"),
      );
      IssuesOps.mustIssue(access, number());
      const found = IssuesSql.selectSubscription(sql, number(), who);
      if (found === undefined)
        throw new HttpError({
          status: 404,
          type: "not-found",
          message: "not subscribed to " + String(number()),
        });
      return json(found);
    }
    case "PUT /issues/:number(\\d+)/subscription": {
      const on = Parse.parseSubscribed(await readBody(request));
      const who = await subscriber(
        access,
        issueAction("issues:read", "pulls:read"),
      );
      IssuesOps.mustIssue(access, number());
      access.context.storage.transactionSync(() => {
        IssuesSql.watchIssue(sql, number(), who, on, now);
      });
      const kept = IssuesSql.selectSubscription(sql, number(), who);
      return json(kept);
    }
    case "GET /subscriptions": {
      const who = await subscriber(access, "issues:read");
      const limit = Math.min(Parse.queryLimit(url, DEFAULT_LIMIT), MAX_PAGE);
      const before = Parse.queryInt(url, "before");
      const page = IssuesSql.selectSubscribedBy(sql, who, before, limit);
      const last = page.at(-1);
      return json({
        subscriptions: page,
        next: page.length === limit && last !== undefined ? last.number : null,
      });
    }
    // Deleting an issue (githost#551): a repository admin's, person or agent; purging at once is a
    // person's only, so an agent's delete can always be undone within the window.
    case "DELETE /issues/:number(\\d+)": {
      const acting = actingOf(access, await can(access, "members:admin"));
      return json(IssuesDelete.deleteIssue(access, acting, number(), now));
    }
    case "GET /issues/:number(\\d+)/deleted": {
      await can(access, "issues:read");
      return json(IssuesDelete.readDeleted(access, number(), now));
    }
    case "POST /issues/:number(\\d+)/restore": {
      const acting = actingOf(access, await can(access, "members:admin"));
      return json(IssuesDelete.restoreIssue(access, acting, number(), now));
    }
    case "POST /issues/:number(\\d+)/purge": {
      const acting = actingOf(access, await can(access, "members:admin"));
      if (acting.actor.ownerId !== null)
        throw new HttpError({
          status: 403,
          type: "forbidden",
          message:
            "Only a person purges a deleted issue at once; it's purged by itself when its window ends",
        });
      return json(IssuesDelete.purgeIssue(access, number(), now));
    }
    case "PUT /issues/:number(\\d+)/lock": {
      const lock = Parse.parseLock(await readBody(request));
      const acting = await writerOrJob(
        access,
        issueAction("issues:triage", "pulls:label"),
      );
      IssuesOps.lockIssue(access, acting, number(), lock, now);
      return noContent();
    }
    case "DELETE /issues/:number(\\d+)/lock": {
      const acting = await writerOrJob(
        access,
        issueAction("issues:triage", "pulls:label"),
      );
      IssuesOps.lockIssue(access, acting, number(), { locked: false }, now);
      return noContent();
    }
    case "POST /issues/:number(\\d+)/labels":
    case "PUT /issues/:number(\\d+)/labels": {
      const names = Parse.parseLabelNames(await readBody(request));
      const answer = await can(
        access,
        issueAction("issues:triage", "pulls:label"),
      );
      const acting = actingWithJob(access, answer);
      await LeakedWords.refuseInWords(
        access,
        acting,
        "this label",
        IssuesOps.newLabelNames(access, names),
        now,
      );
      if (route.method === "POST")
        return json(
          labelsAfter(
            answer,
            IssuesOps.labelIssue(access, acting, number(), names, "add", now),
            names,
          ),
        );
      return json(
        labelsAfter(
          answer,
          IssuesOps.editIssue(
            access,
            acting,
            { number: number(), patch: { labels: names }, mentions: [] },
            now,
          ),
          names,
        ),
      );
    }
    case "DELETE /issues/:number(\\d+)/labels/:name": {
      const answer = await can(
        access,
        issueAction("issues:triage", "pulls:label"),
      );
      const acting = actingWithJob(access, answer);
      return json(
        labelsAfter(
          answer,
          IssuesOps.labelIssue(
            access,
            acting,
            number(),
            [Parse.param(params, "name")],
            "remove",
            now,
          ),
          [],
        ),
      );
    }
    case "POST /issues/:number(\\d+)/assignees":
    case "DELETE /issues/:number(\\d+)/assignees": {
      const accounts = Parse.parseAccounts(await readBody(request));
      const acting = actingWithJob(
        access,
        await canOrProgram(
          access,
          issueAction("issues:triage", "pulls:triage"),
        ),
      );
      // Taking someone off needs no check: only adding does.
      if (route.method === "POST")
        await mustAssign(access, "assignees", accounts);
      return json(
        IssuesOps.assignIssue(
          access,
          acting,
          number(),
          accounts,
          route.method === "POST" ? "add" : "remove",
          now,
        ),
      );
    }
    case "GET /issues/:number(\\d+)/sub_issues": {
      await can(access, issueAction("issues:read", "pulls:read"));
      await IssuesTypes.freshTypes(access, now);
      IssuesOps.mustIssue(access, number());
      const limit = Parse.queryLimit(url, DEFAULT_LIMIT);
      const skip = skipParam(url);
      // One order, here and elsewhere (at most MAX_SUB_ISSUES): those here whole, the rest as keys.
      const keys = IssuesSql.selectSubKeys(sql, number());
      const order = keys.slice(skip, skip + limit);
      const here = IssuesSql.selectIssuesByNumber(
        sql,
        repoId,
        order.flatMap((k) => (k.repoId === null ? [k.number] : [])),
      );
      return json({
        items: order.flatMap((k) => {
          const issue = k.repoId === null ? here.get(k.number) : undefined;
          return issue === undefined ? [] : [issue];
        }),
        order,
        next: keys.length > skip + limit ? String(skip + limit) : null,
      } satisfies Issues.SubIssuePage);
    }
    case "GET /issues/:number(\\d+)/dependencies/blocked_by":
    case "GET /issues/:number(\\d+)/dependencies/blocking": {
      await can(access, issueAction("issues:read", "pulls:read"));
      await IssuesTypes.freshTypes(access, now);
      IssuesOps.mustIssue(access, number());
      const limit = Parse.queryLimit(url, DEFAULT_LIMIT);
      const skip = skipParam(url);
      const items = IssuesSql.selectDependencyIssues(
        sql,
        repoId,
        number(),
        route.path.endsWith("blocking") ? "blocking" : "blocked_by",
        limit + 1,
        skip,
      );
      const side = route.path.endsWith("blocking") ? "blocking" : "blocked_by";
      return json({
        items: items.slice(0, limit),
        next: items.length > limit ? String(skip + limit) : null,
        elsewhere:
          skip > 0
            ? []
            : IssuesSql.selectDependenciesAway(sql, number(), side).map(
                (d) => ({ repoId: d.repoId, number: d.other }),
              ),
      } satisfies Issues.DependencyPage);
    }
    case "PUT /issues/:number(\\d+)/dependencies-elsewhere": {
      const add = Parse.parseDependencyElsewhereAdd(await readBody(request));
      const acting = await writerOrJob(access, "issues:triage");
      return json(IssuesDepsAway.addAway(access, acting, number(), add, now));
    }
    case "DELETE /issues/:number(\\d+)/dependencies-elsewhere": {
      const { side, other } = Parse.parseDependencyElsewhere(
        await readBody(request),
      );
      const acting = await writerOrJob(access, "issues:triage");
      IssuesDepsAway.dropAway(access, acting, number(), side, other, now);
      return json(IssuesOps.mustIssue(access, number()));
    }
    case "POST /issues/:number(\\d+)/dependency-link": {
      const tell = Parse.parseDependencyTell(await readBody(request));
      const kept =
        tell.open === null
          ? IssuesDepsAway.dropAway(
              access,
              { told: tell.actor },
              number(),
              tell.side,
              tell.other,
              now,
            )
          : IssuesDepsAway.toldState(
              access,
              number(),
              tell.side,
              tell.other,
              tell.open,
            );
      if (!kept)
        throw new HttpError({
          status: 404,
          type: "not-found",
          message: "#" + String(number()) + " keeps no such dependency",
        });
      return noContent();
    }
    case "POST /issues/:number(\\d+)/dependencies/blocked_by": {
      const by = Parse.parseBlockedBy(await readBody(request));
      const acting = await writerOrJob(access, "issues:triage");
      return json(
        IssuesDeps.changeBlockedBy(
          access,
          acting,
          number(),
          { add: [by], remove: [] },
          now,
        ),
        201,
      );
    }
    case "DELETE /issues/:number(\\d+)/dependencies/blocked_by/:by(\\d+)": {
      const acting = await writerOrJob(access, "issues:triage");
      return json(
        IssuesDeps.changeBlockedBy(
          access,
          acting,
          number(),
          { add: [], remove: [Parse.numberParam(params, "by")] },
          now,
        ),
      );
    }
    case "PUT /issues/:number(\\d+)/dependencies/blocked_by": {
      const change = Parse.parseBlockedByChange(await readBody(request));
      const acting = await writerOrJob(access, "issues:triage");
      return json(
        IssuesDeps.changeBlockedBy(access, acting, number(), change, now),
      );
    }
    case "GET /issues/:number(\\d+)/family": {
      await can(access, issueAction("issues:read", "pulls:read"));
      IssuesOps.mustIssue(access, number());
      return json(IssuesSql.selectFamily(sql, repoId, number()));
    }
    case "GET /issues/:number(\\d+)/closing": {
      const { withheld } = await can(
        access,
        issueAction("issues:read", "pulls:read"),
      );
      const { issues, pulls } = IssuesClosing.closing(
        access,
        number(),
        url.searchParams.get("as"),
      );
      // Their titles are for who may read them: a token for pull requests alone hears of no issue, nor the reverse.
      return json({
        issues: withheld.includes("issues") ? [] : issues,
        pulls: withheld.includes("pulls") ? [] : pulls,
      } satisfies Issues.Closing);
    }
    case "GET /issues/:number(\\d+)/parent": {
      await can(access, issueAction("issues:read", "pulls:read"));
      await IssuesTypes.freshTypes(access, now);
      const { parent } = IssuesOps.mustIssue(access, number());
      if (parent === null)
        throw new HttpError({
          status: 404,
          type: "not-found",
          message: "#" + String(number()) + " has no parent",
        });
      return json(IssuesOps.mustIssue(access, parent));
    }
    case "POST /issues/:number(\\d+)/sub_issues": {
      const add = Parse.parseSubIssueAdd(await readBody(request));
      const acting = await writerOrJob(access, "issues:triage");
      return json(
        IssuesSubs.addSubIssue(access, acting, number(), add, now),
        201,
      );
    }
    case "DELETE /issues/:number(\\d+)/sub_issue": {
      const sub = Parse.parseSubIssueId(await readBody(request));
      const acting = await writerOrJob(access, "issues:triage");
      return json(
        IssuesSubs.removeSubIssue(access, acting, number(), sub, now),
      );
    }
    case "PATCH /issues/:number(\\d+)/sub_issues/priority": {
      const move = Parse.parseSubIssueMove(await readBody(request));
      const acting = await writerOrJob(access, "issues:triage");
      return json(IssuesSubs.moveSubIssue(access, acting, number(), move, now));
    }
    case "PUT /issues/:number(\\d+)/parent-elsewhere": {
      const take = Parse.parseParentElsewhereTake(await readBody(request));
      const acting = await writerOrJob(access, "issues:triage");
      return json(
        IssuesSubs.takeParentElsewhere(access, acting, number(), take, now),
      );
    }
    case "DELETE /issues/:number(\\d+)/parent-elsewhere": {
      const parent = Parse.parseElsewhere(await readBody(request));
      const acting = await writerOrJob(access, "issues:triage");
      IssuesSubs.dropParentElsewhere(access, acting, number(), parent, now);
      return noContent();
    }
    case "POST /issues/:number(\\d+)/sub-issues-elsewhere": {
      const add = Parse.parseSubIssueElsewhereAdd(await readBody(request));
      const acting = await writerOrJob(access, "issues:triage");
      return json(
        IssuesSubs.addSubIssueElsewhere(access, acting, number(), add, now),
        201,
      );
    }
    case "DELETE /issues/:number(\\d+)/sub-issues-elsewhere": {
      const sub = Parse.parseElsewhere(await readBody(request));
      const acting = await writerOrJob(access, "issues:triage");
      return json(
        IssuesSubs.removeSubIssueElsewhere(access, acting, number(), sub, now),
      );
    }
    case "GET /issues/:number(\\d+)/sub-issue-of": {
      await can(access, issueAction("issues:read", "pulls:read"));
      await IssuesTypes.freshTypes(access, now);
      const sub = {
        repoId: Parse.queryInt(url, "repo_id") ?? 0,
        number: Parse.queryInt(url, "number") ?? 0,
      };
      if (!IssuesSql.hasSubElsewhere(sql, number(), sub))
        throw new HttpError({
          status: 404,
          type: "not-found",
          message: "no such sub-issue of #" + String(number()),
        });
      return json(IssuesOps.mustIssue(access, number()));
    }
    case "DELETE /issues/:number(\\d+)/sub-issue-link": {
      const { end, other, actor } = Parse.parseSubLinkDrop(
        await readBody(request),
      );
      if (IssuesSql.selectRow(sql, number()) === undefined)
        throw new HttpError({
          status: 404,
          type: "not-found",
          message: "issue " + String(number()) + " not found",
        });
      if (end === "sub")
        IssuesSubs.dropParentElsewhere(
          access,
          { told: actor },
          number(),
          other,
          now,
        );
      else
        IssuesSubs.removeSubIssueElsewhere(
          access,
          { told: actor },
          number(),
          other,
          now,
        );
      return noContent();
    }
    case "GET /issues/:number(\\d+)/comments": {
      await can(access, issueAction("issues:read", "pulls:read"));
      IssuesOps.mustIssue(access, number());
      const last = lastOf(url);
      if (last !== undefined) {
        return json({
          items: await commentsShown(
            access,
            IssuesSql.selectLastComments(sql, repoId, number(), last),
          ),
          next: null,
        });
      }
      const page = IssuesSql.selectComments(
        sql,
        repoId,
        number(),
        Parse.queryAfter(url),
        Parse.queryLimit(url, DEFAULT_LIMIT),
        skipParam(url),
        Parse.queryInt(url, "since"),
      );
      return json({
        ...page,
        items: await commentsShown(access, page.items),
      });
    }
    case "POST /issues/:number(\\d+)/comments": {
      const posting = await readBody(request);
      const { body, mentions, teams } = Parse.parseText(posting);
      const asks = Parse.optBool(Parse.record(posting)["asks"], "asks");
      const pin = Parse.optBool(Parse.record(posting)["pin"], "pin");
      const sending = await SendsOps.sending(access, posting, body);
      const acting = await writerOrJob(
        access,
        issueAction("issues:write", "pulls:comment"),
      );
      const teamMentions = await NotifyTeams.expand(
        access.context,
        teams,
        acting.actor.accountId,
      );
      await LeakedWords.refuseInWords(
        access,
        acting,
        "this comment",
        [{ where: "its text", now: body }],
        now,
      );
      const n = number();
      // A pull's comment is a turn: stamped strictly after its latest (PullsOps.turnAt). No await
      // between the stamp, the write and the refresh, so nothing interleaves.
      const isPull = IssuesSql.selectRow(access.context.sql, n)?.isPull === 1;
      const at = isPull ? PullsOps.turnAt(access, n, now) : now;
      // A blank one stays blank, and is refused as one.
      const words =
        body.trim() === "" ? body : PushHooksCalls.signed(access, body);
      const posted = SendsOps.once(
        access.context,
        sending,
        {
          authorId: acting.actor.accountId,
          kind: "comment",
          on: n,
          make: () =>
            IssuesOps.commentOn(
              access,
              acting,
              {
                number: n,
                body: words,
                mentions,
                teamMentions,
                ...(asks === undefined ? {} : { asks }),
                ...(pin === undefined ? {} : { pin }),
                // A mod's asks no one to look now: `$.comment` does, within its hook's hour.
                ...(PushHooksCalls.isMod(access) ? { now: [] } : {}),
              },
              at,
            ),
          madeOf: (c) => ({ number: n, made: c.commentId }),
          read: (sent) => IssuesSql.selectComment(sql, repoId, sent.made),
        },
        at,
      );
      // A reply can hand the turn back: the pull's stored waiting-on follows it.
      if (isPull) PullsOps.refreshWaiting(access, n);
      return json(posted, 201);
    }
    case "GET /issues/:number(\\d+)/timeline": {
      const { withheld } = await can(
        access,
        issueAction("issues:read", "pulls:read"),
      );
      IssuesOps.mustIssue(access, number());
      const after = Parse.timelineCursor(url, "cursor") ?? null;
      const limit = Parse.queryLimit(url, DEFAULT_LIMIT);
      const page = IssuesSql.selectTimeline(
        sql,
        repoId,
        number(),
        after,
        limit,
      );
      return json({
        ...page,
        items: IssuesOps.withholdItems(access, withheld, page.items),
      });
    }
    case "POST /sends/:id/settle": {
      // Never a CI job's: it writes, on a permission every job's token has.
      const { actor } = await writer(access, "metadata:read");
      return json(
        SendsOps.settle(
          access.context,
          actor.accountId,
          params["id"] ?? "",
          now,
        ),
      );
    }
    case "POST /mentions/heard": {
      const heard = Parse.parseMentionsHeard(await readBody(request));
      // Each heard is a batch item: the route's `each`, ≤ MAX_MENTIONS_HEARD.
      countItems(heard.length);
      return json({ kept: IssuesSql.insertMentionsHeard(sql, heard) });
    }
    case "GET /issues/:number(\\d+)/still-assigned": {
      const { claims } = access;
      if (claims?.kind !== "service" || claims.acting.kind !== "for")
        throw new HttpError({
          status: 403,
          type: "forbidden",
          message: "Only for the agent it was assigned to",
        });
      const issue = IssuesSql.selectRow(sql, number());
      const open = issue?.state === "open";
      return json({
        stands:
          open &&
          IssuesSql.selectAssignees(sql, number()).includes(claims.acting.id),
        open,
        closedAt: open ? null : (issue?.closedAt ?? null),
      } satisfies Issues.Standing);
    }
    case "POST /issues/:number(\\d+)/picked-up": {
      const { claims } = access;
      // The route takes only auth's claim; one acting for no account has no agent to react as.
      if (claims?.kind !== "service" || claims.acting.kind !== "for")
        throw new HttpError({
          status: 403,
          type: "forbidden",
          message: "Only for an agent githost started",
        });
      const agent = {
        accountId: claims.acting.id,
        ownerId: Parse.parsePickedUp(await readBody(request)),
      };
      IssuesOps.react(
        access,
        actingOf(access, await canNow(access, agent, "issues:write")),
        { subject: "issue", subjectId: number(), content: "eyes" },
        now,
      );
      return noContent();
    }
    case "GET /issues/comments": {
      const { withheld } = await canEither(access, false);
      const { order, after } = CommentOrder.commentOrderOf(url);
      const page = IssuesSql.selectRepoComments(
        sql,
        repoId,
        order,
        after,
        Parse.queryLimit(url, DEFAULT_LIMIT),
        skipParam(url),
        Parse.queryInt(url, "since") ?? 0,
        withheld,
      );
      return json({
        ...page,
        items: await commentsShown(access, page.items),
        ...withheldBy(withheld),
      });
    }
    case "GET /issues/:number(\\d+)/events": {
      const { withheld } = await can(
        access,
        issueAction("issues:read", "pulls:read"),
      );
      IssuesOps.mustIssue(access, number());
      const page = IssuesSql.selectEvents(
        sql,
        repoId,
        number(),
        Parse.queryAfter(url),
        Parse.queryLimit(url, DEFAULT_LIMIT),
        skipParam(url),
      );
      return json({
        ...page,
        items: IssuesOps.withhold(access, withheld, page.items),
      });
    }
    case "GET /issues/comments/:commentId(\\d+)": {
      await allows(access, commentAction("issues:read", "pulls:read"));
      return json(
        (
          await commentsShown(access, [
            (IssuesSql.selectShownCommentRow(sql, commentId()) === undefined
              ? undefined
              : IssuesSql.selectComment(sql, repoId, commentId())) ??
              IssuesOps.notFound("comment not found"),
          ])
        )[0],
      );
    }
    case "PATCH /issues/comments/:commentId(\\d+)": {
      const { body, bodyWas, mentions } = Parse.parseText(
        await readBody(request),
      );
      const acting = await writerOrJob(
        access,
        commentAction("issues:write", "pulls:comment"),
      );
      await LeakedWords.refuseInWords(
        access,
        acting,
        "this edit",
        [
          {
            where: "its text",
            now: body,
            was: IssuesSql.selectCommentRow(sql, commentId())?.body,
          },
        ],
        now,
      );
      return json(
        IssuesOps.editComment(
          access,
          acting,
          { commentId: commentId(), body, bodyWas, mentions },
          now,
        ),
      );
    }
    case "DELETE /issues/comments/:commentId(\\d+)": {
      const acting = await writerOrJob(
        access,
        commentAction("issues:write", "pulls:comment"),
      );
      IssuesOps.deleteComment(access, acting, commentId(), now);
      return noContent();
    }
    case "PUT /issues/comments/:commentId(\\d+)/pin":
    case "DELETE /issues/comments/:commentId(\\d+)/pin": {
      const acting = await writerOrJob(
        access,
        commentAction("issues:write", "pulls:write"),
      );
      const pin = request.method === "PUT";
      const comment = IssuesOps.pinComment(
        access,
        acting,
        commentId(),
        pin,
        now,
      );
      return pin ? json(comment) : noContent();
    }
    case "GET /issues/:number(\\d+)/reactions":
    case "GET /issues/comments/:commentId(\\d+)/reactions": {
      const onIssue = route.path.startsWith("/issues/:number");
      await allows(
        access,
        onIssue
          ? issueAction("issues:read", "pulls:read")
          : commentAction("issues:read", "pulls:read"),
      );
      const subjectId = onIssue ? number() : commentId();
      if (onIssue) IssuesOps.mustIssue(access, subjectId);
      else if (
        IssuesSql.selectShownCommentRow(sql, subjectId) === undefined ||
        IssuesSql.selectComment(sql, repoId, subjectId) === undefined
      )
        IssuesOps.notFound("comment not found");
      return json(
        IssuesSql.selectReactions(
          sql,
          onIssue ? "issue" : "issue-comment",
          subjectId,
          Parse.queryLimit(url, DEFAULT_LIMIT),
          Parse.reactionsCursor(url),
          {
            skip: skipParam(url),
            content: Parse.queryOneOf(url, "content", Issues.REACTIONS),
          },
        ),
      );
    }
    case "POST /issues/:number(\\d+)/reactions":
    case "POST /issues/comments/:commentId(\\d+)/reactions": {
      const content = Parse.parseReaction(await readBody(request));
      const onIssue = route.path.startsWith("/issues/:number");
      const acting = await writer(
        access,
        onIssue
          ? issueAction("issues:write", "pulls:comment")
          : commentAction("issues:write", "pulls:comment"),
      );
      const change: IssuesOps.ReactionChange = {
        subject: onIssue ? "issue" : "issue-comment",
        subjectId: onIssue ? number() : commentId(),
        content,
      };
      const added = IssuesOps.react(access, acting, change, now);
      return reactionAnswer(
        acting,
        change.subject,
        change.subjectId,
        content,
        now,
        added,
      );
    }
    case "DELETE /issues/:number(\\d+)/reactions/:content":
    case "DELETE /issues/comments/:commentId(\\d+)/reactions/:content": {
      const onIssue = route.path.startsWith("/issues/:number");
      const acting = await writer(
        access,
        onIssue
          ? issueAction("issues:write", "pulls:comment")
          : commentAction("issues:write", "pulls:comment"),
      );
      IssuesOps.unreact(
        access,
        acting,
        {
          subject: onIssue ? "issue" : "issue-comment",
          subjectId: onIssue ? number() : commentId(),
          content: Parse.reactionParam(params),
        },
        now,
      );
      return noContent();
    }
    // What a restore can bring back, for who may restore it (triage), newest deleted first. One row
    // past the page says whether there are more.
    case "GET /issues/deleted/labels": {
      await allows(access, "labels:triage");
      const limit = Parse.queryLimit(url, 20);
      countItems(limit + 1);
      return json(IssuesSql.selectDeletedLabels(sql, repoId, limit));
    }
    case "GET /issues/deleted/milestones": {
      await allows(access, "labels:triage");
      const limit = Parse.queryLimit(url, 20);
      countItems(limit + 1);
      return json(IssuesSql.selectDeletedMilestones(sql, repoId, limit));
    }
    case "GET /labels": {
      await allows(access, "labels:read");
      const q = url.searchParams.get("q");
      const limit = Parse.queryLimit(url, DEFAULT_LIMIT);
      if (q !== null)
        return json(IssuesSql.selectLabelPicker(sql, repoId, q, limit));
      const order = Parse.labelOrder(url);
      const cursor = url.searchParams.get("cursor") ?? undefined;
      if (
        order.sort === "created" &&
        cursor !== undefined &&
        !/^\d{1,15}$/.test(cursor)
      )
        return Parse.contract("cursor must be a label's id with sort=created");
      return json(
        IssuesSql.selectLabels(
          sql,
          repoId,
          cursor,
          limit,
          skipParam(url),
          order,
        ),
      );
    }
    case "GET /labels/:name": {
      await allows(access, "labels:read");
      return json(
        IssuesSql.selectLabelByName(sql, repoId, Parse.param(params, "name")) ??
          IssuesOps.notFound("label not found"),
      );
    }
    case "PUT /labels/:name": {
      const save = Parse.parseLabelSave(
        Parse.param(params, "name"),
        await readBody(request),
      );
      const acting = await writerOrJob(access, "labels:triage");
      const label = IssuesSql.selectLabelByName(sql, repoId, save.name);
      await LeakedWords.refuseInWords(
        access,
        acting,
        "this label",
        [
          {
            where: "its name",
            now: save.newName ?? save.name,
            was: label?.name,
          },
          {
            where: "its description",
            now: save.description,
            was: label?.description,
          },
        ],
        now,
      );
      return json(IssuesOps.saveLabel(access, acting, save, now));
    }
    case "DELETE /labels/:name": {
      const acting = await writerOrJob(access, "labels:triage");
      IssuesOps.deleteLabel(access, acting, Parse.param(params, "name"), now);
      return noContent();
    }
    case "GET /milestones": {
      await allows(access, "labels:read");
      const q = url.searchParams.get("q");
      const state =
        Parse.queryOneOf(url, "state", ["open", "closed", "all"]) ?? "open";
      if (q !== null)
        return json(
          IssuesSql.selectMilestonePicker(
            sql,
            repoId,
            q,
            state,
            Parse.queryLimit(url, DEFAULT_LIMIT),
          ),
        );
      return json(
        IssuesSql.selectMilestones(
          sql,
          repoId,
          state,
          Parse.queryAfter(url),
          Parse.queryLimit(url, DEFAULT_LIMIT),
          skipParam(url),
        ),
      );
    }
    case "GET /milestones/:number(\\d+)": {
      await allows(access, "labels:read");
      return json(
        IssuesSql.selectMilestone(sql, repoId, number()) ??
          IssuesOps.notFound("milestone not found"),
      );
    }
    case "POST /milestones":
    case "PATCH /milestones/:number(\\d+)": {
      const save = Parse.parseMilestoneSave(
        route.method === "POST" ? undefined : number(),
        await readBody(request),
      );
      const acting = await writerOrJob(access, "labels:triage");
      const milestone =
        save.number === undefined
          ? undefined
          : IssuesSql.selectMilestone(sql, repoId, save.number);
      await LeakedWords.refuseInWords(
        access,
        acting,
        "this milestone",
        [
          { where: "its title", now: save.title, was: milestone?.title },
          {
            where: "its description",
            now: save.description,
            was: milestone?.description,
          },
        ],
        now,
      );
      return json(
        IssuesOps.saveMilestone(access, acting, save, now),
        route.method === "POST" ? 201 : 200,
      );
    }
    case "DELETE /milestones/:number(\\d+)": {
      const acting = await writerOrJob(access, "labels:triage");
      IssuesOps.deleteMilestone(access, acting, number(), now);
      return noContent();
    }
    case "GET /issues/link-facts": {
      await allows(access, "issues:read");
      return json(IssuesSql.selectLinkFacts(sql, Parse.parseLinkNumbers(url)));
    }
    case "GET /issues/texts": {
      return json(await textsOf(access, Parse.parseTextNumbers(url)));
    }
    case "GET /issues/reactors": {
      return json(await reactorsOf(access, Parse.parseReactors(url)));
    }
    case "GET /issues/versions": {
      const thing = url.searchParams.get("thing");
      if (thing === null) return Parse.contract("thing is required");
      const acting = await writer(
        access,
        thingActionFor(access, thing, "issues:read", "pulls:read"),
      );
      if (!IssuesOps.mayReadHistory(access, acting, thing))
        return IssuesOps.notFound("no such thing " + thing);
      return versionsOf(access, IssuesSql.VERSIONS_TABLE, url);
    }
    case "POST /issues/versions/restore": {
      const restore = Parse.parseRestore(await readBody(request));
      const acting = await writer(
        access,
        thingActionFor(access, restore.thingId, "issues:write", "pulls:write"),
      );
      // Only whoever may read the version is told what's in it; the restore refuses anybody else.
      if (IssuesOps.mayReadHistory(access, acting, restore.thingId))
        await LeakedWords.refuseInWords(
          access,
          acting,
          "this version",
          IssuesOps.restoredWords(access, restore),
          now,
        );
      IssuesOps.restoreVersion(access, acting, restore, now);
      return noContent();
    }
    case "POST /issues/versions/delete": {
      const revision = Parse.parseRestore(await readBody(request));
      const acting = await writer(
        access,
        thingActionFor(access, revision.thingId, "issues:write", "pulls:write"),
      );
      IssuesOps.deleteRevision(access, acting, revision, now);
      return noContent();
    }
    default:
      throw new HttpError({
        status: 501,
        type: "not-implemented",
        message: route.method + " " + route.path + " has no handler",
      });
  }
}

export {
  DEFAULT_LIMIT,
  json,
  noContent,
  readBody,
  openedOf,
  writer,
  writerOrJob,
  mustAssign,
  mustReach,
  versionsOf,
  routeIssues,
};
