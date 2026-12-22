import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Listing } from "@githost/repo/tenant";
import { HttpError } from "@githost/lib/http-error";
import {
  BOUNDS,
  actOnCodespace,
  agentIdOf,
  codespaceMachines,
  codespaceName,
  getOwnCodespace,
  listOwnCodespaces,
  repoDevcontainers,
  stateOf,
} from "../src/codespaces.ts";
import { ownCreateOf } from "../src/own-codespaces.ts";
import {
  ACME,
  AGENT,
  LISTED_ROW,
  MONA,
  ORG,
  ORIGIN,
  mona,
  stranger,
  total,
  world,
} from "./fakes.ts";

const status = (e: unknown): number | undefined =>
  e instanceof HttpError ? e.status : undefined;

const NAME = codespaceName({ id: AGENT, owner: "mona", name: "helper" });

void describe("a codespace's name", () => {
  void it("is <owner>-<name>-<id base36>, lowercased, and gives its agent's id back", () => {
    assert.equal(NAME, "mona-helper-" + AGENT.toString(36));
    assert.equal(agentIdOf(NAME), AGENT);
    assert.equal(
      codespaceName({ id: AGENT, owner: "Mona", name: "My-Helper" }),
      "mona-my-helper-" + AGENT.toString(36),
    );
    // A person's id isn't an agent's, and words alone name nothing.
    assert.equal(agentIdOf("mona-helper-1"), undefined);
    assert.equal(agentIdOf("secrets"), undefined);
  });
});

void describe("a codespace's state", () => {
  const at = (state: string) =>
    ({ state, since: 0, session: null }) as Parameters<typeof stateOf>[0];
  void it("is its machine's as last told, ahead of which its session may be", () => {
    assert.equal(stateOf(at("asleep"), "Available"), "Available");
    assert.equal(stateOf(at("asleep"), "Starting"), "Starting");
    assert.equal(stateOf(at("asleep"), "ShuttingDown"), "ShuttingDown");
    assert.equal(stateOf(at("asleep"), "Shutdown"), "Shutdown");
    assert.equal(stateOf(at("none"), "Failed"), "Failed");
    assert.equal(stateOf(at("running"), "Shutdown"), "Available");
    assert.equal(stateOf(at("starting"), "Shutdown"), "Starting");
    assert.equal(stateOf(at("starting"), "Available"), "Available");
    assert.equal(stateOf(at("starting"), "Queued"), "Queued");
    assert.equal(stateOf(at("asleep"), "Queued"), "Queued");
    assert.equal(stateOf(at("running"), "Queued"), "Available");
    assert.equal(stateOf(at("stopping"), "Available"), "ShuttingDown");
  });
});

