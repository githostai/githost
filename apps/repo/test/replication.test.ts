// The stream from the log (replication-ops.ts): what a Repo event stands for at the payer's Tenant
// and each recipient's Inbox, and how the fan-out sends it (one call per destination object, held
// and retried when one fails, dropped when it's gone). Each case borrows a fresh RepoDomain's
// storage with the repository's row and ports that answer as the case scripts it.
import { actOf, byOf } from "./fixtures/acts.ts";
import { runInDurableObject } from "cloudflare:test";
import { unusedForks } from "./fixtures/forks-port.ts";
import { env } from "cloudflare:workers";
import { reads } from "@githost/directory/d1";
import type {
  DurableObjectState,
  DurableObjectStub,
} from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import { HttpError } from "@githost/lib/http-error";
import { applyAspectMigrations } from "@githost/lib/migrate";
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import type * as Events from "../src/events/events.ts";
import * as EventsSql from "../src/events/events-sql.ts";
import * as RecordEvent from "../src/events/record.ts";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import * as PacksSql from "../src/packs/packs-sql.ts";
import * as RefsActor from "../src/refs/refs-actor.ts";
import * as RefsOps from "../src/refs/refs-ops.ts";
import * as RefsSql from "../src/refs/refs-sql.ts";
import type * as Refs from "../src/refs/refs.ts";
import * as ReplicationOps from "../src/replication/replication-ops.ts";
import { facts, translate } from "../src/replication/replication-translate.ts";
import * as ReplicationSql from "../src/replication/replication-sql.ts";
import { MIGRATIONS, type RepoDomain } from "../src/repo/repo-domain.ts";
import * as RepoSql from "../src/repo/repo-sql.ts";
import type * as Repo from "../src/repo/repo.ts";
import * as StreamOps from "../src/inbox/stream/stream-ops.ts";
import type * as Stream from "../src/inbox/stream/stream.ts";
import { parseEvent } from "../src/tenant/ingest/ingest-ops.ts";
import * as Ingest from "../src/tenant/ingest/ingest.ts";
import { isObject, isStr } from "../src/tenant/tenant-parse.ts";
import { acting, AGENT, OWNER, PERSON, T0 } from "./fixtures/collab-world.ts";
import { repo } from "./fixtures/repo-values.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import { NO_JOBS } from "./fixtures/jobs-fake.ts";
import { NO_PLANNER } from "./fixtures/planner-fake.ts";
import { NO_BEACON } from "./fixtures/beacon-fake.ts";
import { NO_CROSS_REFS, NO_PROJECTS } from "./fixtures/cross-refs-fake.ts";
import { NO_WEBHOOKS } from "./fixtures/webhooks-fake.ts";

/** One delivery either port was sent: whose (a Tenant or an Inbox), and the batch. */
interface Sent {
  readonly kind: "tenant" | "inbox";
  readonly to: number;
  readonly body: Ingest.DeliverBody | Stream.Body;
}

/** How both ports answer each delivery (acks all of it by default). */
type Answer = (body: Ingest.DeliverBody | Stream.Body) => Ingest.DeliverAnswer;

const ackAll: Answer = (b) => ({
  acked: b.events.at(-1)?.seq ?? 0,
  refused: [],
});

let next = 0;

async function withRepo<T>(
  fn: (
    access: Repo.ContextAccess,
    sent: Sent[],
    script: { answer: Answer },
  ) => Promise<T> | T,
  /** What the object held before this code's migrations: its storage, with none applied yet. */
  before?: (storage: DurableObjectState["storage"]) => void,
): Promise<T> {
  next += 1;
  const stub = env.RepoDomain.getByName(
    "replication-" + String(next),
  ) as DurableObjectStub<RepoDomain>;
  return runInDurableObject(
    stub,
    async (_instance: RepoDomain, state: DurableObjectState) => {
      before?.(state.storage);
      applyAspectMigrations(state.storage, MIGRATIONS);
      RepoSql.insert(state.storage.sql, repo, T0);
      const sent: Sent[] = [];
      const script = { answer: ackAll };
      const context: Repo.Context = {
        env,
        state,
        storage: state.storage,
        sql: state.storage.sql,
        entity: repo,
        activeStream: undefined,
        directory: reads(env.directory),
        ports: {
          beacon: NO_BEACON,
          crossRefs: NO_CROSS_REFS,
          projectFacts: NO_PROJECTS,
          webhooks: NO_WEBHOOKS,
          forks: unusedForks,
          jobs: NO_JOBS,
          planner: NO_PLANNER,
          tenant: {
            role: () => Promise.reject(new Error("unused")),
            roles: () => Promise.reject(new Error("no roles batch here")),
            standing: () => Promise.reject(new Error("no standing reads here")),
            reserve: () => Promise.reject(new Error("unused")),
            countImages: () => Promise.resolve(),
            chargeCi: () => Promise.resolve(),
            addAgentCi: () => Promise.resolve(),
            places: () => Promise.reject(new Error("no places here")),
            admitCi: () => Promise.resolve({ ok: true as const }),
            settle: () => Promise.reject(new Error("unused")),
            removeStatus: () => Promise.resolve(),
            isPublic: async () => true,
            audit: () => Promise.resolve(),
            unlist: () => Promise.reject(new Error("unused")),
            usage: () =>
              Promise.resolve({
                limits: { unlimited: true as const, plan: "none" },
                usage: {
                  storageBytes: 0,
                  reservedBytes: 0,
                  repoCount: 0,
                  ciSeconds: 0,
                  period: "",
                  engineSeconds: 0,
                },
                warnings: [],
              }),
            teamIds: () => Promise.reject(new Error("unused")),
            startable: async (_home, b) => ({
              states: b.agents.map(() => "could" as const),
            }),
            expandTeams: () => Promise.reject(new Error("unused")),
            teamMembers: () => Promise.reject(new Error("unused")),
            approvers: () => Promise.reject(new Error("unused")),
            owns: async () => false,
            madeBy: () => Promise.resolve(null),
            hasMember: async () => false,
            issueTypes: async () => [],
            deliver: async (to, body) => {
              sent.push({ kind: "tenant", to, body });
              return script.answer(body);
            },
          },
          inbox: {
            deliver: async (to, body) => {
              sent.push({ kind: "inbox", to, body });
              return script.answer(body);
            },
          },
          directory: {
            kin: () =>
              Promise.resolve({
                ids: new Map(),
                repos: [],
                movedFrom: [],
                parentOwners: [],
              }),
            claimWiki: () => Promise.reject(new Error("unused")),
            settle: () => Promise.reject(new Error("unused")),
            restore: async () => {},
            wikiOf: async () => null,
            markDeleted: () => Promise.reject(new Error("unused")),
            release: () => Promise.reject(new Error("unused")),
            move: () => Promise.reject(new Error("unused")),
            siteAdmins: () => Promise.resolve({ owner: null, ids: [] }),
            whoAct: () => Promise.resolve(new Set()),
            peopleOf: () => Promise.resolve([]),
            askHearers: () =>
              Promise.resolve({ owner: null, saver: null, people: [] }),
            takenNames: () => Promise.reject(new Error("unused")),
            ids: () => Promise.reject(new Error("unused")),
            rename: () => Promise.resolve("renamed" as const),
            placeholders: () => Promise.resolve(new Map()),
            codeOwners: () => Promise.reject(new Error("unused")),
            authors: async () => new Map(),
            logins: async () => new Map(),
          },
          engine: noEngine,
        },
      };
      return fn({ context, claims: undefined, iss: undefined }, sent, script);
    },
  );
}

