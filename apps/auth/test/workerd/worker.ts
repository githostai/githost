// The test pool's entry: auth's Worker as it ships, beside fakes of the repo Domains it calls
// (vitest.config.ts binds them under repo's binding names). A fake answers a construction as its
// contract does (201, then 409 `constructed`) and keeps every request it was sent, in order, for
// the test to read (sentTo). Each call is first held to repo's own guard and to the list of calls repo's suite answers
// (judged.ts). It decides nothing else: what repo does with a request is repo's suite.
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import type { Route } from "@githost/lib/route-table";
import { OBJECT_ROUTES, SERVICE_ROUTES } from "../../../repo/src/routes.ts";
import type { Env } from "../../src/cloudflare.ts";
import { refusalOf } from "./judged.ts";

export { AccountDomain } from "../../src/account/account-domain.ts";
export { LimitDomain } from "../../src/limit/limit-domain.ts";
export { default } from "../../src/index.ts";

/** One request a fake was sent. */
interface Sent {
  readonly method: string;
  readonly path: string;
  readonly authorization: string | null;
  readonly body: unknown;
  /** Who a machine call says it's by (x-githost-by), when it says. */
  readonly by?: string;
  /** Why a stop nobody pressed is made (x-githost-shut), when it says. */
  readonly shut?: string;
  /** A file's digest (RFC 9530), when a machine call carries one. */
  readonly digest?: string;
}

/** An answer a test gives one request. */
interface Answer {
  readonly status: number;
  readonly body: unknown;
}

/** What repo answers a start's steps, unless a test says otherwise. */
const MAKING: Readonly<Record<string, Answer>> = {
  "POST /repos": { status: 201, body: { repoId: 7 } },
  "POST /commits": { status: 201, body: { commit: "c".repeat(40) } },
  "POST /issues": { status: 201, body: { number: 1 } },
  "POST /issues/1/assignees": { status: 200, body: { number: 1 } },
};

