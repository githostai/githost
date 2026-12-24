// What the backup's seed leaves out and a migration may rewrite, made through the older version's own API
// (run.ts): a Project with a chart and a changed workflow, a key given to two agents, a watch on paths and
// one that answers once, and a session in each state, one with a transcript. `facts` reads them all back,
// on either version, by routes the older one has.
import type { Client } from "./client.ts";
import type * as Project from "./project.ts";
import type { Manifest } from "./seed.ts";
import type * as Join from "../runner/join.ts";
import { stated } from "../runner/stated.ts";

const PROJECT_OWNER = "uporg";
const UPA = "/api/v3/repos/acceptance/upa";
const KEY = "/api/repos/acceptance/upa/keys/BACKUP_DRILL_KEY";
const STATES = [
  "running",
  "asleep",
  "ended",
  // Last: a job of each stays on the computer's list, ahead of any made after it.
  "stopping",
  "starting",
] as const;
type State = (typeof STATES)[number];

/** A repository whose mod keeps `kept/` as it is. */
export const MODDED = "uporg/modded";
/** Where a mod is before githost#573, and still runs from until it's moved; and where a new one goes since. */
const OLDER_MOD = ".githost/register.ts";
const NEWER_MOD = ".githost/mods/register.ts";
const MOD = `export function register(on) {
  on("pre-receive", { paths: ["kept/**"] }, function keep() {
    return { refuse: "kept/ stays as it is" };
  });
}
`;

const field = (o: unknown, ...keys: readonly string[]): unknown =>
  keys.reduce<unknown>((v, k) => Reflect.get(Object(v), k), o);

/** A transcript's lines, as Claude Code writes them. */
const said = (words: string): Uint8Array<ArrayBuffer> =>
  new TextEncoder().encode(
    JSON.stringify({
      type: "user",
      timestamp: "2026-01-01T12:00:00.000Z",
      message: { role: "user", content: words },
    }) + "\n",
  );

/** Every part it makes, as `facts` names each. */
const PARTS: readonly string[] = [
  "project",
  "chart",
  "workflows",
  "key",
  "hook",
  "deliveries",
  "pull request",
  "fork",
  "mod",
  "rule",
  "watches",
  "granted",
  "granted-all",
  ...STATES.map((s) => `session ${s}`),
  "transcript",
];

/** The key of a part that couldn't be read, with why. */
const UNREAD = "couldn't be read";

/** The parts `facts` has nothing for: nothing was compared of these, whatever else came back the same. */
export function notRead(facts: Record<string, unknown>): string[] {
  return PARTS.filter((p) => {
    const v = facts[p];
    return (
      field(v, UNREAD) !== undefined ||
      v === undefined ||
      v === null ||
      v === false ||
      v === "" ||
      (typeof v === "object" && Object.keys(v).length === 0)
    );
  }).map(
    (p) =>
      `${p}: the older version had nothing to compare ${JSON.stringify(facts[p])}`,
  );
}

export interface More {
  /** What stopped it partway, if anything: `facts` then reads what it had made. */
  readonly stopped: readonly string[];
  /** Everything it made, as the instance answers it now. */
  readonly facts: () => Promise<Record<string, unknown>>;
  /** The open pull request is pushed to and merged, and the transcript goes on: what's wrong, if anything. */
  readonly goOn: () => Promise<string[]>;
}