const DEST = "tenant:" + String(repo.tenantId);

const created: Events.Def = {
  type: "repo.created",
  actor: null,
  subject: { kind: "repo", id: String(repo.repoId) },
  payload: { name: repo.name, visibility: repo.visibility, parentId: null },
};

/** What's in flight for `dest`, as the fan-out would send it, parsed. */
function inFlight(access: Repo.ContextAccess, dest = DEST): unknown[] {
  return ReplicationOps.pending(access.context)
    .filter((p) => p.dest === dest)
    .map((p): unknown => JSON.parse(p.event));
}

/** The types in flight for `dest`, in seq order. */
function pending(access: Repo.ContextAccess, dest = DEST): string[] {
  return inFlight(access, dest).map((v) =>
    isObject(v) && isStr(v.type) ? v.type : "?",
  );
}

/** The Tenant's events in flight, read as the Tenant reads them. */
function tenantEvents(access: Repo.ContextAccess): Ingest.StreamEvent[] {
  return inFlight(access).flatMap((v) => {
    const e = parseEvent(v);
    return e === null ? [] : [e];
  });
}

/** Run the fan-out until the log is gone through: what the alarm does after each write. */
async function flush(access: Repo.ContextAccess): Promise<void> {
  for (let i = 0; i < 100; i++)
    if ((await ReplicationOps.fanout(access.context)) === "done") return;
  throw new Error("the fan-out didn't finish");
}

/** The events a Tenant was sent, in order. */
function sentToTenant(sent: readonly Sent[]): Ingest.StreamEvent[] {
  return sent.flatMap((s) =>
    s.kind === "tenant" ? (s.body.events as readonly Ingest.StreamEvent[]) : [],
  );
}