void describe("listOwnCodespaces", () => {
  void it("lists the person's agents' machines in GitHub's envelope, within its bound", async () => {
    const { deps, counts } = world(mona);
    const page = await listOwnCodespaces(deps, {}, null, false);
    // The one on someone else's Claude login is left out: only they may open it.
    assert.equal(page.body.total_count, 1);
    assert.equal(page.next, null);
    const [c] = page.body.codespaces;
    assert.ok(c !== undefined);
    assert.equal(c.name, NAME);
    assert.equal(c.display_name, "Helper");
    assert.equal(c.owner.login, "mona/helper");
    assert.equal(c.owner.type, "Bot");
    assert.equal(c.billable_owner.login, "mona");
    assert.equal(c.repository?.full_name, "mona/kiosk");
    assert.equal(c.machine.name, "standard-2");
    // As one codespace's read says it: the list keeps what its machine was last told to be.
    assert.equal(c.state, "Available");
    assert.equal(c.idle_timeout_minutes, 10);
    assert.equal(c.url, ORIGIN + "/api/v3/user/codespaces/" + NAME);
    assert.equal(c.start_url, c.url + "/start");
    assert.equal(c.web_url, ORIGIN + "/agents/mona/helper/codespace");
    assert.ok(total(counts) <= BOUNDS.listOwnCodespaces);
  });

  void it("lists an organization's agents whose chain the person heads, and only those, in id order", async () => {
    const machine = {
      size: "standard-2",
      repoId: null,
      state: "Shutdown",
      since: 1_700_000_150_000,
      idleMinutes: 10,
      mayOpen: true,
    } as const;
    const row = (accountId: number, login: string, headId: number) =>
      ({
        ...LISTED_ROW,
        accountId,
        login,
        headId,
        machine,
      }) satisfies Listing.Listed;
    const asked: number[] = [];
    const { deps, counts } = world(mona, {
      listing: (owner) => {
        asked.push(owner);
        const agents =
          owner === MONA
            ? [row(AGENT + 20, "own", MONA)]
            : owner === ORG
              ? [row(AGENT + 10, "hers", MONA), row(AGENT + 11, "theirs", 1)]
              : [];
        return { agents, next: null, total: null };
      },
    });
    const page = await listOwnCodespaces(deps, {}, null, false);
    assert.deepEqual(
      page.body.codespaces.map((c) => c.owner.login),
      ["octo-org/hers", "mona/own"],
    );
    assert.equal(page.body.codespaces[0]?.billable_owner.login, "octo-org");
    // Her own Tenant, and each organization she belongs to; one she only collaborates with isn't asked.
    assert.deepEqual(
      asked.toSorted((a, b) => a - b),
      [MONA, ACME, ORG].toSorted((a, b) => a - b),
    );
    assert.ok(total(counts) <= BOUNDS.listOwnCodespaces);
    // An organization that doesn't answer is left out; her own not answering fails the list.
    const orgDown = world(mona, {
      listing: (owner) => {
        if (owner !== MONA)
          throw new HttpError({ status: 500, type: "x", message: "x" });
        return {
          agents: [row(AGENT + 20, "own", MONA)],
          next: null,
          total: null,
        };
      },
    });
    assert.equal(
      (await listOwnCodespaces(orgDown.deps, {}, null, false)).body.total_count,
      1,
    );
  });

  void it("narrows to a repository, and has none for an agent", async () => {
    const { deps } = world(mona);
    const other = await listOwnCodespaces(
      deps,
      {},
      { owner: "hubber", name: "web" },
      false,
    );
    assert.equal(other.body.total_count, 0);
    const agent = world({ accountId: AGENT, ownerId: mona.accountId });
    const none = await listOwnCodespaces(agent.deps, {}, null, false);
    assert.deepEqual(none.body, { total_count: 0, codespaces: [] });
  });
});

void describe("one codespace", () => {
  void it("reads as its machine was last told, for its person only", async () => {
    const { deps, counts } = world(mona);
    const c = await getOwnCodespace(deps, NAME);
    assert.equal(c.state, "Available");
    assert.ok(total(counts) <= BOUNDS.getOwnCodespace);
    await assert.rejects(
      getOwnCodespace(world(stranger).deps, NAME),
      (e) => status(e) === 404,
    );
  });

  void it("is 404 by a name whose words aren't its agent's", async () => {
    const { deps } = world(mona);
    await assert.rejects(
      getOwnCodespace(deps, "mona-other-" + AGENT.toString(36)),
      (e) => status(e) === 404,
    );
    await assert.rejects(
      actOnCodespace(deps, "mona-other-" + AGENT.toString(36), "start"),
      (e) => status(e) === 404,
    );
  });

  void it("starts and stops within its bound", async () => {
    const { deps, counts } = world(mona);
    const started = await actOnCodespace(deps, NAME, "start");
    assert.equal(started.state, "Starting");
    // A goal in a repository the caller can't read shows none (#394).
    assert.equal(started.repository, null);
    assert.ok(total(counts) <= BOUNDS.actOnCodespace);
    const stopped = await actOnCodespace(world(mona).deps, NAME, "stop");
    assert.equal(stopped.state, "ShuttingDown");
    assert.equal(stopped.repository?.full_name, "mona/kiosk");
  });

  void it("answers the machine types", async () => {
    const { deps } = world(mona);
    const m = await codespaceMachines(deps, NAME);
    assert.equal(m.total_count, 4);
    assert.deepEqual(
      m.machines.map((x) => x.name),
      ["standard-1", "standard-2", "standard-3", "standard-4"],
    );
  });
});