class FakeRepoDomainBase extends DurableObject<Env> {
  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const text = await request.text();
    const sent: Sent = {
      method: request.method,
      path: url.pathname + url.search,
      authorization: request.headers.get("Authorization"),
      // A file put in a machine is its own bytes, kept as text; every other body is JSON.
      body:
        text === ""
          ? null
          : url.pathname === "/machine/file"
            ? text
            : JSON.parse(text),
      ...(request.headers.has("content-digest")
        ? { digest: request.headers.get("content-digest") ?? "" }
        : {}),
      ...(request.headers.has("x-githost-by")
        ? { by: request.headers.get("x-githost-by") ?? "" }
        : {}),
      ...(request.headers.has("x-githost-shut")
        ? { shut: request.headers.get("x-githost-shut") ?? "" }
        : {}),
    };
    const before = (await this.ctx.storage.get<Sent[]>("sent")) ?? [];
    await this.ctx.storage.put("sent", [...before, sent]);
    // What a program's start makes (proposal-steps.ts). A test may queue what one is answered instead
    // (`answers:METHOD /path`, in order).
    const making = MAKING[request.method + " " + url.pathname];
    const asked = "answers:" + request.method + " " + url.pathname;
    const [answer, ...rest] =
      (await this.ctx.storage.get<readonly Answer[]>(asked)) ?? [];
    if (answer !== undefined) {
      await this.ctx.storage.put(asked, rest);
      return Response.json(answer.body, { status: answer.status });
    }
    // An agent's role on a repository (PUT /reach/access/:repo/:agent), down once when a test says
    // (`accessDown`).
    if (request.method === "PUT" && url.pathname.startsWith("/reach/access/")) {
      if ((await this.ctx.storage.get<boolean>("accessDown")) === true) {
        await this.ctx.storage.delete("accessDown");
        return Response.json(
          { type: "unavailable", message: "The Tenant is down" },
          { status: 503 },
        );
      }
      // Or refused, once (`accessRefused`), as where the repository has gone.
      if ((await this.ctx.storage.get<boolean>("accessRefused")) === true) {
        await this.ctx.storage.delete("accessRefused");
        return Response.json(
          { type: "not-found", message: "Not Found" },
          { status: 404 },
        );
      }
      return Response.json(sent.body);
    }
    if (making !== undefined)
      return Response.json(making.body, { status: making.status });
    if (request.method === "POST" && url.pathname === "/") {
      if ((await this.ctx.storage.get<boolean>("constructed")) === true)
        return Response.json(
          { type: "constructed", message: "Already constructed" },
          { status: 409 },
        );
      await this.ctx.storage.put("constructed", true);
      // An organization's Tenant: its first owner is its one member (whichMembers below).
      const firstOwner: unknown =
        typeof sent.body === "object" && sent.body !== null
          ? Reflect.get(sent.body, "firstOwner")
          : null;
      if (typeof firstOwner === "number")
        await this.ctx.storage.put("owners", [firstOwner]);
      return Response.json({ createdAt: Date.now() }, { status: 201 });
    }
    // An Account's audit copies, refused as a Tenant refuses them when it isn't that account's home
    // (audit-copies.ts there), while a test has stored `auditRefused`.
    if (
      request.method === "POST" &&
      url.pathname === "/audit/copies" &&
      (await this.ctx.storage.get<boolean>("auditRefused")) === true
    )
      return Response.json(
        { type: "forbidden", message: "This Tenant isn't account's home" },
        { status: 403 },
      );
    // A delivery (repo's ingest), answered as the Tenant does: a batch that follows on the stream's
    // last ack is applied whole; one that doesn't is answered with where to resend from. A test may
    // make the next delivery fail (deliverFails: true, or how many), with a Retry-After
    // (deliverRetryAfter, seconds), move the stream's ack (ackOf), or have it stuck at a seq
    // (stuckAt): what's before it is acked, and nothing from it on.
    if (request.method === "POST" && url.pathname === "/replication/deliver") {
      const fails = await this.ctx.storage.get<boolean | number>(
        "deliverFails",
      );
      if (fails === true || (typeof fails === "number" && fails > 0)) {
        if (typeof fails === "number" && fails > 1)
          await this.ctx.storage.put("deliverFails", fails - 1);
        else await this.ctx.storage.delete("deliverFails");
        const after = await this.ctx.storage.get<number>("deliverRetryAfter");
        return Response.json(
          { type: "unavailable", message: "The Tenant is down" },
          {
            status: 503,
            headers:
              after === undefined ? {} : { "Retry-After": String(after) },
          },
        );
      }
      const body =
        typeof sent.body === "object" && sent.body !== null ? sent.body : {};
      const stream: unknown = Reflect.get(body, "stream");
      const id: unknown =
        typeof stream === "object" && stream !== null
          ? Reflect.get(stream, "id")
          : undefined;
      const events: unknown = Reflect.get(body, "events");
      const seqs = (Array.isArray(events) ? events : []).map((e: unknown) =>
        typeof e === "object" && e !== null ? Number(Reflect.get(e, "seq")) : 0,
      );
      const key = "ack:" + String(id);
      // A later run of the stream (`epoch`) starts again at 1; an earlier one is refused.
      const epoch = Number(Reflect.get(Object(stream), "epoch") ?? 0);
      const held =
        (await this.ctx.storage.get<number>("epoch:" + String(id))) ?? 0;
      if (epoch < held)
        return Response.json(
          { type: "stream-superseded", message: "An older run" },
          { status: 410 },
        );
      // A version that arrived late (`lateVersion`) is held by then: refused, once.
      const late = await this.ctx.storage.get<number>("lateVersion");
      if (epoch > held && late !== undefined) {
        await this.ctx.storage.delete("lateVersion");
        await this.ctx.storage.put("version", late);
        return Response.json(
          { type: "grant-held", message: "A newer version is held" },
          { status: 409 },
        );
      }
      if (epoch > held) {
        await this.ctx.storage.put("epoch:" + String(id), epoch);
        await this.ctx.storage.put(key, 0);
      }
      const acked = (await this.ctx.storage.get<number>(key)) ?? 0;
      // As the Tenant answers what it has applied already: its own ack, nothing more.
      if ((seqs.at(-1) ?? 0) <= acked && seqs.length > 0)
        return Response.json({ acked, refused: [] });
      if (seqs[0] !== acked + 1)
        return Response.json({ resendFrom: acked + 1 });
      const stuckAt =
        (await this.ctx.storage.get<number>("stuckAt")) ??
        Number.POSITIVE_INFINITY;
      const last = seqs.filter((s) => s < stuckAt).at(-1) ?? acked;
      await this.ctx.storage.put(key, last);
      return Response.json({ acked: last, refused: [] });
    }
    // A codespace told, or gone, while a test has it down (`toldDown`).
    if (
      url.pathname.startsWith("/codespaces/list/") &&
      (await this.ctx.storage.get<boolean>("toldDown")) === true
    )
      return Response.json(
        { type: "unavailable", message: "The Tenant is down" },
        { status: 503 },
      );
    // What the person whose home this is holds at other Tenants (GET /views/held): what a test stored
    // (`held`), else nothing; 503 while `heldFails`.
    if (request.method === "GET" && url.pathname === "/views/held") {
      if ((await this.ctx.storage.get<boolean>("heldFails")) === true)
        return Response.json(
          { type: "unavailable", message: "The Tenant is down" },
          { status: 503 },
        );
      return Response.json(
        (await this.ctx.storage.get("held")) ?? { tenants: 0, invitations: [] },
      );
    }
    if (
      request.method === "DELETE" &&
      url.pathname.startsWith("/reach/invitations/")
    )
      return new Response(null, { status: 204 });
    // The listing rows auth's lists read each agent's state from, as the home Tenant answers them: of
    // the ids asked, those a test stored (`listing`, by id), in the order asked; none stored, none.
    if (request.method === "GET" && url.pathname === "/agents/listing/rows") {
      const stored =
        (await this.ctx.storage.get<Record<string, unknown>>("listing")) ?? {};
      const ids = (url.searchParams.get("ids") ?? "").split(",");
      return Response.json({
        agents: ids.flatMap((id) => (id in stored ? [stored[id]] : [])),
      });
    }
    // whichMembers, as the Tenant answers it: of the ids asked, its members and its owners. An
    // organization's are its first owner and those a test adds (`owners`, `members`).
    if (request.method === "POST" && url.pathname === "/reach/members/which") {
      const ids: unknown =
        typeof sent.body === "object" && sent.body !== null
          ? Reflect.get(sent.body, "ids")
          : [];
      const asked = Array.isArray(ids) ? ids : [];
      const owners = (await this.ctx.storage.get<number[]>("owners")) ?? [];
      const members = [
        ...owners,
        ...((await this.ctx.storage.get<number[]>("members")) ?? []),
      ];
      return Response.json({
        members: asked.filter((id) => members.includes(Number(id))),
        owners: asked.filter((id) => owners.includes(Number(id))),
        // auth asks as a service: no caller of its own.
        caller: null,
      });
    }
    // Where an agent was given a saved key, as its home answers it, from what a test stored (`keyed`: the
    // agents given one, and those above them), or down (`down`), once.
    if (
      request.method === "GET" &&
      url.pathname.startsWith("/reach/agent-keys/")
    ) {
      if ((await this.ctx.storage.get<boolean>("down")) === true) {
        await this.ctx.storage.delete("down");
        return Response.json(
          { type: "unavailable", message: "The Tenant is down" },
          { status: 503 },
        );
      }
      const keyed = await this.ctx.storage.get<{
        given: number[];
        above: number[];
      }>("keyed");
      const id = Number(url.pathname.split("/").at(-1));
      return Response.json({
        repoIds: keyed?.given.includes(id) === true ? [1] : [],
        accountIds: [],
        more: false,
        below: keyed?.above.includes(id) === true,
      });
    }
    // teamsWhich, as the Tenant answers it: of the slugs asked, the teams a test stored (`teams`).
    if (request.method === "POST" && url.pathname === "/reach/teams/which") {
      const slugs: unknown =
        typeof sent.body === "object" && sent.body !== null
          ? Reflect.get(sent.body, "slugs")
          : [];
      const teams = (await this.ctx.storage.get<string[]>("teams")) ?? [];
      return Response.json({
        teams: (Array.isArray(slugs) ? slugs : [])
          .map((s: unknown) => String(s))
          .filter((slug) => teams.includes(slug))
          .map((slug, i) => ({ slug, teamId: i + 1 })),
      });
    }
    // The Tenant's repository listing, from what a test stored (`repos`: {repoId, ownerId}),
    // filtered by ?ownerId= and paged by ?limit=, the cursor an index.
    if (request.method === "GET" && url.pathname === "/directory/repos") {
      const all =
        (await this.ctx.storage.get<{ repoId: number; ownerId: number }[]>(
          "repos",
        )) ?? [];
      const owner = url.searchParams.get("ownerId");
      const mine = all.filter(
        (r) => owner === null || r.ownerId === Number(owner),
      );
      const from = Number(url.searchParams.get("cursor") ?? "0");
      const limit = Number(url.searchParams.get("limit") ?? "100");
      const page = mine.slice(from, from + limit);
      const next = from + limit < mine.length ? String(from + limit) : null;
      return Response.json({ repos: page, next });
    }
    // How an agent stands here: at the version a test stored (`version`), or unknown.
    if (
      request.method === "GET" &&
      url.pathname.startsWith("/reach/standings/")
    ) {
      const version = await this.ctx.storage.get<number>("version");
      return version === undefined
        ? Response.json(
            { type: "not-found", message: "No agent" },
            { status: 404 },
          )
        : Response.json({
            accountId: Number(url.pathname.split("/").at(-1)),
            version,
            ended: false,
            stopped: null,
            stoppedBy: null,
            resumedAt: null,
            retiredAt: null,
          });
    }
    // Whether an agent holds nothing past a token: it does, for those a test stored (`beyond`).
    if (request.method === "POST" && url.pathname.endsWith("/within")) {
      const beyond = (await this.ctx.storage.get<number[]>("beyond")) ?? [];
      return Response.json({
        within: !beyond.includes(Number(url.pathname.split("/").at(-2))),
      });
    }
    // The payer's usage, as the Tenant answers it: the limits it was last delivered, and the
    // counters a test stored (`usage`), else none used.
    if (request.method === "GET" && url.pathname === "/usage") {
      const usage = (await this.ctx.storage.get<object>("usage")) ?? {
        storageBytes: 0,
        reservedBytes: 0,
        repoCount: 0,
        ciSeconds: 0,
        period: new Date().toISOString().slice(0, 7),
        engineSeconds: 0,
      };
      return Response.json({
        limits: { unlimited: true, plan: "none" },
        usage,
        warnings: [],
      });
    }
    // An org's members, owners only with ?role=owner, by account id after ?after=, as the Tenant
    // pages them: its first owner and those a test adds (`owners`).
    if (request.method === "GET" && url.pathname === "/reach/members") {
      const owners = (await this.ctx.storage.get<number[]>("owners")) ?? [];
      const after = Number(url.searchParams.get("after") ?? "0");
      const limit = Number(url.searchParams.get("limit") ?? "30");
      const rest = [...owners].sort((a, b) => a - b).filter((id) => id > after);
      const page = rest.slice(0, limit);
      return Response.json({
        members: page.map((accountId) => ({
          accountId,
          role: "owner",
          state: "active",
        })),
        next: rest.length > limit ? (page.at(-1) ?? null) : null,
        cursor: null,
        total: owners.length,
      });
    }
    // How a repository keeps its sessions' transcripts: the days a test stored (`transcriptDays`), why its
    // config didn't parse (`configError`),
    // or down (`down`), once. The agent asked for can read it unless a test says not (`closed`).
    if (request.method === "GET" && url.pathname === "/starts/transcripts") {
      if ((await this.ctx.storage.get<boolean>("down")) === true) {
        await this.ctx.storage.delete("down");
        return Response.json(
          { type: "unavailable", message: "The repository is down" },
          { status: 503 },
        );
      }
      return Response.json({
        opens: (await this.ctx.storage.get<boolean>("closed")) !== true,
        days: (await this.ctx.storage.get<number>("transcriptDays")) ?? null,
        error: (await this.ctx.storage.get<string>("configError")) ?? null,
      });
    }
    // A role's guide, as the program has it: the roles a test stored (`roles`, name to text); 422
    // without one, 404 to anyone it hides from (`hidden`), or down (`down`), once; its kit (`kit`). `askedOn` keeps
    // the acting claims it was asked with.
    // Whether a start may read a role's guide, without reading it: 404 to anyone it hides from
    // (`hidden`).
    if (request.method === "GET" && url.pathname === "/starts/guide/check") {
      if ((await this.ctx.storage.get<boolean>("hidden")) === true)
        return Response.json(
          { type: "not-found", message: "Not found" },
          { status: 404 },
        );
      return new Response(null, { status: 204 });
    }
    // What of a repository's own runs unasked, as a start reads it: the devcontainer.json's part and whose files they
    // are, as a test stored them (`devcontainer`, `stranger`), else none. `devcontainerFor` keeps whom it was read for.
    if (request.method === "GET" && url.pathname === "/starts/unasked") {
      await this.ctx.storage.put("devcontainerFor", {
        owner: url.searchParams.get("owner"),
        chain: url.searchParams.get("chain"),
        ...(url.searchParams.has("codespace") ? { codespace: true } : {}),
      });
      if ((await this.ctx.storage.get<boolean>("hidden")) === true)
        return Response.json(
          { type: "not-found", message: "No" },
          { status: 404 },
        );
      const devcontainer =
        (await this.ctx.storage.get<unknown>("devcontainer")) ?? null;
      return Response.json({
        devcontainer,
        stranger: (await this.ctx.storage.get<unknown>("stranger")) ?? null,
      });
    }
    // A wiki, as a start hears of it: what a test stored (`wiki`), 404 to an agent it hides from (`hidden`), down for
    // good (`wikiDown`), or never answering (`wikiSilent`). `wikiFor` keeps whom it was read for.
    if (request.method === "GET" && url.pathname === "/starts/wiki") {
      await this.ctx.storage.put("wikiFor", {
        owner: url.searchParams.get("owner"),
        chain: url.searchParams.get("chain"),
      });
      if ((await this.ctx.storage.get<boolean>("wikiSilent")) === true)
        await new Promise((done) => setTimeout(done, 20_000));
      const down = (await this.ctx.storage.get<boolean>("wikiDown")) === true;
      if (down || (await this.ctx.storage.get<boolean>("hidden")) === true)
        return Response.json(
          { type: down ? "unavailable" : "not-found", message: "No" },
          { status: down ? 503 : 404 },
        );
      return Response.json(
        (await this.ctx.storage.get<unknown>("wiki")) ?? null,
      );
    }
    // A codespace's setup at a commit: what a test stored (`setup`), which `setupAsked` says was asked for.
    if (request.method === "GET" && url.pathname === "/starts/setup") {
      await this.ctx.storage.put("setupAsked", url.search);
      return Response.json(
        (await this.ctx.storage.get<unknown>("setup")) ?? null,
      );
    }
    if (request.method === "GET" && url.pathname === "/starts/guide") {
      if ((await this.ctx.storage.get<boolean>("down")) === true) {
        await this.ctx.storage.delete("down");
        return Response.json(
          { type: "unavailable", message: "The repository is down" },
          { status: 503 },
        );
      }
      if ((await this.ctx.storage.get<boolean>("hidden")) === true)
        return Response.json(
          { type: "not-found", message: "Not found" },
          { status: 404 },
        );
      // Who it was read for, from auth's queue: the starter's owner.
      await this.ctx.storage.put("guideFor", {
        owner: url.searchParams.get("owner"),
      });
      const role = url.searchParams.get("role") ?? "";
      const roles =
        (await this.ctx.storage.get<Record<string, string>>("roles")) ?? {};
      const text = roles[role];
      if (text === undefined)
        return Response.json(
          { type: "no-role", message: `there's no roles/${role}.md on main` },
          { status: 422 },
        );
      return Response.json({
        role,
        commit: "c".repeat(40),
        files: [`roles/${role}.md`],
        cut: false,
        text,
        kit: (await this.ctx.storage.get<unknown>("kit")) ?? null,
        runsOn: (await this.ctx.storage.get<unknown>("runsOn")) ?? {
          model: null,
          effort: null,
        },
      });
    }
    // An Inbox's open work, from what a test stored (`openWork`: {repoId, key}), paged by ?limit=,
    // the cursor an index.
    if (request.method === "GET" && url.pathname === "/open-work") {
      const all =
        (await this.ctx.storage.get<{ repoId: number; key: string }[]>(
          "openWork",
        )) ?? [];
      const from = Number(url.searchParams.get("cursor") ?? "0");
      const limit = Number(url.searchParams.get("limit") ?? "100");
      const page = all.slice(from, from + limit);
      return Response.json({
        items: page.map((i) => ({
          ...i,
          kind: "issue",
          title: "Item " + i.key,
          authorId: null,
          updatedAt: 1,
        })),
        next: from + limit < all.length ? String(from + limit) : null,
      });
    }
    // A retired agent's work handed back here: one item each visit, more while a test's count
    // (`work`) lasts.
    if (request.method === "POST" && url.pathname === "/hand-back") {
      // A hand-back that fails every time (`failing`), as one item's refused write made it live.
      if ((await this.ctx.storage.get<boolean>("failing")) === true)
        return Response.json(
          { type: "internal", message: "the hand-back failed" },
          { status: 500 },
        );
      const left = (await this.ctx.storage.get<number>("work")) ?? 1;
      await this.ctx.storage.put("work", Math.max(left - 1, 0));
      return Response.json({
        handed: left > 0 ? 1 : 0,
        // What its creator may not have there, when a test says so (`unreached`).
        unreached:
          left > 0 &&
          (await this.ctx.storage.get<boolean>("unreached")) === true
            ? 1
            : 0,
        // What the person above its creator took instead, when a test says so (`above`).
        above:
          left > 0 && (await this.ctx.storage.get<boolean>("above")) === true
            ? 1
            : 0,
        more: left > 1,
      });
    }
    // An agent's spend on an issue there (POST /spend/goal): kept, unless a test set `refuseSpend`.
    if (request.method === "POST" && url.pathname === "/spend/goal")
      return Response.json({
        accepted: (await this.ctx.storage.get<boolean>("refuseSpend")) !== true,
      });
    // Which issue there is an agent's goal (POST /goals): kept, unless a test set `refuseGoals`.
    if (request.method === "POST" && url.pathname === "/goals")
      return Response.json({
        accepted: (await this.ctx.storage.get<boolean>("refuseGoals")) !== true,
      });
    // An agent's spend in a rule's sessions there (POST /spend/rule): kept.
    if (request.method === "POST" && url.pathname === "/spend/rule")
      return new Response(null, { status: 204 });
    // A repository's transfer: the row, as Repo answers it (the fake keeps no row).
    if (request.method === "POST" && url.pathname === "/transfer")
      return Response.json(sent.body);
    // RunnerQueue's revoke: 204, or 503 once when a test set `revokeDown`.
    if (request.method === "POST" && url.pathname === "/revoke") {
      if ((await this.ctx.storage.get<boolean>("revokeDown")) === true) {
        await this.ctx.storage.delete("revokeDown");
        return Response.json(
          { type: "unavailable", message: "The queue is down" },
          { status: 503 },
        );
      }
      return new Response(null, { status: 204 });
    }
    // RunnerQueue's enqueue: a job id, or the refusal a test set (`refuse`, a refusal's type; or
    // `status`, any status), once.
    if (request.method === "POST" && url.pathname === "/jobs") {
      if ((await this.ctx.storage.get<boolean>("down")) === true) {
        await this.ctx.storage.delete("down");
        return Response.json(
          { type: "unavailable", message: "The queue is down" },
          { status: 503 },
        );
      }
      const status = await this.ctx.storage.get<number>("status");
      if (status !== undefined) {
        await this.ctx.storage.delete("status");
        return Response.json(
          {
            type: "status-" + String(status),
            message: "Answered " + String(status),
          },
          { status },
        );
      }
      const refusal = await this.ctx.storage.get<string>("refuse");
      if (refusal !== undefined) {
        await this.ctx.storage.delete("refuse");
        return Response.json(
          { type: refusal, message: "Refused: " + refusal },
          { status: 409 },
        );
      }
      return Response.json(
        { jobId: "j" + String(before.length) },
        {
          status: 201,
        },
      );
    }
    // A repository, as its own object answers whoever asks: one a test set (`repoView`), or not found.
    // `repoDown`: it can't be reached.
    if (request.method === "GET" && url.pathname === "/") {
      if ((await this.ctx.storage.get<boolean>("repoDown")) === true)
        return Response.json(
          { type: "unavailable", message: "The repository is down" },
          { status: 503 },
        );
      const view = await this.ctx.storage.get<object>("repoView");
      return view === undefined
        ? Response.json(
            { type: "not-found", message: "Not Found" },
            { status: 404 },
          )
        : // With no branch rules, which a real one always says.
          Response.json({ protects: [], ...view });
    }
    // Whether somebody may use codespaces on a repository, as its owner's Tenant says it (`mayUse`; yes, and `yours`), or
    // that it can't be reached (`useDown`).
    if (request.method === "GET" && url.pathname === "/codespaces/use")
      return (await this.ctx.storage.get<boolean>("useDown")) === true
        ? Response.json(
            { type: "unavailable", message: "The Tenant is down" },
            { status: 503 },
          )
        : Response.json(
            (await this.ctx.storage.get<boolean>("mayUse")) === false
              ? { may: false, why: "off", by: 7, owner: false }
              : {
                  may: true,
                  yours: (await this.ctx.storage.get<boolean>("yours")) ?? true,
                },
          );
    // Whether a computer can take a start now, as a test set (`placement`; connected, with room).
    if (request.method === "GET" && url.pathname === "/placement")
      return Response.json(
        (await this.ctx.storage.get("placement")) ?? {
          online: true,
          room: 4,
          cannotStart: null,
          gone: null,
        },
      );
    // A codespace's stop, as a container's queue answers it: asked down, so it's going, or the answer a
    // test set (`stopping`), or no such queue (`noQueue`).
    if (request.method === "POST" && url.pathname === "/machine/down")
      return (await this.ctx.storage.get<boolean>("noQueue")) === true
        ? Response.json(
            { type: "not-found", message: "Not Found" },
            { status: 404 },
          )
        : Response.json({
            stopping: (await this.ctx.storage.get<boolean>("stopping")) ?? true,
          });
    // A person's codespace put on its queue: its choice as that queue counts it, unless a test has it down
    // (`queueDown`), its codespace deleted (`revoked`) or its month's limit reached (`overLimit`).
    if (request.method === "PUT" && url.pathname === "/codespace") {
      const down = await this.ctx.storage.get<number>("queueDown");
      if (down !== undefined && down > 0) {
        await this.ctx.storage.put("queueDown", down - 1);
        return Response.json(
          { type: "unavailable", message: "The queue is down" },
          { status: 503 },
        );
      }
      if ((await this.ctx.storage.get<boolean>("revoked")) === true)
        return Response.json(
          { type: "revoked", message: "This codespace was deleted" },
          { status: 409 },
        );
      const { press, start, standing } = sent.body as {
        readonly press?: boolean;
        readonly start: boolean;
        readonly standing: { readonly on: boolean; readonly choice: number };
      };
      let now = (await this.ctx.storage.get<typeof standing>("stands")) ?? {
        ...standing,
      };
      if (press !== undefined) now = { on: press, choice: now.choice + 1 };
      await this.ctx.storage.put("stands", now);
      return start && (await this.ctx.storage.get("overLimit")) === true
        ? Response.json(
            { type: "over-limit", message: "The month's limit is reached" },
            { status: 403 },
          )
        : Response.json(now);
    }
    // One branch: its commit, as a test set the repository's (`branches`); 404 for any other.
    if (request.method === "GET" && url.pathname === "/refs/branches") {
      const name = url.searchParams.get("name") ?? "";
      const oid = (
        await this.ctx.storage.get<Readonly<Record<string, string>>>("branches")
      )?.[name];
      return oid === undefined
        ? Response.json(
            { type: "not-found", message: "Branch not found" },
            { status: 404 },
          )
        : Response.json({ name, oid, protected: false });
    }
    // What an agent used besides model calls, as a test set it (`time`); 503 for "away". `timeAsked`: the query it came with.
    if (
      request.method === "GET" &&
      /^\/usage\/agents\/\d+\/time$/.test(url.pathname)
    ) {
      const time = await this.ctx.storage.get<object | "away">("time");
      await this.ctx.storage.put("timeAsked", url.search);
      return time === "away"
        ? Response.json({ type: "away", message: "Away" }, { status: 503 })
        : Response.json({
            machineMs: 0,
            ciSeconds: 0,
            own: { machineMs: 0, ciSeconds: 0 },
            countedSince: null,
            ...time,
          });
    }
    // Whether a limit for the month refuses the payer a start, as a test set it (`refused`).
    if (request.method === "GET" && url.pathname === "/usage/machines")
      return Response.json({
        refused: (await this.ctx.storage.get("refused")) ?? null,
      });
    // The refusal a test set (`portsRefuse`, any status, or as the engine says nothing runs there), for what listens in its machine and for its tunnel.
    if (
      request.method === "GET" &&
      (url.pathname === "/machine/ports" || url.pathname === "/machine/tunnel")
    ) {
      const status = await this.ctx.storage.get<
        number | keyof typeof NOTHING_THERE
      >("portsRefuse");
      if (typeof status === "string")
        return Response.json(
          { type: status, message: "Nothing runs there" },
          { status: NOTHING_THERE[status] },
        );
      if (status !== undefined)
        return Response.json(
          {
            type: "status-" + String(status),
            message: "Answered " + String(status),
          },
          { status },
        );
    }
    // A way into its machine, asked for as a WebSocket: one whose other end this keeps, saying each thing back.
    if (
      request.method === "GET" &&
      url.pathname.startsWith("/machine/") &&
      request.headers.get("upgrade") === "websocket"
    ) {
      const { 0: client, 1: server } = new WebSocketPair();
      server.accept();
      server.addEventListener("message", (e) => {
        server.send(e.data as string | ArrayBuffer);
      });
      server.addEventListener("close", (e) => {
        void this.ctx.storage.put("closed", [e.code, e.reason]);
      });
      return new Response(null, { status: 101, webSocket: client });
    }
    // What listens in its machine, as the door says it.
    if (request.method === "GET" && url.pathname === "/machine/ports")
      return Response.json({
        ports: [
          { port: 5173, program: "node", since: 1_700_000_000_000 },
          { port: 5432, program: null, since: null },
          { port: 0, program: "nonsense" },
        ],
      });
    return new Response(null, { status: 204 });
  }
}