describe("replication: recording", () => {
  it("sends what a closed issue's agents offer to try, and again as those comments change (githost#716)", async () => {
    const YOU_CAN = "You can [open the tide table](/tides)";
    const offersIn = (sent: Sent[]) =>
      sentToTenant(sent).flatMap((e) =>
        e.type === "review/upsert" && e.offers !== undefined ? [e] : [],
      );
    const WRITER = 2 ** 40 + 1;
    const out = await withRepo(async (access, sent) => {
      RecordEvent.event(access.context, created, T0, byOf(access.context.sql));
      const owner = acting(OWNER, "admin");
      const agent = acting(WRITER, "admin", OWNER);
      let now = T0;
      const at = () => (now += 1);
      const open = (title: string) =>
        IssuesOps.openIssue(
          access,
          owner,
          { create: { title, body: "", labels: [] }, mentions: [] },
          at(),
        ).number;
      const say = (who: typeof owner, number: number, body: string) =>
        IssuesOps.commentOn(access, who, { number, body, mentions: [] }, at())
          .commentId;
      const set = (
        number: number,
        state: "open" | "closed",
        stateReason: "completed" | "not_planned" | null = null,
      ) =>
        IssuesOps.editIssue(
          access,
          owner,
          { number, patch: { state, stateReason }, mentions: [] },
          at(),
        );
      /** What one step sends of offers. */
      const after = async (step: () => unknown): Promise<unknown[]> => {
        await flush(access);
        const before = offersIn(sent).length;
        step();
        await flush(access);
        const news = offersIn(sent).slice(before);
        // Each is one the Tenant reads, offers and all.
        expect(news.map((e) => parseEvent(e))).toEqual(news);
        return news.map((e) => e.offers);
      };
      const n = open("Tides");
      const offer = say(agent, n, YOU_CAN);
      // A person's Done comes after the agent's words, and is never read as an offer itself.
      say(owner, n, "You can [stop now](/stop)");
      const steps = {
        closed: await after(() => set(n, "closed", "completed")),
        said: await after(() => say(owner, n, "Thank you")),
        edited: await after(() =>
          IssuesOps.editComment(
            access,
            agent,
            {
              commentId: offer,
              body: "You can [read the tides](/tides/today)",
              mentions: [],
            },
            at(),
          ),
        ),
        deleted: await after(() =>
          IssuesOps.deleteComment(access, agent, offer, at()),
        ),
      };
      const late = open("Said after");
      const whole = offersIn(sent).length;
      set(late, "closed", "completed");
      const saidAfter = await after(() => say(agent, late, YOU_CAN));
      const old = await after(() => {
        now += 11 * 60_000;
        say(agent, late, "You can [try something else](/else)");
      });
      const dropped = open("Not planned");
      say(agent, dropped, YOU_CAN);
      const notPlanned = await after(() =>
        set(dropped, "closed", "not_planned"),
      );
      const buried = open("Buried");
      say(agent, buried, YOU_CAN);
      for (let i = 0; i < 5; i++) say(owner, buried, "Word " + String(i));
      const pastFive = await after(() => set(buried, "closed", "completed"));
      // Closed by the merge of a pull request, whose description says it; what's said on the issue comes first.
      const { sql } = access.context;
      const merged = IssuesOps.openIssue(
        access,
        agent,
        {
          create: {
            title: "One table",
            body: `${YOU_CAN}.\n\nThe old one is gone.`,
            labels: [],
          },
          mentions: [],
        },
        at(),
      ).number;
      sql.exec(
        "UPDATE issues SET is_pull = 1, merged_at = ? WHERE number = ?",
        now,
        merged,
      );
      const byMerge = open("By a merge");
      const mergeCloses = await after(() => {
        const row = IssuesSql.selectRow(sql, byMerge);
        if (row === undefined) throw new Error("no issue");
        IssuesOps.setState(
          access,
          owner,
          row,
          { state: "closed", stateReason: "completed", pull: merged },
          at(),
        );
      });
      const thenSaid = await after(() =>
        say(agent, byMerge, "You can [read the tides](/tides/today)"),
      );
      const setTo = (n: number, state: "open" | "closed") =>
        after(() => {
          const row = IssuesSql.selectRow(sql, n);
          if (row === undefined) throw new Error("no issue");
          IssuesOps.setState(
            access,
            owner,
            row,
            { state, stateReason: state === "open" ? null : "completed" },
            at(),
          );
        });
      // Reopened, since what it offered wasn't right: closed again, the old sentence doesn't come back.
      const again = open("Mended");
      say(agent, again, "You can [open the tide table](/tides).");
      await setTo(again, "closed");
      await setTo(again, "open");
      say(agent, again, "The addresses work again.");
      const reclosed = await setTo(again, "closed");
      const reoffered = await after(() =>
        say(agent, again, "You can [read the tides](/tides/today)"),
      );
      await setTo(byMerge, "open");
      const mergeReclosed = await setTo(byMerge, "closed");
      return {
        reclosed,
        reoffered,
        mergeReclosed,
        steps,
        whole,
        saidAfter,
        old,
        notPlanned,
        pastFive,
        mergeCloses: { offers: mergeCloses, merged },
        thenSaid,
      };
    });
    const offered = (words: string, href: string) => [
      { authorId: WRITER, words, href, image: null, comment: null, pull: null },
    ];
    expect(out).toEqual({
      steps: {
        closed: [offered("You can open the tide table", "/tides")],
        said: [offered("You can open the tide table", "/tides")],
        edited: [offered("You can read the tides", "/tides/today")],
        // Taken back: the Tenant hears that there's none.
        deleted: [[]],
      },
      whole: 4,
      saidAfter: [offered("You can open the tide table", "/tides")],
      // Eleven minutes on, it's no longer what the close was about.
      old: [offered("You can open the tide table", "/tides")],
      mergeCloses: {
        offers: [
          [
            {
              authorId: WRITER,
              words: "You can open the tide table.",
              href: "/tides",
              image: null,
              comment: null,
              pull: out.mergeCloses.merged,
            },
          ],
        ],
        merged: out.mergeCloses.merged,
      },
      thenSaid: [offered("You can read the tides", "/tides/today")],
      reclosed: [],
      reoffered: [offered("You can read the tides", "/tides/today")],
      mergeReclosed: [],
      notPlanned: [],
      pastFive: [],
    });
  });

  it("sends nothing from a wiki: its Tenant doesn't list it, and its edits are its parent's to tell", async () => {
    const out = await withRepo(async (access, sent) => {
      const { sql } = access.context;
      sql.exec("UPDATE repo SET wiki_of = ?", repo.repoId + 1);
      RecordEvent.event(access.context, created, T0, byOf(sql));
      ReplicationOps.recordFacts(access.context, T0 + 1);
      ReplicationOps.recordReview(access.context, 1, T0 + 2);
      const wiki = RepoSql.select(sql);
      if (wiki === undefined) throw new Error("no repository");
      ReplicationOps.recordTagsReplaced(access.context, wiki, T0 + 3);
      ReplicationOps.recordMakers(access.context, wiki, [AGENT], T0 + 4);
      const logged = ReplicationOps.pending(access.context).length;
      await flush(access);
      return { logged, sent: sent.length };
    });
    expect(out).toEqual({ logged: 0, sent: 0 });
  });

  it("records the repository's facts, an issue's feed row and its review entry, in order", async () => {
    const out = await withRepo(async (access, sent) => {
      RecordEvent.event(access.context, created, T0, byOf(access.context.sql));
      await flush(access);
      IssuesOps.openIssue(
        access,
        acting(OWNER, "admin"),
        {
          create: { title: "Broken", body: "It crashes on start", labels: [] },
          mentions: [],
        },
        T0 + 1,
      );
      await flush(access);
      // The owner's agent comments: its home (its owner's Tenant) goes with its act.
      IssuesOps.commentOn(
        access,
        acting(AGENT, "admin", OWNER),
        { number: 1, body: "Only on Safari @mona", mentions: [OWNER] },
        T0 + 2,
      );
      await flush(access);
      const events = sentToTenant(sent);
      return {
        types: events.map((e) => e.type),
        facts: events[1],
        feed: events[3],
        review: events[4],
        agentFeed: events[6],
        commented: events.findLast(
          (e) => isObject(e) && e.type === "review/upsert",
        ),
      };
    });
    expect(out.types).toEqual([
      "repo/created",
      "repo/facts",
      "repo/hooks",
      "feed/event",
      "review/upsert",
      "repo/hooks",
      "feed/event",
      "review/upsert",
      "repo/hooks",
    ]);
    expect(out.facts).toMatchObject({
      type: "repo/facts",
      repoId: repo.repoId,
      parentId: null,
      pushedAt: null,
    });
    // The feed row names what it's about, with the title as it stands at the event.
    expect(out.feed).toMatchObject({
      type: "feed/event",
      actorId: OWNER,
      actorHome: null,
      kind: "issues.opened",
      subject: { kind: "issue", id: "1" },
      title: "Broken",
    });
    expect(out.agentFeed).toMatchObject({
      type: "feed/event",
      actorId: AGENT,
      actorHome: OWNER,
    });
    expect(out.review).toMatchObject({
      type: "review/upsert",
      entry: {
        repoId: repo.repoId,
        number: 1,
        kind: "issue",
        state: "open",
        title: "Broken",
        authorId: OWNER,
        // How it stood to the repository when it wrote it: search's author_association.
        authorRelation: "owner",
        assignees: [],
        requested: [],
        labelIds: [],
      },
      // Opening it mentions no one, and isn't a comment.
      added: { mentioned: [], commenter: null },
      // What search finds words in: the body as it was opened (the comment's own update follows).
      text: { body: "It crashes on start", comments: "" },
    });
    // The comment's update carries the body, and the comment apart from it (#585); and who the
    // comment adds: its author and its mentions.
    expect(out.commented).toMatchObject({
      type: "review/upsert",
      text: { body: "It crashes on start", comments: "Only on Safari @mona" },
      added: { mentioned: [OWNER], commenter: AGENT },
    });
  });

  it("sends each label once per change, and an entry its labels by id", async () => {
    const out = await withRepo(async (access, sent) => {
      RecordEvent.event(access.context, created, T0, byOf(access.context.sql));
      const admin = acting(OWNER, "admin");
      // An unknown name is created as the issue takes it: the label's own event comes first.
      IssuesOps.openIssue(
        access,
        admin,
        {
          create: { title: "Broken", body: "", labels: ["Bug"] },
          mentions: [],
        },
        T0 + 1,
      );
      const opened = tenantEvents(access);
      await flush(access);
      const from = sentToTenant(sent).length;
      // A rename and a delete are one event each, whatever carries the label.
      IssuesOps.saveLabel(
        access,
        admin,
        { name: "Bug", newName: "Defect", color: "d73a4a" },
        T0 + 2,
      );
      await flush(access);
      IssuesOps.deleteLabel(access, admin, "Defect", T0 + 3);
      await flush(access);
      const later = sentToTenant(sent).slice(from);
      return {
        label: opened.find((e) => isObject(e) && e.type === "repo/label"),
        review: opened.findLast(
          (e) => isObject(e) && e.type === "review/upsert",
        ),
        later: later.map((e) => (e.type === "repo/label" ? e.label : e.type)),
      };
    });
    const label = { labelId: 1, name: "Bug", color: "ededed", deleted: false };
    expect(out.label).toMatchObject({ type: "repo/label", label });
    expect(out.review).toMatchObject({ entry: { labelIds: [1] } });
    expect(out.later).toEqual([
      "feed/event",
      { ...label, name: "Defect", color: "d73a4a" },
      "repo/hooks",
      "feed/event",
      { ...label, name: "Defect", color: "d73a4a", deleted: true },
      "repo/hooks",
    ]);
  });

  it("records a rename and a visibility change, and the facts after every edit (its updatedAt moved)", async () => {
    const types = await withRepo((access) => {
      const edited = (payload: Events.Def["payload"]): Events.Def => ({
        type: "repo.edited",
        actor: null,
        subject: { kind: "repo", id: String(repo.repoId) },
        payload,
      });
      RecordEvent.event(
        access.context,
        edited({ renamedFrom: "old" }),
        T0,
        byOf(access.context.sql),
      );
      RecordEvent.event(
        access.context,
        edited({ visibilityFrom: "private" }),
        T0,
        byOf(access.context.sql),
      );
      RecordEvent.event(
        access.context,
        edited({ description: "x" }),
        T0,
        byOf(access.context.sql),
      );
      return pending(access);
    });
    expect(types).toEqual([
      "repo/renamed",
      "repo/facts",
      "repo/hooks",
      "repo/visibility",
      "repo/facts",
      "repo/hooks",
      "repo/facts",
      "repo/hooks",
    ]);
  });

  it("carries whether the repository is archived in its facts, and the Tenant refuses facts without it", async () => {
    const carried = await withRepo((access) => {
      const archived = {
        ...repo,
        settings: { ...repo.settings, archived: true },
      };
      return [
        facts(access.context.sql, archived),
        facts(access.context.sql, repo),
      ];
    });
    expect(carried.map((f): unknown => Reflect.get(f, "archived"))).toEqual([
      true,
      false,
    ]);
    const [first] = carried;
    const sent = { ...first, seq: 1, at: T0 };
    expect(parseEvent(sent)).toMatchObject({
      type: "repo/facts",
      archived: true,
    });
    const { archived: _dropped, ...without } = sent as Record<string, unknown>;
    expect(parseEvent(without)).toBeNull();
    expect(parseEvent({ ...sent, archived: "yes" })).toBeNull();
    expect(parseEvent(sent)).toMatchObject({ publicStatuses: false });
    expect(parseEvent({ ...sent, publicStatuses: "yes" })).toBeNull();
  });

  it("sends a restored repository's creation again with its facts, for the dates its backup had", async () => {
    const kept = { ...repo, createdAt: 1000, updatedAt: 3000, pushedAt: 2000 };
    const edited = (payload: Events.Def["payload"]): Events.Def => ({
      ...created,
      type: "repo.edited",
      payload,
    });
    const AT = { now: T0, origin: "https://githost.test" };
    const [restored, plain] = await withRepo(({ context: { sql } }) => [
      translate(sql, kept, edited({ name: repo.name, restore: true }), AT),
      translate(sql, kept, edited({ name: repo.name }), AT),
    ]);
    expect(restored).toMatchObject([
      { type: "repo/created", createdAt: 1000 },
      { type: "repo/facts", updatedAt: 3000, pushedAt: 2000 },
    ]);
    expect(plain.map((e) => e.type)).toEqual(["repo/facts"]);
  });

  it("tells a restored repository's labels and milestones, then each issue and pull with everyone it has had, a page at a time, and nobody else", async () => {
    const COUNT = ReplicationOps.RETELL_PAGE + 1;
    const out = await withRepo(async (access, sent) => {
      const { context } = access;
      const { sql } = context;
      // As a restore leaves them: rows, and a log that never sends them.
      sql.exec("INSERT INTO labels (name, created_at) VALUES ('Bug', 1)");
      for (let n = 1; n <= COUNT; n++) {
        sql.exec(
          "INSERT INTO issue_numbers (number, kind, at) VALUES (?, 'issue', 1)",
          n,
        );
        sql.exec(
          "INSERT INTO issues (number, is_pull, title, author_id, author_relation, state, created_at, updated_at) VALUES (?, 0, 't', ?, 'OWNER', 'open', 1, 1)",
          n,
          OWNER,
        );
      }
      sql.exec("INSERT INTO issue_labels (number, label_id) VALUES (2, 1)");
      IssuesSql.insertMilestone(
        sql,
        {
          title: "v1",
          description: null,
          dueOn: null,
          state: "open",
          creator: { accountId: OWNER, ownerId: null },
        },
        1,
      );
      sql.exec("UPDATE issues SET milestone = 1 WHERE number = 2");
      for (let id = 1; id <= Ingest.MAX_PEOPLE + 1; id++)
        sql.exec(
          "INSERT INTO issue_mentions (number, account_id) VALUES (2, ?)",
          id,
        );
      const comment = (number: number, author: number, deletedAt?: number) =>
        sql.exec(
          "INSERT INTO issue_comments (number, author_id, author_relation, body, created_at, deleted_at) VALUES (?, ?, 'NONE', 'x', 1, ?)",
          number,
          author,
          deletedAt ?? null,
        );
      // A thread longer than a page: PERSON on both, OWNER only past the first. Neither a deleted
      // comment's author nor the ghost is told.
      for (let i = 0; i < ReplicationOps.RETELL_PAGE; i++) comment(2, PERSON);
      comment(2, PERSON);
      comment(2, OWNER);
      comment(2, AGENT, 1);
      comment(2, 0);
      comment(3, AGENT);
      const waiting = (): ReplicationOps.RetellMessage | undefined => {
        const row = sql
          .exec<{ payload: string }>(
            "SELECT payload FROM actor_queue WHERE type = 'replication/retell'",
          )
          .toArray()[0];
        sql.exec("DELETE FROM actor_queue WHERE type = 'replication/retell'");
        return row === undefined
          ? undefined
          : (JSON.parse(row.payload) as ReplicationOps.RetellMessage);
      };
      context.storage.transactionSync(() => {
        ReplicationOps.retell(context);
      });
      const steps: string[] = [];
      for (let m = waiting(); m !== undefined; m = waiting()) {
        steps.push(m.part + " " + m.after.join("/"));
        ReplicationOps.retellQueued(context, m);
      }
      await flush(access);
      return {
        steps,
        events: sentToTenant(sent),
        inboxes: sent.filter((s) => s.kind === "inbox").length,
      };
    });
    expect(out.steps).toEqual([
      "labels 0/0",
      "milestones 0/0",
      "entries 0/0",
      "entries " + String(ReplicationOps.RETELL_PAGE) + "/0",
      "commenters 0/0",
      "commenters 2/" + String(ReplicationOps.RETELL_PAGE),
      "mentioned 0/0",
      "mentioned 2/" + String(Ingest.MAX_PEOPLE),
    ]);
    expect(out.inboxes).toBe(0);
    // The repository itself first, so its owner's lists say its settings as they are.
    expect(out.events[0]).toMatchObject({
      type: "repo/facts",
      archived: false,
      hasIssues: true,
      hasWiki: false,
    });
    expect(out.events[1]).toMatchObject({
      type: "repo/label",
      label: { name: "Bug" },
    });
    expect(out.events[2]).toMatchObject({
      type: "repo/milestone",
      milestone: { number: 1, title: "v1", deleted: false },
    });
    const entries = out.events.filter((e) => e.type === "review/upsert");
    expect(entries.map((e) => e.entry.number)).toEqual(
      Array.from({ length: COUNT }, (_, i) => i + 1),
    );
    expect(entries[1]?.entry.labelIds).toEqual([1]);
    expect(entries.slice(0, 2).map((e) => e.entry.milestone)).toEqual([
      null,
      1,
    ]);
    // Everyone, past what one event holds.
    const people = out.events.filter((e) => e.type === "review/people");
    expect(
      people.map((e) => [e.number, e.mentioned.length, e.commenters]),
    ).toEqual([
      [2, 0, [PERSON]],
      [2, 0, [PERSON, OWNER]],
      [3, 0, [AGENT]],
      [2, Ingest.MAX_PEOPLE, []],
      [2, 1, []],
    ]);
    // Every entry comes before anyone of it: the Tenant adds nobody to one it hasn't.
    expect(out.events.map((e) => e.type)).toEqual([
      "repo/facts",
      "repo/label",
      "repo/milestone",
      ...entries.map((e) => e.type),
      ...people.map((e) => e.type),
    ]);
  });

  it("tells nothing again from a wiki: its Tenant lists none of it", async () => {
    const queued = await withRepo(({ context }) => {
      context.sql.exec("UPDATE repo SET wiki_of = 1");
      ReplicationOps.retell(context);
      return context.sql
        .exec("SELECT 1 FROM actor_queue WHERE type = 'replication/retell'")
        .toArray().length;
    });
    expect(queued).toBe(0);
  });

  it("sends the facts from the ref-write door for every writer, the merge queue's too, and pushed_at only for a push", async () => {
    const out = await withRepo(async (access, sent) => {
      const A = "a".repeat(40);
      const zero = "0".repeat(40);
      const by = (reason: Repo.RefReason): Refs.Write => ({
        act: actOf(OWNER),
        reason,
        session: null,
      });
      const queueRef = "refs/heads/gh-readonly-queue/main/pr-2-" + A;
      RefsOps.apply(
        access,
        [{ name: queueRef, old: zero, new: A, forced: false }],
        by("queue"),
        T0 + 1,
        true,
      );
      await flush(access);
      // A refused write moves nothing, and sends nothing.
      RefsOps.apply(
        access,
        [{ name: queueRef, old: zero, new: A, forced: false }],
        by("queue"),
        T0 + 2,
        true,
      );
      RefsOps.apply(
        access,
        [{ name: "refs/tags/v1", old: zero, new: A, forced: false }],
        by("push"),
        T0 + 3,
        true,
      );
      await flush(access);
      const events = sentToTenant(sent);
      return { types: events.map((e) => e.type), events };
    });
    expect(out.types).toEqual(["repo/facts", "repo/facts"]);
    expect(out.events[0]).toMatchObject({
      refs: 1,
      lastPush: null,
      pushedAt: null,
    });
    expect(out.events[1]).toMatchObject({
      refs: 2,
      lastPush: { accountId: OWNER, ref: "refs/tags/v1" },
      pushedAt: T0 + 3,
    });
  });

  it("sends a push to the feed only for a branch or a tag: other refs are machinery", async () => {
    const out = await withRepo((access) => {
      const pushed = (ref: string): Events.Def => ({
        type: "refs.pushed",
        actor: { accountId: AGENT, ownerId: OWNER },
        subject: { kind: "ref", id: ref },
        payload: {
          ref,
          old: "0".repeat(40),
          new: "a".repeat(40),
          forced: true,
        },
      });
      for (const ref of [
        "refs/land/lock",
        "refs/land/queue/001797492570882-githost-plat-record",
        "refs/locks/battery-large",
        "refs/heads/ended/githost/zones/20261217T101508Z",
        "refs/heads/main",
        "refs/tags/v1",
      ])
        RecordEvent.event(
          access.context,
          pushed(ref),
          T0,
          byOf(access.context.sql),
        );
      return inFlight(access).map((v) =>
        isObject(v) && isStr(v.type)
          ? v.type +
            (isObject(v.payload) && isStr(v.payload.ref)
              ? " " + v.payload.ref
              : "")
          : null,
      );
    });
    expect(out.filter((e) => e !== "repo/hooks")).toEqual([
      "feed/event refs/heads/main",
      "feed/event refs/tags/v1",
    ]);
    // An organization's webhooks hear what a repository's own do: every push but saved work's.
    expect(out.filter((e) => e === "repo/hooks")).toHaveLength(5);
  });

  it("sends what a push was titled on the feed's row alone, and says when every title is to be forgotten", async () => {
    const ref = "refs/heads/main";
    const [a, b] = ["a".repeat(40), "b".repeat(40)];
    const out = await withRepo((access) => {
      const { sql } = access.context;
      const push = (old: string, to: string, title?: string): void => {
        RefsSql.apply(
          sql,
          [{ name: ref, old, new: to, title }],
          { act: actOf(OWNER), reason: "push", session: null },
          T0,
          true,
        );
        RecordEvent.event(
          access.context,
          {
            type: "refs.pushed",
            actor: { accountId: AGENT, ownerId: OWNER },
            subject: { kind: "ref", id: ref },
            payload: { ref, old, new: to, forced: false },
          },
          T0,
          byOf(sql),
        );
      };
      push("0".repeat(40), a, "Show the tides");
      push(a, b);
      RefsActor.forgetTitles(sql, T0);
      return {
        sent: inFlight(access).flatMap((v) =>
          isObject(v) &&
          (v.type === "feed/event" || v.type === "repo/titles-cleared")
            ? [[v.type, v.title]]
            : [],
        ),
        events: sql
          .exec<{ payload: string }>("SELECT payload FROM repo_events")
          .toArray()
          .map((r) => r.payload)
          .join(),
      };
    });
    expect(out.sent).toEqual([
      ["feed/event", "Show the tides"],
      ["feed/event", null],
      ["repo/titles-cleared", undefined],
    ]);
    expect(out.events).not.toContain("tides");
  });

  it("clears a pack's stray tip when a ref reaches it, but not for a merge queue group's own ref", async () => {
    const G = "9".repeat(40);
    const zero = "0".repeat(40);
    const out = await withRepo((access) => {
      const { sql } = access.context;
      PacksSql.insert(
        sql,
        {
          key: "r1/group.pack",
          objects: 1,
          bytes: 100,
          agent: "x",
          cut: null,
          merged: null,
          stray: [G],
        },
        PacksSql.UNCOUNTED,
        T0,
      );
      const after = (name: string): readonly string[] | undefined => {
        RefsOps.apply(
          access,
          [{ name, old: zero, new: G, forced: false }],
          {
            act: actOf(OWNER),
            reason: "queue",
            session: null,
          },
          T0 + 1,
          true,
        );
        return PacksSql.select(sql)[0]?.stray;
      };
      return {
        group: after("refs/heads/gh-readonly-queue/main/pr-2-" + G),
        landed: after("refs/tags/landed"),
      };
    });
    // The group's ref goes with the group, and may go before it lands.
    expect(out).toEqual({ group: [G], landed: undefined });
  });

  it("carries the row's last push and refs, leaving out review refs and writes that aren't pushes", async () => {
    const out = await withRepo((access) => {
      const { sql } = access.context;
      const A = "a".repeat(40);
      const B = "b".repeat(40);
      const write = (
        reason: Repo.RefReason,
        accountId: number,
      ): Refs.Write => ({
        act: actOf(accountId),
        reason,
        session: null,
      });
      const move = (
        name: string,
        old: string,
        to: string,
        w: Refs.Write,
      ): void => {
        RefsSql.apply(
          sql,
          [{ name, old, new: to, forced: false }],
          w,
          T0,
          true,
        );
      };
      const seen = [facts(sql, repo)];
      move("refs/heads/main", "0".repeat(40), A, write("push", OWNER));
      move("refs/tags/v1", "0".repeat(40), A, write("push", OWNER));
      move("refs/heads/topic", "0".repeat(40), A, write("push", PERSON));
      // A pull's revision ref and a merge: neither is counted, nor the last push.
      move("refs/reviews/2/head", "0".repeat(40), B, write("push", OWNER));
      move("refs/heads/main", A, B, write("merge", OWNER));
      seen.push(facts(sql, repo));
      move("refs/heads/topic", A, "0".repeat(40), write("push", OWNER));
      seen.push(facts(sql, repo));
      return seen;
    });
    expect(out[0]).toMatchObject({ lastPush: null, refs: 0, openPulls: 0 });
    expect(out[1]).toMatchObject({
      lastPush: { accountId: PERSON, ref: "refs/heads/topic" },
      refs: 3,
    });
    // Deleting a branch is a push to it: the count drops and it's the last push.
    expect(out[2]).toMatchObject({
      lastPush: { accountId: OWNER, ref: "refs/heads/topic" },
      refs: 2,
    });
  });

  it("queues one fan-out however many events it records, and writes nothing per recipient", async () => {
    const out = await withRepo((access) => {
      const { sql } = access.context;
      RecordEvent.event(access.context, created, T0, byOf(access.context.sql));
      RecordEvent.event(access.context, created, T0, byOf(access.context.sql));
      const count = (table: string): number =>
        sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM " + table).one().n;
      const rows = (): number[] => [
        count("repo_events"),
        count("actor_queue"),
        count("stream_held"),
        count("stream_behind"),
      ];
      const before = rows();
      // An issue opened with three people to tell: its events, and nothing for whom they tell.
      IssuesOps.openIssue(
        access,
        acting(OWNER, "admin"),
        {
          create: { title: "Many", labels: [], assignees: [PERSON, AGENT] },
          mentions: [],
        },
        T0 + 1,
      );
      return {
        types: sql
          .exec<{ type: string }>("SELECT type FROM actor_queue ORDER BY type")
          .toArray()
          .map((r) => r.type),
        before,
        after: rows(),
        events: count("repo_events") - (before[0] ?? 0),
      };
    });
    expect(out.types).toContain("replication/fanout");
    expect(out.types.filter((t) => t === "replication/fanout")).toHaveLength(1);
    expect(out.types).not.toContain("replication/retry");
    // The log grew by the opening's events; nothing else is per recipient.
    expect(out.after).toEqual([
      (out.before[0] ?? 0) + out.events,
      out.after[1],
      0,
      0,
    ]);
  });
});