export async function seedMore({
  base,
  admin,
  adminSession,
  manifest,
  client,
  project: { makeProject, projectFacts },
  join: { joinComputer },
  grants,
}: {
  readonly base: string;
  readonly admin: string;
  readonly adminSession: string;
  readonly manifest: Manifest;
  readonly client: (base: string, token: string) => Client;
  /** The older version's tests/upgrade/project.ts and tests/runner/join.ts. */
  readonly project: Pick<typeof Project, "makeProject" | "projectFacts">;
  readonly join: Pick<typeof Join, "joinComputer">;
  /**
   * From a version that gave an agent a grant (before githost#734), every permission it lets one name, so a stored
   * grant holds each one that version could store. Null: an agent is made with a role on its repositories.
   */
  readonly grants: readonly string[] | null;
}): Promise<More> {
  const hal = manifest.principals["hal"]?.token ?? "";
  const ada = manifest.principals["ada"]?.token ?? "";
  const [asHal, asAda, asRoot] = [hal, ada, admin].map((t) =>
    client(base, t),
  ) as [Client, Client, Client];
  const { crash, docs } = manifest.issues?.["upa"] ?? {};
  const { port } = manifest.issues?.["svc"] ?? {};
  if (crash === undefined || docs === undefined || port === undefined)
    throw new Error("seed-more: the seed's issues aren't in its manifest");

  // Each part's read, added once the part is made.
  const reads = new Map<string, () => Promise<unknown>>();
  const next: (() => Promise<string[]>)[] = [];
  const make = async (): Promise<void> => {
    // ---- A Project: its fields, views and values, a chart, and a workflow turned off ----
    // Its issue is svc's: a restore leaves the acceptance interface's repositories out, and an item of theirs
    // would come back without its repository.
    const project = await makeProject(asHal, [
      { owner: "uporg", repo: "svc", number: port },
    ]);
    reads.set("project", async () => await projectFacts(asHal, project));
    const pages = `/orgs/${PROJECT_OWNER}/projects/${project.split("/")[1] ?? ""}`;
    // A page's form takes a signed-in session, and the seed keeps only root's: so root, a site administrator,
    // adds itself as an owner here.
    await asRoot.json("PUT", `/api/admin/orgs/${PROJECT_OWNER}/members/root`, {
      body: { role: "owner" },
    });
    const page = async (
      path: string,
      form?: Record<string, string>,
    ): Promise<string> => {
      const r = await fetch(base + path, {
        method: form === undefined ? "GET" : "POST",
        redirect: "manual",
        headers: {
          cookie: `githost_session=${adminSession}`,
          origin: base,
          ...(form === undefined
            ? {}
            : { "content-type": "application/x-www-form-urlencoded" }),
        },
        ...(form === undefined ? {} : { body: new URLSearchParams(form) }),
      });
      const to = r.headers.get("location");
      if (form !== undefined && r.status === 303 && to !== null) {
        if (to.includes("failed="))
          throw new Error(`seed-more: ${path} went to ${to}`);
        return to;
      }
      const text = await r.text();
      if (form !== undefined || r.status !== 200)
        throw new Error(`seed-more: ${path} -> ${String(r.status)}`);
      return text;
    };
    const insights = await page(`${pages}/insights?chart=status`);
    const repository = /<option value="(\d+)"[^>]*>Repository</.exec(
      insights,
    )?.[1];
    if (repository === undefined)
      throw new Error("seed-more: no Repository field on the chart's page");
    const chart = new URL(
      await page(`${pages}/insights`, {
        action: "new",
        name: "By repository",
        layout: "bar",
        xField: repository,
      }),
      base,
    );
    // What the page says once, of having saved it, isn't the chart's address.
    chart.searchParams.delete("done");
    reads.set("chart", async () =>
      (await page(chart.pathname + chart.search)).includes("By repository"),
    );
    const WORKFLOWS =
      "query($o: String!, $n: Int!) { organization(login: $o) { projectV2(number: $n) { workflows(first: 50) { nodes { number name enabled } } } } }";
    const workflows = async (): Promise<unknown> =>
      field(
        await asHal.json("POST", "/api/graphql", {
          body: {
            query: WORKFLOWS,
            variables: {
              o: PROJECT_OWNER,
              n: Number(project.split("/")[1]),
            },
          },
        }),
        ...["data", "organization", "projectV2", "workflows", "nodes"],
      );
    const closed = (
      (await workflows()) as { number: number; name: string }[]
    ).find((w) => w.name === "Item closed");
    if (closed === undefined) throw new Error("seed-more: no Item closed");
    await page(`${pages}/workflows`, { workflow: String(closed.number) });
    reads.set("workflows", workflows);

    // ---- The seed's key, given to a second agent ----
    await asAda.json(
      "PUT",
      `${KEY}/agents/${encodeURIComponent("hal/bot-b")}`,
      {
        body: {},
      },
    );
    reads.set("key", async () => await asAda.json("GET", KEY));
    // ---- Agents that write, uporg's own: one in a repository and one in all of them. Made by a version that
    // granted permissions, with every one it could: what the next version makes of the grant must leave each working.
    const writers: Record<string, Client> = {};
    const portPath = `/api/v3/repos/uporg/svc/issues/${String(port)}`;
    for (const [name, repositories] of [
      ["granted", ["uporg/svc"]],
      ["granted-all", "all"],
    ] as const) {
      const made = await asHal.json<{ token: string }>(
        "POST",
        `/api/v3/orgs/${PROJECT_OWNER}/agents`,
        {
          body: {
            name,
            ...(grants === null
              ? { repositories, role: "write" }
              : {
                  grant: {
                    permissions: Object.fromEntries(
                      grants.map((p) => [
                        p,
                        p === "metadata" ? "read" : "write",
                      ]),
                    ),
                    repositories,
                  },
                }),
          },
          ok: [201],
        },
      );
      const as = client(base, made.token);
      writers[name] = as;
      // What it's given reaches the agent's home a moment after it's made: until then the agent may do nothing.
      for (let i = 0; ; i++) {
        try {
          await as.json("GET", portPath);
          break;
        } catch (e) {
          if (i === 60) throw e;
          await new Promise((r) => setTimeout(r, 1000));
        }
      }
      reads.set(name, async () => ({
        repo: field(
          await as.json("GET", "/api/v3/repos/uporg/svc"),
          "full_name",
        ),
        issue: field(await as.json("GET", portPath), "title"),
      }));
      next.push(async () => {
        try {
          const said = `Said by ${name}, which writes there, after the upgrade.`;
          await as.json("POST", `${portPath}/comments`, {
            body: { body: said },
            ok: [201],
          });
          const comments = await as.json<{ body: string }[]>(
            "GET",
            `${portPath}/comments?per_page=100`,
          );
          return comments.some((c) => c.body === said)
            ? []
            : [`${name}'s comment isn't there`];
        } catch (e) {
          return [
            `${name} can't comment: ${e instanceof Error ? e.message : String(e)}`,
          ];
        }
      });
    }

    // ---- A webhook, off so nothing is sent: the seed's own is to this machine, which githost refuses ----
    const hook = field(
      await asAda.json("POST", `${UPA}/hooks`, {
        body: {
          name: "web",
          events: ["push", "issues"],
          active: false,
          config: {
            url: "https://example.com/upgrade-hook",
            content_type: "json",
            secret: "upgrade-secret",
          },
        },
      }),
      "id",
    );
    reads.set(
      "hook",
      async () => await asAda.json("GET", `${UPA}/hooks/${String(hook)}`),
    );

    // ---- A webhook with a delivery: a ping to a name that never resolves, tried once and then put off ----
    const sent = field(
      await asAda.json("POST", `${UPA}/hooks`, {
        body: {
          name: "web",
          events: ["release"],
          active: true,
          config: { url: "https://upgrade.invalid/hook", content_type: "json" },
        },
      }),
      "id",
    );
    const deliveries = `${UPA}/hooks/${String(sent)}/deliveries`;
    await asAda.json("POST", `${UPA}/hooks/${String(sent)}/pings`, {
      ok: [204],
    });
    let logged: string[] = [];
    for (let i = 0; logged.length === 0; i++) {
      if (i === 60) throw new Error("seed-more: no delivery in a minute");
      await new Promise((r) => setTimeout(r, 1000));
      logged = (await asAda.json<{ id: number }[]>("GET", deliveries)).map(
        (d) => String(d.id),
      );
    }
    // Those it had: a retry since is another.
    reads.set(
      "deliveries",
      async () =>
        await Promise.all(
          logged.map(
            async (id) => await asAda.json("GET", `${deliveries}/${id}`),
          ),
        ),
    );

    // ---- A pull request left open ----
    const svc = "/api/v3/repos/uporg/svc";
    const write = async (name: string, content: string): Promise<void> => {
      await asHal.json("PUT", `${svc}/contents/${name}`, {
        body: {
          message: `Add ${name}`,
          content: Buffer.from(content).toString("base64"),
          branch: "left-open",
        },
        ok: [200, 201],
      });
    };
    await asHal.json("POST", `${svc}/git/refs`, {
      body: {
        ref: "refs/heads/left-open",
        sha: field(
          await asHal.json("GET", `${svc}/git/ref/heads/main`),
          ...["object", "sha"],
        ),
      },
    });
    await write("before.txt", "written before the upgrade\n");
    const pull = `${svc}/pulls/${String(
      field(
        await asHal.json("POST", `${svc}/pulls`, {
          body: {
            title: "Left open",
            head: "left-open",
            base: "main",
            body: "Open while githost is upgraded.",
          },
        }),
        "number",
      ),
    )}`;
    for (
      let i = 0;
      field(await asHal.json("GET", pull), "mergeable") !== true;
      i++
    ) {
      if (i === 60) throw new Error("seed-more: not mergeable in a minute");
      await new Promise((r) => setTimeout(r, 1000));
    }
    reads.set("pull request", async () => ({
      pull: await asHal.json("GET", pull),
      files: await asHal.json("GET", `${pull}/files`),
      commits: await asHal.json("GET", `${pull}/commits`),
    }));
    next.push(async () => {
      await write("after-too.txt", "written after the upgrade\n");
      const files = await asHal.json<{ filename: string }[]>(
        "GET",
        `${pull}/files`,
      );
      const names = files.map((f) => f.filename).sort();
      await asHal.json("PUT", `${pull}/merge`, {
        body: { merge_method: "merge" },
      });
      const merged = field(await asHal.json("GET", pull), "merged");
      return [
        ...(names.join() === "after-too.txt,before.txt"
          ? []
          : [`the open pull request changes ${names.join()}`]),
        ...(merged === true ? [] : ["the open pull request didn't merge"]),
      ];
    });

    // ---- A fork: it shares its parent's packs, and an object of its own keeps count of who does ----
    const made = await asHal.json("POST", `${svc}/forks`, {
      body: { name: "svc-fork" },
      ok: [202],
    });
    const fork = `/api/v3/repos/${String(field(made, "full_name"))}`;
    const forkTip = async (): Promise<unknown> =>
      field(
        await asHal.json("GET", `${fork}/git/ref/heads/main`),
        ...["object", "sha"],
      );
    for (let i = 0; ; i++) {
      try {
        await forkTip();
        break;
      } catch (e) {
        if (i === 60) throw e;
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
    reads.set("fork", async () => ({
      repo: await asHal.json("GET", fork),
      tip: await forkTip(),
      readme: await asHal.json("GET", `${fork}/contents/README.md`),
    }));
    // Its parent has moved since: the pull request above was merged. Taking that in shares more packs.
    next.push(async () => {
      await asHal.json("POST", `${fork}/merge-upstream`, {
        body: { branch: "main" },
      });
      const now = field(
        await asHal.json("GET", `${svc}/git/ref/heads/main`),
        ...["object", "sha"],
      );
      return (await forkTip()) === now
        ? []
        : ["the fork isn't at its parent's main after taking it in"];
    });

    // ---- A branch rule that names an agent and a team who may skip its approval, and what it does: each of them
    // pushes past it, and an agent it doesn't name is refused ----
    const RULED = "ruled";
    await asHal.json("POST", `${svc}/git/refs`, {
      body: {
        ref: `refs/heads/${RULED}`,
        sha: field(
          await asHal.json("GET", `${svc}/git/ref/heads/main`),
          ...["object", "sha"],
        ),
      },
    });
    const protection = `${svc}/branches/${RULED}/protection`;
    await asHal.json("PUT", protection, {
      body: {
        required_status_checks: null,
        enforce_admins: true,
        required_pull_request_reviews: {
          required_approving_review_count: 1,
          bypass_pull_request_allowances: {
            users: ["uporg/granted-all"],
            teams: ["core"],
          },
        },
        restrictions: null,
      },
    });
    const ruled = async (when: string): Promise<string[]> => {
      const problems: string[] = [];
      for (const [who, as, goesPast] of [
        ["granted-all, whom the rule names,", writers["granted-all"], true],
        ["ada, whose team the rule names,", asAda, true],
        ["granted, whom the rule doesn't name,", writers["granted"], false],
      ] as const) {
        if (as === undefined) throw new Error(`seed-more: no ${who}`);
        const file = `${who.split(",")[0] ?? ""}-${when}.txt`;
        const pushed = await as
          .json("PUT", `${svc}/contents/${file}`, {
            body: {
              message: "Past the rule, or not [skip ci]",
              branch: RULED,
              content: Buffer.from(`${when}\n`).toString("base64"),
            },
          })
          .then(
            () => "",
            (e: unknown) => (e instanceof Error ? e.message : String(e)),
          );
        const right = goesPast
          ? pushed === ""
          : pushed.includes("→ 403") && pushed.includes("protected");
        if (!right)
          problems.push(
            `${who} ${pushed === "" ? "pushed" : "was refused"} ${when}: ${pushed}`,
          );
      }
      return problems;
    };
    const wrong = await ruled("before");
    if (wrong.length > 0) throw new Error(`seed-more: ${wrong.join("; ")}`);
    reads.set("rule", async () => {
      const sets = await asHal.json<{ id: number; name: string }[]>(
        "GET",
        `${svc}/rulesets`,
      );
      const set = await asHal.json<{
        rules: { type: string; parameters?: Record<string, unknown> }[];
      }>(
        "GET",
        `${svc}/rulesets/${String(sets.find((r) => r.name === RULED)?.id)}`,
      );
      const asks = set.rules.find((r) => r.type === "pull_request")?.parameters;
      const named = field(
        await asHal.json("GET", protection),
        ...["required_pull_request_reviews", "bypass_pull_request_allowances"],
      );
      const [actors, teams] = [asks?.["bypass_actors"], asks?.["bypass_teams"]];
      // Nobody named, on both versions, would compare the same and show nothing.
      if (
        !JSON.stringify(named).includes("granted-all") ||
        !JSON.stringify(teams).includes("core") ||
        !Array.isArray(actors) ||
        actors.length !== 1
      )
        throw new Error(
          `the rule names ${JSON.stringify(named)}, and its ruleset ${JSON.stringify([actors, teams])}`,
        );
      return { named, actors, teams };
    });
    next.push(async () => await ruled("after"));

    // ---- A repository with a mod, which carry-on.ts pushes to ----
    const modded = `/api/v3/repos/${MODDED}`;
    await asHal.json("POST", "/api/v3/orgs/uporg/repos", {
      body: { name: "modded", auto_init: true },
      ok: [201],
    });
    const lists = await asHal.json("GET", `${modded}/push-hooks?per_page=1`);
    const file = field(lists, "mods") === undefined ? OLDER_MOD : NEWER_MOD;
    await asHal.json("PUT", `${modded}/contents/${file}`, {
      body: {
        message: "A mod",
        content: Buffer.from(MOD).toString("base64"),
        branch: "main",
      },
      ok: [200, 201],
    });
    // One file's hooks before githost#573, and every mod's since.
    reads.set("mod", async () => {
      const got = await asHal.json("GET", `${modded}/push-hooks?per_page=1`);
      const mods = field(got, "mods") ?? [field(got, "registration")];
      return (Array.isArray(mods) ? mods : []).flatMap((m) => {
        const hooks = field(m, "hooks");
        return Array.isArray(hooks)
          ? hooks.map((h) => ({
              hook: String(field(h, "name")).split("/").at(-1),
              event: field(h, "event"),
            }))
          : [];
      });
    });

    // ---- Two watches: paths, and one that answers once ----
    const tool = async (name: string, args: unknown): Promise<unknown> => {
      const r = await asHal.json("POST", "/mcp", {
        body: {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        },
        headers: { accept: "application/json, text/event-stream" },
      });
      if (
        field(r, "error") !== undefined ||
        field(r, "result", "isError") === true
      )
        throw new Error(
          `seed-more: ${name}: ${JSON.stringify(r).slice(0, 300)}`,
        );
      return field(r, "result", "structuredContent");
    };
    const repo = "acceptance/upa";
    await tool("watch", { repo, id: "docs", paths: ["docs/**", "*.md"] });
    await tool("watch", { repo, id: "once", issue: docs, why: "To write it" });
    reads.set("watches", async () => await tool("watches", { repo }));

    // ---- A computer, and an agent with a session in each state ----
    const computer = await joinComputer(base, {
      session: adminSession,
      name: "upgrade box",
      capacity: 8,
    });
    const asComputer = client(base, computer.token);
    // The computer takes `session`'s next job and says how it went. A job reaches its list a moment after the
    // request that made it.
    const answer = async (session: string, body: object): Promise<void> => {
      const taken = await asComputer.json("POST", "/api/runner/jobs/take", {
        body: { wait: 20 },
      });
      const id = field(taken, "job", "id");
      if (field(taken, "job", "session") !== session)
        throw new Error(
          `seed-more: took ${JSON.stringify(taken).slice(0, 300)}, not a job of session ${session}`,
        );
      await asComputer.json("POST", `/api/runner/jobs/${String(id)}/ack`, {
        body: { ok: true, ...body },
      });
    };
    const sessions = new Map<State, { path: string; id: string }>();
    for (const [n, state] of STATES.entries()) {
      const name = `in-${state}`;
      await asRoot.json("POST", "/api/v3/user/agents", { body: { name } });
      const path = `/api/v3/users/${encodeURIComponent(`root/${name}`)}/sessions`;
      const id = String(
        field(
          await asRoot.json("POST", path, {
            body: { runner: computer.id, message: `Be ${state}.` },
            ok: [200, 202],
          }),
          "id",
        ),
      );
      sessions.set(state, { path, id });
      reads.set(
        `session ${state}`,
        async () => await asRoot.json("GET", `${path}/${id}`),
      );
      if (state === "starting") continue;
      await answer(id, {
        native_id: `00000000-0000-4000-8000-00000000000${String(n)}`,
        workdir: `/srv/githostd/agents/${name}`,
      });
      if (state === "asleep")
        await asComputer.json("POST", `/api/runner/sessions/${id}/state`, {
          body: { state },
        });
      if (state === "stopping" || state === "ended")
        await asRoot.json("POST", `${path}/${id}/cancel`, {
          body: {},
          ok: [200, 202],
        });
      if (state === "ended") await answer(id, { kept: [] });
    }
    const running = sessions.get("running");
    if (running === undefined) throw new Error("seed-more: no running session");
    const words: string[] = [];
    let offset = 0;
    const tell = async (text: string): Promise<void> => {
      const bytes = said(text);
      const r = await fetch(
        `${base}/api/runner/sessions/${running.id}/transcript?offset=${String(offset)}`,
        {
          method: "PUT",
          headers: {
            authorization: `Bearer ${computer.token}`,
            "content-type": "application/octet-stream",
            ...stated(bytes),
          },
          body: bytes,
        },
      );
      const now: unknown = r.ok ? await r.json() : await r.text();
      if (!r.ok)
        throw new Error(`transcript -> ${String(r.status)} ${String(now)}`);
      offset = Number(field(now, "bytes"));
      words.push(text);
    };
    await tell("The first thing said.");
    await tell("And the next.");
    // By offset, a page at a time to its end, as it stands: the download of all of it is put together in the
    // background, and a live session's is served for a few minutes after it has grown.
    const transcript = async (): Promise<string> => {
      let text = "";
      let next: string | undefined =
        `${base}${running.path}/${running.id}/transcript?offset=0`;
      for (let page = 0; next !== undefined; page++) {
        if (page === 20) throw new Error("transcript: more than 20 pages");
        const r: Response = await fetch(next, {
          headers: { authorization: `Bearer ${admin}` },
        });
        if (!r.ok) throw new Error(`transcript -> ${String(r.status)}`);
        text += await r.text();
        next = /<([^>]+)>; rel="next"/.exec(r.headers.get("link") ?? "")?.[1];
      }
      return text;
    };
    reads.set("transcript", transcript);
    next.push(async () => {
      try {
        await tell("Said after the upgrade.");
        const text = await transcript();
        return words
          .filter((w) => !text.includes(w))
          .map((w) => `the transcript lost: ${w}`);
      } catch (e) {
        return [
          `the transcript took no more: ${e instanceof Error ? e.message : String(e)}`,
        ];
      }
    });
  };

  const stopped: string[] = [];
  try {
    await make();
  } catch (e) {
    stopped.push(
      `after ${[...reads.keys()].join(", ")}: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  return {
    stopped,
    facts: async () => {
      const all: Record<string, unknown> = {};
      for (const [name, read] of reads)
        all[name] = await read().catch((e: unknown) => ({
          [UNREAD]: e instanceof Error ? e.message : String(e),
        }));
      return all;
    },
    goOn: async () => {
      const problems: string[] = [];
      for (const on of next)
        problems.push(
          ...(await on().catch((e: unknown) => [
            e instanceof Error ? e.message : String(e),
          ])),
        );
      return problems;
    },
  };
}