/**
 * An owner's Tenant: which of the repositories a new agent's grant names it can't be given, as a test set
 * (`refusedNamed`; none), or once the agent is there (`refusedLater`), or `namedDown` then; and which of them
 * are public (`openNamed`; none).
 */
class FakeTenantDomain extends FakeRepoDomainBase {
  override async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/views/writes") {
      await super.fetch(request);
      return Response.json({
        among: [],
        first: [],
        several: false,
        only: null,
        ...(await this.ctx.storage.get<object>("writes")),
      });
    }
    // What the agent acting last said it was on.
    if (pathname === "/statuses/since") {
      await super.fetch(request);
      const refuses = await this.ctx.storage.get<number>("saidRefused");
      if (refuses !== undefined)
        return Response.json(
          { type: "refused", message: "Not for you" },
          { status: refuses },
        );
      return Response.json({
        own: (await this.ctx.storage.get<object>("said")) ?? null,
        acted: [],
        more: false,
      });
    }
    if (pathname !== "/reach/named") return super.fetch(request);
    const body: unknown = await request.clone().json();
    // Kept as sent, like every call.
    await super.fetch(request);
    const giving =
      typeof body === "object" &&
      body !== null &&
      Reflect.get(body, "agentId") !== null;
    if (giving && (await this.ctx.storage.get<boolean>("namedDown")) === true)
      return Response.json(
        { type: "unavailable", message: "The Tenant is down" },
        { status: 503 },
      );
    return Response.json({
      refused:
        (await this.ctx.storage.get(
          giving ? "refusedLater" : "refusedNamed",
        )) ?? [],
    });
  }
}
/** An Inbox: it answers after `slowMs`, where a test set it, having kept what it was sent at once. */
class FakeInboxDomain extends FakeRepoDomainBase {
  override async fetch(request: Request): Promise<Response> {
    const answer = await super.fetch(request);
    const slow = await this.ctx.storage.get<number>("slowMs");
    if (slow !== undefined)
      await new Promise((resolve) => setTimeout(resolve, slow));
    return answer;
  }
}
class FakeRepoDomain extends FakeRepoDomainBase {}
class FakeProjectDomain extends FakeRepoDomainBase {}
/** How the engine says nothing answers in a machine, by its type. */
const NOTHING_THERE = {
  "not-running": 409,
  "service-refused": 403,
  "door-unanswered": 503,
} as const;
/** A runner's queue: a retired agent's downloads (GET and DELETE /left…) too, or 503 while a test set `leftDown`. */
class FakeRunnerQueueDomain extends FakeRepoDomainBase {
  override async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (!/^\/left(\/|$)/.test(pathname)) return super.fetch(request);
    // Kept as sent, like every call.
    await super.fetch(request.clone());
    if ((await this.ctx.storage.get<boolean>("leftDown")) === true)
      return Response.json(
        { type: "unavailable", message: "The engine is down" },
        { status: 503 },
      );
    return request.method === "GET"
      ? new Response("zip of " + pathname)
      : new Response(null, { status: pathname === "/left" ? 202 : 204 });
  }
}