void describe("repoDevcontainers", () => {
  /** mona's deps, the repository's code read as holding `files` at `main`; null: no commits. */
  const holding = (files: Readonly<Record<string, string>> | null) => {
    const asked: string[] = [];
    const missing = {
      ok: false,
      status: 404,
      value: { error: "unknown ref" },
    };
    const answer = (
      action: string,
      p: { ref?: string; commit?: string; paths?: string[] },
    ): unknown => {
      asked.push(action);
      if (files === null || !["HEAD", "main"].includes(p.ref ?? p.commit ?? ""))
        return missing;
      if (action === "blobs")
        return {
          ok: true,
          value: {
            files: (p.paths ?? []).map((path) =>
              path in files
                ? { path, oid: "e".repeat(40), text: files[path] }
                : { path, oid: null },
            ),
          },
        };
      const under = Object.keys(files).filter((f) =>
        f.startsWith(".devcontainer/"),
      );
      return under.length === 0
        ? missing
        : {
            ok: true,
            value: { entries: under.map((path) => ({ path, type: "blob" })) },
          };
    };
    const { deps } = world(mona);
    return {
      asked,
      deps: {
        ...deps,
        code: () =>
          Promise.resolve({
            claim: "claims-code",
            RepoService: {
              fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
                const r = new Request(input, init);
                const body: { params: Parameters<typeof answer>[1] } =
                  await r.json();
                return Response.json(
                  answer(new URL(r.url).pathname.slice(6), body.params),
                );
              },
            },
          }),
      },
    };
  };

  void it("lists those a codespace there can be set up by, the first looked for first", async () => {
    const { deps, asked } = holding({
      ".devcontainer/web/devcontainer.json": '{"name": "Web"}',
      ".devcontainer/api/devcontainer.json": "{ broken",
      ".devcontainer/api/Dockerfile": "FROM x",
      ".devcontainer/devcontainer.json": '// ours\n{"name": "Main",}',
      "README.md": "hi",
    });
    assert.deepEqual(await repoDevcontainers(deps, "mona", "kiosk", "main"), {
      total_count: 3,
      devcontainers: [
        {
          path: ".devcontainer/devcontainer.json",
          name: "Main",
          display_name: "Main",
        },
        {
          path: ".devcontainer/api/devcontainer.json",
          display_name: ".devcontainer/api/devcontainer.json",
        },
        {
          path: ".devcontainer/web/devcontainer.json",
          name: "Web",
          display_name: "Web",
        },
      ],
    });
    assert.equal(asked.length, BOUNDS.repoDevcontainers);
  });

  void it("lists none where there's none, nor in an empty repository, and is 404 for a ref that isn't there", async () => {
    const none = { total_count: 0, devcontainers: [] };
    const { deps } = holding({ "README.md": "hi" });
    assert.deepEqual(
      await repoDevcontainers(deps, "mona", "kiosk", null),
      none,
    );
    assert.deepEqual(
      await repoDevcontainers(holding(null).deps, "mona", "kiosk", null),
      none,
    );
    await assert.rejects(
      repoDevcontainers(deps, "mona", "kiosk", "nope"),
      (e) => status(e) === 404,
    );
  });
});

void it("reads what gh leaves empty in a create as not said", () => {
  assert.deepEqual(
    ownCreateOf({
      repository_id: 1,
      ref: "",
      location: "",
      machine: "standard-1",
      display_name: "",
    }),
    {
      ref: null,
      machine: "standard-1",
      devcontainerPath: null,
      displayName: null,
      idleMinutes: null,
      retentionMinutes: null,
    },
  );
});