/** The queued retry of `dest`, if one waits. */
function retryOf(
  access: Repo.ContextAccess,
  dest: string,
): { scheduled: number } | undefined {
  return access.context.sql
    .exec<{ scheduled: number }>(
      "SELECT scheduled FROM actor_queue WHERE type = 'replication/retry' AND payload = ?",
      JSON.stringify({ type: "replication/retry", dest }),
    )
    .toArray()[0];
}

const throwing =
  (status: number): Answer =>
  () => {
    throw new HttpError({ status, type: "x", message: "x" });
  };

describe("replication: delivery", () => {
  it("delivers in one call per destination, writes no row for it, forgets what it sent, and is drained", async () => {
    const out = await withRepo(async (access, sent) => {
      RecordEvent.event(access.context, created, T0, byOf(access.context.sql));
      RecordEvent.event(access.context, created, T0, byOf(access.context.sql));
      const before = ReplicationOps.drained(access.context);
      const result = await ReplicationOps.fanout(access.context);
      return {
        before,
        result,
        sent,
        behind: access.context.sql
          .exec<{ n: number }>("SELECT COUNT(*) AS n FROM stream_behind")
          .one().n,
        left: pending(access),
        kept: access.context.sql
          .exec<{ n: number }>(
            "SELECT COUNT(*) AS n FROM repo_events WHERE sends IS NOT NULL",
          )
          .one().n,
        drained: ReplicationOps.drained(access.context),
      };
    });
    expect(out.before).toBe(false);
    expect(out.result).toBe("done");
    expect(out.kept).toBe(0);
    expect(out.sent).toHaveLength(1);
    expect(out.sent[0]?.to).toBe(repo.tenantId);
    expect(out.sent[0]?.body.stream).toEqual({
      kind: "repo",
      id: repo.repoId,
      epoch: 0,
    });
    const seqs = out.sent[0]?.body.events.map((e) => e.seq) ?? [];
    expect(seqs).toHaveLength(6);
    expect(seqs).toEqual(seqs.toSorted((a, b) => a - b));
    expect(new Set(seqs).size).toBe(6);
    expect(out.behind).toBe(0);
    expect(out.left).toEqual([]);
    expect(out.drained).toBe(true);
  });

  it("sends what a recovery left behind and what came after it in two steps, one call a step (githost#855)", async () => {
    const out = await withRepo(async (access, sent) => {
      const { context } = access;
      RecordEvent.event(context, created, T0, byOf(context.sql));
      const last = EventsSql.lastSeq(context.sql);
      RecordEvent.event(context, created, T0 + 1, byOf(context.sql));
      // As a recovery leaves them: the streams start over under a higher epoch.
      context.sql.exec("UPDATE repo_events SET epoch = 7 WHERE seq > ?", last);
      const first = await ReplicationOps.fanout(context);
      const calls = sent.length;
      await flush(access);
      return { first, calls, sent, drained: ReplicationOps.drained(context) };
    });
    expect(out.calls).toBe(1);
    expect(out.first).toBe("more");
    expect(out.sent.map((s) => s.body.stream.epoch)).toEqual([0, 7]);
    expect(sentToTenant(out.sent)).toHaveLength(6);
    expect(out.drained).toBe(true);
  });

  it("goes on to a write made while it was calling, and sends it", async () => {
    const out = await withRepo(async (access, sent, script) => {
      RecordEvent.event(access.context, created, T0, byOf(access.context.sql));
      // The write lands while the step's calls are out, after it read its page.
      let wrote = false;
      script.answer = (b) => {
        if (!wrote) {
          wrote = true;
          RecordEvent.event(
            access.context,
            created,
            T0 + 1,
            byOf(access.context.sql),
          );
        }
        return ackAll(b);
      };
      const first = await ReplicationOps.fanout(access.context);
      const calls = sent.length;
      await flush(access);
      return {
        first,
        calls,
        after: sentToTenant(sent).length,
        drained: ReplicationOps.drained(access.context),
      };
    });
    expect(out.first).toBe("more");
    expect(out.calls).toBe(1);
    expect(out.after).toBeGreaterThan(2);
    expect(out.drained).toBe(true);
  });

  it("holds a failed destination's items, and its later ones behind them, and sends them in order once it answers", async () => {
    const out = await withRepo(async (access, sent, script) => {
      RecordEvent.event(access.context, created, T0, byOf(access.context.sql));
      script.answer = () => {
        throw new Error("unreachable");
      };
      const t = Date.now();
      await ReplicationOps.fanout(access.context);
      const retry = retryOf(access, DEST);
      // A later event while it's behind: held behind the first, not sent past them.
      script.answer = ackAll;
      RecordEvent.event(
        access.context,
        created,
        T0 + 1,
        byOf(access.context.sql),
      );
      await ReplicationOps.fanout(access.context);
      const callsWhileBehind = sent.length;
      const held = pending(access);
      await ReplicationOps.retryQueued(access.context, DEST);
      return {
        t,
        retry,
        callsWhileBehind,
        held,
        last: sent.at(-1)?.body.events.map((e) => e.type),
        left: pending(access),
        drained: ReplicationOps.drained(access.context),
      };
    });
    expect(out.retry?.scheduled).toBeGreaterThanOrEqual(out.t + 2_000);
    expect(out.callsWhileBehind).toBe(1);
    expect(out.held).toEqual([
      "repo/created",
      "repo/facts",
      "repo/hooks",
      "repo/created",
      "repo/facts",
      "repo/hooks",
    ]);
    expect(out.last).toEqual(out.held);
    expect(out.left).toEqual([]);
    expect(out.drained).toBe(true);
  });

  it("backs off a destination that keeps failing", async () => {
    const out = await withRepo(async (access, _sent, script) => {
      RecordEvent.event(access.context, created, T0, byOf(access.context.sql));
      script.answer = () => {
        throw new Error("unreachable");
      };
      await ReplicationOps.fanout(access.context);
      await ReplicationOps.retryQueued(access.context, DEST);
      await ReplicationOps.retryQueued(access.context, DEST);
      const t = Date.now();
      return { t, retry: retryOf(access, DEST), left: pending(access) };
    });
    // Three failures in a row: the third retry waits 2 s × 2².
    expect(out.retry?.scheduled).toBeGreaterThanOrEqual(out.t + 7_000);
    expect(out.left).toEqual(["repo/created", "repo/facts", "repo/hooks"]);
  });

  it("sends the Tenant what it can't read here, and holds from where the Tenant stopped until it's taken", async () => {
    const out = await withRepo(async (access, sent, script) => {
      const { sql } = access.context;
      RecordEvent.event(access.context, created, T0, byOf(sql));
      script.answer = () => {
        throw new Error("unreachable");
      };
      await ReplicationOps.fanout(access.context);
      // The second as an earlier version wrote it: a visibility this one can't read.
      const second = ReplicationSql.selectHeld(sql, DEST)[1]?.seq ?? 0;
      sql.exec(
        "UPDATE stream_held SET item = ? WHERE dest = ? AND seq = ?",
        JSON.stringify({
          type: "repo/visibility",
          repoId: repo.repoId,
          at: T0,
        }),
        DEST,
        second,
      );
      // The Tenant stops before it, as it does at a visibility it can't read.
      script.answer = () => ({ acked: second - 1, refused: [] });
      await ReplicationOps.retryQueued(access.context, DEST);
      const first = {
        sent: sent.at(-1)?.body.events.map((e) => e.type),
        left: pending(access),
      };
      const t = Date.now();
      await ReplicationOps.retryQueued(access.context, DEST);
      const stuck = {
        t,
        left: pending(access),
        retry: retryOf(access, DEST),
        drained: ReplicationOps.drained(access.context),
      };
      script.answer = ackAll;
      await ReplicationOps.retryQueued(access.context, DEST);
      return { first, stuck, drained: ReplicationOps.drained(access.context) };
    });
    expect(out.first).toEqual({
      sent: ["repo/created", "repo/visibility", "repo/hooks"],
      left: ["repo/visibility", "repo/hooks"],
    });
    // Taking nothing is a failure: tried again later, not at once.
    expect(out.stuck.left).toEqual(["repo/visibility", "repo/hooks"]);
    expect(out.stuck.retry?.scheduled).toBeGreaterThan(out.stuck.t);
    expect(out.stuck.drained).toBe(false);
    expect(out.drained).toBe(true);
  });

  it("holds what the Tenant stopped short of on the first send", async () => {
    const out = await withRepo(async (access, sent, script) => {
      RecordEvent.event(access.context, created, T0, byOf(access.context.sql));
      script.answer = (b) => ({ acked: b.events[0]?.seq ?? 0, refused: [] });
      await ReplicationOps.fanout(access.context);
      return {
        sent: sent.map((s) => s.body.events.map((e) => e.type)),
        left: pending(access),
        retry: retryOf(access, DEST),
      };
    });
    expect(out.sent).toEqual([["repo/created", "repo/facts", "repo/hooks"]]);
    expect(out.left).toEqual(["repo/facts", "repo/hooks"]);
    expect(out.retry).toBeDefined();
  });

  it("drops what a destination answers 410 to, and the stream is drained", async () => {
    const out = await withRepo(async (access, _sent, script) => {
      RecordEvent.event(access.context, created, T0, byOf(access.context.sql));
      script.answer = throwing(410);
      const result = await ReplicationOps.fanout(access.context);
      return {
        result,
        retry: retryOf(access, DEST),
        drained: ReplicationOps.drained(access.context),
      };
    });
    expect(out.result).toBe("done");
    expect(out.retry).toBeUndefined();
    expect(out.drained).toBe(true);
  });

  it("tells the old payer removed and the new one the repository, at its epoch, on a transfer", async () => {
    const out = await withRepo(async (access, sent) => {
      RecordEvent.event(access.context, created, T0, byOf(access.context.sql));
      await flush(access);
      sent.length = 0;
      const { storage, sql } = access.context;
      AuditSql.act(storage, { actor: Audit.NOBODY, now: T0 }, () => {
        sql.exec(
          "UPDATE repo SET tenant_id = ?, owner_id = ?, generation = 1",
          77,
          77,
        );
      });
      RecordEvent.event(
        access.context,
        {
          type: "repo.transferred",
          actor: null,
          subject: { kind: "repo", id: String(repo.repoId) },
          payload: {},
        },
        T0,
        byOf(access.context.sql),
      );
      const old = pending(access);
      const fresh = pending(access, "tenant:77");
      await flush(access);
      return { old, fresh, sent };
    });
    expect(out.old).toEqual(["repo/removed"]);
    expect(out.fresh).toEqual(["repo/created", "repo/facts", "repo/hooks"]);
    const toNew = out.sent.find((s) => s.to === 77);
    const toOld = out.sent.find((s) => s.to === repo.tenantId);
    expect(toNew?.body.stream.epoch).toBe(1);
    expect(toNew?.body.events[0]).toMatchObject({
      type: "repo/created",
      ownerId: 77,
    });
    expect(toOld?.body.stream.epoch).toBe(0);
    expect(toOld?.body.events[0]).toMatchObject({
      type: "repo/removed",
      why: "repository-transferred",
    });
  });

  it("retries a destination that isn't constructed yet, and delivers once it is", async () => {
    const out = await withRepo(async (access, sent, script) => {
      RecordEvent.event(access.context, created, T0, byOf(access.context.sql));
      script.answer = throwing(404);
      await ReplicationOps.fanout(access.context);
      const kept = pending(access);
      script.answer = ackAll;
      await ReplicationOps.retryQueued(access.context, DEST);
      return {
        kept,
        calls: sent.length,
        left: pending(access),
        drained: ReplicationOps.drained(access.context),
      };
    });
    expect(out.kept).toEqual(["repo/created", "repo/facts", "repo/hooks"]);
    expect(out.calls).toBe(2);
    expect(out.left).toEqual([]);
    expect(out.drained).toBe(true);
  });

  it("holds what the log still owes when a restore is about to replace it, and sends it once", async () => {
    const out = await withRepo(async (access, sent) => {
      const { context } = access;
      RecordEvent.event(context, created, T0, byOf(context.sql));
      const owed = inFlight(access);
      ReplicationOps.holdUnsent(context, T0 + 1);
      context.sql.exec("DELETE FROM repo_events");
      const held = inFlight(access);
      await flush(access);
      const before = sent.length;
      const retry = retryOf(access, DEST);
      await ReplicationOps.retryQueued(context, DEST);
      return {
        owed,
        held,
        before,
        retry,
        sent: sent.map((s) => s.body.events),
      };
    });
    expect(out.owed).toHaveLength(3);
    expect(out.held).toEqual(out.owed);
    expect(out.before).toBe(0);
    expect(out.retry).toBeDefined();
    expect(out.sent).toEqual([out.owed]);
  });

  it("takes a 404 that lasts a day of retries as gone", async () => {
    const out = await withRepo(async (access, _sent, script) => {
      RecordEvent.event(access.context, created, T0, byOf(access.context.sql));
      script.answer = throwing(404);
      await ReplicationOps.fanout(access.context);
      access.context.sql.exec("UPDATE stream_behind SET attempt = 160");
      await ReplicationOps.retryQueued(access.context, DEST);
      return { drained: ReplicationOps.drained(access.context) };
    });
    expect(out.drained).toBe(true);
  });
});