/**
 * An account's keys object: whether it keeps a model credential, as a test set (`kept`; none), or `down`, or one for a single repository (`keptIn`); and
 * an agent given secrets as it's made, or refused them where a test set `refuseSecrets`.
 */
class FakeKeysDomain extends FakeRepoDomainBase {
  override async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/codespaces/claude/login/holder")
      return Response.json(
        (await this.ctx.storage.get("login")) ?? { kept: false, holder: null },
      );
    if (
      pathname.endsWith("/select") &&
      (await this.ctx.storage.get<boolean>("refuseSecrets")) === true
    )
      return Response.json(
        { type: "secret-not-yours", message: "You don't use that secret" },
        { status: 403 },
      );
    if (pathname !== "/codespaces/claude/kept") return super.fetch(request);
    if ((await this.ctx.storage.get<boolean>("down")) === true)
      return Response.json(
        { type: "unavailable", message: "The keys object is down" },
        { status: 503 },
      );
    const ask: unknown = await request.json();
    const at: unknown = Reflect.get(Object(ask), "at");
    // An organization's for some repositories: `keptIn`, asked where the agent works.
    const inRepo = await this.ctx.storage.get<number>("keptIn");
    if (inRepo !== undefined) {
      const repo: unknown = Reflect.get(Object(at), "repo");
      const name = "ANTHROPIC_API_KEY";
      return Response.json(
        at === "unsaid"
          ? { kept: false, byRepo: name }
          : Reflect.get(Object(repo), "id") === inRepo
            ? { kept: true, name }
            : { kept: false, notHere: name },
      );
    }
    return Response.json(
      (await this.ctx.storage.get("kept")) ?? { kept: false },
    );
  }
}