describe("replication: the feed", () => {
  it("leaves out whom an event tells and what each hears, which are notify's", async () => {
    const out = await withRepo((access) => {
      RecordEvent.event(access.context, created, T0, byOf(access.context.sql));
      RecordEvent.event(
        access.context,
        {
          type: "merge_queue.removed",
          actor: { accountId: OWNER, ownerId: null },
          subject: { kind: "pull", id: "12" },
          payload: {
            number: 12,
            reason: "stopped",
            tell: [{ accountId: AGENT, reason: "comment", reach: "send" }],
            own: { [String(AGENT)]: { why: "It reads acme/secret#12." } },
          },
        },
        T0 + 1,
        byOf(access.context.sql),
      );
      return tenantEvents(access).findLast(
        (e) => isObject(e) && e.type === "feed/event",
      );
    });
    expect(out).toMatchObject({
      kind: "merge_queue.removed",
      payload: { number: 12, reason: "stopped" },
    });
    expect(JSON.stringify(out)).not.toMatch(/tell|own|secret/);
  });
});

describe("replication: notifications", () => {
  it("sends an issue's notifications to each recipient's Inbox, one call each", async () => {
    const out = await withRepo(async (access, sent) => {
      IssuesOps.openIssue(
        access,
        acting(OWNER, "admin"),
        {
          create: {
            title: "Kiosk drops a frame",
            labels: [],
            assignees: [PERSON],
          },
          mentions: [],
        },
        T0,
      );
      const person = "inbox:" + String(PERSON);
      const owner = "inbox:" + String(OWNER);
      const queued = pending(access, person);
      const ownerQueued = pending(access, owner);
      await flush(access);
      return {
        queued,
        ownerQueued,
        sent: sent.filter((s) => s.kind === "inbox"),
        left: pending(access, person),
      };
    });
    // Opening with an assignee records issues.opened and issues.assigned: the assignee is told once,
    // and the opener gets a look for each.
    expect(out.queued).toEqual(["inbox/delivery"]);
    expect(out.ownerQueued).toEqual(["inbox/delivery", "inbox/delivery"]);
    expect(out.sent.map((s) => s.to).toSorted((a, b) => a - b)).toEqual(
      [OWNER, PERSON].toSorted((a, b) => a - b),
    );
    expect(out.sent.find((s) => s.to === PERSON)).toMatchObject({
      kind: "inbox",
      to: PERSON,
      body: {
        stream: { kind: "repo", id: repo.repoId, epoch: 0 },
        events: [
          {
            type: "inbox/delivery",
            delivery: {
              reason: "assign",
              look: false,
              subject: {
                type: "Issue",
                number: 1,
                title: "Kiosk drops a frame",
              },
            },
          },
        ],
      },
    });
    expect(out.left).toEqual([]);
  });

  it("calls at most twenty destinations a step, and loses none past them", async () => {
    const out = await withRepo(async (access, sent) => {
      const many = Array.from({ length: 30 }, (_, i) => 900_000 + i);
      const outbox = ReplicationOps.inboxOutbox(access.context, repo, T0);
      access.context.storage.transactionSync(() => {
        for (const id of many)
          outbox.put("inbox:" + String(id), {
            type: "inbox/watch-delete",
            at: T0,
            watch: { repoId: repo.repoId, watchId: "w" + String(id) },
          });
      });
      const steps: number[] = [];
      for (let i = 0; i < 10; i++) {
        const before = sent.length;
        const r = await ReplicationOps.fanout(access.context);
        steps.push(sent.length - before);
        if (r === "done") break;
      }
      return {
        steps,
        to: sent.map((s) => s.to).toSorted((a, b) => a - b),
        many,
      };
    });
    expect(Math.max(...out.steps)).toBeLessThanOrEqual(20);
    expect(out.to).toEqual(out.many.toSorted((a, b) => a - b));
  });

  it.each([
    ["first", [1], [2, 3]],
    ["between two it can", [2], [1, 3]],
    ["last", [3], [1, 2]],
  ] as const)(
    "skips an item it can't read, %s in line, and the Inbox takes the rest",
    async (_, unread, read) => {
      const out = await withRepo(async (access, sent, script) => {
        const { sql } = access.context;
        const dest = "inbox:" + String(PERSON);
        const outbox = ReplicationOps.inboxOutbox(access.context, repo, T0);
        for (const n of [1, 2, 3])
          outbox.put(dest, {
            type: "inbox/watch-delete",
            at: T0,
            watch: { repoId: repo.repoId, watchId: "w" + String(n) },
          });
        script.answer = throwing(503);
        await flush(access);
        const failed = sent.length;
        // Items this code can't read.
        for (const n of unread)
          sql.exec(
            "UPDATE stream_held SET item = json_set(item, '$.type', 'inbox/gone') WHERE json_extract(item, '$.watch.watchId') = ?",
            "w" + String(n),
          );
        script.answer = ackAll;
        await ReplicationOps.retryQueued(access.context, dest);
        // As the Inbox reads the batch.
        const { events } = StreamOps.parse(
          JSON.parse(JSON.stringify(sent[failed]?.body)),
        );
        return {
          calls: sent.length - failed,
          took: events.map((e) =>
            e.applied?.kind === "watch-delete" ? e.applied.watch.watchId : null,
          ),
          left: pending(access, dest),
          drained: ReplicationOps.drained(access.context),
        };
      });
      expect(out).toEqual({
        calls: 1,
        took: read.map((n) => "w" + String(n)),
        left: [],
        drained: true,
      });
    },
  );
});