/** RepoService, kept by the fake RepoDomain named "service". */
class FakeRepoService extends WorkerEntrypoint<Env> {
  override async fetch(request: Request): Promise<Response> {
    return await this.env.RepoDomain.getByName("service").fetch(request);
  }
}

/** `Fake`, behind the guard of repo's object that it stands in for. */
function guarded(
  Fake: new (ctx: DurableObjectState, env: Env) => FakeRepoDomainBase,
  domain: string,
): new (ctx: DurableObjectState, env: Env) => FakeRepoDomainBase {
  const own = OBJECT_ROUTES[domain];
  if (own === undefined) throw new Error("repo has no routes for " + domain);
  return class extends Fake {
    override async fetch(request: Request): Promise<Response> {
      // RepoService's calls are kept by the RepoDomain named "service".
      const [to, routes]: [string, readonly Route[]] =
        this.ctx.id.name === "service"
          ? ["service", SERVICE_ROUTES]
          : [domain, own];
      return (
        (await refusalOf(request, to, routes, this.env)) ??
        (await super.fetch(request))
      );
    }
  };
}

const GuardedInbox = guarded(FakeInboxDomain, "InboxDomain");
const GuardedKeys = guarded(FakeKeysDomain, "KeysDomain");
const GuardedProject = guarded(FakeProjectDomain, "ProjectDomain");
const GuardedRepo = guarded(FakeRepoDomain, "RepoDomain");
const GuardedRunnerQueue = guarded(FakeRunnerQueueDomain, "RunnerQueueDomain");
const GuardedTenant = guarded(FakeTenantDomain, "TenantDomain");

export type { Answer, Sent };
export {
  FakeRepoService,
  GuardedInbox as FakeInboxDomain,
  GuardedKeys as FakeKeysDomain,
  GuardedProject as FakeProjectDomain,
  GuardedRepo as FakeRepoDomain,
  GuardedRunnerQueue as FakeRunnerQueueDomain,
  GuardedTenant as FakeTenantDomain,
};
